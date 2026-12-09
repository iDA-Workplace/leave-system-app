import { useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { useLanguage } from '../../context/LanguageContext'
import {
  MILESTONE_EVENT, breakevenPct, fetchCurrentYear, fmtPct, fullDate, isBoss, posOf, scaleMax,
} from '../../lib/milestones'
import MilestoneEditor from './MilestoneEditor'
import './Milestones.css'

/**
 * 公告欄最上面的「升級之路」（2026-12 使用者選的 X 款：白底＋圓章坐在細線上）。
 * 全公司看得到；老闆多了「編輯」「年度報表」。
 */
export default function MilestoneBar({ userProfile }) {
  const { t, lang } = useLanguage()
  const [year, setYear] = useState(undefined)
  const [editing, setEditing] = useState(false)
  const boss = isBoss(userProfile)

  useEffect(() => {
    let alive = true
    const load = () => fetchCurrentYear().then(y => { if (alive) setYear(y || null) })
    load()
    window.addEventListener(MILESTONE_EVENT, load)
    return () => { alive = false; window.removeEventListener(MILESTONE_EVENT, load) }
  }, [])

  if (year === undefined) return <div className="ms-bar ms-bar--loading" />
  if (!year) return null

  return (
    <>
      <MilestoneTrack year={year} t={t} lang={lang}
        actions={boss && (
          <span className="ms-bar__actions">
            <button type="button" className="ms-bar__btn" onClick={() => setEditing(true)}>✏️ {t('ms_edit')}</button>
            <Link className="ms-bar__btn" to="/milestones">📊 {t('ms_report')}</Link>
          </span>
        )} />
      {editing && <MilestoneEditor year={year} onClose={() => setEditing(false)} />}
    </>
  )
}

/** 進度條本體（首頁、編輯畫面的預覽共用）。handle 有給的話換成可以拖拉的把手（編輯用） */
export function MilestoneTrack({ year, t, lang, actions = null, handle = null, trackRef = null, trackProps = null, preview = false }) {
  const points = year.points || []
  const max = scaleMax(points)
  const be = breakevenPct(points)
  const cur = Number(year.current_pct)
  const at = posOf(cur, max)
  return (
    <section className={`ms-bar${preview ? ' ms-bar--preview' : ''}`} aria-label={year.title}>
      <div className="ms-bar__ttl">
        <div className="ms-bar__title">🏁 {year.title}</div>
        <div className="ms-bar__big">{fmtPct(cur)}</div>
        {!preview && <div className="ms-bar__upd">{t('ms_updated', { date: fullDate(year.updated_at, lang) })}</div>}
        {actions}
      </div>
      <div className="ms-trk" ref={trackRef} {...trackProps}>
        <div className="ms-trk__base">
          {be != null && be < max && <div className="ms-trk__gold" style={{ left: `${posOf(be, max)}%` }} />}
          <div className="ms-trk__fill" style={{ width: `${at}%` }} />
        </div>
        {points.map(p => {
          const pct = Number(p.pct)
          const cls = [cur >= pct ? 'is-done' : '', be != null && pct > be ? 'is-gold' : ''].join(' ')
          return (
            <div key={p.id || `n-${pct}`} className={`ms-m ${cls}`} style={{ left: `${posOf(pct, max)}%` }}
              title={`${fmtPct(pct)} ${p.emoji || ''} ${p.label || ''}`.trim()}>
              <div className="ms-m__c">{p.emoji || <i />}</div>
              <div className="ms-m__p">{fmtPct(pct)}</div>
              {p.label && <div className="ms-m__q">{p.label}</div>}
            </div>
          )
        })}
        {handle || (
          <>
            <div className="ms-trk__flag" style={{ left: `${at}%` }}>{t('ms_now', { pct: fmtPct(cur) })}</div>
            <div className="ms-trk__pin" style={{ left: `${at}%` }} />
          </>
        )}
      </div>
    </section>
  )
}
