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
-- 合併後只有「匿名意見箱上線」這則會發到請假群組；第一則先暫停（hold），等使用者決定。
-- 使用者決定：這次用一篇文介紹，不列條列，也不寫老闆會回覆（統一由 Minimon 回覆）。
--
-- 用法：Supabase 主控台 → SQL Editor，整份貼上執行。可以重複執行（內容以這支為準）。
-- ============================================================================

insert into public.bulletin_posts (seed_key, category, title, title_en, body, body_en, items)
values (
  'release-2026-12-04-suggestion-box', 'update',
  '✨ What''s New in the iDA App：匿名意見箱上線', '✨ What''s New in the iDA App: Anonymous Suggestion Box',
  '紙本的匿名信箱正式搬到線上了！📮

現在左側選單多了「意見箱」，也可以直接在 Slack 上私訊 Minimon「意見箱」來寫。各種想說的話都可以匿名寫下來，一則最多 5,000 字。

系統完全不會記錄是誰寫的。送出後你會拿到一組匿名代碼，之後用這組代碼就能查看回覆、接著補充。所有匿名意見統一由 Minimon 回覆。

另外，首頁也新增了「公告欄」！之後公司的新制度、系統更新和各種活動，都會同時發在公告欄和 Slack 群組，記得常來看看喔。',
  'Our paper suggestion box has officially moved online! 📮

You’ll now find a “Suggestion Box” in the side menu, or you can DM Minimon “suggestion” in Slack. Whatever’s on your mind, you can write it down anonymously (up to 5,000 characters per message).

The app never records who wrote a message. After you send it, you’ll get an anonymous code that you can use to check replies and add follow-ups. All anonymous messages are answered by Minimon.

Also new: a Bulletin Board on the home page! From now on, new policies, system updates and company events will be posted on the Bulletin Board and in the Slack channel at the same time, so be sure to check it often.',
  null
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

-- 第一則先不要發到群組（使用者 2026-12-05：改好、確認後再決定）。
-- 'hold' 讓網站不會自動把它發出去；之後要發的話另外給一段 SQL 把它清掉
update public.bulletin_posts set slack_ts = 'hold'
 where seed_key = 'release-2026-12' and slack_ts is null;

-- 驗收：兩列都要是「是」
select '系統更新公告：匿名意見箱' as 項目,
       case when exists (select 1 from public.bulletin_posts where seed_key = 'release-2026-12-04-suggestion-box' and title like '✨ What''s New%') then '是' else '否' end as 結果
union all
select '第一則系統更新的新標題',
       case when exists (select 1 from public.bulletin_posts where seed_key = 'release-2026-12' and title like '✨ What''s New%') then '是' else '否' end;
