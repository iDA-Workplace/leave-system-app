import { supabase } from './supabase'

/**
 * 年度業績里程碑「升級之路」（2026-12）。規則見 migration 20261212_milestones.sql。
 *   · 全公司看得到 %；只有老闆能改（達成率小數一位、里程碑、損益平衡點、標題、目標金額）
 *   · 目標金額、調整紀錄只有老闆讀得到（資料庫擋）
 *   · 跨過 50% 以上的新里程碑 → 網站跳「恭喜達標」，老闆決定要不要發到活動群組＋推播
 */

export const MILESTONE_EVENT = 'milestones-changed'
export const ANNOUNCE_FROM = 50   // 50% 以上的里程碑才會問要不要發恭喜達標

export function isBoss(userProfile) {
  return !!userProfile && userProfile.role === 'boss' && userProfile.is_active !== false
}

const YEAR_SELECT = 'id, year, title, current_pct, is_current, started_at, ended_at, final_pct, updated_at, points:milestone_points(id, pct, emoji, label, is_breakeven)'

const sortPoints = y => (y ? { ...y, points: [...(y.points || [])].sort((a, b) => a.pct - b.pct) } : y)

/** 目前的年度（首頁顯示用） */
export async function fetchCurrentYear() {
  const { data } = await supabase.from('milestone_years').select(YEAR_SELECT).eq('is_current', true).maybeSingle()
  return sortPoints(data)
}

/** 所有年度（老闆：切換、報表） */
export async function fetchYears() {
  const { data } = await supabase.from('milestone_years').select(YEAR_SELECT).order('year')
  return (data || []).map(sortPoints)
}

export async function fetchYear(id) {
  const { data } = await supabase.from('milestone_years').select(YEAR_SELECT).eq('id', id).maybeSingle()
  return sortPoints(data)
}

/** 老闆才讀得到：每個年度的目標金額 { [year_id]: amount } */
export async function fetchTargets() {
  const { data } = await supabase.from('milestone_targets').select('year_id, target_amount')
  return Object.fromEntries((data || []).map(r => [r.year_id, r.target_amount == null ? null : Number(r.target_amount)]))
}

/** 老闆才讀得到：調整紀錄 */
export async function fetchHistory(yearIds) {
  if (!yearIds?.length) return []
  const { data } = await supabase.from('milestone_history').select('year_id, pct, changed_at, changer:users!milestone_history_changed_by_fkey(full_name)')
    .in('year_id', yearIds).order('changed_at')
  return (data || []).map(r => ({ ...r, pct: Number(r.pct) }))
}

export function notifyMilestonesChanged() {
  window.dispatchEvent(new CustomEvent(MILESTONE_EVENT))
}

/** 小數一位 */
export const roundPct = v => Math.round(Number(v) * 10) / 10
export const fmtPct = v => `${Number(roundPct(v)).toLocaleString('en-US', { maximumFractionDigits: 1 })}%`

/** 進度條最右邊＝最大的里程碑（沒有里程碑就 100%） */
export const scaleMax = points => Math.max(100, ...points.map(p => Number(p.pct)))
/** 某個 % 在進度條上的位置（0～100，超過最大的里程碑就停在最右邊） */
export const posOf = (pct, max) => Math.max(0, Math.min(100, (Number(pct) / max) * 100))

/** 損益平衡點：之後的里程碑是 Bonus（金色） */
export const breakevenPct = points => {
  const b = points.find(p => p.is_breakeven)
  return b ? Number(b.pct) : null
}

/** 從 oldPct 調到 newPct，跨過了哪些 50% 以上的里程碑（由低到高） */
export function crossedMilestones(points, oldPct, newPct) {
  return points.filter(p => Number(p.pct) >= ANNOUNCE_FROM && Number(oldPct) < Number(p.pct) && Number(p.pct) <= Number(newPct))
    .sort((a, b) => a.pct - b.pct)
}

/**
 * 老闆儲存：標題、達成率、目標金額、里程碑（新增／修改／刪除）。
 * points：畫面上的 [{ id?, pct, emoji, label, is_breakeven }]；original：打開時讀到的
 */
export async function saveMilestoneYear(year, { title, current_pct, target_amount, points }, original) {
  const { error: e1 } = await supabase.from('milestone_years').update({ title: title.trim(), current_pct: roundPct(current_pct) }).eq('id', year.id)
  if (e1) throw new Error(e1.message)
  const { error: e2 } = await supabase.from('milestone_targets').upsert({ year_id: year.id, target_amount: target_amount === '' || target_amount == null ? null : Number(target_amount) })
  if (e2) throw new Error(e2.message)

  // 里程碑：先刪掉拿掉的、把損益平衡點清掉，再新增／更新（避免「同一年兩個一樣的 %／兩個損益平衡點」卡住）
  const keep = new Set(points.filter(p => p.id).map(p => p.id))
  const gone = original.filter(p => !keep.has(p.id)).map(p => p.id)
  if (gone.length) {
    const { error } = await supabase.from('milestone_points').delete().in('id', gone)
    if (error) throw new Error(error.message)
  }
  const kept = points.filter(p => p.id)
  if (kept.length) {
    // 先把留下來的 % 暫時移到不會撞到的地方，再寫回正確的值
    for (const [i, p] of kept.entries()) {
      const { error } = await supabase.from('milestone_points').update({ pct: 90000 + i, is_breakeven: false }).eq('id', p.id)
      if (error) throw new Error(error.message)
    }
  }
  for (const p of points) {
    const row = { pct: roundPct(p.pct), emoji: (p.emoji || '').trim(), label: (p.label || '').trim(), is_breakeven: !!p.is_breakeven }
    const { error } = p.id
      ? await supabase.from('milestone_points').update(row).eq('id', p.id)
      : await supabase.from('milestone_points').insert({ ...row, year_id: year.id })
    if (error) throw new Error(error.message)
  }
  notifyMilestonesChanged()
}

export async function startNewYear(year, title, target) {
  const { data, error } = await supabase.rpc('milestone_start_new_year', {
    p_year: Number(year), p_title: title.trim(), p_target: target === '' || target == null ? null : Number(target),
  })
  if (error) throw new Error(error.message)
  notifyMilestonesChanged()
  return data
}

/** 恭喜達標：發到活動群組＋推播（後台會再確認是老闆） */
export async function announceMilestone(yearId, { text, mention_mode, mention_user_ids }) {
  const { data, error } = await supabase.functions.invoke('send-slack-notification', {
    body: { type: 'milestone_announce', request_id: yearId, text, mention_mode, mention_user_ids },
  })
  if (error || data?.error) throw new Error(data?.error || error?.message || 'failed')
  return data
}

/** 「2026年12月9日」／「Dec 9, 2026」 */
export function fullDate(iso, lang) {
  const d = new Date(iso)
  return lang === 'en'
    ? d.toLocaleDateString('en-US', { year: 'numeric', month: 'short', day: 'numeric' })
    : `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日`
}

/** 每個年度一列，含跟前一年的比較 */
export function buildRows(years, targets) {
  const rows = []
  for (const y of years) {
    const final = Number(y.is_current ? y.current_pct : (y.final_pct ?? y.current_pct))
    const target = targets[y.id] ?? null
    const actual = target == null ? null : (target * final) / 100
    const prev = rows[rows.length - 1]
    rows.push({
      id: y.id, year: y.year, title: y.title, ongoing: y.is_current, final, target, actual,
      ptsDiff: prev ? final - prev.final : null,
      relDiff: prev && prev.final > 0 ? ((final - prev.final) / prev.final) * 100 : null,
      amtDiff: prev && prev.actual != null && actual != null ? actual - prev.actual : null,
      amtRel: prev && prev.actual ? (actual != null ? ((actual - prev.actual) / prev.actual) * 100 : null) : null,
      year_obj: y,
    })
  }
  return rows
}

/** 各里程碑第一次達到的日期（照調整紀錄） */
export function reachedDates(year, history) {
  const hs = history.filter(h => h.year_id === year.id)
  return year.points.map(p => {
    const hit = hs.find(h => h.pct >= Number(p.pct))
    return { ...p, reached_at: Number(p.pct) === 0 ? year.started_at : hit?.changed_at || null }
  })
}
