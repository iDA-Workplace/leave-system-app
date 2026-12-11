-- ============================================================================
-- 防止重複的假單（2026-12 使用者決定）
-- ============================================================================
--
-- 起因：在 Minimon（Slack）的表單按「送出」，Slack 只等 3 秒；系統剛睡醒時回得比較慢，Slack 就跳
-- 「系統錯誤」，但其實已經存好了 → 同仁再按一次 → 兩筆一模一樣的假單（新人開通也一樣）。
--
-- 這支做的事：
--   1. 同一個人不能有時間重疊的「審核中」或「已核准」假單（網站、Slack、HR 代登記都擋）。
--      看的是實際時間：例如上午在家工作、下午請假不算重疊。已經存在的重複假單不受影響（新增或修改時才檢查）
--   2. slack_form_submissions：記住每個 Slack 表單（view id），同一個表單按第二次就不會再存、再通知
--   3. suggestion_submit_keys：匿名意見從 Slack 送出時一樣只算一次，按第二次拿到同一組匿名代碼
--      （只存表單編號的雜湊與加密後的代碼，兩天後刪除；不記任何人的帳號）
--   4. 排程：每 3 分鐘輕輕叫醒 smart-action（Slack 互動）與 suggestion-box，減少「系統錯誤」
--      （照抄 daily-leave-digest 排程的呼叫方式與金鑰，網址換掉，帶 ?warmup=1：那兩支收到就直接回 ok，不做任何事）
--   5. 特休餘額（annual_leave_summary）在 2027 年以前一律算 2027 年：系統 2027/1/1 才開放請假，大家已經在請 2027 年的假
--      （額度看 2027/12/31 的年資、已用天數算 2027 年的特休假單；「到職滿 6 個月」照舊以今天判斷）。2027 年起跟原本一樣
--
-- ⚠️ 順序：先部署新版的 smart-action（slack-interactions）與 suggestion-box，再執行這支。
-- 用法：Supabase 主控台 → SQL Editor，整份貼上執行。可以重複執行。
-- ============================================================================

-- 1. 不能有時間重疊的假單 ------------------------------------------------------------
create or replace function public.leave_requests_no_overlap()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_other record;
  v_start timestamp;
  v_end timestamp;
begin
  if new.status not in ('pending', 'approved') then return new; end if;
  -- 只改狀態（例如審核中 → 核准）或其他欄位、時間沒動：不重新檢查（避免已經存在的重複假單卡住核准）
  if tg_op = 'UPDATE'
     and (new.requester_id, new.start_date, new.end_date, new.start_time, new.end_time)
         is not distinct from (old.requester_id, old.start_date, old.end_date, old.start_time, old.end_time)
     and old.status in ('pending', 'approved') then
    return new;
  end if;
  -- 同一個人同時送兩張（例如 Slack 按了兩次）：一個一個來，第二張才看得到第一張
  perform pg_advisory_xact_lock(hashtext('leave-overlap:' || new.requester_id::text));
  v_start := new.start_date + coalesce(new.start_time, time '09:00');
  v_end := coalesce(new.end_date, new.start_date) + coalesce(new.end_time, time '18:00');
  select l.start_date, l.end_date into v_other
    from public.leave_requests l
   where l.requester_id = new.requester_id
     and l.id <> new.id
     and l.status in ('pending', 'approved')
     and l.start_date + coalesce(l.start_time, time '09:00') < v_end
     and v_start < coalesce(l.end_date, l.start_date) + coalesce(l.end_time, time '18:00')
   limit 1;
  if found then
    -- 網站與 Slack 認得「leave_overlap:」開頭，換成好讀的提示
    raise exception 'leave_overlap:%~%', to_char(v_other.start_date, 'YYYY/MM/DD'), to_char(coalesce(v_other.end_date, v_other.start_date), 'YYYY/MM/DD');
  end if;
  return new;
end;
$$;

drop trigger if exists leave_requests_no_overlap on public.leave_requests;
create trigger leave_requests_no_overlap
  before insert or update on public.leave_requests
  for each row execute function public.leave_requests_no_overlap();


-- 2. Slack 表單只算一次 ---------------------------------------------------------------
create table if not exists public.slack_form_submissions (
  view_id text primary key,
  kind text not null,
  created_id text,                      -- 存好之後填（還沒填＝第一次的還在處理）
  created_at timestamptz not null default now()
);
alter table public.slack_form_submissions enable row level security;
revoke all on public.slack_form_submissions from anon, authenticated;
grant all on public.slack_form_submissions to service_role;


-- 3. 匿名意見從 Slack 送出：只算一次 ---------------------------------------------------
create table if not exists public.suggestion_submit_keys (
  key_hash text primary key,            -- Slack 表單編號的雜湊（不是任何人的帳號）
  code_enc text,                        -- 加密後的匿名代碼（還沒填＝第一次的還在處理）
  created_on date not null default public.taipei_today()
);
alter table public.suggestion_submit_keys enable row level security;
revoke all on public.suggestion_submit_keys from anon, authenticated;
grant all on public.suggestion_submit_keys to service_role;


-- 4. 每 3 分鐘叫醒 Slack 互動與意見箱 -----------------------------------------------------
do $$
declare
  v_src text;
  v_slug text;
  v_job text;
begin
  select command into v_src from cron.job where jobname = 'daily-leave-digest';
  if v_src is null or regexp_count(v_src, '/functions/v1/[^''?/]+''') <> 1 then
    raise exception '找不到 daily-leave-digest 排程（或網址寫法跟預期不同），沒有建立叫醒排程。請把這段訊息貼給開發者。';
  end if;
  foreach v_slug in array array['smart-action', 'suggestion-box'] loop
    v_job := 'warmup-' || v_slug;
    perform cron.unschedule(jobid) from cron.job where jobname = v_job;
    perform cron.schedule(v_job, '*/3 * * * *',
      regexp_replace(v_src, '/functions/v1/[^''?/]+''', '/functions/v1/' || v_slug || '?warmup=1'''));
  end loop;
end $$;


-- 5. 特休餘額在 2027 年以前算 2027 年 -----------------------------------------------------
create or replace function public.leave_balance_date()
returns date
language sql
stable
as $$
  select greatest(current_date, date '2027-01-01')
$$;
comment on function public.leave_balance_date() is
  '假期餘額算哪一天的年度：2027 年以前一律 2027/1/1（系統 2027 年才開放請假），之後是今天。網站與 Slack 也用同一個規則（2026-12）。';

-- 做法跟 20261114 一樣：拿正式資料庫現在的 view 定義，只換掉「今年」的地方，其他一個字都不動；找不到就停下來、什麼都不改
do $$
declare
  def text := pg_get_viewdef('public.annual_leave_summary'::regclass);
  patched text;
begin
  if def like '%leave_balance_date()%' then
    raise notice '特休餘額已經是 2027 年的版本，跳過。';
    return;
  end if;
  if (length(def) - length(replace(def, 'EXTRACT(year FROM CURRENT_DATE)', ''))) / length('EXTRACT(year FROM CURRENT_DATE)') <> 2
     or position('date_trunc(''year''::text, (CURRENT_DATE)::timestamp with time zone)' in def) = 0 then
    raise exception '特休餘額（annual_leave_summary）的寫法跟預期不同，沒有做任何修改。請把這段訊息貼給開發者。';
  end if;
  patched := replace(def, 'EXTRACT(year FROM CURRENT_DATE)', 'EXTRACT(year FROM leave_balance_date())');
  patched := replace(patched, 'date_trunc(''year''::text, (CURRENT_DATE)::timestamp with time zone)',
                              'date_trunc(''year''::text, (leave_balance_date())::timestamp with time zone)');
  execute 'create or replace view public.annual_leave_summary as ' || patched;
end $$;


-- 驗收：四列都要是「是」
select '不能送出時間重疊的假單' as 項目,
       case when exists (select 1 from pg_trigger where tgname = 'leave_requests_no_overlap') then '是' else '否' end as 結果
union all
select 'Slack 表單、匿名意見只算一次',
       case when to_regclass('public.slack_form_submissions') is not null and to_regclass('public.suggestion_submit_keys') is not null then '是' else '否' end
union all
select '每 3 分鐘叫醒 Slack 互動與意見箱',
       case when (select count(*) from cron.job where jobname in ('warmup-smart-action', 'warmup-suggestion-box') and schedule = '*/3 * * * *' and active) = 2
            then '是' else '否' end
union all
select '特休餘額在 2027 年以前算 2027 年',
       case when pg_get_viewdef('public.annual_leave_summary'::regclass) like '%leave_balance_date()%' then '是' else '否' end;
