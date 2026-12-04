import { useEffect, useState } from 'react'
import { useLocation } from 'react-router-dom'
import { Button, Card, PageHeader, Skeleton, Tabs, TextField, Textarea } from '../components/ui'
import { useToast } from '../context/ToastContext'
import { useLanguage } from '../context/LanguageContext'
import {
  SUGGESTION_GIF_MAX, SUGGESTION_MAX, fetchInbox, followUpSuggestion, forgetCode, rememberCode, replyAsMinimon, savedCodes,
  setSuggestionStatus, submitSuggestion, suggestionGifUrl, uploadSuggestionGif, viewSuggestion,
} from '../lib/suggestions'
import { stripMedia } from '../lib/richMedia'
import RichText from '../components/rich/RichText'
import MediaInsert from '../components/rich/MediaInsert'
import './SuggestionBox.css'

/**
 * 匿名意見箱（2026-12）。
 *
 * 同仁：寫意見（不帶登入身分送出）→ 拿到匿名代碼 → 用代碼看 Minimon（老闆）的回覆、接著補充。
 * 老闆：多一個「收件匣」，以 Minimon 的名義回覆、標記已處理／封存。管理員、HR 看不到任何內容。
 */

// 文字裡的 GIF（2026-12）：只收上傳的 GIF，加密存起來。不能貼網路圖片的網址、也不顯示：
// 讀的人的瀏覽器會去對方的伺服器抓圖，對方就拿得到讀的人的 IP，可能藉此認出投稿的同仁。
// 讀取／上傳的函式要固定不變（每次畫面更新都換新的，圖片會一直重抓），所以照代碼存起來重複用
const bossGif = ref => suggestionGifUrl(ref)
const bossUpload = file => uploadSuggestionGif(file, { as: 'boss' })
const writeUpload = file => uploadSuggestionGif(file, { as: 'write' })
const byCode = new Map()
function codeFns(code) {
  if (!byCode.has(code)) {
    byCode.set(code, {
      resolve: ref => suggestionGifUrl(ref, { code }),
      upload: file => uploadSuggestionGif(file, { as: 'followup', code }),
    })
  }
  return byCode.get(code)
}
// 寫新意見時：剛上傳的 GIF 還在這台裝置上，直接顯示（還沒有代碼，也不需要）
const writePreview = ref => suggestionGifUrl(ref)

const fmtDay = (d, lang) => {
  if (!d) return ''
  const [y, m, day] = String(d).slice(0, 10).split('-').map(Number)
  return lang === 'en' ? `${m}/${day}/${y}` : `${y}/${m}/${day}`
}

function Thread({ messages, lang, t, mine, resolve }) {
  return (
    <div className="sb-thread">
      {messages.map((m, i) => (
        <div key={i} className={`sb-msg sb-msg--${m.sender}`}>
          <div className="sb-msg__who">
            {m.sender === 'minimon' ? t('suggest_from_minimon') : (mine ? t('suggest_from_me') : t('suggest_from_anon'))}
            <span>{fmtDay(m.created_on, lang)}</span>
          </div>
          <RichText className="sb-msg__body" text={m.body} resolve={resolve} allowExternal={false} />
        </div>
      ))}
    </div>
  )
}

function StatusChip({ status, t }) {
  return <span className={`sb-status sb-status--${status}`}>{t(`suggest_status_${status}`)}</span>
}

/** 這台裝置記得的一則：用代碼讀回來，可以補充、可以從這台裝置移除 */
function MySuggestion({ code, onForget }) {
  const { t, lang } = useLanguage()
  const { showToast } = useToast()
  const [data, setData] = useState(undefined)
  const [more, setMore] = useState('')
  const [busy, setBusy] = useState(false)
  const [tick, setTick] = useState(0)

  useEffect(() => {
    let alive = true
    viewSuggestion(code).then(d => { if (alive) setData(d) }).catch(() => { if (alive) setData(null) })
    return () => { alive = false }
  }, [code, tick])

  async function send() {
    if (!more.trim()) return
    setBusy(true)
    try {
      await followUpSuggestion(code, more.trim())
      setMore('')
      setTick(n => n + 1)
      showToast(t('suggest_followup_sent'))
    } catch (e) {
      showToast(t('suggest_err', { msg: e.message }), { tone: 'error' })
    }
    setBusy(false)
  }

  if (data === undefined) return <Skeleton height="96px" />
  const replied = data?.messages?.some(m => m.sender === 'minimon')
  return (
    <Card className="sb-mine">
      <div className="sb-mine__head">
        <code className="sb-code sb-code--sm">{code}</code>
        {data ? <StatusChip status={data.status} t={t} /> : <span className="sb-muted">{t('suggest_code_not_found')}</span>}
        {replied && <span className="sb-replied">💬 {t('suggest_has_reply')}</span>}
        <button type="button" className="sb-link sb-forget" onClick={() => onForget(code)}>{t('suggest_forget')}</button>
      </div>
      {data && (
        <>
          <Thread messages={data.messages} lang={lang} t={t} mine resolve={codeFns(code).resolve} />
          <Textarea id={`sb-more-${code}`} label={t('suggest_followup')} rows={3} maxLength={SUGGESTION_MAX} value={more} onChange={e => setMore(e.target.value)} />
          <MediaInsert textareaId={`sb-more-${code}`} value={more} onChange={setMore} upload={codeFns(code).upload} resolve={codeFns(code).resolve}
            gifOnly allowUrl={false} maxBytes={SUGGESTION_GIF_MAX} disabled={busy} />
          <div className="sb-actions">
            <Button size="sm" variant="outlined" loading={busy} disabled={!more.trim()} onClick={send}>{t('suggest_followup_send')}</Button>
          </div>
        </>
      )}
    </Card>
  )
}

function WriteView() {
  const { t } = useLanguage()
  const { showToast } = useToast()
  const [body, setBody] = useState('')
  const [busy, setBusy] = useState(false)
  const [doneCode, setDoneCode] = useState(null)
  const [codes, setCodes] = useState(() => savedCodes())
  const [lookup, setLookup] = useState('')

  async function submit() {
    if (!body.trim()) { showToast(t('suggest_err_empty'), { tone: 'error' }); return }
    setBusy(true)
    try {
      const code = await submitSuggestion(body.trim())
      setDoneCode(code)
      setBody('')
      setCodes(savedCodes())
    } catch (e) {
      showToast(t('suggest_err', { msg: e.message === 'no_ticket' ? t('suggest_err_ticket') : e.message }), { tone: 'error' })
    }
    setBusy(false)
  }

  function addLookup() {
    const c = lookup.trim().toUpperCase()
    if (!c) return
    rememberCode(c)
    setCodes(savedCodes())
    setLookup('')
  }

  function forget(c) {
    forgetCode(c)
    setCodes(savedCodes())
  }

  return (
    <div className="sb-write">
      <Card className="sb-intro">
        <div className="sb-intro__icon">📮</div>
        <div>
          <h3 className="sb-intro__title">{t('suggest_intro_title')}</h3>
          <ul className="sb-intro__list">
            <li>{t('suggest_intro_1')}</li>
            <li>{t('suggest_intro_2')}</li>
            <li>{t('suggest_intro_3')}</li>
            <li>{t('suggest_intro_4')}</li>
          </ul>
        </div>
      </Card>

      {doneCode ? (
        <Card className="sb-done">
          <div className="sb-done__title">✅ {t('suggest_done_title')}</div>
          <p className="sb-muted">{t('suggest_done_hint')}</p>
          <div className="sb-done__code">
            <code className="sb-code">{doneCode}</code>
            <Button size="sm" variant="outlined" onClick={() => navigator.clipboard?.writeText(doneCode).then(() => showToast(t('suggest_copied')))}>{t('suggest_copy')}</Button>
          </div>
          <div className="sb-actions">
            <Button variant="text" onClick={() => setDoneCode(null)}>{t('suggest_write_another')}</Button>
          </div>
        </Card>
      ) : (
        <Card>
          <Textarea
            id="sb-body"
            label={t('suggest_body')}
            rows={9}
            maxLength={SUGGESTION_MAX}
            value={body}
            onChange={e => setBody(e.target.value)}
            placeholder={t('suggest_placeholder')}
            helper={t('suggest_count', { n: body.length, max: SUGGESTION_MAX })}
          />
          <MediaInsert textareaId="sb-body" value={body} onChange={setBody} upload={writeUpload} resolve={writePreview}
            gifOnly allowUrl={false} maxBytes={SUGGESTION_GIF_MAX} disabled={busy} />
          <div className="sb-actions">
            <Button loading={busy} onClick={submit}>{t('suggest_submit')}</Button>
          </div>
        </Card>
      )}

      <div className="sb-section-h">{t('suggest_mine_title')}</div>
      <div className="sb-lookup">
        <TextField label={t('suggest_lookup')} value={lookup} placeholder="XXXX-XXXX-XXXX" onChange={e => setLookup(e.target.value)} />
        <Button variant="outlined" onClick={addLookup} disabled={!lookup.trim()}>{t('suggest_lookup_btn')}</Button>
      </div>
      {codes.length === 0
        ? <p className="sb-muted">{t('suggest_mine_empty')}</p>
        : codes.map(c => <MySuggestion key={c} code={c} onForget={forget} />)}
    </div>
  )
}

function InboxView() {
  const { t, lang } = useLanguage()
  const { showToast } = useToast()
  const location = useLocation()
  const [items, setItems] = useState(null)
  const [filter, setFilter] = useState('open')
  const [selected, setSelected] = useState(() => new URLSearchParams(location.search).get('id'))
  const [reply, setReply] = useState('')
  const [busy, setBusy] = useState(false)
  const [tick, setTick] = useState(0)

  useEffect(() => {
    let alive = true
    fetchInbox().then(d => { if (alive) setItems(d) }).catch(() => { if (alive) setItems([]) })
    return () => { alive = false }
  }, [tick])

  if (!items) return <Skeleton height="320px" />
  const list = items.filter(s => filter === 'all' || s.status === filter)
  const current = items.find(s => s.id === selected) || null

  async function sendReply() {
    if (!reply.trim()) return
    setBusy(true)
    try {
      await replyAsMinimon(current.id, reply.trim())
      setReply('')
      showToast(t('suggest_reply_sent'))
      setTick(n => n + 1)
    } catch (e) {
      showToast(t('suggest_err', { msg: e.message }), { tone: 'error' })
    }
    setBusy(false)
  }

  async function changeStatus(status) {
    try {
      await setSuggestionStatus(current.id, status)
      showToast(t('suggest_status_changed', { status: t(`suggest_status_${status}`) }))
      setTick(n => n + 1)
    } catch (e) {
      showToast(t('suggest_err', { msg: e.message }), { tone: 'error' })
    }
  }

  return (
    <div className="sb-inbox">
      <div className="sb-filters">
        {['open', 'handled', 'archived', 'all'].map(f => (
          <button key={f} type="button" className={`sb-filter${filter === f ? ' sb-filter--on' : ''}`} onClick={() => setFilter(f)}>
            {f === 'all' ? t('suggest_filter_all') : t(`suggest_status_${f}`)}
            <span className="sb-filter__n">{f === 'all' ? items.length : items.filter(s => s.status === f).length}</span>
          </button>
        ))}
      </div>
      <div className="sb-split">
        <div className="sb-list">
          {list.length === 0 ? <p className="sb-muted sb-pad">{t('suggest_inbox_empty')}</p> : list.map(s => {
            const first = s.messages.find(m => m.sender === 'employee')
            const last = s.messages[s.messages.length - 1]
            const waiting = last?.sender === 'employee'
            return (
              <button key={s.id} type="button" className={`sb-item${s.id === selected ? ' sb-item--on' : ''}`} onClick={() => { setSelected(s.id); setReply('') }}>
                <span className="sb-item__top">
                  <StatusChip status={s.status} t={t} />
                  {waiting && s.status === 'open' && <span className="sb-dot" aria-label={t('suggest_waiting')} />}
                  <span className="sb-date">{fmtDay(s.created_on, lang)}</span>
                </span>
                <span className="sb-item__text">{first ? (stripMedia(first.body) || '🖼️ GIF') : ''}</span>
              </button>
            )
          })}
        </div>
        <div className="sb-detail">
          {!current ? <p className="sb-muted sb-pad">{t('suggest_pick')}</p> : (
            <>
              <div className="sb-detail__head">
                <StatusChip status={current.status} t={t} />
                <span className="sb-date">{t('suggest_received', { date: fmtDay(current.created_on, lang) })}</span>
                <span className="sb-detail__btns">
                  {current.status !== 'handled' && <Button size="sm" variant="outlined" onClick={() => changeStatus('handled')}>{t('suggest_mark_handled')}</Button>}
                  {current.status !== 'archived' && <Button size="sm" variant="text" onClick={() => changeStatus('archived')}>{t('suggest_archive')}</Button>}
                  {current.status !== 'open' && <Button size="sm" variant="text" onClick={() => changeStatus('open')}>{t('suggest_reopen')}</Button>}
                </span>
              </div>
              <Thread messages={current.messages} lang={lang} t={t} resolve={bossGif} />
              <Textarea id="sb-reply" label={t('suggest_reply_label')} rows={4} maxLength={SUGGESTION_MAX} value={reply} onChange={e => setReply(e.target.value)}
                helper={t('suggest_reply_hint')} />
              <MediaInsert textareaId="sb-reply" value={reply} onChange={setReply} upload={bossUpload} resolve={bossGif}
                gifOnly allowUrl={false} maxBytes={SUGGESTION_GIF_MAX} disabled={busy} />
              <div className="sb-actions">
                <Button loading={busy} disabled={!reply.trim()} onClick={sendReply}>{t('suggest_reply_send')}</Button>
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  )
}

export default function SuggestionBox({ userProfile }) {
  const { t } = useLanguage()
  const location = useLocation()
  const isBoss = userProfile?.role === 'boss' && userProfile?.is_active !== false
  const [tab, setTab] = useState(() => (isBoss ? 'inbox' : 'write'))
  const view = isBoss ? tab : 'write'

  return (
    <div className="sb">
      <PageHeader title={t('nav_suggestions')} />
      {isBoss && (
        <Tabs tabs={[
          { key: 'inbox', label: t('suggest_tab_inbox'), active: view === 'inbox', onClick: () => setTab('inbox') },
          { key: 'write', label: t('suggest_tab_write'), active: view === 'write', onClick: () => setTab('write') },
        ]} />
      )}
      {view === 'inbox' ? <InboxView key={location.search} /> : <WriteView />}
    </div>
  )
}
