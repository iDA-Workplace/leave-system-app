-- ============================================================================
-- 系統更新公告：匿名意見箱（2026-12-04 合併的那一版）
-- ============================================================================
--
-- 規則（2026-12 使用者決定，寫在 CLAUDE.md）：每次合併新功能或修正 bug，都要在公告欄的
-- 「系統更新」發一則公告，並發到請假群組＋App 推播。
--   · 標題要活潑：新功能「✨ What's New in the iDA App：…」、修正「🛠️ What We Fixed：…」
--   · 每一項標 for 員工／for 管理員／for 老闆（audience），新功能或修正（kind: new／fix）
--   · 資料庫沒辦法自己發 Slack：合併後第一個打開公告欄的人，網站會順便請後台把
--     「7 天內、還沒發過」的系統更新發到群組（只會發一次）
--
-- 這支也把第一則系統更新（release-2026-12）的標題改成同樣的風格、英文潤飾。
-- 兩則都還沒發過群組，合併後會一起發到請假群組（各一則）。
--
-- 用法：Supabase 主控台 → SQL Editor，整份貼上執行。可以重複執行（內容以這支為準）。
-- ============================================================================

insert into public.bulletin_posts (seed_key, category, title, title_en, body, body_en, items)
values (
  'release-2026-12-04-suggestion-box', 'update',
  '✨ What''s New in the iDA App：匿名意見箱上線', '✨ What''s New in the iDA App: Anonymous Suggestion Box',
  '紙本的匿名信箱改成線上的了！建議、抱怨、檢舉都可以寫，內容只有老闆看得到，系統完全不記錄是誰寫的。',
  'Our paper suggestion box is now online! Share suggestions, complaints or reports. Only the boss can read them, and the app never records who wrote them.',
  '[
    {"kind": "new", "zh": "左側選單新增「意見箱」：匿名寫意見，一則最多 5,000 字", "en": "A new “Suggestion Box” in the side menu: write anonymously, up to 5,000 characters", "audience": "employee"},
    {"kind": "new", "zh": "在 Slack 私訊 Minimon「意見箱」，也可以寫意見、查看回覆", "en": "You can also DM Minimon “suggestion” in Slack to write a message or check replies", "audience": "employee"},
    {"kind": "new", "zh": "送出後會拿到一組匿名代碼，用它查看 Minimon 的回覆、接著補充", "en": "After sending, you’ll get an anonymous code to read Minimon’s replies and add follow-ups", "audience": "employee"},
    {"kind": "new", "zh": "意見箱的收件匣：以 Minimon 的名義回覆、標記已處理或封存；有新意見時 Minimon 會私訊通知", "en": "Suggestion inbox: reply as Minimon and mark messages as handled or archived; Minimon will DM you when something new arrives", "audience": "boss"},
    {"kind": "new", "zh": "系統更新公告現在也會發到 Slack 請假群組，並推播給大家", "en": "System update posts are now also shared in the Slack leave channel and sent as app notifications", "audience": "employee"}
  ]'::jsonb
)
on conflict (seed_key) do update set
  title = excluded.title, title_en = excluded.title_en, body = excluded.body, body_en = excluded.body_en, items = excluded.items;

-- 第一則系統更新：標題改成同樣風格、英文潤飾（內容不變）
update public.bulletin_posts set
  title = '✨ What''s New in the iDA App：近期新功能總整理',
  title_en = '✨ What''s New in the iDA App: Recent Features',
  body_en = 'Here’s everything we’ve added over the past few months. From now on, every update will be posted here under “System Update.”',
  items = '[
    {"kind": "new", "zh": "首頁新增「公告欄」：制度、系統更新、活動都會公告在這裡", "en": "A new bulletin board on the home page for policies, system updates and events", "audience": "employee"},
    {"kind": "new", "zh": "請假要填職務代理人，並由代理人先同意，假單才會送給主管簽核（在家工作也要）", "en": "Every leave request (including WFH) needs a proxy, who must agree before it goes to your approvers", "audience": "employee"},
    {"kind": "new", "zh": "假單一核准就會在 Slack 請假群組發「新增假期」；每天的請假名單多了「未來假期」", "en": "Approved leave is announced in the Slack leave channel right away, and the daily lists now include upcoming leave", "audience": "employee"},
    {"kind": "new", "zh": "App 通知：在「設定」開啟後，手機或電腦會收到推播，App 圖示會顯示待處理數字", "en": "App notifications: turn them on in Settings to get push notifications and a badge showing your to-dos", "audience": "employee"},
    {"kind": "new", "zh": "2027/1/1 起才能請假（2026 年的日期不能送出）", "en": "Leave can only be requested for dates on or after January 1, 2027", "audience": "employee"},
    {"kind": "new", "zh": "新同仁加入 Slack 後，可以直接跟 Minimon 申請開通系統帳號", "en": "New colleagues can ask Minimon in Slack to set up their account", "audience": "employee"},
    {"kind": "new", "zh": "按摩名額想讓給特定同仁時，可以請管理員在後台「換人」", "en": "To give your massage spot to a specific colleague, ask an admin to reassign it", "audience": "admin"}
  ]'::jsonb
where seed_key = 'release-2026-12';

-- 驗收：兩列都要是「是」
select '系統更新公告：匿名意見箱' as 項目,
       case when exists (select 1 from public.bulletin_posts where seed_key = 'release-2026-12-04-suggestion-box' and title like '✨ What''s New%') then '是' else '否' end as 結果
union all
select '第一則系統更新的新標題',
       case when exists (select 1 from public.bulletin_posts where seed_key = 'release-2026-12' and title like '✨ What''s New%') then '是' else '否' end;
