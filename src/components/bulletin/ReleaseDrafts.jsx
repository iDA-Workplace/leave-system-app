import { useEffect, useState } from 'react'
import { Button, Dialog, Select, TextField, Textarea } from '../ui'
import { useToast } from '../../context/ToastContext'
import { useLanguage } from '../../context/LanguageContext'
import { fetchPendingDrafts, publishDraft, skipDraft } from '../../lib/releaseDrafts'

/**
 * 系統更新草稿（2026-12 使用者決定）：只有發布人看得到。
 * 公告欄最上面出現一條「有 N 份系統更新草稿」，打開可以修改內容、勾選要發的項目再發布，或這次不發。
 */
export default function ReleaseDrafts() {
  const { t } = useLanguage()
  const [drafts, setDrafts] = useState([])
  const [open, setOpen] = useState(null)

  useEffect(() => {
    let alive = true
    fetchPendingDrafts().then(list => { if (alive) setDrafts(list) }).catch(() => {})
    return () => { alive = false }
  }, [])

  if (!drafts.length) return null
  const done = key => { setDrafts(list => list.filter(d => d.seed_key !== key)); setOpen(null) }

  return (
    <>
      <div className="bb-drafts" role="status">
        <span>📝 {t('rd_banner', { n: drafts.length })}</span>
        <Button size="sm" onClick={() => setOpen(drafts[0])}>{t('rd_open')}</Button>
      </div>
      {open && <DraftDialog key={open.seed_key} draft={open} onClose={() => setOpen(null)} onDone={() => done(open.seed_key)} />}
    </>
  )
}

function DraftDialog({ draft, onClose, onDone }) {
  const { t } = useLanguage()
  const { showToast } = useToast()
  const [title, setTitle] = useState(draft.title)
  const [titleEn, setTitleEn] = useState(draft.title_en || '')
  const [body, setBody] = useState(draft.body || '')
  const [bodyEn, setBodyEn] = useState(draft.body_en || '')
  const [items, setItems] = useState(() => draft.items.map((it, i) => ({ ...it, key: i, on: true, en: it.en || '' })))
  const [busy, setBusy] = useState(false)
  const set = (key, patch) => setItems(list => list.map(it => (it.key === key ? { ...it, ...patch } : it)))

  async function publish() {
    const chosen = items.filter(it => it.on)
    if (!title.trim()) { showToast(t('rd_err_title'), { tone: 'error' }); return }
    if (chosen.some(it => !it.zh.trim())) { showToast(t('rd_err_item'), { tone: 'error' }); return }
    if (!chosen.length && !body.trim()) { showToast(t('rd_err_empty'), { tone: 'error' }); return }
    setBusy(true)
    try {
      await publishDraft(draft.seed_key, { title, title_en: titleEn, body, body_en: bodyEn, items: chosen })
      showToast(t('rd_published'))
      onDone()
    } catch (e) {
      showToast(t('rd_err', { msg: e.message }), { tone: 'error' })
      setBusy(false)
    }
  }

  async function skip() {
    setBusy(true)
    try {
      await skipDraft(draft.seed_key)
      showToast(t('rd_skipped'))
      onDone()
    } catch (e) {
      showToast(t('rd_err', { msg: e.message }), { tone: 'error' })
      setBusy(false)
    }
  }

  return (
    <Dialog
      size="lg"
      title={t('rd_title')}
      labelledBy="rd-title"
      onClose={() => !busy && onClose()}
      actions={(
        <>
          <Button variant="text" disabled={busy} onClick={skip}>{t('rd_skip')}</Button>
          <span style={{ flex: 1 }} />
          <Button variant="text" disabled={busy} onClick={onClose}>{t('rd_later')}</Button>
          <Button loading={busy} onClick={publish}>{t('rd_publish', { n: items.filter(it => it.on).length })}</Button>
        </>
      )}
    >
      <div className="bb-editor">
        <p className="admin-form-card__hint">{t('rd_hint')}</p>
        <TextField label={t('rd_post_title')} required value={title} maxLength={120} onChange={e => setTitle(e.target.value)} />
        <TextField label={t('rd_post_title_en')} value={titleEn} maxLength={160} onChange={e => setTitleEn(e.target.value)} />
        <Textarea label={t('rd_body')} rows={3} value={body} onChange={e => setBody(e.target.value)} helper={t('rd_body_hint')} />
        <Textarea label={t('rd_body_en')} rows={2} value={bodyEn} onChange={e => setBodyEn(e.target.value)} />

        <div className="ui-field__label">{t('rd_items')}</div>
        {items.map(it => (
          <div key={it.key} className={`bb-draft-item${it.on ? '' : ' bb-draft-item--off'}`}>
            <label className="ui-checkbox bb-draft-item__pick">
              <input type="checkbox" checked={it.on} onChange={e => set(it.key, { on: e.target.checked })} />
              <span>{t('rd_include')}</span>
            </label>
            <div className="bb-draft-item__fields">
              <Textarea label={t('rd_item_zh')} rows={2} value={it.zh} disabled={!it.on} onChange={e => set(it.key, { zh: e.target.value })} />
              <Textarea label={t('rd_item_en')} rows={2} value={it.en} disabled={!it.on} onChange={e => set(it.key, { en: e.target.value })} />
              <div className="bb-editor__row">
                <Select label={t('rd_item_audience')} value={it.audience} disabled={!it.on} onChange={e => set(it.key, { audience: e.target.value })}>
                  <option value="employee">{t('bulletin_for_employee')}</option>
                  <option value="admin">{t('bulletin_for_admin')}</option>
                  <option value="boss">{t('bulletin_for_boss')}</option>
                </Select>
                <Select label={t('rd_item_kind')} value={it.kind} disabled={!it.on} onChange={e => set(it.key, { kind: e.target.value })}>
                  <option value="new">{t('rd_kind_new')}</option>
                  <option value="fix">{t('rd_kind_fix')}</option>
                </Select>
              </div>
            </div>
          </div>
        ))}
        <div className="bb-route__note">{t('rd_note')}</div>
      </div>
    </Dialog>
  )
}
