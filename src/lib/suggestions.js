import { createClient } from '@supabase/supabase-js'
import { supabase } from './supabase'

/**
 * 匿名意見箱（2026-12）。做法見 migration 20261204_suggestion_box.sql。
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

async function takeTicket() {
  let list = readList(TICKETS_KEY)
  // 一次投很多則、券用完了：這時才當場補（張數不限）
  if (list.length === 0) { await refillSuggestionTickets(); list = readList(TICKETS_KEY) }
  const [ticket, ...rest] = list
  writeList(TICKETS_KEY, rest)
  return ticket || null
}

/** 通知老闆（後台只會發「還沒通知過」的，不帶任何身分） */
function pingBoss() {
  anonClient.functions.invoke('send-slack-notification', { body: { type: 'suggestion_new', request_id: '-' } }).catch(() => {})
}

/** 投稿。成功回傳匿名代碼 */
export async function submitSuggestion(body) {
  for (let attempt = 0; attempt < 2; attempt++) {
    const ticket = await takeTicket()
    if (!ticket) throw new Error('no_ticket')
    const { data, error } = await anonClient.rpc('suggestion_submit', { p_ticket: ticket, p_body: body })
    if (error) throw new Error(error.message)
    if (data?.ok) {
      rememberCode(data.suggestion_code)
      pingBoss()
      return data.suggestion_code
    }
    if (data?.code !== 'invalid_ticket') throw new Error(data?.code || 'failed')
    // 券過期（30 天）或在別的分頁用掉了：換一張再試一次
  }
  throw new Error('no_ticket')
}

export async function viewSuggestion(code) {
  const { data, error } = await anonClient.rpc('suggestion_view', { p_code: code })
  if (error) throw new Error(error.message)
  return data || null
}

export async function followUpSuggestion(code, body) {
  const { data, error } = await anonClient.rpc('suggestion_followup', { p_code: code, p_body: body })
  if (error) throw new Error(error.message)
  if (!data?.ok) throw new Error(data?.code || 'failed')
  pingBoss()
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
  const [{ data: items }, { data: messages }] = await Promise.all([
    supabase.from('suggestions').select('id, seq, status, created_on').order('seq', { ascending: false }),
    supabase.from('suggestion_messages').select('id, seq, suggestion_id, sender, body, created_on').order('seq'),
  ])
  const bySuggestion = {}
  for (const m of messages || []) (bySuggestion[m.suggestion_id] ||= []).push(m)
  return (items || []).map(s => ({ ...s, messages: bySuggestion[s.id] || [] }))
}

export async function replyAsMinimon(id, body) {
  const { data, error } = await supabase.rpc('suggestion_reply', { p_id: id, p_body: body })
  if (error) throw new Error(error.message)
  if (!data?.ok) throw new Error(data?.code || 'failed')
}

export async function setSuggestionStatus(id, status) {
  const { data, error } = await supabase.rpc('suggestion_set_status', { p_id: id, p_status: status })
  if (error) throw new Error(error.message)
  if (!data?.ok) throw new Error(data?.code || 'failed')
}
