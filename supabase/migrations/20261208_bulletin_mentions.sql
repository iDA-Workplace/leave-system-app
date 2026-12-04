-- ============================================================================
-- 公告欄：發到 Slack 時可以 tag 人（2026-12 使用者決定）
-- ============================================================================
--
-- 使用者決定的規則：
--   · 每種類型都可以選：不 tag／@channel（頻道所有人）／指定同仁（從員工名單選，要有 Slack ID）
--   · 公告「兩個群組都發」時，只在活動群組 tag
--   · Slack 只有第一次發出時會通知被 tag 的人；之後修改公告不會再通知
--
-- 用法：Supabase 主控台 → SQL Editor，整份貼上執行。可以重複執行。
-- ============================================================================

alter table public.bulletin_posts
  add column if not exists mention_mode text not null default 'none',
  add column if not exists mention_user_ids uuid[] not null default '{}';

do $$ begin
  if not exists (select 1 from pg_constraint where conname = 'bulletin_posts_mention_mode_check') then
    alter table public.bulletin_posts add constraint bulletin_posts_mention_mode_check
      check (mention_mode in ('none', 'channel', 'people'));
  end if;
end $$;

comment on column public.bulletin_posts.mention_mode is
  '發到 Slack 時要 tag 誰：none 不 tag、channel @channel（頻道所有人）、people 指定同仁（mention_user_ids）。兩個群組都發時只在活動群組 tag。';

-- 驗收：要是「是」
select '公告可以選 Slack 要 tag 誰' as 項目,
       case when exists (select 1 from information_schema.columns
                          where table_schema = 'public' and table_name = 'bulletin_posts' and column_name = 'mention_mode')
            then '是' else '否' end as 結果;
