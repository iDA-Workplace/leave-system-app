// 匿名意見箱：內容加密（2026-12 使用者選 A「系統加密」）。
//
// ⚠️ 跟 slack-interactions 一樣是自給自足的單一檔案（不 import _shared），可以整支貼進 Supabase 網頁編輯器。
// ⚠️ 部署時「Verify JWT」要關掉：網站投稿時刻意不帶登入身分（匿名），這支自己檢查身分。
//
// 為什麼要經過這支：意見內容加密後才存進資料庫，金鑰只放在 Edge Function 的設定（SUGGESTION_SECRET），
// 所以直接打開資料表、或用 SQL 撈，只會看到亂碼。要讀內容只能透過這支（老闆的收件匣、投稿人用代碼）。
// 有管理權限的人刻意寫程式還是能解開 —— 這是使用者知道並接受的（A 方案）。
// SUGGESTION_SECRET 不見或被改掉，之前的意見就再也打不開：一定要另外備份。
//
// 匿名：這支不記錄、也不 log 任何身分或內容。
//
// 呼叫方式（POST JSON）：
//   submit          { ticket, body }   網站投稿（不帶登入身分；用投稿券證明是同仁）→ { ok, suggestion_code }
//   view            { code }           用匿名代碼看自己的意見與回覆
//   followup        { code, body }     用匿名代碼補充
//   inbox                              老闆的收件匣（要老闆登入）；順便把還沒加密的舊資料加密
//   reply           { id, body }       老闆以 Minimon 的名義回覆（要老闆登入）
//   submit_trusted  { body }           Slack 投稿（只接受後台程式：slack-interactions）
//   upload          { data, ticket | code }  上傳一張 GIF（base64），加密後存起來 → { ok, ref: 'sg:<編號>' }
//                                      投稿人用還沒用掉的投稿券或匿名代碼證明身分；老闆用登入身分
//   media           { id, code? }      讀一張 GIF → { ok, data（base64） }；投稿人只能讀自己那則裡的 GIF，老闆都可以
//
// 內文裡的 GIF（2026-12）：自成一行寫成 `![](sg:<編號>)`。GIF 本身也用同一把金鑰加密，
// 存在 suggestion-media 儲存空間（只有後台讀得到）。上傳後沒有送出的 GIF，隔天自動清掉。

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2'

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
}
const MAX = 5000
const PREFIX = 'enc1:'
const MEDIA_MAX = 5 * 1024 * 1024    // 一張 GIF 最大 5MB
const MEDIA_PER_DAY = 200            // 一天最多上傳幾張（防止被灌爆；投稿人匿名，沒辦法按人算）
const BUCKET = 'suggestion-media'
const MEDIA_LINE = /^!\[\]\(sg:([0-9a-f-]{36})\)$/

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { ...CORS, 'Content-Type': 'application/json' } })
}

// ---- 加密（AES-GCM，256 位元金鑰） ----

let keyPromise: Promise<CryptoKey> | null = null
function key(): Promise<CryptoKey> {
  if (!keyPromise) {
    const raw = Deno.env.get('SUGGESTION_SECRET') ?? ''
    const bytes = Uint8Array.from(atob(raw.trim()), c => c.charCodeAt(0))
    if (bytes.length !== 32) throw new Error('SUGGESTION_SECRET 沒有設定，或長度不對（要 32 bytes 的 base64）')
    keyPromise = crypto.subtle.importKey('raw', bytes, 'AES-GCM', false, ['encrypt', 'decrypt'])
  }
  return keyPromise
}

function toB64(bytes: Uint8Array) {
  let s = ''
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  return btoa(s)
}

export async function encrypt(text: string): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await key(), new TextEncoder().encode(text)))
  const out = new Uint8Array(iv.length + ct.length)
  out.set(iv)
  out.set(ct, iv.length)
  return PREFIX + toB64(out)
}

/** 解密；加密功能上線前存的舊資料（沒有前綴）原樣回傳 */
export async function decrypt(stored: string): Promise<string> {
  if (!stored.startsWith(PREFIX)) return stored
  const all = Uint8Array.from(atob(stored.slice(PREFIX.length)), c => c.charCodeAt(0))
  const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: all.slice(0, 12) }, await key(), all.slice(12))
  return new TextDecoder().decode(plain)
}

/** 檔案（GIF）加密：前 12 bytes 是 IV，後面是密文 */
export async function encryptBytes(data: Uint8Array<ArrayBuffer>): Promise<Uint8Array> {
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await key(), data))
  const out = new Uint8Array(iv.length + ct.length)
  out.set(iv)
  out.set(ct, iv.length)
  return out
}

export async function decryptBytes(all: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: all.slice(0, 12) }, await key(), all.slice(12)))
}

/** 看檔案開頭確認真的是 GIF */
export function isGif(bytes: Uint8Array) {
  const sig = String.fromCharCode(...bytes.subarray(0, 6))
  return sig === 'GIF87a' || sig === 'GIF89a'
}

/** 文字裡的 GIF 編號 */
export function mediaIds(text: string): string[] {
  const ids: string[] = []
  for (const line of String(text ?? '').split('\n')) {
    const m = MEDIA_LINE.exec(line.trim())
    if (m) ids.push(m[1])
  }
  return ids
}

/** 送出成功後，把內文用到的 GIF 標成「有用到」，才不會被當成沒送出的清掉 */
async function attachMedia(db: any, body: string) {
  const ids = mediaIds(body)
  if (ids.length) await db.from('suggestion_media').update({ attached: true }).in('id', ids)
}

/** 意見箱只放上傳的 GIF：網路圖片的那一行拿掉（讀的人去抓外部圖片，對方就拿得到讀的人的 IP） */
function dropExternalMedia(text: string) {
  return text.split('\n').filter(l => !/^!\[\]\((?!sg:)\S+\)$/.test(l.trim())).join('\n')
}

async function sha256(text: string) {
  const d = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)))
  return [...d].map(b => b.toString(16).padStart(2, '0')).join('')
}

/** 第一次 → 占位並回 null；之前送過 → 回那次的匿名代碼（還在處理就等一下，最多約 2 秒） */
async function claimIdem(db: any, key: string): Promise<string | null> {
  for (let i = 0; i < 10; i++) {
    const { error } = await db.from('suggestion_submit_keys').insert({ key_hash: key })
    if (!error) return null
    const { data } = await db.from('suggestion_submit_keys').select('code_enc').eq('key_hash', key).maybeSingle()
    if (data?.code_enc) return await decrypt(data.code_enc)
    if (data) await new Promise(r => setTimeout(r, 250))
  }
  return null
}

function checkBody(body: unknown): string | null {
  const s = typeof body === 'string' ? dropExternalMedia(body).trim() : ''
  if (!s || s.length > MAX) return null
  return s
}

// ---- 身分 ----

/** 呼叫者是不是老闆（網站登入的人） */
async function callerIsBoss(db: any, req: Request): Promise<string | null> {
  const token = (req.headers.get('Authorization') ?? '').replace(/^Bearer\s+/i, '')
  if (!token) return null
  const { data } = await db.auth.getUser(token)
  if (!data?.user) return null
  const { data: u } = await db.from('users').select('id, role, is_active').eq('id', data.user.id).maybeSingle()
  return u && u.role === 'boss' && u.is_active !== false ? u.id : null
}

/** 後台程式（slack-interactions 用 service role 金鑰呼叫） */
function callerIsBackend(req: Request) {
  const token = (req.headers.get('Authorization') ?? '').replace(/^Bearer\s+/i, '')
  const service = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? ''
  return !!token && !!service && token === service
}

/** 有新意見或補充 → 請 send-slack-notification 私訊老闆（只會發還沒通知過的，不帶身分） */
function notifyBoss() {
  const url = Deno.env.get('SUPABASE_URL')
  const service = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')
  if (!url || !service) return
  const task = fetch(`${url}/functions/v1/send-slack-notification`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${service}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ type: 'suggestion_new', request_id: '-' }),
  }).catch(() => {})
  // deno-lint-ignore no-explicit-any
  const rt = (globalThis as any).EdgeRuntime
  if (rt?.waitUntil) rt.waitUntil(task)
}

async function decryptThread(view: any) {
  if (!view) return null
  const messages = []
  for (const m of view.messages ?? []) messages.push({ ...m, body: await decrypt(m.body) })
  return { ...view, messages }
}

// ---- 進入點 ----

Deno.serve(async req => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS })
  // 排程每 3 分鐘叫醒一次（2026-12）：Slack 送匿名意見時才不會逾時。什麼都不做
  if (new URL(req.url).searchParams.get('warmup')) return new Response('ok', { headers: CORS })
  try {
    const db = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!, { auth: { persistSession: false } })
    const p = await req.json().catch(() => ({}))
    await key()   // 金鑰沒設好就直接失敗，絕不存明文

    switch (p.action) {
      case 'submit': {
        const body = checkBody(p.body)
        if (!body) return json({ ok: false, code: p.body ? 'too_long' : 'empty' })
        const { data, error } = await db.rpc('suggestion_submit', { p_ticket: String(p.ticket ?? ''), p_body: await encrypt(body) })
        if (error) throw new Error(error.message)
        if (data?.ok) { await attachMedia(db, body); notifyBoss() }
        return json(data)
      }
      case 'submit_trusted': {
        if (!callerIsBackend(req)) return json({ ok: false, code: 'not_allowed' }, 403)
        const body = checkBody(p.body)
        if (!body) return json({ ok: false, code: p.body ? 'too_long' : 'empty' })
        // Slack 同一個表單按第二次（第一次逾時跳錯誤，但其實已經存好了）→ 回同一組代碼，不會多一則（2026-12）
        const key = typeof p.idem === 'string' && p.idem ? await sha256(`sg-idem:${p.idem}`) : null
        if (key) {
          const prev = await claimIdem(db, key)
          if (prev) return json({ ok: true, suggestion_code: prev })
        }
        const { data, error } = await db.rpc('suggestion_submit_trusted', { p_body: await encrypt(body) })
        if (error || !data?.ok) {
          if (key) await db.from('suggestion_submit_keys').delete().eq('key_hash', key)
          if (error) throw new Error(error.message)
          return json(data)
        }
        if (key) {
          await db.from('suggestion_submit_keys').update({ code_enc: await encrypt(data.suggestion_code) }).eq('key_hash', key)
          // 兩天以前的紀錄清掉（只留日期，不記任何人）
          await db.from('suggestion_submit_keys').delete().lt('created_on', new Date(Date.now() - 2 * 86400000).toISOString().slice(0, 10))
        }
        notifyBoss()
        return json(data)
      }
      case 'view': {
        const { data, error } = await db.rpc('suggestion_view', { p_code: String(p.code ?? '') })
        if (error) throw new Error(error.message)
        return json({ ok: true, view: await decryptThread(data) })
      }
      case 'followup': {
        const body = checkBody(p.body)
        if (!body) return json({ ok: false, code: p.body ? 'too_long' : 'empty' })
        const { data, error } = await db.rpc('suggestion_followup', { p_code: String(p.code ?? ''), p_body: await encrypt(body) })
        if (error) throw new Error(error.message)
        if (data?.ok) { await attachMedia(db, body); notifyBoss() }
        return json(data)
      }
      case 'inbox': {
        if (!(await callerIsBoss(db, req))) return json({ ok: false, code: 'not_allowed' }, 403)
        const [{ data: items, error: e1 }, { data: msgs, error: e2 }] = await Promise.all([
          db.from('suggestions').select('id, seq, status, created_on').order('seq', { ascending: false }),
          db.from('suggestion_messages').select('id, seq, suggestion_id, sender, body, created_on').order('seq'),
        ])
        if (e1 || e2) throw new Error((e1 || e2)!.message)
        const messages = []
        for (const m of msgs ?? []) {
          // 加密功能上線前存的明文：這次順便加密存回去
          if (!m.body.startsWith(PREFIX)) await db.from('suggestion_messages').update({ body: await encrypt(m.body) }).eq('id', m.id)
          messages.push({ ...m, body: await decrypt(m.body) })
        }
        return json({ ok: true, items: items ?? [], messages })
      }
      case 'reply': {
        if (!(await callerIsBoss(db, req))) return json({ ok: false, code: 'not_allowed' }, 403)
        const body = checkBody(p.body)
        if (!body) return json({ ok: false, code: p.body ? 'too_long' : 'empty' })
        const { data: s } = await db.from('suggestions').select('id').eq('id', String(p.id ?? '')).maybeSingle()
        if (!s) return json({ ok: false, code: 'not_found' })
        const { error } = await db.from('suggestion_messages')
          .insert({ suggestion_id: s.id, sender: 'minimon', body: await encrypt(body), notified: true })
        if (error) throw new Error(error.message)
        await attachMedia(db, body)
        return json({ ok: true })
      }
      case 'upload': {
        // 身分：還沒用掉的投稿券（寫新意見）、匿名代碼（補充）、或老闆登入（回覆）
        let allowed = false
        if (p.ticket) {
          const { data } = await db.rpc('suggestion_ticket_valid', { p_ticket: String(p.ticket) })
          allowed = data === true
        } else if (p.code) {
          const { data } = await db.rpc('suggestion_view', { p_code: String(p.code) })
          allowed = !!data
        } else {
          allowed = !!(await callerIsBoss(db, req))
        }
        if (!allowed) return json({ ok: false, code: 'not_allowed' }, 403)

        let bytes: Uint8Array<ArrayBuffer>
        try { bytes = Uint8Array.from(atob(String(p.data ?? '')), c => c.charCodeAt(0)) } catch { return json({ ok: false, code: 'not_gif' }) }
        if (!bytes.length) return json({ ok: false, code: 'empty' })
        if (bytes.length > MEDIA_MAX) return json({ ok: false, code: 'too_big' })
        if (!isGif(bytes)) return json({ ok: false, code: 'not_gif' })

        // 先清掉前幾天上傳了卻沒送出的 GIF
        const { data: stale } = await db.rpc('suggestion_media_cleanup')
        const stalePaths = ((stale ?? []) as string[]).map(id => `${id}.bin`)
        if (stalePaths.length) await db.storage.from(BUCKET).remove(stalePaths)

        const { data: row, error: e1 } = await db.rpc('suggestion_media_create', { p_limit: MEDIA_PER_DAY })
        if (e1) throw new Error(e1.message)
        if (!row) return json({ ok: false, code: 'too_many' })
        const { error: e2 } = await db.storage.from(BUCKET)
          .upload(`${row}.bin`, new Blob([(await encryptBytes(bytes)) as BlobPart], { type: 'application/octet-stream' }), { contentType: 'application/octet-stream' })
        if (e2) {
          await db.from('suggestion_media').delete().eq('id', row)
          throw new Error(e2.message)
        }
        return json({ ok: true, ref: `sg:${row}` })
      }
      case 'media': {
        const id = String(p.id ?? '')
        if (!/^[0-9a-f-]{36}$/.test(id)) return json({ ok: false, code: 'not_found' })
        // 投稿人：這張 GIF 一定要出現在自己那則意見裡；老闆：都可以看
        let allowed = false
        if (p.code) {
          const { data } = await db.rpc('suggestion_view', { p_code: String(p.code) })
          if (data) {
            for (const m of (data.messages ?? []) as { body: string }[]) {
              if (mediaIds(await decrypt(m.body)).includes(id)) { allowed = true; break }
            }
          }
        } else {
          allowed = !!(await callerIsBoss(db, req))
        }
        if (!allowed) return json({ ok: false, code: 'not_allowed' }, 403)
        const { data: file, error } = await db.storage.from(BUCKET).download(`${id}.bin`)
        if (error || !file) return json({ ok: false, code: 'not_found' })
        return json({ ok: true, type: 'image/gif', data: toB64(await decryptBytes(new Uint8Array(await file.arrayBuffer()))) })
      }
      default:
        return json({ ok: false, code: 'unknown_action' }, 400)
    }
  } catch (e) {
    // 只回錯誤訊息，不 log 內容
    return json({ ok: false, code: 'error', message: (e as Error).message }, 500)
  }
})
