import { useEffect, useState } from 'react'
import { Navigate } from 'react-router-dom'
import { Button, Card, PageHeader, Select, Skeleton } from '../components/ui'
import { useToast } from '../context/ToastContext'
import { useLanguage } from '../context/LanguageContext'
import { buildRows, fetchHistory, fetchTargets, fetchYears, fmtPct, fullDate, isBoss, reachedDates, roundPct } from '../lib/milestones'
import { BarChart, ProgressChart } from '../components/milestones/MilestoneCharts'
import { svgToPng } from '../lib/chartImage'
import '../components/milestones/Milestones.css'
import './MilestoneReport.css'

/**
 * 升級之路的年度報表（2026-12，只有老闆）。
 *   · 每個年度：目標金額、達成率（結算或進行中）、實際業績（目標 × 達成率）
 *   · 跟前一年比：達成率差幾個百分點、相對成長率；金額差多少、成長率
 *   · 圖：各年度達成率、各年度實際業績、某一年的達成率變化與各里程碑達成日
 *   · 匯出 Excel（可選某一年或全部，含圖）、列印／存成 PDF
 */

const NTD = v => (v == null ? '—' : `NT$ ${Math.round(v).toLocaleString('en-US')}`)
const signed = (v, unit) => (v == null ? '—' : `${v > 0 ? '+' : ''}${roundPct(v).toLocaleString('en-US', { maximumFractionDigits: 1 })}${unit}`)
const signedNTD = v => (v == null ? '—' : `${v > 0 ? '+' : v < 0 ? '−' : ''}NT$ ${Math.abs(Math.round(v)).toLocaleString('en-US')}`)
/** 圖的刻度：金額用「萬」 */
const wan = v => `${Math.round(v / 10000).toLocaleString('en-US')} 萬`

export default function MilestoneReport({ userProfile }) {
  const { t, lang } = useLanguage()
  const { showToast } = useToast()
  const [data, setData] = useState(null)
  const [picked, setPicked] = useState('')
  const [scope, setScope] = useState('all')
  const [busy, setBusy] = useState(false)
  const boss = isBoss(userProfile)

  useEffect(() => {
    if (!boss) return undefined
    let alive = true
    ;(async () => {
      const years = await fetchYears()
      const [targets, history] = await Promise.all([fetchTargets(), fetchHistory(years.map(y => y.id))])
      if (alive) setData({ years, targets, history })
    })()
    return () => { alive = false }
  }, [boss])

  if (!boss) return <Navigate to="/" replace />
  if (!data) return <div className="msr"><PageHeader title={t('ms_report_title')} /><Skeleton height="420px" /></div>

  const rows = buildRows(data.years, data.targets)
  const sel = data.years.find(y => y.id === picked) || data.years.find(y => y.is_current) || data.years[data.years.length - 1]
  const selHistory = sel ? data.history.filter(h => h.year_id === sel.id) : []
  const reached = sel ? reachedDates(sel, data.history) : []
  const dateOf = iso => (iso ? fullDate(iso, lang) : '—')

  async function exportExcel() {
    setBusy(true)
    try {
      const { default: ExcelJS } = await import('exceljs')
      const wb = new ExcelJS.Workbook()
      const chosen = scope === 'all' ? rows : rows.filter(r => r.id === scope)
      const yearsChosen = chosen.map(r => r.year_obj)

      // 1. 年度總覽（含跟前一年比較）＋圖
      const ws = wb.addWorksheet(t('ms_x_sheet_summary'))
      ws.columns = [
        { header: t('ms_col_year'), key: 'year', width: 8 },
        { header: t('ms_col_title'), key: 'title', width: 22 },
        { header: t('ms_col_status'), key: 'status', width: 10 },
        { header: t('ms_col_target'), key: 'target', width: 16 },
        { header: t('ms_col_final'), key: 'final', width: 12 },
        { header: t('ms_col_actual'), key: 'actual', width: 16 },
        { header: t('ms_col_pts'), key: 'pts', width: 16 },
        { header: t('ms_col_rel'), key: 'rel', width: 16 },
        { header: t('ms_col_amt'), key: 'amt', width: 18 },
        { header: t('ms_col_amtrel'), key: 'amtrel', width: 16 },
      ]
      for (const r of chosen) {
        ws.addRow({
          year: r.year, title: r.title, status: r.ongoing ? t('ms_ongoing') : t('ms_closed'),
          target: r.target, final: r.final / 100, actual: r.actual == null ? null : Math.round(r.actual),
          pts: r.ptsDiff == null ? null : roundPct(r.ptsDiff), rel: r.relDiff == null ? null : r.relDiff / 100,
          amt: r.amtDiff == null ? null : Math.round(r.amtDiff), amtrel: r.amtRel == null ? null : r.amtRel / 100,
        })
      }
      ws.getRow(1).font = { bold: true }
      ws.getColumn('target').numFmt = '#,##0'
      ws.getColumn('actual').numFmt = '#,##0'
      ws.getColumn('amt').numFmt = '+#,##0;-#,##0;0'
      ws.getColumn('final').numFmt = '0.0%'
      ws.getColumn('rel').numFmt = '+0.0%;-0.0%;0.0%'
      ws.getColumn('amtrel').numFmt = '+0.0%;-0.0%;0.0%'
      ws.getColumn('pts').numFmt = '+0.0" pt";-0.0" pt";0.0" pt"'
      let at = chosen.length + 3
      for (const [id, title] of [['msr-chart-pct', t('ms_chart_pct')], ['msr-chart-amt', t('ms_chart_amt')]]) {
        const png = await svgToPng(id)
        if (!png) continue
        ws.getCell(at, 1).value = title
        ws.getCell(at, 1).font = { bold: true, size: 13 }
        const img = wb.addImage({ base64: png.base64, extension: 'png' })
        ws.addImage(img, { tl: { col: 0, row: at }, ext: { width: png.width, height: png.height } })
        at += Math.ceil(png.height / 20) + 2
      }

      // 2. 里程碑與達成日
      const wm = wb.addWorksheet(t('ms_x_sheet_points'))
      wm.columns = [
        { header: t('ms_col_year'), key: 'year', width: 8 },
        { header: t('ms_col_milestone'), key: 'pct', width: 12 },
        { header: t('ms_col_emoji'), key: 'emoji', width: 8 },
        { header: t('ms_col_label'), key: 'label', width: 18 },
        { header: t('ms_breakeven'), key: 'be', width: 10 },
        { header: t('ms_col_reached'), key: 'reached', width: 16 },
      ]
      for (const y of yearsChosen) {
        for (const p of reachedDates(y, data.history)) {
          wm.addRow({ year: y.year, pct: Number(p.pct) / 100, emoji: p.emoji, label: p.label, be: p.is_breakeven ? '✓' : '', reached: p.reached_at ? new Date(p.reached_at) : t('ms_not_reached') })
        }
      }
      wm.getRow(1).font = { bold: true }
      wm.getColumn('pct').numFmt = '0.0%'
      wm.getColumn('reached').numFmt = 'yyyy/mm/dd'

      // 3. 調整紀錄
      const wh = wb.addWorksheet(t('ms_x_sheet_history'))
      wh.columns = [
        { header: t('ms_col_year'), key: 'year', width: 8 },
        { header: t('ms_col_date'), key: 'date', width: 20 },
        { header: t('ms_col_final'), key: 'pct', width: 12 },
        { header: t('ms_col_by'), key: 'by', width: 14 },
      ]
      const yearOf = Object.fromEntries(data.years.map(y => [y.id, y.year]))
      for (const h of data.history.filter(h => yearsChosen.some(y => y.id === h.year_id))) {
        wh.addRow({ year: yearOf[h.year_id], date: new Date(h.changed_at), pct: h.pct / 100, by: h.changer?.full_name || '' })
      }
      wh.getRow(1).font = { bold: true }
      wh.getColumn('date').numFmt = 'yyyy/mm/dd hh:mm'
      wh.getColumn('pct').numFmt = '0.0%'

      const buf = await wb.xlsx.writeBuffer()
      const url = URL.createObjectURL(new Blob([buf], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }))
      const a = document.createElement('a')
      a.href = url
      a.download = `${t('ms_x_filename')}_${scope === 'all' ? t('ms_x_all') : rows.find(r => r.id === scope)?.year}.xlsx`
      document.body.appendChild(a)   // 沒放進頁面的連結，有些瀏覽器會忽略檔名
      a.click()
      a.remove()
      setTimeout(() => URL.revokeObjectURL(url), 2000)
    } catch (e) {
      showToast(t('ms_err_export', { msg: e.message }), { tone: 'error' })
    }
    setBusy(false)
  }

  return (
    <div className="msr">
      <PageHeader title={t('ms_report_title')} />
      <div className="msr-tools">
        <Select label={t('ms_export_scope')} value={scope} onChange={e => setScope(e.target.value)}>
          <option value="all">{t('ms_x_all')}</option>
          {[...rows].reverse().map(r => <option key={r.id} value={r.id}>{r.year}</option>)}
        </Select>
        <Button loading={busy} onClick={exportExcel}>⬇ {t('ms_export_excel')}</Button>
        <Button variant="outlined" onClick={() => window.print()}>🖨 {t('ms_print')}</Button>
      </div>
      <p className="msr-note">{t('ms_report_note')}</p>

      <div className="msr-print">
        <h1 className="msr-print__title">{t('ms_report_title')}</h1>
        <Card className="msr-card">
          <h3 className="msr-h">{t('ms_summary')}</h3>
          <div className="msr-table-wrap">
            <table className="msr-table">
              <thead>
                <tr>
                  <th>{t('ms_col_year')}</th><th>{t('ms_col_target')}</th><th>{t('ms_col_final')}</th><th>{t('ms_col_actual')}</th>
                  <th>{t('ms_col_pts')}</th><th>{t('ms_col_rel')}</th><th>{t('ms_col_amt')}</th><th>{t('ms_col_amtrel')}</th>
                </tr>
              </thead>
              <tbody>
                {[...rows].reverse().map(r => (
                  <tr key={r.id}>
                    <td><strong>{r.year}</strong><div className="msr-sub">{r.title}{r.ongoing ? `・${t('ms_ongoing')}` : ''}</div></td>
                    <td>{NTD(r.target)}</td>
                    <td><strong>{fmtPct(r.final)}</strong></td>
                    <td>{NTD(r.actual)}</td>
                    <td className={tone(r.ptsDiff)}>{signed(r.ptsDiff, ' pt')}</td>
                    <td className={tone(r.relDiff)}>{signed(r.relDiff, '%')}</td>
                    <td className={tone(r.amtDiff)}>{signedNTD(r.amtDiff)}</td>
                    <td className={tone(r.amtRel)}>{signed(r.amtRel, '%')}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p className="msr-note">{t('ms_compare_note')}</p>
        </Card>

        <div className="msr-grid">
          <Card className="msr-card">
            <h3 className="msr-h">{t('ms_chart_pct')}</h3>
            <BarChart id="msr-chart-pct" ariaLabel={t('ms_chart_pct')}
              data={rows.map(r => ({ key: r.id, label: String(r.year), value: r.final, text: `${r.year}：${fmtPct(r.final)}${r.ptsDiff != null ? `（${signed(r.ptsDiff, ' pt')}）` : ''}` }))}
              format={v => fmtPct(v)} refLine={{ value: 100, text: '100%' }} />
          </Card>
          <Card className="msr-card">
            <h3 className="msr-h">{t('ms_chart_amt')}</h3>
            {rows.some(r => r.actual != null) ? (
              <BarChart id="msr-chart-amt" ariaLabel={t('ms_chart_amt')}
                data={rows.map(r => ({ key: r.id, label: String(r.year), value: r.actual, text: `${r.year}：${NTD(r.actual)}${r.amtRel != null ? `（${signed(r.amtRel, '%')}）` : ''}` }))}
                format={v => wan(v)} />
            ) : <p className="msr-empty">{t('ms_no_target')}</p>}
          </Card>
        </div>

        {sel && (
          <Card className="msr-card">
            <div className="msr-head">
              <h3 className="msr-h">{t('ms_chart_progress', { title: sel.title })}</h3>
              <Select label={t('ms_col_year')} value={sel.id} onChange={e => setPicked(e.target.value)}>
                {[...data.years].reverse().map(y => <option key={y.id} value={y.id}>{y.year}</option>)}
              </Select>
            </div>
            <ProgressChart id="msr-chart-progress" ariaLabel={t('ms_chart_progress', { title: sel.title })}
              history={selHistory} points={sel.points} start={sel.started_at} end={sel.ended_at || new Date().toISOString()}
              fmtPct={fmtPct} fmtDate={dateOf} />
            <table className="msr-table msr-table--small">
              <thead><tr><th>{t('ms_col_milestone')}</th><th>{t('ms_col_label')}</th><th>{t('ms_col_reached')}</th></tr></thead>
              <tbody>
                {reached.map(p => (
                  <tr key={p.id}>
                    <td><strong>{fmtPct(p.pct)}</strong> {p.emoji}</td>
                    <td>{p.label}{p.is_breakeven ? `（${t('ms_breakeven')}）` : ''}</td>
                    <td>{p.reached_at ? dateOf(p.reached_at) : <span className="msr-sub">{t('ms_not_reached')}</span>}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </Card>
        )}
      </div>
    </div>
  )
}

const tone = v => (v == null || v === 0 ? '' : v > 0 ? 'msr-up' : 'msr-down')
