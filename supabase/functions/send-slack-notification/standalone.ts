// ⚠️ 這個檔案是「自動產生」的，不要直接編輯。
//
// 由 supabase/functions/build-standalone.mjs 從 send-slack-notification/index.ts 與
// _shared/*.ts 攤平而成，給 Supabase 後台的網頁版編輯器貼上用
// （網頁編輯器不支援多檔案匯入）。
//
// 要改邏輯請改 index.ts，然後跑：
//   node supabase/functions/build-standalone.mjs


import { createClient, type SupabaseClient } from 'https://esm.sh/@supabase/supabase-js@2'

// ───── 內聯自 ../_shared/leave.ts ─────
// 請假相關的共用工具：台北時區換算、假單文字描述。
// 兩支 function（事件通知、每日彙整）都要用，所以放這裡，
// 免得「幾點算今天」這種事在兩邊各寫一次然後慢慢長歪。

// 用 esm.sh 而不是 jsr:，因為前者在所有版本的 Supabase Edge Runtime 上都能跑；
// jsr: 只有比較新的 runtime 支援，而這個專案的 runtime 版本無從確認。


/**
 * 台灣沒有日光節約時間，全年固定 UTC+8，所以直接用固定位移就夠，
 * 不需要拉完整的時區資料庫進來。
 */
const TAIPEI_OFFSET_MS = 8 * 60 * 60 * 1000

/** 每日彙整發送的時間（台北時間，24 小時制）。 */
const DIGEST_HOUR = 9

/** 現在時刻，但各欄位（getUTCHours 等）讀出來會是台北的牆上時間。 */
function taipeiNow(): Date {
  return new Date(Date.now() + TAIPEI_OFFSET_MS)
}

/** 台北的今天，格式 YYYY-MM-DD。 */
function taipeiToday(): string {
  return taipeiNow().toISOString().slice(0, 10)
}

// ── 國定假日（2026-11）────────────────────────────────────────────
// 公司不補班：上班日 = 週一～週五，而且不在 holidays 資料表裡（is_holiday = true）。
// 每支 function 開始處理前先 await loadHolidays(db)，之後 countWorkdays / nextWorkday /
// isWorkday 都是同步的。holidays 一年十幾筆，整份讀進來就好。讀失敗就當作沒有假日
// （只扣週末），不讓整個通知因此發不出去。
let HOLIDAYS = new Set<string>()

async function loadHolidays(db: SupabaseClient): Promise<void> {
  const { data, error } = await db.from('holidays').select('date').eq('is_holiday', true)
  if (error) { console.error('讀取國定假日失敗：', error.message); return }
  HOLIDAYS = new Set((data ?? []).map((r: { date: string }) => r.date))
}

/** 這一天要不要上班（YYYY-MM-DD） */
function isWorkday(date: string): boolean {
  const dow = new Date(`${date}T00:00:00Z`).getUTCDay()
  return dow !== 0 && dow !== 6 && !HOLIDAYS.has(date)
}

/**
 * 從某一天往後找「下一個上班日」，跳過週末與國定假日（要先 loadHolidays）。
 *
 * 用在下午 1 點的預告：週一到週四通常是明天，週五找到的是下週一 —— 週五
 * 下班前預告「明天（週六）」沒有意義，大家真正想先知道的是週一誰不在。
 * 遇到國定假日也一樣跳過（使用者決定 2026-11）。
 */
function nextWorkday(fromDate: string): string {
  const d = new Date(`${fromDate}T00:00:00Z`)
  do {
    d.setUTCDate(d.getUTCDate() + 1)
  } while (!isWorkday(d.toISOString().slice(0, 10)))
  return d.toISOString().slice(0, 10)
}

/**
 * 用 service role 連資料庫。
 *
 * Edge function 沒有使用者的登入狀態，所以只能用 service role key，
 * 這把鑰匙會繞過所有 RLS。這裡可以接受，是因為這兩支 function 全部都是
 * 「唯讀 + 往 Slack 送訊息」，不會依照外部傳進來的身分去寫入任何資料。
 */
function adminClient(): SupabaseClient {
  return createClient(
    Deno.env.get('SUPABASE_URL')!,
    Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!,
    { auth: { persistSession: false } },
  )
}

// language 一併帶出來：通知要用「收件人自己」的語言，不是觸發動作那個人的。
const LEAVE_SELECT = `
  id, created_at, start_date, end_date, start_time, end_time, hours, reason, status, flow_id, current_step, proxy_status, proxy_comment,
  registered_by, ack_deadline, acknowledged_at, auto_acknowledged, disputed_at, dispute_reason,
  requester:users!leave_requests_requester_id_fkey(id, full_name, department, slack_user_id, language),
  proxy:users!leave_requests_proxy_user_id_fkey(id, full_name, slack_user_id, language),
  leave_type:leave_types(name, name_en, is_wfh)
`

interface LeaveRow {
  id: string
  created_at?: string
  start_date: string
  end_date: string
  start_time: string | null
  end_time: string | null
  hours: number | null
  reason: string | null
  status: string
  flow_id: string | null
  current_step: number | null
  // 職務代理人確認（2026-11）：pending 待代理人確認、approved、rejected；空的＝不用（舊假單、HR 代登）
  proxy_status?: string | null
  proxy_comment?: string | null
  requester?: { id: string; full_name: string; department: string | null; slack_user_id: string | null; language?: string | null } | null
  proxy?: { id?: string; full_name: string; slack_user_id?: string | null; language?: string | null } | null
  leave_type?: { name: string; name_en?: string | null; is_wfh?: boolean | null } | null
  // HR 代登記的假單才有值，見 migration 20260915_hr_registered_leave
  registered_by?: string | null
  ack_deadline?: string | null
  acknowledged_at?: string | null
  auto_acknowledged?: boolean | null
  disputed_at?: string | null
  dispute_reason?: string | null
}

/**
 * 收件人：系統帳號 id、Slack ID 與他自己的語言偏好。language 缺省一律當中文。
 * 沒有 Slack ID 的人 slackUserId 是空字串：Slack 不發，但 App 推播照發（2026-11）。
 */
interface Recipient {
  userId?: string | null
  slackUserId: string
  language: Lang
}

// ===== 假單的文字呈現 =====
//
// 單張假單的通知一律用條列式（申請人／假別／休假日期／休假時間／時數／
// 職務代理人／事由），每日名單則用精簡單行 —— 名單一次列很多人，展開成
// 條列式會長到不能看。
//
// 每個函式都收一個 lang 參數：訊息要用「收件人」的語言組出來，同一則訊息
// 絕對不會中英夾雜。

/** 跨日請假的上班日天數（扣掉週末與國定假日，要先 loadHolidays）。與網頁版 lib/holidays.js 同一套算法。 */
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

/** 上班時間中午的分界，用來判定上午／下午。 */
const NOON = '13:00'
/** 滿 8 小時就算請整天，未滿都算半天（使用者定義）。 */
const FULL_DAY_HOURS = 8

function isMultiDay(l: LeaveRow): boolean {
  return !!l.end_date && l.end_date > l.start_date
}

/** 全天＝多日連假，或單日請滿 8 小時。 */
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

/**
 * 單張假單的條列式明細。`extra` 用來補該情境專屬的欄位
 * （例如駁回通知要多一行駁回原因）。
 */
/**
 * 給職務代理人看的版本：只有「誰、什麼假、哪天、幾點、多久」，沒有事由與附件
 * （2026-11 使用者決定：代理人只看得到基本資料）。
 */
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

/**
 * 每日名單用的精簡單行（不含部門）。
 *
 * `markFullDay`：請整天時補上「整天」兩個字。單獨一則的通知（例如今日臨時
 * 請假）要開啟 —— 未滿 8 小時的會顯示時間範圍，整天的如果什麼都不寫，看起來
 * 像資訊漏掉了。每日名單那邊已經有「■ 全天」的分組標題，就不用再重複。
 */
function digestLine(l: LeaveRow, lang: Lang, { markFullDay = false } = {}): string {
  // 請假人後面加上職務代理人（2026-11 使用者要求；HR 代登沒填代理人的就不加）
  const name = (l.requester?.full_name ?? t(lang, 'unknown_person'))
    + (l.proxy?.full_name ? t(lang, 'digest_proxy_suffix', { name: l.proxy.full_name }) : '')
  const type = leaveTypeName(l, lang)
  if (isMultiDay(l)) return `• ${name}　${type}（${t(lang, 'multiday_range', { range: dateLabel(l) })}）`
  if (isFullDay(l)) return `• ${name}　${type}${markFullDay ? t(lang, 'full_day_marker') : ''}`
  return `• ${name}　${type}　${timeLabel(l, lang)}`
}

/** 「1/12（一）」／「Mon 1/12」 */
function dayLabel(date: string, lang: Lang): string {
  const d = new Date(`${date.slice(0, 10)}T00:00:00Z`)
  return t(lang, 'day_label', { m: d.getUTCMonth() + 1, d: d.getUTCDate(), w: t(lang, weekdayKey(d.getUTCDay())) })
}

/**
 * 「新增假期」公告與每日名單「未來假期」用的一行（2026-11 使用者決定）：
 * 誰、哪天（幾點）、請多久、職務代理人；不寫假別與事由。
 *   • 王小明　1/12（一）　請假 1 天（職務代理人：陳小華）
 *   • 王小明　12/1（二）～12/3（四）　請假 3 天（…）       多天＝扣掉週末與國定假日的上班日數
 *   • 王小明　1/12（一）13:00-16:00　請假 3 小時（…）      未滿 8 小時用小時
 */
function announceLine(l: LeaveRow, lang: Lang): string {
  const name = l.requester?.full_name ?? t(lang, 'unknown_person')
  const proxy = l.proxy?.full_name ? t(lang, 'digest_proxy_suffix', { name: l.proxy.full_name }) : ''
  let when: string
  let duration: string
  if (isMultiDay(l)) {
    when = t(lang, 'announce_range', { from: dayLabel(l.start_date, lang), to: dayLabel(l.end_date, lang) })
    duration = t(lang, 'days_unit', { n: countWorkdays(l.start_date, l.end_date) })
  } else if (isFullDay(l) || !l.start_time || !l.end_time) {
    when = dayLabel(l.start_date, lang)
    duration = t(lang, 'days_unit', { n: 1 })
  } else {
    when = `${dayLabel(l.start_date, lang)}${lang === 'en' ? ' ' : ''}${hhmm(l.start_time)}-${hhmm(l.end_time)}`
    duration = t(lang, 'hours_unit', { n: l.hours ?? 0 })
  }
  return t(lang, 'announce_line', { name, when, duration, proxy })
}

/**
 * 把今天請假的人分成全天／上午／下午三組。
 *
 * 橫跨午休但沒有滿 8 小時的假（例如 10:00-15:00）會「同時」出現在上午與
 * 下午兩組 —— 那兩個時段都找不到人，只列一次會讓人誤以為另一個時段找得到。
 */
function groupBySlot(leaves: LeaveRow[]) {
  const fullDay: LeaveRow[] = [], morning: LeaveRow[] = [], afternoon: LeaveRow[] = []
  // 在家工作的人另外成一組，不跟請假的人混在一起 —— 他們有在工作，只是不在
  // 辦公室。混在「今天請假名單」裡，同事會以為找不到人。
  const wfh: LeaveRow[] = []
  for (const l of leaves) {
    if (l.leave_type?.is_wfh) { wfh.push(l); continue }
    if (isFullDay(l)) { fullDay.push(l); continue }
    if ((l.start_time ?? '') < NOON) morning.push(l)
    if ((l.end_time ?? '') > NOON) afternoon.push(l)
  }
  const byName = (a: LeaveRow, b: LeaveRow) =>
    (a.requester?.full_name ?? '').localeCompare(b.requester?.full_name ?? '')
  // 時段組依開始時間排序，讀起來就是一條時間軸
  const byTime = (a: LeaveRow, b: LeaveRow) =>
    (a.start_time ?? '').localeCompare(b.start_time ?? '') || byName(a, b)
  return {
    fullDay: fullDay.sort(byName),
    morning: morning.sort(byTime),
    afternoon: afternoon.sort(byTime),
    wfh: wfh.sort(byName),
  }
}

/** 查出某張假單「目前這一關」該簽核的人（Slack ID ＋ 各自的語言偏好）。 */
async function currentApprovers(db: SupabaseClient, leave: LeaveRow): Promise<Recipient[]> {
  if (!leave.flow_id || !leave.current_step) return []
  const { data, error } = await db
    .from('approval_flow_steps')
    .select('approver:users!approval_flow_steps_approver_id_fkey(id, slack_user_id, language)')
    .eq('flow_id', leave.flow_id)
    .eq('step_order', leave.current_step)
  if (error) throw new Error(`讀取簽核關卡失敗：${error.message}`)
  return toRecipients(
    (data ?? []).map((r: { approver?: RecipientRow }) => r.approver),
  )
}

/** 管理後台「核准通知對象」裡設定、且仍啟用的人（Slack ID ＋ 各自的語言偏好）。 */
async function notificationTargetRecipients(db: SupabaseClient): Promise<Recipient[]> {
  const { data, error } = await db
    .from('notification_targets')
    .select('user:users(id, slack_user_id, language)')
    .eq('is_active', true)
  if (error) throw new Error(`讀取通知對象失敗：${error.message}`)
  return toRecipients(
    (data ?? []).map((r: { user?: RecipientRow }) => r.user),
  )
}

interface RecipientRow { id?: string | null; slack_user_id?: string | null; language?: string | null }

/** 有 Slack ID 或系統帳號 id 的都算（後者只收得到 App 推播）；同一個人只算一次。 */
function toRecipients(rows: (RecipientRow | null | undefined)[]): Recipient[] {
  const seen = new Set<string>()
  const out: Recipient[] = []
  for (const row of rows) {
    const slack = row?.slack_user_id?.trim() || ''
    const key = row?.id || slack
    if (!row || !key || seen.has(key)) continue
    seen.add(key)
    out.push({ userId: row.id ?? null, slackUserId: slack, language: normalizeLang(row.language) })
  }
  return out
}

// ───── 內聯自 ../_shared/slack.ts ─────
// Slack Web API 的薄封裝。
//
// 這裡只做「往外送訊息」，沒有任何接收 Slack 進來的請求的程式碼 —— 目前不做
// 「直接在 Slack 上按核准」那類互動功能。互動功能會讓 Slack 反過來打進我們的
// 資料庫，那條路徑沒有登入狀態、繞過 RLS，必須自己驗簽章＋自己檢查權限，
// 風險與工作量都完全不同，所以刻意分開。



const SLACK_API = 'https://slack.com/api'

function requireEnv(name: string): string {
  const v = Deno.env.get(name)
  if (!v) throw new Error(`缺少環境變數 ${name}`)
  return v
}

async function callSlack(method: string, payload: unknown): Promise<Record<string, unknown>> {
  const res = await fetch(`${SLACK_API}/${method}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      Authorization: `Bearer ${requireEnv('SLACK_BOT_TOKEN')}`,
    },
    body: JSON.stringify(payload),
  })

  // Slack 就算失敗也照樣回 HTTP 200，真正的結果在 body.ok / body.error，
  // 所以絕對不能只看 res.ok 就當成功 —— 那會讓所有錯誤都被吃掉。
  const body = await res.json()
  if (!body.ok) throw new Error(`Slack ${method} 失敗：${body.error}`)
  return body
}

/** Slack 有些 API 只收表單格式（files.getUploadURLExternal 就是） */
async function callSlackForm(method: string, params: Record<string, string>): Promise<Record<string, any>> {
  const res = await fetch(`${SLACK_API}/${method}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Authorization: `Bearer ${requireEnv('SLACK_BOT_TOKEN')}` },
    body: new URLSearchParams(params),
  })
  const body = await res.json()
  if (!body.ok) throw new Error(`Slack ${method} 失敗：${body.error}`)
  return body
}

/**
 * 把幾個檔案一次分享到頻道（公告的海報、附件，2026-12）。Slack 會在頻道裡發一則
 * Minimon 的訊息，裡面是這些檔案（圖片直接預覽、文件顯示成檔案卡片）。
 * 需要 Slack App 的 files:write 權限。回傳每個檔案在 Slack 的 id（刪除時用）。
 */
async function shareFiles(channel: string, files: { name: string; data: Uint8Array }[], threadTs?: string): Promise<string[]> {
  const ids: string[] = []
  for (const f of files) {
    const up = await callSlackForm('files.getUploadURLExternal', { filename: f.name, length: String(f.data.byteLength) })
    const put = await fetch(up.upload_url, { method: 'POST', body: new Blob([f.data as BlobPart]) })
    if (!put.ok) throw new Error(`上傳檔案到 Slack 失敗（${put.status}）`)
    ids.push(up.file_id)
  }
  if (ids.length) {
    await callSlackForm('files.completeUploadExternal', {
      files: JSON.stringify(ids.map((id, i) => ({ id, title: files[i].name }))),
      channel_id: channel,
      ...(threadTs ? { thread_ts: threadTs } : {}),
    })
  }
  return ids
}

/** 刪掉 bot 分享過的檔案（頻道裡那則檔案訊息會一起消失）。已經不在就當作成功。 */
async function deleteSlackFile(fileId: string) {
  try {
    return await callSlack('files.delete', { file: fileId })
  } catch (e) {
    if (String((e as Error).message).includes('file_not_found') || String((e as Error).message).includes('file_deleted')) return { ok: true }
    throw e
  }
}

/** 改寫 bot 自己發過的訊息（新增假期公告：HR 改了假單內容）。 */
function updateMessage(channel: string, ts: string, text: string, blocks?: unknown[]) {
  return callSlack('chat.update', { channel, ts, text, blocks })
}

/** 收回 bot 自己發過的訊息（新增假期公告：假單被刪除）。訊息已經不在就當作成功。 */
async function deleteMessage(channel: string, ts: string) {
  try {
    return await callSlack('chat.delete', { channel, ts })
  } catch (e) {
    if (String((e as Error).message).includes('message_not_found')) return { ok: true }
    throw e
  }
}

/** 發到頻道。channel 傳頻道 ID（C 開頭）。thread 有給的話，回覆在那則訊息的討論串（broadcast＝同時發到頻道）。 */
function postToChannel(channel: string, text: string, blocks?: unknown[], thread?: { ts: string; broadcast?: boolean }) {
  return callSlack('chat.postMessage', {
    channel, text, blocks, unfurl_links: false,
    ...(thread ? { thread_ts: thread.ts, reply_broadcast: !!thread.broadcast } : {}),
  })
}

/**
 * 私訊某人。channel 直接傳 Slack user ID（U 開頭）即可，Slack 會自動開 DM。
 * 需要 bot token 具備 chat:write 與 im:write 權限。
 */
function dmUser(slackUserId: string, text: string, blocks?: unknown[]) {
  return callSlack('chat.postMessage', { channel: slackUserId, text, blocks, unfurl_links: false })
}

/**
 * 一次送多人，訊息內容固定（不分語言）。單一個人送失敗（例如某人的
 * slack_user_id 填錯、或已離開 workspace）不應該讓整批通知失敗，所以用
 * allSettled 收集錯誤後回報，而不是讓第一個錯誤就中斷。
 */
async function dmMany(slackUserIds: string[], text: string, blocks?: unknown[]) {
  const targets = [...new Set(slackUserIds.filter(Boolean))]
  const results = await Promise.allSettled(targets.map(id => dmUser(id, text, blocks)))
  const failures = results
    .map((r, i) => (r.status === 'rejected' ? `${targets[i]}: ${r.reason?.message ?? r.reason}` : null))
    .filter(Boolean)
  return { sent: targets.length - failures.length, failures }
}

/**
 * 一次送多人，但每個人用自己的語言。
 *
 * 先把收件人依語言分組，同一組共用一次 build(lang) 組出來的訊息內容，
 * 組數最多就是 2（zh／en），不會因為收件人多而重複組字串。
 *
 * 有給 push 的話，同一則內容也發 App 推播（2026-11「兩邊都發」）：有系統帳號 id
 * 的人都發，沒有 Slack ID 的人也一樣（只收得到推播）。push 可以是函式，讓不同的
 * 收件人點開通知時到不同的頁面（例如申請人到「我的假單」、通知對象到首頁）。
 */
async function dmManyLocalized(
  recipients: Recipient[],
  build: (lang: Recipient['language']) => { text: string; blocks?: unknown[] },
  push?: PushOptions | ((r: Recipient) => PushOptions),
) {
  const byLang = new Map<Recipient['language'], Recipient[]>()
  for (const r of recipients) {
    const list = byLang.get(r.language) ?? []
    list.push(r)
    byLang.set(r.language, list)
  }

  let sent = 0
  const failures: string[] = []
  const pushed: string[] = []
  for (const [lang, group] of byLang) {
    const { text, blocks } = build(lang)
    const slackIds = group.map(r => r.slackUserId).filter(Boolean)
    if (slackIds.length) {
      const result = await dmMany(slackIds, text, blocks)
      sent += result.sent
      failures.push(...result.failures.filter((f): f is string => typeof f === 'string'))
    }
    if (push) {
      // 同一個網址的人一起發
      const byUrl = new Map<string, { opts: PushOptions; ids: string[] }>()
      for (const r of group) {
        if (!r.userId) continue
        const opts = typeof push === 'function' ? push(r) : push
        const k = JSON.stringify(opts)
        const entry = byUrl.get(k) ?? { opts, ids: [] }
        entry.ids.push(r.userId)
        byUrl.set(k, entry)
      }
      const text2 = slackToPush(text, blocks)
      for (const { opts, ids } of byUrl.values()) pushed.push(await pushToUsers(ids, text2, opts))
    }
  }
  return { sent, failures, ...(push ? { pushed } : {}) }
}

function section(markdown: string) {
  return { type: 'section', text: { type: 'mrkdwn', text: markdown } }
}

function contextLine(markdown: string) {
  return { type: 'context', elements: [{ type: 'mrkdwn', text: markdown }] }
}

// ───── 內聯自 ../_shared/push.ts ─────
// App 推播（呼叫 send-push 那支 function）。
//
// 使用者 2026-11 決定：假單、按摩、考核的私訊「Slack 照發、推播也發」，
// 沒有 Slack ID 的同仁只要有開 App 通知也收得到。推播的文字直接從同一則 Slack
// 訊息轉過來（slackToPush），兩邊講的內容一定一致，不用每種通知各寫一份。
//
// 推播失敗絕對不能影響 Slack 與原本的流程：這裡的錯誤一律只記 log、不往外丟。

interface PushOptions {
  /** 點通知後打開哪一頁（網站內的路徑） */
  url: string
  /** 同一個 tag 的通知，新的會蓋掉舊的 */
  tag?: string
  /**
   * 這則是不是「待辦」（例如待你簽核）。待辦已經算在圖示數字的「待處理」裡，
   * 不再另外算一則「未讀」，免得同一件事在數字上算兩次。
   */
  todo?: boolean
}

interface PushText { title: string; body: string }

/** 發推播給這些人（系統帳號 id）。沒開通知的人 send-push 會直接略過。 */
async function pushToUsers(userIds: (string | null | undefined)[], text: PushText, opts: PushOptions): Promise<string> {
  const ids = [...new Set(userIds.filter((x): x is string => !!x))]
  if (ids.length === 0) return 'no recipients'
  const url = Deno.env.get('SUPABASE_URL')
  const key = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')
  if (!url || !key) return 'push skipped: missing env'
  try {
    const res = await fetch(`${url}/functions/v1/send-push`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'send', user_ids: ids, ...text, ...opts }),
      signal: AbortSignal.timeout(15_000),
    })
    const body = await res.text()
    if (!res.ok) console.error(`推播失敗 ${res.status}: ${body.slice(0, 300)}`)
    return `push ${res.status}`
  } catch (e) {
    console.error('推播失敗', e)
    return `push failed: ${(e as Error).message}`
  }
}

/**
 * Slack 訊息 → 推播文字。
 *   標題：Slack 的 text（通知預覽那一句，例如「王小明 送出了一張待您審核的假單」）
 *   內文：訊息裡各段文字去掉 Slack 格式（粗體、:emoji:、連結語法）。第一行如果只是
 *         粗體標題（例如「:memo: *有一張假單待您審核*」）就略過，跟標題重複。
 */
function slackToPush(text: string, blocks?: unknown[]): PushText {
  const parts: string[] = []
  for (const b of (blocks ?? []) as { type?: string; text?: { text?: string }; elements?: { text?: string }[] }[]) {
    if (b?.type === 'section' && b.text?.text) parts.push(b.text.text)
    else if (b?.type === 'context') for (const e of b.elements ?? []) if (e?.text) parts.push(e.text)
  }
  const lines = parts.join('\n').split('\n')
  if (lines.length > 1 && /^\s*(:[a-z0-9_+-]+:\s*|\p{Extended_Pictographic}\s*)?\*[^*]+\*\s*$/u.test(lines[0])) lines.shift()
  const body = lines.map(plain).filter(Boolean).join('\n')
  return { title: plain(text), body: body.length > 600 ? body.slice(0, 599) + '…' : body }
}

function plain(s: string): string {
  return s
    .replace(/<([^|>]+)\|([^>]+)>/g, '$2')     // <網址|文字> → 文字
    .replace(/<[@#!][^>]*>/g, '')              // <@U123> 之類的提及
    .replace(/<(https?:[^>]+)>/g, '$1')
    .replace(/:[a-z0-9_+-]+:/g, '')             // :memo: 之類的 Slack 表情代碼
    .replace(/[*~`]/g, '')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&')
    .replace(/[ \t]+/g, ' ')
    .trim()
}

// ───── 內聯自 ../_shared/calendar.ts ─────
// 請假自動加入 Outlook 行事曆（2026-12 使用者決定）。
//
// 公司信箱不是 Microsoft 365，系統沒辦法直接寫進大家的行事曆，所以跟 HR 以前手動做的一樣：
// 用 ida@ 寄一封標準的「會議邀請」（iCalendar）給 Taipei@，Outlook 收到就放進行事曆。
//   · 核准（含 HR 代登記、Slack 上核准）→ 邀請；HR 改了日期時間 → 「已更新」；刪除／撤回／改成 WFH → 「已取消」
//   · 同一張假單用固定的 UID，更新、取消都對到同一筆
//   · 顯示為「空閒」、不要求回覆、台北時間
//   · 標題（使用者決定）：英文名、不寫假別、職務代理人放最後
//       Brenda take 1 day off (11/30) - Proxy: Joyce Lin
//       Brenda take 3 days off (12/1-12/3) - Proxy: Joyce Lin
//       Brenda take 3 hours off (11/30 13:00-16:00) - Proxy: Joyce Lin
//
// 寄信：Supabase 擋掉 25、587 埠，所以用 465（一連線就加密）登入公司的寄信伺服器。
// 設定都在 Edge Function Secrets（SMTP_HOST、SMTP_PORT、SMTP_USER、SMTP_PASS、CALENDAR_TO、CALENDAR_TEST_TO、
// CALENDAR_MODE）。密碼只在這裡用來登入寄信，不會寫進任何紀錄或錯誤訊息。

const calEnc = new TextEncoder()
const calDec = new TextDecoder()
const calB64 = (s: string) => {
  const bytes = calEnc.encode(s)
  let bin = ''
  for (const b of bytes) bin += String.fromCharCode(b)
  return btoa(bin)
}

// ---- 行事曆內容 ----

interface CalendarLeave {
  id: string
  start_date: string
  end_date: string
  start_time: string | null
  end_time: string | null
  hours: number | null
  requester_name: string
  proxy_name: string | null
  /** 多日假的上班日天數（扣週末、國定假日） */
  workdays: number
}

const CAL_FULL_DAY = 8
const calMd = (d: string) => `${Number(d.slice(5, 7))}/${Number(d.slice(8, 10))}`
const calHm = (t: string) => t.slice(0, 5)
const calNum = (n: number) => (Number.isInteger(n) ? String(n) : String(Math.round(n * 10) / 10))

function isAllDay(l: CalendarLeave) {
  return l.end_date > l.start_date || (l.hours ?? CAL_FULL_DAY) >= CAL_FULL_DAY || !l.start_time || !l.end_time
}

/** 行事曆標題 */
function calendarSummary(l: CalendarLeave): string {
  const proxy = l.proxy_name ? ` - Proxy: ${l.proxy_name}` : ''
  if (l.end_date > l.start_date) {
    const n = l.workdays
    return `${l.requester_name} take ${n} ${n === 1 ? 'day' : 'days'} off (${calMd(l.start_date)}-${calMd(l.end_date)})${proxy}`
  }
  if (isAllDay(l)) return `${l.requester_name} take 1 day off (${calMd(l.start_date)})${proxy}`
  const h = l.hours ?? 0
  return `${l.requester_name} take ${calNum(h)} ${h === 1 ? 'hour' : 'hours'} off (${calMd(l.start_date)} ${calHm(l.start_time!)}-${calHm(l.end_time!)})${proxy}`
}

const calYmd = (d: string) => d.replaceAll('-', '')
function calNextDay(d: string) {
  const x = new Date(`${d}T00:00:00Z`)
  x.setUTCDate(x.getUTCDate() + 1)
  return x.toISOString().slice(0, 10)
}
function calStamp(now = new Date()) {
  return now.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '')
}
/** iCalendar 的文字要跳脫 \ ; , 與換行 */
const calEsc = (s: string) => s.replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\r?\n/g, '\\n')

/** 一行最多 75 bytes，超過要折行（續行開頭一個空白） */
function calFold(line: string): string {
  const out: string[] = []
  let cur = ''
  let len = 0
  for (const ch of line) {
    const n = calEnc.encode(ch).length
    if (len + n > (out.length ? 74 : 75)) { out.push(cur); cur = ''; len = 0 }
    cur += ch
    len += n
  }
  out.push(cur)
  return out.join('\r\n ')
}

interface IcsInput {
  method: 'REQUEST' | 'CANCEL'
  uid: string
  sequence: number
  leave: CalendarLeave
  organizer: string
  attendee: string
  now?: Date
}

function buildIcs(p: IcsInput): string {
  const l = p.leave
  const allDay = isAllDay(l)
  const tz = 'Taipei Standard Time'
  const when = allDay
    ? [`DTSTART;VALUE=DATE:${calYmd(l.start_date)}`, `DTEND;VALUE=DATE:${calYmd(calNextDay(l.end_date))}`, 'X-MICROSOFT-CDO-ALLDAYEVENT:TRUE']
    : [`DTSTART;TZID=${tz}:${calYmd(l.start_date)}T${calHm(l.start_time!).replace(':', '')}00`,
       `DTEND;TZID=${tz}:${calYmd(l.start_date)}T${calHm(l.end_time!).replace(':', '')}00`]
  const lines = [
    'BEGIN:VCALENDAR',
    'PRODID:-//iDA Workplace//Leave System//EN',
    'VERSION:2.0',
    'CALSCALE:GREGORIAN',
    `METHOD:${p.method}`,
    'BEGIN:VTIMEZONE',
    `TZID:${tz}`,
    'BEGIN:STANDARD',
    'DTSTART:16010101T000000',
    'TZOFFSETFROM:+0800',
    'TZOFFSETTO:+0800',
    'END:STANDARD',
    'END:VTIMEZONE',
    'BEGIN:VEVENT',
    `UID:${p.uid}`,
    `SEQUENCE:${p.sequence}`,
    `DTSTAMP:${calStamp(p.now)}`,
    ...when,
    `SUMMARY:${calEsc(calendarSummary(l))}`,
    `ORGANIZER;CN=iDA Workplace:mailto:${p.organizer}`,
    `ATTENDEE;CUTYPE=GROUP;ROLE=REQ-PARTICIPANT;PARTSTAT=NEEDS-ACTION;RSVP=FALSE:mailto:${p.attendee}`,
    // 顯示為「空閒」：不會讓大家的行事曆變成忙碌
    'TRANSP:TRANSPARENT',
    'X-MICROSOFT-CDO-BUSYSTATUS:FREE',
    'X-MICROSOFT-CDO-INTENDEDSTATUS:FREE',
    'X-MICROSOFT-DISALLOW-COUNTER:TRUE',
    `STATUS:${p.method === 'CANCEL' ? 'CANCELLED' : 'CONFIRMED'}`,
    'END:VEVENT',
    'END:VCALENDAR',
  ]
  return lines.map(calFold).join('\r\n') + '\r\n'
}

/** 整封信（純文字＋行事曆邀請） */
function buildMessage(p: { from: string; fromName: string; to: string; subject: string; text: string; ics: string; method: 'REQUEST' | 'CANCEL'; now?: Date }) {
  const now = p.now ?? new Date()
  const boundary = `=_ida_${crypto.randomUUID()}`
  const wrap = (s: string) => (calB64(s).match(/.{1,76}/g) ?? []).join('\r\n')
  const domain = p.from.split('@')[1] || 'localhost'
  return [
    `From: =?UTF-8?B?${calB64(p.fromName)}?= <${p.from}>`,
    `To: <${p.to}>`,
    `Subject: =?UTF-8?B?${calB64(p.subject)}?=`,
    `Date: ${now.toUTCString().replace('GMT', '+0000')}`,
    `Message-ID: <${crypto.randomUUID()}@${domain}>`,
    'MIME-Version: 1.0',
    `Content-Type: multipart/alternative; boundary="${boundary}"`,
    '',
    `--${boundary}`,
    'Content-Type: text/plain; charset=UTF-8',
    'Content-Transfer-Encoding: base64',
    '',
    wrap(p.text),
    `--${boundary}`,
    `Content-Type: text/calendar; charset=UTF-8; method=${p.method}`,
    'Content-Transfer-Encoding: base64',
    '',
    wrap(p.ics),
    `--${boundary}--`,
    '',
  ].join('\r\n')
}

// ---- 寄信（SMTP over TLS，465 埠） ----

interface SmtpConfig { host: string; port: number; user: string; pass: string }
type CalConn = { read(p: Uint8Array): Promise<number | null>; write(p: Uint8Array): Promise<number>; close(): void }

/** 從環境變數讀寄信設定；少了任何一個就回傳 null（不寄） */
function smtpConfig(): SmtpConfig | null {
  const host = Deno.env.get('SMTP_HOST')?.trim()
  const user = Deno.env.get('SMTP_USER')?.trim()
  const pass = Deno.env.get('SMTP_PASS')
  const port = Number(Deno.env.get('SMTP_PORT') || 465)
  if (!host || !user || !pass) return null
  return { host, port, user, pass }
}

/** 連線方式（測試時換成假的寄信伺服器） */
/**
 * 公司郵件伺服器的憑證（2026-12）：伺服器沒有把「中繼憑證」一起給，系統會判定 UnknownIssuer。
 * 把 IT 給的憑證（PEM，-----BEGIN CERTIFICATE----- 開頭；可以好幾張接在一起，也可以整段轉成 base64 一行）
 * 放進 Edge Function Secrets 的 SMTP_CA_CERT，系統就會多認得它（原本公認的發證單位照樣認得）。
 * 憑證是公開的資料，不是密碼。
 */
function smtpCaCerts(raw = Deno.env.get('SMTP_CA_CERT') ?? ''): string[] {
  let text = raw.trim()
  if (!text) return []
  if (!text.includes('-----BEGIN')) {
    try { text = calDec.decode(Uint8Array.from(atob(text.replace(/\s+/g, '')), c => c.charCodeAt(0))) } catch { return [] }
  }
  // Secrets 有時把換行存成「\n」兩個字：換回真的換行
  text = text.replace(/\\n/g, '\n')
  const certs = text.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g) ?? []
  return certs.map(c => {
    // 憑證內容如果被壓成一行（空白分隔），整理回標準格式
    const body = c.replace(/-----(BEGIN|END) CERTIFICATE-----/g, '').replace(/\s+/g, '')
    return `-----BEGIN CERTIFICATE-----\n${(body.match(/.{1,64}/g) ?? []).join('\n')}\n-----END CERTIFICATE-----\n`
  })
}

let smtpConnect: (host: string, port: number) => Promise<CalConn> = (hostname, port) => {
  const caCerts = smtpCaCerts()
  return Deno.connectTls(caCerts.length ? { hostname, port, caCerts } : { hostname, port })
}
function setSmtpConnect(fn: typeof smtpConnect) { smtpConnect = fn }

async function sendMail(cfg: SmtpConfig, from: string, to: string, message: string, connect = smtpConnect) {
  const conn = await calWithTimeout(connect(cfg.host, cfg.port), 15000, '連不上寄信伺服器')
  let buf = ''
  const raw = new Uint8Array(4096)
  async function reply(): Promise<{ code: number; text: string }> {
    for (;;) {
      const lines = buf.split('\r\n')
      // 多行回應：「250-…」接著「250 …」才結束
      for (let i = 0; i < lines.length - 1; i++) {
        if (/^\d{3} /.test(lines[i]) || /^\d{3}$/.test(lines[i])) {
          const text = lines.slice(0, i + 1).join('\n')
          buf = lines.slice(i + 1).join('\r\n')
          return { code: Number(lines[i].slice(0, 3)), text }
        }
      }
      const n = await calWithTimeout(conn.read(raw), 20000, '寄信伺服器沒有回應')
      if (n === null) throw new Error('寄信伺服器中斷連線')
      buf += calDec.decode(raw.subarray(0, n))
    }
  }
  async function cmd(line: string, expect: number[], label = line.split(' ')[0]) {
    await conn.write(calEnc.encode(`${line}\r\n`))
    const r = await reply()
    if (!expect.includes(r.code)) throw new Error(`寄信伺服器拒絕 ${label}：${r.code} ${r.text.split('\n').pop()?.slice(4, 200)}`)
    return r
  }
  try {
    const hello = await reply()
    if (hello.code !== 220) throw new Error(`寄信伺服器沒有準備好：${hello.code}`)
    const ehlo = await cmd(`EHLO ${from.split('@')[1] || 'localhost'}`, [250])
    const auth = (ehlo.text.match(/AUTH[ =]([^\n]*)/i)?.[1] ?? '').toUpperCase()
    if (auth.includes('PLAIN') && !auth.includes('LOGIN')) {
      await cmd(`AUTH PLAIN ${calB64(`\u0000${cfg.user}\u0000${cfg.pass}`)}`, [235], 'AUTH（帳號或密碼不對？）')
    } else {
      await cmd('AUTH LOGIN', [334], 'AUTH')
      await cmd(calB64(cfg.user), [334], 'AUTH（帳號）')
      await cmd(calB64(cfg.pass), [235], 'AUTH（帳號或密碼不對？）')
    }
    await cmd(`MAIL FROM:<${from}>`, [250], 'MAIL FROM（寄件人）')
    await cmd(`RCPT TO:<${to}>`, [250, 251], 'RCPT TO（收件人）')
    await cmd('DATA', [354])
    // 以「.」開頭的行要多一個「.」（SMTP 的規定）
    const body = message.split('\r\n').map(l => (l.startsWith('.') ? `.${l}` : l)).join('\r\n')
    await cmd(`${body}\r\n.`, [250], '信件內容')
    try { await cmd('QUIT', [221]) } catch { /* 寄出去了，結束時出錯沒關係 */ }
  } finally {
    try { conn.close() } catch { /* 已經關了 */ }
  }
}

function calWithTimeout<T>(p: Promise<T>, ms: number, msg: string): Promise<T> {
  let timer: number | undefined
  return Promise.race([
    p.finally(() => clearTimeout(timer)),
    new Promise<T>((_, reject) => { timer = setTimeout(() => reject(new Error(msg)), ms) }),
  ])
}

// ───── 內聯自 ../_shared/i18n.ts ─────
// Slack 訊息的中英文字典。
//
// 跟前端 src/i18n/translations.js 是同樣的做法（t(key, params) + {name} 佔位符），
// 但這是完全獨立的一份 —— Slack 訊息的語氣、標點、emoji 位置都跟網頁介面不是
// 同一回事，硬要共用同一份字典只會兩邊互相牽制。
//
// 語言的決定方式：每一則通知都是「發給誰」就照那個人 users.language 的設定，
// 不是看誰觸發了這個動作。核准假單的人可能習慣中文，但假單是要發給可能設定
// 英文的申請人 —— 一則訊息只會用收件人自己的語言，絕對不會把兩種語言混在
// 同一則裡。
//
// 例外是「公開頻道」的訊息（每日請假名單、臨時請假補發公告）：那些是一次發給
// 一整個頻道，沒有「單一收件人」可以決定語言，只能固定一種。用環境變數
// SLACK_CHANNEL_LANGUAGE 決定（預設 zh，未設定就照舊全部中文，行為不變）。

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

    err_missing_request_id: '缺少 request_id',
    err_fetch_leave: '讀取假單失敗：{msg}',
    err_unknown_type: '未知的通知類型：{type}',
    err_fetch_steps: '讀取簽核關卡失敗：{msg}',
    err_fetch_targets: '讀取通知對象失敗：{msg}',

    no_approver_slack_id: '這一關的簽核人沒有設定 Slack ID',
    new_request_text: '{name} 送出了一張待您審核的假單',
    new_request_heading: ':memo: *有一張假單待您審核*\n{detail}',
    btn_approve: '核准',
    btn_reject: '駁回',
    review_on_web_hint: '也可以到管理系統的「首頁 → 待審核假單」處理。',

    approved_text: '您的假單已核准',
    approved_heading: ':white_check_mark: *假單已核准*\n{detail}',
    channel_not_set: '未設定 SLACK_LEAVE_CHANNEL，略過頻道公告',
    today_leave_text: '{name} 今天請假',
    today_leave_heading: ':bell: *今日臨時請假*\n{line}',
    today_leave_note: '此假單於今日上午的請假公告發出後才核准，故補發通知。',
    // 在家工作另外一組字：他有在工作，只是不在辦公室。用「請假」的字眼公告
    // 會讓同事以為今天找不到他。
    today_wfh_text: '{name} 今天在家工作',
    today_wfh_heading: ':house_with_garden: *今日在家工作*\n{line}',
    today_wfh_note: '此申請於今日上午的公告發出後才核准，故補發通知。仍可照常聯繫。',
    channel_posted: 'posted',
    channel_pending_digest: '尚未到彙整時間，將由每日公告一併發出',
    channel_not_today: '假期不含今天，不需公告',

    no_requester_slack_id: '申請人沒有設定 Slack ID',
    rejected_text: '您的假單已被拒絕',
    rejected_heading: ':x: *假單未通過*\n{detail}',
    rejected_detail_hint: '詳細原因請到管理系統的「假單管理」查看。',

    no_proxy_or_slack_id: '沒有職務代理人或代理人未設定 Slack ID',
    proxy_already_notified: '代理人已在其他通知對象中，不重複發送',
    proxy_text: '您被指定為 {name} 的職務代理人',
    proxy_heading: ':handshake: *您被指定為職務代理人*\n{detail}',
    proxy_note: '這張假單已核准，該時段請協助代理其職務。',
    proxy_request_text: '{name} 請你擔任職務代理人，請確認',
    proxy_request_heading: ':handshake: *{name} 請你擔任職務代理人*\n{detail}',
    proxy_request_note: '同意後假單會送給主管審核；不能代理請按「不能代理」並寫原因，假單會退回給申請人換人。也可以到管理系統首頁的「待你確認的職務代理」處理。',
    btn_proxy_accept: '同意代理',
    btn_proxy_decline: '不能代理',
    proxy_reminder_text: '{name} 的假單還在等你確認職務代理',
    proxy_declined_text: '{proxy} 無法擔任你的職務代理人，假單已退回',
    proxy_declined_heading: ':leftwards_arrow_with_hook: *職務代理人無法代理，假單已退回*\n{detail}',
    proxy_declined_reason: '*原因:* {reason}',
    proxy_declined_note: '請到管理系統「假單管理」按「重新送出」，並換一位職務代理人。',
    proxy_sent: 'sent',

    weekday_0: '日', weekday_1: '一', weekday_2: '二', weekday_3: '三',
    weekday_4: '四', weekday_5: '五', weekday_6: '六',
    digest_heading: ':palm_tree: *{month}/{day}（{weekday}）今日請假名單*',
    digest_group_fullday: '全天',
    digest_group_morning: '上午',
    digest_group_afternoon: '下午',
    digest_group_wfh: '在家工作',
    digest_group_leave: '請假',
    // 新增假期公告（核准當下）與每日名單的「未來假期」（2026-11）
    day_label: '{m}/{d}（{w}）',
    announce_range: '{from}～{to}',
    announce_line: '• {name}　{when}　請假 {duration}{proxy}',
    announce_text: '新增假期：{name}',
    announce_heading: ':spiral_calendar_pad: *新增假期*\n{line}',
    announce_note: '假單核准後自動發送。休假前一天下午與當天早上的請假名單會再提醒。',
    future_label: '未來假期（{from}～{to} 月）',
    future_empty: '• 目前沒有已核准的假期',

    // 公告欄（2026-12）
    bulletin_cat_policy: '制度',
    bulletin_cat_update: '系統更新',
    bulletin_cat_event: '活動',
    bulletin_cat_other: '其他',
    bulletin_text: '新公告：{title}',
    bulletin_heading: ':mega: *新公告｜{category}*\n*{title}*',
    bulletin_btn: '查看公告',
    bulletin_btn_link: '🔗 開啟連結',
    milestone_btn: '查看「{title}」',
    milestone_push_title: '🎉 恭喜達標｜{title}',
    milestone_intro_text: '公告欄新增了「升級之路」，只有你可以編輯',
    milestone_intro_heading: ':wave: *首頁公告欄最上面新增了「升級之路」* :checkered_flag:\n全公司都看得到今年的業績達成率和各個里程碑；*只有你可以編輯*。',
    milestone_intro_steps: '*怎麼編輯*\n1. 打開系統首頁的「公告欄」，在升級之路標題下方按「✏️ 編輯」\n2. *目前達成率*：拖拉進度條上的圓形把手，或直接輸入數字（可以到小數一位；超過最後一個里程碑也可以）\n3. *里程碑*：每個里程碑的 %、emoji、文字都可以改，也可以新增、刪除；選一個當「損益平衡點」，它之後的里程碑會變成金色（Bonus）\n4. *年度目標金額*（選填）：只有你看得到，年度報表會用它算實際業績；同仁只看得到 %\n5. 按「儲存」。如果這次跨過 50% 以上的新里程碑，會跳出「恭喜達標」視窗：你可以修改文字、選擇要 tag 誰，決定要不要發到活動群組＋推播給大家（也可以選不發）',
    milestone_intro_more: '*其他*\n• 「📊 年度報表」：各年度達成率、實際業績與去年的比較（含圖表），可以匯出 Excel（選某一年或全部）或存成 PDF\n• 新的一年：在編輯視窗按「開始新年度」，舊年度會以當下的達成率結算並保留紀錄，新年度從 0% 開始',
    milestone_intro_btn: '打開升級之路',
    bulletin_note: '完整內容請到系統首頁的「公告欄」查看。',
    bulletin_update_text: '{title}',
    bulletin_update_heading: '*{title}*',
    bulletin_kind_new: '*✨ 新功能*',
    bulletin_kind_fix: '*🛠️ 修正*',
    bulletin_for_employee: 'for 員工',
    bulletin_for_admin: 'for 管理員',
    bulletin_for_boss: 'for 老闆',
    reminder_event_heading: '⏰ *活動提醒：{title}*',
    reminder_other_heading: '🔔 *提醒：{title}*',
    reminder_event_text: '⏰ 活動提醒：{title}',
    reminder_other_text: '🔔 提醒：{title}',
    reminder_when: '🗓️ {when}',
    reminder_where: '📍 {where}',
    reminder_preview_text: '請確認明天要發的提醒：{title}',
    reminder_preview_heading: '📝 *{when}* 會在 {channels} 發這則提醒，請確認：',
    reminder_preview_heading_none: '📝 *{when}* 要發這則提醒（這則公告不發到 Slack，只會推播到 App），請確認：',
    reminder_preview_thread: '（回覆在原公告的討論串）',
    reminder_preview_thread_broadcast: '（回覆在原公告的討論串，並同時發到頻道）',
    reminder_btn_confirm: '✅ 確認發送',
    reminder_btn_edit: '✏️ 到系統修改',
    reminder_btn_skip: '這次不發',
    reminder_preview_note: '沒按確認的話，時間到不會發出。',
    reminder_status_confirmed: '✅ 已確認，{when} 會發出。',
    reminder_status_skipped: '🚫 這次不發。',
    reminder_status_expired: '⌛ 時間到了還沒確認，這次提醒沒有發出。',
    reminder_status_sent: '📣 已經發出了。',
    reminder_status_changed: '✏️ 這次提醒或公告的內容改了，會再私訊新的預覽給你確認。',
    reminder_status_cancelled: '🗑️ 公告已刪除，這次提醒取消。',

    // 匿名意見箱（2026-12）：只通知「有新意見」，內容不放進 Slack
    suggestion_new_text: '📮 意見箱收到一則新的匿名意見',
    suggestion_new_heading: ':mailbox_with_mail: *意見箱收到一則新的匿名意見*',
    suggestion_more_text: '📮 匿名意見有新的補充',
    suggestion_more_heading: ':mailbox_with_mail: *一則匿名意見有新的補充*',
    suggestion_btn: '查看並回覆',
    suggestion_note: '內容只在系統的「意見箱」顯示；你的回覆會以 Minimon 的名義讓投稿的同仁看到。',
    suggestion_note_no_site: '請到系統左側選單的「意見箱」查看與回覆。',
    hrreg_dm_text: 'HR 幫你登記了一筆請假，請確認',
    hrreg_dm_heading: ':memo: *HR 幫你登記了一筆請假*\n{detail}',
    hrreg_dm_note: '⚠️ 內容正確請按「確認」；有誤請按「提出修改異議」並說明。*{deadline} 前未提出異議，視同確認。*',
    btn_ack_confirm: '確認',
    btn_ack_dispute: '提出修改異議',
    dispute_hr_text: '{name} 對你登記的請假提出異議',
    dispute_hr_heading: ':triangular_flag_on_post: *有人對代登記的請假提出異議*\n{detail}',
    dispute_hr_reason: '*異議內容:* {reason}',
    dispute_hr_note: '這筆維持已核准、時數照算，系統不會自動更動。請確認後到管理系統修改或刪除。在處理完成前，它不會自動視同確認。',
    hrreg_auto_text: '你的代登記請假已視同確認',
    hrreg_auto_heading: ':white_check_mark: *已視同確認*\n{detail}',
    hrreg_auto_note: '這筆由 HR 代為登記的請假，已超過確認期限且未收到異議，依規定視同確認。如有問題請聯繫 HR。',
    digest_group_heading: '*■ {label}*\n{lines}',
    digest_footer: '由管理系統自動發送。完整行事曆請見系統首頁。',
    digest_summary_text: '今日請假名單（共 {n} 筆）',
    digest_empty: ':white_check_mark: *{month}/{day}（{weekday}）今天沒有人請假。*',

    // 前一天下午的預告。週一到週四發的是「明天」，週五發的是「下個上班日」，
    // 所以標題有兩種寫法，不能只用「明日」。
    preview_heading_tomorrow: ':palm_tree: *明天（{month}/{day} 週{weekday}）請假名單*',
    preview_heading_nextday: ':palm_tree: *下個上班日（{month}/{day} 週{weekday}）請假名單*',
    preview_summary_text: '明天請假名單（共 {n} 筆）',
    preview_summary_text_nextday: '下個上班日請假名單（共 {n} 筆）',
    preview_empty_tomorrow: ':white_check_mark: *明天（{month}/{day} 週{weekday}）沒有人請假。*',
    preview_empty_nextday: ':white_check_mark: *下個上班日（{month}/{day} 週{weekday}）沒有人請假。*',
    preview_footer: '這是前一天下午的預告；當天上午 9:00 還會再發一次最新名單。',

    overdue_reason: '逾期未審核，系統自動退回',
    overdue_text: '您的請假申請已逾期退回',
    overdue_heading: ':warning: *您的請假申請已逾期退回*\n{detail}',
    overdue_note: '此假單因 {n} 天內未獲審核，已自動退回。請重新送出申請。',
    reminder_text: '{name} 的假單待您審核',
    reminder_heading: ':bell: *待審假單提醒*\n{detail}',
    reminder_note_new: '今天送出，尚未處理',
    reminder_note_waited: '已等待 {n} 天',

    no_account_text: '找不到您的系統帳號',
    no_account_heading: ':warning: 找不到對應的系統帳號，請聯繫管理員在「員工帳號管理」補上您的 Slack User ID。',
    ask_leave_prompt_text: '要請假嗎？點下面的按鈕填寫假單。',
    ask_leave_prompt_heading: ':memo: 要請假嗎？點下面的按鈕填寫假單。',
    btn_fill_leave_form: '填寫假單',

    modal_leave_title: '請假申請',
    modal_submit: '送出',
    modal_cancel: '取消',
    field_leave_type: '假別',
    field_leave_type_placeholder: '請選擇',
    field_start_date: '開始日期',
    field_end_date: '結束日期',
    field_start_time: '開始時間',
    field_end_time: '結束時間',
    field_multiday_hint: '跨日請假時會忽略時間，整天計算',
    field_proxy: '職務代理人',
    field_proxy_placeholder: '（可不填）',
    field_reason: '事由',
    modal_attachment_hint: '附件請到管理系統網頁補上（Slack 表單不支援上傳檔案）。',

    err_end_before_start: '結束日期不能早於開始日期',
    err_end_time_before_start: '結束時間必須晚於開始時間',
    err_no_flow: '您尚未被指定審核流程，請聯繫管理員設定。',
    err_submit_failed: '送出失敗：{msg}',
    quota_exceeded: '{type}額度不足：本次申請 {requested} 小時，但只剩 {remaining} 小時（年度額度 {quota} 小時，已使用或審核中 {used} 小時）。',

    leave_submitted_text: '假單已送出',
    leave_submitted_heading: ':white_check_mark: *假單已送出*\n{detail}',
    leave_submitted_no_flow: '此流程不需簽核，已自動核准。',
    leave_submitted_pending: '已通知簽核人，審核結果會在這裡通知您。',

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

    guard_not_found: '找不到這張假單，可能已被刪除。',
    guard_already_handled: '這張假單{status}，已由其他方式處理完畢，不需要再動作。',
    guard_no_flow: '這張假單沒有設定審核流程，請到系統處理。',
    guard_not_your_turn: '目前輪到第 {n} 關的簽核人處理，不是您。',
    status_approved: '已核准',
    status_rejected: '已駁回',
    status_withdrawn: '已由申請人收回',
    status_returned: '已逾期退回',

    balance_no_account: '找不到對應的系統帳號，請聯繫管理員在「員工帳號管理」補上您的 Slack User ID。',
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
    days_unit_one: '1 day',
    hours_unit: '{n} hrs',
    hours_unit_one: '1 hr',
    multiday_range: '{range}',

    detail_requester: '*Employee:* {name}',
    detail_type: '*Leave type:* {type}',
    detail_date: '*Dates:* {date}',
    detail_time: '*Time:* {time}',
    detail_hours: '*Duration:* {duration}',
    detail_proxy: '*Proxy:* {name}',
    detail_reason: '*Reason:* {reason}',
    detail_reject_reason: '*Reason for rejection:* {reason}',

    err_missing_request_id: 'Missing request_id',
    err_fetch_leave: 'Could not load the leave request: {msg}',
    err_unknown_type: 'Unknown notification type: {type}',
    err_fetch_steps: 'Could not load the approval step: {msg}',
    err_fetch_targets: 'Could not load notification recipients: {msg}',

    no_approver_slack_id: 'The approver for this step has no Slack ID set',
    new_request_text: '{name} submitted a leave request for your review',
    new_request_heading: ':memo: *A leave request needs your review*\n{detail}',
    btn_approve: 'Approve',
    btn_reject: 'Reject',
    review_on_web_hint: 'You can also handle this from “Home → Pending Approvals” in the Management Portal.',

    approved_text: 'Your leave request was approved',
    approved_heading: ':white_check_mark: *Leave request approved*\n{detail}',
    channel_not_set: 'SLACK_LEAVE_CHANNEL is not set, skipping the channel announcement',
    today_leave_text: '{name} is on leave today',
    today_leave_heading: ':bell: *Same-day leave*\n{line}',
    today_leave_note: 'Approved after this morning’s leave announcement, so this is a follow-up notice.',
    today_wfh_text: '{name} is working from home today',
    today_wfh_heading: ':house_with_garden: *Working from home today*\n{line}',
    today_wfh_note: 'Approved after this morning’s announcement, so this is a follow-up notice. They are still reachable as usual.',
    channel_posted: 'posted',
    channel_pending_digest: 'Not yet time for the daily digest — will be included in it',
    channel_not_today: 'The leave period does not cover today, no announcement needed',

    no_requester_slack_id: 'The requester has no Slack ID set',
    rejected_text: 'Your leave request was rejected',
    rejected_heading: ':x: *Leave request rejected*\n{detail}',
    rejected_detail_hint: 'See the “Leave Management” page in the Management Portal for details.',

    no_proxy_or_slack_id: 'No proxy set, or the proxy has no Slack ID',
    proxy_already_notified: 'The proxy is already in the notification list, not sending again',
    proxy_text: 'You have been assigned as {name}’s proxy',
    proxy_heading: ':handshake: *You’ve been assigned as a proxy*\n{detail}',
    proxy_note: 'This leave request has been approved — please cover their responsibilities during that time.',
    proxy_request_text: '{name} asked you to be their proxy — please confirm',
    proxy_request_heading: ':handshake: *{name} asked you to be their proxy*\n{detail}',
    proxy_request_note: 'Once you agree, the request goes to the approvers. If you can’t cover, click “Can’t cover” and give a reason — the request goes back to them to pick someone else. You can also respond under “Proxy requests for you” on the portal homepage.',
    btn_proxy_accept: 'I’ll cover',
    btn_proxy_decline: 'Can’t cover',
    proxy_reminder_text: '{name}’s leave request is still waiting for your proxy confirmation',
    proxy_declined_text: '{proxy} can’t be your proxy — your request was returned',
    proxy_declined_heading: ':leftwards_arrow_with_hook: *Your proxy can’t cover — request returned*\n{detail}',
    proxy_declined_reason: '*Reason:* {reason}',
    proxy_declined_note: 'Go to “My Leave” in the portal, click “Resubmit” and choose another proxy.',
    proxy_sent: 'sent',

    weekday_0: 'Sun', weekday_1: 'Mon', weekday_2: 'Tue', weekday_3: 'Wed',
    weekday_4: 'Thu', weekday_5: 'Fri', weekday_6: 'Sat',
    digest_heading: ':palm_tree: *Out today ({month}/{day}, {weekday})*',
    digest_group_fullday: 'All day',
    digest_group_morning: 'Morning',
    digest_group_afternoon: 'Afternoon',
    digest_group_wfh: 'Working from home',
    digest_group_leave: 'On leave',
    day_label: '{w} {m}/{d}',
    announce_range: '{from} – {to}',
    announce_line: '• {name}　{when}　off {duration}{proxy}',
    announce_text: 'New leave: {name}',
    announce_heading: ':spiral_calendar_pad: *New leave*\n{line}',
    announce_note: 'Posted automatically when leave is approved. The daily leave lists will remind everyone again the afternoon before and that morning.',
    future_label: 'Upcoming leave ({from}–{to})',
    future_empty: '• No approved leave yet',

    bulletin_cat_policy: 'Policy',
    bulletin_cat_update: 'System update',
    bulletin_cat_event: 'Event',
    bulletin_cat_other: 'Other',
    bulletin_text: 'New announcement: {title}',
    bulletin_heading: ':mega: *New announcement | {category}*\n*{title}*',
    bulletin_btn: 'Open',
    bulletin_btn_link: '🔗 Open link',
    milestone_btn: 'See {title}',
    milestone_push_title: '🎉 Milestone reached | {title}',
    milestone_intro_text: 'The new Road Map is on the bulletin board, and only you can edit it',
    milestone_intro_heading: ':wave: *The new Road Map is now at the top of the bulletin board on the home page* :checkered_flag:\nEveryone can see this year’s sales progress and milestones, *but only you can edit it*.',
    milestone_intro_steps: '*How to edit*\n1. Open the bulletin board on the portal home page and tap “✏️ Edit” under the Road Map title\n2. *Progress*: drag the round handle on the bar, or type a number (one decimal place; it can go past the last milestone)\n3. *Milestones*: change the %, emoji or text of any milestone, or add and remove them. Pick one as the break-even point; milestones after it turn gold (bonus)\n4. *Yearly target* (optional): only you can see it. The yearly report uses it to work out actual sales; colleagues only see the %\n5. Tap “Save”. If you pass a new milestone at 50% or above, a “Milestone reached” window opens: you can edit the message, choose who to tag, and decide whether to post it to the event channel with an app notification (or not post at all)',
    milestone_intro_more: '*More*\n• “📊 Yearly report”: achievement and actual sales by year, compared with the previous year (with charts). Export it to Excel (one year or all) or save it as a PDF\n• New year: tap “Start a new year” in the edit window. The current year closes at its current rate and stays on record, and the new year starts at 0%',
    milestone_intro_btn: 'Open the Road Map',
    bulletin_note: 'See the full announcement on the bulletin board on the portal home page.',
    bulletin_update_text: '{title}',
    bulletin_update_heading: '*{title}*',
    bulletin_kind_new: '*✨ New*',
    bulletin_kind_fix: '*🛠️ Fixed*',
    bulletin_for_employee: 'for employees',
    bulletin_for_admin: 'for admins',
    bulletin_for_boss: 'for the boss',
    reminder_event_heading: '⏰ *Event reminder: {title}*',
    reminder_other_heading: '🔔 *Reminder: {title}*',
    reminder_event_text: '⏰ Event reminder: {title}',
    reminder_other_text: '🔔 Reminder: {title}',
    reminder_when: '🗓️ {when}',
    reminder_where: '📍 {where}',
    reminder_preview_text: 'Please confirm tomorrow’s reminder: {title}',
    reminder_preview_heading: '📝 This reminder will go to {channels} at *{when}*. Please confirm:',
    reminder_preview_heading_none: '📝 This reminder is scheduled for *{when}* (this announcement isn’t posted to Slack, so it will only go out as an app notification). Please confirm:',
    reminder_preview_thread: '(as a reply in the original announcement’s thread)',
    reminder_preview_thread_broadcast: '(as a reply in the original thread, also sent to the channel)',
    reminder_btn_confirm: '✅ Confirm',
    reminder_btn_edit: '✏️ Edit in the portal',
    reminder_btn_skip: 'Don’t send',
    reminder_preview_note: 'If you don’t confirm, it won’t be sent.',
    reminder_status_confirmed: '✅ Confirmed. It will go out at {when}.',
    reminder_status_skipped: '🚫 This reminder won’t be sent.',
    reminder_status_expired: '⌛ It wasn’t confirmed in time, so this reminder wasn’t sent.',
    reminder_status_sent: '📣 Sent.',
    reminder_status_changed: '✏️ The reminder or announcement changed. You’ll get a new preview to confirm.',
    reminder_status_cancelled: '🗑️ The announcement was deleted, so this reminder is cancelled.',

    suggestion_new_text: '📮 New anonymous suggestion',
    suggestion_new_heading: ':mailbox_with_mail: *The suggestion box has a new anonymous message*',
    suggestion_more_text: '📮 New follow-up on an anonymous suggestion',
    suggestion_more_heading: ':mailbox_with_mail: *An anonymous suggestion has a new follow-up*',
    suggestion_btn: 'Read and reply',
    suggestion_note: 'The content is only shown in the portal’s suggestion box; your reply is shown to the sender as coming from Minimon.',
    suggestion_note_no_site: 'Open “Suggestion box” in the portal’s side menu to read and reply.',
    hrreg_dm_text: 'HR filed a leave record for you — please confirm',
    hrreg_dm_heading: ':memo: *HR filed a leave record for you*\n{detail}',
    hrreg_dm_note: '⚠️ If this is correct, click “Confirm”. If not, click “Raise an objection” and explain. *If you raise no objection before {deadline}, this counts as confirmed.*',
    btn_ack_confirm: 'Confirm',
    btn_ack_dispute: 'Raise an objection',
    dispute_hr_text: '{name} raised an objection to a leave record you filed',
    dispute_hr_heading: ':triangular_flag_on_post: *Objection to an HR-filed leave record*\n{detail}',
    dispute_hr_reason: '*Objection:* {reason}',
    dispute_hr_note: 'The record stays approved and still counts toward their balance — nothing changes automatically. Please review it in the Management Portal and edit or delete it. It will not auto-confirm until this is resolved.',
    hrreg_auto_text: 'Your HR-filed leave record now counts as confirmed',
    hrreg_auto_heading: ':white_check_mark: *Counted as confirmed*\n{detail}',
    hrreg_auto_note: 'This leave record was filed by HR. The confirmation deadline has passed with no objection, so it now counts as confirmed. Contact HR if there is a problem.',
    digest_group_heading: '*■ {label}*\n{lines}',
    digest_footer: 'Posted automatically by the Management Portal. See the homepage for the full calendar.',
    digest_summary_text: 'Out today ({n} people)',
    digest_empty: ':white_check_mark: *Nobody is out today ({month}/{day}, {weekday}).*',
    digest_summary_text_one: 'Out today (1 person)',

    preview_heading_tomorrow: ':palm_tree: *Out tomorrow ({month}/{day}, {weekday})*',
    preview_heading_nextday: ':palm_tree: *Out on the next working day ({month}/{day}, {weekday})*',
    preview_summary_text: 'Out tomorrow ({n} people)',
    preview_summary_text_one: 'Out tomorrow (1 person)',
    preview_summary_text_nextday: 'Out on the next working day ({n} people)',
    preview_summary_text_nextday_one: 'Out on the next working day (1 person)',
    preview_empty_tomorrow: ':white_check_mark: *Nobody is out tomorrow ({month}/{day}, {weekday}).*',
    preview_empty_nextday: ':white_check_mark: *Nobody is out on the next working day ({month}/{day}, {weekday}).*',
    preview_footer: 'This is the afternoon heads-up. The up-to-date list is posted again at 9:00 that morning.',

    overdue_reason: 'Automatically returned — not reviewed in time',
    overdue_text: 'Your leave request was returned (overdue)',
    overdue_heading: ':warning: *Your leave request was returned (overdue)*\n{detail}',
    overdue_note: 'This request was not reviewed within {n} days and was automatically returned. Please submit it again.',
    reminder_text: '{name}’s leave request needs your review',
    reminder_heading: ':bell: *Pending approval reminder*\n{detail}',
    reminder_note_new: 'Submitted today, not yet reviewed',
    reminder_note_waited: 'Waiting for {n} days',

    no_account_text: 'We could not find your account',
    no_account_heading: ':warning: We could not match you to an account. Ask an administrator to add your Slack User ID under “Employee Accounts”.',
    ask_leave_prompt_text: 'Want to request leave? Click the button below to fill out the form.',
    ask_leave_prompt_heading: ':memo: Want to request leave? Click the button below to fill out the form.',
    btn_fill_leave_form: 'Fill out leave request',

    modal_leave_title: 'Leave Request',
    modal_submit: 'Submit',
    modal_cancel: 'Cancel',
    field_leave_type: 'Leave type',
    field_leave_type_placeholder: 'Select',
    field_start_date: 'Start date',
    field_end_date: 'End date',
    field_start_time: 'Start time',
    field_end_time: 'End time',
    field_multiday_hint: 'Time is ignored for multi-day leave — it is counted as full days',
    field_proxy: 'Proxy',
    field_proxy_placeholder: '(optional)',
    field_reason: 'Reason',
    modal_attachment_hint: 'Attach files from the Management Portal website — the Slack form does not support uploads.',

    err_end_before_start: 'End date cannot be earlier than start date',
    err_end_time_before_start: 'End time must be later than start time',
    err_no_flow: 'No approval flow has been assigned to you. Please contact an administrator.',
    err_submit_failed: 'Submission failed: {msg}',
    quota_exceeded: 'Not enough {type} left: this request is {requested} hours, but only {remaining} hours remain (annual quota {quota} hours; {used} hours already used or pending).',

    leave_submitted_text: 'Leave request submitted',
    leave_submitted_heading: ':white_check_mark: *Leave request submitted*\n{detail}',
    leave_submitted_no_flow: 'No approval is required for this flow — it was approved automatically.',
    leave_submitted_pending: 'The approver has been notified. You’ll be notified here with the result.',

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

    guard_not_found: 'This leave request could not be found — it may have been deleted.',
    guard_already_handled: 'This leave request is {status} and has already been handled elsewhere — no action needed.',
    guard_no_flow: 'This leave request has no approval flow set. Please handle it in the system.',
    guard_not_your_turn: 'It is currently step {n}’s approver’s turn, not yours.',
    status_approved: 'approved',
    status_rejected: 'rejected',
    status_withdrawn: 'withdrawn by the requester',
    status_returned: 'returned as overdue',

    balance_no_account: 'We could not match you to an account. Ask an administrator to add your Slack User ID under “Employee Accounts”.',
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

/**
 * 取翻譯字串。
 *
 * 單複數：params.n 等於 1 時先找 `<key>_one`，找不到再用原本那一句 ——
 * 跟前端 LanguageContext 的規則一模一樣，才不會出現「Out today (1 people)」。
 * 中文沒有單複數，字典裡不放 `_one`，自然就會落回原句。
 */
function t(lang: Lang, key: MsgKey, params?: Record<string, string | number>): string {
  let text: string | undefined
  if (params && Number(params.n) === 1) {
    const oneKey = `${key}_one` as MsgKey
    text = T[lang]?.[oneKey] ?? T.zh[oneKey]
  }
  text ??= T[lang]?.[key] ?? T.zh[key] ?? key
  if (params) {
    for (const [name, value] of Object.entries(params)) {
      text = text.split(`{${name}}`).join(String(value))
    }
  }
  return text
}

const WEEKDAY_KEYS = ['weekday_0', 'weekday_1', 'weekday_2', 'weekday_3', 'weekday_4', 'weekday_5', 'weekday_6'] as const

/** getUTCDay()／getDay() 的 0-6 轉成對應的字典 key，避免呼叫端自己拼字串。 */
function weekdayKey(day: number): MsgKey {
  return WEEKDAY_KEYS[day] ?? 'weekday_0'
}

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
