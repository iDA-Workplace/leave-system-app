import { useEffect, useRef, useState } from 'react'
import { supabase } from '../../lib/supabase'
import { Button, Dialog, TextField, Textarea } from '../ui'
import { useToast } from '../../context/ToastContext'
import { useLanguage } from '../../context/LanguageContext'
import {
  announceMilestone, crossedMilestones, fetchTargets, fmtPct, posOf, roundPct, saveMilestoneYear, scaleMax, startNewYear,
} from '../../lib/milestones'
import { MilestoneTrack } from './MilestoneBar'

/**
 * 老闆編輯「升級之路」：達成率（拖拉把手或直接輸入，小數一位）、標題、目標金額（只有老闆看得到）、
 * 里程碑（%、emoji、文字、新增刪除、損益平衡點）、開始新年度。
 * 存好之後，如果跨過了 50% 以上的新里程碑 → 跳「恭喜達標」讓老闆決定要不要發。
 */
export default function MilestoneEditor({ year, onClose }) {
  const { t, lang } = useLanguage()
  const { showToast } = useToast()
  const [title, setTitle] = useState(year.title)
  const [pct, setPct] = useState(String(Number(year.current_pct)))
  const [target, setTarget] = useState('')
  const [points, setPoints] = useState(() => year.points.map(p => ({ ...p, key: p.id, pct: String(Number(p.pct)) })))
  const [saving, setSaving] = useState(false)
  const [celebrate, setCelebrate] = useState(null)
  const [newYear, setNewYear] = useState(false)
  const trackRef = useRef(null)
  const dragging = useRef(false)

  useEffect(() => {
    let alive = true
    fetchTargets().then(map => { if (alive && map[year.id] != null) setTarget(String(map[year.id])) })
    return () => { alive = false }
  }, [year.id])

  const validPoints = points.filter(p => p.pct !== '' && !Number.isNaN(Number(p.pct)))
  const preview = { ...year, title, current_pct: Number(pct) || 0, points: validPoints.map(p => ({ ...p, pct: Number(p.pct) })) }
  const max = scaleMax(preview.points)

  // 拖拉：把手跟著滑鼠／手指走，換算成 %（小數一位）；超過最右邊就停在最大的里程碑
  function fromPointer(e) {
    const box = trackRef.current?.getBoundingClientRect()
    if (!box) return
    const ratio = Math.max(0, Math.min(1, (e.clientX - box.left) / box.width))
    setPct(String(roundPct(ratio * max)))
  }
  const handle = (
    <button type="button" className="ms-trk__handle" style={{ left: `${posOf(Number(pct) || 0, max)}%` }}
      aria-label={t('ms_drag')} role="slider" aria-valuemin={0} aria-valuemax={max} aria-valuenow={Number(pct) || 0}
      onKeyDown={e => {
        const step = e.shiftKey ? 5 : 0.5
        if (e.key === 'ArrowRight' || e.key === 'ArrowUp') { e.preventDefault(); setPct(v => String(roundPct((Number(v) || 0) + step))) }
        if (e.key === 'ArrowLeft' || e.key === 'ArrowDown') { e.preventDefault(); setPct(v => String(Math.max(0, roundPct((Number(v) || 0) - step)))) }
      }} />
  )

  const setPoint = (key, patch) => setPoints(list => list.map(p => (p.key === key ? { ...p, ...patch } : p)))

  async function save() {
    const value = Number(pct)
    if (pct === '' || Number.isNaN(value) || value < 0) { showToast(t('ms_err_pct'), { tone: 'error' }); return }
    if (!title.trim()) { showToast(t('ms_err_title'), { tone: 'error' }); return }
    if (target !== '' && (Number.isNaN(Number(target)) || Number(target) < 0)) { showToast(t('ms_err_target'), { tone: 'error' }); return }
    if (points.length === 0) { showToast(t('ms_err_no_points'), { tone: 'error' }); return }
    if (points.some(p => p.pct === '' || Number.isNaN(Number(p.pct)) || Number(p.pct) < 0)) { showToast(t('ms_err_point_pct'), { tone: 'error' }); return }
    const pcts = points.map(p => roundPct(p.pct))
    if (new Set(pcts).size !== pcts.length) { showToast(t('ms_err_dup'), { tone: 'error' }); return }
    setSaving(true)
    try {
      const newPoints = points.map(p => ({ ...p, pct: roundPct(p.pct) }))
      await saveMilestoneYear(year, { title, current_pct: value, target_amount: target, points: newPoints }, year.points)
      const crossed = crossedMilestones(newPoints, Number(year.current_pct), roundPct(value))
      showToast(t('ms_saved'))
      if (crossed.length) setCelebrate({ point: crossed[crossed.length - 1], pct: roundPct(value) })
      else onClose()
    } catch (e) {
      showToast(t('ms_err_save', { msg: e.message }), { tone: 'error' })
    }
    setSaving(false)
  }

  if (celebrate) {
    return <CelebrateDialog year={{ ...year, title: title.trim() }} {...celebrate} onClose={onClose} />
  }
  if (newYear) {
    return <NewYearDialog year={year} onClose={() => setNewYear(false)} onDone={onClose} />
  }

  return (
    <Dialog
      size="lg"
      title={t('ms_edit_title')}
      labelledBy="ms-editor-title"
      onClose={() => !saving && onClose()}
      actions={(
        <>
          <Button variant="text" disabled={saving} onClick={() => setNewYear(true)}>{t('ms_new_year')}</Button>
          <span style={{ flex: 1 }} />
          <Button variant="text" disabled={saving} onClick={onClose}>{t('common_cancel')}</Button>
          <Button loading={saving} onClick={save}>{t('common_save')}</Button>
        </>
      )}
    >
      <div className="ms-editor">
        <MilestoneTrack year={preview} t={t} lang={lang} handle={handle} trackRef={trackRef} preview
          trackProps={{
            className: 'ms-trk ms-trk--drag',
            onPointerDown: e => { if (e.button !== 0) return; dragging.current = true; e.currentTarget.setPointerCapture(e.pointerId); fromPointer(e) },
            onPointerMove: e => { if (dragging.current) fromPointer(e) },
            onPointerUp: () => { dragging.current = false },
            onPointerCancel: () => { dragging.current = false },
          }} />
        <div className="ms-editor__row">
          <TextField type="number" label={t('ms_pct')} required value={pct} min={0} step={0.1} inputMode="decimal"
            onChange={e => setPct(e.target.value)} helper={t('ms_pct_hint')} />
          <TextField label={t('ms_title')} required value={title} maxLength={40} onChange={e => setTitle(e.target.value)} />
          <TextField type="number" label={t('ms_target')} value={target} min={0} step={1} inputMode="numeric"
            onChange={e => setTarget(e.target.value)} helper={t('ms_target_hint')} />
        </div>

        <div className="ms-editor__points">
          <div className="ui-field__label">{t('ms_points')}</div>
          <div className="ms-editor__hint">{t('ms_points_hint')}</div>
          {points.map(p => (
            <div key={p.key} className="ms-point">
              <label className="ms-point__pct">
                <input type="number" min={0} step={0.1} inputMode="decimal" value={p.pct} aria-label={t('ms_point_pct')}
                  onChange={e => setPoint(p.key, { pct: e.target.value })} />
                <span>%</span>
              </label>
              <input className="ms-point__emoji" value={p.emoji} maxLength={8} placeholder="🎯" aria-label={t('ms_point_emoji')}
                onChange={e => setPoint(p.key, { emoji: e.target.value })} />
              <input className="ms-point__label" value={p.label} maxLength={20} placeholder={t('ms_point_label_ph')} aria-label={t('ms_point_label')}
                onChange={e => setPoint(p.key, { label: e.target.value })} />
              <label className="ui-checkbox ms-point__be">
                <input type="radio" name="ms-breakeven" checked={!!p.is_breakeven}
                  onChange={() => setPoints(list => list.map(x => ({ ...x, is_breakeven: x.key === p.key })))} />
                <span>{t('ms_breakeven')}</span>
              </label>
              <button type="button" className="ms-point__del" aria-label={t('ms_point_delete')}
                onClick={() => setPoints(list => list.filter(x => x.key !== p.key))}>✕</button>
            </div>
          ))}
          <div className="ms-editor__row">
            <Button size="sm" variant="outlined" onClick={() => setPoints(list => [...list, { key: crypto.randomUUID(), pct: '', emoji: '', label: '', is_breakeven: false }])}>
              ＋ {t('ms_point_add')}
            </Button>
            {points.some(p => p.is_breakeven) && (
              <button type="button" className="bb-link" onClick={() => setPoints(list => list.map(x => ({ ...x, is_breakeven: false })))}>{t('ms_breakeven_clear')}</button>
            )}
          </div>
        </div>
      </div>
    </Dialog>
  )
}

/** 恭喜達標：老闆決定要不要發、發什麼、tag 誰。發的話 → 活動群組＋App 推播 */
function CelebrateDialog({ year, point, pct, onClose }) {
  const { t } = useLanguage()
  const { showToast } = useToast()
  const [text, setText] = useState(() => t('ms_celebrate_default', {
    title: year.title, pct: fmtPct(pct), milestone: `${point.emoji ? `${point.emoji} ` : ''}${point.label || fmtPct(point.pct)}`, mpct: fmtPct(point.pct),
  }))
  const [mode, setMode] = useState('channel')
  const [picked, setPicked] = useState([])
  const [people, setPeople] = useState([])
  const [query, setQuery] = useState('')
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    let alive = true
    supabase.from('users').select('id, full_name, department, slack_user_id').or('is_active.is.null,is_active.eq.true').order('full_name')
      .then(({ data }) => { if (alive) setPeople(data || []) })
    return () => { alive = false }
  }, [])

  async function send() {
    if (!text.trim()) { showToast(t('ms_err_text'), { tone: 'error' }); return }
    if (mode === 'people' && picked.length === 0) { showToast(t('bulletin_err_mention'), { tone: 'error' }); return }
    setBusy(true)
    try {
      await announceMilestone(year.id, { text: text.trim(), mention_mode: mode, mention_user_ids: mode === 'people' ? picked : [] })
      showToast(t('ms_celebrate_sent'))
      onClose()
    } catch (e) {
      showToast(t('ms_err_send', { msg: e.message }), { tone: 'error' })
      setBusy(false)
    }
  }

  return (
    <Dialog
      title={`🎉 ${t('ms_celebrate_title')}`}
      labelledBy="ms-celebrate-title"
      onClose={() => !busy && onClose()}
      actions={(
        <>
          <Button variant="text" disabled={busy} onClick={onClose}>{t('ms_celebrate_skip')}</Button>
          <Button loading={busy} onClick={send}>{t('ms_celebrate_send')}</Button>
        </>
      )}
    >
      <div className="ms-editor">
        <p className="ms-celebrate__lead">{t('ms_celebrate_lead', { milestone: `${point.emoji || ''} ${point.label || ''}`.trim() || fmtPct(point.pct), mpct: fmtPct(point.pct) })}</p>
        <Textarea label={t('ms_celebrate_text')} rows={4} maxLength={1000} value={text} onChange={e => setText(e.target.value)} />
        <div className="bb-route__pick" role="radiogroup" aria-label={t('bulletin_mention')}>
          <span className="ui-field__label">{t('bulletin_mention')}</span>
          {['none', 'channel', 'people'].map(v => (
            <label key={v} className="ui-checkbox">
              <input type="radio" name="ms-mention" checked={mode === v} onChange={() => setMode(v)} />
              <span>{t(`bulletin_mention_${v}`)}</span>
            </label>
          ))}
        </div>
        {mode === 'people' && (
          <div className="bb-people">
            <input className="bb-search bb-people__search" type="search" value={query} placeholder={t('bulletin_mention_search')} onChange={e => setQuery(e.target.value)} />
            <div className="bb-people__list">
              {people
                .filter(u => !query.trim() || `${u.full_name} ${u.department || ''}`.toLowerCase().includes(query.trim().toLowerCase()))
                .map(u => (
                  <label key={u.id} className={`ui-checkbox bb-people__row${u.slack_user_id ? '' : ' bb-people__row--off'}`}>
                    <input type="checkbox" disabled={!u.slack_user_id} checked={picked.includes(u.id)}
                      onChange={e => setPicked(list => (e.target.checked ? [...list, u.id] : list.filter(x => x !== u.id)))} />
                    <span>{u.full_name}{u.department ? `（${u.department}）` : ''}{u.slack_user_id ? '' : ` — ${t('bulletin_mention_no_slack')}`}</span>
                  </label>
                ))}
            </div>
          </div>
        )}
        <div className="bb-route__note">{t('ms_celebrate_note')}</div>
      </div>
    </Dialog>
  )
}

/** 開始新年度：舊年度結算保留，新年度從 0% 開始、里程碑沿用 */
function NewYearDialog({ year, onClose, onDone }) {
  const { t } = useLanguage()
  const { showToast } = useToast()
  const next = Number(year.year) + 1
  const [y, setY] = useState(String(next))
  const [title, setTitle] = useState(`${next} 升級之路`)
  const [target, setTarget] = useState('')
  const [busy, setBusy] = useState(false)

  async function go() {
    if (!/^\d{4}$/.test(y) || !title.trim()) { showToast(t('ms_err_new_year'), { tone: 'error' }); return }
    setBusy(true)
    try {
      await startNewYear(y, title, target)
      showToast(t('ms_new_year_done', { year: y }))
      onDone()
    } catch (e) {
      showToast(t('ms_err_save', { msg: e.message }), { tone: 'error' })
      setBusy(false)
    }
  }

  return (
    <Dialog
      title={t('ms_new_year')}
      labelledBy="ms-new-year-title"
      onClose={() => !busy && onClose()}
      actions={(
        <>
          <Button variant="text" disabled={busy} onClick={onClose}>{t('common_cancel')}</Button>
          <Button loading={busy} onClick={go}>{t('ms_new_year_go')}</Button>
        </>
      )}
    >
      <div className="ms-editor">
        <p className="ms-celebrate__lead">{t('ms_new_year_lead', { title: year.title, pct: fmtPct(year.current_pct) })}</p>
        <div className="ms-editor__row">
          <TextField type="number" label={t('ms_year')} required value={y} onChange={e => setY(e.target.value)} />
          <TextField label={t('ms_title')} required value={title} maxLength={40} onChange={e => setTitle(e.target.value)} />
          <TextField type="number" label={t('ms_target')} value={target} min={0} onChange={e => setTarget(e.target.value)} helper={t('ms_target_hint')} />
        </div>
      </div>
    </Dialog>
  )
}
