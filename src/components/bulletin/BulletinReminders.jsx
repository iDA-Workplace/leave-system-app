import { Button, TextField, Textarea } from '../ui'
import { useLanguage } from '../../context/LanguageContext'
import { reminderLocked, reminderPreviewAt, resolveBulletinRef, shortDate, shortDateTime } from '../../lib/bulletin'
import MediaInsert from '../rich/MediaInsert'

/**
 * 公告的提醒（2026-12 使用者決定）：次數不限，每次自己挑日期、時間，寫行前提醒／注意事項。
 * 發送前一天 09:00 Minimon 私訊「發這則公告的人」預覽，按確認才會發。
 *
 *   items     畫面上的提醒 [{ key, id?, date, time, note, reply_in_thread, also_channel, status?, ... }]
 *   onChange(items)
 *   author    { name, hasSlack }：發公告的人（收預覽、按確認的人）
 *   slack     這則公告會不會發到 Slack（不發的話不顯示發送方式）
 *   upload    注意事項裡的 GIF／圖片怎麼上傳（跟內文一樣放在這則公告的資料夾）
 */
export default function BulletinReminders({ items, onChange, author, slack, upload, disabled }) {
  const { t, lang } = useLanguage()
  const update = (key, patch) => onChange(items.map(r => (r.key === key ? { ...r, ...patch } : r)))
  const add = () => onChange([...items, { key: crypto.randomUUID(), date: '', time: '', note: '', reply_in_thread: false, also_channel: false }])

  function statusLine(r) {
    if (!r.id) return null
    const sendAt = r.saved_send_at
    switch (r.status) {
      case 'pending': {
        const at = reminderPreviewAt(sendAt)
        return at <= new Date()
          ? { tone: 'wait', text: t('reminder_status_pending_now', { name: author.name }) }
          : { tone: 'wait', text: t('reminder_status_pending', { date: shortDate(at.toISOString(), lang), name: author.name }) }
      }
      case 'previewed':
        if (r.preview_ref?.error === 'no_slack') return { tone: 'bad', text: t('reminder_status_no_slack', { name: author.name }) }
        if (r.preview_ref?.error) return { tone: 'bad', text: t('reminder_status_preview_failed') }
        return { tone: 'wait', text: t('reminder_status_previewed', { name: author.name }) }
      case 'confirmed': return { tone: 'ok', text: t('reminder_status_confirmed', { when: shortDateTime(sendAt, lang) }) }
      case 'sending': return { tone: 'ok', text: t('reminder_status_sending') }
      case 'sent': return { tone: 'ok', text: t('reminder_status_sent', { when: shortDateTime(r.sent_at || sendAt, lang) }) }
      case 'skipped': return { tone: 'muted', text: t('reminder_status_skipped') }
      case 'expired': return { tone: 'muted', text: t('reminder_status_expired') }
      case 'failed': return { tone: 'bad', text: t('reminder_status_failed') }
      default: return null
    }
  }

  return (
    <div className="bb-reminders">
      <div className="bb-reminders__h">⏰ {t('reminder_title')}</div>
      <div className="bb-route__note">{t('reminder_hint', { name: author.name })}</div>
      {!author.hasSlack && <div className="bb-reminders__warn">⚠️ {t('reminder_author_no_slack', { name: author.name })}</div>}

      {items.map((r, i) => {
        const st = statusLine(r)
        const locked = reminderLocked(r)
        return (
          <div key={r.key} className="bb-reminder">
            <div className="bb-reminder__top">
              <strong>{t('reminder_n', { n: i + 1 })}</strong>
              {st && <span className={`bb-reminder__chip bb-reminder__chip--${st.tone}`}>{st.text}</span>}
              {!locked && (
                <button type="button" className="bb-link bb-reminder__del" disabled={disabled}
                  onClick={() => onChange(items.filter(x => x.key !== r.key))}>{t('reminder_delete')}</button>
              )}
            </div>
            {locked ? (
              <div className="bb-reminder__sent">{r.note ? r.note.split('\n')[0].slice(0, 60) : t('reminder_no_note')}</div>
            ) : (
              <>
                <div className="bb-editor__row">
                  <TextField type="date" label={t('reminder_date')} required value={r.date} disabled={disabled} onChange={e => update(r.key, { date: e.target.value })} />
                  <TextField type="time" label={t('reminder_time')} required value={r.time} disabled={disabled} onChange={e => update(r.key, { time: e.target.value })} />
                </div>
                <Textarea id={`bb-rem-${r.key}`} label={t('reminder_note')} rows={3} value={r.note} disabled={disabled}
                  placeholder={t('reminder_note_placeholder')} onChange={e => update(r.key, { note: e.target.value })} />
                <MediaInsert textareaId={`bb-rem-${r.key}`} value={r.note} onChange={v => update(r.key, { note: v })} upload={upload}
                  resolve={resolveBulletinRef} disabled={disabled} />
                {slack && (
                  <div className="bb-route__pick" role="radiogroup" aria-label={t('reminder_how')}>
                    <span className="ui-field__label">{t('reminder_how')}</span>
                    <label className="ui-checkbox">
                      <input type="radio" name={`bb-rem-how-${r.key}`} checked={!r.reply_in_thread} disabled={disabled}
                        onChange={() => update(r.key, { reply_in_thread: false, also_channel: false })} />
                      <span>{t('reminder_how_new')}</span>
                    </label>
                    <label className="ui-checkbox">
                      <input type="radio" name={`bb-rem-how-${r.key}`} checked={!!r.reply_in_thread} disabled={disabled}
                        onChange={() => update(r.key, { reply_in_thread: true })} />
                      <span>{t('reminder_how_thread')}</span>
                    </label>
                    {r.reply_in_thread && (
                      <label className="ui-checkbox bb-reminder__sub">
                        <input type="checkbox" checked={!!r.also_channel} disabled={disabled} onChange={e => update(r.key, { also_channel: e.target.checked })} />
                        <span>{t('reminder_also_channel')}</span>
                      </label>
                    )}
                  </div>
                )}
                {r.id && ['confirmed', 'previewed'].includes(r.status) && <div className="bb-route__note">{t('reminder_reconfirm_note')}</div>}
              </>
            )}
          </div>
        )
      })}
      <Button variant="outlined" size="sm" disabled={disabled} onClick={add}>＋ {t('reminder_add')}</Button>
      <div className="bb-route__note">{t('reminder_follow_note')}</div>
    </div>
  )
}
