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

/**
 * 進度條本體（首頁、編輯畫面的預覽共用）。handle 有給的話換成可以拖拉的把手（編輯用）。
 * 手機（2026-12 使用者選 M3「只標重點」）：里程碑是線上的小點＋%，只有「剛達成」和「下一站」顯示 emoji；
 * 其他的點一下才跳出 emoji 和文字；不標目前位置的紅圈（看標題旁的大數字）。電腦版照舊（X 款）。
 */
export function MilestoneTrack({ year, t, lang, actions = null, handle = null, trackRef = null, trackProps = null, preview = false }) {
  const [open, setOpen] = useState(null)
  const points = year.points || []
  const max = scaleMax(points)
  const be = breakevenPct(points)
  const cur = Number(year.current_pct)
  const at = posOf(cur, max)
  const reached = points.filter(p => Number(p.pct) <= cur)
  const justDone = reached.length ? Number(reached[reached.length - 1].pct) : null
  const next = points.find(p => Number(p.pct) > cur)
  const nextPct = next ? Number(next.pct) : null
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
          const cls = [
            cur >= pct ? 'is-done' : '', be != null && pct > be ? 'is-gold' : '',
            pct === justDone || pct === nextPct ? 'is-key' : '', open === pct ? 'is-open' : '',
          ].join(' ')
          const desc = `${fmtPct(pct)} ${p.emoji || ''} ${p.label || ''}`.trim()
          return (
            <button key={p.id || `n-${pct}`} type="button" className={`ms-m ${cls}`} style={{ left: `${posOf(pct, max)}%` }}
              title={desc} aria-label={desc} onClick={() => setOpen(o => (o === pct ? null : pct))}>
              <span className="ms-m__c">{p.emoji || <i />}</span>
              <span className="ms-m__e" aria-hidden="true">{p.emoji}</span>
              <span className="ms-m__dot" aria-hidden="true" />
              <span className="ms-m__p">{fmtPct(pct)}</span>
              {p.label && <span className="ms-m__q">{p.label}</span>}
              {open === pct && (p.emoji || p.label) && <span className="ms-m__tip">{`${p.emoji || ''} ${p.label || ''}`.trim()}</span>}
            </button>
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
