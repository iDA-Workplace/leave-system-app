-- ============================================================================
-- 請假自動加入 Outlook 行事曆（2026-12 使用者決定）
-- ============================================================================
--
-- 假單核准（含 HR 代登記、Slack 上核准）時，系統用 ida@ 寄 Outlook 會議邀請給 Taipei@；
-- HR 修改 → 「已更新」，刪除／改成 WFH → 「已取消」。WFH 不寄。程式在 send-slack-notification。
--
-- 寄不寄、寄給誰由 Edge Function Secrets 的 CALENDAR_MODE 決定：
--   沒設       → 不寄（預設，安全）
--   test       → 只寄給 CALENDAR_TEST_TO（測試期間，只有你收到）
--   live       → 寄給 CALENDAR_TO（Taipei@，全公司）
--
-- 這支做的事：
--   1. leave_calendar_events：每張假單寄過的邀請（用來更新、取消同一筆；測試與正式分開記）
--   2. calendar_test('create' | 'update' | 'cancel')：在 SQL Editor 寄一封範例邀請給 CALENDAR_TEST_TO，
--      檢查寄信設定（不會寄給別人）。結果用 calendar_test_result() 看。
--
-- 用法：Supabase 主控台 → SQL Editor，整份貼上執行。可以重複執行。
-- ============================================================================

create table if not exists public.leave_calendar_events (
  request_id uuid not null,            -- 不設外鍵：假單刪掉之後還要能寄「已取消」
  mode text not null check (mode in ('test', 'live')),
  uid text not null,
  sequence int not null default 0,
  content text,                        -- 最後一次寄出的標題（內容變了才寄更新）
  recipient text,
  sent_at timestamptz,
  cancelled_at timestamptz,
  primary key (request_id, mode)
);
alter table public.leave_calendar_events enable row level security;
revoke all on public.leave_calendar_events from anon, authenticated;
grant all on public.leave_calendar_events to service_role;
comment on table public.leave_calendar_events is 'Outlook 行事曆邀請的寄送紀錄（2026-12）。只有後台程式讀寫。';

-- 在 SQL Editor 寄一封範例邀請（照抄 daily-leave-digest 排程的呼叫方式與金鑰，只換網址）
create or replace function public.calendar_test(p_step text default 'create')
returns text
language plpgsql
security definer
set search_path = public
as $$
declare
  src text;
  cmd text;
begin
  if p_step not in ('create', 'update', 'cancel') then raise exception 'p_step 只能是 create、update 或 cancel'; end if;
  select command into src from cron.job where jobname = 'daily-leave-digest';
  if src is null or regexp_count(src, '/functions/v1/[^''?/]+''') <> 1 then
    raise exception '找不到 daily-leave-digest 排程（或網址寫法跟預期不同），請把這段訊息貼給開發者。';
  end if;
  cmd := regexp_replace(src, '/functions/v1/[^''?/]+''', '/functions/v1/send-slack-notification?scope=calendar_test&step=' || p_step || '''');
  cmd := regexp_replace(cmd, ';\s*$', '');
  execute cmd;
  return '已請系統寄出（' || p_step || '），大約 10 秒後執行 select * from public.calendar_test_result(); 看結果';
end;
$$;
revoke all on function public.calendar_test(text) from public, anon, authenticated;

-- 最近一次測試的結果（後台回覆的內容；不含密碼）
create or replace function public.calendar_test_result()
returns table (時間 timestamptz, http狀態 int, 結果 text)
language sql
security definer
set search_path = public
as $$
  select r.created, r.status_code, left(coalesce(r.content::text, r.error_msg), 500)
    from net._http_response r
   where coalesce(r.content::text, '') like '%calendar_test%'
   order by r.id desc
   limit 3;
$$;
revoke all on function public.calendar_test_result() from public, anon, authenticated;


-- 驗收：要是「是」
select 'Outlook 行事曆邀請的寄送紀錄' as 項目,
       case when to_regclass('public.leave_calendar_events') is not null then '是' else '否' end as 結果;
