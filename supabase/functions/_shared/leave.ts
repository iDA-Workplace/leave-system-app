// 請假相關的共用工具：台北時區換算、假單文字描述。
// 兩支 function（事件通知、每日彙整）都要用，所以放這裡，
// 免得「幾點算今天」這種事在兩邊各寫一次然後慢慢長歪。

// 用 esm.sh 而不是 jsr:，因為前者在所有版本的 Supabase Edge Runtime 上都能跑；
// jsr: 只有比較新的 runtime 支援，而這個專案的 runtime 版本無從確認。
import { createClient, type SupabaseClient } from 'https://esm.sh/@supabase/supabase-js@2'
import { normalizeLang, t, weekdayKey, type Lang } from './i18n.ts'

/**
 * 台灣沒有日光節約時間，全年固定 UTC+8，所以直接用固定位移就夠，
 * 不需要拉完整的時區資料庫進來。
 */
const TAIPEI_OFFSET_MS = 8 * 60 * 60 * 1000

/** 每日彙整發送的時間（台北時間，24 小時制）。 */
export const DIGEST_HOUR = 9

/** 現在時刻，但各欄位（getUTCHours 等）讀出來會是台北的牆上時間。 */
export function taipeiNow(): Date {
  return new Date(Date.now() + TAIPEI_OFFSET_MS)
}

/** 台北的今天，格式 YYYY-MM-DD。 */
export function taipeiToday(): string {
  return taipeiNow().toISOString().slice(0, 10)
}

// ── 國定假日（2026-11）────────────────────────────────────────────
// 公司不補班：上班日 = 週一～週五，而且不在 holidays 資料表裡（is_holiday = true）。
// 每支 function 開始處理前先 await loadHolidays(db)，之後 countWorkdays / nextWorkday /
// isWorkday 都是同步的。holidays 一年十幾筆，整份讀進來就好。讀失敗就當作沒有假日
// （只扣週末），不讓整個通知因此發不出去。
let HOLIDAYS = new Set<string>()

export async function loadHolidays(db: SupabaseClient): Promise<void> {
  const { data, error } = await db.from('holidays').select('date').eq('is_holiday', true)
  if (error) { console.error('讀取國定假日失敗：', error.message); return }
  HOLIDAYS = new Set((data ?? []).map((r: { date: string }) => r.date))
}

/** 這一天要不要上班（YYYY-MM-DD） */
export function isWorkday(date: string): boolean {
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
export function nextWorkday(fromDate: string): string {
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
export function adminClient(): SupabaseClient {
  return createClient(
    Deno.env.get('SUPABASE_URL')!,
    Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!,
    { auth: { persistSession: false } },
  )
}

// language 一併帶出來：通知要用「收件人自己」的語言，不是觸發動作那個人的。
export const LEAVE_SELECT = `
  id, created_at, start_date, end_date, start_time, end_time, hours, reason, status, flow_id, current_step, proxy_status, proxy_comment,
  registered_by, ack_deadline, acknowledged_at, auto_acknowledged, disputed_at, dispute_reason,
  requester:users!leave_requests_requester_id_fkey(id, full_name, department, slack_user_id, language),
  proxy:users!leave_requests_proxy_user_id_fkey(id, full_name, slack_user_id, language),
  leave_type:leave_types(name, name_en, is_wfh)
`

export interface LeaveRow {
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
export interface Recipient {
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
export function countWorkdays(startDate: string, endDate: string): number {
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

export function isMultiDay(l: LeaveRow): boolean {
  return !!l.end_date && l.end_date > l.start_date
}

/** 全天＝多日連假，或單日請滿 8 小時。 */
export function isFullDay(l: LeaveRow): boolean {
  return isMultiDay(l) || (l.hours ?? FULL_DAY_HOURS) >= FULL_DAY_HOURS
}

const shortDate = (d: string) => `${Number(d.slice(5, 7))}/${Number(d.slice(8, 10))}`
const hhmm = (time: string) => time.slice(0, 5)

/** 假別名稱：跟網頁版的 leaveTypeName() 同一套規則 —— 英文模式沒填 name_en 就沿用中文名。 */
export function leaveTypeName(l: LeaveRow, lang: Lang): string {
  if (!l.leave_type) return t(lang, 'leave_fallback_type')
  if (lang === 'en' && l.leave_type.name_en) return l.leave_type.name_en
  return l.leave_type.name || t(lang, 'leave_fallback_type')
}

/** 「8/17」或「8/17 ~ 8/19」 */
export function dateLabel(l: LeaveRow): string {
  return isMultiDay(l) ? `${shortDate(l.start_date)} ~ ${shortDate(l.end_date)}` : shortDate(l.start_date)
}

/** 「08:30-17:30」；多日假沒有時間意義，寫「整日」。 */
export function timeLabel(l: LeaveRow, lang: Lang): string {
  if (isMultiDay(l)) return t(lang, 'all_day')
  if (l.start_time && l.end_time) return `${hhmm(l.start_time)}-${hhmm(l.end_time)}`
  return t(lang, 'all_day')
}

/** 連續一天以上一律用天數表示，單日才用小時。 */
export function durationLabel(l: LeaveRow, lang: Lang): string {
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
export function proxyDetailLines(l: LeaveRow, lang: Lang, extra: string[] = []): string {
  return [
    t(lang, 'detail_requester', { name: l.requester?.full_name ?? '—' }),
    t(lang, 'detail_type', { type: leaveTypeName(l, lang) }),
    t(lang, 'detail_date', { date: dateLabel(l) }),
    t(lang, 'detail_time', { time: timeLabel(l, lang) }),
    t(lang, 'detail_hours', { duration: durationLabel(l, lang) }),
    ...extra,
  ].join('\n')
}

export function leaveDetailLines(l: LeaveRow, lang: Lang, extra: string[] = []): string {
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
export function digestLine(l: LeaveRow, lang: Lang, { markFullDay = false } = {}): string {
  // 請假人後面加上職務代理人（2026-11 使用者要求；HR 代登沒填代理人的就不加）
  const name = (l.requester?.full_name ?? t(lang, 'unknown_person'))
    + (l.proxy?.full_name ? t(lang, 'digest_proxy_suffix', { name: l.proxy.full_name }) : '')
  const type = leaveTypeName(l, lang)
  if (isMultiDay(l)) return `• ${name}　${type}（${t(lang, 'multiday_range', { range: dateLabel(l) })}）`
  if (isFullDay(l)) return `• ${name}　${type}${markFullDay ? t(lang, 'full_day_marker') : ''}`
  return `• ${name}　${type}　${timeLabel(l, lang)}`
}

/** 「1/12（一）」／「Mon 1/12」 */
export function dayLabel(date: string, lang: Lang): string {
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
export function announceLine(l: LeaveRow, lang: Lang): string {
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
export function groupBySlot(leaves: LeaveRow[]) {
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
export async function currentApprovers(db: SupabaseClient, leave: LeaveRow): Promise<Recipient[]> {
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
export async function notificationTargetRecipients(db: SupabaseClient): Promise<Recipient[]> {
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
export function toRecipients(rows: (RecipientRow | null | undefined)[]): Recipient[] {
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
