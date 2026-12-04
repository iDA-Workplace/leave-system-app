import { createClient } from '@supabase/supabase-js'
import { supabase } from './supabase'

/**
 * 匿名意見箱（2026-12）。做法見 migration 20261204_suggestion_box.sql、20261207_suggestion_encryption.sql。
 *
 * 內容加密（2026-12 使用者選 A）：投稿、查看、補充、老闆的收件匣與回覆，全部經過 suggestion-box
 * 這支 Edge Function（它持有金鑰，加密後才存、讀的時候才解開）。網站不直接碰資料表的內容。
 *
 * 匿名的關鍵：
 *   · 投稿、用代碼查看、補充，都用「不帶登入身分」的連線（anonClient）送出 ——
 *     平常的 supabase 連線會自動附上登入的人，那樣伺服器的紀錄就對得上是誰
 *   · 投稿券由登入的連線在背景拿（打開網站、切回網站時補到 TICKET_STOCK 張），
 *     資料庫不記錄哪張券給了誰。投稿時交出一張券，證明是公司同仁
 *   · 匿名代碼存在這台裝置的瀏覽器裡（方便下次直接看到回覆），可以自己移除
 */

export const SUGGESTION_MAX = 5000
const TICKET_STOCK = 5
const TICKETS_KEY = 'ida-suggestion-tickets'
const CODES_KEY = 'ida-suggestion-codes'

const anonClient = createClient(import.meta.env.VITE_SUPABASE_URL, import.meta.env.VITE_SUPABASE_ANON_KEY, {
  auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false, storageKey: 'ida-suggestion-anon' },
})

function readList(key) {
  try {
    const v = JSON.parse(localStorage.getItem(key) || '[]')
    return Array.isArray(v) ? v : []
  } catch { return [] }
}
function writeList(key, list) {
  try { localStorage.setItem(key, JSON.stringify(list)) } catch { /* 無痕模式之類的存不了就算了 */ }
}

/** 背景補券：手上不到 TICKET_STOCK 張就補滿。打開網站、切回網站時呼叫，跟有沒有投稿無關 */
export async function refillSuggestionTickets() {
  const have = readList(TICKETS_KEY)
  if (have.length >= TICKET_STOCK) return
  const { data, error } = await supabase.rpc('issue_suggestion_tickets', { p_n: TICKET_STOCK - have.length })
  if (!error && Array.isArray(data)) writeList(TICKETS_KEY, [...readList(TICKETS_KEY), ...data])
}

/** 看一張券但不用掉（上傳 GIF 時證明是同仁；投稿時才交出去） */
async function peekTicket() {
  let list = readList(TICKETS_KEY)
  if (list.length === 0) { await refillSuggestionTickets(); list = readList(TICKETS_KEY) }
  return list[0] || null
}

async function takeTicket() {
  let list = readList(TICKETS_KEY)
  // 一次投很多則、券用完了：這時才當場補（張數不限）
  if (list.length === 0) { await refillSuggestionTickets(); list = readList(TICKETS_KEY) }
  const [ticket, ...rest] = list
  writeList(TICKETS_KEY, rest)
  return ticket || null
}

/** 不帶登入身分呼叫 suggestion-box（投稿、用代碼查看、補充）。通知老闆由那支自己處理 */
async function callAnon(payload) {
  const { data, error } = await anonClient.functions.invoke('suggestion-box', { body: payload })
  if (error) throw new Error(error.message)
  return data
}

/** 用登入身分呼叫（老闆的收件匣、回覆） */
async function callAsMe(payload) {
  const { data, error } = await supabase.functions.invoke('suggestion-box', { body: payload })
  if (error) throw new Error(error.message)
  if (!data?.ok) throw new Error(data?.code || 'failed')
  return data
}

/** 投稿。成功回傳匿名代碼 */
export async function submitSuggestion(body) {
  for (let attempt = 0; attempt < 2; attempt++) {
    const ticket = await takeTicket()
    if (!ticket) throw new Error('no_ticket')
    const data = await callAnon({ action: 'submit', ticket, body })
    if (data?.ok) {
      rememberCode(data.suggestion_code)
      return data.suggestion_code
    }
    if (data?.code !== 'invalid_ticket') throw new Error(data?.code || 'failed')
    // 券過期（30 天）或在別的分頁用掉了：換一張再試一次
  }
  throw new Error('no_ticket')
}

export async function viewSuggestion(code) {
  const data = await callAnon({ action: 'view', code })
  if (!data?.ok) throw new Error(data?.code || 'failed')
  return data.view || null
}

export async function followUpSuggestion(code, body) {
  const data = await callAnon({ action: 'followup', code, body })
  if (!data?.ok) throw new Error(data?.code || 'failed')
}

/** 這台裝置記得的匿名代碼 */
export function savedCodes() {
  return readList(CODES_KEY)
}
export function rememberCode(code) {
  const list = readList(CODES_KEY).filter(c => c !== code)
  writeList(CODES_KEY, [code, ...list])
}
export function forgetCode(code) {
  writeList(CODES_KEY, readList(CODES_KEY).filter(c => c !== code))
}

// ---- 老闆 ----

export async function fetchInbox() {
  const { items, messages } = await callAsMe({ action: 'inbox' })
  const bySuggestion = {}
  for (const m of messages || []) (bySuggestion[m.suggestion_id] ||= []).push(m)
  return (items || []).map(s => ({ ...s, messages: bySuggestion[s.id] || [] }))
}

export async function replyAsMinimon(id, body) {
  await callAsMe({ action: 'reply', id, body })
}

export async function setSuggestionStatus(id, status) {
  const { data, error } = await supabase.rpc('suggestion_set_status', { p_id: id, p_status: status })
  if (error) throw new Error(error.message)
  if (!data?.ok) throw new Error(data?.code || 'failed')
}

// ---- 文字裡的 GIF（2026-12）：加密存起來，只能透過 suggestion-box 讀 ----

export const SUGGESTION_GIF_MAX = 5 * 1024 * 1024

/** 已經拿到的 GIF（sg:<編號> → 瀏覽器內的網址）。自己剛上傳的直接用本機檔案，不用再下載 */
const gifCache = new Map()

function fileToBase64(file) {
  return new Promise((resolve, reject) => {
    const r = new FileReader()
    r.onload = () => resolve(String(r.result).replace(/^data:[^,]*,/, ''))
    r.onerror = () => reject(new Error('read_failed'))
    r.readAsDataURL(file)
  })
}

/**
 * 上傳一張 GIF，回傳 'sg:<編號>'。
 *   as: 'write'（寫新意見：用投稿券）、'followup'（補充：用匿名代碼，帶 code）、'boss'（老闆回覆：登入身分）
 */
export async function uploadSuggestionGif(file, { as, code } = {}) {
  const data = await fileToBase64(file)
  let res
  if (as === 'boss') {
    res = await callAsMe({ action: 'upload', data })
  } else {
    const proof = as === 'followup' ? { code } : { ticket: await peekTicket() }
    if (!proof.code && !proof.ticket) throw new Error('no_ticket')
    res = await callAnon({ action: 'upload', data, ...proof })
    if (!res?.ok) throw new Error(res?.code || 'failed')
  }
  gifCache.set(res.ref, URL.createObjectURL(file))
  return res.ref
}

/** sg:<編號> → 可以顯示的網址。投稿人帶自己的代碼；老闆不用帶 */
export async function suggestionGifUrl(ref, { code } = {}) {
  if (!ref.startsWith('sg:')) return null
  if (gifCache.has(ref)) return gifCache.get(ref)
  const payload = { action: 'media', id: ref.slice(3), ...(code ? { code } : {}) }
  const res = code ? await callAnon(payload) : await callAsMe(payload)
  if (!res?.ok) return null
  const bytes = Uint8Array.from(atob(res.data), c => c.charCodeAt(0))
  const url = URL.createObjectURL(new Blob([bytes], { type: res.type || 'image/gif' }))
  gifCache.set(ref, url)
  return url
}
