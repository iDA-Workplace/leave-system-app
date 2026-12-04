/**
 * 文字裡夾 GIF／圖片（2026-12 使用者決定：公告、意見箱、考核的自評與評語）。
 *
 * 存法：圖片單獨佔一行，寫成 `![](<來源>)`，其他行照舊是文字。來源有三種：
 *   https://…              網路上的 GIF（例如從 GIPHY 複製的網址）
 *   bulletin:<路徑>         公告上傳的圖片（bulletin 儲存空間）
 *   rv:<路徑>               考核上傳的 GIF（review-media 儲存空間）
 *   sg:<編號>               意見箱上傳的 GIF（加密保存，只能透過 suggestion-box 讀）
 * 這樣原本只存文字的欄位不用改，舊資料也照常顯示。
 */

const TOKEN = /^!\[\]\((\S+)\)$/

/** 文字 → [{ type: 'text', text } | { type: 'img', ref }]，依原本順序 */
export function parseRich(text) {
  const out = []
  let buf = []
  for (const line of String(text ?? '').split('\n')) {
    const m = TOKEN.exec(line.trim())
    if (m) {
      if (buf.length) out.push({ type: 'text', text: buf.join('\n') })
      buf = []
      out.push({ type: 'img', ref: m[1] })
    } else {
      buf.push(line)
    }
  }
  if (buf.length) out.push({ type: 'text', text: buf.join('\n') })
  // 圖片前後的空行不要變成多餘的空白段落
  return out.map(p => (p.type === 'text' ? { ...p, text: p.text.replace(/^\n+|\n+$/g, '') } : p)).filter(p => p.type === 'img' || p.text)
}

/** 去掉圖片，只留文字（摘要、搜尋、匯出用） */
export function stripMedia(text) {
  return parseRich(text).filter(p => p.type === 'text').map(p => p.text).join('\n')
}

export function hasMedia(text) {
  return parseRich(text).some(p => p.type === 'img')
}

export const mediaToken = ref => `![](${ref})`

/** 網路圖片只收 https（http 的圖在網站上會被瀏覽器擋） */
export function isImageUrl(url) {
  try {
    const u = new URL(String(url).trim())
    return u.protocol === 'https:'
  } catch { return false }
}

/** 在游標位置插入一張圖（自成一行），回傳新的文字與插入後的游標位置 */
export function insertMedia(value, el, ref) {
  const text = String(value ?? '')
  const at = el && typeof el.selectionStart === 'number' ? el.selectionStart : text.length
  const before = text.slice(0, at)
  const after = text.slice(at)
  const lead = before && !before.endsWith('\n') ? '\n' : ''
  const tail = after && !after.startsWith('\n') ? '\n' : ''
  const token = `${lead}${mediaToken(ref)}${tail || (after ? '' : '\n')}`
  return { value: before + token + after, cursor: (before + token).length }
}

/** 拿掉第 n 張圖（連同它那一行） */
export function removeMedia(value, n) {
  let i = -1
  return String(value ?? '').split('\n').filter(line => {
    if (!TOKEN.test(line.trim())) return true
    i += 1
    return i !== n
  }).join('\n')
}

/** 檢查上傳的圖片：gifOnly 只收 GIF（看檔案開頭，不只看副檔名） */
export async function checkImageFile(file, { gifOnly = false, maxBytes = 10 * 1024 * 1024 } = {}) {
  if (!file) return 'empty'
  if (file.size > maxBytes) return 'too_big'
  const head = new Uint8Array(await file.slice(0, 6).arrayBuffer())
  const sig = String.fromCharCode(...head)
  const isGif = sig === 'GIF87a' || sig === 'GIF89a'
  if (gifOnly) return isGif ? null : 'not_gif'
  return isGif || /^image\/(png|jpe?g|webp)$/i.test(file.type) ? null : 'not_image'
}

/** 文字裡的網址變成可以點的連結（其餘照原樣，換行保留） */
export function linkify(text) {
  const parts = String(text || '').split(/(https?:\/\/[^\s]+)/g)
  return parts.map((p, i) => (i % 2 === 1 ? { url: p } : { text: p }))
}
