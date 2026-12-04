-- ============================================================================
-- 公告欄：依類型發到不同的 Slack 群組＋附件一起發到 Slack（2026-12 使用者決定）
-- ============================================================================
--
-- 使用者決定的規則：
--   · 制度、系統更新 → 請假群組 #general（SLACK_LEAVE_CHANNEL）
--   · 活動          → 活動群組 event（私人群組，SLACK_EVENT_CHANNEL）
--   · 其他          → 發布的人自己選：請假群組／活動群組／兩個都發／不發到 Slack（只放公告欄）
--   · 公告有封面圖或附件的話，一併分享到 Slack（圖片直接預覽、文件是檔案卡片）
--     → Slack App 要加 files:write 權限並重新安裝
--
-- 這支做的事：
--   1. bulletin_posts.slack_target：「其他」類公告選的群組（leave／event／both／none）
--   2. bulletin_posts.slack_refs：發到哪些群組、訊息在哪、分享了哪些檔案（修改時改寫、刪除時收回）。
--      原本只記一個群組（slack_channel／slack_ts），已經發過的公告搬進來
--   3. 網頁不能改 slack_refs（只有後台程式寫）
--
-- 用法：Supabase 主控台 → SQL Editor，整份貼上執行。可以重複執行。
-- ============================================================================

alter table public.bulletin_posts
  add column if not exists slack_target text,
  add column if not exists slack_refs jsonb not null default '[]'::jsonb;

do $$ begin
  if not exists (select 1 from pg_constraint where conname = 'bulletin_posts_slack_target_check') then
    alter table public.bulletin_posts add constraint bulletin_posts_slack_target_check
      check (slack_target is null or slack_target in ('leave', 'event', 'both', 'none'));
  end if;
end $$;

comment on column public.bulletin_posts.slack_target is
  '「其他」類公告要發到哪個 Slack 群組：leave 請假群組、event 活動群組、both 兩個都發、none 不發。其他類型依分類固定。';
comment on column public.bulletin_posts.slack_refs is
  '發到 Slack 的訊息：[{ channel, ts, files: [{ path, id }] }]。修改公告時改寫、刪除時收回。只有後台程式寫。';

-- 已經發過的公告：原本記在 slack_channel／slack_ts，搬進 slack_refs
update public.bulletin_posts
   set slack_refs = jsonb_build_array(jsonb_build_object('channel', slack_channel, 'ts', slack_ts, 'files', '[]'::jsonb))
 where slack_channel is not null and slack_ts is not null and slack_ts not in ('pending', 'hold')
   and slack_refs = '[]'::jsonb;

-- 網頁不能改 Slack 的紀錄（同 20261203，多保護 slack_refs）
create or replace function public.bulletin_posts_guard()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if current_user not in ('anon', 'authenticated') then return new; end if;
  if tg_op = 'INSERT' then
    new.slack_channel := null;
    new.slack_ts := null;
    new.slack_refs := '[]'::jsonb;
    new.seed_key := null;
    new.published_at := now();
    return new;
  end if;
  new.slack_channel := old.slack_channel;
  new.slack_ts := old.slack_ts;
  new.slack_refs := old.slack_refs;
  new.seed_key := old.seed_key;
  new.created_by := old.created_by;
  new.published_at := old.published_at;
  new.updated_at := now();
  new.updated_by := auth.uid();
  return new;
end;
$$;


-- 驗收：兩列都要是「是」
select '公告可以選要發到哪個群組' as 項目,
       case when exists (select 1 from information_schema.columns
                          where table_schema = 'public' and table_name = 'bulletin_posts' and column_name = 'slack_target')
            then '是' else '否' end as 結果
union all
select '記錄發到哪些群組、分享了哪些檔案',
       case when exists (select 1 from information_schema.columns
                          where table_schema = 'public' and table_name = 'bulletin_posts' and column_name = 'slack_refs')
            then '是' else '否' end;
