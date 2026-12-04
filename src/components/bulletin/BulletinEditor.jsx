import { useEffect, useState } from 'react'
import { supabase } from '../../lib/supabase'
import { Button, Dialog, Select, TextField, Textarea } from '../ui'
import { useToast } from '../../context/ToastContext'
import { useLanguage } from '../../context/LanguageContext'
import {
  BULLETIN_CATEGORIES, BULLETIN_MAX_FILE, announceBulletin, notifyBulletinChanged, removeBulletinFiles, resolveBulletinRef,
  uploadBulletinFile,
} from '../../lib/bulletin'
import { parseRich } from '../../lib/richMedia'
import MediaInsert from '../rich/MediaInsert'

/** 內文裡上傳的圖片（bulletin: 開頭）的檔案路徑 */
const inlinePaths = text => parseRich(text).filter(p => p.type === 'img' && p.ref.startsWith('bulletin:')).map(p => p.ref.slice(9))

/** datetime-local 的值 ↔ ISO（用瀏覽器的時區，同仁都在台灣） */
const toLocalInput = iso => {
  if (!iso) return ''
  const d = new Date(iso)
  const pad = n => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`
}
const toDateInput = iso => (iso ? toLocalInput(iso).slice(0, 10) : '')

/**
 * 發布／編輯公告（管理員、HR、老闆）。
 * 儲存後：第一次發布 → 後台發到請假群組＋App 推播給大家；之後的修改 → 只改寫群組那則訊息。
 */
export default function BulletinEditor({ post, userProfile, onClose, onSaved }) {
  const { t } = useLanguage()
  const { showToast } = useToast()
  const [postId] = useState(() => post?.id || crypto.randomUUID())
  const [form, setForm] = useState(() => ({
    category: post?.category || 'policy',
    title: post?.title || '',
    body: post?.body || '',
    title_en: post?.title_en || '',
    body_en: post?.body_en || '',
    pinned: !!post?.pinned,
    expires_on: toDateInput(post?.expires_at),
    event_at: toLocalInput(post?.event_at),
    link_url: post?.link_url || '',
    slack_target: post?.slack_target || '',
    mention_mode: post?.mention_mode || 'none',
    mention_user_ids: post?.mention_user_ids || [],
  }))
  const [showEn, setShowEn] = useState(!!(post?.title_en || post?.body_en))
  const [cover, setCover] = useState(post?.cover_path ? { path: post.cover_path, name: t('bulletin_cover_current') } : null)
  const [files, setFiles] = useState(post?.attachments || [])
  const [pendingCover, setPendingCover] = useState(null)
  const [pendingFiles, setPendingFiles] = useState([])
  const [saving, setSaving] = useState(false)
  const [people, setPeople] = useState([])
  const [inlineUploads, setInlineUploads] = useState([])
  // 內文的 GIF／圖片：上傳到這則公告的資料夾
  async function uploadInline(file) {
    const up = await uploadBulletinFile(postId, file)
    setInlineUploads(list => [...list, up.path])
    return `bulletin:${up.path}`
  }
  const [peopleQuery, setPeopleQuery] = useState('')

  // 「指定同仁」的名單：在職同仁（沒填 Slack ID 的標示出來、不能選）
  useEffect(() => {
    let alive = true
    supabase.from('users').select('id, full_name, department, slack_user_id')
      .or('is_active.is.null,is_active.eq.true').order('full_name')
      .then(({ data }) => { if (alive) setPeople(data || []) })
    return () => { alive = false }
  }, [])
  const set = (k, v) => setForm(f => ({ ...f, [k]: v }))

  function pickFiles(list, single) {
    const ok = [...list].filter(f => {
      if (f.size > BULLETIN_MAX_FILE) { showToast(t('bulletin_err_too_big', { name: f.name }), { tone: 'error' }); return false }
      return true
    })
    if (single) setPendingCover(ok[0] || null)
    else setPendingFiles(p => [...p, ...ok])
  }

  async function save() {
    if (!form.title.trim() || !form.body.trim()) { showToast(t('bulletin_err_required'), { tone: 'error' }); return }
    if (form.link_url.trim() && !/^https?:\/\//i.test(form.link_url.trim())) { showToast(t('bulletin_err_link'), { tone: 'error' }); return }
    if (form.category === 'other' && !form.slack_target) { showToast(t('bulletin_err_target'), { tone: 'error' }); return }
    if (form.mention_mode === 'people' && form.mention_user_ids.length === 0) { showToast(t('bulletin_err_mention'), { tone: 'error' }); return }
    setSaving(true)
    const removed = []
    try {
      let coverPath = cover?.path || null
      if (pendingCover) {
        const up = await uploadBulletinFile(postId, pendingCover)
        if (coverPath) removed.push(coverPath)
        coverPath = up.path
      }
      const uploaded = []
      for (const f of pendingFiles) uploaded.push(await uploadBulletinFile(postId, f))
      const keptPaths = new Set(files.map(f => f.path))
      for (const f of post?.attachments || []) if (!keptPaths.has(f.path)) removed.push(f.path)
      if (post?.cover_path && !cover && !pendingCover) removed.push(post.cover_path)
      // 內文的圖片：這次上傳了又刪掉的、原本有現在拿掉的 → 一起刪檔
      const nowInline = new Set([...inlinePaths(form.body), ...inlinePaths(form.body_en)])
      for (const pth of [...inlineUploads, ...inlinePaths(post?.body), ...inlinePaths(post?.body_en)]) {
        if (!nowInline.has(pth) && !removed.includes(pth)) removed.push(pth)
      }

      const row = {
        category: form.category,
        title: form.title.trim(),
        body: form.body.trim(),
        title_en: form.title_en.trim() || null,
        body_en: form.body_en.trim() || null,
        pinned: form.pinned,
        expires_at: form.expires_on ? new Date(`${form.expires_on}T23:59:59`).toISOString() : null,
        event_at: form.category === 'event' && form.event_at ? new Date(form.event_at).toISOString() : null,
        link_url: form.link_url.trim() || null,
        slack_target: form.category === 'other' ? form.slack_target : null,
        mention_mode: form.slack_target === 'none' && form.category === 'other' ? 'none' : form.mention_mode,
        mention_user_ids: form.mention_mode === 'people' ? form.mention_user_ids : [],
        cover_path: coverPath,
        attachments: [...files, ...uploaded],
      }
      const { data, error } = post
        ? await supabase.from('bulletin_posts').update(row).eq('id', postId).select('id')
        : await supabase.from('bulletin_posts').insert({ ...row, id: postId, created_by: userProfile.id }).select('id')
      if (error || !data?.length) throw new Error(error?.message || t('admin_no_write_permission'))
      await removeBulletinFiles(removed)
      announceBulletin(postId)
      notifyBulletinChanged()
      showToast(t(post ? 'bulletin_saved' : 'bulletin_published'))
      onSaved(postId)
    } catch (e) {
      showToast(t('bulletin_err_save', { msg: e.message }), { tone: 'error' })
      setSaving(false)
    }
  }

  return (
    <Dialog
      size="lg"
      title={t(post ? 'bulletin_edit_title' : 'bulletin_new_title')}
      labelledBy="bulletin-editor-title"
      onClose={() => !saving && onClose()}
      actions={(
        <>
          <Button variant="text" disabled={saving} onClick={onClose}>{t('common_cancel')}</Button>
          <Button loading={saving} onClick={save}>{t(post ? 'bulletin_save' : 'bulletin_publish')}</Button>
        </>
      )}
    >
      <div className="bb-editor">
        {!post && <p className="admin-form-card__hint">{t('bulletin_new_hint')}</p>}
        <Select label={t('bulletin_category')} value={form.category} onChange={e => set('category', e.target.value)}>
          {BULLETIN_CATEGORIES.map(c => <option key={c} value={c}>{t(`bulletin_cat_${c}`)}</option>)}
        </Select>
        {/* 哪種公告發到哪個 Slack 群組（使用者要求：寫在發布頁，免得忘記） */}
        <div className="bb-route">
          <div className="bb-route__rule">{t('bulletin_route_rule')}</div>
          {form.category === 'other' ? (
            <div className="bb-route__pick" role="radiogroup" aria-label={t('bulletin_route_pick')}>
              <span className="ui-field__label">{t('bulletin_route_pick')}<span className="ui-field__required">*</span></span>
              {['leave', 'event', 'both', 'none'].map(v => (
                <label key={v} className="ui-checkbox">
                  <input type="radio" name="bb-target" checked={form.slack_target === v} onChange={() => set('slack_target', v)} />
                  <span>{t(`bulletin_target_${v}`)}</span>
                </label>
              ))}
            </div>
          ) : (
            <div className="bb-route__now">➜ {t('bulletin_route_now', { channel: t(form.category === 'event' ? 'bulletin_target_event' : 'bulletin_target_leave') })}</div>
          )}
          {post && <div className="bb-route__note">{t('bulletin_route_edit_note')}</div>}

          {!(form.category === 'other' && form.slack_target === 'none') && (
            <div className="bb-mention">
              <div className="bb-route__pick" role="radiogroup" aria-label={t('bulletin_mention')}>
                <span className="ui-field__label">{t('bulletin_mention')}</span>
                {['none', 'channel', 'people'].map(v => (
                  <label key={v} className="ui-checkbox">
                    <input type="radio" name="bb-mention" checked={form.mention_mode === v} onChange={() => set('mention_mode', v)} />
                    <span>{t(`bulletin_mention_${v}`)}</span>
                  </label>
                ))}
              </div>
              {form.mention_mode === 'people' && (
                <div className="bb-people">
                  <input className="bb-search bb-people__search" type="search" value={peopleQuery} placeholder={t('bulletin_mention_search')}
                    onChange={e => setPeopleQuery(e.target.value)} />
                  {form.mention_user_ids.length > 0 && (
                    <div className="bb-people__chosen">
                      {form.mention_user_ids.map(id => {
                        const u = people.find(x => x.id === id)
                        return (
                          <button key={id} type="button" className="bb-people__chip"
                            onClick={() => set('mention_user_ids', form.mention_user_ids.filter(x => x !== id))}>
                            @{u?.full_name || '…'} ✕
                          </button>
                        )
                      })}
                    </div>
                  )}
                  <div className="bb-people__list">
                    {people
                      .filter(u => !peopleQuery.trim() || `${u.full_name} ${u.department || ''}`.toLowerCase().includes(peopleQuery.trim().toLowerCase()))
                      .map(u => (
                        <label key={u.id} className={`ui-checkbox bb-people__row${u.slack_user_id ? '' : ' bb-people__row--off'}`}>
                          <input type="checkbox" disabled={!u.slack_user_id} checked={form.mention_user_ids.includes(u.id)}
                            onChange={e => set('mention_user_ids', e.target.checked
                              ? [...form.mention_user_ids, u.id]
                              : form.mention_user_ids.filter(x => x !== u.id))} />
                          <span>{u.full_name}{u.department ? `（${u.department}）` : ''}{u.slack_user_id ? '' : ` — ${t('bulletin_mention_no_slack')}`}</span>
                        </label>
                      ))}
                  </div>
                </div>
              )}
              <div className="bb-route__note">
                {form.category === 'other' && form.slack_target === 'both' ? `${t('bulletin_mention_both_note')} ` : ''}
                {t(post ? 'bulletin_mention_edit_note' : 'bulletin_mention_note')}
              </div>
            </div>
          )}
        </div>
        <TextField label={t('bulletin_title')} required value={form.title} maxLength={120} onChange={e => set('title', e.target.value)} />
        <Textarea id="bb-body" label={t('bulletin_body')} required rows={8} value={form.body} onChange={e => set('body', e.target.value)}
          helper={t('bulletin_body_hint')} />
        <MediaInsert textareaId="bb-body" value={form.body} onChange={v => set('body', v)} upload={uploadInline} resolve={resolveBulletinRef} disabled={saving} />

        {showEn ? (
          <>
            <TextField label={t('bulletin_title_en')} value={form.title_en} maxLength={160} onChange={e => set('title_en', e.target.value)} />
            <Textarea id="bb-body-en" label={t('bulletin_body_en')} rows={5} value={form.body_en} onChange={e => set('body_en', e.target.value)} />
            <MediaInsert textareaId="bb-body-en" value={form.body_en} onChange={v => set('body_en', v)} upload={uploadInline} resolve={resolveBulletinRef} disabled={saving} />
          </>
        ) : (
          <button type="button" className="bb-link bb-link--inline" onClick={() => setShowEn(true)}>＋ {t('bulletin_add_en')}</button>
        )}

        {form.category === 'event' && (
          <TextField type="datetime-local" label={t('bulletin_event_time')} value={form.event_at} onChange={e => set('event_at', e.target.value)}
            helper={t('bulletin_event_time_hint')} />
        )}
        <TextField type="url" label={t('bulletin_link')} value={form.link_url} placeholder="https://" onChange={e => set('link_url', e.target.value)}
          helper={t('bulletin_link_hint')} />

        <div className="bb-editor__row">
          <label className="ui-checkbox">
            <input type="checkbox" checked={form.pinned} onChange={e => set('pinned', e.target.checked)} />
            <span>{t('bulletin_pin')}</span>
          </label>
          <TextField type="date" label={t('bulletin_expires')} value={form.expires_on} onChange={e => set('expires_on', e.target.value)}
            helper={t('bulletin_expires_hint')} />
        </div>

        <div className="bb-editor__files">
          <div className="ui-field__label">{t('bulletin_cover')}</div>
          {(pendingCover || cover) ? (
            <div className="bb-file-row">
              🖼️ {pendingCover?.name || cover.name}
              <button type="button" className="bb-link" onClick={() => { setPendingCover(null); setCover(null) }}>{t('bulletin_remove')}</button>
            </div>
          ) : (
            <input type="file" accept="image/*" onChange={e => { pickFiles(e.target.files, true); e.target.value = '' }} />
          )}
        </div>

        <div className="bb-editor__files">
          <div className="ui-field__label">{t('bulletin_attachments')}</div>
          {files.map(f => (
            <div key={f.path} className="bb-file-row">📎 {f.name}
              <button type="button" className="bb-link" onClick={() => setFiles(list => list.filter(x => x.path !== f.path))}>{t('bulletin_remove')}</button>
            </div>
          ))}
          {pendingFiles.map((f, i) => (
            <div key={`${f.name}-${i}`} className="bb-file-row">📎 {f.name}
              <button type="button" className="bb-link" onClick={() => setPendingFiles(list => list.filter((_, j) => j !== i))}>{t('bulletin_remove')}</button>
            </div>
          ))}
          <input type="file" multiple onChange={e => { pickFiles(e.target.files, false); e.target.value = '' }} />
          <span className="ui-field__helper">{t('bulletin_files_hint')}</span>
        </div>
      </div>
    </Dialog>
  )
}
