import { useState } from 'react'
import { Button } from '../ui'
import { useToast } from '../../context/ToastContext'
import { useLanguage } from '../../context/LanguageContext'
import { checkImageFile, insertMedia, isImageUrl, parseRich, removeMedia } from '../../lib/richMedia'
import { RichImage } from './RichText'
import './Rich.css'

/**
 * 「＋ GIF／圖片」：上傳檔案或貼網路上的 GIF 網址，插在文字框游標的位置（自成一行）。
 *   textareaId   文字框的 id（用來找游標位置）
 *   value / onChange(newValue)
 *   upload(file) → 來源字串（例如 'bulletin:…'），由各功能決定存到哪裡
 *   gifOnly      只收 GIF（意見箱、考核）
 *   maxBytes     單檔上限
 *   resolve(ref) → 圖片網址：文字框下面顯示已插入的圖（縮圖，可以按 × 拿掉）
 *   allowUrl     可以貼網路 GIF 的網址（意見箱關掉：別人貼的外部圖片會讓讀的人的 IP 被對方記到，破壞匿名）
 */
export default function MediaInsert({ textareaId, value, onChange, upload, resolve, gifOnly = false, maxBytes = 10 * 1024 * 1024, allowUrl = true, disabled }) {
  const { t } = useLanguage()
  const { showToast } = useToast()
  const [open, setOpen] = useState(false)
  const [url, setUrl] = useState('')
  const [busy, setBusy] = useState(false)

  function put(ref) {
    const el = document.getElementById(textareaId)
    const next = insertMedia(value, el, ref)
    onChange(next.value)
    setOpen(false)
    setUrl('')
    requestAnimationFrame(() => {
      const box = document.getElementById(textareaId)
      if (box) { box.focus(); box.setSelectionRange(next.cursor, next.cursor) }
    })
  }

  async function pick(file) {
    const err = await checkImageFile(file, { gifOnly, maxBytes })
    if (err) { showToast(t(`media_err_${err}`, { mb: Math.round(maxBytes / 1024 / 1024) }), { tone: 'error' }); return }
    setBusy(true)
    try {
      put(await upload(file))
    } catch (e) {
      showToast(t('media_err_upload', { msg: e.message }), { tone: 'error' })
    }
    setBusy(false)
  }

  function addUrl() {
    const u = url.trim()
    if (!isImageUrl(u)) { showToast(t('media_err_url'), { tone: 'error' }); return }
    put(u)
  }

  const images = parseRich(value).filter(p => p.type === 'img')

  return (
    <div className="media-insert">
      {images.length > 0 && (
        <div className="media-insert__thumbs">
          {images.map((p, i) => (
            <div key={`${i}-${p.ref}`} className="media-insert__thumb">
              <RichImage refValue={p.ref} resolve={resolve} allowExternal={allowUrl} thumb />
              <button type="button" className="media-insert__remove" disabled={disabled} aria-label={t('media_remove')}
                onClick={() => onChange(removeMedia(value, i))}>×</button>
            </div>
          ))}
        </div>
      )}
      <button type="button" className="media-insert__btn" disabled={disabled} onClick={() => setOpen(o => !o)}>
        ＋ {t(gifOnly ? 'media_insert_gif' : 'media_insert_image')}
      </button>
      {open && (
        <div className="media-insert__panel">
          <div className="media-insert__row">
            <input type="file" accept={gifOnly ? 'image/gif' : 'image/gif,image/png,image/jpeg,image/webp'} disabled={busy}
              onChange={e => { const f = e.target.files?.[0]; e.target.value = ''; if (f) pick(f) }} />
            {busy && <span className="media-insert__hint">{t('media_uploading')}</span>}
          </div>
          {allowUrl && <div className="media-insert__row">
            <input className="media-insert__url" type="url" placeholder={t('media_url_placeholder')} value={url}
              onChange={e => setUrl(e.target.value)} onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); addUrl() } }} />
            <Button size="sm" variant="outlined" disabled={!url.trim()} onClick={addUrl}>{t('media_insert_url')}</Button>
          </div>}
          <span className="media-insert__hint">{t(gifOnly ? 'media_hint_gif' : 'media_hint_image', { mb: Math.round(maxBytes / 1024 / 1024) })}</span>
        </div>
      )}
    </div>
  )
}
