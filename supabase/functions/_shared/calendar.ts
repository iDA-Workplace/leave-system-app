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

export interface CalendarLeave {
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

export function isAllDay(l: CalendarLeave) {
  return l.end_date > l.start_date || (l.hours ?? CAL_FULL_DAY) >= CAL_FULL_DAY || !l.start_time || !l.end_time
}

/** 行事曆標題 */
export function calendarSummary(l: CalendarLeave): string {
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

export interface IcsInput {
  method: 'REQUEST' | 'CANCEL'
  uid: string
  sequence: number
  leave: CalendarLeave
  organizer: string
  attendee: string
  now?: Date
}

export function buildIcs(p: IcsInput): string {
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
export function buildMessage(p: { from: string; fromName: string; to: string; subject: string; text: string; ics: string; method: 'REQUEST' | 'CANCEL'; now?: Date }) {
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

export interface SmtpConfig { host: string; port: number; user: string; pass: string }
type CalConn = { read(p: Uint8Array): Promise<number | null>; write(p: Uint8Array): Promise<number>; close(): void }

/** 從環境變數讀寄信設定；少了任何一個就回傳 null（不寄） */
export function smtpConfig(): SmtpConfig | null {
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
export function smtpCaCerts(raw = Deno.env.get('SMTP_CA_CERT') ?? ''): string[] {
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
export function setSmtpConnect(fn: typeof smtpConnect) { smtpConnect = fn }

export async function sendMail(cfg: SmtpConfig, from: string, to: string, message: string, connect = smtpConnect) {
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
