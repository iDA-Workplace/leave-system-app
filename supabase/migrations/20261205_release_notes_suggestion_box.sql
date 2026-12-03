-- ============================================================================
-- 系統更新公告：匿名意見箱（2026-12-04 合併的那一版）
-- ============================================================================
--
-- 規則（2026-12 使用者決定）：每次合併新功能或修正 bug，都要在公告欄的「系統更新」
-- 發一則公告，說明新增了哪些功能、修正了哪些問題；每一項標 for 員工／for 管理員／for 老闆。
-- 做法：每次改版附一支這樣的 migration（seed_key 不重複，重複執行也只會新增一次），部署時執行。
--
-- 用法：Supabase 主控台 → SQL Editor，整份貼上執行。可以重複執行。
-- ============================================================================

insert into public.bulletin_posts (seed_key, category, title, title_en, body, body_en, items)
values (
  'release-2026-12-04-suggestion-box', 'update',
  '系統更新：新增「匿名意見箱」', 'System update: anonymous suggestion box',
  '紙本的匿名信箱改成線上的了！建議、抱怨、檢舉都可以寫，內容只有老闆看得到，系統完全不記錄是誰寫的。',
  'The paper suggestion box is now online. Suggestions, complaints and reports go only to the boss, and the portal never records who wrote them.',
  '[
    {"zh": "左側選單新增「意見箱」：匿名寫意見，一則最多 5,000 字", "en": "New “Suggestion box” in the side menu: write anonymously, up to 5,000 characters", "audience": "employee"},
    {"zh": "Slack 私訊 Minimon「意見箱」也可以寫、也可以查看回覆", "en": "You can also DM Minimon “suggestion” in Slack to write or check replies", "audience": "employee"},
    {"zh": "送出後會拿到一組匿名代碼，用它查看回覆（以 Minimon 的名義）、接著補充", "en": "After sending you get an anonymous code to read replies (from Minimon) and add follow-ups", "audience": "employee"},
    {"zh": "意見箱的收件匣：以 Minimon 的名義回覆、標記已處理或封存；有新意見時 Minimon 會私訊通知", "en": "Suggestion inbox: reply as Minimon, mark handled or archive; Minimon DMs you when something new arrives", "audience": "boss"},
    {"zh": "公告欄的系統更新公告，現在可以標示「for 老闆」", "en": "System update posts can now be tagged “for the boss”", "audience": "admin"}
  ]'::jsonb
)
on conflict (seed_key) do nothing;

-- 驗收：要是「是」
select '系統更新公告：匿名意見箱' as 項目,
       case when exists (select 1 from public.bulletin_posts where seed_key = 'release-2026-12-04-suggestion-box') then '是' else '否' end as 結果;
