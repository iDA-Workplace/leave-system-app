/**
 * 開放請假的第一天（2026-11 使用者決定）。
 *
 * 請假紀錄要以「整個年度」統計，系統從 2027 年度正式啟用：開始日期在這之前的假，
 * 不管是同仁自己請、HR 代登記或 HR 改日期，一律不能送出（2026 年的假之後也不能補請）。
 * 資料庫也會擋（migration 20261120_leave_from_2027.sql），這裡是先給清楚的訊息。
 * 改這個日期的話，那支 migration 與 slack-interactions 的 LEAVE_OPEN_FROM 也要一起改。
 */
export const LEAVE_OPEN_FROM = '2027-01-01'

/** 這個開始日期能不能請（日期字串 YYYY-MM-DD）。 */
export function isBeforeLeaveOpen(startDate) {
  return !!startDate && startDate < LEAVE_OPEN_FROM
}

/**
 * 資料庫擋下「同一段時間已經有假單」時的訊息（2026-12，leave_requests_no_overlap）。
 * 資料庫回 'leave_overlap:2027/01/04~2027/01/06'；其他錯誤照原本的訊息顯示。
 */
export function leaveErrorMessage(t, message, fallbackKey) {
  const m = /leave_overlap:([0-9/]+)~([0-9/]+)/.exec(message || '')
  if (m) return t('leave_err_overlap', { range: m[1] === m[2] ? m[1] : `${m[1]}～${m[2]}` })
  return t(fallbackKey, { msg: message })
}

/**
 * 假期餘額算哪一年（2026-12 使用者決定）：系統從 2027/1/1 才開放請假，大家在 2026 年底就在請 2027 年的假，
 * 所以 2027 年以前一律看 2027 年；之後就是今年。資料庫的 annual_leave_summary 也用同一個規則（leave_balance_date()）。
 */
export function balanceYear() {
  return Math.max(new Date().getFullYear(), Number(LEAVE_OPEN_FROM.slice(0, 4)))
}
