// Slack 互動：在 Slack 裡送假單、在 Slack 裡審核假單。
//
// ⚠️ 這支跟另外三支 function 的結構不一樣：它「不」拆 _shared 共用檔，整支
// 是自給自足的單一檔案。原因是這支程式碼量大，如果比照其他支維護
// index.ts + standalone.ts 兩份副本，兩份遲早會改到不一致 —— 而這支牽涉
// 權限判斷，不一致的後果比其他支嚴重。單一檔案同時適用網頁編輯器貼上與
// CLI 部署，沒有副本要同步。
//
// ⚠️ 同理，下面的中英文字典是 _shared/i18n.ts 的複本，不是 import。改動
// 訊息文字時兩邊都要跟著改 —— 這是刻意接受的重複，換來的是這支跟其他三支
// 一樣可以整支貼進 Supabase 網頁編輯器，不必依賴多檔案匯入。
//
// ── 這支處理的三種請求 ─────────────────────────────────────────────
// 1. Events API（application/json）
//    - url_verification：Slack 設定 Request URL 時的握手
//    - message.im：同事私訊 bot 打「請假」→ 回一則帶按鈕的訊息
//      （Slack 規定：打字「不會」給 trigger_id，沒有 trigger_id 就不能彈出
//       表單視窗，所以一定要先回一顆按鈕讓使用者點）
// 2. Interactivity（application/x-www-form-urlencoded，payload=<json>）
//    - block_actions：點「填寫假單」「核准」「駁回」按鈕
//    - view_submission：送出假單表單、送出駁回理由
//
// ── 語言 ───────────────────────────────────────────────────────────
// 每則訊息都照「收件人自己」users.language 的設定發，不是看誰觸發動作 ——
// 核准假單的主管可能是中文介面，但假單是發給可能設定英文的申請人。對不到
// 系統帳號的人（resolveUser 找不到）一律用中文，因為那種情況根本不知道
// 對方是誰，無從得知語言偏好。公開頻道公告（今日臨時請假）沒有單一收件人，
// 語言固定，見 SLACK_CHANNEL_LANGUAGE（未設定＝中文，行為與改版前一致）。
//
// ── 資安 ───────────────────────────────────────────────────────────
// 這條路徑是「Slack 反過來打進我們的資料庫」，沒有任何登入狀態，用的是
// service role key（繞過所有 RLS）。所以每一個請求都必須：
//   a. 驗證簽章確認真的來自 Slack（不然任何人都能偽造請求核准假單）
//   b. 把 Slack user id 對應回系統帳號，對不到就拒絕
//   c. 動作發生的當下「重新」檢查權限與狀態，不信任按鈕上帶的任何資訊
//      （按鈕可能是三天前發的，那張假單早就在網頁上被處理掉了）
//
// ── 新人開通（2026-11）─────────────────────────────────────────────
// 新人加入 Slack（team_join 事件）→ 私訊歡迎訊息＋「填寫資料」按鈕 → 表單（姓名、email、
// 職稱、部門）→ 存進 onboarding_requests、私訊 HR 與管理員 → 他們在網頁「員工帳號管理 →
// 待開通」按開通（manage-users）。這些請求的人還沒有系統帳號，所以要在 resolveUser 之前處理。
// 找不到帳號的人私訊 bot 時，回覆裡也有同一顆按鈕（錯過歡迎訊息、或還沒開通的人可以從這裡申請）。
//
// ── App 推播（2026-11）─────────────────────────────────────────────
// 發給「別人」的私訊（待審核、已核准、已駁回、代登記、異議、代理人、按摩撞假）
// 都同時發 App 推播（pushTo，交給 send-push 那支發），沒有 Slack ID 但有開 App
// 通知的人也收得到。回覆給「正在 Slack 上操作的本人」的訊息不發推播 —— 他人就在 Slack 上。

import { createClient, type SupabaseClient } from 'https://esm.sh/@supabase/supabase-js@2'

const SLACK_API = 'https://slack.com/api'
const HOURS_PER_DAY = 8

function requireEnv(name: string): string {
  const v = Deno.env.get(name)
  if (!v) throw new Error(`缺少環境變數 ${name}`)
  return v
}

function adminClient(): SupabaseClient {
  return createClient(
    Deno.env.get('SUPABASE_URL')!,
    Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!,
    { auth: { persistSession: false } },
  )
}

// ===== 中英文字典（_shared/i18n.ts 的複本，見檔頭說明）=====

type Lang = 'zh' | 'en'

function normalizeLang(v: string | null | undefined): Lang {
  return v === 'en' ? 'en' : 'zh'
}

const T = {
  zh: {
    unknown_person: '（未知人員）',
    leave_fallback_type: '請假',
    all_day: '整日',
    full_day_marker: '　整天',
    digest_proxy_suffix: '（職務代理人：{name}）',
    days_unit: '{n} 天',
    hours_unit: '{n} 小時',
    multiday_range: '{range} 連假中',

    detail_requester: '*申請人:* {name}',
    detail_type: '*假別:* {type}',
    detail_date: '*休假日期:* {date}',
    detail_time: '*休假時間:* {time}',
    detail_hours: '*時數:* {duration}',
    detail_proxy: '*職務代理人:* {name}',
    detail_reason: '*事由:* {reason}',
    detail_reject_reason: '*駁回原因:* {reason}',

    new_request_text: '{name} 送出了一張待您審核的假單',
    new_request_heading: ':memo: *有一張假單待您審核*\n{detail}',
    btn_approve: '核准',
    btn_reject: '駁回',

    today_leave_text: '{name} 今天請假',
    today_leave_heading: ':bell: *今日臨時請假*\n{line}',
    today_leave_note: '此假單於今日上午的請假公告發出後才核准，故補發通知。',
    // 在家工作另外一組字：他有在工作，只是不在辦公室。用「請假」的字眼公告
    // 會讓同事以為今天找不到他。
    today_wfh_text: '{name} 今天在家工作',
    today_wfh_heading: ':house_with_garden: *今日在家工作*\n{line}',
    today_wfh_note: '此申請於今日上午的公告發出後才核准，故補發通知。仍可照常聯繫。',

    no_account_text: '找不到您的系統帳號',
    no_account_heading: ':warning: 找不到對應的系統帳號。新進同仁請按下面的按鈕填寫資料、申請開通；已經有帳號的話，請聯繫管理員在「員工帳號管理」補上您的 Slack User ID。',
    ask_leave_prompt_text: '要請假嗎？點下面的按鈕填寫假單。',
    ask_leave_prompt_heading: ':memo: 要請假嗎？點下面的按鈕填寫假單。',
    btn_fill_leave_form: '填寫假單',

    modal_leave_title: '請假申請',
    modal_submit: '送出',
    modal_cancel: '取消',

    // 匿名意見箱（2026-12）
    sg_prompt_text: '📮 匿名意見箱',
    sg_prompt_heading: ':mailbox_with_mail: *匿名意見箱*\n建議、抱怨、檢舉都可以寫，只有老闆看得到。系統不會記錄是誰寫的；送出後會拿到一組匿名代碼，用它查看 Minimon 的回覆。',
    sg_btn_write: '寫匿名意見',
    sg_btn_check: '用代碼查看回覆',
    sg_modal_title: '匿名意見箱',
    sg_modal_submit: '匿名送出',
    sg_modal_close: '關閉',
    sg_field_body: '你的意見（最多 5,000 字）',
    sg_field_hint: '系統不記錄是誰寫的，只有老闆看得到。內容的細節或寫作習慣可能讓人猜出是誰，請留意。',
    sg_done: ':white_check_mark: *已匿名送出，謝謝你！*\n\n你的匿名代碼：\n```{code}```\n請記下這組代碼：之後在這裡按「用代碼查看回覆」，或到系統的「意見箱」輸入代碼，就能看到 Minimon 的回覆、接著補充。\n代碼不見了就無法再查看這則意見。',
    sg_check_title: '查看匿名意見',
    sg_check_submit: '查看',
    sg_field_code: '匿名代碼',
    sg_err_code: '找不到這組代碼的意見，請再確認一次',
    sg_err_empty: '請先寫下你的意見',
    sg_err_failed: '送出失敗，請稍後再試',
    sg_status_open: '待處理',
    sg_status_handled: '已處理',
    sg_status_archived: '已封存',
    sg_thread_head: '*狀態：{status}*',
    sg_from_me: '*我*（{date}）',
    sg_from_minimon: '*Minimon*（{date}）',
    sg_truncated: '…（內容較長，完整內容請到系統的「意見箱」查看）',
    sg_has_gif: '_（這則有附 GIF，請到系統的「意見箱」查看）_',
    rm_confirmed: '✅ 已確認，{when} 會發出。',
    rm_skipped: '🚫 這次不發。',
    rm_not_yours: '這則提醒要由發公告的人確認。',
    rm_gone: '找不到這次提醒（可能已經刪除了）。',
    rm_changed: '✏️ 這次提醒或公告的內容改過了，會再私訊新的預覽給你確認。',
    rm_done: '這次提醒已經處理過了，不用再按。',
    sg_followup_submit: '送出補充',
    sg_field_followup: '補充（選填）',
    sg_followup_done: ':white_check_mark: 已送出補充。',
    field_leave_type: '假別',
    field_leave_type_placeholder: '請選擇',
    field_start_date: '開始日期',
    field_end_date: '結束日期',
    field_start_time: '開始時間',
    field_end_time: '結束時間',
    field_multiday_hint: '跨日請假時會忽略時間，整天計算',
    field_proxy: '職務代理人',
    field_proxy_placeholder: '請選擇',
    wfh_no_proxy_note: ':information_source: 在家工作不需要指定職務代理人 —— 人有在上班，只是不在辦公室。',
    field_reason: '事由',
    modal_attachment_hint: '附件請到管理系統網頁補上（Slack 表單不支援上傳檔案）。',

    err_end_before_start: '結束日期不能早於開始日期',
    err_all_holiday: '選的日期都是假日（國定假日或週末），不用請假',
    err_before_open: '系統從 {date} 起開放請假，這之前的假請用原本的方式申請',
    err_end_time_before_start: '結束時間必須晚於開始時間',
    err_no_flow: '您尚未被指定審核流程，請聯繫管理員設定。',
    err_submit_failed: '送出失敗：{msg}',
    err_leave_overlap: '這段時間已經有假單了（{range}），不能重複請。請到系統的「假單管理」查看',

    leave_submitted_text: '假單已送出',
    leave_submitted_heading: ':white_check_mark: *假單已送出*\n{detail}',
    leave_submitted_no_flow: '此流程不需簽核，已自動核准。',
    leave_submitted_pending: '已請職務代理人確認，確認後會送給主管審核；結果會在這裡通知您。',
    leave_submitted_to_approvers: '已送給主管審核，結果會在這裡通知您。',
    leave_submitted_approved: '不需要審核，已經核准了。',

    modal_reject_title: '駁回假單',
    modal_reject_submit: '送出駁回',
    field_reject_reason: '駁回原因',
    err_reject_reason_required: '請填寫駁回原因',

    approved_replace_text: '已核准',
    approved_replace_heading: ':white_check_mark: *已核准*\n{detail}',
    approved_stamp_final: '您已於 {stamp} 核准，流程已完成',
    approved_stamp_next: '您已於 {stamp} 核准，已轉交下一關',
    rejected_replace_text: '已駁回',
    rejected_replace_heading: ':x: *已駁回*\n{detail}',
    approved_dm_text: '您的假單已核准',
    approved_dm_heading: ':white_check_mark: *假單已核准*\n{detail}',
    rejected_dm_text: '您的假單已被駁回',
    rejected_dm_heading: ':x: *假單未通過*\n{detail}',

    proxy_text: '您被指定為 {name} 的職務代理人',
    proxy_heading: ':handshake: *您被指定為職務代理人*\n{detail}',
    proxy_note: '這張假單已核准，該時段請協助代理其職務。',
    proxy_request_text: '{name} 請你擔任職務代理人，請確認',
    proxy_request_heading: ':handshake: *{name} 請你擔任職務代理人*\n{detail}',
    proxy_request_note: '同意後假單會送給主管審核；不能代理請按「不能代理」並寫原因，假單會退回給申請人換人。也可以到管理系統首頁的「待你確認的職務代理」處理。',
    btn_proxy_accept: '同意代理',
    btn_proxy_decline: '不能代理',
    proxy_accepted_text: '已同意擔任職務代理人',
    proxy_accepted_heading: ':white_check_mark: *你已同意擔任職務代理人*\n{detail}',
    proxy_accepted_note_flow: '假單已送給主管審核，核准後會再通知你。',
    proxy_accepted_note_final: '這張假單不需要主管審核，已經核准，該時段請協助代理其職務。',
    proxy_declined_replace_text: '已回覆不能代理',
    proxy_declined_replace_heading: ':leftwards_arrow_with_hook: *你已回覆不能代理*\n{detail}',
    proxy_declined_text: '{proxy} 無法擔任你的職務代理人，假單已退回',
    proxy_declined_heading: ':leftwards_arrow_with_hook: *職務代理人無法代理，假單已退回*\n{detail}',
    proxy_declined_reason: '*原因:* {reason}',
    proxy_declined_note: '請到管理系統「假單管理」按「重新送出」，並換一位職務代理人。',
    modal_proxy_decline_title: '不能代理',
    modal_proxy_decline_submit: '送出',
    field_proxy_decline_reason: '原因（會告訴申請人）',
    err_proxy_decline_reason: '請寫原因，申請人才知道要怎麼調整。',
    proxy_guard_not_yours: '這張假單的職務代理人不是你，無法回覆。',
    proxy_guard_handled: '這張假單已經處理過了（可能已回覆、已收回或已退回），不需要再動作。',
    guard_proxy_pending: '這張假單還在等職務代理人確認，確認後才輪到簽核人。',
    err_proxy_required: '請選擇職務代理人',
    err_proxy_failed: '操作失敗，請稍後再試一次，或到網頁首頁操作。',
    proxy_withdrawn_text: '{name} 已收回假單，不需要再確認代理',
    proxy_withdrawn_heading: ':information_source: *此假單已被收回，不需要再確認代理*\n{detail}',

    // HR 代同仁登記請假
    ask_leave_prompt_heading_hr: ':memo: 要請假嗎？點下面的按鈕填寫假單。需要幫同仁補登記的話，按「代同仁登記」。',
    btn_hr_register: '代同仁登記',
    modal_hrreg_title: '代同仁登記請假',
    modal_hrreg_submit: '登記並通知',
    modal_hrreg_hint: '用於同仁口頭請假、事後沒有補假單的情況。登記後系統會私訊該同仁請他確認，{days} 天內未提出異議視同確認。',
    field_hrreg_for_whom: '幫誰登記',
    field_hrreg_select_person: '請選擇同仁',
    err_hrreg_not_allowed: '您沒有代同仁登記請假的權限。這個功能只開放給人資／財務角色。',
    hrreg_filed_text: '已完成代登記',
    hrreg_filed_heading: ':white_check_mark: *已完成代登記*\n{detail}',
    hrreg_filed_note: '已私訊 {name} 請他確認，並註明 {days} 天內未提出異議視同確認。若他提出異議，通知會回到這裡。',
    hrreg_dm_text: 'HR 幫你登記了一筆請假，請確認',
    hrreg_dm_heading: ':memo: *HR 幫你登記了一筆請假*\n{detail}',
    hrreg_dm_note: '⚠️ 內容正確請按「確認」；有誤請按「提出修改異議」並說明。*{deadline} 前未提出異議，視同確認。*',

    // 收回假單
    btn_withdraw: '收回假單',
    btn_refill: '重新填寫',
    withdraw_done_text: '假單已收回',
    withdraw_done_heading: ':leftwards_arrow_with_hook: *假單已收回*\n{detail}',
    withdraw_done_note: '這張假單不會再送給主管審核。日期或時間填錯的話，按下面的按鈕重填一張。',
    withdraw_guard_not_yours: '這不是您送出的假單，無法收回。',
    withdraw_guard_approved: '這張假單已經核准，不能收回。如果日期或時間有誤，請聯繫 HR 協助更正。',
    withdraw_guard_not_pending: '這張假單{status}，已經不能收回。',
    withdraw_guard_race: '這張假單剛剛已經被處理掉了（多半是簽核人同時按了核准），無法收回。請重新查看最新狀態。',
    approver_withdrawn_text: '{name} 已收回假單',
    approver_withdrawn_heading: ':leftwards_arrow_with_hook: *此假單已被收回*\n{detail}',
    approver_withdrawn_note: '申請人已自行收回，您不需要處理。',

    // 代登記假單的確認／異議
    btn_ack_confirm: '確認',
    btn_ack_dispute: '提出修改異議',
    ack_done_text: '已確認',
    ack_done_heading: ':white_check_mark: *你已確認這筆請假紀錄*\n{detail}',
    ack_done_stamp: '確認時間：{stamp}',
    modal_dispute_title: '提出修改異議',
    modal_dispute_submit: '送出異議',
    field_dispute_reason: '哪裡有誤？請說明',
    field_dispute_hint: '例如：日期不對、假別不對、這天我沒有請假。HR 會收到通知。',
    err_dispute_reason_required: '請說明哪裡有誤',
    dispute_done_text: '已送出異議',
    dispute_done_heading: ':triangular_flag_on_post: *已送出修改異議*\n{detail}',
    dispute_done_stamp: '已通知 HR，在處理完成前這筆不會自動視同確認。',
    dispute_hr_text: '{name} 對你登記的請假提出異議',
    dispute_hr_heading: ':triangular_flag_on_post: *有人對代登記的請假提出異議*\n{detail}',
    dispute_hr_reason: '*異議內容:* {reason}',
    dispute_hr_note: '這筆維持已核准、時數照算，系統不會自動更動。請確認後到管理系統修改或刪除。在處理完成前，它不會自動視同確認。',
    ack_guard_not_registered: '這筆不是 HR 代為登記的請假，不需要確認。',
    ack_guard_not_yours: '這筆不是登記給您的，無法代為確認。',
    ack_guard_already_acked: '這筆已經確認過了，不需要再按一次。',
    ack_guard_already_disputed: '您已經對這筆提出過異議，HR 正在處理中。',

    guard_not_found: '找不到這張假單，可能已被刪除。',
    guard_already_handled: '這張假單{status}，已由其他方式處理完畢，不需要再動作。',
    guard_no_flow: '這張假單沒有設定審核流程，請到系統處理。',
    guard_not_your_turn: '目前輪到第 {n} 關的簽核人處理，不是您。',
    status_approved: '已核准',
    status_rejected: '已駁回',
    status_withdrawn: '已由申請人收回',
    status_returned: '已逾期退回',

    balance_text: '{name} 的假期額度',
    balance_heading: ':bar_chart: *您的假期額度*（{year} 年度）\n{lines}',
    balance_no_limit: '• *{type}*　無年度上限',
    balance_line: '• *{type}*　可用 {n} 小時{days}',
    balance_days_suffix: '（{days} 天）',
    balance_days_hours_suffix: '（{days} 天 {hours} 小時）',
    balance_footer: '可用額度已扣除還在等簽核的假單。',
  },
  en: {
    unknown_person: '(unknown)',
    leave_fallback_type: 'Leave',
    all_day: 'All day',
    full_day_marker: '　All day',
    digest_proxy_suffix: ' (proxy: {name})',
    days_unit: '{n} days',
    hours_unit: '{n} hrs',
    multiday_range: '{range}',

    detail_requester: '*Employee:* {name}',
    detail_type: '*Leave type:* {type}',
    detail_date: '*Dates:* {date}',
    detail_time: '*Time:* {time}',
    detail_hours: '*Duration:* {duration}',
    detail_proxy: '*Proxy:* {name}',
    detail_reason: '*Reason:* {reason}',
    detail_reject_reason: '*Reason for rejection:* {reason}',

    new_request_text: '{name} submitted a leave request for your review',
    new_request_heading: ':memo: *A leave request needs your review*\n{detail}',
    btn_approve: 'Approve',
    btn_reject: 'Reject',

    today_leave_text: '{name} is on leave today',
    today_leave_heading: ':bell: *Same-day leave*\n{line}',
    today_leave_note: 'Approved after this morning’s leave announcement, so this is a follow-up notice.',
    today_wfh_text: '{name} is working from home today',
    today_wfh_heading: ':house_with_garden: *Working from home today*\n{line}',
    today_wfh_note: 'Approved after this morning’s announcement, so this is a follow-up notice. They are still reachable as usual.',

    no_account_text: 'We could not find your account',
    no_account_heading: ':warning: We could not match you to an account. New here? Click the button below to send your details and request an account. If you already have one, ask an administrator to add your Slack User ID under “Employee Accounts”.',
    ask_leave_prompt_text: 'Want to request leave? Click the button below to fill out the form.',
    ask_leave_prompt_heading: ':memo: Want to request leave? Click the button below to fill out the form.',
    btn_fill_leave_form: 'Fill out leave request',

    modal_leave_title: 'Leave Request',
    modal_submit: 'Submit',
    modal_cancel: 'Cancel',

    sg_prompt_text: '📮 Anonymous suggestion box',
    sg_prompt_heading: ':mailbox_with_mail: *Anonymous suggestion box*\nSuggestions, complaints and reports are welcome, and only the boss can read them. The portal never records who wrote it; you get an anonymous code to read Minimon’s replies.',
    sg_btn_write: 'Write anonymously',
    sg_btn_check: 'Check replies with a code',
    sg_modal_title: 'Suggestion box',
    sg_modal_submit: 'Send',
    sg_modal_close: 'Close',
    sg_field_body: 'Your message (up to 5,000 characters)',
    sg_field_hint: 'Nobody records who wrote it; only the boss can read it. Details or writing style may hint at who you are.',
    sg_done: ':white_check_mark: *Sent anonymously — thank you!*\n\nYour anonymous code:\n```{code}```\nKeep this code: tap “Check replies with a code” here, or enter it in the portal’s suggestion box, to read Minimon’s replies and add follow-ups.\nWithout the code you can’t see this message again.',
    sg_check_title: 'Check a message',
    sg_check_submit: 'Check',
    sg_field_code: 'Anonymous code',
    sg_err_code: 'No message found for this code',
    sg_err_empty: 'Please write your message first',
    sg_err_failed: 'Couldn’t send. Please try again later.',
    sg_status_open: 'Open',
    sg_status_handled: 'Handled',
    sg_status_archived: 'Archived',
    sg_thread_head: '*Status: {status}*',
    sg_from_me: '*Me* ({date})',
    sg_from_minimon: '*Minimon* ({date})',
    sg_truncated: '… (long message — see the portal’s suggestion box for the full text)',
    sg_has_gif: '_(This message includes a GIF — open the portal’s suggestion box to see it.)_',
    rm_confirmed: '✅ Confirmed. It will go out at {when}.',
    rm_skipped: '🚫 This reminder won’t be sent.',
    rm_not_yours: 'Only the person who posted the announcement can confirm this reminder.',
    rm_gone: 'This reminder no longer exists (it may have been deleted).',
    rm_changed: '✏️ The reminder or announcement changed. You’ll get a new preview to confirm.',
    rm_done: 'This reminder has already been handled.',
    sg_followup_submit: 'Send follow-up',
    sg_field_followup: 'Follow-up (optional)',
    sg_followup_done: ':white_check_mark: Follow-up sent.',
    field_leave_type: 'Leave type',
    field_leave_type_placeholder: 'Select',
    field_start_date: 'Start date',
    field_end_date: 'End date',
    field_start_time: 'Start time',
    field_end_time: 'End time',
    field_multiday_hint: 'Time is ignored for multi-day leave — it is counted as full days',
    field_proxy: 'Proxy',
    field_proxy_placeholder: 'Choose',
    wfh_no_proxy_note: ':information_source: Working from home needs no proxy — you are still working, just not in the office.',
    field_reason: 'Reason',
    modal_attachment_hint: 'Attach files from the Management Portal website — the Slack form does not support uploads.',

    err_end_before_start: 'End date cannot be earlier than start date',
    err_all_holiday: 'Every selected day is a holiday or weekend — no leave needed',
    err_before_open: 'Leave requests in this system start from {date}. For earlier dates, please use the previous process.',
    err_end_time_before_start: 'End time must be later than start time',
    err_no_flow: 'No approval flow has been assigned to you. Please contact an administrator.',
    err_submit_failed: 'Submission failed: {msg}',
    err_leave_overlap: 'You already have leave during this time ({range}). Check “Leave Management” in the portal.',

    leave_submitted_text: 'Leave request submitted',
    leave_submitted_heading: ':white_check_mark: *Leave request submitted*\n{detail}',
    leave_submitted_no_flow: 'No approval is required for this flow — it was approved automatically.',
    leave_submitted_pending: 'Your proxy has been asked to confirm; after that it goes to the approvers. You’ll be notified here with the result.',
    leave_submitted_to_approvers: 'It has gone to your approvers. You’ll be notified here with the result.',
    leave_submitted_approved: 'No approval needed — it’s already approved.',

    modal_reject_title: 'Reject Leave Request',
    modal_reject_submit: 'Submit rejection',
    field_reject_reason: 'Reason for rejection',
    err_reject_reason_required: 'Please enter a reason for rejection',

    approved_replace_text: 'Approved',
    approved_replace_heading: ':white_check_mark: *Approved*\n{detail}',
    approved_stamp_final: 'You approved this at {stamp} — the review is complete',
    approved_stamp_next: 'You approved this at {stamp} — passed to the next approver',
    rejected_replace_text: 'Rejected',
    rejected_replace_heading: ':x: *Rejected*\n{detail}',
    approved_dm_text: 'Your leave request was approved',
    approved_dm_heading: ':white_check_mark: *Leave request approved*\n{detail}',
    rejected_dm_text: 'Your leave request was rejected',
    rejected_dm_heading: ':x: *Leave request rejected*\n{detail}',

    proxy_text: 'You have been assigned as {name}’s proxy',
    proxy_heading: ':handshake: *You’ve been assigned as a proxy*\n{detail}',
    proxy_note: 'This leave request has been approved — please cover their responsibilities during that time.',
    proxy_request_text: '{name} asked you to be their proxy — please confirm',
    proxy_request_heading: ':handshake: *{name} asked you to be their proxy*\n{detail}',
    proxy_request_note: 'Once you agree, the request goes to the approvers. If you can’t cover, click “Can’t cover” and give a reason — the request goes back to them to pick someone else. You can also respond under “Proxy requests for you” on the portal homepage.',
    btn_proxy_accept: 'I’ll cover',
    btn_proxy_decline: 'Can’t cover',
    proxy_accepted_text: 'You agreed to be the proxy',
    proxy_accepted_heading: ':white_check_mark: *You agreed to be the proxy*\n{detail}',
    proxy_accepted_note_flow: 'The request has gone to the approvers. You’ll be notified once it’s approved.',
    proxy_accepted_note_final: 'This request needs no approval and is now approved — please cover their responsibilities during that time.',
    proxy_declined_replace_text: 'You said you can’t cover',
    proxy_declined_replace_heading: ':leftwards_arrow_with_hook: *You said you can’t cover*\n{detail}',
    proxy_declined_text: '{proxy} can’t be your proxy — your request was returned',
    proxy_declined_heading: ':leftwards_arrow_with_hook: *Your proxy can’t cover — request returned*\n{detail}',
    proxy_declined_reason: '*Reason:* {reason}',
    proxy_declined_note: 'Go to “My Leave” in the portal, click “Resubmit” and choose another proxy.',
    modal_proxy_decline_title: 'Can’t cover',
    modal_proxy_decline_submit: 'Submit',
    field_proxy_decline_reason: 'Reason (shared with the requester)',
    err_proxy_decline_reason: 'Please give a reason so they know what to change.',
    proxy_guard_not_yours: 'You are not the proxy for this request.',
    proxy_guard_handled: 'This request has already been handled (answered, withdrawn or returned) — nothing more to do.',
    guard_proxy_pending: 'This request is still waiting for the proxy to confirm; approvers come after that.',
    err_proxy_required: 'Please choose a proxy',
    err_proxy_failed: 'Something went wrong. Please try again later or use the portal homepage.',
    proxy_withdrawn_text: '{name} withdrew the request — no need to confirm',
    proxy_withdrawn_heading: ':information_source: *This request was withdrawn — no need to confirm*\n{detail}',

    ask_leave_prompt_heading_hr: ':memo: Want to request leave? Use the button below. To file a record on a colleague’s behalf, use “File for a colleague”.',
    btn_hr_register: 'File for a colleague',
    modal_hrreg_title: 'File leave for a colleague',
    modal_hrreg_submit: 'File and notify',
    modal_hrreg_hint: 'For when someone told you about their leave verbally and never filed a request. They will be notified to confirm — if they raise no objection within {days} days, it counts as confirmed.',
    field_hrreg_for_whom: 'File for',
    field_hrreg_select_person: 'Select a colleague',
    err_hrreg_not_allowed: 'You do not have permission to file leave for colleagues. This is limited to HR / finance roles.',
    hrreg_filed_text: 'Leave record filed',
    hrreg_filed_heading: ':white_check_mark: *Leave record filed*\n{detail}',
    hrreg_filed_note: '{name} has been asked to confirm, and told that raising no objection within {days} days counts as confirmed. If they object, you will be notified here.',
    hrreg_dm_text: 'HR filed a leave record for you — please confirm',
    hrreg_dm_heading: ':memo: *HR filed a leave record for you*\n{detail}',
    hrreg_dm_note: '⚠️ If this is correct, click “Confirm”. If not, click “Raise an objection” and explain. *If you raise no objection before {deadline}, this counts as confirmed.*',

    btn_withdraw: 'Withdraw request',
    btn_refill: 'Submit a new one',
    withdraw_done_text: 'Leave request withdrawn',
    withdraw_done_heading: ':leftwards_arrow_with_hook: *Leave request withdrawn*\n{detail}',
    withdraw_done_note: 'This request will no longer go to your manager. If the dates or times were wrong, use the button below to submit a new one.',
    withdraw_guard_not_yours: 'This is not your leave request, so you cannot withdraw it.',
    withdraw_guard_approved: 'This request has already been approved and cannot be withdrawn. If the dates or times are wrong, contact HR to have it corrected.',
    withdraw_guard_not_pending: 'This request is {status}, so it can no longer be withdrawn.',
    withdraw_guard_race: 'This request was just handled (most likely an approver clicked Approve at the same moment), so it could not be withdrawn. Please check its current status.',
    approver_withdrawn_text: '{name} withdrew their leave request',
    approver_withdrawn_heading: ':leftwards_arrow_with_hook: *This request has been withdrawn*\n{detail}',
    approver_withdrawn_note: 'The requester withdrew it themselves — no action needed.',

    btn_ack_confirm: 'Confirm',
    btn_ack_dispute: 'Raise an objection',
    ack_done_text: 'Confirmed',
    ack_done_heading: ':white_check_mark: *You confirmed this leave record*\n{detail}',
    ack_done_stamp: 'Confirmed at {stamp}',
    modal_dispute_title: 'Raise an objection',
    modal_dispute_submit: 'Submit objection',
    field_dispute_reason: 'What is wrong? Please explain',
    field_dispute_hint: 'For example: wrong date, wrong leave type, I was not on leave that day. HR will be notified.',
    err_dispute_reason_required: 'Please explain what is wrong',
    dispute_done_text: 'Objection submitted',
    dispute_done_heading: ':triangular_flag_on_post: *Objection submitted*\n{detail}',
    dispute_done_stamp: 'HR has been notified. This record will not auto-confirm while it is being sorted out.',
    dispute_hr_text: '{name} raised an objection to a leave record you filed',
    dispute_hr_heading: ':triangular_flag_on_post: *Objection to an HR-filed leave record*\n{detail}',
    dispute_hr_reason: '*Objection:* {reason}',
    dispute_hr_note: 'The record stays approved and still counts toward their balance — nothing changes automatically. Please review it in the Management Portal and edit or delete it. It will not auto-confirm until this is resolved.',
    ack_guard_not_registered: 'This leave request was not filed by HR, so there is nothing to confirm.',
    ack_guard_not_yours: 'This record was not filed for you, so you cannot confirm it.',
    ack_guard_already_acked: 'This record has already been confirmed — no need to do it again.',
    ack_guard_already_disputed: 'You already raised an objection to this record. HR is looking into it.',

    guard_not_found: 'This leave request could not be found — it may have been deleted.',
    guard_already_handled: 'This leave request is {status} and has already been handled elsewhere — no action needed.',
    guard_no_flow: 'This leave request has no approval flow set. Please handle it in the system.',
    guard_not_your_turn: 'It is currently step {n}’s approver’s turn, not yours.',
    status_approved: 'approved',
    status_rejected: 'rejected',
    status_withdrawn: 'withdrawn by the requester',
    status_returned: 'returned as overdue',

    balance_text: '{name}’s leave balance',
    balance_heading: ':bar_chart: *Your leave balance* ({year})\n{lines}',
    balance_no_limit: '• *{type}*　no annual limit',
    balance_line: '• *{type}*　{n} hours available{days}',
    balance_days_suffix: ' ({days} days)',
    balance_days_hours_suffix: ' ({days} days {hours} hrs)',
    balance_footer: 'Available quota already excludes leave that is still pending approval.',
  },
} as const

type MsgKey = keyof typeof T['zh']

function t(lang: Lang, key: MsgKey, params?: Record<string, string | number>): string {
  let text: string = T[lang]?.[key] ?? T.zh[key] ?? key
  if (params) {
    for (const [name, value] of Object.entries(params)) {
      text = text.split(`{${name}}`).join(String(value))
    }
  }
  return text
}

/** 公開頻道公告固定用哪個語言：沒設定環境變數就維持全部中文。 */
function channelLang(): Lang {
  return normalizeLang(Deno.env.get('SLACK_CHANNEL_LANGUAGE'))
}

// ===== Slack API =====

async function callSlack(method: string, payload: unknown) {
  const res = await fetch(`${SLACK_API}/${method}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      Authorization: `Bearer ${requireEnv('SLACK_BOT_TOKEN')}`,
    },
    body: JSON.stringify(payload),
  })
  // Slack 失敗時照樣回 HTTP 200，錯誤在 body.ok / body.error
  const body = await res.json()
  if (!body.ok) console.error(`Slack ${method} 失敗：${body.error}`)
  return body
}

// ===== Slack 表單只算一次（2026-12） =====
//
// Slack 只等 3 秒：系統剛睡醒時回得慢，Slack 會跳「系統錯誤」，但其實已經存好了，同仁再按一次就變兩筆。
// 同一個表單（view.id）按第二次：第一次存好了 → 直接關掉表單；第一次還在處理 → 等一下（最多約 2 秒）；
// 第一次失敗了（紀錄被拿掉）→ 照常處理。

async function claimForm(db: SupabaseClient, viewId: string | undefined, kind: string): Promise<'new' | 'done'> {
  if (!viewId) return 'new'
  for (let i = 0; i < 10; i++) {
    const { error } = await db.from('slack_form_submissions').insert({ view_id: viewId, kind })
    if (!error) return 'new'
    const { data } = await db.from('slack_form_submissions').select('created_id').eq('view_id', viewId).maybeSingle()
    if (data?.created_id) return 'done'
    if (data) await new Promise(r => setTimeout(r, 250))
  }
  return 'done'
}
async function finishForm(db: SupabaseClient, viewId: string | undefined, createdId: string) {
  if (!viewId) return
  await db.from('slack_form_submissions').update({ created_id: createdId }).eq('view_id', viewId)
  // 順便清掉一天以前的紀錄
  background((async () => { await db.from('slack_form_submissions').delete().lt('created_at', new Date(Date.now() - 86400000).toISOString()) })())
}
async function dropForm(db: SupabaseClient, viewId: string | undefined) {
  if (viewId) await db.from('slack_form_submissions').delete().eq('view_id', viewId)
}

/** 資料庫擋下的錯誤 → 給同仁看的字（時間重疊的假單） */
function leaveErrorText(lang: Lang, message: string): string {
  const m = /leave_overlap:(\d{4}\/\d{2}\/\d{2})~(\d{4}\/\d{2}\/\d{2})/.exec(message)
  if (m) return t(lang, 'err_leave_overlap', { range: m[1] === m[2] ? m[1] : `${m[1]}～${m[2]}` })
  return t(lang, 'err_submit_failed', { msg: message })
}

/** 用 response_url 覆蓋原本那則訊息（把按鈕換掉，避免重複點）。 */
async function replaceMessage(responseUrl: string, text: string, blocks: unknown[]) {
  await fetch(responseUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ replace_original: true, text, blocks }),
  })
}

const section = (md: string) => ({ type: 'section', text: { type: 'mrkdwn', text: md } })
const contextLine = (md: string) => ({ type: 'context', elements: [{ type: 'mrkdwn', text: md }] })

// ===== 背景工作 =====

declare const EdgeRuntime: { waitUntil?: (p: Promise<unknown>) => void } | undefined

/**
 * 把工作丟到「回應送出之後」才跑。
 *
 * Slack 規定表單送出（view_submission）與按鈕點擊（block_actions）都必須在
 * 3 秒內收到回應，否則使用者畫面會跳出「連線時遇到一些問題」—— 即使我們的
 * 工作其實已經成功。發通知要打好幾次 Slack API，很容易就超過 3 秒，所以
 * 凡是「使用者不需要等結果」的事（發通知、更新原訊息）一律丟到背景，
 * 只有「決定表單要不要關掉／顯示錯誤」的事才同步做完。
 */
function background(p: Promise<unknown>) {
  const task = p.catch(e => console.error('背景工作失敗：', e))
  if (typeof EdgeRuntime !== 'undefined' && EdgeRuntime?.waitUntil) EdgeRuntime.waitUntil(task)
}

// ===== 簽章驗證 =====

async function verifySignature(req: Request, rawBody: string): Promise<boolean> {
  const ts = req.headers.get('x-slack-request-timestamp')
  const sig = req.headers.get('x-slack-signature')
  if (!ts || !sig) return false

  // 重放攻擊防護：超過 5 分鐘的請求一律不收
  if (Math.abs(Date.now() / 1000 - Number(ts)) > 300) return false

  const enc = new TextEncoder()
  const key = await crypto.subtle.importKey(
    'raw', enc.encode(requireEnv('SLACK_SIGNING_SECRET')),
    { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'],
  )
  const mac = await crypto.subtle.sign('HMAC', key, enc.encode(`v0:${ts}:${rawBody}`))
  const expected = 'v0=' + [...new Uint8Array(mac)].map(b => b.toString(16).padStart(2, '0')).join('')

  // 長度不同直接失敗；長度相同時逐字比較但不提早跳出，避免用回應時間反推簽章
  if (expected.length !== sig.length) return false
  let diff = 0
  for (let i = 0; i < expected.length; i++) diff |= expected.charCodeAt(i) ^ sig.charCodeAt(i)
  return diff === 0
}

// ===== 請假時數（與網頁版 lib/leaveEntitlements.js 同一套算法）=====

function calcHours(start: string, end: string): number {
  const [sh, sm] = start.split(':').map(Number)
  const [eh, em] = end.split(':').map(Number)
  const startMin = sh * 60 + sm
  const endMin = eh * 60 + em
  if (endMin <= startMin) return 0
  let total = endMin - startMin
  const overlapStart = Math.max(startMin, 12 * 60)
  const overlapEnd = Math.min(endMin, 13 * 60)
  if (overlapEnd > overlapStart) total -= (overlapEnd - overlapStart)
  return Math.max(0, total / 60)
}

// ── 國定假日（2026-11）──────────────────────────────────────────
// 上班日 = 週一～週五而且不在 holidays（is_holiday = true）。每個請求開始時 ensureHolidays()，
// 同一個執行個體 10 分鐘內共用（Slack 要求 3 秒內回應，不每次都查）。讀失敗就當作沒有假日。
let HOLIDAYS = new Set<string>()
let holidaysAt = 0
async function ensureHolidays(db: SupabaseClient) {
  if (Date.now() - holidaysAt < 10 * 60_000) return
  const { data, error } = await db.from('holidays').select('date').eq('is_holiday', true)
  if (error) { console.error('讀取國定假日失敗：', error.message); return }
  HOLIDAYS = new Set((data ?? []).map((r: { date: string }) => r.date))
  holidaysAt = Date.now()
}
function isWorkday(date: string): boolean {
  const dow = new Date(`${date}T00:00:00Z`).getUTCDay()
  return dow !== 0 && dow !== 6 && !HOLIDAYS.has(date)
}

/** 上班日天數（扣掉週末與國定假日）。與網頁版 lib/holidays.js 同一套算法。 */
function countWorkdays(startDate: string, endDate: string): number {
  let count = 0
  const current = new Date(`${startDate.slice(0, 10)}T00:00:00Z`)
  const end = new Date(`${(endDate || startDate).slice(0, 10)}T00:00:00Z`)
  while (current <= end) {
    if (isWorkday(current.toISOString().slice(0, 10))) count++
    current.setUTCDate(current.getUTCDate() + 1)
  }
  return count
}

function leaveRequestHours(r: { hours: number | null; start_date: string; end_date: string }): number {
  if (r.hours != null) return Number(r.hours)
  return countWorkdays(r.start_date, r.end_date) * HOURS_PER_DAY
}

// 送出假單前的額度檢查（checkQuota）在 2026-09 移除了：需求改成「額度用完
// 仍然可以請，不擋」，網頁版送出那段也一起拿掉了。這支只服務那條擋下來的
// 路徑，留著就是沒人呼叫的死碼。原始實作在 git 歷史裡（搜 quota_exceeded）。

// ===== 共用查詢 =====

/** Slack 帳號 → 系統帳號。對不到就是不認識的人，一律拒絕。 */
async function resolveUser(db: SupabaseClient, slackUserId: string) {
  const { data } = await db
    .from('users')
    .select('id, full_name, slack_user_id, default_flow_id, is_active, language, is_finance, is_admin, no_proxy')
    .eq('slack_user_id', slackUserId)
    .maybeSingle()
  if (!data || data.is_active === false) return null
  return data
}

const LEAVE_SELECT = `
  id, start_date, end_date, start_time, end_time, hours, reason, status, flow_id, current_step,
  proxy_status, proxy_comment, proxy_user_id,
  registered_by, acknowledged_at, disputed_at, approver_message_refs,
  requester:users!leave_requests_requester_id_fkey(id, full_name, department, slack_user_id, language),
  proxy:users!leave_requests_proxy_user_id_fkey(id, full_name, slack_user_id, language),
  leave_type:leave_types(name, name_en, is_wfh)
`

/** 一則已經發出去的待審核通知的位置。lang 一起記，改寫時才不會變成另一種語言。 */
// proxy：這則是發給職務代理人的（改寫時只能放基本資料，不能放事由）
interface ApproverMessageRef { channel: string; ts: string; lang: Lang; proxy?: boolean }

interface LeaveRow {
  id: string; start_date: string; end_date: string
  start_time: string | null; end_time: string | null
  hours: number | null; reason: string | null; status: string
  flow_id: string | null; current_step: number | null
  // 職務代理人確認（2026-11）
  proxy_status?: string | null; proxy_comment?: string | null; proxy_user_id?: string | null
  // HR 代登記的假單才有值，見 migration 20260915_hr_registered_leave 與
  // 20260916_hr_registered_leave_dispute
  registered_by?: string | null
  acknowledged_at?: string | null
  disputed_at?: string | null
  // 待審核通知發到 Slack 的哪幾則訊息，見 migration 20260916_approver_message_refs
  approver_message_refs?: ApproverMessageRef[] | null
  requester?: { id: string; full_name: string; department: string | null; slack_user_id: string | null; language?: string | null } | null
  proxy?: { id?: string; full_name: string; slack_user_id?: string | null; language?: string | null } | null
  leave_type?: { name: string; name_en?: string | null; is_wfh?: boolean | null } | null
}

// ===== 假單的文字呈現（與 _shared/leave.ts 同一套規則）=====

/** 滿 8 小時就算請整天，未滿都算半天（使用者定義）。 */
const FULL_DAY_HOURS = 8

function isMultiDay(l: LeaveRow): boolean {
  return !!l.end_date && l.end_date > l.start_date
}

function isFullDay(l: LeaveRow): boolean {
  return isMultiDay(l) || (l.hours ?? FULL_DAY_HOURS) >= FULL_DAY_HOURS
}

const shortDate = (d: string) => `${Number(d.slice(5, 7))}/${Number(d.slice(8, 10))}`
const hhmm = (time: string) => time.slice(0, 5)

/** 假別名稱：跟網頁版的 leaveTypeName() 同一套規則 —— 英文模式沒填 name_en 就沿用中文名。 */
function leaveTypeName(l: LeaveRow, lang: Lang): string {
  if (!l.leave_type) return t(lang, 'leave_fallback_type')
  if (lang === 'en' && l.leave_type.name_en) return l.leave_type.name_en
  return l.leave_type.name || t(lang, 'leave_fallback_type')
}

/** 「8/17」或「8/17 ~ 8/19」 */
function dateLabel(l: LeaveRow): string {
  return isMultiDay(l) ? `${shortDate(l.start_date)} ~ ${shortDate(l.end_date)}` : shortDate(l.start_date)
}

/** 「08:30-17:30」；多日假沒有時間意義，寫「整日」。 */
function timeLabel(l: LeaveRow, lang: Lang): string {
  if (isMultiDay(l)) return t(lang, 'all_day')
  if (l.start_time && l.end_time) return `${hhmm(l.start_time)}-${hhmm(l.end_time)}`
  return t(lang, 'all_day')
}

/** 連續一天以上一律用天數表示，單日才用小時。 */
function durationLabel(l: LeaveRow, lang: Lang): string {
  if (isMultiDay(l)) return t(lang, 'days_unit', { n: countWorkdays(l.start_date, l.end_date) })
  return t(lang, 'hours_unit', { n: l.hours ?? FULL_DAY_HOURS })
}

/** 單張假單的條列式明細。`extra` 補該情境專屬的欄位（例如駁回原因）。 */
function leaveDetailLines(l: LeaveRow, lang: Lang, extra: string[] = []): string {
  const lines = [
    t(lang, 'detail_requester', { name: l.requester?.full_name ?? '—' }),
    t(lang, 'detail_type', { type: leaveTypeName(l, lang) }),
    t(lang, 'detail_date', { date: dateLabel(l) }),
    t(lang, 'detail_time', { time: timeLabel(l, lang) }),
    t(lang, 'detail_hours', { duration: durationLabel(l, lang) }),
  ]
  // 沒填代理人就整行不顯示，不要留一行「無」佔版面
  if (l.proxy?.full_name) lines.push(t(lang, 'detail_proxy', { name: l.proxy.full_name }))
  if (l.reason) lines.push(t(lang, 'detail_reason', { reason: l.reason }))
  return [...lines, ...extra].join('\n')
}

/** 給職務代理人看的版本：只有誰、什麼假、哪天、幾點、多久（2026-11：代理人看不到事由與附件）。 */
function proxyDetailLines(l: LeaveRow, lang: Lang, extra: string[] = []): string {
  return [
    t(lang, 'detail_requester', { name: l.requester?.full_name ?? '—' }),
    t(lang, 'detail_type', { type: leaveTypeName(l, lang) }),
    t(lang, 'detail_date', { date: dateLabel(l) }),
    t(lang, 'detail_time', { time: timeLabel(l, lang) }),
    t(lang, 'detail_hours', { duration: durationLabel(l, lang) }),
    ...extra,
  ].join('\n')
}

/** 頻道公告用的精簡單行（不含部門）。 */
function digestLine(l: LeaveRow, lang: Lang, { markFullDay = false } = {}): string {
  // 請假人後面加上職務代理人（2026-11 使用者要求；HR 代登沒填代理人的就不加）
  const name = (l.requester?.full_name ?? t(lang, 'unknown_person'))
    + (l.proxy?.full_name ? t(lang, 'digest_proxy_suffix', { name: l.proxy.full_name }) : '')
  const type = leaveTypeName(l, lang)
  if (isMultiDay(l)) return `• ${name}　${type}（${t(lang, 'multiday_range', { range: dateLabel(l) })}）`
  // 整天卻什麼都不寫，看起來像資訊漏掉（未滿 8 小時的會顯示時間範圍）
  if (isFullDay(l)) return `• ${name}　${type}${markFullDay ? t(lang, 'full_day_marker') : ''}`
  return `• ${name}　${type}　${timeLabel(l, lang)}`
}

/**
 * 開放請假的第一天（2026-11 使用者決定）：開始日期在這之前的假一律不能送出、
 * HR 也不能代登記（2026 年的假之後也不能補請）。資料庫也會擋（migration
 * 20261120_leave_from_2027.sql）。改這個日期的話，那支 migration 與網站的
 * src/lib/leavePolicy.js 也要一起改。
 */
const LEAVE_OPEN_FROM = '2027-01-01'

/** 表單的預設日期：今天，但不早於開放請假的第一天。 */
function firstLeaveDay(today: string): string {
  return today < LEAVE_OPEN_FROM ? LEAVE_OPEN_FROM : today
}

function dm(slackUserId: string, text: string, blocks: unknown[]) {
  return callSlack('chat.postMessage', { channel: slackUserId, text, blocks, unfurl_links: false })
}

// ---- App 推播（與 _shared/push.ts 同一份邏輯；這支刻意不 import 共用檔，見檔頭）----

interface PushOptions { url: string; tag?: string; todo?: boolean }

/** 同一則 Slack 訊息也發成 App 推播。失敗只記 log，絕不影響 Slack 與原本的流程。 */
async function pushTo(userIds: (string | null | undefined)[], text: string, blocks: unknown[], opts: PushOptions) {
  const ids = [...new Set(userIds.filter((x): x is string => !!x))]
  const url = Deno.env.get('SUPABASE_URL')
  const key = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')
  if (ids.length === 0 || !url || !key) return
  try {
    const res = await fetch(`${url}/functions/v1/send-push`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'send', user_ids: ids, ...slackToPush(text, blocks), ...opts }),
      signal: AbortSignal.timeout(15_000),
    })
    const body = await res.text()
    if (!res.ok) console.error(`推播失敗 ${res.status}: ${body.slice(0, 300)}`)
  } catch (e) {
    console.error('推播失敗', e)
  }
}

/** Slack 訊息 → 推播文字：標題用 Slack 的 text，內文是各段文字去掉 Slack 格式。 */
function slackToPush(text: string, blocks?: unknown[]) {
  const parts: string[] = []
  for (const b of (blocks ?? []) as { type?: string; text?: { text?: string }; elements?: { text?: string }[] }[]) {
    if (b?.type === 'section' && b.text?.text) parts.push(b.text.text)
    else if (b?.type === 'context') for (const e of b.elements ?? []) if (e?.text) parts.push(e.text)
  }
  const lines = parts.join('\n').split('\n')
  if (lines.length > 1 && /^\s*(:[a-z0-9_+-]+:\s*|\p{Extended_Pictographic}\s*)?\*[^*]+\*\s*$/u.test(lines[0])) lines.shift()
  const body = lines.map(pushPlain).filter(Boolean).join('\n')
  return { title: pushPlain(text), body: body.length > 600 ? body.slice(0, 599) + '…' : body }
}

function pushPlain(s: string): string {
  return s
    .replace(/<([^|>]+)\|([^>]+)>/g, '$2')
    .replace(/<[@#!][^>]*>/g, '')
    .replace(/<(https?:[^>]+)>/g, '$1')
    .replace(/:[a-z0-9_+-]+:/g, '')
    .replace(/[*~`]/g, '')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&')
    .replace(/[ \t]+/g, ' ')
    .trim()
}

/** 私訊（有 Slack ID 才發）＋ App 推播（有系統帳號才發）。 */
async function dmAndPush(
  person: { id?: string | null; slack_user_id?: string | null } | null | undefined,
  text: string, blocks: unknown[], opts: PushOptions,
) {
  const slack = person?.slack_user_id?.trim()
  const res = slack ? await dm(slack, text, blocks) : null
  await pushTo([person?.id], text, blocks, opts)
  return res
}

/** 這一關的簽核人（系統 id、Slack id、各自的語言偏好）。 */
async function approversForStep(db: SupabaseClient, flowId: string, stepOrder: number) {
  const { data } = await db
    .from('approval_flow_steps')
    .select('approver_id, approver:users!approval_flow_steps_approver_id_fkey(slack_user_id, language)')
    .eq('flow_id', flowId).eq('step_order', stepOrder)
  return (data ?? []) as { approver_id: string; approver?: { slack_user_id?: string; language?: string } }[]
}

/** 管理後台「核准通知對象」裡設定、且仍啟用的人。 */
async function notificationTargets(db: SupabaseClient) {
  const { data } = await db
    .from('notification_targets')
    .select('user:users(id, slack_user_id, language)')
    .eq('is_active', true)
  return (data ?? []).map(
    (r: { user?: { id?: string | null; slack_user_id?: string | null; language?: string | null } }) => r.user,
  )
}

/**
 * 假單走到最後一關核准之後，私訊「申請人本人 ＋ 管理後台設定的核准通知對象」。
 *
 * ⚠️ 這段與 send-slack-notification 的 notifyApproved 是同一件事的兩份實作，
 * 因為核准有兩個入口：網頁上按核准走那支 function，Slack 訊息上按核准走這支。
 * 2026-09 之前這裡漏了「通知對象」那一半 —— 而大家平常都是在 Slack 上按的，
 * 結果就是後台設定了通知對象卻從來沒收到過通知。改這裡的話那支也要跟著改。
 *
 * 代理人如果同時也被設為通知對象，會收到兩則（「假單已核准」與「你是代理
 * 人」）。這是刻意的：兩則講的是不同的事，一則是知會、一則有交辦動作，
 * 使用者要求兩則都保留（2026-09 確認）。
 */
async function notifyApprovedRecipients(
  db: SupabaseClient, leave: LeaveRow, { includeRequester = true } = {},
): Promise<void> {
  const rows: ({ id?: string | null; slack_user_id?: string | null; language?: string | null } | undefined)[] = [
    ...(includeRequester && leave.requester ? [leave.requester] : []),
    ...await notificationTargets(db),
  ]

  const sent = new Set<string>()
  for (const row of rows) {
    const key = row?.id || row?.slack_user_id
    if (!row || !key || sent.has(key)) continue
    sent.add(key)
    const lang = normalizeLang(row.language)
    // 推播點開：申請人到「我的假單」，通知對象到首頁（日曆）
    await dmAndPush(row, t(lang, 'approved_dm_text'), [
      section(t(lang, 'approved_dm_heading', { detail: leaveDetailLines(leave, lang) })),
    ], { url: row.id && row.id === leave.requester?.id ? '/leave/my' : '/', tag: `leave-${leave.id}` })
  }
}

/** 待審核通知（含核准／駁回按鈕）—— 送給某一關的所有簽核人，各自用自己的語言。 */
async function notifyApprovers(db: SupabaseClient, leave: LeaveRow) {
  if (!leave.flow_id || !leave.current_step) return
  const steps = await approversForStep(db, leave.flow_id, leave.current_step)

  const buildBlocks = (lang: Lang) => [
    section(t(lang, 'new_request_heading', { detail: leaveDetailLines(leave, lang) })),
    ...(leave.reason ? [section(`*${t(lang, 'field_reason')}*\n${leave.reason}`)] : []),
    ...(leave.proxy?.full_name ? [contextLine(`${t(lang, 'field_proxy')}：${leave.proxy.full_name}`)] : []),
    {
      type: 'actions',
      elements: [
        { type: 'button', style: 'primary', text: { type: 'plain_text', text: t(lang, 'btn_approve'), emoji: true },
          action_id: 'approve_leave', value: leave.id },
        { type: 'button', style: 'danger', text: { type: 'plain_text', text: t(lang, 'btn_reject'), emoji: true },
          action_id: 'reject_leave', value: leave.id },
      ],
    },
  ]

  // 記下每則通知發到哪 —— 申請人之後收回假單時，要靠這個把這幾則訊息改寫成
  // 「此假單已被收回」。事後沒有別的辦法找到它們（見 migration
  // 20260916_approver_message_refs 的說明）。
  const refs: ApproverMessageRef[] = []
  for (const s of steps) {
    const lang = normalizeLang(s.approver?.language)
    const text = t(lang, 'new_request_text', { name: leave.requester?.full_name ?? '' })
    await pushTo([s.approver_id], text, buildBlocks(lang), { url: '/', tag: `leave-${leave.id}`, todo: true })
    if (!s.approver?.slack_user_id) continue
    const sent = await dm(s.approver.slack_user_id, text, buildBlocks(lang))
    if (sent.ok && sent.channel && sent.ts) {
      refs.push({ channel: String(sent.channel), ts: String(sent.ts), lang })
    }
  }

  // 整個覆蓋，不累加：上一關那則在核准的當下就已經改寫成「已核准」了。
  // 一則都沒發成功時寫 null，免得留著上一關的舊位置、之後改寫到錯的訊息。
  await db.from('leave_requests')
    .update({ approver_message_refs: refs.length ? refs : null })
    .eq('id', leave.id)
}

// ===== 職務代理人確認（2026-11） =====

/** 請代理人確認：只給基本資料，附「同意代理／不能代理」按鈕；記下訊息位置，收回時才改寫得到。 */
async function notifyProxyRequest(db: SupabaseClient, leave: LeaveRow) {
  const proxy = leave.proxy
  if (!proxy?.id) return
  const lang = normalizeLang(proxy.language)
  const name = leave.requester?.full_name ?? ''
  const text = t(lang, 'proxy_request_text', { name })
  const blocks = [
    section(t(lang, 'proxy_request_heading', { name, detail: proxyDetailLines(leave, lang) })),
    contextLine(t(lang, 'proxy_request_note')),
    {
      type: 'actions',
      elements: [
        { type: 'button', style: 'primary', text: { type: 'plain_text', text: t(lang, 'btn_proxy_accept'), emoji: true },
          action_id: 'proxy_accept', value: leave.id },
        { type: 'button', text: { type: 'plain_text', text: t(lang, 'btn_proxy_decline'), emoji: true },
          action_id: 'proxy_decline', value: leave.id },
      ],
    },
  ]
  const sent = await dmAndPush(proxy, text, blocks, { url: '/', tag: `proxy-req-${leave.id}`, todo: true })
  if (sent?.ok && sent.channel && sent.ts) {
    await db.from('leave_requests')
      .update({ approver_message_refs: [{ channel: String(sent.channel), ts: String(sent.ts), lang, proxy: true }] })
      .eq('id', leave.id)
  }
}

function proxyGuardText(lang: Lang, result: string): string {
  return result === 'not_proxy' ? t(lang, 'proxy_guard_not_yours') : t(lang, 'proxy_guard_handled')
}

/** 代理人按「同意代理」。動作當下重新檢查（proxy_decide_as 裡面）：是不是他、是不是還在等他。 */
function handleProxyAccept(db: SupabaseClient, me: any, lang: Lang, requestId: string, responseUrl: string) {
  background((async () => {
    const { data: result, error } = await db.rpc('proxy_decide_as', { p_actor: me.id, p_request: requestId, p_approve: true, p_comment: null })
    const { data } = await db.from('leave_requests').select(LEAVE_SELECT).eq('id', requestId).maybeSingle()
    const leave = data as unknown as LeaveRow | null
    if (error || !leave || (result !== 'approved' && result !== 'approved_final')) {
      const msg = error ? t(lang, 'err_proxy_failed') : proxyGuardText(lang, String(result))
      await replaceMessage(responseUrl, msg, [section(`:information_source: ${msg}`)])
      return
    }
    await replaceMessage(responseUrl, t(lang, 'proxy_accepted_text'), [
      section(t(lang, 'proxy_accepted_heading', { detail: proxyDetailLines(leave, lang) })),
      contextLine(t(lang, result === 'approved_final' ? 'proxy_accepted_note_final' : 'proxy_accepted_note_flow')),
    ])
    if (result === 'approved') {
      await notifyApprovers(db, leave)        // 接著走原本的簽核流程
    } else {
      // 流程沒有關卡（老闆）：已經核准，走「核准後」該做的事
      await notifyApprovedRecipients(db, leave)
      await notifyProxy(db, leave)
      await notifyChannelIfToday(db, leave)
    }
  })())
  return new Response('')
}

/** 代理人送出「不能代理」的原因 → 假單退回給申請人換人。 */
async function handleProxyDeclineSubmit(db: SupabaseClient, me: any, lang: Lang, p: Record<string, any>) {
  const meta = JSON.parse(p.view.private_metadata || '{}')
  const reason = (p.view.state.values.reason?.v?.value ?? '').trim()
  if (!reason) return json({ response_action: 'errors', errors: { reason: t(lang, 'err_proxy_decline_reason') } })

  const { data: result, error } = await db.rpc('proxy_decide_as', { p_actor: me.id, p_request: meta.request_id, p_approve: false, p_comment: reason })
  if (error) return json({ response_action: 'errors', errors: { reason: t(lang, 'err_proxy_failed') } })
  if (result !== 'returned') return json({ response_action: 'errors', errors: { reason: proxyGuardText(lang, String(result)) } })

  background((async () => {
    const { data } = await db.from('leave_requests').select(LEAVE_SELECT).eq('id', meta.request_id).single()
    const leave = data as unknown as LeaveRow
    if (meta.response_url) {
      await replaceMessage(meta.response_url, t(lang, 'proxy_declined_replace_text'), [
        section(t(lang, 'proxy_declined_replace_heading', {
          detail: proxyDetailLines(leave, lang, [t(lang, 'proxy_declined_reason', { reason })]),
        })),
      ])
    }
    await notifyProxyDeclined(leave)
  })())
  return json({ response_action: 'clear' })
}

/** 通知申請人：代理人不能代理，假單已退回，請換人重新送出。 */
async function notifyProxyDeclined(leave: LeaveRow) {
  if (!leave.requester) return
  const lang = normalizeLang(leave.requester.language)
  await dmAndPush(leave.requester, t(lang, 'proxy_declined_text', { proxy: leave.proxy?.full_name ?? '' }), [
    section(t(lang, 'proxy_declined_heading', {
      detail: leaveDetailLines(leave, lang, [t(lang, 'proxy_declined_reason', { reason: leave.proxy_comment ?? '' })]),
    })),
    contextLine(t(lang, 'proxy_declined_note')),
  ], { url: '/leave/my', tag: `leave-${leave.id}` })
}

// ===== 假單表單 =====

const TIME_OPTIONS: string[] = []
for (let h = 8; h <= 18; h++) {
  for (let m = 0; m < 60; m += 30) {
    if (h === 18 && m > 30) break
    TIME_OPTIONS.push(`${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`)
  }
}

const opt = (text: string, value: string) => ({ text: { type: 'plain_text', text, emoji: true }, value })

/** 表單上目前已經填了什麼。改假別要重畫表單時，靠它把填過的內容帶回去。 */
interface LeaveModalState {
  leaveTypeId?: string | null
  startDate?: string | null
  endDate?: string | null
  startTime?: string | null
  endTime?: string | null
  proxyId?: string | null
  reason?: string | null
}

/** 從 Slack 送來的 view payload 讀出使用者目前填了什麼。 */
function readLeaveModalState(view: Record<string, any>): LeaveModalState {
  const v = view?.state?.values ?? {}
  const pick = (block: string) => v[block]?.v?.selected_option?.value ?? null
  return {
    leaveTypeId: pick('leave_type'),
    startDate: v.start_date?.v?.selected_date ?? null,
    endDate: v.end_date?.v?.selected_date ?? null,
    startTime: pick('start_time'),
    endTime: pick('end_time'),
    // 職務代理人那一格被藏起來時這裡會讀不到，自然就是 null
    proxyId: pick('proxy'),
    reason: v.reason?.v?.value ?? null,
  }
}

const PROXY_NA = 'na'

async function buildLeaveModal(
  db: SupabaseClient, requester: { id: string; no_proxy?: boolean | null }, lang: Lang, current: LeaveModalState = {},
) {
  const [typesRes, colleaguesRes] = await Promise.all([
    db.from('leave_types').select('id, name, name_en, is_annual, is_wfh').eq('is_active', true).order('name'),
    // Slack 的下拉選單上限 100 個選項，超過就得改成需要另一個端點的動態搜尋。
    // 以這個系統的規模不會碰到，但真的超過時寧可截斷也不要整個表單開不起來。
    db.from('users').select('id, full_name').eq('is_active', true).neq('id', requester.id)
      .order('full_name').limit(100),
  ])

  const types = typesRes.data ?? []
  const colleagues = colleaguesRes.data ?? []
  const today = new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10)
  const typeLabel = (row: { name: string; name_en: string | null }) =>
    lang === 'en' && row.name_en ? row.name_en : row.name

  // 在家工作不需要職務代理人 —— 人有在上班，只是不在辦公室，沒有職務要交接。
  // 整個欄位藏起來，比留著讓人猶豫要不要填好（跟網頁版 LeaveForm.jsx 一致）。
  const selectedType = types.find(row => row.id === current.leaveTypeId)
  const selectedProxy = colleagues.find(u => u.id === current.proxyId)
  const startTime = current.startTime ?? '09:00'
  const endTime = current.endTime ?? '18:00'

  return {
    type: 'modal',
    callback_id: 'submit_leave',
    title: { type: 'plain_text', text: t(lang, 'modal_leave_title'), emoji: true },
    submit: { type: 'plain_text', text: t(lang, 'modal_submit'), emoji: true },
    close: { type: 'plain_text', text: t(lang, 'modal_cancel'), emoji: true },
    blocks: [
      {
        // dispatch_action：選了假別就通知我們一次，才有辦法依假別重畫表單。
        // 沒有這一行的話 Slack 不會在 input 區塊被改動時送出任何事件。
        type: 'input', block_id: 'leave_type', dispatch_action: true,
        label: { type: 'plain_text', text: t(lang, 'field_leave_type'), emoji: true },
        element: {
          type: 'static_select', action_id: 'v',
          placeholder: { type: 'plain_text', text: t(lang, 'field_leave_type_placeholder'), emoji: true },
          ...(selectedType ? { initial_option: opt(typeLabel(selectedType), selectedType.id) } : {}),
          options: types.map(row => opt(typeLabel(row), row.id)),
        },
      },
      {
        type: 'input', block_id: 'start_date',
        label: { type: 'plain_text', text: t(lang, 'field_start_date'), emoji: true },
        element: { type: 'datepicker', action_id: 'v', initial_date: current.startDate ?? firstLeaveDay(today) },
      },
      {
        type: 'input', block_id: 'end_date',
        label: { type: 'plain_text', text: t(lang, 'field_end_date'), emoji: true },
        element: { type: 'datepicker', action_id: 'v', initial_date: current.endDate ?? firstLeaveDay(today) },
      },
      {
        type: 'input', block_id: 'start_time',
        label: { type: 'plain_text', text: t(lang, 'field_start_time'), emoji: true },
        hint: { type: 'plain_text', text: t(lang, 'field_multiday_hint'), emoji: true },
        element: {
          type: 'static_select', action_id: 'v',
          initial_option: opt(startTime, startTime),
          options: TIME_OPTIONS.map(time => opt(time, time)),
        },
      },
      {
        type: 'input', block_id: 'end_time',
        label: { type: 'plain_text', text: t(lang, 'field_end_time'), emoji: true },
        element: {
          type: 'static_select', action_id: 'v',
          initial_option: opt(endTime, endTime),
          options: TIME_OPTIONS.map(time => opt(time, time)),
        },
      },
      // 職務代理人必填（2026-11 使用者決定，在家工作也要）：送出後代理人要先確認
      ...([{
        type: 'input', block_id: 'proxy',
        label: { type: 'plain_text', text: t(lang, 'field_proxy'), emoji: true },
        element: {
          type: 'static_select', action_id: 'v',
          placeholder: { type: 'plain_text', text: t(lang, 'field_proxy_placeholder'), emoji: true },
          ...(selectedProxy ? { initial_option: opt(selectedProxy.full_name, selectedProxy.id) }
            : requester.no_proxy && current.proxyId === PROXY_NA ? { initial_option: opt('N/A', PROXY_NA) } : {}),
          // 一人部門（管理後台勾「沒有職務代理人」）最下面多一個 N/A：跳過代理人確認，直接到主管審核（2026-12）
          options: [...colleagues.slice(0, requester.no_proxy ? 99 : 100).map(u => opt(u.full_name, u.id)),
            ...(requester.no_proxy ? [opt('N/A', PROXY_NA)] : [])],
        },
      }]),
      {
        type: 'input', block_id: 'reason',
        label: { type: 'plain_text', text: t(lang, 'field_reason'), emoji: true },
        element: {
          type: 'plain_text_input', action_id: 'v', multiline: true,
          ...(current.reason ? { initial_value: current.reason } : {}),
        },
      },
      contextLine(t(lang, 'modal_attachment_hint')),
    ],
  }
}

/**
 * 使用者在表單裡換了假別 → 重畫整張表單。
 *
 * Slack 沒有「只改一個區塊」的做法，views.update 一定是整張換掉，所以要先把
 * 已經填過的內容讀回來（readLeaveModalState）再重建，否則使用者選好的日期、
 * 打好的事由會在換假別的瞬間全部不見。
 *
 * 刻意不帶 hash：hash 是用來擋併發衝突的，但這裡一次只會有一個更新，帶了反而
 * 多一種會失敗的情況（hash 稍微過期就整個更新不了）。
 */
async function refreshLeaveModal(db: SupabaseClient, me: any, lang: Lang, p: Record<string, any>) {
  const view = await buildLeaveModal(db, me, lang, readLeaveModalState(p.view))
  await callSlack('views.update', { view_id: p.view.id, view })
}

// ===== HR 代同仁登記請假 =====
//
// 跟一般假單有三個關鍵差別（見 migration 20260915_hr_registered_leave）：
//   1. 直接 approved，不走簽核 —— 這種假已經請完了，再送主管核准是倒因為果
//   2. 記下 registered_by（誰登的）與 ack_deadline（確認期限）
//   3. 送出後私訊當事人請他確認，通知裡明寫「N 天內未確認視同確認」
//
// 表單刻意跟一般請假長得很像，只多一個「幫誰登記」、少一個職務代理人 ——
// 跟網頁版的 HrRegisterLeaveDialog 一致，HR 不用重新學。

/** 同仁要在幾天內確認。跟網頁版 HrRegisterLeaveDialog 的 ACK_DAYS 是同一個數字，改的話兩邊都要改。 */
const ACK_DAYS = 3

async function buildHrRegisterModal(db: SupabaseClient, lang: Lang) {
  const [typesRes, peopleRes] = await Promise.all([
    db.from('leave_types').select('id, name, name_en').eq('is_active', true).order('name'),
    // Slack 下拉選單上限 100 個選項。以這個系統的規模不會碰到，但真的超過時
    // 寧可截斷也不要整個表單開不起來。
    db.from('users').select('id, full_name').eq('is_active', true).order('full_name').limit(100),
  ])

  const today = new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10)
  const typeLabel = (row: { name: string; name_en: string | null }) =>
    lang === 'en' && row.name_en ? row.name_en : row.name

  return {
    type: 'modal',
    callback_id: 'submit_hr_register',
    title: { type: 'plain_text', text: t(lang, 'modal_hrreg_title'), emoji: true },
    submit: { type: 'plain_text', text: t(lang, 'modal_hrreg_submit'), emoji: true },
    close: { type: 'plain_text', text: t(lang, 'modal_cancel'), emoji: true },
    blocks: [
      contextLine(t(lang, 'modal_hrreg_hint', { days: ACK_DAYS })),
      {
        type: 'input', block_id: 'requester',
        label: { type: 'plain_text', text: t(lang, 'field_hrreg_for_whom'), emoji: true },
        element: {
          type: 'static_select', action_id: 'v',
          placeholder: { type: 'plain_text', text: t(lang, 'field_hrreg_select_person'), emoji: true },
          options: (peopleRes.data ?? []).map(u => opt(u.full_name, u.id)),
        },
      },
      {
        type: 'input', block_id: 'leave_type',
        label: { type: 'plain_text', text: t(lang, 'field_leave_type'), emoji: true },
        element: {
          type: 'static_select', action_id: 'v',
          placeholder: { type: 'plain_text', text: t(lang, 'field_leave_type_placeholder'), emoji: true },
          options: (typesRes.data ?? []).map(row => opt(typeLabel(row), row.id)),
        },
      },
      {
        type: 'input', block_id: 'start_date',
        label: { type: 'plain_text', text: t(lang, 'field_start_date'), emoji: true },
        element: { type: 'datepicker', action_id: 'v', initial_date: firstLeaveDay(today) },
      },
      {
        type: 'input', block_id: 'end_date',
        label: { type: 'plain_text', text: t(lang, 'field_end_date'), emoji: true },
        element: { type: 'datepicker', action_id: 'v', initial_date: firstLeaveDay(today) },
      },
      {
        type: 'input', block_id: 'start_time',
        label: { type: 'plain_text', text: t(lang, 'field_start_time'), emoji: true },
        hint: { type: 'plain_text', text: t(lang, 'field_multiday_hint'), emoji: true },
        element: { type: 'static_select', action_id: 'v', initial_option: opt('09:00', '09:00'),
          options: TIME_OPTIONS.map(time => opt(time, time)) },
      },
      {
        type: 'input', block_id: 'end_time',
        label: { type: 'plain_text', text: t(lang, 'field_end_time'), emoji: true },
        element: { type: 'static_select', action_id: 'v', initial_option: opt('18:00', '18:00'),
          options: TIME_OPTIONS.map(time => opt(time, time)) },
      },
      {
        type: 'input', block_id: 'reason',
        label: { type: 'plain_text', text: t(lang, 'field_reason'), emoji: true },
        element: { type: 'plain_text_input', action_id: 'v', multiline: true },
      },
    ],
  }
}

async function handleHrRegisterSubmit(db: SupabaseClient, me: any, lang: Lang, p: Record<string, any>) {
  // 按鈕看不到不等於防得住 —— Slack 的互動請求是外部可以偽造 payload 的路徑，
  // 所以這裡重新確認身分，不信任「他看得到那顆按鈕」這件事。
  if (!me.is_finance) {
    return json({ response_action: 'errors', errors: { reason: t(lang, 'err_hrreg_not_allowed') } })
  }

  const v = p.view.state.values
  const pick = (block: string) => v[block]?.v?.selected_option?.value ?? null
  const requesterId = pick('requester')
  const leaveTypeId = pick('leave_type')
  const startDate = v.start_date?.v?.selected_date
  const endDate = v.end_date?.v?.selected_date
  const startTime = pick('start_time') ?? '09:00'
  const endTime = pick('end_time') ?? '18:00'
  const reason = (v.reason?.v?.value ?? '').trim()

  if (endDate < startDate) {
    return json({ response_action: 'errors', errors: { end_date: t(lang, 'err_end_before_start') } })
  }
  // HR 代登也一樣：系統從 2027/1/1 起開放請假（使用者決定 2026-11；資料庫也會擋）
  if (startDate < LEAVE_OPEN_FROM) {
    return json({ response_action: 'errors', errors: { start_date: t(lang, 'err_before_open', { date: LEAVE_OPEN_FROM.replace(/-/g, '/') }) } })
  }
  // HR 代登也一樣：整張都落在假日不能登記（使用者決定 2026-11；資料庫也會擋）
  if (countWorkdays(startDate, endDate) === 0) {
    return json({ response_action: 'errors', errors: { start_date: t(lang, 'err_all_holiday') } })
  }
  const multiDay = endDate > startDate
  const hours = multiDay ? null : calcHours(startTime, endTime)
  if (!multiDay && (hours ?? 0) <= 0) {
    return json({ response_action: 'errors', errors: { end_time: t(lang, 'err_end_time_before_start') } })
  }

  const deadline = new Date()
  deadline.setDate(deadline.getDate() + ACK_DAYS)

  if (await claimForm(db, p.view?.id, 'hr_register') === 'done') return json({ response_action: 'clear' })

  const { data: created, error } = await db.from('leave_requests').insert({
    requester_id: requesterId,
    leave_type_id: leaveTypeId,
    // flow_id 與 current_step 留空 —— 這張不走簽核
    start_date: startDate,
    end_date: endDate,
    start_time: multiDay ? '09:00' : startTime,
    end_time: multiDay ? '18:00' : endTime,
    hours,
    reason,
    status: 'approved',
    registered_by: me.id,
    ack_deadline: deadline.toISOString(),
  }).select('id').single()

  if (error) {
    await dropForm(db, p.view?.id)
    const overlap = error.message.includes('leave_overlap')
    return json({ response_action: 'errors', errors: { [overlap ? 'start_date' : 'reason']: leaveErrorText(lang, error.message) } })
  }
  await finishForm(db, p.view?.id, created.id)

  // 假單已經建立，通知丟背景讓表單立刻關閉（避免 Slack 的 3 秒逾時）。
  // 通知失敗也不該讓登記失敗 —— 假單有沒有建立才是結算的依據。
  background((async () => {
    const { data: row } = await db.from('leave_requests').select(LEAVE_SELECT).eq('id', created.id).single()
    const leave = row as unknown as LeaveRow

    await notifyHrRegistered(db, leave, deadline)
    // 這種假通常是「人今天真的沒來、大家卻不知道」，所以涵蓋今天的話要公告
    await notifyChannelIfToday(db, leave)
    // 撞到當事人的按摩 → 提醒「當事人」釋出（使用者決定：發給同仁本人，不是 HR）
    await remindMassageForLeave(db, created.id, leave.requester, 'hit_heading_hr')

    if (me.slack_user_id) {
      await dm(me.slack_user_id, t(lang, 'hrreg_filed_text'), [
        section(t(lang, 'hrreg_filed_heading', { detail: leaveDetailLines(leave, lang) })),
        contextLine(t(lang, 'hrreg_filed_note', {
          name: leave.requester?.full_name ?? '', days: ACK_DAYS,
        })),
      ])
    }
  })())

  return json({ response_action: 'clear' })
}

/**
 * 私訊當事人請他確認，附「確認」與「提出修改異議」兩顆按鈕。
 *
 * ⚠️ 這段與 send-slack-notification 的 notifyHrRegistered 是同一件事的兩份
 * 實作，因為代登記有兩個入口：網頁上登記走那支，Slack 上登記走這支。改這裡
 * 的話那支也要跟著改。（這支 function 刻意不拆共用檔，見檔頭說明。）
 *
 * 一定要給「有異議」一條路：只放「確認」的話，內容有錯的人無處可按，而
 * 「N 天內未提出異議視同確認」那句話的前提就是他「按得到」異議。
 */
async function notifyHrRegistered(db: SupabaseClient, leave: LeaveRow, deadline: Date) {
  if (!leave.requester) return

  const lang = normalizeLang(leave.requester.language)
  const deadlineText = deadline.toLocaleDateString(lang === 'en' ? 'en-US' : 'zh-TW')

  await dmAndPush(leave.requester, t(lang, 'hrreg_dm_text'), [
    section(t(lang, 'hrreg_dm_heading', { detail: leaveDetailLines(leave, lang) })),
    contextLine(t(lang, 'hrreg_dm_note', { deadline: deadlineText })),
    {
      type: 'actions',
      elements: [
        { type: 'button', style: 'primary', text: { type: 'plain_text', text: t(lang, 'btn_ack_confirm'), emoji: true },
          action_id: 'ack_registered_leave', value: leave.id },
        { type: 'button', text: { type: 'plain_text', text: t(lang, 'btn_ack_dispute'), emoji: true },
          action_id: 'dispute_registered_leave', value: leave.id },
      ],
    },
  ], { url: '/leave/my', tag: `leave-${leave.id}` })
}

// ===== 進入點 =====

Deno.serve(async (req) => {
  // 排程每 3 分鐘叫醒一次（2026-12）：保持醒著，Slack 表單才不會因為 3 秒逾時跳「系統錯誤」。什麼都不做
  if (new URL(req.url).searchParams.get('warmup')) return new Response('ok')
  const rawBody = await req.text()

  // 先驗簽章再做任何事。少了這一步，任何知道網址的人都能偽造請求核准假單。
  //
  // verifySignature 內部會呼叫 requireEnv('SLACK_SIGNING_SECRET')，如果這個
  // secret 忘了設定會直接 throw；包一層 try/catch 讓這種設定缺漏回一個看得懂
  // 的錯誤，而不是讓整個函式崩潰、回一個難以判斷原因的 HTTP 錯誤（Slack 的
  // Event Subscriptions 驗證網址那一步就是靠這個回應判斷 function 是否正常，
  // 崩潰的話畫面只會顯示「回應了 HTTP error」，看不出真正原因）。
  let signatureOk = false
  try {
    signatureOk = await verifySignature(req, rawBody)
  } catch (e) {
    console.error('簽章驗證失敗（多半是 SLACK_SIGNING_SECRET 沒有設定）：', e)
    return new Response('signature verification misconfigured, check function secrets', { status: 500 })
  }
  if (!signatureOk) {
    return new Response('invalid signature', { status: 401 })
  }

  const db = adminClient()
  const contentType = req.headers.get('content-type') ?? ''
  await ensureHolidays(db)

  try {
    if (contentType.includes('application/json')) {
      return await handleEvent(db, JSON.parse(rawBody))
    }
    const params = new URLSearchParams(rawBody)
    const payload = JSON.parse(params.get('payload') ?? '{}')
    return await handleInteraction(db, payload)
  } catch (e) {
    console.error(e)
    return new Response('ok') // 回錯誤碼會讓 Slack 一直重送，錯誤記在 log 就好
  }
})

// ---- Events API ----

function handleEvent(db: SupabaseClient, body: Record<string, any>) {
  if (body.type === 'url_verification') {
    return new Response(body.challenge, { headers: { 'Content-Type': 'text/plain' } })
  }

  const event = body.event
  // 新人加入 Slack → 私訊歡迎訊息（走背景：Slack 要 3 秒內收到回應）
  if (event?.type === 'team_join' && event.user) {
    background(welcomeNewMember(db, event.user))
    return new Response('ok')
  }
  // bot_id 用來擋掉「bot 自己發的訊息」，否則我們回的訊息會再觸發自己
  if (event?.type === 'message' && event.channel_type === 'im' && !event.bot_id && !event.subtype) {
    const text: string = event.text ?? ''
    const lower = text.toLowerCase()

    // 回訊息一律走背景：Slack 沒在 3 秒內收到 200 就會「重送同一個事件」，
    // 而我們在等 Slack API 回應，很容易超過 —— 結果就是 bot 回了兩次。
    //
    // 這裡還不知道對方是誰（要等 resolveUser 才知道），所以用哪個語言回覆
    // 只能先看對方打字用的是中文關鍵字還是英文關鍵字來猜；已知身分之後的
    // replyWithBalance 內部會再改用 me.language 為準。
    // 「名單」排最前面：打「按摩名單」「抽籤名單」的人要的是名單（使用者要求的關鍵字）
    // 「抽籤」要排在「按摩」前面：打「按摩抽籤」的人要的是抽籤
    if (text.includes('意見箱') || text.includes('匿名')) {
      background(promptSuggestionBox(db, event, 'zh'))
    } else if (/\bsuggestions?\b/.test(lower)) {
      background(promptSuggestionBox(db, event, 'en'))
    } else if (text.includes('名單')) {
      background(replyRoster(db, event, 'zh'))
    } else if (/\broster\b/.test(lower)) {
      background(replyRoster(db, event, 'en'))
    } else if (text.includes('抽籤')) {
      background(replyDraw(db, event, 'zh'))
    } else if (/\bdraw\b/.test(lower)) {   // 用整個字比對，不然 withdraw 也會中
      background(replyDraw(db, event, 'en'))
    } else if (text.includes('按摩')) {
      background(replyMassage(db, event, 'zh'))
    } else if (lower.includes('massage')) {
      background(replyMassage(db, event, 'en'))
    } else if (text.includes('假期查詢') || text.includes('假期') || text.includes('額度')) {
      background(replyWithBalance(db, event, 'zh'))
    } else if (lower.includes('balance') || lower.includes('quota')) {
      background(replyWithBalance(db, event, 'en'))
    } else if (text.includes('請假')) {
      background(promptLeaveForm(db, event, 'zh'))
    } else if (lower.includes('leave')) {
      background(promptLeaveForm(db, event, 'en'))
    }
  }
  return new Response('ok')
}

/**
 * 打字不會給 trigger_id，沒有 trigger_id 就不能直接彈出表單，所以只能先回
 * 一顆按鈕 —— 點按鈕才會產生 trigger_id。這裡的語言只是「先猜的」，猜錯了
 * 頂多這一則提示文字語言不對，後面真正開表單時（block_actions 已經知道
 * 是誰）一律照 me.language 為準。
 */
async function promptLeaveForm(db: SupabaseClient, event: Record<string, any>, fallbackLang: Lang) {
  // 這裡查一次是誰，有兩個目的：用他自己的語言回覆（不再靠關鍵字猜），
  // 以及決定要不要多給 HR 那顆「代同仁登記」。對不到帳號的人照樣給一顆
  // 「填寫假單」—— 真正的拒絕在按下按鈕之後（那裡會再查一次）。
  const me = await resolveUser(db, event.user)
  const lang = me ? normalizeLang(me.language) : fallbackLang

  const buttons: unknown[] = [{
    type: 'button', style: 'primary',
    text: { type: 'plain_text', text: t(lang, 'btn_fill_leave_form'), emoji: true },
    action_id: 'open_leave_form', value: 'open',
  }]

  // 一般同仁看不到這顆。但看不到不等於防得住 —— 真正的把關在
  // handleHrRegisterSubmit，那裡會重新確認身分。
  if (me?.is_finance) {
    buttons.push({
      type: 'button',
      text: { type: 'plain_text', text: t(lang, 'btn_hr_register'), emoji: true },
      action_id: 'open_hr_register_form', value: 'open',
    })
  }

  return callSlack('chat.postMessage', {
    channel: event.channel,
    text: t(lang, 'ask_leave_prompt_text'),
    blocks: [
      section(t(lang, me?.is_finance ? 'ask_leave_prompt_heading_hr' : 'ask_leave_prompt_heading')),
      { type: 'actions', elements: buttons },
    ],
  })
}

// ---- 假期查詢 ----

/**
 * 回傳這位員工各假別的可用額度。
 *
 * 額度的判定規則跟送出假單時的檢查完全一致（財務個人設定 > 公司預設；
 * 已使用時數含審核中；沒設額度視為無上限），兩邊算出來的數字才不會打架。
 * `fallbackLang`：對不到系統帳號時（不知道對方是誰）用的語言，來自使用者
 * 打字關鍵字的猜測；一旦找到帳號就改用 me.language，不再用猜的。
 */
async function replyWithBalance(db: SupabaseClient, event: Record<string, any>, fallbackLang: Lang) {
  const me = await resolveUser(db, event.user)
  if (!me) {
    await callSlack('chat.postMessage', {
      channel: event.channel,
      text: t(fallbackLang, 'no_account_text'),
      blocks: noAccountBlocks(fallbackLang),
    })
    return
  }
  const lang = normalizeLang(me.language)

  // 系統 2027/1/1 才開放請假：2027 年以前一律看 2027 年的餘額（2026-12 使用者決定；資料庫的 leave_balance_date() 同一個規則）
  const year = Math.max(new Date().getFullYear(), Number(LEAVE_OPEN_FROM.slice(0, 4)))
  const [typesRes, overridesRes, summaryRes, usedRes] = await Promise.all([
    db.from('leave_types').select('id, name, name_en, annual_quota_hours, is_annual').eq('is_active', true).order('name'),
    db.from('user_leave_entitlements').select('leave_type_id, quota_hours')
      .eq('user_id', me.id).eq('mode', 'manual'),
    db.from('annual_leave_summary').select('entitled_days').eq('user_id', me.id).maybeSingle(),
    db.from('leave_requests').select('leave_type_id, hours, start_date, end_date')
      .eq('requester_id', me.id).in('status', ['approved', 'pending'])
      .gte('start_date', `${year}-01-01`).lte('start_date', `${year}-12-31`),
  ])

  const overrides = new Map<string, number>()
  for (const r of overridesRes.data ?? []) {
    if (r.quota_hours != null) overrides.set(r.leave_type_id, Number(r.quota_hours))
  }

  const usedByType = new Map<string, number>()
  for (const r of usedRes.data ?? []) {
    usedByType.set(r.leave_type_id, (usedByType.get(r.leave_type_id) ?? 0) + leaveRequestHours(r))
  }

  const f = (h: number) => (Number.isInteger(h) ? String(h) : h.toFixed(1))

  /**
   * 把時數換算成「N 天 M 小時」放在括號裡。
   *
   * 小時才是系統實際記錄、也是擋額度時用的單位，所以永遠放主位；天數只是
   * 給人快速抓概念用的。不滿一天就回 null 讓呼叫端整個略過括號 —— 5 小時
   * 寫成「0.6 天」或「0 天 5 小時」都只會更難讀。
   */
  const asDays = (h: number) => {
    const days = Math.floor(h / HOURS_PER_DAY)
    const rest = h - days * HOURS_PER_DAY
    if (days === 0) return null
    return rest === 0
      ? t(lang, 'balance_days_suffix', { days })
      : t(lang, 'balance_days_hours_suffix', { days, hours: f(rest) })
  }

  // 特休排第一個，跟網頁上的「假期剩餘額度」一致 —— 它是唯一有年度上限、
  // 真的會用完的假別，排在一長串「無年度上限」後面很難找。查詢是 .order('name')
  // 取回來的，這裡只多加 is_annual 這個條件，其餘假別維持原本的名稱排序
  // （sort 是穩定排序）。
  const orderedTypes = [...(typesRes.data ?? [])]
    .sort((a, b) => (b.is_annual ? 1 : 0) - (a.is_annual ? 1 : 0))

  const lines: string[] = []
  for (const row of orderedTypes) {
    const typeName = lang === 'en' && row.name_en ? row.name_en : row.name
    let quota = overrides.get(row.id) ?? null
    if (quota == null) {
      quota = row.is_annual
        ? (summaryRes.data?.entitled_days != null ? Number(summaryRes.data.entitled_days) * HOURS_PER_DAY : null)
        : (row.annual_quota_hours ?? null)
    }

    if (quota == null) {
      // 沒有設額度＝不受年度上限限制，這種寫「無上限」比寫 0 或空白清楚
      lines.push(t(lang, 'balance_no_limit', { type: typeName }))
      continue
    }
    // 不夾成 0 —— 超過額度時就讓它顯示負數，這樣看得出來超了多少。
    const remaining = quota - (usedByType.get(row.id) ?? 0)
    // 特休大家習慣用「天」在講，所以額外換算一份；其他假別只寫時數
    const days = row.is_annual ? asDays(remaining) : null
    lines.push(t(lang, 'balance_line', { type: typeName, n: f(remaining), days: days ?? '' }))
  }

  await callSlack('chat.postMessage', {
    channel: event.channel,
    text: t(lang, 'balance_text', { name: me.full_name }),
    blocks: [
      section(t(lang, 'balance_heading', { year, lines: lines.join('\n') })),
      contextLine(t(lang, 'balance_footer')),
    ],
  })
}

// ---- Interactivity ----

async function handleInteraction(db: SupabaseClient, p: Record<string, any>) {
  if (p.type === 'block_actions') {
    const action = p.actions?.[0]
    const slackUserId = p.user?.id
    // 新人申請開通：這時候還沒有系統帳號，要在 resolveUser 之前處理
    if (action?.action_id === 'onboard_open') {
      await openOnboardingModal(db, slackUserId, p.trigger_id)
      return new Response('')
    }
    const me = await resolveUser(db, slackUserId)
    if (!me) {
      await dm(slackUserId, t('zh', 'no_account_text'), noAccountBlocks('zh'))
      return new Response('')
    }
    const lang = normalizeLang(me.language)

    // 表單裡換了假別 → 重畫表單（WFH 要把職務代理人那格藏起來）。
    // 這些 input 元件的 action_id 全都是 'v'，所以要看 block_id 才分得出來。
    if (p.view?.callback_id === 'submit_leave' && action?.block_id === 'leave_type') {
      // 走背景：Slack 要 3 秒內收到回應，而 views.update 是一次 API 往返。
      background(refreshLeaveModal(db, me, lang, p))
      return new Response('')
    }

    if (action?.action_id === 'suggest_open' || action?.action_id === 'suggest_check') {
      await callSlack('views.open', { trigger_id: p.trigger_id, view: action.action_id === 'suggest_open' ? suggestionWriteView(lang) : suggestionCheckView(lang) })
      return new Response('')
    }

    if (action?.action_id === 'reminder_confirm' || action?.action_id === 'reminder_skip') {
      background(handleReminderDecision(db, me, lang, p, action.action_id === 'reminder_confirm', String(action.value ?? '')))
      return new Response('')
    }

    if (String(action?.action_id ?? '').startsWith('massage_')) {
      return handleMassageAction(db, me, lang, p, action)
    }

    if (action.action_id === 'open_leave_form') {
      await callSlack('views.open', { trigger_id: p.trigger_id, view: await buildLeaveModal(db, me, lang) })
      return new Response('')
    }
    if (action.action_id === 'open_hr_register_form') {
      // 這顆只會出現在 HR 的訊息裡，但按鈕看不到不等於防得住 —— 先擋一次，
      // 真正的把關在 handleHrRegisterSubmit（那裡會再確認一次身分）。
      if (!me.is_finance) {
        await dm(slackUserId, t(lang, 'err_hrreg_not_allowed'), [section(`:warning: ${t(lang, 'err_hrreg_not_allowed')}`)])
        return new Response('')
      }
      await callSlack('views.open', { trigger_id: p.trigger_id, view: await buildHrRegisterModal(db, lang) })
      return new Response('')
    }
    if (action.action_id === 'approve_leave') {
      return await handleApprove(db, me, lang, action.value, p.response_url)
    }
    if (action.action_id === 'proxy_accept') {
      return handleProxyAccept(db, me, lang, action.value, p.response_url)
    }
    if (action.action_id === 'proxy_decline') {
      // 不能代理一定要寫原因（使用者決定 2026-11），再開一個視窗收
      await callSlack('views.open', {
        trigger_id: p.trigger_id,
        view: {
          type: 'modal', callback_id: 'submit_proxy_decline',
          private_metadata: JSON.stringify({ request_id: action.value, response_url: p.response_url }),
          title: { type: 'plain_text', text: t(lang, 'modal_proxy_decline_title'), emoji: true },
          submit: { type: 'plain_text', text: t(lang, 'modal_proxy_decline_submit'), emoji: true },
          close: { type: 'plain_text', text: t(lang, 'modal_cancel'), emoji: true },
          blocks: [{
            type: 'input', block_id: 'reason',
            label: { type: 'plain_text', text: t(lang, 'field_proxy_decline_reason'), emoji: true },
            element: { type: 'plain_text_input', action_id: 'v', multiline: true },
          }],
        },
      })
      return new Response('')
    }
    if (action.action_id === 'withdraw_leave') {
      return handleWithdraw(db, me, lang, action.value, p.response_url)
    }
    if (action.action_id === 'ack_registered_leave') {
      return handleAcknowledge(db, me, lang, action.value, p.response_url)
    }
    if (action.action_id === 'dispute_registered_leave') {
      // 異議一定要填理由（跟駁回一樣），所以再開一個視窗收。response_url 只有
      // 現在這個 payload 有，view_submission 收不到，先塞進 private_metadata。
      await callSlack('views.open', {
        trigger_id: p.trigger_id,
        view: {
          type: 'modal', callback_id: 'submit_dispute',
          private_metadata: JSON.stringify({ request_id: action.value, response_url: p.response_url }),
          title: { type: 'plain_text', text: t(lang, 'modal_dispute_title'), emoji: true },
          submit: { type: 'plain_text', text: t(lang, 'modal_dispute_submit'), emoji: true },
          close: { type: 'plain_text', text: t(lang, 'modal_cancel'), emoji: true },
          blocks: [{
            type: 'input', block_id: 'reason',
            label: { type: 'plain_text', text: t(lang, 'field_dispute_reason'), emoji: true },
            hint: { type: 'plain_text', text: t(lang, 'field_dispute_hint'), emoji: true },
            element: { type: 'plain_text_input', action_id: 'v', multiline: true },
          }],
        },
      })
      return new Response('')
    }
    if (action.action_id === 'reject_leave') {
      // 駁回一定要填理由（與網頁版一致），所以再開一個視窗收理由。
      // response_url 只有現在這個 payload 有，view_submission 收不到，
      // 所以先塞進 private_metadata 帶過去。語言不用一併塞——view_submission
      // 送出時會重新 resolveUser 拿到同一個人的 me.language，沒有必要在
      // 兩個地方各存一份、之後改動時忘記同步。
      await callSlack('views.open', {
        trigger_id: p.trigger_id,
        view: {
          type: 'modal', callback_id: 'submit_reject',
          private_metadata: JSON.stringify({ request_id: action.value, response_url: p.response_url }),
          title: { type: 'plain_text', text: t(lang, 'modal_reject_title'), emoji: true },
          submit: { type: 'plain_text', text: t(lang, 'modal_reject_submit'), emoji: true },
          close: { type: 'plain_text', text: t(lang, 'modal_cancel'), emoji: true },
          blocks: [{
            type: 'input', block_id: 'comment',
            label: { type: 'plain_text', text: t(lang, 'field_reject_reason'), emoji: true },
            element: { type: 'plain_text_input', action_id: 'v', multiline: true },
          }],
        },
      })
      return new Response('')
    }
    return new Response('')
  }

  if (p.type === 'view_submission') {
    if (p.view?.callback_id === 'submit_onboarding') return await handleOnboardingSubmit(db, p)
    const me = await resolveUser(db, p.user?.id)
    if (!me) {
      return json({ response_action: 'errors', errors: { reason: t('zh', 'no_account_heading') } })
    }
    const lang = normalizeLang(me.language)
    if (p.view.callback_id === 'submit_suggestion') return await handleSuggestionSubmit(db, lang, p)
    if (p.view.callback_id === 'check_suggestion') return await handleSuggestionCheck(db, lang, p)
    if (p.view.callback_id === 'followup_suggestion') return await handleSuggestionFollowup(db, lang, p)
    if (p.view.callback_id === 'submit_leave') return await handleLeaveSubmit(db, me, lang, p)
    if (p.view.callback_id === 'submit_reject') return await handleRejectSubmit(db, me, lang, p)
    if (p.view.callback_id === 'submit_proxy_decline') return await handleProxyDeclineSubmit(db, me, lang, p)
    if (p.view.callback_id === 'submit_dispute') return await handleDisputeSubmit(db, me, lang, p)
    if (p.view.callback_id === 'submit_hr_register') return await handleHrRegisterSubmit(db, me, lang, p)
  }

  return new Response('')
}

function json(body: unknown) {
  return new Response(JSON.stringify(body), { headers: { 'Content-Type': 'application/json' } })
}

// ---- 送出假單 ----

async function handleLeaveSubmit(db: SupabaseClient, me: any, lang: Lang, p: Record<string, any>) {
  const v = p.view.state.values
  const pick = (block: string) => v[block]?.v?.selected_option?.value ?? null
  const leaveTypeId = pick('leave_type')
  const startDate = v.start_date?.v?.selected_date
  const endDate = v.end_date?.v?.selected_date
  const startTime = pick('start_time') ?? '09:00'
  const endTime = pick('end_time') ?? '18:00'
  const pickedProxy = pick('proxy')
  // 一人部門選 N/A → 沒有代理人（資料庫也會確認這個人真的勾了「沒有職務代理人」）
  const proxyNa = pickedProxy === PROXY_NA && !!me.no_proxy
  const proxyId = proxyNa ? null : pickedProxy
  const reason = v.reason?.v?.value ?? ''

  if (endDate < startDate) {
    return json({ response_action: 'errors', errors: { end_date: t(lang, 'err_end_before_start') } })
  }
  // 系統從 2027/1/1 起開放請假（使用者決定 2026-11；資料庫也會擋）
  if (startDate < LEAVE_OPEN_FROM) {
    return json({ response_action: 'errors', errors: { start_date: t(lang, 'err_before_open', { date: LEAVE_OPEN_FROM.replace(/-/g, '/') }) } })
  }
  // 整張都落在假日（國定假日或週末）不用請假（使用者決定 2026-11；資料庫也會擋）
  if (countWorkdays(startDate, endDate) === 0) {
    return json({ response_action: 'errors', errors: { start_date: t(lang, 'err_all_holiday') } })
  }

  const isMultiDay = endDate > startDate
  const hours = isMultiDay ? null : calcHours(startTime, endTime)
  if (!isMultiDay && (hours ?? 0) <= 0) {
    return json({ response_action: 'errors', errors: { end_time: t(lang, 'err_end_time_before_start') } })
  }
  if (!me.default_flow_id) {
    return json({ response_action: 'errors', errors: { reason: t(lang, 'err_no_flow') } })
  }
  // 職務代理人必填（2026-11；資料庫也會擋）
  if (!proxyId && !proxyNa) {
    return json({ response_action: 'errors', errors: { proxy: t(lang, 'err_proxy_required') } })
  }

  // 這裡原本會擋下超過年度額度的申請（網頁版送出時也有同一道）。
  // 2026-09 依需求兩邊一起移除：額度用完仍然可以請，超額怎麼處理交給人資
  // 判斷，不是系統該擋的。查餘額時餘額會顯示成負數，使用者看得出來超了多少。

  // 同一個表單按第二次（第一次 Slack 逾時跳錯誤，但其實已經存好了）→ 不再存一筆
  if (await claimForm(db, p.view?.id, 'leave') === 'done') return json({ response_action: 'clear' })

  const { data: created, error } = await db.from('leave_requests').insert({
    requester_id: me.id,
    leave_type_id: leaveTypeId,
    flow_id: me.default_flow_id,
    start_date: startDate,
    end_date: endDate,
    start_time: isMultiDay ? '09:00' : startTime,
    end_time: isMultiDay ? '18:00' : endTime,
    hours,
    proxy_user_id: proxyId,
    reason,
    status: 'pending',
    current_step: 1,
  }).select('id').single()

  if (error) {
    await dropForm(db, p.view?.id)
    const overlap = error.message.includes('leave_overlap')
    return json({ response_action: 'errors', errors: { [overlap ? 'start_date' : 'reason']: leaveErrorText(lang, error.message) } })
  }
  await finishForm(db, p.view?.id, created.id)

  // 假單已經寫進資料庫，剩下的通知使用者不需要等 —— 全部丟到背景，
  // 讓 Slack 立刻收到「關閉表單」的回應，避免 3 秒逾時跳出「連線時遇到
  // 一些問題」（工作其實有做完，只是回應太慢）。
  background((async () => {
    const { data: leave } = await db.from('leave_requests').select(LEAVE_SELECT).eq('id', created.id).single()
    const row = leave as unknown as LeaveRow

    // 2026-11 起：先請職務代理人確認（代理人同意之後才通知簽核人；流程沒有關卡的人，
    // 代理人同意就直接核准 —— 見 handleProxyAccept）。
    // 一人部門選 N/A（2026-12）：直接通知簽核人；流程沒有關卡的人資料庫已經直接核准，走「核准後」該做的事
    if (row.proxy_status === 'pending') {
      await notifyProxyRequest(db, row)
    } else if (row.status === 'approved') {
      await notifyApprovedRecipients(db, row, { includeRequester: false })
      await notifyChannelIfToday(db, row)
    } else {
      await notifyApprovers(db, row)
    }

    if (me.slack_user_id) {
      await dm(me.slack_user_id, t(lang, 'leave_submitted_text'), [
        section(t(lang, 'leave_submitted_heading', { detail: leaveDetailLines(row, lang) })),
        contextLine(t(lang, row.proxy_status === 'pending' ? 'leave_submitted_pending'
          : row.status === 'approved' ? 'leave_submitted_approved' : 'leave_submitted_to_approvers')),
        // 已經核准的（老闆選 N/A）不能撤回，就不放撤回按鈕
        ...(row.status === 'approved' ? [] : [{
          type: 'actions',
          elements: [{
            type: 'button', text: { type: 'plain_text', text: t(lang, 'btn_withdraw'), emoji: true },
            action_id: 'withdraw_leave', value: created.id,
          }],
        }]),
      ])
    }

    // 撞到自己已報名／排好的按摩 → 提醒釋出（放在「假單已送出」之後，順序才自然）
    await remindMassageForLeave(db, created.id, me, 'hit_heading_self')
  })())

  return json({ response_action: 'clear' })
}

// ---- 核准 ----

function handleApprove(db: SupabaseClient, me: any, lang: Lang, requestId: string, responseUrl: string) {
  // 按鈕點擊同樣有 3 秒回應限制，所以整段做完再回應會逾時。改成立刻回應、
  // 實際處理走背景 —— 使用者看到的結果是原訊息被改寫（透過 response_url），
  // 那個動作本來就是非同步的，不需要卡在這次 HTTP 回應裡。
  background((async () => {
    const { data } = await db.from('leave_requests').select(LEAVE_SELECT).eq('id', requestId).single()
    const leave = data as unknown as LeaveRow

    const guard = await guardApproval(db, me, leave, lang)
    if (guard) {
      await replaceMessage(responseUrl, guard, [section(`:information_source: ${guard}`)])
      return
    }

    await db.from('leave_approvals').insert({
      request_id: leave.id, approver_id: me.id, step_order: leave.current_step, action: 'approved',
    })

    const { data: allSteps } = await db
      .from('approval_flow_steps').select('step_order').eq('flow_id', leave.flow_id)
    const maxStep = Math.max(...(allSteps ?? []).map(s => s.step_order))
    const isFinal = (leave.current_step ?? 1) >= maxStep

    if (isFinal) {
      await db.from('leave_requests').update({ status: 'approved' }).eq('id', leave.id)
    } else {
      await db.from('leave_requests').update({ current_step: (leave.current_step ?? 1) + 1 }).eq('id', leave.id)
    }

    const now = new Date(Date.now() + 8 * 3600 * 1000)
    // 這則「已於 X 核准」是寫給按下核准的那個人（me）看的，所以用 me.language。
    const stamp = `${now.getUTCMonth() + 1}月${now.getUTCDate()}日 ${String(now.getUTCHours()).padStart(2, '0')}:${String(now.getUTCMinutes()).padStart(2, '0')}`

    // 按鈕換成結果文字，避免重複點或看不出自己按過了
    await replaceMessage(responseUrl, t(lang, 'approved_replace_text'), [
      section(t(lang, 'approved_replace_heading', { detail: leaveDetailLines(leave, lang) })),
      contextLine(isFinal ? t(lang, 'approved_stamp_final', { stamp }) : t(lang, 'approved_stamp_next', { stamp })),
    ])

    if (isFinal) {
      await notifyApprovedRecipients(db, leave)
      await notifyProxy(db, leave)
      await notifyChannelIfToday(db, leave)
    } else {
      await notifyApprovers(db, { ...leave, current_step: (leave.current_step ?? 1) + 1 })
    }
  })())

  return new Response('')
}

// ---- 駁回 ----

async function handleRejectSubmit(db: SupabaseClient, me: any, lang: Lang, p: Record<string, any>) {
  const meta = JSON.parse(p.view.private_metadata || '{}')
  const comment = (p.view.state.values.comment?.v?.value ?? '').trim()
  if (!comment) return json({ response_action: 'errors', errors: { comment: t(lang, 'err_reject_reason_required') } })

  const { data } = await db.from('leave_requests').select(LEAVE_SELECT).eq('id', meta.request_id).single()
  const leave = data as unknown as LeaveRow

  const guard = await guardApproval(db, me, leave, lang)
  if (guard) return json({ response_action: 'errors', errors: { comment: guard } })

  await db.from('leave_approvals').insert({
    request_id: leave.id, approver_id: me.id, step_order: leave.current_step,
    action: 'rejected', comment,
  })
  await db.from('leave_requests').update({ status: 'rejected' }).eq('id', leave.id)

  // 狀態已經寫進資料庫，通知丟背景讓表單立刻關閉（同樣避免 3 秒逾時）。
  // 把關與寫入刻意留在同步段：那兩件事的結果決定表單要關掉還是顯示錯誤。
  background((async () => {
    if (meta.response_url) {
      const detail = leaveDetailLines(leave, lang, [t(lang, 'detail_reject_reason', { reason: comment })])
      await replaceMessage(meta.response_url, t(lang, 'rejected_replace_text'), [
        section(t(lang, 'rejected_replace_heading', { detail })),
      ])
    }
    if (leave.requester) {
      const requesterLang = normalizeLang(leave.requester.language)
      const requesterDetail = leaveDetailLines(leave, requesterLang, [t(requesterLang, 'detail_reject_reason', { reason: comment })])
      await dmAndPush(leave.requester, t(requesterLang, 'rejected_dm_text'), [
        section(t(requesterLang, 'rejected_dm_heading', { detail: requesterDetail })),
      ], { url: '/leave/my', tag: `leave-${leave.id}` })
    }
  })())

  return json({ response_action: 'clear' })
}

// ---- 收回假單 ----

/**
 * 收回前的把關。回傳字串代表擋下並說明原因，null 代表可以動作。
 *
 * 「已核准的假單絕對不能收回」是使用者明確要求的規則（2026-09）—— 已核准的
 * 假可能已經出現在早上的公告裡、時數也已經計入，讓申請人自己抽掉會讓帳跟
 * 大家看到的事實對不起來。核准後才發現請錯日期的話，走 HR 更正。
 */
function guardWithdraw(me: any, leave: LeaveRow | null, lang: Lang): string | null {
  if (!leave) return t(lang, 'guard_not_found')
  // Slack 的互動請求是外部可以偽造 payload 的路徑，所以要驗這張是不是他自己的
  if (leave.requester?.id !== me.id) return t(lang, 'withdraw_guard_not_yours')
  if (leave.status === 'approved') return t(lang, 'withdraw_guard_approved')
  if (leave.status !== 'pending') {
    const statusKey = ({ rejected: 'status_rejected', withdrawn: 'status_withdrawn', returned: 'status_returned' } as const)[leave.status]
    return t(lang, 'withdraw_guard_not_pending', { status: statusKey ? t(lang, statusKey) : leave.status })
  }
  return null
}

function handleWithdraw(db: SupabaseClient, me: any, lang: Lang, requestId: string, responseUrl: string) {
  // 按鈕點擊有 3 秒回應限制，處理走背景（同 handleApprove）。
  background((async () => {
    const { data } = await db.from('leave_requests').select(LEAVE_SELECT).eq('id', requestId).single()
    const leave = data as unknown as LeaveRow

    const guard = guardWithdraw(me, leave, lang)
    if (guard) {
      await replaceMessage(responseUrl, guard, [section(`:information_source: ${guard}`)])
      return
    }

    // 條件寫在 update 裡（.eq('status', 'pending')），不是先查再寫 ——
    // 主管剛好在同一秒按下核准的話，這樣才不會把已經核准的假單改成收回。
    // 那種情況會回 0 列，走下面那條訊息。
    const { data: updated, error } = await db.from('leave_requests')
      .update({ status: 'withdrawn' })
      .eq('id', leave.id).eq('status', 'pending').select()

    if (error || !updated?.length) {
      const msg = t(lang, 'withdraw_guard_race')
      await replaceMessage(responseUrl, msg, [section(`:information_source: ${msg}`)])
      return
    }

    // 自己這則換成結果，並附「重新填寫」—— 收回多半是因為日期填錯，
    // 這時候最想做的就是立刻重填一張，不該再要他自己去找入口。
    await replaceMessage(responseUrl, t(lang, 'withdraw_done_text'), [
      section(t(lang, 'withdraw_done_heading', { detail: leaveDetailLines(leave, lang) })),
      contextLine(t(lang, 'withdraw_done_note')),
      {
        type: 'actions',
        elements: [{
          type: 'button', style: 'primary',
          text: { type: 'plain_text', text: t(lang, 'btn_refill'), emoji: true },
          action_id: 'open_leave_form', value: 'open',
        }],
      },
    ])

    await markApproverMessagesWithdrawn(db, leave)
  })())

  return new Response('')
}

/**
 * 把簽核人那幾則「有一張假單待您審核」改寫成「此假單已被收回」，按鈕一併消失。
 *
 * 位置是當初發通知時記下來的（approver_message_refs）。改寫失敗不影響收回
 * 本身 —— 假單狀態已經寫進資料庫了，那才是結算依據；而且就算這則訊息沒改到，
 * 簽核人按下核准也會被 guardApproval 擋下來並顯示「已由申請人收回」。
 */
async function markApproverMessagesWithdrawn(db: SupabaseClient, leave: LeaveRow) {
  const refs = leave.approver_message_refs
  if (!Array.isArray(refs) || refs.length === 0) return

  for (const ref of refs) {
    if (!ref?.channel || !ref?.ts) continue
    // 用當初發送時的語言改寫，不是用收回者的語言 —— 這則是寫給簽核人看的
    const lang = normalizeLang(ref.lang)
    const name = leave.requester?.full_name ?? ''
    await callSlack('chat.update', ref.proxy ? {
      channel: ref.channel,
      ts: ref.ts,
      text: t(lang, 'proxy_withdrawn_text', { name }),
      blocks: [section(t(lang, 'proxy_withdrawn_heading', { detail: proxyDetailLines(leave, lang) }))],
    } : {
      channel: ref.channel,
      ts: ref.ts,
      text: t(lang, 'approver_withdrawn_text', { name }),
      blocks: [
        section(t(lang, 'approver_withdrawn_heading', { detail: leaveDetailLines(leave, lang) })),
        contextLine(t(lang, 'approver_withdrawn_note')),
      ],
    })
  }

  // 訊息已經不是待審核狀態了，位置留著沒有意義，清掉免得日後誤用
  await db.from('leave_requests').update({ approver_message_refs: null }).eq('id', leave.id)
}

// ---- 代登記假單：確認 / 提出修改異議 ----

/**
 * 按下確認或異議之前的把關。回傳字串代表擋下並說明原因，null 代表可以動作。
 *
 * 跟核准那邊一樣，一律用資料庫「當下」的狀態判斷，不信任按鈕帶的東西 ——
 * 那則私訊可能是三天前發的，這筆早就在網頁上按過確認，或者已經自動確認了。
 */
function guardAck(me: any, leave: LeaveRow | null, lang: Lang): string | null {
  if (!leave) return t(lang, 'guard_not_found')
  if (!leave.registered_by) return t(lang, 'ack_guard_not_registered')
  // 按鈕的 value 是假單 id，理論上只有收到那則私訊的人看得到按鈕；但 Slack
  // 的互動請求是「任何人都能偽造 payload 打進來」的路徑，所以還是要驗一次
  // 這筆是不是登記給他的 —— 不然別人可以幫你按確認。
  if (leave.requester?.id !== me.id) return t(lang, 'ack_guard_not_yours')
  if (leave.acknowledged_at) return t(lang, 'ack_guard_already_acked')
  if (leave.disputed_at) return t(lang, 'ack_guard_already_disputed')
  return null
}

/** 台北時間的「9月16日 10:59」。 */
function taipeiStamp(): string {
  const now = new Date(Date.now() + 8 * 3600 * 1000)
  return `${now.getUTCMonth() + 1}月${now.getUTCDate()}日 ${String(now.getUTCHours()).padStart(2, '0')}:${String(now.getUTCMinutes()).padStart(2, '0')}`
}

function handleAcknowledge(db: SupabaseClient, me: any, lang: Lang, requestId: string, responseUrl: string) {
  // 按鈕點擊有 3 秒回應限制，處理走背景（同 handleApprove）。
  background((async () => {
    const { data } = await db.from('leave_requests').select(LEAVE_SELECT).eq('id', requestId).single()
    const leave = data as unknown as LeaveRow

    const guard = guardAck(me, leave, lang)
    if (guard) {
      await replaceMessage(responseUrl, guard, [section(`:information_source: ${guard}`)])
      return
    }

    await db.from('leave_requests')
      .update({ acknowledged_at: new Date().toISOString(), auto_acknowledged: false })
      .eq('id', leave.id)

    // 按鈕換成結果文字，避免重複點或看不出自己按過了
    await replaceMessage(responseUrl, t(lang, 'ack_done_text'), [
      section(t(lang, 'ack_done_heading', { detail: leaveDetailLines(leave, lang) })),
      contextLine(t(lang, 'ack_done_stamp', { stamp: taipeiStamp() })),
    ])
  })())

  return new Response('')
}

/**
 * 送出修改異議。
 *
 * 刻意「不」改動假單狀態 —— 維持已核准、時數照算（2026-09 與使用者確認）。
 * 系統不自動判斷誰對誰錯，只負責把話傳到並留下紀錄，改不改由 HR 判斷。
 *
 * 但 disputed_at 一填上去，逾期自動確認那支排程就會跳過這一筆：同仁已經明確
 * 表示過不同意，再套用「未提出異議視同確認」在勞資爭議上站不住腳 —— 那句話
 * 的前提就是「沒有提出異議」。
 */
async function handleDisputeSubmit(db: SupabaseClient, me: any, lang: Lang, p: Record<string, any>) {
  const meta = JSON.parse(p.view.private_metadata || '{}')
  const reason = (p.view.state.values.reason?.v?.value ?? '').trim()
  if (!reason) return json({ response_action: 'errors', errors: { reason: t(lang, 'err_dispute_reason_required') } })

  const { data } = await db.from('leave_requests').select(LEAVE_SELECT).eq('id', meta.request_id).single()
  const leave = data as unknown as LeaveRow

  const guard = guardAck(me, leave, lang)
  if (guard) return json({ response_action: 'errors', errors: { reason: guard } })

  const { data: updated, error } = await db.from('leave_requests')
    .update({ disputed_at: new Date().toISOString(), dispute_reason: reason })
    .eq('id', leave.id).select()
  if (error || !updated?.length) {
    return json({ response_action: 'errors', errors: { reason: t(lang, 'err_submit_failed', { msg: error?.message ?? '0 rows' }) } })
  }

  // 異議已經寫進資料庫，通知丟背景讓表單立刻關閉（避免 3 秒逾時）。
  background((async () => {
    if (meta.response_url) {
      await replaceMessage(meta.response_url, t(lang, 'dispute_done_text'), [
        section(t(lang, 'dispute_done_heading', { detail: leaveDetailLines(leave, lang) })),
        contextLine(t(lang, 'dispute_done_stamp')),
      ])
    }
    await notifyDisputeToHr(db, leave, reason)
  })())

  return json({ response_action: 'clear' })
}

/**
 * 通知「登記那筆的 HR 本人」（registered_by），不是全體 HR ——
 * 誰登的誰處理，責任最清楚（2026-09 與使用者確認）。
 */
async function notifyDisputeToHr(db: SupabaseClient, leave: LeaveRow, reason: string) {
  if (!leave.registered_by) return
  const { data: hr } = await db
    .from('users').select('id, slack_user_id, language').eq('id', leave.registered_by).maybeSingle()
  if (!hr) return

  const lang = normalizeLang(hr.language)
  const detail = leaveDetailLines(leave, lang, [t(lang, 'dispute_hr_reason', { reason })])
  await dmAndPush(hr, t(lang, 'dispute_hr_text', { name: leave.requester?.full_name ?? '' }), [
    section(t(lang, 'dispute_hr_heading', { detail })),
    contextLine(t(lang, 'dispute_hr_note')),
  ], { url: '/leave/my', tag: `leave-${leave.id}` })
}

/**
 * 核准／駁回前的把關。回傳字串代表擋下並說明原因，回傳 null 代表可以動作。
 * 訊息用 `lang`（動作發起人 me 的語言）—— 這是唯一會直接顯示給他看的文字。
 *
 * 一律用資料庫「當下」的狀態判斷，不信任按鈕上帶的任何東西 —— 那顆按鈕可能
 * 是三天前發出的，這張假單早就在網頁上被處理掉了，或流程已經走到別關。
 */
async function guardApproval(db: SupabaseClient, me: any, leave: LeaveRow | null, lang: Lang): Promise<string | null> {
  if (!leave) return t(lang, 'guard_not_found')
  if (leave.status !== 'pending') {
    const statusKey = ({ approved: 'status_approved', rejected: 'status_rejected', withdrawn: 'status_withdrawn', returned: 'status_returned' } as const)[leave.status]
    const label = statusKey ? t(lang, statusKey) : leave.status
    return t(lang, 'guard_already_handled', { status: label })
  }
  if (leave.proxy_status === 'pending') return t(lang, 'guard_proxy_pending')
  if (!leave.flow_id || !leave.current_step) return t(lang, 'guard_no_flow')

  const steps = await approversForStep(db, leave.flow_id, leave.current_step)
  if (!steps.some(s => s.approver_id === me.id)) {
    return t(lang, 'guard_not_your_turn', { n: leave.current_step })
  }
  return null
}

/**
 * 核准後通知職務代理人。
 *
 * 刻意等到核准後才發 —— 假單還沒過就先通知，萬一被駁回，代理人已經以為
 * 要代班了。代理人的 Slack ID 沒填就安靜略過（跟其他通知一致）。
 *
 * 代理人同時也是「核准通知對象」時會另外收到一則「假單已核准」，這裡不做
 * 去重 —— 兩則講的是不同的事（一則知會、一則有交辦動作），使用者要求兩則
 * 都留（2026-09 確認）。
 */
async function notifyProxy(db: SupabaseClient, leave: LeaveRow) {
  const { data } = await db
    .from('leave_requests')
    .select('proxy:users!leave_requests_proxy_user_id_fkey(id, slack_user_id, language)')
    .eq('id', leave.id).maybeSingle()

  const proxy = (data as { proxy?: { id?: string; slack_user_id?: string; language?: string } } | null)?.proxy
  if (!proxy) return
  const lang = normalizeLang(proxy.language)
  await dmAndPush(proxy, t(lang, 'proxy_text', { name: leave.requester?.full_name ?? '' }), [
    section(t(lang, 'proxy_heading', { detail: proxyDetailLines(leave, lang) })),
    contextLine(t(lang, 'proxy_note')),
  ], { url: '/', tag: `proxy-${leave.id}` })
}

/**
 * 核准之後的群組公告：請假 → 「新增假期」公告（交給 send-slack-notification）；
 * 在家工作 → 照舊，核准當下若已涵蓋今天且過了每日公告時間，補一則「今日在家工作」。
 *
 * 在家工作用另一組文字 —— 他有在工作，只是不在辦公室。沿用「今日臨時請假」
 * 的字眼會讓同事以為今天找不到他。早上 9:00 的彙整已經把 WFH 分成獨立一組，
 * 這則補發的公告要跟它一致。
 */
async function notifyChannelIfToday(db: SupabaseClient, leave: LeaveRow) {
  // 請假（不是 WFH）：2026-11 起改成核准當下就在群組發「新增假期」公告，取代這則「今日臨時請假」。
  // 公告要記下發在哪裡（HR 修改、刪除時要改寫／收回），那套邏輯只寫在 send-slack-notification，這裡請它發。
  if (!leave.leave_type?.is_wfh) {
    const { error } = await db.functions.invoke('send-slack-notification', { body: { type: 'leave_announce', request_id: leave.id } })
    if (error) console.error('新增假期公告失敗：', error.message)
    return
  }
  const now = new Date(Date.now() + 8 * 3600 * 1000)
  const today = now.toISOString().slice(0, 10)
  const coversToday = leave.start_date <= today && leave.end_date >= today
  if (!coversToday || now.getUTCHours() < 9) return

  const channel = Deno.env.get('SLACK_LEAVE_CHANNEL')
  if (!channel) return
  const lang = channelLang()
  const wfh = !!leave.leave_type?.is_wfh
  await callSlack('chat.postMessage', {
    channel,
    text: t(lang, wfh ? 'today_wfh_text' : 'today_leave_text', { name: leave.requester?.full_name ?? '' }),
    blocks: [
      section(t(lang, wfh ? 'today_wfh_heading' : 'today_leave_heading', { line: digestLine(leave, lang, { markFullDay: true }) })),
      contextLine(t(lang, wfh ? 'today_wfh_note' : 'today_leave_note')),
    ],
  })
}

// ===== 匿名意見箱（2026-12） =====
//
// 私訊打「意見箱」→ 兩顆按鈕：寫匿名意見、用代碼查看回覆。全部用彈出視窗，內容不會留在私訊裡。
// 匿名：這裡只用 Slack 的身分確認「是公司同仁、有系統帳號」（resolveUser），寫進資料庫時
// 不傳任何身分，也不 log 任何內容或身分。內容一律交給 suggestion-box 加密後才存（2026-12）。
// 匿名代碼只顯示在送出後的視窗裡（只有本人看得到，關掉就不見了）。

async function promptSuggestionBox(db: SupabaseClient, event: Record<string, any>, fallbackLang: Lang) {
  const me = await resolveUser(db, event.user)
  const lang = me ? normalizeLang(me.language) : fallbackLang
  if (!me) return dm(event.user, t(lang, 'no_account_text'), noAccountBlocks(lang))
  return callSlack('chat.postMessage', {
    channel: event.channel,
    text: t(lang, 'sg_prompt_text'),
    blocks: [
      section(t(lang, 'sg_prompt_heading')),
      { type: 'actions', elements: [
        { type: 'button', style: 'primary', text: { type: 'plain_text', text: t(lang, 'sg_btn_write'), emoji: true }, action_id: 'suggest_open', value: 'open' },
        { type: 'button', text: { type: 'plain_text', text: t(lang, 'sg_btn_check'), emoji: true }, action_id: 'suggest_check', value: 'check' },
      ] },
    ],
  })
}

const sgTitle = (lang: Lang, key: MsgKey) => ({ type: 'plain_text', text: t(lang, key), emoji: true })

function suggestionWriteView(lang: Lang) {
  return {
    type: 'modal', callback_id: 'submit_suggestion',
    title: sgTitle(lang, 'sg_modal_title'), submit: sgTitle(lang, 'sg_modal_submit'), close: sgTitle(lang, 'modal_cancel'),
    blocks: [{
      type: 'input', block_id: 'body',
      label: sgTitle(lang, 'sg_field_body'),
      hint: sgTitle(lang, 'sg_field_hint'),
      element: { type: 'plain_text_input', action_id: 'v', multiline: true, max_length: 5000 },
    }],
  }
}

function suggestionCheckView(lang: Lang) {
  return {
    type: 'modal', callback_id: 'check_suggestion',
    title: sgTitle(lang, 'sg_check_title'), submit: sgTitle(lang, 'sg_check_submit'), close: sgTitle(lang, 'modal_cancel'),
    blocks: [{
      type: 'input', block_id: 'code', label: sgTitle(lang, 'sg_field_code'),
      element: { type: 'plain_text_input', action_id: 'v', placeholder: { type: 'plain_text', text: 'XXXX-XXXX-XXXX' } },
    }],
  }
}

/** 送出後：視窗改成顯示匿名代碼（只有本人看得到）＋通知老闆 */
async function handleSuggestionSubmit(db: SupabaseClient, lang: Lang, p: Record<string, any>) {
  const body = (p.view.state.values.body?.v?.value ?? '').trim()
  if (!body) return json({ response_action: 'errors', errors: { body: t(lang, 'sg_err_empty') } })
  // 內容加密（2026-12）：交給 suggestion-box 加密後再存；通知老闆也由它處理
  // 同一個表單按第二次 → suggestion-box 認得同一個 idem，回同一組代碼、不會多一則
  const { data, error } = await db.functions.invoke('suggestion-box', { body: { action: 'submit_trusted', body, idem: p.view?.id ?? null } })
  if (error || !data?.ok) return json({ response_action: 'errors', errors: { body: t(lang, 'sg_err_failed') } })
  return json({ response_action: 'update', view: {
    type: 'modal', title: sgTitle(lang, 'sg_modal_title'), close: sgTitle(lang, 'sg_modal_close'),
    blocks: [section(t(lang, 'sg_done', { code: data.suggestion_code }))],
  } })
}

function suggestionThreadView(lang: Lang, code: string, data: { status: string; messages: { sender: string; body: string; created_on: string }[] }) {
  const day = (d: string) => String(d).slice(5, 10).replace('-', '/')
  const clip = (s: string) => (s.length > 2800 ? s.slice(0, 2800) + t(lang, 'sg_truncated') : s)
  const blocks: unknown[] = [section(t(lang, 'sg_thread_head', { status: t(lang, `sg_status_${data.status}` as MsgKey) }))]
  // Slack 一個視窗最多 100 個區塊：留幾個給標題與補充欄位
  for (const m of data.messages.slice(-40)) {
    // 內文裡的 GIF（自成一行的 ![](…)）Slack 視窗顯示不了：拿掉，改成一行提示
    const isGif = (l: string) => /^!\[\]\(\S+\)$/.test(l.trim())
    const lines = String(m.body).split('\n')
    const text = lines.filter(l => !isGif(l)).join('\n').trim()
    const gif = lines.some(isGif)
    blocks.push(section(`${t(lang, m.sender === 'minimon' ? 'sg_from_minimon' : 'sg_from_me', { date: day(m.created_on) })}\n${clip(text)}${gif ? `\n${t(lang, 'sg_has_gif')}` : ''}`))
  }
  blocks.push({
    type: 'input', block_id: 'more', optional: true, label: sgTitle(lang, 'sg_field_followup'),
    element: { type: 'plain_text_input', action_id: 'v', multiline: true, max_length: 5000 },
  })
  return {
    type: 'modal', callback_id: 'followup_suggestion', private_metadata: code,
    title: sgTitle(lang, 'sg_check_title'), submit: sgTitle(lang, 'sg_followup_submit'), close: sgTitle(lang, 'sg_modal_close'),
    blocks,
  }
}

// ===== 公告的提醒：發公告的人在預覽私訊按「確認發送」／「這次不發」（2026-12） =====

/** 台北時間 12/24 10:00 */
function reminderWhen(iso: string) {
  const d = new Date(new Date(iso).getTime() + 8 * 3600 * 1000)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getUTCMonth() + 1}/${d.getUTCDate()} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`
}

async function handleReminderDecision(db: SupabaseClient, me: any, lang: Lang, p: Record<string, any>, confirm: boolean, value: string) {
  const [id, ver] = value.split(':')
  // 原本的預覽留著，只把按鈕換成一行結果
  const keep = (line: string) => {
    const blocks = ((p.message?.blocks ?? []) as { type: string }[]).filter(b => b.type !== 'actions')
    if (blocks.length && blocks[blocks.length - 1].type === 'context') blocks.pop()
    return replaceMessage(p.response_url, line, [...blocks, contextLine(line)])
  }
  const { data: r } = await db.from('bulletin_reminders').select('id, status, version, send_at, post:bulletin_posts(created_by)')
    .eq('id', id).maybeSingle()
  if (!r) return keep(t(lang, 'rm_gone'))
  if ((r.post as { created_by?: string } | null)?.created_by !== me.id) return keep(t(lang, 'rm_not_yours'))
  if (String(r.version) !== ver) return keep(t(lang, 'rm_changed'))
  if (r.status !== 'previewed') return keep(t(lang, 'rm_done'))
  const patch = confirm
    ? { status: 'confirmed', confirmed_by: me.id, confirmed_at: new Date().toISOString() }
    : { status: 'skipped' }
  const { data: ok } = await db.from('bulletin_reminders').update(patch)
    .eq('id', id).eq('status', 'previewed').eq('version', Number(ver)).select('id')
  if (!ok?.length) return keep(t(lang, 'rm_done'))
  return keep(confirm ? t(lang, 'rm_confirmed', { when: reminderWhen(r.send_at) }) : t(lang, 'rm_skipped'))
}

async function handleSuggestionCheck(db: SupabaseClient, lang: Lang, p: Record<string, any>) {
  const code = (p.view.state.values.code?.v?.value ?? '').trim()
  const { data } = await db.functions.invoke('suggestion-box', { body: { action: 'view', code } })
  if (!data?.view) return json({ response_action: 'errors', errors: { code: t(lang, 'sg_err_code') } })
  return json({ response_action: 'update', view: suggestionThreadView(lang, code, data.view) })
}

async function handleSuggestionFollowup(db: SupabaseClient, lang: Lang, p: Record<string, any>) {
  const code = String(p.view.private_metadata ?? '')
  const more = (p.view.state.values.more?.v?.value ?? '').trim()
  if (!more) return new Response('')   // 沒寫補充＝只是看完了，直接關掉
  const { data, error } = await db.functions.invoke('suggestion-box', { body: { action: 'followup', code, body: more } })
  if (error || !data?.ok) return json({ response_action: 'errors', errors: { more: t(lang, 'sg_err_failed') } })
  return json({ response_action: 'update', view: {
    type: 'modal', title: sgTitle(lang, 'sg_check_title'), close: sgTitle(lang, 'sg_modal_close'),
    blocks: [section(t(lang, 'sg_followup_done'))],
  } })
}

// ===== 按摩預約 =====
//
// 私訊打「按摩」→ 回一張卡片：最近的幾期、我的狀態、該有的按鈕。
// 所有按摩相關的按鈕（卡片上的、massage-notify 發的私訊與頻道公告上的）
// 都在這裡處理。規則全部在資料庫函式（*_as 版本，帶入對應到的系統帳號），
// 這裡只負責把結果翻成文字 —— 跟網頁一樣，不在這裡重算任何規則。
//
// ⚠️ 時間格式與「請釋出名額」提醒的文字跟 massage-notify 重複（兩支都要能
// 單獨貼進網頁編輯器），改的話兩邊都要改。

const MT = {
  zh: {
    weekdays: '日一二三四五六',
    date: '{m}/{d}（{w}）',
    slot: '時段 {n}（{from}–{to}）',

    card_text: '💆 按摩預約',
    card_empty: '💆 目前沒有開放中的按摩預約。開放報名時會在頻道公告。',
    roster_text: '💆 這個月的按摩名單',
    roster_none: '💆 這個月（{m} 月）沒有按摩。',
    roster_heading: '💆 *{title}*\n{date} {from}–{to}',
    roster_signups_h: '*報名名單（{k} 人）*',
    roster_no_signups: '還沒有人報名',
    roster_slots_h: '*時段表*',
    roster_waitlist_h: '*候補*',
    roster_empty_slot: '（空）',
    roster_you: '（你）',
    draw_text: '💆 需要抽籤的期數',
    draw_heading: '💆 *需要抽籤的期數*',
    draw_line: '*{title}*（{date} {from}–{to}）\n報名 {k} 人／名額 {n} 位',
    draw_line_no_lottery: '沒有超過名額，按下去會直接依報名先後排時段',
    draw_none: '💆 目前沒有需要抽籤的期數（報名截止後才能抽籤）。',
    draw_only_manager: '💆 抽籤只有按摩負責人和管理者可以使用。',
    draw_no_site: '⚠️ 還沒設定網站網址（Supabase 的 SITE_URL），沒辦法附上抽籤按鈕。請先到網頁「員工福利 → 按摩預約 → 管理按摩預約」抽籤。',
    draw_note: '按「前往抽籤」會用瀏覽器打開抽籤畫面。要投影給大家看的話，建議用電腦的 Slack 按。',
    btn_open_draw: '🎱 前往抽籤',
    card_heading: '💆 *{title}*\n{date} {from}–{to}・名額 {n} 位',
    phase_open: '報名中，{deadline} 截止・目前 {k} 人報名',
    phase_closed: '報名已截止，等待抽籤・共 {k} 人報名',
    phase_drawn: '已抽籤',
    me_none_open: '你還沒報名。',
    me_none: '你沒有報名這一期。',
    me_signed: '✅ 你已報名（第 {pos} 位報名）。',
    me_slot: '✅ 你的{slot}。',
    me_slot_conflict: '⚠️ 這個時段跟你的請假撞到了，請找同仁交換，換好後告訴負責人。',
    me_waitlist: '你是候補第 {k} 位。',
    me_offer: '🎉 {slot} 有空位，輪到你了！',
    me_offer_until: '請在 {time} 前按「我要」。',
    me_yield: '你上一期已經按過摩囉！這期也很幸運地抽中了 🎉 如果你願意，可以把名額讓給還在候補、還沒按到的同仁，讓更多人有機會體驗。要不要讓完全由你決定，選擇保留也完全沒問題。',
    me_released: '你已取消這一期。',
    me_transferred: '你的{slot}已由管理員改給 {name}。',
    me_release_held: '你已釋出{slot}，{time} 前仍可取消釋出名額。',
    me_attended: '✅ 已記錄你有按到。',
    me_no_show: '這一期記錄為未到。',

    btn_signup: '報名',
    btn_withdraw: '取消報名',
    btn_release: '釋出名額',
    btn_leave_waitlist: '退出候補',
    btn_accept: '我要',
    btn_yield_keep: '這次我想保留',
    btn_yield_give: '讓給候補同仁',
    btn_done: '已完成',
    btn_list: '看名單',

    confirm_cancel: '先不要',
    confirm_withdraw_title: '取消報名？',
    confirm_withdraw_text: '取消後如果想再報名，會排到最後面。',
    confirm_release_title: '釋出名額？',
    confirm_release_text: '名額會交給候補或開放其他同仁報名，釋出之後不能再改回來。',
    confirm_release_text_held: '釋出後，名額會在 {time} 交給候補或開放其他同仁報名；在那之前你都可以取消釋出。確定要釋出嗎？',
    confirm_waitlist_title: '退出候補？',
    confirm_waitlist_text: '退出之後就不會再收到遞補邀請。',
    confirm_yield_title: '讓給候補？',
    confirm_yield_text: '名額會交給候補第一位，讓出之後不能再改回來。',

    list_text: '💆 {title} 名單',
    list_signups: '*{title}* 報名名單（{k} 人）\n{lines}',
    list_empty: '*{title}* 還沒有人報名。',
    list_drawn: '*{title}* 名單',
    list_selected_h: '*時段表*',
    list_empty_slot: '_無人預約_',
    list_waitlist_h: '*候補*（依順位）',

    ok_signed_up: '✅ 報名成功！',
    ok_partial_leave: '你在按摩時間有部分請假，排時段時會自動避開。',
    ok_withdrew: '已取消報名。',
    ok_released: '已釋出名額，會交給候補或開放其他同仁報名。',
    ok_released_late: '已釋出名額，會交給候補或開放其他同仁報名。',
    ok_released_held: '已釋出名額。{time} 前仍可取消釋出（卡片或私訊裡的「取消釋出」）。',
    ok_release_cancelled: '✅ 已取消釋出，{slot}照原本安排。',
    btn_cancel_release: '取消釋出',
    cancel_release_closed: '已超過 {time}，無法取消釋出。',
    cancel_release_taken: '名額已安排給其他同仁，無法取消釋出。',
    cancel_release_none: '你沒有釋出中的時段。',
    grab_ok: '✅ 你報名到{slot}了！時段開始前 10 分鐘會再提醒你。',
    grab_has_slot: '你這期已經有時段囉（{slot}），把機會留給其他同仁吧 😊',
    grab_leave: '這個時段你剛好請假（{leave}），請好好休息 🙏',
    grab_taken: '名額已滿。',
    grab_over: '這個時段已經結束。',
    grab_not_open: '名額還沒開放（{time} 開放）。',
    ok_left_waitlist: '已退出候補。',
    ok_accepted: '🎉 {slot} 是你的了！',
    ok_kept: '好的，名額幫你保留。',
    ok_yielded: '謝謝你！名額已讓給候補的同仁。',
    ok_done: '✅ 已記錄你有按到。',

    err_unknown: '操作失敗，請稍後再試一次，或到網頁操作。',
    err_session_not_found: '找不到這一期',
    err_already_drawn: '這一期已經抽過籤了',
    err_signup_closed: '報名已截止',
    err_user_inactive: '帳號已停用',
    err_leave_conflict: '你在按摩時間有請假，無法報名',
    err_already_signed_up: '你已經報名了',
    err_not_found: '找不到這筆資料',
    err_already_released: '已經取消過了',
    err_slot_over: '這個時段已經結束了',
    err_no_pending_offer: '這個邀請已經失效（可能已過期，或已安排給別人）',
    err_offer_expired: '這個邀請已經過期，已改問下一位候補',
    err_slot_taken: '這個時段已經有人了',
    err_not_started: '時段還沒開始',
    err_already_marked: '已經標記過了',
    err_no_slot: '你沒有時段',
    err_not_asked: '沒有詢問你要不要讓出',
    err_already_answered: '你已經回答過了',

    bad_id_text: '⚠️ 有同仁收不到按摩通知',
    bad_id_heading: '⚠️ *{name}* 的 Slack User ID（`{id}`）無效，系統私訊不到對方，所以收不到按摩通知。\n請到網頁「管理後台 → 員工帳號」更正。',
    bad_id_missed: '這次沒送到的通知：{what}。同一個錯誤的 ID 只會提醒一次；更正之後，之後的通知就會正常送達（已經錯過的不會補發）。',
    hit_text: '💆 請釋出按摩名額',
    hit_heading_self: '💆 你剛請的假跟按摩預約撞到了，請把名額釋出給其他同仁：',
    hit_heading_hr: '💆 HR 幫你登記的假跟按摩預約撞到了，請把名額釋出給其他同仁：',
    hit_line_slot: '*{title}*（{date}）{slot}',
    hit_line_waitlist: '*{title}*（{date}）候補中',
    hit_line_signed: '*{title}*（{date}）已報名，等待抽籤',
  },
  en: {
    weekdays: 'SunMonTueWedThuFriSat',
    date: '{w} {m}/{d}',
    slot: 'slot {n} ({from}–{to})',

    card_text: '💆 Massage booking',
    card_empty: '💆 There is no massage booking open right now. New sessions are announced in the channel.',
    roster_text: "💆 This month's massage lists",
    roster_none: '💆 There is no massage this month.',
    roster_heading: '💆 *{title}*\n{date} {from}–{to}',
    roster_signups_h: '*Sign-ups ({k})*',
    roster_no_signups: 'No one has signed up yet',
    roster_slots_h: '*Schedule*',
    roster_waitlist_h: '*Waitlist*',
    roster_empty_slot: '(empty)',
    roster_you: ' (you)',
    draw_text: '💆 Sessions waiting for the draw',
    draw_heading: '💆 *Sessions waiting for the draw*',
    draw_line: '*{title}* ({date} {from}–{to})\n{k} signed up / {n} spots',
    draw_line_no_lottery: 'No more sign-ups than spots: pressing it just assigns slots in sign-up order',
    draw_none: '💆 No session is waiting for the draw (the draw opens after sign-up closes).',
    draw_only_manager: '💆 Only the massage owner and managers can run the draw.',
    draw_no_site: '⚠️ The website address (SITE_URL in Supabase) is not set, so there is no draw button. Please start the draw on the website under Benefits → Massage → Manage.',
    draw_note: '"Go to the draw" opens the draw screen in your browser. To project it for everyone, use Slack on a computer.',
    btn_open_draw: '🎱 Go to the draw',
    card_heading: '💆 *{title}*\n{date} {from}–{to} · {n} spots',
    phase_open: 'Sign-up open until {deadline} · {k} signed up so far',
    phase_closed: 'Sign-up closed, waiting for the draw · {k} signed up',
    phase_drawn: 'Draw done',
    me_none_open: 'You have not signed up yet.',
    me_none: 'You did not sign up for this session.',
    me_signed: '✅ You are signed up (#{pos} to sign up).',
    me_slot: '✅ Your {slot}.',
    me_slot_conflict: '⚠️ This slot overlaps your leave. Please swap with a colleague and let the organizer know.',
    me_waitlist: 'You are #{k} on the waitlist.',
    me_offer: '🎉 {slot} is free — it is your turn!',
    me_offer_until: 'Tap "I want it" before {time}.',
    me_yield: "You had a massage last time, and you got lucky again this time 🎉 If you'd like, you can give this spot to a colleague on the waitlist who hasn't had one yet, so more people get a chance. It's entirely your call — keeping it is completely fine too.",
    me_released: 'You cancelled this session.',
    me_transferred: 'The admin gave your {slot} to {name}.',
    me_release_held: 'You released {slot}. You can undo the release until {time}.',
    me_attended: '✅ Recorded that you got your massage.',
    me_no_show: 'Recorded as a no-show for this session.',

    btn_signup: 'Sign up',
    btn_withdraw: 'Cancel sign-up',
    btn_release: 'Release spot',
    btn_leave_waitlist: 'Leave waitlist',
    btn_accept: 'I want it',
    btn_yield_keep: "I'd like to keep it",
    btn_yield_give: 'Give it to the waitlist',
    btn_done: 'Done',
    btn_list: 'See the list',

    confirm_cancel: 'Not now',
    confirm_withdraw_title: 'Cancel your sign-up?',
    confirm_withdraw_text: 'If you sign up again later, you will be placed last.',
    confirm_release_title: 'Release your spot?',
    confirm_release_text: 'Your spot goes to the waitlist or opens to everyone, and cannot be taken back.',
    confirm_release_text_held: 'Your spot goes to the waitlist or opens to everyone at {time}; until then you can undo the release. Release it?',
    confirm_waitlist_title: 'Leave the waitlist?',
    confirm_waitlist_text: 'You will not receive any more offers for this session.',
    confirm_yield_title: 'Give your spot away?',
    confirm_yield_text: 'Your spot goes to the first person on the waitlist. This cannot be undone.',

    list_text: '💆 {title}: list',
    list_signups: '*{title}*: {k} signed up\n{lines}',
    list_empty: '*{title}*: nobody has signed up yet.',
    list_drawn: '*{title}*',
    list_selected_h: '*Schedule*',
    list_empty_slot: '_No booking_',
    list_waitlist_h: '*Waitlist* (in order)',

    ok_signed_up: '✅ You are signed up!',
    ok_partial_leave: 'You have leave during part of the session; your slot will avoid it.',
    ok_withdrew: 'Sign-up cancelled.',
    ok_released: 'Spot released. It goes to the waitlist or opens to everyone.',
    ok_released_late: 'Spot released. It goes to the waitlist or opens to everyone.',
    ok_released_held: 'Spot released. You can undo it until {time} ("Undo release" on the card or in your DMs).',
    ok_release_cancelled: '✅ Release undone — you keep {slot}.',
    btn_cancel_release: 'Undo release',
    cancel_release_closed: 'It is past {time}, so the release can no longer be undone.',
    cancel_release_taken: 'The slot has already been given to someone else, so the release cannot be undone.',
    cancel_release_none: 'You have no released slot to undo.',
    grab_ok: '✅ You got {slot}! You will get a reminder 10 minutes before it starts.',
    grab_has_slot: 'You already have a slot this time ({slot}) — leave this one for a colleague 😊',
    grab_leave: 'You are on leave during this slot ({leave}) — enjoy your time off 🙏',
    grab_taken: 'Already taken.',
    grab_over: 'This slot is already over.',
    grab_not_open: 'Not open yet (opens {time}).',
    ok_left_waitlist: 'You left the waitlist.',
    ok_accepted: '🎉 {slot} is yours!',
    ok_kept: 'OK, your spot is kept.',
    ok_yielded: 'Thank you! Your spot went to the waitlist.',
    ok_done: '✅ Recorded that you got your massage.',

    err_unknown: 'Something went wrong. Please try again later or use the website.',
    err_session_not_found: 'Session not found',
    err_already_drawn: 'The draw for this session is already done',
    err_signup_closed: 'Sign-up is closed',
    err_user_inactive: 'This account is inactive',
    err_leave_conflict: 'You are on leave during the massage time and cannot sign up',
    err_already_signed_up: 'You are already signed up',
    err_not_found: 'Record not found',
    err_already_released: 'Already cancelled',
    err_slot_over: 'This slot is already over',
    err_no_pending_offer: 'This offer is no longer valid (it expired or was given to someone else)',
    err_offer_expired: 'This offer expired; the next person on the waitlist has been asked',
    err_slot_taken: 'Someone already has this slot',
    err_not_started: 'Your slot has not started yet',
    err_already_marked: 'Already marked',
    err_no_slot: 'You do not have a slot',
    err_not_asked: 'You were not asked to give up your spot',
    err_already_answered: 'You already answered',

    bad_id_text: '⚠️ Someone is not getting massage notifications',
    bad_id_heading: "⚠️ *{name}*'s Slack User ID (`{id}`) is invalid, so the system cannot DM them and they are not getting massage notifications.\nPlease fix it under Admin → Employee accounts on the website.",
    bad_id_missed: 'Missed this time: {what}. You are told only once per wrong ID; once it is fixed, later notifications arrive normally (missed ones are not resent).',
    hit_text: '💆 Please release your massage spot',
    hit_heading_self: '💆 The leave you just filed overlaps your massage booking. Please release your spot for others:',
    hit_heading_hr: '💆 The leave HR registered for you overlaps your massage booking. Please release your spot for others:',
    hit_line_slot: '*{title}* ({date}) {slot}',
    hit_line_waitlist: '*{title}* ({date}) on the waitlist',
    hit_line_signed: '*{title}* ({date}) signed up, waiting for the draw',
  },
} as const

type MKey = keyof typeof MT['zh']

function mt(lang: Lang, key: MKey, params?: Record<string, string | number>): string {
  let text: string = MT[lang]?.[key] ?? MT.zh[key] ?? key
  for (const [k, v] of Object.entries(params ?? {})) text = text.split(`{${k}}`).join(String(v))
  return text
}

/** 資料庫回傳的錯誤代碼 → 文字。不認得的代碼一律用通用訊息。 */
function massageErr(lang: Lang, code: string | undefined): string {
  const key = `err_${code}` as MKey
  return `⚠️ ${key in MT.zh ? mt(lang, key) : mt(lang, 'err_unknown')}`
}

// ---- 時間（台灣全年 UTC+8） ----

interface MSession {
  id: string; title: string; session_date: string; start_time: string
  slot_minutes: number; break_minutes: number; slot_count: number
  signup_deadline: string; cancel_deadline: string; drawn_at: string | null
  release_open_at: string; release_opened_at: string | null
}
const M_SESSION_COLS = 'id, title, session_date, start_time, slot_minutes, break_minutes, slot_count, signup_deadline, cancel_deadline, drawn_at, release_open_at, release_opened_at'

const mToMin = (hhmm: string) => {
  const [h, m] = hhmm.split(':').map(Number)
  return h * 60 + m
}
const mFmtMin = (total: number) =>
  `${String(Math.floor(total / 60) % 24).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`

function mSlotRange(s: MSession, n: number) {
  const start = mToMin(String(s.start_time).slice(0, 5)) + (n - 1) * (s.slot_minutes + s.break_minutes)
  return { from: mFmtMin(start), to: mFmtMin(start + s.slot_minutes) }
}
function mWindow(s: MSession) {
  const start = mToMin(String(s.start_time).slice(0, 5))
  return { from: mFmtMin(start), to: mFmtMin(start + s.slot_count * (s.slot_minutes + s.break_minutes)) }
}
const mAt = (date: string, hhmm: string) => new Date(`${date}T${hhmm}:00+08:00`)
const mTaipeiToday = () => new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10)

function mDate(lang: Lang, date: string) {
  const d = new Date(`${date}T00:00:00Z`)
  const w = lang === 'en'
    ? MT.en.weekdays.slice(d.getUTCDay() * 3, d.getUTCDay() * 3 + 3)
    : MT.zh.weekdays[d.getUTCDay()]
  return mt(lang, 'date', { m: d.getUTCMonth() + 1, d: d.getUTCDate(), w })
}
function mDateTime(lang: Lang, iso: string) {
  const d = new Date(new Date(iso).getTime() + 8 * 3600_000)
  return `${mDate(lang, d.toISOString().slice(0, 10))} ${mFmtMin(d.getUTCHours() * 60 + d.getUTCMinutes())}`
}
const mSlot = (lang: Lang, s: MSession, n: number) => mt(lang, 'slot', { n, ...mSlotRange(s, n) })

/** 釋出等待期：抽過籤、還沒到釋出開放時間（這段時間釋出的可以取消；跟資料庫的 massage_release_held 同一個判斷） */
const mHeld = (s: MSession) => !!s.drawn_at && !s.release_opened_at && Date.now() < new Date(s.release_open_at).getTime()

/** 釋出開放時間 →「10/28（三）上午 11:00」（massage-notify 有一份一樣的） */
function mFmtOpens(lang: Lang, iso: string) {
  const d = new Date(new Date(iso).getTime() + 8 * 3600_000)
  const h = d.getUTCHours()
  const m = String(d.getUTCMinutes()).padStart(2, '0')
  const date = mDate(lang, d.toISOString().slice(0, 10))
  if (lang === 'en') return `${date} ${h % 12 || 12}:${m} ${h < 12 ? 'AM' : 'PM'}`
  return `${date}${h < 12 ? '上午' : '下午'} ${h % 12 || 12}:${m}`
}

/** 「釋出名額」的確認視窗：等待期間會說明幾點前可以取消釋出 */
function mReleaseConfirm(lang: Lang, s: MSession) {
  const text = mHeld(s)
    ? mt(lang, 'confirm_release_text_held', { time: mFmtOpens(lang, s.release_open_at) })
    : mt(lang, 'confirm_release_text')
  return {
    title: { type: 'plain_text', text: mt(lang, 'confirm_release_title') },
    text: { type: 'mrkdwn', text },
    confirm: { type: 'plain_text', text: mt(lang, 'btn_release') },
    deny: { type: 'plain_text', text: mt(lang, 'confirm_cancel') },
  }
}

// ---- 按鈕 ----

const mButton = (text: string, action_id: string, value: string, extra: Record<string, unknown> = {}) =>
  ({ type: 'button', text: { type: 'plain_text', text, emoji: true }, action_id, value, ...extra })
const mConfirm = (lang: Lang, title: MKey, text: MKey, ok: string) => ({
  title: { type: 'plain_text', text: mt(lang, title) },
  text: { type: 'mrkdwn', text: mt(lang, text) },
  confirm: { type: 'plain_text', text: ok },
  deny: { type: 'plain_text', text: mt(lang, 'confirm_cancel') },
})

// ---- 卡片 ----

interface MSignup {
  id: string; user_id: string; signed_up_at: string; draw_rank: number | null; slot_no: number | null
  slot_conflict: boolean; released_at: string | null; yield_asked: boolean; yield_answer: string | null
  transferred_to?: string | null; transferred_slot_no?: number | null
  offer_status: string | null; offer_slot_no: number | null; offer_expires_at: string | null
  attendance: string | null
}
const M_SIGNUP_COLS = 'id, user_id, signed_up_at, draw_rank, slot_no, slot_conflict, released_at, yield_asked, yield_answer, offer_status, offer_slot_no, offer_expires_at, attendance, transferred_to, transferred_slot_no'

/** 還沒結束的期數，最多 3 期（最近的在前） */
async function upcomingMassageSessions(db: SupabaseClient): Promise<MSession[]> {
  const { data } = await db.from('massage_sessions').select(M_SESSION_COLS)
    .gte('session_date', mTaipeiToday()).order('session_date').limit(6)
  const now = new Date()
  return ((data ?? []) as MSession[])
    .filter(s => now < mAt(s.session_date, mWindow(s).to))
    .slice(0, 3)
}

async function massageCardBlocks(db: SupabaseClient, me: any, lang: Lang): Promise<unknown[]> {
  const sessions = await upcomingMassageSessions(db)
  if (sessions.length === 0) return [section(mt(lang, 'card_empty'))]

  const now = new Date()
  const blocks: unknown[] = []
  for (const s of sessions) {
    const { data } = await db.from('massage_signups').select(M_SIGNUP_COLS).eq('session_id', s.id)
    const all = (data ?? []) as MSignup[]
    const active = all.filter(g => !g.released_at)
    const mine = all.find(g => g.user_id === me.id)
    const phase = s.drawn_at ? 'drawn' : now < new Date(s.signup_deadline) ? 'open' : 'closed'

    const lines = [mt(lang, 'card_heading', { title: s.title, date: mDate(lang, s.session_date), ...mWindow(s), n: s.slot_count })]
    lines.push(phase === 'open'
      ? mt(lang, 'phase_open', { deadline: mDateTime(lang, s.signup_deadline), k: active.length })
      : phase === 'closed' ? mt(lang, 'phase_closed', { k: active.length }) : mt(lang, 'phase_drawn'))

    const buttons: unknown[] = []
    const releaseHeld = !!mine?.released_at && !!mine.slot_no && !!s.drawn_at
      && mine.released_at >= s.drawn_at && mHeld(s)
    if (releaseHeld) {
      // 等待期間釋出的：還可以取消釋出（使用者決定）
      const time = mFmtOpens(lang, s.release_open_at)
      lines.push(mt(lang, 'me_release_held', { slot: mSlot(lang, s, mine!.slot_no!), time }))
      buttons.push(mButton(mt(lang, 'btn_cancel_release'), 'massage_cancel_release', mine!.id, { style: 'primary' }))
    } else if (mine?.released_at && mine.transferred_to && mine.transferred_slot_no) {
      // 管理員把名額換給別人（2026-11）
      const { data: to } = await db.from('users').select('full_name').eq('id', mine.transferred_to).maybeSingle()
      lines.push(mt(lang, 'me_transferred', { slot: mSlot(lang, s, mine.transferred_slot_no), name: to?.full_name ?? '—' }))
    } else if (!mine || mine.released_at) {
      if (mine?.released_at && (phase !== 'open')) lines.push(mt(lang, 'me_released'))
      else lines.push(mt(lang, phase === 'open' ? 'me_none_open' : 'me_none'))
      if (phase === 'open') buttons.push(mButton(mt(lang, 'btn_signup'), 'massage_signup', s.id, { style: 'primary' }))
    } else if (!s.drawn_at) {
      const pos = active.sort((a, b) => a.signed_up_at.localeCompare(b.signed_up_at)).findIndex(g => g.id === mine.id) + 1
      lines.push(mt(lang, 'me_signed', { pos }))
      buttons.push(mButton(mt(lang, 'btn_withdraw'), 'massage_withdraw', mine.id,
        { confirm: mConfirm(lang, 'confirm_withdraw_title', 'confirm_withdraw_text', mt(lang, 'btn_withdraw')) }))
    } else if (mine.slot_no) {
      const slotStart = mAt(s.session_date, mSlotRange(s, mine.slot_no).from)
      const slotEnd = mAt(s.session_date, mSlotRange(s, mine.slot_no).to)
      lines.push(mt(lang, 'me_slot', { slot: mSlot(lang, s, mine.slot_no) }))
      // 跟網頁一樣：抽籤當下的標記，加上「現在」的請假（抽籤之後才請的假也要顯示）
      const { data: okSlots } = await db.rpc('massage_ok_slots', { p_session_id: s.id, p_user_id: me.id })
      const leaveHitsSlot = Array.isArray(okSlots) && !okSlots.includes(mine.slot_no)
      if ((mine.slot_conflict || leaveHitsSlot) && now < slotEnd) lines.push(mt(lang, 'me_slot_conflict'))
      if (mine.attendance === 'attended') lines.push(mt(lang, 'me_attended'))
      else if (mine.attendance === 'no_show') lines.push(mt(lang, 'me_no_show'))
      if (mine.yield_asked && !mine.yield_answer) {
        lines.push(mt(lang, 'me_yield'))
        buttons.push(mButton(mt(lang, 'btn_yield_keep'), 'massage_yield_keep', mine.id))
        buttons.push(mButton(mt(lang, 'btn_yield_give'), 'massage_yield_give', mine.id,
          { confirm: mConfirm(lang, 'confirm_yield_title', 'confirm_yield_text', mt(lang, 'btn_yield_give')) }))
      } else if (now < slotEnd && !mine.attendance) {
        buttons.push(mButton(mt(lang, 'btn_release'), 'massage_release', mine.id,
          { style: 'danger', confirm: mReleaseConfirm(lang, s) }))
      }
      if (now >= slotStart && !mine.attendance) {
        buttons.push(mButton(mt(lang, 'btn_done'), 'massage_done', mine.id, { style: 'primary' }))
      }
    } else {
      const waitlist = active.filter(g => !g.slot_no && g.draw_rank != null)
        .sort((a, b) => (a.draw_rank ?? 0) - (b.draw_rank ?? 0))
      lines.push(mt(lang, 'me_waitlist', { k: waitlist.findIndex(g => g.id === mine.id) + 1 }))
      if (mine.offer_status === 'pending' && mine.offer_slot_no) {
        lines.push(mt(lang, 'me_offer', { slot: mSlot(lang, s, mine.offer_slot_no) }))
        if (mine.offer_expires_at) lines.push(mt(lang, 'me_offer_until', { time: mDateTime(lang, mine.offer_expires_at) }))
        buttons.push(mButton(mt(lang, 'btn_accept'), 'massage_accept', mine.id, { style: 'primary' }))
      }
      buttons.push(mButton(mt(lang, 'btn_leave_waitlist'), 'massage_leave_waitlist', mine.id,
        { confirm: mConfirm(lang, 'confirm_waitlist_title', 'confirm_waitlist_text', mt(lang, 'btn_leave_waitlist')) }))
    }
    // 「看名單」拿掉了（使用者決定）：名單一有變動，頻道就會發一則最新時段表，私訊再看一次像重複通知。
    // 以前發出去的卡片上還留著那顆按鈕，按下去照樣會回名單（下面的 massage_list）。

    if (blocks.length) blocks.push({ type: 'divider' })
    // block_id 用 mcard 開頭：按鈕被按下時，靠它分辨「這是卡片」（要整張換成最新狀態）
    blocks.push({ type: 'section', block_id: `mcard_${s.id}`, text: { type: 'mrkdwn', text: lines.join('\n') } })
    // 沒有能做的事（例如報名截止、等待抽籤）就不放按鈕列 —— 空的按鈕列 Slack 會整則拒收
    if (buttons.length) blocks.push({ type: 'actions', block_id: `mcard_act_${s.id}`, elements: buttons })
  }
  // 「更新狀態」按鈕試過後拿掉了（使用者決定）：要看最新狀態就再打一次「按摩」，或按卡片上任何一顆按鈕
  return blocks
}

/** 名單：抽籤前照報名先後；抽籤後是正取（照時段）＋候補（照順位）。跟網頁上的公開名單一樣。 */
async function massageListBlocks(db: SupabaseClient, lang: Lang, sessionId: string): Promise<unknown[]> {
  const { data: s } = await db.from('massage_sessions').select(M_SESSION_COLS).eq('id', sessionId).maybeSingle()
  if (!s) return [section(massageErr(lang, 'session_not_found'))]
  const session = s as MSession
  const { data } = await db.from('massage_signups')
    .select('slot_no, draw_rank, signed_up_at, user:users!massage_signups_user_id_fkey(full_name)')
    .eq('session_id', session.id).is('released_at', null)
  const rows = (data ?? []) as any[]
  const name = (r: any) => r.user?.full_name ?? '—'

  if (!session.drawn_at) {
    if (rows.length === 0) return [section(mt(lang, 'list_empty', { title: session.title }))]
    const lines = rows.sort((a, b) => a.signed_up_at.localeCompare(b.signed_up_at)).map((r, i) => `${i + 1}. ${name(r)}`)
    return [section(mt(lang, 'list_signups', { title: session.title, k: rows.length, lines: lines.join('\n') }))]
  }
  // 每個時段都列出來，沒人的寫「無人預約」（跟網頁的時段表一致）
  const bySlot = new Map(rows.filter(r => r.slot_no).map(r => [r.slot_no, name(r)]))
  const selected = Array.from({ length: session.slot_count }, (_, i) => i + 1)
    .map(n => `\`${mSlotRange(session, n).from}\` ${bySlot.get(n) ?? mt(lang, 'list_empty_slot')}`)
  const waitlist = rows.filter(r => !r.slot_no && r.draw_rank != null).sort((a, b) => a.draw_rank - b.draw_rank)
    .map((r, i) => `${i + 1}. ${name(r)}`)
  const blocks: unknown[] = [
    section(mt(lang, 'list_drawn', { title: session.title })),
    section(`${mt(lang, 'list_selected_h')}\n${selected.join('\n') || '—'}`),
  ]
  if (waitlist.length) blocks.push(section(`${mt(lang, 'list_waitlist_h')}\n${waitlist.join('\n')}`))
  return blocks
}

// ---- 打「按摩」 ----

/**
 * 私訊打「名單」（使用者要求）：列出「這個月」每一期的按摩名單（一個月開兩次就兩期都列）。
 * 跟網頁上大家都看得到的名單一樣：還沒抽籤 → 報名名單（依報名先後）；抽過籤 → 時段表＋候補。
 * 所有同仁都可以用。
 */
async function replyRoster(db: SupabaseClient, event: Record<string, any>, fallbackLang: Lang) {
  const me = await resolveUser(db, event.user)
  if (!me) {
    await callSlack('chat.postMessage', {
      channel: event.channel, text: t(fallbackLang, 'no_account_text'), blocks: noAccountBlocks(fallbackLang),
    })
    return
  }
  const lang = normalizeLang(me.language)
  const [y, m] = mTaipeiToday().split('-').map(Number)
  const first = `${y}-${String(m).padStart(2, '0')}-01`
  const next = m === 12 ? `${y + 1}-01-01` : `${y}-${String(m + 1).padStart(2, '0')}-01`
  const { data } = await db.from('massage_sessions').select(M_SESSION_COLS)
    .gte('session_date', first).lt('session_date', next).order('session_date').order('start_time')
  const sessions = (data ?? []) as MSession[]
  if (sessions.length === 0) {
    const none = mt(lang, 'roster_none', { m })
    await callSlack('chat.postMessage', { channel: event.channel, text: none, blocks: [section(none)] })
    return
  }

  type Row = { id: string; user_id: string; signed_up_at: string; draw_rank: number | null; slot_no: number | null; user: { full_name: string } | null }
  const blocks: unknown[] = []
  for (const s of sessions) {
    const { data: rows } = await db.from('massage_signups')
      .select('id, user_id, signed_up_at, draw_rank, slot_no, user:users!massage_signups_user_id_fkey(full_name)')
      .eq('session_id', s.id).is('released_at', null)
    const active = (rows ?? []) as unknown as Row[]
    const name = (g: Row) => `${g.user?.full_name ?? '—'}${g.user_id === me.id ? mt(lang, 'roster_you') : ''}`
    const lines = [mt(lang, 'roster_heading', { title: s.title, date: mDate(lang, s.session_date), ...mWindow(s) })]
    if (!s.drawn_at) {
      const list = [...active].sort((a, b) => a.signed_up_at.localeCompare(b.signed_up_at))
      lines.push(mt(lang, 'roster_signups_h', { k: list.length }))
      lines.push(list.length ? list.map((g, i) => `${i + 1}. ${name(g)}`).join('\n') : mt(lang, 'roster_no_signups'))
    } else {
      lines.push(mt(lang, 'roster_slots_h'))
      lines.push(Array.from({ length: s.slot_count }, (_, i) => i + 1).map(n => {
        const g = active.find(x => x.slot_no === n)
        return `\`${mSlotRange(s, n).from}\` ${g ? name(g) : mt(lang, 'roster_empty_slot')}`
      }).join('\n'))
      const waitlist = active.filter(g => !g.slot_no && g.draw_rank != null)
        .sort((a, b) => (a.draw_rank ?? 0) - (b.draw_rank ?? 0))
      if (waitlist.length) {
        lines.push(mt(lang, 'roster_waitlist_h'))
        lines.push(waitlist.map((g, i) => `${i + 1}. ${name(g)}`).join('\n'))
      }
    }
    if (blocks.length) blocks.push({ type: 'divider' })
    blocks.push(section(lines.join('\n')))
  }
  await callSlack('chat.postMessage', { channel: event.channel, text: mt(lang, 'roster_text'), blocks })
}

async function replyMassage(db: SupabaseClient, event: Record<string, any>, fallbackLang: Lang) {
  const me = await resolveUser(db, event.user)
  if (!me) {
    await callSlack('chat.postMessage', {
      channel: event.channel, text: t(fallbackLang, 'no_account_text'), blocks: noAccountBlocks(fallbackLang),
    })
    return
  }
  const lang = normalizeLang(me.language)
  await callSlack('chat.postMessage', { channel: event.channel, text: mt(lang, 'card_text'), blocks: await massageCardBlocks(db, me, lang) })
}

// ---- 打「抽籤」（負責人／管理者） ----

/** 抽籤畫面的網址。網站網址設在 Supabase 的 Edge Function Secrets：SITE_URL（正式、測試各設各的） */
function drawPageUrl(sessionId: string): string | null {
  const site = (Deno.env.get('SITE_URL') ?? '').trim().replace(/\/+$/, '')
  return site ? `${site}/benefits/massage/draw/${sessionId}` : null
}

/**
 * 負責人在私訊打「抽籤」（使用者要求）：列出報名已截止、還沒抽籤的期數，每期一顆「前往抽籤」，
 * 按下去用瀏覽器打開網頁的抽籤畫面（動畫只能在瀏覽器播）。只有管理員／HR 能用 —— 跟網頁一樣。
 */
async function replyDraw(db: SupabaseClient, event: Record<string, any>, fallbackLang: Lang) {
  const me = await resolveUser(db, event.user)
  if (!me) {
    await callSlack('chat.postMessage', {
      channel: event.channel, text: t(fallbackLang, 'no_account_text'), blocks: noAccountBlocks(fallbackLang),
    })
    return
  }
  const lang = normalizeLang(me.language)
  const post = (blocks: unknown[]) => callSlack('chat.postMessage', { channel: event.channel, text: mt(lang, 'draw_text'), blocks })
  if (!me.is_admin && !me.is_finance) { await post([section(mt(lang, 'draw_only_manager'))]); return }

  const nowIso = new Date().toISOString()
  const { data } = await db.from('massage_sessions').select(M_SESSION_COLS)
    .is('drawn_at', null).lte('signup_deadline', nowIso).gte('session_date', mTaipeiToday()).order('session_date')
  const sessions = ((data ?? []) as MSession[]).filter(s => new Date() < mAt(s.session_date, mWindow(s).to))
  if (!sessions.length) { await post([section(mt(lang, 'draw_none'))]); return }

  const blocks: unknown[] = [section(mt(lang, 'draw_heading'))]
  for (const s of sessions) {
    const { count } = await db.from('massage_signups').select('id', { count: 'exact', head: true })
      .eq('session_id', s.id).is('released_at', null)
    const k = count ?? 0
    let text = mt(lang, 'draw_line', { title: s.title, date: mDate(lang, s.session_date), ...mWindow(s), k, n: s.slot_count })
    if (k <= s.slot_count) text += `\n_${mt(lang, 'draw_line_no_lottery')}_`
    const url = drawPageUrl(s.id)
    blocks.push(url
      ? { type: 'section', text: { type: 'mrkdwn', text },
          accessory: { ...mButton(mt(lang, 'btn_open_draw'), `massage_open_draw_${s.id}`, s.id, { style: 'primary' }), url } }
      : section(text))
  }
  blocks.push({ type: 'context', elements: [{ type: 'mrkdwn', text: mt(lang, drawPageUrl('x') ? 'draw_note' : 'draw_no_site') }] })
  await post(blocks)
}

// ---- 按鈕 ----

/**
 * 按下按摩相關的按鈕。立刻回 200（Slack 的 3 秒限制），實際動作走背景，
 * 結果用 response_url 回覆：
 *   · 卡片上的按鈕 → 整張卡片換成最新狀態，最上面加一行結果
 *   · 通知私訊上的按鈕 → 原訊息保留文字、拿掉被按的那顆按鈕，下面加一行結果
 *     （避免重複按）
 *   · 頻道公告上的「報名」→ 只有本人看得到的回覆（ephemeral），公告本身不動
 */
function handleMassageAction(db: SupabaseClient, me: any, lang: Lang, p: Record<string, any>, action: Record<string, any>) {
  background((async () => {
    const channelId = String(p.channel?.id ?? p.container?.channel_id ?? '')
    const inDm = channelId.startsWith('D')
    const blocksNow: any[] = p.message?.blocks ?? []
    const fromCard = blocksNow.some(b => String(b.block_id ?? '').startsWith('mcard'))

    // 「前往抽籤」是連結按鈕：瀏覽器自己會打開抽籤畫面，Slack 還是會通知我們一次，這裡什麼都不用做
    if (String(action.action_id).startsWith('massage_open_draw')) return

    // 之前發出去的卡片上還有「更新狀態」，按下去照樣換成最新狀態
    if (action.action_id === 'massage_refresh') {
      await massageRespond(p.response_url, mt(lang, 'card_text'), await massageCardBlocks(db, me, lang), true)
      return
    }

    if (action.action_id === 'massage_list') {
      const blocks = await massageListBlocks(db, lang, action.value)
      await massageRespond(p.response_url, mt(lang, 'card_text'), blocks, false)
      return
    }

    // 空位通知的「報名」：通知本身不動（massage-notify 會改寫成已額滿），結果只給按的人看
    if (String(action.action_id).startsWith('massage_grab')) {
      const { note, changed } = await grabMassageSlot(db, me, lang, action.value)
      if (changed) pokeMassageNotify()
      await massageRespond(p.response_url, note, [section(note)], false)
      return
    }

    const { note, changed } = await runMassageAction(db, me, lang, action.action_id, action.value)
    if (changed) pokeMassageNotify()

    if (fromCard || !inDm) {
      const card = await massageCardBlocks(db, me, lang)
      await massageRespond(p.response_url, note, [section(note), { type: 'divider' }, ...card], inDm)
    } else {
      const kept = blocksNow
        .map(b => {
          if (b.accessory?.action_id === action.action_id && b.accessory?.value === action.value) {
            const { accessory: _drop, ...rest } = b
            return rest
          }
          return b
        })
        .filter(b => !(b.type === 'actions' && (b.elements ?? []).some((el: any) =>
          el.action_id === action.action_id && el.value === action.value)))
      await massageRespond(p.response_url, note, [...kept, contextLine(note)], true)
    }
  })())
  return new Response('')
}

async function massageRespond(responseUrl: string, text: string, blocks: unknown[], replace: boolean) {
  await fetch(responseUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(replace
      ? { replace_original: true, text, blocks }
      : { replace_original: false, response_type: 'ephemeral', text, blocks }),
  })
}

async function mSessionOfSignup(db: SupabaseClient, signupId: string): Promise<MSession | null> {
  const { data: g } = await db.from('massage_signups').select('session_id').eq('id', signupId).maybeSingle()
  if (!g) return null
  const { data: s } = await db.from('massage_sessions').select(M_SESSION_COLS).eq('id', g.session_id).maybeSingle()
  return (s as MSession) ?? null
}

/**
 * 空位通知上的「報名」（先搶先贏）。不論在私訊或頻道，結果都只回給按的人看（ephemeral）；
 * 通知本身由 massage-notify 改寫成「已額滿」。提示文字是使用者挑的版本。
 */
async function grabMassageSlot(db: SupabaseClient, me: any, lang: Lang, value: string): Promise<{ note: string; changed: boolean }> {
  const [sessionId, slotStr] = String(value).split('|')
  const slot = Number(slotStr)
  const { data, error } = await db.rpc('massage_grab_slot_as', { p_session_id: sessionId, p_slot_no: slot, p_user_id: me.id })
  if (error) console.error('massage_grab_slot_as 失敗：', error.message)
  const res = (data ?? { ok: false }) as Record<string, any>
  const { data: sRow } = await db.from('massage_sessions').select(M_SESSION_COLS).eq('id', sessionId).maybeSingle()
  const s = sRow as MSession | null
  const slotLabel = (n: number) => (s ? mSlot(lang, s, n) : String(n))
  if (res.ok) return { note: mt(lang, 'grab_ok', { slot: slotLabel(slot) }), changed: true }
  switch (res.code) {
    case 'already_has_slot': return { note: mt(lang, 'grab_has_slot', { slot: slotLabel(res.slot_no) }), changed: false }
    case 'leave_conflict': return { note: mt(lang, 'grab_leave', { leave: mLeaveText(lang, res.leave) }), changed: false }
    case 'slot_taken': return { note: mt(lang, 'grab_taken'), changed: false }
    case 'slot_over': return { note: mt(lang, 'grab_over'), changed: false }
    case 'not_open': return { note: mt(lang, 'grab_not_open', { time: s ? mFmtOpens(lang, s.release_open_at) : '' }), changed: false }
  }
  return { note: massageErr(lang, res.code), changed: false }
}

/** 假單 →「2026/10/27 特休 13:00–18:00」 */
function mLeaveText(lang: Lang, l: Record<string, any> | null | undefined) {
  if (!l) return ''
  const d = (v: string) => String(v).slice(0, 10).replaceAll('-', '/')
  const dates = l.start_date === l.end_date ? d(l.start_date) : `${d(l.start_date)}–${d(l.end_date)}`
  const type = (lang === 'en' ? l.leave_type_en : null) ?? l.leave_type ?? ''
  const time = l.start_date === l.end_date && l.start_time && l.end_time ? ` ${l.start_time}–${l.end_time}` : ''
  return `${dates} ${type}${time}`.trim()
}

/** 真正去改資料庫。回傳要顯示的一句話，以及資料有沒有變（有變才需要叫通知那支跑一次）。 */
async function runMassageAction(db: SupabaseClient, me: any, lang: Lang, actionId: string, id: string) {
  const call = async (fn: string, args: Record<string, unknown>) => {
    const { data, error } = await db.rpc(fn, args)
    if (error) console.error(`${fn} 失敗：`, error.message)
    return (data ?? { ok: false }) as Record<string, any>
  }
  const fail = (res: Record<string, any>) => ({ note: massageErr(lang, res.code), changed: false })

  switch (actionId) {
    case 'massage_signup': {
      const res = await call('massage_sign_up_as', { p_session_id: id, p_user_id: me.id })
      if (!res.ok) return fail(res)
      const note = mt(lang, 'ok_signed_up') + (res.partial_leave ? ` ${mt(lang, 'ok_partial_leave')}` : '')
      return { note, changed: true }
    }
    case 'massage_withdraw':
    case 'massage_release':
    case 'massage_leave_waitlist': {
      const res = await call('massage_release_as', { p_signup_id: id, p_user_id: me.id })
      if (!res.ok) return fail(res)
      if (res.held && res.opens_at) return { note: mt(lang, 'ok_released_held', { time: mFmtOpens(lang, res.opens_at) }), changed: true }
      const key: MKey = res.phase === 'before_draw' ? 'ok_withdrew'
        : res.late ? 'ok_released_late'
        : actionId === 'massage_leave_waitlist' ? 'ok_left_waitlist' : 'ok_released'
      return { note: mt(lang, key), changed: true }
    }
    case 'massage_cancel_release': {
      const res = await call('massage_cancel_release_as', { p_signup_id: id, p_user_id: me.id })
      if (res.ok) {
        const s = await mSessionOfSignup(db, id)
        return { note: mt(lang, 'ok_release_cancelled', { slot: s ? mSlot(lang, s, res.slot_no) : String(res.slot_no) }), changed: true }
      }
      if (res.code === 'cancel_release_closed' && res.opens_at) {
        return { note: `⚠️ ${mt(lang, 'cancel_release_closed', { time: mFmtOpens(lang, res.opens_at) })}`, changed: false }
      }
      if (res.code === 'slot_taken') return { note: `⚠️ ${mt(lang, 'cancel_release_taken')}`, changed: false }
      if (res.code === 'not_released') return { note: `⚠️ ${mt(lang, 'cancel_release_none')}`, changed: false }
      return fail(res)
    }
    case 'massage_accept': {
      const res = await call('massage_accept_offer_as', { p_signup_id: id, p_user_id: me.id })
      // 過期、時段結束、被搶走：資料庫也會記一筆（甚至改問下一位），所以失敗也算「有變」
      if (!res.ok) return { note: massageErr(lang, res.code), changed: true }
      const { data: g } = await db.from('massage_signups').select('session_id').eq('id', id).maybeSingle()
      const { data: s } = await db.from('massage_sessions').select(M_SESSION_COLS).eq('id', g?.session_id).maybeSingle()
      return { note: mt(lang, 'ok_accepted', { slot: s ? mSlot(lang, s as MSession, res.slot_no) : String(res.slot_no) }), changed: true }
    }
    case 'massage_yield_keep':
    case 'massage_yield_give': {
      const give = actionId === 'massage_yield_give'
      const res = await call('massage_answer_yield_as', { p_signup_id: id, p_user_id: me.id, p_yield: give })
      if (!res.ok) return fail(res)
      return { note: mt(lang, give ? 'ok_yielded' : 'ok_kept'), changed: true }
    }
    case 'massage_done': {
      const res = await call('massage_mark_done_as', { p_signup_id: id, p_user_id: me.id })
      if (!res.ok) return fail(res)
      return { note: mt(lang, 'ok_done'), changed: true }
    }
  }
  return { note: mt(lang, 'err_unknown'), changed: false }
}

/**
 * 叫 massage-notify 現在跑一次（例如釋出名額之後，候補不用等到下一分鐘才收到邀請）。
 * 失敗沒關係，排程每分鐘都會跑。
 */
function pokeMassageNotify() {
  const key = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')
  background(fetch(`${Deno.env.get('SUPABASE_URL')}/functions/v1/massage-notify`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}`, apikey: key ?? '' },
    body: '{}',
  }).then(r => r.body?.cancel()))
}

// ---- 送出假單之後：撞到按摩就提醒釋出 ----

/**
 * Slack 上送假單（本人）或 HR 代登記之後呼叫。只提醒、不自動取消 —— 要不要
 * 釋出由本人決定，按了按鈕才會真的釋出。網頁上 HR 代登記走的是 massage-notify
 * 裡同樣的一段（leaveHitBlocks），改文字時兩邊都要改。
 */
async function remindMassageForLeave(
  db: SupabaseClient, leaveId: string,
  person: { id?: string; full_name?: string; slack_user_id?: string | null; language?: string | null } | null | undefined,
  heading: 'hit_heading_self' | 'hit_heading_hr',
) {
  if (!person?.slack_user_id && !person?.id) return
  const { data: hits } = await db.rpc('massage_signups_hit_by_leave', { p_leave_id: leaveId })
  if (!hits?.length) return
  const lang = normalizeLang(person.language)

  const blocks: unknown[] = [section(mt(lang, heading))]
  for (const h of hits as any[]) {
    const { data: s } = await db.from('massage_sessions').select(M_SESSION_COLS).eq('id', h.session_id).maybeSingle()
    if (!s) continue
    const session = s as MSession
    const date = mDate(lang, session.session_date)
    const line = h.slot_no
      ? mt(lang, 'hit_line_slot', { title: session.title, date, slot: mSlot(lang, session, h.slot_no) })
      : h.drawn
        ? mt(lang, 'hit_line_waitlist', { title: session.title, date })
        : mt(lang, 'hit_line_signed', { title: session.title, date })
    const btn = h.drawn
      ? mButton(mt(lang, 'btn_release'), 'massage_release', h.signup_id,
        { style: 'danger', confirm: mReleaseConfirm(lang, session) })
      : mButton(mt(lang, 'btn_withdraw'), 'massage_withdraw', h.signup_id,
        { confirm: mConfirm(lang, 'confirm_withdraw_title', 'confirm_withdraw_text', mt(lang, 'btn_withdraw')) })
    blocks.push({ type: 'section', text: { type: 'mrkdwn', text: line }, accessory: btn })
  }
  const res = await dmAndPush(person, mt(lang, 'hit_text'), blocks, { url: '/benefits/massage', tag: `massage-hit-${leaveId}` })
  // HR 代登記時，當事人的 Slack User ID 可能填錯 → 請按摩負責人更正（同 massage-notify 的 reportBadSlackId）
  if (res && !res.ok && ['channel_not_found', 'user_not_found', 'user_disabled', 'cannot_dm_bot'].includes(res.error)) {
    await reportBadMassageSlackId(db, person, mt(lang, 'hit_text'))
  }
}

async function reportBadMassageSlackId(
  db: SupabaseClient,
  person: { id?: string; full_name?: string; slack_user_id?: string | null },
  missed: string,
) {
  const { data: settings } = await db.from('massage_settings').select('owner_id').maybeSingle()
  const { data: owner } = settings?.owner_id
    ? await db.from('users').select('id, slack_user_id, language, is_active').eq('id', settings.owner_id).maybeSingle()
    : { data: null }
  if (!owner?.slack_user_id || owner.is_active === false || owner.id === person.id) {
    console.error(`${person.full_name} 的 Slack User ID（${person.slack_user_id}）無效，也沒有可以通知的負責人`)
    return
  }
  const { data: first } = await db.rpc('massage_job_claim', { p_key: `bad_slack_id:${person.id}:${person.slack_user_id}` })
  if (first !== true) return
  const lang = normalizeLang(owner.language)
  await callSlack('chat.postMessage', {
    channel: owner.slack_user_id, text: mt(lang, 'bad_id_text'),
    blocks: [
      section(mt(lang, 'bad_id_heading', { name: person.full_name ?? '—', id: person.slack_user_id ?? '' })),
      { type: 'context', elements: [{ type: 'mrkdwn', text: mt(lang, 'bad_id_missed', { what: missed }) }] },
    ],
  })
}


// ===== 新人開通（2026-11） =====
//
// 新人還沒有系統帳號、也還沒設定語言，所以訊息與表單都中英文並列。

/** 找不到帳號時的回覆：說明＋「填寫資料申請開通」按鈕。 */
function noAccountBlocks(lang: Lang) {
  return [
    section(t(lang, 'no_account_heading')),
    { type: 'actions', elements: [onboardButton()] },
  ]
}

function onboardButton() {
  return {
    type: 'button', style: 'primary', action_id: 'onboard_open', value: 'open',
    text: { type: 'plain_text', text: '填寫資料 Fill in my details', emoji: true },
  }
}

/** 新人加入 Slack 的當下：私訊歡迎訊息。訪客、bot、已經有帳號的人不發。 */
async function welcomeNewMember(db: SupabaseClient, user: Record<string, any>) {
  if (!user?.id || user.is_bot || user.deleted || user.is_restricted || user.is_ultra_restricted || user.id === 'USLACKBOT') return
  const { data: existing } = await db.from('users').select('id').eq('slack_user_id', user.id).maybeSingle()
  if (existing) return
  const name = user.profile?.real_name || user.real_name || user.name || ''
  await dm(user.id, `歡迎加入 iDA！Welcome to iDA, ${name}!`, [
    section(`:wave: *歡迎加入 iDA${name ? `，${name}` : ''}！*\n請按下面的按鈕填寫基本資料，我們會幫你開通「iDA 管理系統」的帳號（請假、考核、按摩預約都在這裡）。開通後會再私訊你登入方式。`),
    section(`*Welcome to iDA!*\nPlease click the button below to fill in your details so we can set up your iDA Management Portal account (leave, reviews and massage booking). We will message you here with your sign-in details once it is ready.`),
    { type: 'actions', elements: [onboardButton()] },
  ])
}

/** 部門選項：跟網站「員工帳號管理」一樣，從現有在職同仁的部門彙整（不開放自由輸入）。 */
async function departmentOptions(db: SupabaseClient): Promise<string[]> {
  const { data } = await db.from('users').select('department').eq('is_active', true)
  return [...new Set((data ?? []).map((r: { department: string | null }) => r.department).filter(Boolean) as string[])].sort()
}

async function openOnboardingModal(db: SupabaseClient, slackUserId: string, triggerId: string) {
  const { data: account } = await db.from('users').select('id, is_active').eq('slack_user_id', slackUserId).maybeSingle()
  if (account) {
    await dm(slackUserId, '你已經有帳號了 You already have an account', [section(account.is_active === false
      ? ':warning: 你的帳號目前是停用狀態，請聯絡 HR。\nYour account is currently deactivated. Please contact HR.'
      : ':white_check_mark: 你已經有 iDA 管理系統的帳號，不需要再申請。忘記密碼請聯絡管理員。\nYou already have an iDA Management Portal account. If you forgot your password, please contact an administrator.')])
    return
  }

  // 預先帶入：上次送出的資料；沒有的話用 Slack 個人檔案的姓名與 email
  const { data: prev } = await db.from('onboarding_requests').select('*').eq('slack_user_id', slackUserId).maybeSingle()
  let slackName = '', slackEmail = ''
  if (!prev) {
    const info = await callSlack('users.info', { user: slackUserId })
    const u = (info as any)?.user
    slackName = u?.profile?.real_name || u?.real_name || ''
    slackEmail = u?.profile?.email || ''
  }
  const depts = await departmentOptions(db)
  const initialDept = prev?.department && depts.includes(prev.department) ? prev.department : null

  const textInput = (block: string, label: string, initial: string, opts: Record<string, unknown> = {}) => ({
    type: 'input', block_id: block,
    label: { type: 'plain_text', text: label, emoji: true },
    element: { type: 'plain_text_input', action_id: 'v', ...(initial ? { initial_value: initial } : {}), ...opts },
  })

  await callSlack('views.open', {
    trigger_id: triggerId,
    view: {
      type: 'modal', callback_id: 'submit_onboarding',
      title: { type: 'plain_text', text: '申請開通帳號', emoji: true },
      submit: { type: 'plain_text', text: '送出 Submit', emoji: true },
      close: { type: 'plain_text', text: '取消 Cancel', emoji: true },
      blocks: [
        contextLine('送出後，管理員或 HR 會幫你開通帳號，開通後會私訊你登入方式。\nAn administrator or HR will set up your account and message you the sign-in details.'),
        textInput('full_name', '姓名 Name', prev?.full_name ?? slackName, { max_length: 50 }),
        textInput('email', 'Email（登入帳號 Sign-in account）', prev?.email ?? slackEmail, { max_length: 120 }),
        textInput('job_title', '職稱 Job title', prev?.job_title ?? '', { max_length: 50 }),
        depts.length
          ? {
              type: 'input', block_id: 'department',
              label: { type: 'plain_text', text: '部門 Department', emoji: true },
              element: {
                type: 'static_select', action_id: 'v',
                placeholder: { type: 'plain_text', text: '請選擇 Select', emoji: true },
                ...(initialDept ? { initial_option: opt(initialDept, initialDept) } : {}),
                options: depts.slice(0, 100).map(d => opt(d, d)),
              },
            }
          : textInput('department', '部門 Department', prev?.department ?? '', { max_length: 50 }),
      ],
    },
  })
}

async function handleOnboardingSubmit(db: SupabaseClient, p: Record<string, any>) {
  const slackUserId: string = p.user?.id
  const v = p.view?.state?.values ?? {}
  const text = (block: string) => String(v[block]?.v?.value ?? '').trim()
  const fullName = text('full_name')
  const email = text('email').toLowerCase()
  const jobTitle = text('job_title')
  const department = String(v.department?.v?.selected_option?.value ?? v.department?.v?.value ?? '').trim()

  if (!fullName) return json({ response_action: 'errors', errors: { full_name: '請填姓名 Please enter your name' } })
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return json({ response_action: 'errors', errors: { email: 'Email 格式不對 Please enter a valid email' } })
  }
  if (!jobTitle) return json({ response_action: 'errors', errors: { job_title: '請填職稱 Please enter your job title' } })
  if (!department) return json({ response_action: 'errors', errors: { department: '請選部門 Please choose a department' } })

  const { data: account } = await db.from('users').select('id').eq('slack_user_id', slackUserId).maybeSingle()
  if (account) return json({ response_action: 'errors', errors: { full_name: '你已經有帳號了 You already have an account' } })
  // 不分大小寫比對；email 裡的 _ 和 % 在 ilike 是萬用字元，要先跳脫
  const { data: sameEmail } = await db.from('users').select('id')
    .ilike('email', email.replace(/[\\%_]/g, '\\$&')).limit(1).maybeSingle()
  if (sameEmail) {
    return json({ response_action: 'errors', errors: { email: '這個 email 已經有帳號，請聯絡 HR This email already has an account — please contact HR' } })
  }
  const { data: prev } = await db.from('onboarding_requests').select('status').eq('slack_user_id', slackUserId).maybeSingle()
  if (prev?.status === 'approved') {
    return json({ response_action: 'errors', errors: { full_name: '你的帳號已經開通了 Your account is already set up' } })
  }

  // 同一個表單按第二次：資料已經存了、也通知過 HR，不再重複
  if (await claimForm(db, p.view?.id, 'onboarding') === 'done') return json({ response_action: 'clear' })

  const { error } = await db.from('onboarding_requests').upsert({
    slack_user_id: slackUserId, full_name: fullName, email, job_title: jobTitle, department,
    status: 'pending', submitted_at: new Date().toISOString(), handled_by: null, handled_at: null, user_id: null,
  }, { onConflict: 'slack_user_id' })
  if (error) {
    console.error('存開通申請失敗', error.message)
    await dropForm(db, p.view?.id)
    return json({ response_action: 'errors', errors: { full_name: '送出失敗，請稍後再試 Something went wrong, please try again' } })
  }
  await finishForm(db, p.view?.id, slackUserId)

  background((async () => {
    await dm(slackUserId, '已收到你的資料 We got your details', [section(
      `:white_check_mark: *已收到你的資料！* 管理員或 HR 開通帳號後會再私訊你登入方式。\n*We got your details!* We will message you here with your sign-in details once your account is ready.\n\n*姓名 Name:* ${fullName}\n*Email:* ${email}\n*職稱 Job title:* ${jobTitle}\n*部門 Department:* ${department}`)])
    await notifyOnboardingAdmins(db, { fullName, email, jobTitle, department, resubmitted: !!prev })
  })())
  return json({ response_action: 'clear' })
}

/** 私訊所有在職的 HR 與管理員：有新人待開通（使用者決定 2026-11）。 */
async function notifyOnboardingAdmins(
  db: SupabaseClient,
  r: { fullName: string; email: string; jobTitle: string; department: string; resubmitted: boolean },
) {
  const { data } = await db.from('users')
    .select('id, slack_user_id, language')
    .eq('is_active', true).or('is_admin.eq.true,is_finance.eq.true')
  const site = (Deno.env.get('SITE_URL') ?? '').trim().replace(/\/+$/, '')
  for (const a of (data ?? []) as { slack_user_id: string | null; language: string | null }[]) {
    if (!a.slack_user_id?.trim()) continue
    const en = normalizeLang(a.language) === 'en'
    const heading = en
      ? `:bust_in_silhouette: *${r.resubmitted ? 'Updated account request' : 'New account request'}*`
      : `:bust_in_silhouette: *${r.resubmitted ? '新人更新了開通資料' : '有新人申請開通帳號'}*`
    const lines = en
      ? [`*Name:* ${r.fullName}`, `*Email:* ${r.email}`, `*Job title:* ${r.jobTitle}`, `*Department:* ${r.department}`]
      : [`*姓名：* ${r.fullName}`, `*Email：* ${r.email}`, `*職稱：* ${r.jobTitle}`, `*部門：* ${r.department}`]
    const note = en
      ? 'Go to Admin → Employee Accounts → Pending, fill in the hire date, approval flow and manager, then click Activate.'
      : '請到「管理後台 → 員工帳號管理 → 待開通」補上入職日期、審核流程、直屬主管後按「開通」。'
    const blocks: unknown[] = [section(`${heading}\n${lines.join('\n')}`), contextLine(note)]
    if (site) {
      blocks.push({ type: 'actions', elements: [{
        type: 'button', url: `${site}/admin`, action_id: 'onboard_go_admin',
        text: { type: 'plain_text', text: en ? 'Open Employee Accounts' : '前往開通', emoji: true },
      }] })
    }
    await dm(a.slack_user_id, en ? `New account request: ${r.fullName}` : `${r.fullName} 申請開通帳號`, blocks)
  }
}

