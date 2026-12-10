/**
 * 系統更新公告的草稿（2026-12 使用者決定，流程寫在 CLAUDE.md）。
 *
 * 每次改版，開發者把這次「所有」新功能、修正列在這裡，跟著程式一起合併。
 * 合併後，發布人（release_publishers）打開公告欄會看到草稿：可以改標題、開頭說明、每一項的中英文，
 * 勾選要發哪幾項 → 發布（請假群組＋App 推播），或「這次不發」。處理過的不會再出現。
 *
 *   seed_key   每份草稿不一樣（例如 release-2026-12-09-milestones）；以前用 SQL 發過同一個的也算處理過了
 *   title      新功能「✨ What's New in the iDA App：<主題>」、修正「🛠️ What We Fixed：<主題>」（英文同格式）
 *   body       開頭說明（選填）
 *   items      [{ kind: 'new' | 'fix', audience: 'employee' | 'admin' | 'boss', zh, en }]
 *
 * 用一般同仁看得懂的話寫，不寫技術細節。處理過很久的草稿可以刪掉。
 */
export const RELEASE_DRAFTS = [
  {
    seed_key: 'release-2026-12-09-pinned-focus',
    title: '✨ What\'s New in the iDA App：置頂公告更顯眼',
    title_en: '✨ What\'s New in the iDA App: Pinned Posts Stand Out',
    body: '',
    body_en: '',
    items: [
      { kind: 'new', audience: 'employee', zh: '置頂的公告在公告欄的「本週焦點」也會排在最上面，並標上 📌', en: 'Pinned posts now also appear at the top of “This week” on the bulletin board, marked with 📌' },
    ],
  },
  {
    seed_key: 'release-2026-12-09-milestones',
    title: '✨ What\'s New in the iDA App：iDA升級之路',
    title_en: '✨ What\'s New in the iDA App: The iDA Road Map',
    body: '',
    body_en: '',
    items: [
      { kind: 'new', audience: 'employee', zh: '公告欄最上面新增「升級之路」，隨時看得到公司當年度的業績達成率', en: 'The new Road Map at the top of the bulletin board shows the company’s sales progress for the year at any time' },
      { kind: 'new', audience: 'admin', zh: '系統更新公告改成合併後在公告欄確認：可以修改內容、勾選要發的項目再發布', en: 'System update posts are now reviewed on the bulletin board after each release: edit the text, tick what to announce, then post' },
    ],
  },
]
