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
    seed_key: 'release-2026-12-30-weekend-hours',
    title: '🛠️ What We Fixed：跨週末的請假時數',
    title_en: '🛠️ What We Fixed: Leave Hours Across Weekends',
    body: '',
    body_en: '',
    items: [
      { kind: 'fix', audience: 'employee', zh: '「請假紀錄清單」、「審核紀錄清單」和首頁「我的請假紀錄」裡跨週末的假，不會再把週末和國定假日算進時數（只是顯示錯，額度一直都是照上班日扣的）', en: 'Leave that spans a weekend no longer counts weekends and public holidays in its hours in “Leave History”, “Approval History” and on the home page (only the display was wrong; your balance was always counted by working days)' },
    ],
  },
  {
    seed_key: 'release-2026-12-21-proxy-na',
    title: '✨ What\'s New in the iDA App：職務代理人可以選 N/A',
    title_en: '✨ What\'s New in the iDA App: “N/A” for Proxy',
    body: '',
    body_en: '',
    items: [
      { kind: 'new', audience: 'employee', zh: '請假時職務代理人可以選「N/A」（選單最下面），送出後直接給主管審核，不用等代理人確認', en: 'When you request leave, you can now choose “N/A” as your proxy (at the bottom of the list). Your request goes straight to your approver, with no proxy confirmation' },
    ],
  },
  {
    seed_key: 'release-2026-12-11-leave-duplicates',
    title: '🛠️ What We Fixed：請假紀錄與重複假單',
    title_en: '🛠️ What We Fixed: Leave History and Duplicate Requests',
    body: '',
    body_en: '',
    items: [
      { kind: 'fix', audience: 'employee', zh: '「請假紀錄清單」看得到 2027 年的假了（之前年度只能選今年和前兩年，所以看起來像假單不見了）', en: 'You can now see your 2027 leave in “Leave History” (the year list used to show only this year and the two before, so it looked like your leave was missing)' },
      { kind: 'fix', audience: 'employee', zh: '「我的假期明細」和 Minimon 查餘額改成顯示 2027 年的額度與已用時數（大家已經在請 2027 年的假）', en: '“My Leave Balance” and the Minimon balance check now show your 2027 allowance and usage, since everyone is already booking 2027 leave' },
      { kind: 'fix', audience: 'employee', zh: '在 Minimon 送出假單時跳「錯誤」、再按一次，不會再變成兩張一樣的假單', en: 'If Minimon shows an error when you submit leave and you press Submit again, you no longer end up with two identical requests' },
      { kind: 'fix', audience: 'employee', zh: 'Minimon 送出表單時比較不會跳「系統錯誤」了', en: 'Minimon forms show “something went wrong” much less often' },
      { kind: 'new', audience: 'employee', zh: '同一段時間已經有假單（審核中或已核准）時，不能再請一次，系統會提示你去「假單管理」查看', en: 'If you already have leave (pending or approved) for the same time, you can’t request it again. You’ll be pointed to “Leave Management” to check it' },
      { kind: 'fix', audience: 'admin', zh: '新人用 Minimon 申請開通時按了兩次，不會再重複通知', en: 'If a new hire submits the Minimon sign-up form twice, HR is no longer notified twice' },
    ],
  },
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
