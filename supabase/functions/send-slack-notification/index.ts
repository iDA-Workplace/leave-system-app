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
  leaveDetailLines, digestLine, taipeiNow, taipeiToday, DIGEST_HOUR,
  LEAVE_SELECT, toRecipients, proxyDetailLines, announceLine, type LeaveRow, type Recipient,
} from '../_shared/leave.ts'
import { dmManyLocalized, postToChannel, updateMessage, deleteMessage, shareFiles, deleteSlackFile, section, contextLine } from '../_shared/slack.ts'
import { pushToUsers } from '../_shared/push.ts'
import { normalizeLang, t, type Lang } from '../_shared/i18n.ts'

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
    const { type, request_id } = await req.json()
    const db = adminClient()

    if (!request_id) return json({ error: '缺少 request_id' }, 400)
    await loadHolidays(db)   // 通知裡的「N 天」要扣國定假日

    // 這兩種在讀假單之前處理：HR 刪除之後假單已經不在了，一樣要能收回公告
    if (type === 'leave_announce_update') return json({ channel: await syncAnnouncement(db, request_id, 'update') })
    if (type === 'leave_announce') return json({ channel: await syncAnnouncement(db, request_id, 'create') })
    if (type === 'bulletin_published') return json(await syncBulletin(db, request_id))
    if (type === 'suggestion_new') return json(await notifyBossSuggestions(db))
    if (type === 'bulletin_delete') {
      if (!(await callerIsBulletinEditor(db, req))) return json({ error: '只有管理員、HR、老闆可以刪除公告' }, 403)
      return json(await deleteBulletin(db, request_id))
    }

    const { data, error } = await db
      .from('leave_requests').select(LEAVE_SELECT).eq('id', request_id).single()
    if (error) return json({ error: `讀取假單失敗：${error.message}` }, 500)
    const leave = data as unknown as LeaveRow

    switch (type) {
      case 'new_request': return json(leave.proxy_status === 'pending'
        ? await notifyProxyRequest(leave)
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
}

/** 一則公告在某個 Slack 群組的訊息，以及跟著分享的檔案 */
interface SlackRef { channel: string; ts: string; files?: { path: string; id: string }[] }

const BULLETIN_COLS = 'id, category, title, title_en, body, body_en, items, cover_path, attachments, slack_channel, slack_ts, slack_target, slack_refs, mention_mode, mention_user_ids'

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

async function shareBulletinFiles(db: ReturnType<typeof adminClient>, channel: string, files: { path: string; name: string }[]) {
  if (!files.length) return []
  const loaded: { path: string; name: string; data: Uint8Array }[] = []
  for (const f of files) {
    const { data, error } = await db.storage.from('bulletin').download(f.path)
    if (error || !data) { console.error('讀取公告檔案失敗', f.path, error?.message); continue }
    loaded.push({ ...f, data: new Uint8Array(await data.arrayBuffer()) })
  }
  const ids = await shareFiles(channel, loaded.map(f => ({ name: f.name, data: f.data })))
  return loaded.map((f, i) => ({ path: f.path, id: ids[i] }))
}

async function removeRef(ref: SlackRef) {
  for (const f of ref.files ?? []) {
    try { await deleteSlackFile(f.id) } catch (e) { console.error('收回公告檔案失敗', e) }
  }
  try { await deleteMessage(ref.channel, ref.ts) } catch (e) { console.error('收回公告訊息失敗', e) }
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
  if (site) {
    blocks.push({ type: 'actions', elements: [{ type: 'button', text: { type: 'plain_text', text: t(lang, 'bulletin_btn'), emoji: true }, url: `${site}/?post=${p.id}` }] })
  } else {
    blocks.push(contextLine(t(lang, 'bulletin_note')))
  }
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
  const eventChannel = Deno.env.get('SLACK_EVENT_CHANNEL')
  const withMention = (ch: string) => {
    if (!mention || (bulletinChannels(post).channels.length > 1 && ch !== eventChannel)) return msg
    return { ...msg, text: `${mention} ${msg.text}`, blocks: [section(mention), ...msg.blocks] }
  }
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
  const refs = post.slack_refs ?? []
  for (const ref of refs) await removeRef(ref)
  // 舊的公告（還沒搬進 slack_refs 的）
  if (!refs.length && post.slack_channel && post.slack_ts && !['pending', 'hold', 'posted'].includes(post.slack_ts)) {
    try { await deleteMessage(post.slack_channel, post.slack_ts) } catch (e) { console.error('收回公告訊息失敗', e) }
  }
  const paths = [post.cover_path, ...inlineBulletinPaths(post), ...(post.attachments ?? []).map(a => a?.path)].filter((x): x is string => !!x)
  if (paths.length) {
    const { error } = await db.storage.from('bulletin').remove(paths)
    if (error) console.error('刪除公告檔案失敗', error.message)
  }
  const { error } = await db.from('bulletin_posts').delete().eq('id', postId)
  if (error) return { error: error.message }
  return { deleted: true }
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
