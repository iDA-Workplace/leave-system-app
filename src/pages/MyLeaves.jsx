import { useState, useEffect } from 'react'
import { Link } from 'react-router-dom'
import { supabase } from '../lib/supabase'
import { Button, Card, Chip, ConfirmDialog, Dialog, EmptyState, PageHeader, Select, Skeleton, Tabs, Textarea } from '../components/ui'
import { useToast } from '../context/ToastContext'
import {
  buildBalanceRows, fetchEntitlementOverrides,
  leaveTypeName, HOURS_PER_DAY, countWorkdays,
} from '../lib/leaveEntitlements'
import { useLanguage } from '../context/LanguageContext'
import HrRegisterLeaveDialog from '../components/HrRegisterLeaveDialog'
import HrLeaveAdmin from '../components/HrLeaveAdmin'
import './MyLeaves.css'
import AttachmentLink from '../components/AttachmentLink'
import { balanceYear, leaveErrorMessage } from '../lib/leavePolicy'

const APPROVER_ROLES = ['supervisor', 'deputy_supervisor', 'boss']

const STATUS_TONES = {
  pending: 'warning',
  approved: 'success',
  rejected: 'error',
  returned: 'neutral',
  withdrawn: 'info',
}

function MyLeaves({ userProfile }) {
  const isApprover = APPROVER_ROLES.includes(userProfile?.role)
  // 代登記是 HR（財務）的權限，跟主管／管理員無關
  const isHr = !!userProfile?.is_finance
  const [showHrRegister, setShowHrRegister] = useState(false)
  const { showToast } = useToast()
  const { t, lang } = useLanguage()

  // 請假紀錄清單（自己的假單）
  const [leaves, setLeaves] = useState([])
  const [leavesLoading, setLeavesLoading] = useState(true)
  const [withdrawTarget, setWithdrawTarget] = useState(null)
  const [withdrawing, setWithdrawing] = useState(false)

  // 對 HR 代登記的假單提出修改異議
  const [disputeTarget, setDisputeTarget] = useState(null)
  const [disputeReason, setDisputeReason] = useState('')
  const [disputing, setDisputing] = useState(false)

  // 假期明細
  const [leaveTypes, setLeaveTypes] = useState([])
  const [annualLeave, setAnnualLeave] = useState(null)
  const [entitlementOverrides, setEntitlementOverrides] = useState({})
  const [leaveStats, setLeaveStats] = useState([])
  const [balanceLoading, setBalanceLoading] = useState(true)

  // 待審核（團隊）計數 — 主管／老闆專用（實際審核已移到首頁）
  const [pendingRequests, setPendingRequests] = useState([])
  const [pendingLoading, setPendingLoading] = useState(true)

  // 審核紀錄清單 — 主管／老闆專用
  const [approvalHistory, setApprovalHistory] = useState([])
  const [historyLoading, setHistoryLoading] = useState(true)
  const [historyTab, setHistoryTab] = useState('mine')

  // 請假紀錄清單／審核紀錄清單共用的年度/月份篩選＋分頁
  const currentYear = new Date().getFullYear()
  // 年度選項跟著資料走（2026-12 修正：原本固定是今年＋前兩年，大家在 2026 年就開始請 2027 年的假，
  // 清單卻沒有 2027 可以選，看起來像是假單不見了）。今年、明年一定有，其他照假單上有的年份列出。
  const dataYears = [
    ...leaves.map(l => l.start_date),
    ...approvalHistory.map(a => a.request?.start_date),
  ].filter(Boolean).map(d => Number(String(d).slice(0, 4)))
  const yearOptions = [...new Set([currentYear + 1, currentYear, ...dataYears])].sort((a, b) => b - a)
  // 沒有自己選過年度時：今年有假單就看今年，今年沒有就看最近的未來年度，都沒有就看今年
  const [pickedYear, setFilterYear] = useState(null)
  const futureYears = dataYears.filter(y => y > currentYear).sort((a, b) => a - b)
  const filterYear = pickedYear ?? (dataYears.includes(currentYear) || !futureYears.length ? currentYear : futureYears[0])
  const [filterMonth, setFilterMonth] = useState(0) // 0 = 全部月份
  const [historyPage, setHistoryPage] = useState(1)
  const PAGE_SIZE = 5

  useEffect(() => {
    fetchMyLeaves()
    fetchBalance()
    if (isApprover) {
      fetchPendingRequests()
      fetchApprovalHistory()
    }
  }, [userProfile])

  useEffect(() => { setHistoryPage(1) }, [historyTab, filterYear, filterMonth])

  async function fetchMyLeaves() {
    setLeavesLoading(true)
    const { data } = await supabase
      .from('leave_requests')
      .select(`
        *,
        leave_type:leave_types(*),
        flow:approval_flows(name),
        proxy:users!leave_requests_proxy_user_id_fkey(full_name),
        approvals:leave_approvals(
          *,
          approver:users!leave_approvals_approver_id_fkey(full_name)
        )
      `)
      .eq('requester_id', userProfile.id)
      .order('created_at', { ascending: false })

    setLeaves(data || [])
    setLeavesLoading(false)
  }

  async function fetchBalance() {
    setBalanceLoading(true)
    const year = balanceYear()

    const { data: types } = await supabase.from('leave_types').select('*').eq('is_active', true)
    setLeaveTypes(types || [])

    const { data: approvedLeaves } = await supabase
      .from('leave_requests')
      .select(`*, leave_type:leave_types(*)`)
      .eq('requester_id', userProfile.id)
      .eq('status', 'approved')
      .gte('start_date', `${year}-01-01`)
      .lte('start_date', `${year}-12-31`)

    const statsMap = {}
    for (const leave of approvedLeaves || []) {
      const typeName = leave.leave_type?.name || t('common_other')
      const typeColor = leave.leave_type?.color || 'var(--sys-color-primary)'
      if (!statsMap[typeName]) statsMap[typeName] = { name: typeName, color: typeColor, totalHours: 0 }
      if (leave.hours) {
        statsMap[typeName].totalHours += Number(leave.hours)
      } else {
        const workdays = countWorkdays(leave.start_date, leave.end_date)
        statsMap[typeName].totalHours += workdays * 8
      }
    }
    setLeaveStats(Object.values(statsMap))

    const { data: summary } = await supabase
      .from('annual_leave_summary')
      .select('*')
      .eq('user_id', userProfile.id)
      .single()
    if (summary) {
      setAnnualLeave({ entitled: summary.entitled_days || 0, used: summary.used_days || 0 })
    }
    setEntitlementOverrides(await fetchEntitlementOverrides(userProfile.id))
    setBalanceLoading(false)
  }

  async function fetchPendingRequests() {
    setPendingLoading(true)

    const { data: flowSteps } = await supabase
      .from('approval_flow_steps')
      .select('flow_id, step_order')
      .eq('approver_id', userProfile.id)

    const allSteps = flowSteps || []
    if (allSteps.length === 0) {
      setPendingRequests([])
      setPendingLoading(false)
      return
    }

    // Only the count is needed here (the actionable list now lives on the
    // homepage), so this fetches minimal columns.
    const { data } = await supabase
      .from('leave_requests')
      .select('id, flow_id, current_step, proxy_status')
      .eq('status', 'pending')

    // 還在等職務代理人確認的不算（2026-11）
    const filtered = (data || []).filter(req =>
      req.proxy_status !== 'pending' &&
      allSteps.some(step => step.flow_id === req.flow_id && step.step_order === req.current_step)
    )

    setPendingRequests(filtered)
    setPendingLoading(false)
  }

  async function fetchApprovalHistory() {
    setHistoryLoading(true)
    const { data } = await supabase
      .from('leave_approvals')
      .select(`
        *,
        request:leave_requests(
          start_date, end_date, start_time, end_time, hours, reason, attachment_path, attachment_url, attachment_name,
          leave_type:leave_types(*),
          proxy:users!leave_requests_proxy_user_id_fkey(full_name),
          requester:users!leave_requests_requester_id_fkey(full_name)
        )
      `)
      .eq('approver_id', userProfile.id)
      .order('created_at', { ascending: false })
    setApprovalHistory(data || [])
    setHistoryLoading(false)
  }

  async function confirmWithdraw() {
    setWithdrawing(true)
    await supabase.from('leave_requests').update({ status: 'withdrawn' }).eq('id', withdrawTarget.id)
    setWithdrawing(false)
    setWithdrawTarget(null)
    showToast(t('home_withdrawn_toast'))
    fetchMyLeaves()
  }

  // 重新送出前先選職務代理人（2026-11 必填）。代理人回覆不能代理而退回的，預設清空、一定要重選；
  // 其他（收回、逾期退回）預設帶原本的代理人。
  const [resubmitTarget, setResubmitTarget] = useState(null)
  const [resubmitProxy, setResubmitProxy] = useState('')
  const [proxyOptions, setProxyOptions] = useState([])

  async function openResubmit(leave) {
    setResubmitTarget(leave)
    setResubmitProxy(leave.proxy_status === 'rejected' ? '' : (leave.proxy_user_id || ''))
    if (proxyOptions.length === 0) {
      const { data } = await supabase.from('users').select('id, full_name')
        .eq('is_active', true).neq('id', userProfile.id).order('full_name')
      setProxyOptions(data || [])
    }
  }

  async function confirmResubmit() {
    if (!resubmitProxy) { showToast(t('leaveform_err_proxy_required'), { tone: 'error' }); return }
    const leave = { ...resubmitTarget, proxy_user_id: resubmitProxy }
    setResubmitTarget(null)
    await handleResubmit(leave)
  }

  async function handleResubmit(leave) {
    // 這裡原本跟「請假申請」走同一套額度檢查、額度不足就擋下來。
    // 2026-09 兩邊一起移除了（見 LeaveForm.jsx 送出那段的說明）——
    // 額度用完仍然可以請，超額怎麼處理交給人資判斷。

    const { data, error } = await supabase
      .from('leave_requests')
      .insert({
        requester_id: userProfile.id,
        leave_type_id: leave.leave_type_id,
        flow_id: leave.flow_id,
        start_date: leave.start_date,
        end_date: leave.end_date,
        start_time: leave.start_time,
        end_time: leave.end_time,
        hours: leave.hours,
        proxy_user_id: leave.proxy_user_id,
        reason: leave.reason,
        status: 'pending',
        current_step: 1
      })
      .select()
      .single()

    if (!error) {
      await supabase.functions.invoke('send-slack-notification', { body: { type: 'new_request', request_id: data.id } })
      fetchMyLeaves()
      showToast(t('myleaves_resubmitted'))
    } else {
      showToast(leaveErrorMessage(t, error.message, 'leaveform_err_submit'), { tone: 'error' })
    }
  }

  /** 同仁確認 HR 代登記的那張假單。只是標記知情，不會改變假單本身。 */
  async function handleAcknowledge(leave) {
    const { error } = await supabase
      .from('leave_requests')
      .update({ acknowledged_at: new Date().toISOString(), auto_acknowledged: false })
      .eq('id', leave.id)
    if (error) {
      showToast(t('hrreg_ack_err', { msg: error.message }), { tone: 'error' })
      return
    }
    showToast(t('hrreg_ack_toast'))
    fetchMyLeaves()
  }

  /**
   * 對 HR 代登記的假單提出修改異議。
   *
   * 刻意不改假單狀態 —— 維持已核准、時數照算。系統不判斷誰對誰錯，只負責把
   * 話傳到並留下紀錄，改不改由 HR 判斷。但 disputed_at 一填上去，逾期自動
   * 確認那支排程就會跳過這一筆。
   *
   * 跟 Slack 上按「提出修改異議」是同一套行為與同一組欄位，兩個入口不會做出
   * 不同的結果。
   */
  async function handleDispute() {
    const reason = disputeReason.trim()
    if (!reason) { showToast(t('hrreg_dispute_reason_required'), { tone: 'error' }); return }

    setDisputing(true)
    const { data, error } = await supabase
      .from('leave_requests')
      .update({ disputed_at: new Date().toISOString(), dispute_reason: reason })
      .eq('id', disputeTarget.id)
      .select()

    // RLS 擋下 UPDATE 時 Postgres 不會報錯，只會回 0 列 —— 0 列也算失敗，
    // 否則會出現「顯示已送出、實際上什麼都沒寫進去」。
    if (error || !data?.length) {
      showToast(t('hrreg_dispute_err', { msg: error?.message || t('admin_no_write_permission') }), { tone: 'error' })
      setDisputing(false)
      return
    }

    // 通知失敗不該讓異議本身失敗 —— 紀錄已經留下了，那才是重點。
    await supabase.functions.invoke('send-slack-notification', {
      body: { type: 'leave_disputed', request_id: disputeTarget.id },
    })

    setDisputing(false)
    setDisputeTarget(null)
    setDisputeReason('')
    showToast(t('hrreg_dispute_toast'))
    fetchMyLeaves()
  }

  const pendingOwnCount = leaves.filter(l => l.status === 'pending').length

  const balanceRows = buildBalanceRows({ leaveTypes, leaveStats, annualLeave, overrides: entitlementOverrides })

  return (
    <div>
      <PageHeader
        title={t('nav_leave_management')}
        actions={(
          <>
            {isHr && (
              <Button variant="outlined" onClick={() => setShowHrRegister(true)}>
                {t('hrreg_open')}
              </Button>
            )}
            <Link to="/leave/new"><Button>{t('myleaves_new_request')}</Button></Link>
          </>
        )}
      />

      {showHrRegister && (
        <HrRegisterLeaveDialog
          hrUser={userProfile}
          onClose={() => setShowHrRegister(false)}
          onDone={fetchMyLeaves}
        />
      )}

      <div className="leave-mgmt-stats">
        <Card className="leave-mgmt-stat">
          <div className="leave-mgmt-stat__label">{isApprover ? t('myleaves_stat_pending_personal') : t('myleaves_stat_pending')}</div>
          <div className="leave-mgmt-stat__value">{leavesLoading ? '—' : pendingOwnCount}</div>
        </Card>
        {isApprover && (
          <Link to="/#pending-team-approvals" className="leave-mgmt-stat-link">
            <Card className="leave-mgmt-stat">
              <div className="leave-mgmt-stat__label">{t('myleaves_stat_team')}</div>
              <div className="leave-mgmt-stat__value">{pendingLoading ? '—' : pendingRequests.length}</div>
              <div className="leave-mgmt-stat__hint">{t('myleaves_stat_team_hint')}</div>
            </Card>
          </Link>
        )}
      </div>

      <Card className="leave-mgmt-section">
        <PageHeader title={t('myleaves_balance_title')} />
        {balanceLoading ? <Skeleton height="120px" /> : (
          <div className="ui-table-wrap">
            <table className="ui-table">
              <thead><tr><th>{t('field_leave_type')}</th><th>{t('myleaves_validity')}</th><th>{t('myleaves_available_hours')}</th><th>{t('myleaves_used_hours')}</th></tr></thead>
              <tbody>
                {balanceRows.map(row => (
                  <tr key={row.id}>
                    <td><Chip tone="info" style={{ background: (row.color || 'var(--sys-color-primary)') + '22', color: row.color || 'var(--sys-color-primary)' }}>{leaveTypeName(row, lang)}</Chip></td>
                    <td>{t('myleaves_current_year')}</td>
                    <td>{row.total != null ? t('common_hours', { n: row.total }) : t('myleaves_by_law')}</td>
                    <td>{t('common_hours', { n: row.used })}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      <Card className="leave-mgmt-section">
        {/* 分頁只在「不只有自己的假單」時才出現。主管多一個已審核、
            HR 多一個全部假單；兩者都不是的人看到的還是單純的標題。 */}
        {(isApprover || isHr) ? (
          <Tabs tabs={[
            { key: 'mine', label: t('myleaves_tab_mine'), active: historyTab === 'mine', onClick: () => setHistoryTab('mine') },
            ...(isApprover ? [{ key: 'approved', label: t('myleaves_tab_approved'), active: historyTab === 'approved', onClick: () => setHistoryTab('approved') }] : []),
            ...(isHr ? [{ key: 'all', label: t('myleaves_tab_all'), active: historyTab === 'all', onClick: () => setHistoryTab('all') }] : []),
          ]} />
        ) : (
          <PageHeader title={t('myleaves_tab_mine')} />
        )}

        {historyTab !== 'all' && (
        <div className="leave-mgmt-filters">
          <Select label={t('common_year')} value={filterYear} onChange={e => setFilterYear(Number(e.target.value))}>
            {yearOptions.map(y => <option key={y} value={y}>{t('common_year_option', { y })}</option>)}
          </Select>
          <Select label={t('common_month')} value={filterMonth} onChange={e => setFilterMonth(Number(e.target.value))}>
            <option value={0}>{t('common_all_months')}</option>
            {Array.from({ length: 12 }, (_, i) => i + 1).map(m => <option key={m} value={m}>{t(`month_${m}`)}</option>)}
          </Select>
        </div>
        )}

        {historyTab === 'all' && isHr && <HrLeaveAdmin hrUser={userProfile} />}

        {historyTab === 'mine' && (() => {
          const filtered = filterByYearMonth(leaves, filterYear, filterMonth, l => l.start_date)
          const totalPages = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE))
          const pageRows = paginate(filtered, historyPage, PAGE_SIZE)
          return leavesLoading ? (
            <Skeleton height="120px" />
          ) : filtered.length === 0 ? (
            <EmptyState title={t('myleaves_empty_leaves')} />
          ) : (
            <>
              <div className="ui-table-wrap">
                <table className="ui-table">
                  <thead><tr><th>{t('field_leave_type')}</th><th>{t('field_leave_dates')}</th><th>{t('field_time')}</th><th>{t('field_hours')}</th><th>{t('field_approval_status')}</th><th>{t('common_actions')}</th></tr></thead>
                  <tbody>
                    {pageRows.map(leave => {
                      const tone = STATUS_TONES[leave.status] || STATUS_TONES.pending
                      const isMultiDay = leave.end_date > leave.start_date
                      return (
                        <tr key={leave.id}>
                          <td><Chip tone="info" style={{ background: (leave.leave_type?.color || 'var(--sys-color-primary)') + '22', color: leave.leave_type?.color || 'var(--sys-color-primary)' }}>{leaveTypeName(leave.leave_type, lang)}</Chip></td>
                          <td>{isMultiDay ? `${leave.start_date} ~ ${leave.end_date}` : leave.start_date}</td>
                          <td>{isMultiDay ? t('common_all_day') : (leave.start_time && leave.end_time ? `${leave.start_time} ~ ${leave.end_time}` : '—')}</td>
                          <td>{hoursFor(leave, t)}</td>
                          <td>
                            <Chip tone={tone}>{leave.status === 'pending' && leave.proxy_status === 'pending' ? t('status_proxy_pending') : t(`status_${leave.status}`)}</Chip>
                            {/* 職務代理人不能代理而退回（2026-11）：寫出是誰、為什麼，申請人才知道要換人 */}
                            {leave.status === 'returned' && leave.proxy_status === 'rejected' && (
                              <div className="leave-reason" style={{ marginTop: 4 }}>
                                {t('myleaves_proxy_declined', { name: leave.proxy?.full_name || '—', reason: leave.proxy_comment || '' })}
                              </div>
                            )}
                            {/* HR 代登記的假單要一眼看得出來，而且要分得出
                                「本人確認過」「逾期自動確認」「還沒確認」—— 
                                事後有爭議時，這三種的意義完全不同。 */}
                            {leave.registered_by && <> <Chip tone="info">{t('hrreg_badge')}</Chip></>}
                            {leave.registered_by && leave.acknowledged_at && (
                              <> <Chip tone="neutral">
                                {leave.auto_acknowledged ? t('hrreg_ack_auto') : t('hrreg_ack_done')}
                              </Chip></>
                            )}
                            {leave.registered_by && !leave.acknowledged_at && !leave.disputed_at && (
                              <> <Chip tone="warning">{t('hrreg_ack_pending')}</Chip></>
                            )}
                            {/* 有異議的要跟「還沒確認」分開：還沒確認是沒表態，
                                有異議是明確說過不同意，而且它不會自動確認。 */}
                            {leave.disputed_at && !leave.acknowledged_at && (
                              <> <Chip tone="error">{t('hrreg_disputed')}</Chip></>
                            )}
                          </td>
                          <td>
                            <AttachmentLink leave={leave} />{' '}
                            {leave.status === 'pending' && (
                              <Button variant="tonal" size="sm" onClick={() => setWithdrawTarget(leave)}>{t('myleaves_withdraw')}</Button>
                            )}
                            {(leave.status === 'returned' || leave.status === 'withdrawn') && (
                              <Button size="sm" onClick={() => openResubmit(leave)}>{t('myleaves_resubmit')}</Button>
                            )}
                            {leave.registered_by && !leave.acknowledged_at && !leave.disputed_at && (
                              <>
                                <Button size="sm" onClick={() => handleAcknowledge(leave)}>{t('hrreg_ack_confirm')}</Button>
                                <Button size="sm" variant="outlined" onClick={() => setDisputeTarget(leave)}>{t('hrreg_dispute')}</Button>
                              </>
                            )}
                          </td>
                        </tr>
                      )
                    })}
                  </tbody>
                </table>
              </div>
              <div className="leave-mgmt-pagination">
                <Button size="sm" variant="outlined" disabled={historyPage <= 1} onClick={() => setHistoryPage(p => p - 1)}>{t('common_prev_page')}</Button>
                <span className="leave-mgmt-pagination__label">{t('common_page_indicator', { page: historyPage, total: totalPages })}</span>
                <Button size="sm" variant="outlined" disabled={historyPage >= totalPages} onClick={() => setHistoryPage(p => p + 1)}>{t('common_next_page')}</Button>
              </div>
            </>
          )
        })()}

        {isApprover && historyTab === 'approved' && (() => {
          const filtered = filterByYearMonth(approvalHistory, filterYear, filterMonth, a => a.request?.start_date)
          const totalPages = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE))
          const pageRows = paginate(filtered, historyPage, PAGE_SIZE)
          return historyLoading ? (
            <Skeleton height="120px" />
          ) : filtered.length === 0 ? (
            <EmptyState title={t('myleaves_empty_approvals')} />
          ) : (
            <>
              <div className="ui-table-wrap">
                <table className="ui-table">
                  <thead><tr><th>{t('field_requester')}</th><th>{t('field_leave_dates')}</th><th>{t('field_time')}</th><th>{t('field_hours')}</th><th>{t('field_proxy')}</th><th>{t('field_reason')}</th><th>{t('myleaves_approval_result')}</th></tr></thead>
                  <tbody>
                    {pageRows.map(a => {
                      const req = a.request
                      const isMultiDay = req?.end_date > req?.start_date
                      return (
                        <tr key={a.id}>
                          <td>{req?.requester?.full_name}</td>
                          <td>{isMultiDay ? `${req?.start_date} ~ ${req?.end_date}` : req?.start_date}</td>
                          <td>{isMultiDay ? t('common_all_day') : (req?.start_time && req?.end_time ? `${req.start_time} ~ ${req.end_time}` : '—')}</td>
                          <td>{req ? hoursFor(req, t) : '—'}</td>
                          <td>{req?.proxy?.full_name || '—'}</td>
                          <td><span className="leave-reason" title={req?.reason || ''}>{req?.reason || '—'}</span></td>
                          <td>
                            <Chip tone={a.action === 'approved' ? 'success' : 'error'}>{a.action === 'approved' ? t('myleaves_action_approved') : t('myleaves_action_rejected')}</Chip>
                            {req && <AttachmentLink leave={req} />}
                          </td>
                        </tr>
                      )
                    })}
                  </tbody>
                </table>
              </div>
              <div className="leave-mgmt-pagination">
                <Button size="sm" variant="outlined" disabled={historyPage <= 1} onClick={() => setHistoryPage(p => p - 1)}>{t('common_prev_page')}</Button>
                <span className="leave-mgmt-pagination__label">{t('common_page_indicator', { page: historyPage, total: totalPages })}</span>
                <Button size="sm" variant="outlined" disabled={historyPage >= totalPages} onClick={() => setHistoryPage(p => p + 1)}>{t('common_next_page')}</Button>
              </div>
            </>
          )
        })()}
      </Card>

      {resubmitTarget && (
        <Dialog
          title={t('myleaves_resubmit_title')}
          labelledBy="resubmit-dialog-title"
          onClose={() => setResubmitTarget(null)}
          actions={(
            <>
              <Button variant="text" onClick={() => setResubmitTarget(null)}>{t('common_cancel')}</Button>
              <Button onClick={confirmResubmit}>{t('myleaves_resubmit')}</Button>
            </>
          )}
        >
          <p className="admin-form-card__hint">{t('myleaves_resubmit_hint')}</p>
          <Select label={t('leaveform_proxy')} required value={resubmitProxy} onChange={e => setResubmitProxy(e.target.value)}>
            <option value="">{t('leaveform_select_proxy')}</option>
            {proxyOptions.map(u => <option key={u.id} value={u.id}>{u.full_name}</option>)}
          </Select>
        </Dialog>
      )}

      {withdrawTarget && (
        <ConfirmDialog
          title={t('home_withdraw_title')}
          description={t('home_withdraw_desc')}
          confirmLabel={t('home_withdraw_confirm')}
          danger
          loading={withdrawing}
          onConfirm={confirmWithdraw}
          onCancel={() => setWithdrawTarget(null)}
        />
      )}

      {disputeTarget && (
        <ConfirmDialog
          title={t('hrreg_dispute_title')}
          description={(
            <>
              <p className="admin-form-card__hint">{t('hrreg_dispute_desc')}</p>
              <Textarea
                label={t('hrreg_dispute_reason')}
                required
                rows={3}
                value={disputeReason}
                onChange={e => setDisputeReason(e.target.value)}
                placeholder={t('hrreg_dispute_placeholder')}
              />
            </>
          )}
          confirmLabel={t('hrreg_dispute_submit')}
          loading={disputing}
          onConfirm={handleDispute}
          onCancel={() => { setDisputeTarget(null); setDisputeReason('') }}
        />
      )}
    </div>
  )
}

function calendarDayCount(startDate, endDate) {
  const start = new Date(startDate)
  const end = new Date(endDate)
  return Math.round((end - start) / 86400000) + 1
}

function hoursFor(item, t) {
  if (item.hours) return t('common_hours', { n: item.hours })
  const days = calendarDayCount(item.start_date, item.end_date)
  return t('common_hours', { n: days * HOURS_PER_DAY })
}

function filterByYearMonth(rows, year, month, getDate) {
  return rows.filter(r => {
    const d = getDate(r)
    if (!d) return false
    const [y, m] = d.split('-')
    if (Number(y) !== year) return false
    if (month !== 0 && Number(m) !== month) return false
    return true
  })
}

function paginate(rows, page, pageSize) {
  const start = (page - 1) * pageSize
  return rows.slice(start, start + pageSize)
}

export default MyLeaves
