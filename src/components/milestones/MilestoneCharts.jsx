import { useState } from 'react'

/**
 * 年度報表的圖（2026-12）。手刻 SVG，不另外裝圖表套件；匯出 Excel 時把同一張 SVG 轉成圖片放進去。
 * 單一數列 → 一個顏色（品牌紅，已用 dataviz 的 validate_palette 檢查過淺色、深色背景），不放圖例；
 * 數字直接標在長條上方；滑過去有提示。文字一律用文字色，不用數列色。
 */

const MARK = '#fc4237'
const pad = { top: 28, right: 16, bottom: 36, left: 56 }

/** 刻度：大約 4 格，每格是 1、2、2.5、5 × 10ⁿ，最上面一格剛好蓋過最大值 */
function niceTicks(v) {
  const raw = Math.max(v, 1) / 4
  const p = 10 ** Math.floor(Math.log10(raw))
  const step = [1, 2, 2.5, 5, 10].map(m => m * p).find(s => s >= raw)
  const max = Math.ceil(Math.max(v, 1) / step) * step
  const ticks = []
  for (let x = 0; x <= max + 1e-9; x += step) ticks.push(x)
  return { max, ticks }
}

/** 長條圖：data = [{ key, label, value, text }]；ref = 參考線 { value, text } */
export function BarChart({ id, data, width: W = 520, height = 260, format, refLine, ariaLabel }) {
  const [hover, setHover] = useState(null)
  const values = data.map(d => d.value ?? 0)
  const { max, ticks } = niceTicks(Math.max(...values, refLine?.value ?? 0) * 1.08)
  const iw = W - pad.left - pad.right
  const ih = height - pad.top - pad.bottom
  const step = iw / Math.max(1, data.length)
  const bw = Math.min(64, step * 0.56)
  const y = v => pad.top + ih - (v / max) * ih
  return (
    <div className="ms-chart">
      <svg id={id} viewBox={`0 0 ${W} ${height}`} width="100%" role="img" aria-label={ariaLabel} xmlns="http://www.w3.org/2000/svg"
        style={{ fontFamily: "Jost, 'Noto Sans TC', 'PingFang TC', sans-serif" }}>
        <rect x="0" y="0" width={W} height={height} style={{ fill: 'var(--ms-chart-bg, #fff)' }} />
        {ticks.map(v => (
          <g key={v}>
            <line x1={pad.left} x2={W - pad.right} y1={y(v)} y2={y(v)} style={{ stroke: 'var(--ms-chart-grid, #ececee)' }} strokeWidth="1" />
            <text x={pad.left - 8} y={y(v) + 4} textAnchor="end" fontSize="11" style={{ fill: 'var(--ms-chart-muted, #72708f)' }}>{format(v, true)}</text>
          </g>
        ))}
        {refLine && refLine.value <= max && (
          <g>
            <line x1={pad.left} x2={W - pad.right} y1={y(refLine.value)} y2={y(refLine.value)} style={{ stroke: 'var(--ms-chart-muted, #72708f)' }} strokeDasharray="4 4" strokeWidth="1.5" />
            <text x={W - pad.right} y={y(refLine.value) - 5} textAnchor="end" fontSize="11" style={{ fill: 'var(--ms-chart-muted, #72708f)' }}>{refLine.text}</text>
          </g>
        )}
        {data.map((d, i) => {
          const cx = pad.left + step * i + step / 2
          const v = d.value
          return (
            <g key={d.key} onMouseEnter={() => setHover(i)} onMouseLeave={() => setHover(null)}>
              <rect x={cx - step / 2} y={pad.top} width={step} height={ih} fill="transparent" />
              {v != null && v > 0 && (
                <path d={barPath(cx - bw / 2, y(v), bw, pad.top + ih - y(v))} fill={MARK} opacity={hover == null || hover === i ? 1 : 0.55} />
              )}
              <text x={cx} y={v != null ? y(v) - 7 : pad.top + ih - 7} textAnchor="middle" fontSize="12" fontWeight="700" style={{ fill: 'var(--ms-chart-text, #18181b)' }}>
                {v == null ? '—' : format(v)}
              </text>
              <text x={cx} y={height - 12} textAnchor="middle" fontSize="12" style={{ fill: 'var(--ms-chart-text, #18181b)' }}>{d.label}</text>
            </g>
          )
        })}
        <line x1={pad.left} x2={W - pad.right} y1={pad.top + ih} y2={pad.top + ih} style={{ stroke: 'var(--ms-chart-axis, #c7c6d2)' }} strokeWidth="1" />
      </svg>
      {hover != null && data[hover]?.text && (
        <div className="ms-chart__tip" style={{ left: `${((pad.left + step * hover + step / 2) / W) * 100}%` }}>{data[hover].text}</div>
      )}
    </div>
  )
}

/** 只有上面兩個角是圓的長條（4px） */
function barPath(x, y, w, h) {
  const r = Math.min(4, w / 2, h)
  return `M${x},${y + h} V${y + r} Q${x},${y} ${x + r},${y} H${x + w - r} Q${x + w},${y} ${x + w},${y + r} V${y + h} Z`
}

/**
 * 一個年度裡達成率的變化（階梯線：每次調整後維持到下一次）。
 * history = [{ changed_at, pct }]；points = 里程碑（虛線）；end = 線畫到哪天（進行中＝今天）
 */
export function ProgressChart({ id, history, points, start, end, width: W = 1040, height = 300, ariaLabel, fmtDate, fmtPct }) {
  const [hover, setHover] = useState(null)
  const iw = W - pad.left - pad.right - 70
  const ih = height - pad.top - pad.bottom
  const t0 = new Date(start).getTime()
  const lastChange = history.length ? new Date(history[history.length - 1].changed_at).getTime() : t0
  const t1 = Math.max(new Date(end).getTime(), lastChange, t0 + 86400000)
  const { max: maxPct, ticks } = niceTicks(Math.max(100, ...history.map(h => h.pct), ...points.map(p => Number(p.pct))) * 1.05)
  const x = t => pad.left + ((new Date(t).getTime() - t0) / (t1 - t0)) * iw
  const y = v => pad.top + ih - (v / maxPct) * ih
  const pts = history.length ? history : [{ changed_at: start, pct: 0 }]
  let d = `M${x(pts[0].changed_at)},${y(pts[0].pct)}`
  for (let i = 1; i < pts.length; i++) d += ` H${x(pts[i].changed_at)} V${y(pts[i].pct)}`
  d += ` H${x(t1)}`
  const months = []
  const m0 = new Date(t0)
  for (let m = new Date(m0.getFullYear(), m0.getMonth() + 1, 1); m.getTime() <= t1; m = new Date(m.getFullYear(), m.getMonth() + 1, 1)) months.push(m)
  const labelEvery = Math.ceil(months.length / 6) || 1

  function onMove(e) {
    const box = e.currentTarget.getBoundingClientRect()
    const px = ((e.clientX - box.left) / box.width) * W
    let idx = 0
    for (let i = 0; i < pts.length; i++) if (x(pts[i].changed_at) <= px) idx = i
    setHover({ idx, px: Math.max(pad.left, Math.min(pad.left + iw, px)) })
  }

  return (
    <div className="ms-chart">
      <svg id={id} viewBox={`0 0 ${W} ${height}`} width="100%" role="img" aria-label={ariaLabel} xmlns="http://www.w3.org/2000/svg"
        style={{ fontFamily: "Jost, 'Noto Sans TC', 'PingFang TC', sans-serif" }}
        onMouseMove={onMove} onMouseLeave={() => setHover(null)}>
        <rect x="0" y="0" width={W} height={height} style={{ fill: 'var(--ms-chart-bg, #fff)' }} />
        {ticks.map(v => (
          <g key={v}>
            <line x1={pad.left} x2={pad.left + iw} y1={y(v)} y2={y(v)} style={{ stroke: 'var(--ms-chart-grid, #ececee)' }} strokeWidth="1" />
            <text x={pad.left - 8} y={y(v) + 4} textAnchor="end" fontSize="11" style={{ fill: 'var(--ms-chart-muted, #72708f)' }}>{fmtPct(v)}</text>
          </g>
        ))}
        {points.filter(p => Number(p.pct) > 0 && Number(p.pct) <= maxPct).map(p => (
          <g key={p.id || p.pct}>
            <line x1={pad.left} x2={pad.left + iw} y1={y(p.pct)} y2={y(p.pct)} style={{ stroke: 'var(--ms-chart-muted, #72708f)' }} strokeDasharray="3 4" strokeWidth="1" opacity=".7" />
            <text x={pad.left + iw + 6} y={y(p.pct) + 4} fontSize="11" style={{ fill: 'var(--ms-chart-muted, #72708f)' }}>{`${p.emoji || ''} ${fmtPct(p.pct)}`.trim()}</text>
          </g>
        ))}
        {months.map((m, i) => (i % labelEvery === 0 ? (
          <text key={m.getTime()} x={x(m)} y={height - 12} textAnchor="middle" fontSize="11" style={{ fill: 'var(--ms-chart-muted, #72708f)' }}>{`${m.getMonth() + 1}月`}</text>
        ) : null))}
        <line x1={pad.left} x2={pad.left + iw} y1={pad.top + ih} y2={pad.top + ih} style={{ stroke: 'var(--ms-chart-axis, #c7c6d2)' }} strokeWidth="1" />
        <path d={d} fill="none" stroke={MARK} strokeWidth="2" strokeLinejoin="round" />
        {pts.map((h, i) => <circle key={i} cx={x(h.changed_at)} cy={y(h.pct)} r="4" fill={MARK} style={{ stroke: 'var(--ms-chart-bg, #fff)' }} strokeWidth="2" />)}
        {hover && (
          <line x1={hover.px} x2={hover.px} y1={pad.top} y2={pad.top + ih} style={{ stroke: 'var(--ms-chart-muted, #72708f)' }} strokeWidth="1" />
        )}
      </svg>
      {hover && (
        <div className="ms-chart__tip" style={{ left: `${(hover.px / W) * 100}%` }}>
          {fmtDate(pts[hover.idx].changed_at)}：{fmtPct(pts[hover.idx].pct)}
          {pts[hover.idx].changer?.full_name ? `（${pts[hover.idx].changer.full_name}）` : ''}
        </div>
      )}
    </div>
  )
}
