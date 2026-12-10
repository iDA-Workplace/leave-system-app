import { useEffect, useState } from 'react'
import { useLocation, useNavigate } from 'react-router-dom'
import { Button, Skeleton } from '../ui'
import { useLanguage } from '../../context/LanguageContext'
import {
  BULLETIN_CATEGORIES, BULLETIN_EVENT, announcePendingUpdates, fetchBulletin, isBulletinEditor, isExpired, linkLabel, postTitle, shortDate, shortDateTime,
} from '../../lib/bulletin'
import BulletinPostDialog from './BulletinPostDialog'
import BulletinEditor from './BulletinEditor'
import MilestoneBar from '../milestones/MilestoneBar'
import ReleaseDrafts from './ReleaseDrafts'
import './Bulletin.css'

/**
 * 首頁「公告欄」（2026-12，雜誌版）。
 *
 *   左：焦點 —— 像新聞首頁，把近期的各種公告列成標題，點了看全文
 *   右：最新公告（置頂的在最前面）
 *   下：近期活動（有活動日期、還沒過的活動）
 *   「查看全部」：所有公告（含已到期的），可以依分類篩選、搜尋
 * 管理員、HR、老闆看得到「發布公告」。
 */

const FOCUS_DAYS = 7
const FOCUS_MIN = 3
const FOCUS_MAX = 6
const LATEST_MAX = 5

export function CategoryChip({ category }) {
  const { t } = useLanguage()
  return <span className={`bb-chip bb-chip--${category}`}>{t(`bulletin_cat_${category}`)}</span>
}

export default function BulletinBoard({ userProfile }) {
  const { t, lang } = useLanguage()
  const location = useLocation()
  const navigate = useNavigate()
  const [data, setData] = useState(null)
  const [openId, setOpenId] = useState(null)
  const [editing, setEditing] = useState(null)   // null｜'new'｜post
  const [showAll, setShowAll] = useState(false)
  const [filter, setFilter] = useState('all')
  const [query, setQuery] = useState('')
  const editor = isBulletinEditor(userProfile)

  const userId = userProfile?.id
  const load = () => { if (userId) fetchBulletin(userId).then(setData) }

  useEffect(() => {
    let alive = true
    if (!userId) return undefined
    const refresh = () => fetchBulletin(userId).then(d => { if (alive) setData(d) })
    fetchBulletin(userId).then(d => {
      if (!alive) return
      setData(d)
      announcePendingUpdates(d.posts)
    })
    window.addEventListener(BULLETIN_EVENT, refresh)
    return () => { alive = false; window.removeEventListener(BULLETIN_EVENT, refresh) }
  }, [userId])

  // Slack 按鈕、推播帶 ?post=<id> 進來 → 直接打開那則
  const linkedPost = new URLSearchParams(location.search).get('post')
  const shownId = openId || linkedPost

  function closePost() {
    setOpenId(null)
    if (linkedPost) navigate({ pathname: location.pathname, search: '' }, { replace: true })
  }

  const unread = p => data && !data.readIds.has(p.id)

  if (!data) return <Skeleton height="420px" />

  const now = new Date()
  const active = data.posts.filter(p => !isExpired(p, now))

  const sorted = [...active].sort((a, b) => (b.pinned - a.pinned) || (new Date(b.published_at) - new Date(a.published_at)))
  const since = now.getTime() - FOCUS_DAYS * 86400000
  // 焦點：置頂的放最上面（2026-12 使用者決定，跟右邊「最新公告」一致），其餘照近期新到舊
  const pinned = active.filter(p => p.pinned)
  const others = active.filter(p => !p.pinned)
  let recent = others.filter(p => new Date(p.published_at).getTime() >= since)
  if (pinned.length + recent.length < FOCUS_MIN) recent = others.slice(0, Math.max(0, FOCUS_MIN - pinned.length))
  const focus = [...pinned, ...recent].slice(0, FOCUS_MAX)
  const latest = sorted.slice(0, LATEST_MAX)
  const events = active
    .filter(p => p.category === 'event' && p.event_at && new Date(p.event_at) >= new Date(now.getFullYear(), now.getMonth(), now.getDate()))
    .sort((a, b) => new Date(a.event_at) - new Date(b.event_at))
    .slice(0, 4)
  const shown = shownId && (data.posts.find(p => p.id === shownId) || null)

  const header = (
    <div className={`bb-toolbar${showAll ? '' : ' bb-toolbar--ms'}`}>
      {showAll
        ? <button type="button" className="bb-back" onClick={() => setShowAll(false)}>← {t('bulletin_back')}</button>
        : <MilestoneBar userProfile={userProfile} />}
      {editor && <Button size="sm" onClick={() => setEditing('new')}>＋ {t('bulletin_new')}</Button>}
    </div>
  )

  const dialogs = (
    <>
      {shown && (
        <BulletinPostDialog
          post={shown}
          userProfile={userProfile}
          onClose={closePost}
          onEdit={() => { setEditing(shown); closePost() }}
        />
      )}
      {editing && (
        <BulletinEditor
          post={editing === 'new' ? null : editing}
          userProfile={userProfile}
          onClose={() => setEditing(null)}
          onSaved={id => { setEditing(null); load(); setOpenId(id) }}
        />
      )}
    </>
  )

  if (showAll) {
    const q = query.trim().toLowerCase()
    const list = data.posts
      .filter(p => filter === 'all' || p.category === filter)
      .filter(p => !q || `${p.title} ${p.title_en || ''} ${p.body} ${p.body_en || ''}`.toLowerCase().includes(q))
    return (
      <div className="bb">
        {header}
        <div className="bb-filters">
          {['all', ...BULLETIN_CATEGORIES].map(c => (
            <button key={c} type="button" className={`bb-filter${filter === c ? ' bb-filter--on' : ''}`} onClick={() => setFilter(c)}>
              {c === 'all' ? t('bulletin_all') : t(`bulletin_cat_${c}`)}
            </button>
          ))}
          <input className="bb-search" type="search" value={query} onChange={e => setQuery(e.target.value)} placeholder={t('bulletin_search')} />
        </div>
        <div className="bb-panel">
          {list.length === 0 ? <p className="bb-empty">{t('bulletin_none')}</p> : list.map(p => (
            <button key={p.id} type="button" className="bb-row" onClick={() => setOpenId(p.id)}>
              <span className="bb-row__top">
                <CategoryChip category={p.category} />
                {p.pinned && !isExpired(p) && <span className="bb-pin">📌 {t('bulletin_pinned')}</span>}
                {isExpired(p) && <span className="bb-expired">{t('bulletin_expired')}</span>}
                {unread(p) && !isExpired(p) && <span className="bb-dot" aria-label={t('bulletin_unread')} />}
                <span className="bb-date">{shortDate(p.published_at, lang)}</span>
              </span>
              <span className={`bb-row__title${unread(p) ? ' bb-row__title--unread' : ''}`}>{postTitle(p, lang)}</span>
            </button>
          ))}
        </div>
        {dialogs}
      </div>
    )
  }

  return (
    <div className="bb">
      {header}
      <ReleaseDrafts />
      {active.length === 0 ? (
        <div className="bb-panel bb-empty-box">
          <div className="bb-empty-box__icon">📭</div>
          <p className="bb-empty">{t('bulletin_none')}</p>
        </div>
      ) : (
        <>
          <div className="bb-top">
            <section className="bb-focus">
              <div className="bb-focus__art">
                <span className="bb-focus__kicker">{t('bulletin_focus')}</span>
                <h2 className="bb-focus__title">{t('bulletin_focus_title')}</h2>
                <span className="bb-focus__sub">{t('bulletin_focus_sub', { n: focus.length })}</span>
              </div>
              <ol className="bb-focus__list">
                {focus.map(p => (
                  <li key={p.id}>
                    <button type="button" className="bb-headline" onClick={() => setOpenId(p.id)}>
                      <CategoryChip category={p.category} />
                      {p.pinned && <span className="bb-pin" aria-label={t('bulletin_pinned')}>📌</span>}
                      <span className={`bb-headline__title${unread(p) ? ' bb-headline__title--unread' : ''}`}>{postTitle(p, lang)}</span>
                      {unread(p) && <span className="bb-dot" aria-label={t('bulletin_unread')} />}
                      <span className="bb-date">{shortDate(p.published_at, lang)}</span>
                    </button>
                  </li>
                ))}
              </ol>
            </section>

            <aside className="bb-side">
              <div className="bb-side__h">{t('bulletin_latest')}</div>
              {latest.map(p => (
                <button key={p.id} type="button" className="bb-side__item" onClick={() => setOpenId(p.id)}>
                  <span className="bb-row__top">
                    <CategoryChip category={p.category} />
                    {p.pinned && <span className="bb-pin">📌</span>}
                    {unread(p) && <span className="bb-dot" aria-label={t('bulletin_unread')} />}
                    <span className="bb-date">{shortDate(p.published_at, lang)}</span>
                  </span>
                  <span className={`bb-side__title${unread(p) ? ' bb-side__title--unread' : ''}`}>{postTitle(p, lang)}</span>
                </button>
              ))}
              <button type="button" className="bb-more" onClick={() => setShowAll(true)}>{t('bulletin_view_all')} →</button>
            </aside>
          </div>

          {events.length > 0 && (
            <section>
              <div className="bb-events__h">🎉 {t('bulletin_events')}</div>
              <div className="bb-events">
                {events.map(p => (
                  <article key={p.id} className="bb-event">
                    <div className="bb-event__when">{shortDateTime(p.event_at, lang)}</div>
                    <button type="button" className="bb-event__title" onClick={() => setOpenId(p.id)}>{postTitle(p, lang)}</button>
                    {p.link_url
                      ? <a className="bb-link" href={p.link_url} target="_blank" rel="noreferrer">{linkLabel(p, lang, t)} →</a>
                      : <button type="button" className="bb-link" onClick={() => setOpenId(p.id)}>{t('bulletin_details')} →</button>}
                  </article>
                ))}
              </div>
            </section>
          )}
        </>
      )}
      {dialogs}
    </div>
  )
}
