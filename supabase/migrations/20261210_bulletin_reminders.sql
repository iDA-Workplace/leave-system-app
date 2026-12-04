-- ============================================================================
-- 公告的提醒（活動提醒，2026-12 使用者決定）
-- ============================================================================
--
-- 每一則公告（不限類型）都可以設提醒，次數不限，每次自己挑日期和時間，寫行前提醒／注意事項。
--   · 發送前一天早上 9:00，Minimon 私訊「發這則公告的人」預覽，按「確認發送」才會發；
--     前一天 9:00 之後才設的，設好就馬上私訊預覽。沒確認的，時間到不發
--   · 確認後又改了提醒（日期、時間、內容、發送方式），或改了公告的標題、活動時間、地點、群組、tag
--     → 要重新預覽、重新確認
--   · 時間到：發到原公告的群組、沿用原公告的 tag；可以選「發一則新的訊息」或「回覆在原公告的討論串」
--     （可再勾「同時發到頻道」），並推播到 App
--   · 公告刪除時，還沒發的提醒一起取消
-- 活動公告另外多兩個選填欄位：活動結束時間、地點。
--
-- 這支做的事：
--   1. bulletin_posts 加 event_end_at（活動結束，選填）、location（地點，選填）
--   2. bulletin_reminders 資料表與權限（管理員、HR、老闆可以設定；發送狀態只有後台程式能改）
--   3. 排程：每分鐘請 send-slack-notification 檢查有沒有要預覽、要發的提醒
--
-- ⚠️ 順序：先執行這支 → 部署 send-slack-notification、slack-interactions → 再合併網站。
-- 用法：Supabase 主控台 → SQL Editor，整份貼上執行。可以重複執行。
-- ============================================================================

-- 1. 活動結束時間、地點 -------------------------------------------------------------
alter table public.bulletin_posts
  add column if not exists event_end_at timestamptz,
  add column if not exists location text;
comment on column public.bulletin_posts.event_end_at is '活動結束時間（選填）';
comment on column public.bulletin_posts.location is '活動地點（選填）';


-- 2. 提醒 ----------------------------------------------------------------------------
create table if not exists public.bulletin_reminders (
  id uuid primary key default gen_random_uuid(),
  post_id uuid not null references public.bulletin_posts(id) on delete cascade,
  send_at timestamptz not null,
  note text not null default '',                  -- 行前提醒／注意事項（選填，可以夾 GIF／圖片）
  reply_in_thread boolean not null default false, -- 回覆在原公告的討論串（否則發一則新的訊息）
  also_channel boolean not null default false,    -- 回覆討論串時，同時發到頻道
  -- pending 等預覽 → previewed 已私訊預覽、等確認 → confirmed 已確認 → sending → sent
  -- skipped 按了「這次不發」；expired 時間到還沒確認；failed 發送失敗
  status text not null default 'pending'
    check (status in ('pending', 'previewed', 'confirmed', 'sending', 'sent', 'skipped', 'expired', 'failed')),
  version int not null default 1,                 -- 內容每改一次 +1（舊的預覽按鈕就失效）
  preview_ref jsonb,                              -- 預覽私訊在哪裡 { channel, ts }，或 { error }
  slack_refs jsonb not null default '[]'::jsonb,  -- 發出去的訊息 [{ channel, ts, files }]
  error text,
  confirmed_by uuid references public.users(id),
  confirmed_at timestamptz,
  sent_at timestamptz,
  created_by uuid references public.users(id) default auth.uid(),
  created_at timestamptz not null default now(),
  updated_at timestamptz
);
create index if not exists bulletin_reminders_post_idx on public.bulletin_reminders (post_id);
create index if not exists bulletin_reminders_due_idx on public.bulletin_reminders (status, send_at);
comment on table public.bulletin_reminders is '公告的提醒（2026-12）。發送前一天私訊發公告的人預覽，確認後才發。';

alter table public.bulletin_reminders enable row level security;
revoke all on public.bulletin_reminders from anon;
grant select, insert, update, delete on public.bulletin_reminders to authenticated;
grant all on public.bulletin_reminders to service_role;

drop policy if exists bulletin_reminders_editor on public.bulletin_reminders;
create policy bulletin_reminders_editor on public.bulletin_reminders
  for all to authenticated using (public.is_bulletin_editor()) with check (public.is_bulletin_editor());

-- 網頁只能改「什麼時候發、寫什麼、怎麼發」；狀態、確認、發送紀錄只有後台程式能改。
-- 內容改了 → 回到「等預覽」重新確認（已經發出的不能再改）。
create or replace function public.bulletin_reminders_guard()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if current_user not in ('anon', 'authenticated') then return new; end if;
  if tg_op = 'INSERT' then
    new.status := 'pending';
    new.version := 1;
    new.preview_ref := null;
    new.slack_refs := '[]'::jsonb;
    new.error := null;
    new.confirmed_by := null;
    new.confirmed_at := null;
    new.sent_at := null;
    new.created_by := auth.uid();
    new.created_at := now();
    new.updated_at := null;
    return new;
  end if;
  if old.status in ('sending', 'sent') then
    raise exception '這次提醒已經發出，不能再修改';
  end if;
  new.post_id := old.post_id;
  new.status := old.status;
  new.version := old.version;
  new.preview_ref := old.preview_ref;
  new.slack_refs := old.slack_refs;
  new.error := old.error;
  new.confirmed_by := old.confirmed_by;
  new.confirmed_at := old.confirmed_at;
  new.sent_at := old.sent_at;
  new.created_by := old.created_by;
  new.created_at := old.created_at;
  if (new.send_at, new.note, new.reply_in_thread, new.also_channel)
     is distinct from (old.send_at, old.note, old.reply_in_thread, old.also_channel) then
    new.status := 'pending';
    new.version := old.version + 1;
    new.confirmed_by := null;
    new.confirmed_at := null;
    new.error := null;
    new.updated_at := now();
  end if;
  return new;
end;
$$;

drop trigger if exists bulletin_reminders_guard on public.bulletin_reminders;
create trigger bulletin_reminders_guard
  before insert or update on public.bulletin_reminders
  for each row execute function public.bulletin_reminders_guard();

-- 公告的標題、活動時間、地點、群組、tag 改了 → 還沒發的提醒要重新預覽、重新確認
create or replace function public.bulletin_posts_reset_reminders()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if (new.title, new.title_en, new.category, new.event_at, new.event_end_at, new.location,
      new.slack_target, new.mention_mode, new.mention_user_ids)
     is distinct from
     (old.title, old.title_en, old.category, old.event_at, old.event_end_at, old.location,
      old.slack_target, old.mention_mode, old.mention_user_ids) then
    update public.bulletin_reminders
       set status = 'pending', version = version + 1, confirmed_by = null, confirmed_at = null
     where post_id = new.id and status in ('previewed', 'confirmed');
  end if;
  return new;
end;
$$;

drop trigger if exists bulletin_posts_reset_reminders on public.bulletin_posts;
create trigger bulletin_posts_reset_reminders
  after update on public.bulletin_posts
  for each row execute function public.bulletin_posts_reset_reminders();

-- 預覽的時間：發送日的前一天 09:00（台北）
create or replace function public.bulletin_reminder_preview_at(p_send_at timestamptz)
returns timestamptz
language sql immutable as $$
  select (((p_send_at at time zone 'Asia/Taipei')::date - 1) + time '09:00') at time zone 'Asia/Taipei';
$$;


-- 3. 排程：每分鐘檢查一次 -------------------------------------------------------------
--   照抄 daily-leave-digest 那一條排程（帶著原本的金鑰），只把網址換成 send-slack-notification?scope=reminders
do $$
declare
  src text;
  cmd text;
begin
  select command into src from cron.job where jobname = 'daily-leave-digest';
  if src is null then
    raise exception '找不到 daily-leave-digest 排程，沒有建立提醒排程。請把這段訊息貼給開發者。';
  end if;
  if regexp_count(src, '/functions/v1/[^''?/]+''') <> 1 then
    raise exception 'daily-leave-digest 排程的網址寫法跟預期不同，沒有建立提醒排程。請把這段訊息貼給開發者。';
  end if;
  cmd := regexp_replace(src, '/functions/v1/[^''?/]+''', '/functions/v1/send-slack-notification?scope=reminders''');

  perform cron.unschedule(jobid) from cron.job where jobname = 'bulletin-reminders';
  perform cron.schedule('bulletin-reminders', '* * * * *', cmd);
end $$;


-- 驗收：三列都要是「是」
select '活動可以填結束時間、地點' as 項目,
       case when exists (select 1 from information_schema.columns
                          where table_schema = 'public' and table_name = 'bulletin_posts' and column_name = 'location')
            then '是' else '否' end as 結果
union all
select '公告的提醒資料表',
       case when to_regclass('public.bulletin_reminders') is not null
             and exists (select 1 from pg_trigger where tgname = 'bulletin_reminders_guard') then '是' else '否' end
union all
select '提醒排程（每分鐘、送到 send-slack-notification?scope=reminders）',
       case when exists (select 1 from cron.job where jobname = 'bulletin-reminders' and schedule = '* * * * *'
                                                  and command like '%send-slack-notification?scope=reminders''%' and active)
            then '是' else '否' end;
