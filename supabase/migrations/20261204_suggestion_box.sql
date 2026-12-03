-- ============================================================================
-- 匿名意見箱（2026-12 使用者決定）
-- ============================================================================
--
-- 取代紙本匿名信箱：同仁在網站或 Slack（Minimon）寫建議、抱怨、檢舉，全部只給老闆看。
--
-- 匿名的做法（使用者確認）：
--   · 系統完全不存「是誰寫的」：意見、回覆裡都沒有任何同仁的帳號
--   · 「投稿券」：同仁打開網站時，瀏覽器在背景拿幾張券（拿券的人有登入，但不記錄哪張券給了誰，
--     資料庫只存券的雜湊值）。投稿時只交出一張券，不帶登入身分 → 確定是公司同仁，又查不到是誰。
--     張數不限（每人每天最多 200 張，防止程式失控）；券 30 天沒用就作廢
--   · 「匿名代碼」：投稿後拿到一組代碼（只有投稿人看得到；資料庫只存雜湊值）。
--     用代碼查看老闆的回覆、接著補充。老闆的回覆以「Minimon」的名義顯示
--   · 老闆看到的時間只有日期（資料庫也只存日期）
--   · 一則最多 5,000 字；不分類、不限制則數；永久保留；老闆可以標記「已處理」或「封存」
--   · 有新意見（或補充）時 Minimon 立刻私訊老闆，附「查看」按鈕
--
-- 誰看得到：只有角色是「老闆」的帳號（role = 'boss'）。管理員、HR 在網站上都看不到。
-- （有資料庫最高權限的人用 SQL 還是讀得到內容，但讀不到是誰寫的。）
--
-- 用法：Supabase 主控台 → SQL Editor，整份貼上執行。可以重複執行。
-- ============================================================================

-- 台北的今天（只存日期，不存時間）
create or replace function public.taipei_today()
returns date language sql stable as $$ select (now() at time zone 'Asia/Taipei')::date $$;

-- 1. 資料表 ------------------------------------------------------------------------
create table if not exists public.suggestions (
  id uuid primary key default gen_random_uuid(),
  seq bigint generated always as identity,          -- 排序用（不存時間）
  code_hash text not null unique,                    -- 匿名代碼的雜湊值
  status text not null default 'open' check (status in ('open', 'handled', 'archived')),
  created_on date not null default public.taipei_today()
);

create table if not exists public.suggestion_messages (
  id uuid primary key default gen_random_uuid(),
  seq bigint generated always as identity,
  suggestion_id uuid not null references public.suggestions(id) on delete cascade,
  sender text not null check (sender in ('employee', 'minimon')),
  body text not null check (length(btrim(body)) between 1 and 5000),
  created_on date not null default public.taipei_today(),
  notified boolean not null default false            -- 同仁寫的：已經私訊通知老闆了沒
);
create index if not exists suggestion_messages_suggestion_idx on public.suggestion_messages (suggestion_id, seq);

create table if not exists public.suggestion_tickets (
  hash text primary key,                             -- 投稿券的雜湊值；誰拿的不記錄
  issued_on date not null default public.taipei_today()
);

-- 每人每天拿了幾張（只為了設上限；不記錄是哪幾張）
create table if not exists public.suggestion_ticket_counts (
  user_id uuid not null references public.users(id) on delete cascade,
  day date not null,
  n int not null default 0,
  primary key (user_id, day)
);

comment on table public.suggestions is '匿名意見箱（2026-12）。不存投稿人；只有老闆看得到。';

alter table public.suggestions enable row level security;
alter table public.suggestion_messages enable row level security;
alter table public.suggestion_tickets enable row level security;
alter table public.suggestion_ticket_counts enable row level security;
revoke all on public.suggestions, public.suggestion_messages, public.suggestion_tickets, public.suggestion_ticket_counts from anon, authenticated;
grant all on public.suggestions, public.suggestion_messages, public.suggestion_tickets, public.suggestion_ticket_counts to service_role;

-- 老闆才看得到（網站直接讀）
create or replace function public.is_boss()
returns boolean language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.users u where u.id = auth.uid() and u.role = 'boss' and coalesce(u.is_active, true));
$$;
revoke all on function public.is_boss() from public, anon;
grant execute on function public.is_boss() to authenticated;

grant select on public.suggestions, public.suggestion_messages to authenticated;
drop policy if exists suggestions_boss_read on public.suggestions;
create policy suggestions_boss_read on public.suggestions for select to authenticated using (public.is_boss());
drop policy if exists suggestion_messages_boss_read on public.suggestion_messages;
create policy suggestion_messages_boss_read on public.suggestion_messages for select to authenticated using (public.is_boss());


-- 2. 共用小工具 ----------------------------------------------------------------------
create or replace function public.suggestion_hash(p text)
returns text language sql immutable as $$
  select encode(sha256(convert_to(upper(regexp_replace(coalesce(p, ''), '[^A-Za-z0-9]', '', 'g')), 'UTF8')), 'hex');
$$;

-- 隨機字串（用 gen_random_uuid 的亂數，不需要 pgcrypto）
create or replace function public.suggestion_random(p_len int, p_alphabet text)
returns text language plpgsql volatile as $$
declare
  out text := '';
  bytes bytea := '';
begin
  while length(bytes) < p_len loop
    bytes := bytes || uuid_send(gen_random_uuid());
  end loop;
  for i in 0 .. p_len - 1 loop
    out := out || substr(p_alphabet, (get_byte(bytes, i) % length(p_alphabet)) + 1, 1);
  end loop;
  return out;
end;
$$;


-- 3. 投稿券（網站在背景拿；登入的人才拿得到，但不記錄哪張給了誰） --------------------------
create or replace function public.issue_suggestion_tickets(p_n int default 5)
returns text[]
language plpgsql volatile security definer set search_path = public as $$
declare
  v_n int := least(greatest(coalesce(p_n, 5), 1), 20);
  used int;
  tickets text[] := '{}';
  tk text;
begin
  if auth.uid() is null or not exists (select 1 from public.users where id = auth.uid() and coalesce(is_active, true)) then
    raise exception 'not_allowed' using errcode = '42501';
  end if;
  insert into public.suggestion_ticket_counts (user_id, day, n) values (auth.uid(), public.taipei_today(), 0)
    on conflict (user_id, day) do nothing;
  select c.n into used from public.suggestion_ticket_counts c where c.user_id = auth.uid() and c.day = public.taipei_today() for update;
  v_n := least(v_n, 200 - used);
  if v_n <= 0 then return tickets; end if;
  update public.suggestion_ticket_counts c set n = used + v_n where c.user_id = auth.uid() and c.day = public.taipei_today();
  -- 30 天沒用的券、舊的計數順手清掉
  delete from public.suggestion_tickets where issued_on < public.taipei_today() - 30;
  delete from public.suggestion_ticket_counts where day < public.taipei_today() - 2;
  for i in 1 .. v_n loop
    tk := public.suggestion_random(32, 'abcdefghijklmnopqrstuvwxyz0123456789');
    insert into public.suggestion_tickets (hash) values (public.suggestion_hash(tk));
    tickets := tickets || tk;
  end loop;
  return tickets;
end;
$$;
revoke all on function public.issue_suggestion_tickets(int) from public, anon;
grant execute on function public.issue_suggestion_tickets(int) to authenticated;


-- 4. 投稿 -----------------------------------------------------------------------------
-- 內部用：建立一則意見，回傳匿名代碼（XXXX-XXXX-XXXX，排除容易看錯的 0/O/1/I）
create or replace function public.suggestion_create(p_body text)
returns text
language plpgsql volatile security definer set search_path = public as $$
declare
  body text := btrim(coalesce(p_body, ''));
  code text;
  sid uuid;
begin
  if length(body) = 0 then raise exception 'empty' using errcode = '22023'; end if;
  if length(body) > 5000 then raise exception 'too_long' using errcode = '22023'; end if;
  loop
    code := public.suggestion_random(12, 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789');
    code := substr(code, 1, 4) || '-' || substr(code, 5, 4) || '-' || substr(code, 9, 4);
    begin
      insert into public.suggestions (code_hash) values (public.suggestion_hash(code)) returning id into sid;
      exit;
    exception when unique_violation then
      -- 極少數撞到同一組代碼：換一組
    end;
  end loop;
  insert into public.suggestion_messages (suggestion_id, sender, body) values (sid, 'employee', body);
  return code;
end;
$$;
revoke all on function public.suggestion_create(text) from public, anon, authenticated;

-- 網站用：交一張投稿券＋內容，回傳匿名代碼。刻意給 anon：網站送出時不帶登入身分
create or replace function public.suggestion_submit(p_ticket text, p_body text)
returns jsonb
language plpgsql volatile security definer set search_path = public as $$
declare
  ok boolean;
begin
  if length(btrim(coalesce(p_body, ''))) = 0 then return jsonb_build_object('ok', false, 'code', 'empty'); end if;
  if length(btrim(p_body)) > 5000 then return jsonb_build_object('ok', false, 'code', 'too_long'); end if;
  delete from public.suggestion_tickets where hash = public.suggestion_hash(p_ticket) returning true into ok;
  if ok is null then return jsonb_build_object('ok', false, 'code', 'invalid_ticket'); end if;
  return jsonb_build_object('ok', true, 'suggestion_code', public.suggestion_create(p_body));
end;
$$;
revoke all on function public.suggestion_submit(text, text) from public;
grant execute on function public.suggestion_submit(text, text) to anon, authenticated;

-- Slack 用（slack-interactions 已經確認對方是公司的 Slack 成員、有系統帳號；不傳是誰）
create or replace function public.suggestion_submit_trusted(p_body text)
returns jsonb
language plpgsql volatile security definer set search_path = public as $$
begin
  if length(btrim(coalesce(p_body, ''))) = 0 then return jsonb_build_object('ok', false, 'code', 'empty'); end if;
  if length(btrim(p_body)) > 5000 then return jsonb_build_object('ok', false, 'code', 'too_long'); end if;
  return jsonb_build_object('ok', true, 'suggestion_code', public.suggestion_create(p_body));
end;
$$;
revoke all on function public.suggestion_submit_trusted(text) from public, anon, authenticated;
grant execute on function public.suggestion_submit_trusted(text) to service_role;


-- 5. 用代碼查看、補充（投稿人） ----------------------------------------------------------
create or replace function public.suggestion_view(p_code text)
returns jsonb
language sql stable security definer set search_path = public as $$
  select jsonb_build_object(
    'status', s.status,
    'created_on', s.created_on,
    'messages', coalesce((select jsonb_agg(jsonb_build_object('sender', m.sender, 'body', m.body, 'created_on', m.created_on) order by m.seq)
                            from public.suggestion_messages m where m.suggestion_id = s.id), '[]'::jsonb))
    from public.suggestions s where s.code_hash = public.suggestion_hash(p_code);
$$;
revoke all on function public.suggestion_view(text) from public;
grant execute on function public.suggestion_view(text) to anon, authenticated, service_role;

create or replace function public.suggestion_followup(p_code text, p_body text)
returns jsonb
language plpgsql volatile security definer set search_path = public as $$
declare
  sid uuid;
  body text := btrim(coalesce(p_body, ''));
begin
  if length(body) = 0 then return jsonb_build_object('ok', false, 'code', 'empty'); end if;
  if length(body) > 5000 then return jsonb_build_object('ok', false, 'code', 'too_long'); end if;
  select id into sid from public.suggestions where code_hash = public.suggestion_hash(p_code);
  if sid is null then return jsonb_build_object('ok', false, 'code', 'not_found'); end if;
  insert into public.suggestion_messages (suggestion_id, sender, body) values (sid, 'employee', body);
  return jsonb_build_object('ok', true);
end;
$$;
revoke all on function public.suggestion_followup(text, text) from public;
grant execute on function public.suggestion_followup(text, text) to anon, authenticated, service_role;


-- 6. 老闆：以 Minimon 的名義回覆、標記狀態 ------------------------------------------------
create or replace function public.suggestion_reply(p_id uuid, p_body text)
returns jsonb
language plpgsql volatile security definer set search_path = public as $$
declare
  body text := btrim(coalesce(p_body, ''));
begin
  if not public.is_boss() then return jsonb_build_object('ok', false, 'code', 'not_allowed'); end if;
  if length(body) = 0 then return jsonb_build_object('ok', false, 'code', 'empty'); end if;
  if length(body) > 5000 then return jsonb_build_object('ok', false, 'code', 'too_long'); end if;
  if not exists (select 1 from public.suggestions where id = p_id) then return jsonb_build_object('ok', false, 'code', 'not_found'); end if;
  insert into public.suggestion_messages (suggestion_id, sender, body, notified) values (p_id, 'minimon', body, true);
  return jsonb_build_object('ok', true);
end;
$$;
revoke all on function public.suggestion_reply(uuid, text) from public, anon;
grant execute on function public.suggestion_reply(uuid, text) to authenticated;

create or replace function public.suggestion_set_status(p_id uuid, p_status text)
returns jsonb
language plpgsql volatile security definer set search_path = public as $$
begin
  if not public.is_boss() then return jsonb_build_object('ok', false, 'code', 'not_allowed'); end if;
  if p_status not in ('open', 'handled', 'archived') then return jsonb_build_object('ok', false, 'code', 'bad_status'); end if;
  update public.suggestions set status = p_status where id = p_id;
  if not found then return jsonb_build_object('ok', false, 'code', 'not_found'); end if;
  return jsonb_build_object('ok', true);
end;
$$;
revoke all on function public.suggestion_set_status(uuid, text) from public, anon;
grant execute on function public.suggestion_set_status(uuid, text) to authenticated;


-- 7. 通知老闆（後台程式用）：拿走還沒通知過的同仁留言 ------------------------------------------
create or replace function public.suggestion_claim_notifications()
returns table (suggestion_id uuid, is_new boolean)
language sql volatile security definer set search_path = public as $$
  with claimed as (
    update public.suggestion_messages set notified = true
     where sender = 'employee' and not notified
    returning suggestion_messages.suggestion_id, suggestion_messages.seq
  )
  , firsts as (select c.suggestion_id, min(c.seq) as first_seq from claimed c group by c.suggestion_id)
  select f.suggestion_id,
         not exists (select 1 from public.suggestion_messages m
                      where m.suggestion_id = f.suggestion_id and m.seq < f.first_seq) as is_new
    from firsts f;
$$;
revoke all on function public.suggestion_claim_notifications() from public, anon, authenticated;
grant execute on function public.suggestion_claim_notifications() to service_role;


-- 驗收：兩列都要是「是」
select '意見箱的資料表' as 項目,
       case when to_regclass('public.suggestions') is not null and to_regclass('public.suggestion_tickets') is not null then '是' else '否' end as 結果
union all
select '投稿、查看、回覆的函式',
       case when to_regprocedure('public.suggestion_submit(text, text)') is not null
             and to_regprocedure('public.suggestion_reply(uuid, text)') is not null then '是' else '否' end;
