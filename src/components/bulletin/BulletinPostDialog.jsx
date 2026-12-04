import { useEffect, useState } from 'react'
import { Button, ConfirmDialog, Dialog } from '../ui'
import { useToast } from '../../context/ToastContext'
import { useLanguage } from '../../context/LanguageContext'
import {
  bulletinFileUrl, deleteBulletin, eventRange, isBulletinEditor, isExpired, markBulletinRead, postBody, postTitle,
  resolveBulletinRef, shortDate,
} from '../../lib/bulletin'
import { CategoryChip } from './BulletinBoard'
import RichText from '../rich/RichText'

/** 一則公告的全文。打開就算讀過。管理員、HR、老闆看得到「編輯」「刪除」。 */
export default function BulletinPostDialog({ post, userProfile, onClose, onEdit }) {
  const { t, lang } = useLanguage()
  const { showToast } = useToast()
  const [cover, setCover] = useState(null)
  const [deleting, setDeleting] = useState(false)
  const [busy, setBusy] = useState(false)
  const editor = isBulletinEditor(userProfile)

  useEffect(() => {
    if (userProfile?.id) markBulletinRead(post.id, userProfile.id)
  }, [post.id, userProfile?.id])

  useEffect(() => {
    let alive = true
    if (post.cover_path) bulletinFileUrl(post.cover_path, 3600).then(u => { if (alive) setCover(u) })
    return () => { alive = false }
  }, [post.cover_path])

  async function openFile(file) {
    // 先開視窗再填網址：等連結回來才開的話，瀏覽器會當成彈出視窗擋掉
    const win = window.open('', '_blank')
    const url = await bulletinFileUrl(file.path)
    if (!url) { win?.close(); showToast(t('bulletin_err_file'), { tone: 'error' }); return }
    if (win) win.location.assign(url)
    else window.location.assign(url)
  }

  async function confirmDelete() {
    setBusy(true)
    try {
      await deleteBulletin(post.id)
      showToast(t('bulletin_deleted'))
      setDeleting(false)
      onClose()
    } catch (e) {
      showToast(t('bulletin_err_delete', { msg: e.message }), { tone: 'error' })
    }
    setBusy(false)
  }

  const author = post.author?.full_name || t('bulletin_author_system')
  const items = Array.isArray(post.items) ? post.items : []
  // 系統更新：新功能和修正都有的話分兩段（✨ 新功能／🛠️ 修正）
  const itemGroups = [
    { kind: 'new', items: items.filter(it => it.kind !== 'fix') },
    { kind: 'fix', items: items.filter(it => it.kind === 'fix') },
  ].filter(g => g.items.length)

  return (
    <>
      <Dialog
        size="lg"
        labelledBy="bulletin-post-title"
        onClose={onClose}
        actions={(
          <>
            {editor && <Button variant="text" onClick={() => setDeleting(true)}>{t('bulletin_delete')}</Button>}
            {editor && <Button variant="outlined" onClick={onEdit}>{t('bulletin_edit')}</Button>}
            <Button onClick={onClose}>{t('common_close')}</Button>
          </>
        )}
      >
        <article className="bb-post">
          {cover && <img className="bb-post__cover" src={cover} alt="" />}
          <div className="bb-row__top">
            <CategoryChip category={post.category} />
            {post.pinned && !isExpired(post) && <span className="bb-pin">📌 {t('bulletin_pinned')}</span>}
            {isExpired(post) && <span className="bb-expired">{t('bulletin_expired')}</span>}
          </div>
          <h2 className="bb-post__title" id="bulletin-post-title">{postTitle(post, lang)}</h2>
          <div className="bb-post__meta">
            {author}・{shortDate(post.published_at, lang)}
            {post.updated_at && <span>（{t('bulletin_updated', { date: shortDate(post.updated_at, lang) })}）</span>}
          </div>

          {post.event_at && (
            <div className="bb-post__event">🗓️ {t('bulletin_event_at', { when: eventRange(post.event_at, post.event_end_at, lang) })}</div>
          )}
          {post.location && <div className="bb-post__event">📍 {t('bulletin_location_at', { where: post.location })}</div>}

          <RichText className="bb-post__body" text={postBody(post, lang)} resolve={resolveBulletinRef} />

          {itemGroups.map(g => (
            <div key={g.kind} className="bb-items-group">
              {itemGroups.length > 1 && <div className="bb-items-group__h">{t(g.kind === 'fix' ? 'bulletin_kind_fix' : 'bulletin_kind_new')}</div>}
              <ul className="bb-items">
                {g.items.map((it, i) => (
                  <li key={i}>
                    <span>{(lang === 'en' && it.en) || it.zh}</span>
                    <span className={`bb-for bb-for--${['admin', 'boss'].includes(it.audience) ? it.audience : 'all'}`}>
                      {t(it.audience === 'admin' ? 'bulletin_for_admin' : it.audience === 'boss' ? 'bulletin_for_boss' : 'bulletin_for_employee')}
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          ))}

          {post.link_url && (
            <a className="bb-post__link" href={post.link_url} target="_blank" rel="noreferrer">
              🔗 {post.category === 'event' ? t('bulletin_signup') : t('bulletin_open_link')}
            </a>
          )}

          {(post.attachments || []).length > 0 && (
            <div className="bb-post__files">
              <div className="bb-post__files-h">{t('bulletin_attachments')}</div>
              {post.attachments.map(f => (
                <button key={f.path} type="button" className="bb-file" onClick={() => openFile(f)}>
                  📎 {f.name}
                </button>
              ))}
            </div>
          )}
        </article>
      </Dialog>

      {deleting && (
        <ConfirmDialog
          title={t('bulletin_delete_title')}
          description={t('bulletin_delete_desc', { title: postTitle(post, lang) })}
          confirmLabel={t('bulletin_delete')}
          danger
          loading={busy}
          onConfirm={confirmDelete}
          onCancel={() => setDeleting(false)}
        />
      )}
    </>
  )
}
