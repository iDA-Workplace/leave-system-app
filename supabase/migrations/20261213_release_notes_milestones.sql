-- ============================================================================
-- 系統更新公告：升級之路（2026-12-09 合併的那一版）
-- ============================================================================
--
-- 規則見 CLAUDE.md。使用者 2026-12-09 決定：這次只公告一項
--   「公告欄最上面新增『升級之路』，隨時看得到公司當年度的業績達成率」（for 員工・新功能），
--   主題叫「iDA升級之路」；
-- 老闆的編輯方式不公告，改由 Minimon 私訊老闆（另一支 20261213_milestone_intro_dm.sql）。
--
-- 合併後第一個打開公告欄的人，網站會請後台把這則發到請假群組＋App 推播（只會發一次）。
--
-- 用法：Supabase 主控台 → SQL Editor，整份貼上執行。可以重複執行（內容以這支為準）。
-- ============================================================================

insert into public.bulletin_posts (seed_key, category, title, title_en, body, body_en, items)
values (
  'release-2026-12-09-milestones', 'update',
  '✨ What''s New in the iDA App：iDA升級之路', '✨ What''s New in the iDA App: The iDA Road Map',
  '', null,
  '[
    {"kind": "new", "zh": "公告欄最上面新增「升級之路」，隨時看得到公司當年度的業績達成率", "en": "The new Road Map at the top of the bulletin board shows the company’s sales progress for the year at any time", "audience": "employee"}
  ]'::jsonb
)
on conflict (seed_key) do update set
  title = excluded.title, title_en = excluded.title_en, body = excluded.body, body_en = excluded.body_en, items = excluded.items;

-- 驗收：要是「是」
select '系統更新公告：升級之路' as 項目,
       case when exists (select 1 from public.bulletin_posts where seed_key = 'release-2026-12-09-milestones' and title like '✨ What''s New%') then '是' else '否' end as 結果;
