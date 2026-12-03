# 開發規則（給接手的開發者與 Claude）

## 每次合併都要發「系統更新」公告（2026-12 使用者決定）

只要合併新功能或修正 bug，都要在首頁公告欄的「系統更新」發一則公告，告訴大家這次新增了哪些功能、修正了哪些問題。

**發之前一定要先問使用者（2026-12 使用者決定）**：先把這次的變更列成草稿清單（每一項的中英文、for 誰、新功能或修正），
請使用者勾選哪些要公告、哪些不要，或整次都不發。沒有確認之前不要寫公告的 SQL。
原因：有些是使用者自己發現、趁大家還沒注意到就修好的小 bug，公告出來反而讓大家一頭霧水。

- 做法：每次改版附一支 migration（例如 `supabase/migrations/YYYYMMDD_release_notes_<主題>.sql`），
  `insert into public.bulletin_posts (seed_key, category, title, title_en, body, body_en, items) … on conflict (seed_key) do nothing`，
  `category` 用 `'update'`，`seed_key` 每次不一樣（例如 `release-2026-12-04-suggestion-box`）。範本見 `20261205_release_notes_suggestion_box.sql`。
- 標題要活潑（使用者決定）：新功能用「✨ What's New in the iDA App：<主題>」，修正用「🛠️ What We Fixed：<主題>」，
  英文標題同樣格式（`What's New in the iDA App: <Topic>`）。英文要檢查文法。
- `items` 每一項寫中英文，標 `audience`：`employee`（for 員工）、`admin`（for 管理員）、`boss`（for 老闆），
  以及 `kind`：`new`（新功能）或 `fix`（修正）。兩種都有時，網站與 Slack 會分成「✨ 新功能／🛠️ 修正」兩段。
- 發到 Slack：SQL 新增的公告沒辦法自己發 Slack。合併後第一個打開公告欄的人，網站會請後台把「7 天內、
  還沒發過」的系統更新發到請假群組＋App 推播（只會發一次）。不用另外做什麼。
- 用一般同仁看得懂的話寫，不寫技術細節。
- 部署步驟裡要列出這支 SQL，讓使用者在合併前執行。
