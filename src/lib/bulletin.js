import { supabase } from './supabase'

/**
 * 首頁公告欄（2026-12）。
 *
 * 規則（誰能發、誰看得到）在資料庫（migration 20261203_bulletin_board.sql）；
 * 群組訊息、App 推播由 send-slack-notification 發（type: bulletin_published / bulletin_delete）。
 */

export const BULLETIN_CATEGORIES = ['policy', 'update', 'event', 'other']
export const BULLETIN_MAX_FILE = 10 * 1024 * 1024
export const BULLETIN_EVENT = 'bulletin-changed'

const POST_SELECT = `
  id, category, title, title_en, body, body_en, items, cover_path, attachments, link_url, link_label, link_label_en, event_at, event_end_at, location,
  pinned, expires_at, published_at, updated_at, created_by, seed_key, slack_ts, slack_target, mention_mode, mention_user_ids,
  author:users!bulletin_posts_created_by_fkey(full_name)
`

/** 管理員、HR、老闆可以發公告 —— 跟資料庫的 is_bulletin_editor() 同一個判斷 */
export function isBulletinEditor(userProfile) {
  return !!userProfile && userProfile.is_active !== false
    && !!(userProfile.is_admin || userProfile.is_finance || userProfile.role === 'boss')
}

export function isExpired(post, now = new Date()) {
  return !!post?.expires_at && new Date(post.expires_at) <= now
}

/** 所有公告（含已到期的）＋我讀過哪些 */
export async function fetchBulletin(userId) {
  const [{ data: posts }, { data: reads }] = await Promise.all([
    supabase.from('bulletin_posts').select(POST_SELECT).order('published_at', { ascending: false }),
    supabase.from('bulletin_reads').select('post_id').eq('user_id', userId),
  ])
  return { posts: posts || [], readIds: new Set((reads || []).map(r => r.post_id)) }
}

export async function fetchUnreadBulletinCount() {
  const { data, error } = await supabase.rpc('my_unread_bulletin_count')
  return error ? 0 : (data || 0)
}

export function notifyBulletinChanged() {
  window.dispatchEvent(new CustomEvent(BULLETIN_EVENT))
}

export async function markBulletinRead(postId, userId) {
  const { error } = await supabase.from('bulletin_reads').upsert({ post_id: postId, user_id: userId }, { onConflict: 'post_id,user_id', ignoreDuplicates: true })
  if (!error) notifyBulletinChanged()
}

/** 不公開的檔案：要看的時候才拿一個 5 分鐘有效的連結 */
export async function bulletinFileUrl(path, seconds = 300) {
  if (!path) return null
  const { data } = await supabase.storage.from('bulletin').createSignedUrl(path, seconds)
  return data?.signedUrl || null
}

/** 內文裡上傳的圖片（bulletin:<路徑>）→ 1 小時有效的連結 */
export const resolveBulletinRef = ref => (ref.startsWith('bulletin:') ? bulletinFileUrl(ref.slice(9), 3600) : null)

export async function uploadBulletinFile(postId, file) {
  const safe = file.name.replace(/[^\w.-]+/g, '_').slice(-80) || 'file'
  const path = `${postId}/${Date.now()}-${safe}`
  const { error } = await supabase.storage.from('bulletin').upload(path, file, { contentType: file.type || undefined })
  if (error) throw new Error(error.message)
  return { path, name: file.name, size: file.size, type: file.type || '' }
}

export async function removeBulletinFiles(paths) {
  const list = paths.filter(Boolean)
  if (list.length) await supabase.storage.from('bulletin').remove(list)
}

/**
 * 系統更新公告是開發者用 SQL 新增的（seed_key 有值），資料庫沒辦法自己發 Slack。
 * 所以第一個打開公告欄的人，會順便請後台把「還沒發過、7 天內」的系統更新發到群組＋推播。
 * 後台會先占位，很多人同時打開也只會發一次。
 */
export function announcePendingUpdates(posts) {
  const since = Date.now() - 7 * 86400000
  for (const p of posts) {
    if (p.seed_key && !p.slack_ts && new Date(p.published_at).getTime() >= since) announceBulletin(p.id)
  }
}

/** 發布或修改之後：群組訊息、推播交給後台（第一次發，之後只改寫群組那則） */
export function announceBulletin(postId) {
  return supabase.functions.invoke('send-slack-notification', { body: { type: 'bulletin_published', request_id: postId } })
    .catch(() => {})
}

/** 刪除：後台會確認是管理員／HR／老闆，收回群組訊息、刪掉檔案與公告 */
export async function deleteBulletin(postId) {
  const { data, error } = await supabase.functions.invoke('send-slack-notification', { body: { type: 'bulletin_delete', request_id: postId } })
  if (error || data?.error) throw new Error(data?.error || error?.message || 'delete failed')
  notifyBulletinChanged()
}

/** 連結按鈕上的字：發公告的人自己填的（英文介面有英文就用英文）；舊公告沒填就是「開啟連結」 */
export function linkLabel(post, lang, t) {
  return (lang === 'en' && post.link_label_en) || post.link_label || t('bulletin_open_link')
}

/** 顯示用：英文介面有英文就用英文 */
export function postTitle(post, lang) {
  return (lang === 'en' && post.title_en) || post.title
}
export function postBody(post, lang) {
  return (lang === 'en' && post.body_en) || post.body || ''
}

/** 「12/03（三）」／「Wed 12/3」 */
export function shortDate(iso, lang) {
  const d = new Date(iso)
  const m = d.getMonth() + 1
  const day = d.getDate()
  if (lang === 'en') return `${d.toLocaleDateString('en-US', { weekday: 'short' })} ${m}/${day}`
  return `${m}/${day}（${'日一二三四五六'[d.getDay()]}）`
}
const hhmm = d => `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
export function shortDateTime(iso, lang) {
  return `${shortDate(iso, lang)} ${hhmm(new Date(iso))}`
}

/** 活動時間：「12/26（五） 18:00–21:00」；跨天寫出兩個日期；沒有結束時間就只有開始 */
export function eventRange(start, end, lang) {
  if (!end) return shortDateTime(start, lang)
  const s = new Date(start)
  const e = new Date(end)
  return s.toDateString() === e.toDateString()
    ? `${shortDateTime(start, lang)}–${hhmm(e)}`
    : `${shortDateTime(start, lang)} – ${shortDateTime(end, lang)}`
}

/** 內文的網址變成可以點的連結（其餘照原樣，換行保留） */
export function linkify(text) {
  const parts = String(text || '').split(/(https?:\/\/[^\s]+)/g)
  return parts.map((p, i) => (i % 2 === 1 ? { url: p } : { text: p }))
}

// ---- 公告的提醒（2026-12）：資料庫規則見 migration 20261210_bulletin_reminders.sql ----

const REMINDER_SELECT = 'id, post_id, send_at, note, reply_in_thread, also_channel, status, version, preview_ref, sent_at, confirmed_at'

export async function fetchReminders(postId) {
  const { data } = await supabase.from('bulletin_reminders').select(REMINDER_SELECT).eq('post_id', postId).order('send_at')
  return data || []
}

/** 已經發出（或正在發）的提醒不能改、不能刪 */
export const reminderLocked = r => r?.status === 'sent' || r?.status === 'sending'

/**
 * 存提醒：list 是畫面上的（{ id?, send_at, note, reply_in_thread, also_channel }），original 是打開時讀到的。
 * 拿掉的刪掉、新的新增、改過的更新（資料庫會把改過的放回「等預覽」，要重新確認）。
 */
export async function saveReminders(postId, list, original) {
  const keep = new Set(list.filter(r => r.id).map(r => r.id))
  const gone = original.filter(r => !keep.has(r.id) && !reminderLocked(r)).map(r => r.id)
  if (gone.length) {
    const { error } = await supabase.from('bulletin_reminders').delete().in('id', gone)
    if (error) throw new Error(error.message)
  }
  for (const r of list) {
    const row = { send_at: r.send_at, note: r.note || '', reply_in_thread: !!r.reply_in_thread, also_channel: !!r.reply_in_thread && !!r.also_channel }
    if (!r.id) {
      const { error } = await supabase.from('bulletin_reminders').insert({ ...row, post_id: postId })
      if (error) throw new Error(error.message)
      continue
    }
    const before = original.find(o => o.id === r.id)
    if (!before || reminderLocked(before)) continue
    const changed = new Date(before.send_at).getTime() !== new Date(row.send_at).getTime() || before.note !== row.note
      || before.reply_in_thread !== row.reply_in_thread || before.also_channel !== row.also_channel
    if (!changed) continue
    const { error } = await supabase.from('bulletin_reminders').update(row).eq('id', r.id)
    if (error) throw new Error(error.message)
  }
}

/** 請後台馬上看一次（前一天 09:00 已經過了的提醒，存好就私訊預覽） */
export function processReminders(postId) {
  return supabase.functions.invoke('send-slack-notification', { body: { type: 'bulletin_reminders', request_id: postId } })
    .catch(() => {})
}

/** 預覽的時間：發送日的前一天 09:00 */
export function reminderPreviewAt(sendAt) {
  const d = new Date(sendAt)
  d.setDate(d.getDate() - 1)
  d.setHours(9, 0, 0, 0)
  return d
}
