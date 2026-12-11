// 事件通知：由前端在關鍵動作發生後呼叫。
//
//   new_request                 有人送出（或重送）假單 → 私訊目前這一關的簽核人
//   approved                    假單最後一關核准     → 私訊申請人＋通知對象；
//                                                     群組發「新增假期」公告（WFH：涵蓋今天才補發）
//   rejected                    假單被拒絕           → 私訊申請人
//   leave_announce_update       HR 修改或刪除假單之後 → 群組裡那則「新增假期」公告跟著改／收回
//   leave_announce              Slack 上核准（slack-interactions）之後 → 發「新增假期」公告
//   bulletin_published          公告欄發布或修改了一則公告（request_id = 公告 id）→ 第一次：發到請假群組＋
//                               App 推播給所有在職同仁；之後：改寫群組那則訊息（不再推播）
//   bulletin_delete             刪除公告（request_id = 公告 id）→ 收回群組那則訊息、刪掉檔案與公告。
//                               只有管理員／HR／老闆能刪：這裡會用呼叫者的登入身分再確認一次
//   suggestion_new              匿名意見箱有新意見或補充（網站、Slack 投稿後呼叫；request_id 隨便帶）→
//                               Minimon 私訊老闆＋推播，附「查看並回覆」。不帶任何投稿人資訊，內容也不放進 Slack；
//                               只發資料庫裡「還沒通知過」的，誰來呼叫都不會重複發
//   milestone_announce          升級之路「恭喜達標」（request_id = 年度 id；body 另帶 text、mention_mode、mention_user_ids）→
//                               老闆在網站上確認要發才會呼叫：發到活動群組（SLACK_EVENT_CHANNEL）＋App 推播給所有在職同仁。
//                               只有老闆能發：這裡會用呼叫者的登入身分再確認一次
// Outlook 行事曆（2026-12）：新增假期公告（核准／HR 修改、刪除）同時寄 Outlook 會議邀請給 Taipei@，
//   見 _shared/calendar.ts 與 syncCalendar()。CALENDAR_MODE：沒設＝不寄、test＝只寄給 CALENDAR_TEST_TO、live＝寄給 CALENDAR_TO。
//   ?scope=calendar_test&step=create|update|cancel：寄一封範例邀請給 CALENDAR_TEST_TO（測試寄信設定用）
//   bulletin_reminders          公告的提醒（request_id 隨便帶）→ 該私訊預覽的私訊、該發的發、過時沒確認的取消。
//                               排程每分鐘用 ?scope=reminders 呼叫；網站存完提醒也會呼叫一次（馬上私訊預覽）
//
// 新增假期公告（2026-11 使用者決定）：假單一核准（含 HR 代登記）就在群組（SLACK_LEAVE_CHANNEL）
// 發一則「誰、哪天、請多久、職務代理人」，不用等到前一天、當天的請假名單。
//   · 在家工作（WFH）不發；已經整個過去的假（例如 HR 事後補登）不發
//   · 取代原本的「今日臨時請假」補發公告（同一張假單只會有一則）；WFH 的「今日在家工作」補發照舊
//   · HR 改了日期、時間 → 改寫那則公告；HR 刪除假單、改成 WFH → 收回（刪除）那則公告
//   · 公告在哪裡記在 leave_announcements（migration 20261130_leave_announcements.sql）
//
// 職務代理人（2026-11）：同仁送出的假單先由代理人確認。
//   new_request  還在等代理人確認 → 私訊代理人（同意代理／不能代理按鈕，按鈕由 slack-interactions 處理）；
//                代理人已同意     → 照舊私訊目前這一關的簽核人
//   proxy_decided 代理人在網頁上回覆之後 → 依假單現在的狀態：不能代理（已退回）通知申請人；
//                同意且還要簽核 → 通知第 1 關簽核人；同意且流程沒有關卡（已核准）→ 走「已核准」
//
// 前面三種的呼叫點在 LeaveForm.jsx / MyLeaves.jsx / Home.jsx，呼叫格式已經
// 存在於前端，這支 function 是照著那個既有的 { type, request_id } 契約寫的。
//
// App 推播（2026-11）：每一則私訊都同時發 App 推播給同一批人，沒有 Slack ID 但有開
// App 通知的人也收得到（只收得到推播）。頻道公告不發推播。
//
// 語言：每一則通知都照「收件人自己」users.language 的設定發，不是看誰觸發
// 動作。核准假單的主管可能是中文介面，但假單是發給可能設定英文的申請人 ——
// 一則訊息只會用收件人自己的語言。頻道公告（今日臨時請假補發）沒有單一收件
// 人，語言固定，見 SLACK_CHANNEL_LANGUAGE（未設定＝中文，行為與改版前一致）。

import {
  adminClient, currentApprovers, notificationTargetRecipients, loadHolidays,
  leaveDetailLines, digestLine, taipeiNow, taipeiToday, DIGEST_HOUR, countWorkdays,
  LEAVE_SELECT, toRecipients, proxyDetailLines, announceLine, type LeaveRow, type Recipient,
} from '../_shared/leave.ts'
import { dmManyLocalized, dmUser, postToChannel, updateMessage, deleteMessage, shareFiles, deleteSlackFile, section, contextLine } from '../_shared/slack.ts'
import { pushToUsers } from '../_shared/push.ts'
import { buildIcs, buildMessage, calendarSummary, sendMail, smtpConfig, type CalendarLeave } from '../_shared/calendar.ts'
import { normalizeLang, t, weekdayKey, type Lang } from '../_shared/i18n.ts'

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
}

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...CORS, 'Content-Type': 'application/json' },
  })
}

/** 公開頻道公告固定用哪個語言：沒設定環境變數就照舊全部中文。 */
function channelLang(): Lang {
  return normalizeLang(Deno.env.get('SLACK_CHANNEL_LANGUAGE'))
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS })

  try {
    // 排程（每分鐘）：公告的提醒。排程帶的 body 不是我們的格式，所以先看網址
    const scope = new URL(req.url).searchParams.get('scope')
    if (scope === 'reminders') return json(await processReminders(adminClient()))
    // 一次性：Minimon 私訊老闆升級之路的編輯方式（migration 20261213_milestone_intro_dm.sql 執行時呼叫）
    if (scope === 'milestone_intro') return json(await milestoneIntro(adminClient()))
    if (scope === 'calendar_test') return json(await calendarTest(new URL(req.url).searchParams.get('step') || 'create'))

    const payload = await req.json()
    const { type, request_id } = payload
    const db = adminClient()

    if (type === 'bulletin_reminders') return json(await processReminders(db))
    if (!request_id) return json({ error: '缺少 request_id' }, 400)
    await loadHolidays(db)   // 通知裡的「N 天」要扣國定假日

    // 這兩種在讀假單之前處理：HR 刪除之後假單已經不在了，一樣要能收回公告
    if (type === 'leave_announce_update') return json({ channel: await syncAnnouncement(db, request_id, 'update') })
    if (type === 'leave_announce') return json({ channel: await syncAnnouncement(db, request_id, 'create') })
    if (type === 'bulletin_published') return json(await syncBulletin(db, request_id))
    if (type === 'suggestion_new') return json(await notifyBossSuggestions(db))
    if (type === 'milestone_announce') {
      if (!(await callerIsBoss(db, req))) return json({ error: '只有老闆可以發恭喜達標' }, 403)
      return json(await announceMilestone(db, request_id, payload))
    }
    if (type === 'bulletin_delete') {
      if (!(await callerIsBulletinEditor(db, req))) return json({ error: '只有管理員、HR、老闆可以刪除公告' }, 403)
      return json(await deleteBulletin(db, request_id))
    }

    const { data, error } = await db
      .from('leave_requests').select(LEAVE_SELECT).eq('id', request_id).single()
    if (error) return json({ error: `讀取假單失敗：${error.message}` }, 500)
    const leave = data as unknown as LeaveRow

    switch (type) {
      // 一人部門選 N/A（2026-12）：沒有代理人確認 → 直接通知簽核人；流程沒有關卡的人（老闆）資料庫已經直接核准 → 走核准後的通知
      case 'new_request': return json(leave.proxy_status === 'pending'
        ? await notifyProxyRequest(leave)
        : leave.status === 'approved' ? await notifyApproved(db, leave)
        : await notifyApprovers(db, leave))
      case 'proxy_decided': return json(await notifyProxyDecided(db, leave))
      case 'approved':    return json(await notifyApproved(db, leave))
      case 'rejected':    return json(await notifyRejected(db, leave))
      case 'hr_registered': return json(await notifyHrRegistered(db, leave))
      case 'leave_disputed': return json(await notifyDisputeToHr(db, leave))
      default:            return json({ error: `未知的通知類型：${type}` }, 400)
    }
  } catch (e) {
    // 通知失敗不應該讓使用者的操作看起來像失敗（假單其實已經送出了），
    // 所以錯誤訊息照實回傳讓前端可以記錄，但不丟 500 以外的副作用。
    return json({ error: (e as Error).message }, 500)
  }
})

/** 請代理人確認：只給基本資料（誰、什麼假、哪天），附「同意代理／不能代理」按鈕。 */
async function notifyProxyRequest(leave: LeaveRow) {
  const recipients = toRecipients([leave.proxy as { id?: string; slack_user_id?: string | null; language?: string | null } | null])
  if (recipients.length === 0) return { skipped: '找不到職務代理人' }
  const name = leave.requester?.full_name ?? ''
  return await dmManyLocalized(recipients, (lang) => ({
    text: t(lang, 'proxy_request_text', { name }),
    blocks: [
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
    ],
  }), { url: '/', tag: `proxy-req-${leave.id}`, todo: true })
}

/** 代理人在網頁上回覆之後：照假單現在的狀態通知該通知的人（不信任呼叫端，一律看資料庫）。 */
async function notifyProxyDecided(db: ReturnType<typeof adminClient>, leave: LeaveRow) {
  if (leave.status === 'returned' && leave.proxy_status === 'rejected') return await notifyProxyDeclined(leave)
  if (leave.status === 'pending' && leave.proxy_status === 'approved') return await notifyApprovers(db, leave)
  if (leave.status === 'approved' && leave.proxy_status === 'approved') return await notifyApproved(db, leave)
  return { skipped: '假單目前不是代理人剛回覆完的狀態' }
}

/** 代理人不能代理 → 通知申請人（含原因），請他換人重新送出。 */
async function notifyProxyDeclined(leave: LeaveRow) {
  const recipients = toRecipients([leave.requester])
  if (recipients.length === 0) return { skipped: '找不到申請人' }
  const proxy = leave.proxy?.full_name ?? ''
  return await dmManyLocalized(recipients, (lang) => ({
    text: t(lang, 'proxy_declined_text', { proxy }),
    blocks: [
      section(t(lang, 'proxy_declined_heading', {
        detail: leaveDetailLines(leave, lang, [t(lang, 'proxy_declined_reason', { reason: leave.proxy_comment ?? '' })]),
      })),
      contextLine(t(lang, 'proxy_declined_note')),
    ],
  }), { url: '/leave/my', tag: `leave-${leave.id}` })
}

async function notifyApprovers(db: ReturnType<typeof adminClient>, leave: LeaveRow) {
  const recipients = await currentApprovers(db, leave)
  if (recipients.length === 0) return { skipped: '這一關沒有設定簽核人' }

  return await dmManyLocalized(recipients, (lang) => ({
    text: t(lang, 'new_request_text', { name: leave.requester?.full_name ?? '' }),
    blocks: [
      section(t(lang, 'new_request_heading', { detail: leaveDetailLines(leave, lang) })),
      // 按鈕由 slack-interactions 那支處理（Slack 會把所有互動事件送到 App
      // 設定的同一個 Interactivity Request URL），所以這裡只負責把按鈕畫出來。
      {
        type: 'actions',
        elements: [
          { type: 'button', style: 'primary', text: { type: 'plain_text', text: t(lang, 'btn_approve'), emoji: true },
            action_id: 'approve_leave', value: leave.id },
          { type: 'button', style: 'danger', text: { type: 'plain_text', text: t(lang, 'btn_reject'), emoji: true },
            action_id: 'reject_leave', value: leave.id },
        ],
      },
      contextLine(t(lang, 'review_on_web_hint')),
    ],
  }), { url: '/', tag: `leave-${leave.id}`, todo: true })
}

/**
 * HR 代登記請假後，私訊當事人請他確認。
 *
 * 通知裡一定要明寫「期限前未提出異議視同確認」—— 這是整個機制成立的關鍵：
 * 同仁沒按確認的情況一定會發生（本來就是因為大家會忘記才做這個功能），
 * 所以規則必須在通知的當下就講清楚，事後才不會有爭議。
 *
 * 沒填 Slack ID 的人收不到，這裡回報出去讓 HR 知道要口頭補講 —— 靜默跳過
 * 的話，HR 會以為通知發出去了。
 *
 * 除了私訊當事人，如果這張假涵蓋今天，也要發那則「今日臨時請假」頻道公告：
 * 代登記處理的正是「人今天真的沒來、大家卻不知道」這種情況，那則公告的存在
 * 意義就是讓同事知道今天找不到誰。代登記的假單一建立就是 approved、不走
 * 簽核，所以不會經過 notifyApproved 那條路徑，得在這裡自己叫一次。
 */
async function notifyHrRegistered(db: ReturnType<typeof adminClient>, leave: LeaveRow) {
  const results: Record<string, unknown> = {}

  // 公告與私訊互相獨立：當事人沒填 Slack ID 不該讓公告也跟著不發 ——
  // 同事還是需要知道今天誰不在。
  results.channel = await announceApproved(db, leave)

  const slackId = leave.requester?.slack_user_id ?? ''
  if (!slackId) results.note = 'requester 沒有填 Slack User ID，Slack 通知未發送（有開 App 通知的話會收到推播）'

  const lang = normalizeLang(leave.requester?.language)
  const deadline = leave.ack_deadline
    ? new Date(leave.ack_deadline).toLocaleDateString(lang === 'en' ? 'en-US' : 'zh-TW')
    : ''

  results.dm = await dmManyLocalized([{ userId: leave.requester?.id, slackUserId: slackId, language: lang }], (l) => ({
    text: t(l, 'hrreg_dm_text'),
    blocks: [
      section(t(l, 'hrreg_dm_heading', { detail: leaveDetailLines(leave, l) })),
      contextLine(t(l, 'hrreg_dm_note', { deadline })),
      // 兩顆按鈕由 slack-interactions 那支處理（Slack 會把所有互動事件送到
      // App 設定的同一個 Interactivity Request URL），這裡只負責畫出來。
      //
      // 一定要給「有異議」一條路：只放「確認」的話，內容有錯的人無處可按，
      // 而「N 天內未提出異議視同確認」那句話的前提就是他「按得到」異議。
      {
        type: 'actions',
        elements: [
          { type: 'button', style: 'primary', text: { type: 'plain_text', text: t(l, 'btn_ack_confirm'), emoji: true },
            action_id: 'ack_registered_leave', value: leave.id },
          { type: 'button', text: { type: 'plain_text', text: t(l, 'btn_ack_dispute'), emoji: true },
            action_id: 'dispute_registered_leave', value: leave.id },
        ],
      },
    ],
  }), { url: '/leave/my', tag: `leave-${leave.id}` })
  return results
}

/**
 * 同仁對 HR 代登記的假單提出修改異議 → 通知「登記那筆的 HR 本人」。
 *
 * 只通知登記者（registered_by），不是全體 HR —— 誰登的誰處理，責任最清楚
 * （2026-09 與使用者確認）。
 *
 * ⚠️ 這段與 slack-interactions 的 notifyDisputeToHr 是同一件事的兩份實作，
 * 因為提出異議有兩個入口：網頁上按走這支，Slack 訊息上按走那支。改這裡的話
 * 那支也要跟著改。
 *
 * 異議理由讀資料庫而不是從請求帶進來：呼叫端傳什麼都不能信，而且那一欄
 * 剛剛才寫進去，資料庫裡的才是真正被記錄下來的版本。
 */
async function notifyDisputeToHr(db: ReturnType<typeof adminClient>, leave: LeaveRow) {
  if (!leave.registered_by) return { skipped: '這不是 HR 代登記的假單' }
  if (!leave.dispute_reason) return { skipped: '這筆沒有異議內容' }

  const { data: hr } = await db
    .from('users').select('id, slack_user_id, language').eq('id', leave.registered_by).maybeSingle()
  if (!hr) return { skipped: '找不到登記者' }

  return {
    dm: await dmManyLocalized(toRecipients([hr]), (l) => ({
      text: t(l, 'dispute_hr_text', { name: leave.requester?.full_name ?? '' }),
      blocks: [
        section(t(l, 'dispute_hr_heading', {
          detail: leaveDetailLines(leave, l, [t(l, 'dispute_hr_reason', { reason: leave.dispute_reason })]),
        })),
        contextLine(t(l, 'dispute_hr_note')),
      ],
    }), { url: '/leave/my', tag: `leave-${leave.id}` }),
  }
}

async function notifyApproved(db: ReturnType<typeof adminClient>, leave: LeaveRow) {
  const results: Record<string, unknown> = {}

  // 1) 通知申請人本人 ＋ 管理後台設定的「核准通知對象」
  const requesterRecipient: Recipient[] = toRecipients([leave.requester])
  const targetRecipients = await notificationTargetRecipients(db)
  const recipients = dedupeRecipients([...requesterRecipient, ...targetRecipients])

  // 推播點開：申請人到「我的假單」，通知對象到首頁（日曆）
  const requesterId = leave.requester?.id
  results.dm = await dmManyLocalized(recipients, (lang) => ({
    text: t(lang, 'approved_text'),
    blocks: [section(t(lang, 'approved_heading', { detail: leaveDetailLines(leave, lang) }))],
  }), (r) => ({ url: r.userId && r.userId === requesterId ? '/leave/my' : '/', tag: `leave-${leave.id}` }))

  // 職務代理人的通知刻意等到「核准後」才發 —— 假單還沒過就先通知，萬一被
  // 駁回，代理人已經以為要代班了。
  //
  // 代理人同時也是「核准通知對象」時會收到兩則，這裡不做去重：兩則講的是
  // 不同的事（一則知會、一則有交辦動作），使用者要求兩則都留（2026-09 確認）。
  results.proxy = await notifyProxy(db, leave)

  // 2) 群組的「新增假期」公告（WFH 照舊只補發「今日在家工作」）
  results.channel = await announceApproved(db, leave)

  return results
}

// ===== 匿名意見箱（2026-12） =====

async function notifyBossSuggestions(db: ReturnType<typeof adminClient>) {
  const { data: pending, error } = await db.rpc('suggestion_claim_notifications')
  if (error) return { error: error.message }
  const rows = (pending ?? []) as { suggestion_id: string; is_new: boolean }[]
  if (rows.length === 0) return { skipped: '沒有新的意見' }
  const { data: bosses } = await db.from('users').select('id, slack_user_id, language')
    .eq('role', 'boss').or('is_active.is.null,is_active.eq.true')
  const recipients = toRecipients(bosses ?? [])
  if (recipients.length === 0) return { skipped: '找不到老闆的帳號' }
  const site = (Deno.env.get('SITE_URL') ?? '').trim().replace(/\/+$/, '')
  const results: unknown[] = []
  for (const r of rows) {
    const url = `/suggestions?id=${r.suggestion_id}`
    results.push(await dmManyLocalized(recipients, (lang) => ({
      text: t(lang, r.is_new ? 'suggestion_new_text' : 'suggestion_more_text'),
      blocks: [
        section(t(lang, r.is_new ? 'suggestion_new_heading' : 'suggestion_more_heading')),
        ...(site ? [{ type: 'actions', elements: [{ type: 'button', style: 'primary', text: { type: 'plain_text', text: t(lang, 'suggestion_btn'), emoji: true }, url: `${site}${url}` }] }] : []),
        contextLine(t(lang, site ? 'suggestion_note' : 'suggestion_note_no_site')),
      ],
    }), { url, tag: `suggestion-${r.suggestion_id}` }))
  }
  return { notified: rows.length, results }
}

// ===== 公告欄（2026-12） =====

interface BulletinRow {
  id: string; category: string; title: string; title_en: string | null; body: string; body_en: string | null
  cover_path: string | null; attachments: { path?: string; name?: string }[] | null; slack_channel: string | null; slack_ts: string | null
  items?: { zh?: string; en?: string; audience?: string; kind?: string }[] | null
  slack_target?: string | null
  slack_refs?: SlackRef[] | null
  mention_mode?: string | null
  mention_user_ids?: string[] | null
  link_url?: string | null
  link_label?: string | null
}

/** 一則公告在某個 Slack 群組的訊息，以及跟著分享的檔案 */
interface SlackRef { channel: string; ts: string; files?: { path: string; id: string }[] }

const BULLETIN_COLS = 'id, category, title, title_en, body, body_en, items, cover_path, attachments, slack_channel, slack_ts, slack_target, slack_refs, mention_mode, mention_user_ids, link_url, link_label'

/**
 * 要 tag 的人（2026-12 使用者決定）：@channel 或指定同仁（用系統帳號找 Slack ID，沒填的略過）。
 * 回傳放在訊息最上面的那一行；不 tag 的話回傳空字串。
 */
async function mentionLine(db: ReturnType<typeof adminClient>, p: BulletinRow): Promise<string> {
  if (p.mention_mode === 'channel') return '<!channel>'
  if (p.mention_mode !== 'people' || !p.mention_user_ids?.length) return ''
  const { data } = await db.from('users').select('slack_user_id').in('id', p.mention_user_ids)
  return (data ?? []).map(u => u.slack_user_id).filter(Boolean).map(id => `<@${id}>`).join(' ')
}

/**
 * 公告要發到哪些群組（2026-12 使用者決定）：制度、系統更新 → 請假群組；活動 → 活動群組；
 * 其他 → 發布的人選（leave／event／both／none，沒選就當請假群組）。回傳頻道 ID（沒設定的略過）。
 */
function bulletinChannels(p: BulletinRow): { channels: string[]; missing: string[] } {
  const target = p.category === 'event' ? 'event'
    : p.category === 'other' ? (p.slack_target || 'leave')
    : 'leave'
  const want = target === 'both' ? ['leave', 'event'] : target === 'none' ? [] : [target]
  const env = { leave: 'SLACK_LEAVE_CHANNEL', event: 'SLACK_EVENT_CHANNEL' } as const
  const channels: string[] = []
  const missing: string[] = []
  for (const w of want) {
    const id = Deno.env.get(env[w as 'leave' | 'event'])
    if (id) channels.push(id)
    else missing.push(env[w as 'leave' | 'event'])
  }
  return { channels, missing }
}

/**
 * 內文裡夾的 GIF／圖片（2026-12）：單獨一行 `![](來源)`，來源是 https 網址或 bulletin:<路徑>。
 * 跟網站的 src/lib/richMedia.js 同一個寫法。
 */
const MEDIA_LINE = /^!\[\]\((\S+)\)$/
function mediaRefs(text: string | null | undefined): string[] {
  return String(text ?? '').split('\n').map(l => MEDIA_LINE.exec(l.trim())?.[1]).filter((x): x is string => !!x)
}
function stripMediaLines(text: string | null | undefined): string {
  return String(text ?? '').split('\n').filter(l => !MEDIA_LINE.test(l.trim())).join('\n').replace(/\n{3,}/g, '\n\n').trim()
}
/** 內文裡上傳的圖片路徑（中文、英文內文都算，不重複） */
function inlineBulletinPaths(p: BulletinRow): string[] {
  const out: string[] = []
  for (const r of [...mediaRefs(p.body), ...mediaRefs(p.body_en)]) {
    if (r.startsWith('bulletin:') && !out.includes(r.slice(9))) out.push(r.slice(9))
  }
  return out
}

/** 公告的封面圖＋內文的圖片＋附件（要一併分享到 Slack 的檔案），依顯示順序 */
function bulletinFiles(p: BulletinRow): { path: string; name: string }[] {
  const out: { path: string; name: string }[] = []
  const nameOf = (path: string) => path.split('/').pop()?.replace(/^\d+-/, '') || 'image'
  if (p.cover_path) out.push({ path: p.cover_path, name: nameOf(p.cover_path) })
  for (const path of inlineBulletinPaths(p)) if (!out.some(f => f.path === path)) out.push({ path, name: nameOf(path) })
  for (const a of p.attachments ?? []) if (a?.path) out.push({ path: a.path, name: a.name || a.path.split('/').pop() || 'file' })
  return out
}

async function shareBulletinFiles(db: ReturnType<typeof adminClient>, channel: string, files: { path: string; name: string }[], threadTs?: string) {
  if (!files.length) return []
  const loaded: { path: string; name: string; data: Uint8Array }[] = []
  for (const f of files) {
    const { data, error } = await db.storage.from('bulletin').download(f.path)
    if (error || !data) { console.error('讀取公告檔案失敗', f.path, error?.message); continue }
    loaded.push({ ...f, data: new Uint8Array(await data.arrayBuffer()) })
  }
  const ids = await shareFiles(channel, loaded.map(f => ({ name: f.name, data: f.data })), threadTs)
  return loaded.map((f, i) => ({ path: f.path, id: ids[i] }))
}

async function removeRef(ref: SlackRef) {
  for (const f of ref.files ?? []) {
    try { await deleteSlackFile(f.id) } catch (e) { console.error('收回公告檔案失敗', e) }
  }
  try { await deleteMessage(ref.channel, ref.ts) } catch (e) { console.error('收回公告訊息失敗', e) }
}

/**
 * 公告的按鈕（2026-12 使用者決定）：有連結（例如報名表）的話，Slack 上直接放一顆按鈕連過去，
 * 不用先點「查看公告」到系統裡。按鈕上的字由發公告的人自己填（「報名」「點餐」…），
 * 舊公告沒填就寫「開啟連結」。再來才是「查看公告」。
 * 群組訊息只有一種語言，用中文的按鈕文字（英文的只在網站英文介面顯示）。
 */
function bulletinButtons(p: BulletinRow, lang: Lang): unknown[] {
  const site = (Deno.env.get('SITE_URL') ?? '').trim().replace(/\/+$/, '')
  const link = (p.link_url ?? '').trim()
  const elements: unknown[] = []
  if (/^https?:\/\//i.test(link)) {
    elements.push({ type: 'button', style: 'primary', text: { type: 'plain_text', text: (p.link_label ?? '').trim().slice(0, 75) || t(lang, 'bulletin_btn_link'), emoji: true }, url: link.slice(0, 3000) })
  }
  if (site) elements.push({ type: 'button', text: { type: 'plain_text', text: t(lang, 'bulletin_btn'), emoji: true }, url: `${site}/?post=${p.id}` })
  return elements.length ? [{ type: 'actions', elements }] : []
}

/** 在訊息最上面放 tag；兩個群組都發時只在活動群組 tag（使用者決定） */
function addMention<M extends { text: string; blocks: unknown[] }>(p: BulletinRow, ch: string, mention: string, msg: M): M {
  if (!mention || (bulletinChannels(p).channels.length > 1 && ch !== Deno.env.get('SLACK_EVENT_CHANNEL'))) return msg
  return { ...msg, text: `${mention} ${msg.text}`, blocks: [section(mention), ...msg.blocks] }
}

/** 呼叫者（網頁登入的人）是不是管理員、HR 或老闆 */
async function callerIsBulletinEditor(db: ReturnType<typeof adminClient>, req: Request): Promise<boolean> {
  const token = (req.headers.get('Authorization') ?? '').replace(/^Bearer\s+/i, '')
  if (!token) return false
  const { data: auth } = await db.auth.getUser(token)
  if (!auth?.user) return false
  const { data: u } = await db.from('users').select('is_admin, is_finance, role, is_active').eq('id', auth.user.id).maybeSingle()
  return !!u && u.is_active !== false && (u.is_admin || u.is_finance || u.role === 'boss')
}

function bulletinMessage(p: BulletinRow, lang: Lang) {
  const title = (lang === 'en' && p.title_en) || p.title
  const rawBody = (lang === 'en' && p.body_en) || p.body || ''
  const body = stripMediaLines(rawBody).replace(/\s+/g, ' ').trim()
  const excerpt = body.length > 140 ? `${body.slice(0, 140)}…` : body
  const site = (Deno.env.get('SITE_URL') ?? '').trim().replace(/\/+$/, '')
  // 系統更新（2026-12 使用者決定）：標題本身就是活潑的「✨ What's New in the iDA App：…」／「🛠️ What We Fixed：…」，
  // 內容列出每一項＋for 誰；新功能和修正都有的話分兩段
  const isUpdate = p.category === 'update'
  const blocks: unknown[] = [section(isUpdate
    ? t(lang, 'bulletin_update_heading', { title })
    : t(lang, 'bulletin_heading', { category: t(lang, `bulletin_cat_${p.category}` as never), title }))]
  // 系統更新常常是一篇短文：整篇放進群組（保留分段），其他公告只放摘要
  const fullBody = stripMediaLines(rawBody)
  if (isUpdate && fullBody) blocks.push(section(fullBody.length > 2900 ? `${fullBody.slice(0, 2900)}…` : fullBody))
  else if (excerpt) blocks.push(section(excerpt))
  const items = Array.isArray(p.items) ? p.items : []
  if (isUpdate && items.length) {
    const forKey = (a?: string) => (a === 'admin' ? 'bulletin_for_admin' : a === 'boss' ? 'bulletin_for_boss' : 'bulletin_for_employee')
    const line = (it: { zh?: string; en?: string; audience?: string }) => `• ${(lang === 'en' && it.en) || it.zh || ''}　_${t(lang, forKey(it.audience))}_`
    const fixes = items.filter(it => it.kind === 'fix')
    const news = items.filter(it => it.kind !== 'fix')
    const groups = fixes.length && news.length
      ? [`${t(lang, 'bulletin_kind_new')}\n${news.map(line).join('\n')}`, `${t(lang, 'bulletin_kind_fix')}\n${fixes.map(line).join('\n')}`]
      : [items.map(line).join('\n')]
    for (const g of groups) blocks.push(section(g.slice(0, 2900)))
  }
  blocks.push(...bulletinButtons(p, lang))
  if (!site) blocks.push(contextLine(t(lang, 'bulletin_note')))
  // 內文裡貼的網路 GIF（例如 GIPHY）：直接顯示在公告下方；上傳的圖另外分享成檔案
  for (const r of mediaRefs(rawBody).filter(r => /^https:\/\//i.test(r)).slice(0, 10)) {
    blocks.push({ type: 'image', image_url: r, alt_text: 'GIF' })
  }
  return { text: isUpdate ? t(lang, 'bulletin_update_text', { title }) : t(lang, 'bulletin_text', { title }), blocks, title, excerpt }
}

/**
 * 發布或修改公告之後，讓 Slack 跟公告一致：
 *   · 第一次（還沒發過）：發到該發的群組（＋分享封面圖、附件），App 推播給所有在職同仁
 *     （選「不發到 Slack」的只放公告欄，也不推播）
 *   · 之後：改寫各群組那則訊息；附件有增減就跟著分享／收回；「其他」類改了群組就搬過去
 *   · slack_ts 是「發過了沒」的記號：null 還沒、pending 正在發、hold 先不要發（系統更新等使用者決定）、
 *     posted（或舊的訊息時間戳）已經發過
 */
async function syncBulletin(db: ReturnType<typeof adminClient>, postId: string) {
  const { data } = await db.from('bulletin_posts').select(BULLETIN_COLS).eq('id', postId).maybeSingle()
  const post = data as BulletinRow | null
  if (!post) return { skipped: '找不到這則公告' }
  if (post.slack_ts === 'hold') return { skipped: '這則先不發到群組' }
  const first = !post.slack_ts
  if (first) {
    // 先占位，兩個人同時按儲存也只會發一次
    const { data: claimed } = await db.from('bulletin_posts').update({ slack_ts: 'pending' })
      .eq('id', postId).is('slack_ts', null).select('id')
    if (!claimed?.length) return { skipped: '這則公告正在發送' }
  } else if (post.slack_ts === 'pending') {
    return { skipped: '這則公告正在發送' }
  }

  const lang = channelLang()
  const msg = bulletinMessage(post, lang)
  // tag：每種類型都可以；兩個群組都發時只在活動群組 tag（使用者決定）。
  // Slack 只有第一次發出時會通知；之後改寫訊息時照樣放著，看起來一致，但不會再通知
  const mention = await mentionLine(db, post)
  const withMention = (ch: string) => addMention(post, ch, mention, msg)
  const { channels, missing } = bulletinChannels(post)
  const files = bulletinFiles(post)
  const refs: SlackRef[] = [...(post.slack_refs ?? [])]
  const results: Record<string, unknown> = { missing }
  let failed = 0

  // 不該再出現的群組（「其他」類改了選擇）→ 收回
  for (const ref of refs.filter(r => !channels.includes(r.channel))) await removeRef(ref)
  const kept = refs.filter(r => channels.includes(r.channel))

  const next: SlackRef[] = []
  for (const ch of channels) {
    const ref = kept.find(r => r.channel === ch)
    try {
      if (!ref) {
        const m = withMention(ch)
        const res = await postToChannel(ch, m.text, m.blocks)
        const posted: SlackRef = { channel: String(res.channel), ts: String(res.ts), files: [] }
        next.push(posted)
        results[ch] = 'posted'
        // 檔案分享失敗（例如 Slack App 還沒加 files:write）不影響文字公告；下次修改儲存時會再補分享
        try { posted.files = await shareBulletinFiles(db, ch, files) } catch (e) { results[`${ch}_files`] = `failed: ${(e as Error).message}` }
        continue
      }
      const m = withMention(ref.channel)
      await updateMessage(ref.channel, ref.ts, m.text, m.blocks)
      // 附件有增減：拿掉的收回、新的分享（新的會出現在頻道比較下面的位置）
      const have = ref.files ?? []
      const wantPaths = new Set(files.map(f => f.path))
      for (const f of have.filter(f => !wantPaths.has(f.path))) {
        try { await deleteSlackFile(f.id) } catch (e) { console.error('收回公告檔案失敗', e) }
      }
      const havePaths = new Set(have.map(f => f.path))
      let added: { path: string; id: string }[] = []
      try { added = await shareBulletinFiles(db, ch, files.filter(f => !havePaths.has(f.path))) } catch (e) { results[`${ch}_files`] = `failed: ${(e as Error).message}` }
      next.push({ ...ref, files: [...have.filter(f => wantPaths.has(f.path)), ...added] })
      results[ch] = 'updated'
    } catch (e) {
      failed++
      if (ref) next.push(ref)
      results[ch] = `failed: ${(e as Error).message}`
    }
  }

  // 第一次全部失敗 → 放回「還沒發過」，下次儲存時再試
  const allFailed = first && channels.length > 0 && failed === channels.length
  await db.from('bulletin_posts').update({ slack_refs: next, slack_ts: allFailed ? null : 'posted' }).eq('id', postId)

  // 選「不發到 Slack」（只有「其他」類可以選）的只放公告欄，也不推播
  const quiet = post.category === 'other' && post.slack_target === 'none'
  if (first && !allFailed && !quiet) {
    // App 推播：所有在職同仁（沒開通知的人 send-push 會略過）
    const { data: people } = await db.from('users').select('id').or('is_active.is.null,is_active.eq.true')
    results.push = await pushToUsers((people ?? []).map(p => p.id), { title: msg.text, body: msg.excerpt },
      { url: `/?post=${postId}`, tag: `bulletin-${postId}` })
  }
  return results
}

/** 刪除公告：收回群組那則、刪掉檔案，最後刪公告本身（已讀紀錄跟著刪）。 */
async function deleteBulletin(db: ReturnType<typeof adminClient>, postId: string) {
  const { data } = await db.from('bulletin_posts').select(BULLETIN_COLS).eq('id', postId).maybeSingle()
  const post = data as BulletinRow | null
  if (!post) return { skipped: '找不到這則公告' }
  // 提醒：已經發出的跟著收回；還在等確認的，預覽私訊改成「公告已刪除」
  const { data: rems } = await db.from('bulletin_reminders').select(REMINDER_COLS).eq('post_id', postId)
  const reminderPaths: string[] = []
  for (const r of (rems ?? []) as unknown as ReminderRow[]) {
    for (const ref of r.slack_refs ?? []) await removeRef(ref)
    if (['pending', 'previewed', 'confirmed'].includes(r.status)) await markPreview(r, 'reminder_status_cancelled')
    for (const m of mediaRefs(r.note)) if (m.startsWith('bulletin:')) reminderPaths.push(m.slice(9))
  }
  const refs = post.slack_refs ?? []
  for (const ref of refs) await removeRef(ref)
  // 舊的公告（還沒搬進 slack_refs 的）
  if (!refs.length && post.slack_channel && post.slack_ts && !['pending', 'hold', 'posted'].includes(post.slack_ts)) {
    try { await deleteMessage(post.slack_channel, post.slack_ts) } catch (e) { console.error('收回公告訊息失敗', e) }
  }
  const paths = [post.cover_path, ...inlineBulletinPaths(post), ...reminderPaths, ...(post.attachments ?? []).map(a => a?.path)].filter((x): x is string => !!x)
  if (paths.length) {
    const { error } = await db.storage.from('bulletin').remove(paths)
    if (error) console.error('刪除公告檔案失敗', error.message)
  }
  const { error } = await db.from('bulletin_posts').delete().eq('id', postId)
  if (error) return { error: error.message }
  return { deleted: true }
}

// ===== 公告的提醒（2026-12 使用者決定） =====
//
//   · 發送日的前一天 09:00（台北）私訊「發這則公告的人」預覽；之後才設的，設好就私訊
//   · 對方按「確認發送」（slack-interactions）才會發；時間到還沒確認 → 不發（expired）
//   · 確認後又改了內容 → 資料庫把它放回 pending、版本 +1（migration 20261210），重新預覽
//   · 發到原公告的群組、沿用 tag；可以回覆在原公告的討論串；App 推播給所有在職同仁

interface ReminderPost extends BulletinRow {
  event_at: string | null; event_end_at: string | null; location: string | null; created_by: string | null
  author?: { id: string; slack_user_id: string | null; language: string | null } | null
}
interface ReminderRow {
  id: string; post_id: string; send_at: string; note: string; reply_in_thread: boolean; also_channel: boolean
  status: string; version: number; preview_ref: { channel?: string; ts?: string; error?: string } | null
  slack_refs: SlackRef[] | null
  post?: ReminderPost | null
}

const REMINDER_COLS = `id, post_id, send_at, note, reply_in_thread, also_channel, status, version, preview_ref, slack_refs,
  post:bulletin_posts(${BULLETIN_COLS}, event_at, event_end_at, location, created_by,
    author:users!bulletin_posts_created_by_fkey(id, slack_user_id, language))`

/** 台北時間的 月/日、星期、時:分 */
function taipeiParts(iso: string) {
  const d = new Date(new Date(iso).getTime() + 8 * 3600 * 1000)
  const pad = (n: number) => String(n).padStart(2, '0')
  return { md: `${d.getUTCMonth() + 1}/${d.getUTCDate()}`, wd: d.getUTCDay(), hm: `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`, day: d.toISOString().slice(0, 10) }
}
function reminderDay(iso: string, lang: Lang) {
  const p = taipeiParts(iso)
  return lang === 'en' ? `${t(lang, weekdayKey(p.wd))} ${p.md} ` : `${p.md}（${t(lang, weekdayKey(p.wd))}）`
}
/** 12/26（五）18:00–21:00；跨天：12/26（五）18:00 – 12/27（六）02:00；沒有結束時間：12/26（五）18:00 */
export function eventWhen(start: string, end: string | null, lang: Lang) {
  const s = taipeiParts(start)
  const head = `${reminderDay(start, lang)}${s.hm}`
  if (!end) return head
  const e = taipeiParts(end)
  return e.day === s.day ? `${head}–${e.hm}` : `${head} – ${reminderDay(end, lang)}${e.hm}`
}
const sendWhen = (iso: string, lang: Lang) => `${reminderDay(iso, lang)}${taipeiParts(iso).hm}`

/** 預覽的時間：發送日的前一天 09:00（台北），跟資料庫的 bulletin_reminder_preview_at 一樣 */
export function previewAt(sendAt: string): Date {
  const day = taipeiParts(sendAt).day
  const prev = new Date(`${day}T09:00:00+08:00`)
  prev.setUTCDate(prev.getUTCDate() - 1)
  return prev
}

/** 提醒的內容（群組裡看到的樣子） */
export function reminderMessage(p: ReminderPost, r: Pick<ReminderRow, 'note'>, lang: Lang) {
  const title = (lang === 'en' && p.title_en) || p.title
  const isEvent = p.category === 'event'
  const lines = [t(lang, isEvent ? 'reminder_event_heading' : 'reminder_other_heading', { title })]
  if (isEvent && p.event_at) lines.push(t(lang, 'reminder_when', { when: eventWhen(p.event_at, p.event_end_at, lang) }))
  if (p.location?.trim()) lines.push(t(lang, 'reminder_where', { where: p.location.trim() }))
  const blocks: unknown[] = [section(lines.join('\n'))]
  const note = stripMediaLines(r.note)
  if (note) blocks.push(section(note.length > 2900 ? `${note.slice(0, 2900)}…` : note))
  blocks.push(...bulletinButtons(p, lang))
  for (const m of mediaRefs(r.note).filter(m => /^https:\/\//i.test(m)).slice(0, 10)) blocks.push({ type: 'image', image_url: m, alt_text: 'GIF' })
  const text = t(lang, isEvent ? 'reminder_event_text' : 'reminder_other_text', { title })
  return { text, blocks, excerpt: note.replace(/\s+/g, ' ').slice(0, 140) }
}

/** 給發公告的人看的預覽；status 有給的話，按鈕換成那一行狀態（確認、不發、過時、已發、改了） */
function previewMessage(r: ReminderRow, lang: Lang, status?: { key: Parameters<typeof t>[1]; when?: string }) {
  const p = r.post as ReminderPost
  const { channels } = bulletinChannels(p)
  const when = sendWhen(r.send_at, lang)
  const how = r.reply_in_thread ? ` ${t(lang, r.also_channel ? 'reminder_preview_thread_broadcast' : 'reminder_preview_thread')}` : ''
  const heading = channels.length
    ? t(lang, 'reminder_preview_heading', { when, channels: channels.map(c => `<#${c}>`).join('、') }) + how
    : t(lang, 'reminder_preview_heading_none', { when })
  const msg = reminderMessage(p, r, channelLang())
  const mention = p.mention_mode === 'channel' ? '@channel' : p.mention_mode === 'people' ? '@…' : ''
  // 預覽裡不放 Slack 的 tag 語法（私訊裡 tag 也會通知人），只寫出會 tag 誰
  const preview = msg.blocks.filter(b => (b as { type: string }).type !== 'actions')
  const site = (Deno.env.get('SITE_URL') ?? '').trim().replace(/\/+$/, '')
  const tail: unknown[] = status
    ? [contextLine(t(lang, status.key, { when: status.when ?? when }))]
    : [
        { type: 'actions', elements: [
          { type: 'button', style: 'primary', text: { type: 'plain_text', text: t(lang, 'reminder_btn_confirm'), emoji: true },
            action_id: 'reminder_confirm', value: `${r.id}:${r.version}` },
          ...(site ? [{ type: 'button', text: { type: 'plain_text', text: t(lang, 'reminder_btn_edit'), emoji: true }, url: `${site}/?post=${p.id}` }] : []),
          { type: 'button', text: { type: 'plain_text', text: t(lang, 'reminder_btn_skip'), emoji: true },
            action_id: 'reminder_skip', value: `${r.id}:${r.version}` },
        ] },
        contextLine(t(lang, 'reminder_preview_note')),
      ]
  return {
    text: t(lang, 'reminder_preview_text', { title: (lang === 'en' && p.title_en) || p.title }),
    blocks: [section(heading), ...(mention ? [contextLine(`tag：${mention}`)] : []), { type: 'divider' }, ...preview, { type: 'divider' }, ...tail],
  }
}

/** 把預覽私訊改成某個狀態（按鈕拿掉） */
async function markPreview(r: ReminderRow, key: Parameters<typeof t>[1]) {
  const ref = r.preview_ref
  if (!ref?.channel || !ref.ts || !r.post) return
  const lang = normalizeLang(r.post.author?.language)
  const m = previewMessage(r, lang, { key })
  try { await updateMessage(ref.channel, ref.ts, m.text, m.blocks) } catch (e) { console.error('更新提醒預覽失敗', e) }
}

export async function processReminders(db: ReturnType<typeof adminClient>) {
  const now = new Date()
  const soon = new Date(now.getTime() + 48 * 3600 * 1000).toISOString()
  const { data, error } = await db.from('bulletin_reminders').select(REMINDER_COLS)
    .in('status', ['pending', 'previewed', 'confirmed']).lt('send_at', soon).order('send_at')
  if (error) return { error: error.message }
  const out: Record<string, string> = {}
  const claim = async (r: ReminderRow, from: string, patch: Record<string, unknown>) => {
    const { data: ok } = await db.from('bulletin_reminders').update(patch)
      .eq('id', r.id).eq('status', from).eq('version', r.version).select('id')
    return !!ok?.length
  }

  for (const r of (data ?? []) as unknown as ReminderRow[]) {
    if (!r.post) continue
    const due = new Date(r.send_at) <= now

    // 1. 時間到了還沒確認 → 不發
    if (due && (r.status === 'pending' || r.status === 'previewed')) {
      if (await claim(r, r.status, { status: 'expired' })) { await markPreview(r, 'reminder_status_expired'); out[r.id] = 'expired' }
      continue
    }

    // 2. 前一天 09:00 到了 → 私訊發公告的人預覽（之前預覽過的舊版改成「內容改了」）
    if (r.status === 'pending' && previewAt(r.send_at) <= now) {
      if (!(await claim(r, 'pending', { status: 'previewed', preview_ref: null }))) continue
      await markPreview(r, 'reminder_status_changed')
      const author = r.post.author
      if (!author?.slack_user_id) {
        await db.from('bulletin_reminders').update({ preview_ref: { error: 'no_slack' } }).eq('id', r.id)
        out[r.id] = 'no_slack'
        continue
      }
      const lang = normalizeLang(author.language)
      const m = previewMessage({ ...r, status: 'previewed' }, lang)
      try {
        const res = await dmUser(author.slack_user_id, m.text, m.blocks)
        await db.from('bulletin_reminders').update({ preview_ref: { channel: String(res.channel), ts: String(res.ts) } }).eq('id', r.id)
        await pushToUsers([author.id], { title: m.text, body: (r.post.title_en && lang === 'en' ? r.post.title_en : r.post.title) },
          { url: `/?post=${r.post_id}`, tag: `reminder-${r.id}` })
        out[r.id] = 'previewed'
      } catch (e) {
        await db.from('bulletin_reminders').update({ preview_ref: { error: (e as Error).message } }).eq('id', r.id)
        out[r.id] = `preview failed: ${(e as Error).message}`
      }
      continue
    }

    // 3. 已確認、時間到 → 發
    if (r.status === 'confirmed' && due) {
      if (!(await claim(r, 'confirmed', { status: 'sending' }))) continue
      out[r.id] = await sendReminder(db, r)
    }
  }
  return out
}

async function sendReminder(db: ReturnType<typeof adminClient>, r: ReminderRow): Promise<string> {
  const post = r.post as ReminderPost
  const msg = reminderMessage(post, r, channelLang())
  const mention = await mentionLine(db, post)
  const { channels } = bulletinChannels(post)
  const files = mediaRefs(r.note).filter(m => m.startsWith('bulletin:')).map(m => ({ path: m.slice(9), name: m.split('/').pop()?.replace(/^\d+-/, '') || 'image' }))
  const refs: SlackRef[] = []
  const errors: string[] = []
  for (const ch of channels) {
    const parent = r.reply_in_thread ? (post.slack_refs ?? []).find(x => x.channel === ch)?.ts : undefined
    const m = addMention(post, ch, mention, msg)
    try {
      const res = await postToChannel(ch, m.text, m.blocks, parent ? { ts: parent, broadcast: r.also_channel } : undefined)
      const ref: SlackRef = { channel: String(res.channel), ts: String(res.ts), files: [] }
      refs.push(ref)
      try { ref.files = await shareBulletinFiles(db, ch, files, parent) } catch (e) { errors.push(`${ch} files: ${(e as Error).message}`) }
    } catch (e) {
      errors.push(`${ch}: ${(e as Error).message}`)
    }
  }
  const failed = channels.length > 0 && refs.length === 0
  await db.from('bulletin_reminders').update({
    status: failed ? 'failed' : 'sent', sent_at: failed ? null : new Date().toISOString(), slack_refs: refs, error: errors.join('; ') || null,
  }).eq('id', r.id)
  if (failed) return `failed: ${errors.join('; ')}`
  await markPreview(r, 'reminder_status_sent')
  const { data: people } = await db.from('users').select('id').or('is_active.is.null,is_active.eq.true')
  await pushToUsers((people ?? []).map(p => p.id), { title: msg.text, body: msg.excerpt || post.title },
    { url: `/?post=${post.id}`, tag: `reminder-${r.id}` })
  return errors.length ? `sent (${errors.join('; ')})` : 'sent'
}

// ===== 升級之路：恭喜達標（2026-12 使用者決定） =====
// 老闆把達成率調過 50% 以上的新里程碑時，網站會跳出「恭喜達標」視窗，讓老闆決定要不要發、發什麼字、tag 誰。
// 要發的話：活動群組＋App 推播。公告欄不新增。

async function callerIsBoss(db: ReturnType<typeof adminClient>, req: Request): Promise<boolean> {
  const token = (req.headers.get('Authorization') ?? '').replace(/^Bearer\s+/i, '')
  if (!token) return false
  const { data: auth } = await db.auth.getUser(token)
  if (!auth?.user) return false
  const { data: u } = await db.from('users').select('role, is_active').eq('id', auth.user.id).maybeSingle()
  return !!u && u.is_active !== false && u.role === 'boss'
}

/**
 * 升級之路上線（2026-12-09 使用者決定）：系統更新公告只寫「同仁看得到達成率」；
 * 老闆的編輯方式由 Minimon 私訊老闆。只發一次（app_once 記著），誰來呼叫都不會重複發。
 */
export async function milestoneIntro(db: ReturnType<typeof adminClient>) {
  const { error } = await db.from('app_once').insert({ key: 'milestone_intro_dm' })
  if (error) return { skipped: '已經私訊過了（或 app_once 還沒建立）', detail: error.message }
  const { data: bosses } = await db.from('users').select('id, slack_user_id, language')
    .eq('role', 'boss').or('is_active.is.null,is_active.eq.true')
  const site = (Deno.env.get('SITE_URL') ?? '').trim().replace(/\/+$/, '')
  return await dmManyLocalized(toRecipients(bosses ?? []), (lang) => ({
    text: t(lang, 'milestone_intro_text'),
    blocks: [
      section(t(lang, 'milestone_intro_heading')),
      section(t(lang, 'milestone_intro_steps')),
      section(t(lang, 'milestone_intro_more')),
      ...(site ? [{ type: 'actions', elements: [{ type: 'button', style: 'primary', text: { type: 'plain_text', text: t(lang, 'milestone_intro_btn'), emoji: true }, url: `${site}/` }] }] : []),
    ],
  }), { url: '/', tag: 'milestone-intro' })
}

/** Slack 的 mrkdwn：使用者打的 & < > 要跳脫，才不會被當成 tag 或連結語法 */
const slackEscape = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

export async function announceMilestone(db: ReturnType<typeof adminClient>, yearId: string, p: Record<string, unknown>) {
  const text = String(p.text ?? '').trim().slice(0, 2900)
  if (!text) return { error: '公告內容是空的' }
  const { data: year } = await db.from('milestone_years').select('id, title').eq('id', yearId).maybeSingle()
  if (!year) return { error: '找不到這個年度' }
  const channel = Deno.env.get('SLACK_EVENT_CHANNEL')
  const results: Record<string, unknown> = {}
  const lang = channelLang()
  const site = (Deno.env.get('SITE_URL') ?? '').trim().replace(/\/+$/, '')
  const mention = await mentionLine(db, {
    mention_mode: String(p.mention_mode ?? 'none'),
    mention_user_ids: Array.isArray(p.mention_user_ids) ? (p.mention_user_ids as string[]) : [],
  } as BulletinRow)
  const blocks: unknown[] = [
    ...(mention ? [section(mention)] : []),
    section(slackEscape(text)),
    ...(site ? [{ type: 'actions', elements: [{ type: 'button', text: { type: 'plain_text', text: t(lang, 'milestone_btn', { title: year.title }), emoji: true }, url: `${site}/` }] }] : []),
  ]
  const firstLine = text.split('\n')[0].slice(0, 140)
  if (channel) {
    try {
      const res = await postToChannel(channel, `${mention ? `${mention} ` : ''}${firstLine}`, blocks)
      results.slack = { channel: res.channel, ts: res.ts }
    } catch (e) {
      results.slack = `failed: ${(e as Error).message}`
    }
  } else {
    results.slack = 'missing SLACK_EVENT_CHANNEL'
  }
  const { data: people } = await db.from('users').select('id').or('is_active.is.null,is_active.eq.true')
  results.push = await pushToUsers((people ?? []).map(u => u.id), { title: t(lang, 'milestone_push_title', { title: year.title }), body: firstLine },
    { url: '/', tag: `milestone-${yearId}` })
  return results
}

// ===== Outlook 行事曆（2026-12 使用者決定） =====

function calendarMode(): 'test' | 'live' | null {
  const m = (Deno.env.get('CALENDAR_MODE') ?? '').trim().toLowerCase()
  return m === 'test' || m === 'live' ? m : null
}

const CAL_SELECT = `id, start_date, end_date, start_time, end_time, hours, status,
  leave_type:leave_types(is_wfh),
  requester:users!leave_requests_requester_id_fkey(full_name, english_name),
  proxy:users!leave_requests_proxy_user_id_fkey(full_name, english_name)`

type CalRow = { id: string; start_date: string; end_date: string; start_time: string | null; end_time: string | null; hours: number | null; status: string
  leave_type?: { is_wfh?: boolean | null } | null
  requester?: { full_name: string; english_name?: string | null } | null
  proxy?: { full_name: string; english_name?: string | null } | null }

function toCalendarLeave(r: CalRow): CalendarLeave {
  const name = (u?: { full_name: string; english_name?: string | null } | null) => (u ? (u.english_name?.trim() || u.full_name) : null)
  return {
    id: r.id, start_date: r.start_date, end_date: r.end_date || r.start_date, start_time: r.start_time, end_time: r.end_time, hours: r.hours,
    requester_name: name(r.requester) || '?', proxy_name: name(r.proxy),
    // 多日假的上班日天數：跟群組公告一樣扣週末、國定假日
    workdays: (r.end_date && r.end_date > r.start_date) ? countWorkdays(r.start_date, r.end_date) : 1,
  }
}

async function deliverInvite(method: 'REQUEST' | 'CANCEL', uid: string, sequence: number, leave: CalendarLeave, to: string) {
  const cfg = smtpConfig()
  if (!cfg) throw new Error('還沒設定寄信（SMTP_HOST／SMTP_USER／SMTP_PASS）')
  const from = (Deno.env.get('SMTP_FROM') || cfg.user).trim()
  const summary = calendarSummary(leave)
  const ics = buildIcs({ method, uid, sequence, leave, organizer: from, attendee: to })
  const subject = method === 'CANCEL' ? `Canceled: ${summary}` : (sequence > 0 ? `Updated: ${summary}` : summary)
  const text = method === 'CANCEL'
    ? `${summary}\n\nThis leave has been canceled. (iDA Workplace leave system)`
    : `${summary}\n\n(iDA Workplace leave system — added to your Outlook calendar as free time; no reply needed)`
  await sendMail(cfg, from, to, buildMessage({ from, fromName: 'iDA Workplace', to, subject, text, ics, method }))
}

/**
 * 讓 Outlook 行事曆跟假單一致（跟群組的「新增假期」公告同一個時機）：
 *   · 核准、不是 WFH、還沒過去 → 寄邀請（mode='create' 才會第一次寄；HR 修改時只更新或取消已經寄過的）
 *   · 寄過的：內容（日期、時間、標題）變了 → 寄「已更新」；不再核准（刪除、撤回、改成 WFH）→ 寄「已取消」
 *   · 測試（CALENDAR_MODE=test）與正式（live）分開記錄：換成正式時，測試寄過的不算數
 */
export async function syncCalendar(db: ReturnType<typeof adminClient>, requestId: string, mode: 'create' | 'update'): Promise<string> {
  const calMode = calendarMode()
  if (!calMode) return 'off'
  const to = (Deno.env.get(calMode === 'live' ? 'CALENDAR_TO' : 'CALENDAR_TEST_TO') ?? '').trim()
  if (!to) return `missing ${calMode === 'live' ? 'CALENDAR_TO' : 'CALENDAR_TEST_TO'}`

  const { data } = await db.from('leave_requests').select(CAL_SELECT).eq('id', requestId).maybeSingle()
  const r = data as unknown as CalRow | null
  const shown = !!r && r.status === 'approved' && !r.leave_type?.is_wfh
  const { data: ev } = await db.from('leave_calendar_events').select('uid, sequence, content, cancelled_at')
    .eq('request_id', requestId).eq('mode', calMode).maybeSingle()

  if (!ev) {
    if (mode !== 'create' || !shown) return 'not needed'
    if ((r!.end_date || r!.start_date) < taipeiToday()) return 'past'
    const uid = `leave-${requestId}@idaworkplace.com.tw`
    const leave = toCalendarLeave(r!)
    const { error } = await db.from('leave_calendar_events').insert({ request_id: requestId, mode: calMode, uid, sequence: 0, recipient: to })
    if (error) return 'already sending'
    try {
      await deliverInvite('REQUEST', uid, 0, leave, to)
    } catch (e) {
      await db.from('leave_calendar_events').delete().eq('request_id', requestId).eq('mode', calMode)
      throw e
    }
    await db.from('leave_calendar_events').update({ content: calendarSummary(leave), sent_at: new Date().toISOString() })
      .eq('request_id', requestId).eq('mode', calMode)
    return 'invited'
  }

  if (!shown) {
    if (ev.cancelled_at) return 'already canceled'
    const seq = ev.sequence + 1
    // 假單已經刪掉了：用最後一次寄出的標題取消
    const leave: CalendarLeave = r ? toCalendarLeave(r) : {
      id: requestId, start_date: taipeiToday(), end_date: taipeiToday(), start_time: null, end_time: null, hours: null,
      requester_name: ev.content || 'Leave', proxy_name: null, workdays: 1,
    }
    await deliverInvite('CANCEL', ev.uid, seq, leave, to)
    await db.from('leave_calendar_events').update({ sequence: seq, cancelled_at: new Date().toISOString() })
      .eq('request_id', requestId).eq('mode', calMode)
    return 'canceled'
  }

  const leave = toCalendarLeave(r!)
  const content = calendarSummary(leave)
  if (content === ev.content && !ev.cancelled_at) return 'unchanged'
  const seq = ev.sequence + 1
  await deliverInvite('REQUEST', ev.uid, seq, leave, to)
  await db.from('leave_calendar_events').update({ sequence: seq, content, cancelled_at: null, sent_at: new Date().toISOString() })
    .eq('request_id', requestId).eq('mode', calMode)
  return 'updated'
}

/** 測試寄信設定：寄一封範例邀請給 CALENDAR_TEST_TO（create → update → cancel 是同一筆） */
export async function calendarTest(step: string) {
  const to = (Deno.env.get('CALENDAR_TEST_TO') ?? '').trim()
  if (!to) return { calendar_test: true, ok: false, error: '還沒設定 CALENDAR_TEST_TO' }
  if (!smtpConfig()) return { calendar_test: true, ok: false, error: '還沒設定 SMTP_HOST／SMTP_USER／SMTP_PASS' }
  const day = taipeiToday()
  const leave: CalendarLeave = step === 'update'
    ? { id: 'test', start_date: day, end_date: day, start_time: '13:00:00', end_time: '16:00:00', hours: 3, requester_name: 'Test', proxy_name: 'iDA', workdays: 1 }
    : { id: 'test', start_date: day, end_date: day, start_time: null, end_time: null, hours: 8, requester_name: 'Test', proxy_name: 'iDA', workdays: 1 }
  const seq = step === 'create' ? 0 : step === 'update' ? 1 : 2
  try {
    await deliverInvite(step === 'cancel' ? 'CANCEL' : 'REQUEST', `leave-test-${day}@idaworkplace.com.tw`, seq, leave, to)
    return { calendar_test: true, ok: true, step, to, summary: calendarSummary(leave) }
  } catch (e) {
    return { calendar_test: true, ok: false, step, error: (e as Error).message }
  }
}

/** 核准（含 HR 代登記）之後的群組公告：請假 → 新增假期公告；在家工作 → 照舊，只在當天補發。 */
async function announceApproved(db: ReturnType<typeof adminClient>, leave: LeaveRow): Promise<string> {
  if (leave.leave_type?.is_wfh) return await announceIfToday(leave)
  return await syncAnnouncement(db, leave.id, 'create')
}

function announcementContent(leave: LeaveRow, lang: Lang) {
  const line = announceLine(leave, lang)
  return {
    text: t(lang, 'announce_text', { name: leave.requester?.full_name ?? '' }),
    blocks: [section(t(lang, 'announce_heading', { line })), contextLine(t(lang, 'announce_note'))],
  }
}

/**
 * 讓群組裡那則「新增假期」公告跟假單現在的樣子一致。
 *   create：還沒發過、而且該發 → 發（核准、HR 代登記、Slack 上核准）
 *   update：只改寫或收回已經發過的；沒發過的不補發（例如這個功能上線前就核准的假單被 HR 修改）
 * 該發＝已核准、不是 WFH；create 另外要求假期還沒整個過去。
 * 不信任呼叫端，一律看資料庫；同一張假單重複呼叫不會重複發（先在 leave_announcements 占位）。
 */
async function syncAnnouncement(db: ReturnType<typeof adminClient>, requestId: string, mode: 'create' | 'update'): Promise<string> {
  // Outlook 行事曆跟著同一個時機寄（失敗不影響群組公告）
  try {
    const cal = await syncCalendar(db, requestId, mode)
    if (cal !== 'off') console.log('Outlook 行事曆', requestId, cal)
  } catch (e) {
    console.error('Outlook 行事曆寄送失敗', requestId, (e as Error).message)
  }
  const channel = Deno.env.get('SLACK_LEAVE_CHANNEL')
  if (!channel) return '未設定 SLACK_LEAVE_CHANNEL，略過頻道公告'

  const { data: row } = await db.from('leave_announcements')
    .select('request_id, channel, ts, content').eq('request_id', requestId).maybeSingle()
  const { data } = await db.from('leave_requests').select(LEAVE_SELECT).eq('id', requestId).maybeSingle()
  const leave = data as unknown as LeaveRow | null
  const shown = !!leave && leave.status === 'approved' && !leave.leave_type?.is_wfh
  const lang = channelLang()

  if (!row) {
    if (mode !== 'create' || !shown) return '不需要發'
    if (leave!.end_date < taipeiToday()) return '假期已經過去，不發'
    const { error: claimError } = await db.from('leave_announcements').insert({ request_id: requestId })
    if (claimError) return '這張假單的公告已經在發了'
    const { text, blocks } = announcementContent(leave!, lang)
    try {
      const res = await postToChannel(channel, text, blocks)
      await db.from('leave_announcements')
        .update({ channel: res.channel, ts: res.ts, content: JSON.stringify(blocks) }).eq('request_id', requestId)
      return 'posted'
    } catch (e) {
      // 發失敗就把占位拿掉，下次（例如 HR 再存一次）還能再發
      await db.from('leave_announcements').delete().eq('request_id', requestId)
      throw e
    }
  }

  if (!row.ts || !row.channel) return '這張假單的公告正在發送中'
  if (!shown) {
    await deleteMessage(row.channel, row.ts)
    await db.from('leave_announcements').delete().eq('request_id', requestId)
    return 'deleted'
  }
  const { text, blocks } = announcementContent(leave!, lang)
  const content = JSON.stringify(blocks)
  if (content === row.content) return 'unchanged'
  await updateMessage(row.channel, row.ts, text, blocks)
  await db.from('leave_announcements').update({ content }).eq('request_id', requestId)
  return 'updated'
}

/**
 * 當天臨時「在家工作」的補發頻道公告（2026-11 起請假改發「新增假期」公告，這裡只剩 WFH 會用到）。
 *
 * 每天 09:00 的彙整只看得到「當下已核准」的假單，所以下午才核准、而且假期
 * 就涵蓋今天的那種臨時假，早上那則公告一定漏掉 —— 這裡補一則。只在過了彙整
 * 時間之後才補發，否則 09:00 前核准的假會被公告兩次。
 *
 * 兩種情況會走到這裡，兩種都是「同事今天真的找不到這個人」：
 *   · 假單最後一關核准（notifyApproved）
 *   · HR 代同仁登記（notifyHrRegistered）—— 代登記一建立就是 approved，
 *     不走簽核，所以不會經過上面那條路徑，得自己叫一次
 *
 * 回傳一句說明字串，讓呼叫端的 JSON 回應看得出來到底公告了沒、為什麼沒有。
 */
async function announceIfToday(leave: LeaveRow): Promise<string> {
  const today = taipeiToday()
  if (!(leave.start_date <= today && leave.end_date >= today)) return '假期不含今天，不需公告'
  if (taipeiNow().getUTCHours() < DIGEST_HOUR) return '尚未到彙整時間，將由每日公告一併發出'

  const channel = Deno.env.get('SLACK_LEAVE_CHANNEL')
  if (!channel) return '未設定 SLACK_LEAVE_CHANNEL，略過頻道公告'

  // 在家工作用另一組文字 —— 他有在工作，只是不在辦公室。沿用「今日臨時
  // 請假」的字眼會讓同事以為今天找不到他。早上 9:00 的彙整已經把 WFH
  // 分成獨立一組，這則補發的公告要跟它一致。
  const lang = channelLang()
  const wfh = !!leave.leave_type?.is_wfh
  await postToChannel(channel, t(lang, wfh ? 'today_wfh_text' : 'today_leave_text', { name: leave.requester?.full_name ?? '' }), [
    section(t(lang, wfh ? 'today_wfh_heading' : 'today_leave_heading', { line: digestLine(leave, lang, { markFullDay: true }) })),
    contextLine(t(lang, wfh ? 'today_wfh_note' : 'today_leave_note')),
  ])
  return 'posted'
}

async function notifyRejected(db: ReturnType<typeof adminClient>, leave: LeaveRow) {
  const recipients = toRecipients([leave.requester])
  if (recipients.length === 0) return { skipped: '找不到申請人' }
  const lang = recipients[0].language

  // 駁回原因存在 leave_approvals，不在假單本身，所以要另外查最後一筆
  const { data: rejection } = await db
    .from('leave_approvals')
    .select('comment')
    .eq('request_id', leave.id).eq('action', 'rejected')
    .order('created_at', { ascending: false })
    .limit(1).maybeSingle()

  const extra = rejection?.comment ? [t(lang, 'detail_reject_reason', { reason: rejection.comment })] : []
  return await dmManyLocalized(recipients, () => ({
    text: t(lang, 'rejected_text'),
    blocks: [
      section(t(lang, 'rejected_heading', { detail: leaveDetailLines(leave, lang, extra) })),
      ...(rejection?.comment ? [] : [contextLine(t(lang, 'rejected_detail_hint'))]),
    ],
  }), { url: '/leave/my', tag: `leave-${leave.id}` })
}

/** 核准後通知職務代理人。回傳說明字串方便從呼叫端的回應看出結果。 */
async function notifyProxy(db: ReturnType<typeof adminClient>, leave: LeaveRow) {
  const { data } = await db
    .from('leave_requests')
    .select('proxy:users!leave_requests_proxy_user_id_fkey(id, slack_user_id, language)')
    .eq('id', leave.id).maybeSingle()

  const proxy = (data as { proxy?: { id?: string; slack_user_id?: string; language?: string } } | null)?.proxy
  const recipients = toRecipients([proxy])
  if (recipients.length === 0) return '沒有職務代理人'

  return await dmManyLocalized(recipients, (lang) => ({
    text: t(lang, 'proxy_text', { name: leave.requester?.full_name ?? '' }),
    blocks: [
      section(t(lang, 'proxy_heading', { detail: proxyDetailLines(leave, lang) })),
      contextLine(t(lang, 'proxy_note')),
    ],
  }), { url: '/', tag: `proxy-${leave.id}` })
}

function dedupeRecipients(recipients: Recipient[]): Recipient[] {
  const seen = new Set<string>()
  const out: Recipient[] = []
  for (const r of recipients) {
    const key = r.userId || r.slackUserId
    if (!key || seen.has(key)) continue
    seen.add(key)
    out.push(r)
  }
  return out
}
