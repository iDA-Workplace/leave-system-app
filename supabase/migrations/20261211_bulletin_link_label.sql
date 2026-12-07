-- ============================================================================
-- 公告連結的按鈕文字（2026-12 使用者決定）
-- ============================================================================
--
-- 公告的連結不一定是報名表（也可能是點餐、填問卷…），所以按鈕上寫什麼由發公告的人自己填。
--   · 有填連結就一定要填按鈕文字（網站發布時檢查）；想要 emoji 就自己打，例如「🍱 點餐」
--   · 英文按鈕文字選填：網站切成英文介面的同仁看得到；沒填就用中文那個
--   · Slack 的公告與提醒、網站的公告與「近期活動」都用這個字
--   · 這支上線前就有連結、沒有按鈕文字的舊公告，按鈕寫「開啟連結」
--
-- 用法：Supabase 主控台 → SQL Editor，整份貼上執行。可以重複執行。
-- ============================================================================

alter table public.bulletin_posts
  add column if not exists link_label text,
  add column if not exists link_label_en text;
comment on column public.bulletin_posts.link_label is '連結按鈕上的字（例如「報名」「點餐」），發公告的人自己填';
comment on column public.bulletin_posts.link_label_en is '連結按鈕的英文（選填）';

-- 驗收：要是「是」
select '公告連結可以自己填按鈕文字' as 項目,
       case when exists (select 1 from information_schema.columns
                          where table_schema = 'public' and table_name = 'bulletin_posts' and column_name = 'link_label_en')
            then '是' else '否' end as 結果;
