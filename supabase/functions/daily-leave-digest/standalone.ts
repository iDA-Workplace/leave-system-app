// ⚠️ 這個檔案是「自動產生」的，不要直接編輯。
//
// 由 supabase/functions/build-standalone.mjs 從 daily-leave-digest/index.ts 與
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
    milestone_intro_heading: ':wave: *老闆好！首頁公告欄最上面新增了「升級之路」* :checkered_flag:\n全公司都看得到今年的業績達成率和各個里程碑；*只有你可以編輯*。',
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
    milestone_intro_heading: ':wave: *Hi! The new Road Map is now at the top of the bulletin board on the home page* :checkered_flag:\nEveryone can see this year’s sales progress and milestones, *but only you can edit it*.',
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

// 請假公告，一支 function 兩個時段：
//
//   · 當天上午 9:00 —— 「今天有誰請假」（scope=today，預設）
//   · 前一天下午 1:00 —— 「下個上班日有誰請假」的預告（scope=next）
//     （原本是下午 4:00，2026-11 使用者決定提前到 1:00；只改排程，見 maintenance/move_preview_to_1pm.sql）
//
// 兩則最下面都有一段「未來假期」（2026-11 使用者決定）：本月剩下的日子＋後面 3 個月內開始的
// 已核准假（不含 WFH），例如 1 月就寫「未來假期（1～4 月）」。從「下個上班日的隔天」開始列 ——
// 今天的在今日名單、下個上班日的在 13:00 的隔天名單裡，不重複列。
// 這段取代了原本的「長假預告」（scope=long，已停用；排程由 migration 20261130 刪除）。
//
// 兩則刻意共用同一支：內容組法完全一樣，只差在查哪一天、標題怎麼寫、
// 以及沒人請假時要不要出聲。複製成兩支遲早會改到不一致。
//
// 兩則都是「沒有人請假也要發一則」—— 每天固定有訊息，看到的人才分得出
// 「今天真的沒人請假」和「排程壞了沒發出來」。安靜跳過的話，沒收到訊息的
// 那天永遠沒辦法判斷是哪一種。
//
// 「下個上班日」會跳過週末：週一到週四發的是明天，週五發的是下週一。
// 週五下班前預告「明天（週六）」沒有意義。
//
// 下午 1:00 之後才送出並核准的隔日假單，這則預告不會有他 —— 但隔天 9:00
// 那則會有，因為那是重新查一次資料庫，不是把預告存起來重發。
//
// 排程方式見 supabase/functions/README.md（用 pg_cron + pg_net 定時打這支）。
// 這支不看系統時間決定「要不要發」—— 被呼叫就發，時間點交給排程決定，
// 這樣手動觸發補發才有用。
//
// 語言：這是發到「公開頻道」的公告，不是私訊給某個人，沒有單一收件人可以
// 決定語言，只能固定一種 —— 用環境變數 SLACK_CHANNEL_LANGUAGE 決定，
// 沒設定就維持原本全部中文的行為。




function channelLang(): Lang {
  return normalizeLang(Deno.env.get('SLACK_CHANNEL_LANGUAGE'))
}

/** 日期字串轉成標題要用的 {month}/{day}/{weekday} 三個值。 */
function dateParams(lang: Lang, date: string) {
  const d = new Date(`${date}T00:00:00Z`)
  return {
    month: d.getUTCMonth() + 1,
    day: d.getUTCDate(),
    weekday: t(lang, weekdayKey(d.getUTCDay())),
  }
}

/** 兩個日期是不是差剛好一天（決定標題要說「明天」還是「下個上班日」）。 */
function isTomorrow(from: string, target: string): boolean {
  const d = new Date(`${from}T00:00:00Z`)
  d.setUTCDate(d.getUTCDate() + 1)
  return d.toISOString().slice(0, 10) === target
}

Deno.serve(async req => {
  try {
    const db = adminClient()
    const lang = channelLang()

    // scope=next → 前一天下午的預告；沒帶或帶別的值 → 維持原本的「今天」。
    // 用查詢字串而不是 request body：pg_cron 那邊 net.http_post 只要改網址，
    // 不必再組 JSON，出錯的機會少一點。
    const scopeParam = new URL(req.url).searchParams.get('scope')
    const scope = scopeParam === 'next' ? 'next' : 'today'
    const today = taipeiToday()
    await loadHolidays(db)
    // 國定假日當天都不發（使用者決定 2026-11）；排程本來就只在週一～週五跑
    if (!isWorkday(today)) {
      return new Response(JSON.stringify({ ok: true, skipped: 'holiday', date: today }), {
        headers: { 'Content-Type': 'application/json' },
      })
    }
    // 長假預告已停用（2026-11，改成每天的「未來假期」）。排程刪掉之前如果還被呼叫，什麼都不發，
    // 不能落到下面被當成今日名單多發一則
    if (scopeParam === 'long') return json({ ok: true, skipped: 'long notice retired' })
    const target = scope === 'next' ? nextWorkday(today) : today
    const tomorrow = scope === 'next' && isTomorrow(today, target)
    const params = dateParams(lang, target)

    // 涵蓋目標日的所有已核准假單：開始日在當天或更早，結束日在當天或更晚。
    // （表單強制要填 end_date，單日假的 end_date 會等於 start_date，
    //   所以這個範圍條件對單日與多日都成立。）
    const { data, error } = await db
      .from('leave_requests')
      .select(LEAVE_SELECT)
      .eq('status', 'approved')
      .lte('start_date', target)
      .gte('end_date', target)
    if (error) throw new Error(`讀取假單失敗：${error.message}`)

    const leaves = (data ?? []) as LeaveRow[]

    // 分成全天／上午／下午三組 —— 大家真正想知道的是「這個人現在找不找得到」，
    // 全部擠成一串會看不出誰是整天不在、誰只是半天。在家工作再獨立成第四組。
    const { fullDay, morning, afternoon, wfh } = groupBySlot(leaves)

    // 「有幾個人請假」不能把在家工作的人算進去 —— 他們有在上班。這個數字會
    // 出現在手機通知列那一行，算錯會讓人以為今天很多人不在。
    const leaveCount = leaves.length - wfh.length

    if (leaveCount === 0 && wfh.length === 0) {
      const emptyKey: MsgKey = scope === 'today'
        ? 'digest_empty'
        : (tomorrow ? 'preview_empty_tomorrow' : 'preview_empty_nextday')
      const line = t(lang, emptyKey, params)
      await postToChannel(requireEnv('SLACK_LEAVE_CHANNEL'), line, [
        section(line),
        ...(await futureLeaveBlocks(db, lang, today)),
        contextLine(t(lang, scope === 'today' ? 'digest_footer' : 'preview_footer')),
      ])
      return json({ scope, date: target, count: 0, posted: true })
    }

    // 只有在家工作、沒有人請假時，標題改用「今天沒有人請假」那句 ——
    // 底下只掛著一段「在家工作」，標題卻寫「請假名單」會前後矛盾。
    const headingKey: MsgKey = leaveCount === 0
      ? (scope === 'today'
          ? 'digest_empty'
          : (tomorrow ? 'preview_empty_tomorrow' : 'preview_empty_nextday'))
      : (scope === 'today'
          ? 'digest_heading'
          : (tomorrow ? 'preview_heading_tomorrow' : 'preview_heading_nextday'))

    const groups: [string, LeaveRow[]][] = [
      [t(lang, 'digest_group_fullday'), fullDay],
      [t(lang, 'digest_group_morning'), morning],
      [t(lang, 'digest_group_afternoon'), afternoon],
      // 在家工作放最後，而且獨立成一段 —— 這些人有在工作，只是不在辦公室，
      // 跟上面三組「找不到人」的性質不同，混在一起會讓同事誤判。
      [t(lang, 'digest_group_wfh'), wfh],
    ]
    const blocks: unknown[] = [section(t(lang, headingKey, params))]
    for (const [label, rows] of groups) {
      if (rows.length === 0) continue   // 空的組別整段不顯示
      blocks.push(section(t(lang, 'digest_group_heading', { label, lines: rows.map(l => digestLine(l, lang)).join('\n') })))
    }
    blocks.push(...(await futureLeaveBlocks(db, lang, today)))
    blocks.push(contextLine(t(lang, scope === 'today' ? 'digest_footer' : 'preview_footer')))

    // 摘要文字是手機通知列上看到的那一行，週五那則不能寫「明天」
    const summaryKey: MsgKey = scope === 'today'
      ? 'digest_summary_text'
      : (tomorrow ? 'preview_summary_text' : 'preview_summary_text_nextday')

    // 只有在家工作、沒有人請假時，手機通知列那行也要跟著改口 ——
    // 寫「今日請假名單（共 0 筆）」既矛盾又沒資訊。
    const summaryText = leaveCount === 0
      ? t(lang, headingKey, params)
      : t(lang, summaryKey, { n: leaveCount })

    await postToChannel(
      requireEnv('SLACK_LEAVE_CHANNEL'),
      summaryText,
      blocks,
    )

    return json({ scope, date: target, count: leaveCount, wfh: wfh.length, posted: true })
  } catch (e) {
    return json({ error: (e as Error).message }, 500)
  }
})

// ===== 未來假期（2026-11） =====

const EN_MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
const monthName = (lang: Lang, m0: number) => (lang === 'en' ? EN_MONTHS[m0] : String(m0 + 1))

function addDays(date: string, n: number): string {
  const d = new Date(`${date}T00:00:00Z`)
  d.setUTCDate(d.getUTCDate() + n)
  return d.toISOString().slice(0, 10)
}

/** Slack 一個 section 最多 3000 字，人多的話分成好幾段 */
const SECTION_LIMIT = 2800

/**
 * 「未來假期（本月～3 個月後）」那一段：下個上班日的隔天起、到 3 個月後的月底之前開始的已核准假，
 * 不含 WFH，依開始日排序。沒有的話也顯示「目前沒有」，看得出這段有在運作。
 */
async function futureLeaveBlocks(db: ReturnType<typeof adminClient>, lang: Lang, today: string): Promise<unknown[]> {
  const from = addDays(nextWorkday(today), 1)
  const t0 = new Date(`${today}T00:00:00Z`)
  const last = new Date(Date.UTC(t0.getUTCFullYear(), t0.getUTCMonth() + 4, 0))   // 3 個月後的月底
  const to = last.toISOString().slice(0, 10)

  const { data, error } = await db
    .from('leave_requests')
    .select(LEAVE_SELECT)
    .eq('status', 'approved')
    .gte('start_date', from)
    .lte('start_date', to)
    .order('start_date')
  if (error) throw new Error(`讀取未來假期失敗：${error.message}`)

  const rows = ((data ?? []) as unknown as LeaveRow[])
    .filter(l => !l.leave_type?.is_wfh)
    .sort((a, b) => a.start_date.localeCompare(b.start_date)
      || (a.start_time ?? '').localeCompare(b.start_time ?? '')
      || (a.requester?.full_name ?? '').localeCompare(b.requester?.full_name ?? ''))
  const label = t(lang, 'future_label', { from: monthName(lang, t0.getUTCMonth()), to: monthName(lang, last.getUTCMonth()) })
  const lines = rows.length ? rows.map(l => announceLine(l, lang)) : [t(lang, 'future_empty')]

  const chunks: string[][] = [[]]
  let size = 0
  for (const line of lines) {
    if (size + line.length + 1 > SECTION_LIMIT && chunks[chunks.length - 1].length) { chunks.push([]); size = 0 }
    chunks[chunks.length - 1].push(line)
    size += line.length + 1
  }
  return chunks.map((c, i) => section(i === 0
    ? t(lang, 'digest_group_heading', { label, lines: c.join('\n') })
    : c.join('\n')))
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}
