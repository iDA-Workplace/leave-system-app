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
  id, category, title, title_en, body, body_en, items, cover_path, attachments, link_url, event_at,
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
export function shortDateTime(iso, lang) {
  const d = new Date(iso)
  const hm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
  return `${shortDate(iso, lang)} ${hm}`
}

/** 內文的網址變成可以點的連結（其餘照原樣，換行保留） */
export function linkify(text) {
  const parts = String(text || '').split(/(https?:\/\/[^\s]+)/g)
  return parts.map((p, i) => (i % 2 === 1 ? { url: p } : { text: p }))
}
