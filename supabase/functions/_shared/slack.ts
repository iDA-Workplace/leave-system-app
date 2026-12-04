// Slack Web API 的薄封裝。
//
// 這裡只做「往外送訊息」，沒有任何接收 Slack 進來的請求的程式碼 —— 目前不做
// 「直接在 Slack 上按核准」那類互動功能。互動功能會讓 Slack 反過來打進我們的
// 資料庫，那條路徑沒有登入狀態、繞過 RLS，必須自己驗簽章＋自己檢查權限，
// 風險與工作量都完全不同，所以刻意分開。

import type { Recipient } from './leave.ts'
import { pushToUsers, slackToPush, type PushOptions } from './push.ts'

const SLACK_API = 'https://slack.com/api'

export function requireEnv(name: string): string {
  const v = Deno.env.get(name)
  if (!v) throw new Error(`缺少環境變數 ${name}`)
  return v
}

async function callSlack(method: string, payload: unknown): Promise<Record<string, unknown>> {
  const res = await fetch(`${SLACK_API}/${method}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      Authorization: `Bearer ${requireEnv('SLACK_BOT_TOKEN')}`,
    },
    body: JSON.stringify(payload),
  })

  // Slack 就算失敗也照樣回 HTTP 200，真正的結果在 body.ok / body.error，
  // 所以絕對不能只看 res.ok 就當成功 —— 那會讓所有錯誤都被吃掉。
  const body = await res.json()
  if (!body.ok) throw new Error(`Slack ${method} 失敗：${body.error}`)
  return body
}

/** Slack 有些 API 只收表單格式（files.getUploadURLExternal 就是） */
async function callSlackForm(method: string, params: Record<string, string>): Promise<Record<string, any>> {
  const res = await fetch(`${SLACK_API}/${method}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Authorization: `Bearer ${requireEnv('SLACK_BOT_TOKEN')}` },
    body: new URLSearchParams(params),
  })
  const body = await res.json()
  if (!body.ok) throw new Error(`Slack ${method} 失敗：${body.error}`)
  return body
}

/**
 * 把幾個檔案一次分享到頻道（公告的海報、附件，2026-12）。Slack 會在頻道裡發一則
 * Minimon 的訊息，裡面是這些檔案（圖片直接預覽、文件顯示成檔案卡片）。
 * 需要 Slack App 的 files:write 權限。回傳每個檔案在 Slack 的 id（刪除時用）。
 */
export async function shareFiles(channel: string, files: { name: string; data: Uint8Array }[], threadTs?: string): Promise<string[]> {
  const ids: string[] = []
  for (const f of files) {
    const up = await callSlackForm('files.getUploadURLExternal', { filename: f.name, length: String(f.data.byteLength) })
    const put = await fetch(up.upload_url, { method: 'POST', body: new Blob([f.data as BlobPart]) })
    if (!put.ok) throw new Error(`上傳檔案到 Slack 失敗（${put.status}）`)
    ids.push(up.file_id)
  }
  if (ids.length) {
    await callSlackForm('files.completeUploadExternal', {
      files: JSON.stringify(ids.map((id, i) => ({ id, title: files[i].name }))),
      channel_id: channel,
      ...(threadTs ? { thread_ts: threadTs } : {}),
    })
  }
  return ids
}

/** 刪掉 bot 分享過的檔案（頻道裡那則檔案訊息會一起消失）。已經不在就當作成功。 */
export async function deleteSlackFile(fileId: string) {
  try {
    return await callSlack('files.delete', { file: fileId })
  } catch (e) {
    if (String((e as Error).message).includes('file_not_found') || String((e as Error).message).includes('file_deleted')) return { ok: true }
    throw e
  }
}

/** 改寫 bot 自己發過的訊息（新增假期公告：HR 改了假單內容）。 */
export function updateMessage(channel: string, ts: string, text: string, blocks?: unknown[]) {
  return callSlack('chat.update', { channel, ts, text, blocks })
}

/** 收回 bot 自己發過的訊息（新增假期公告：假單被刪除）。訊息已經不在就當作成功。 */
export async function deleteMessage(channel: string, ts: string) {
  try {
    return await callSlack('chat.delete', { channel, ts })
  } catch (e) {
    if (String((e as Error).message).includes('message_not_found')) return { ok: true }
    throw e
  }
}

/** 發到頻道。channel 傳頻道 ID（C 開頭）。thread 有給的話，回覆在那則訊息的討論串（broadcast＝同時發到頻道）。 */
export function postToChannel(channel: string, text: string, blocks?: unknown[], thread?: { ts: string; broadcast?: boolean }) {
  return callSlack('chat.postMessage', {
    channel, text, blocks, unfurl_links: false,
    ...(thread ? { thread_ts: thread.ts, reply_broadcast: !!thread.broadcast } : {}),
  })
}

/**
 * 私訊某人。channel 直接傳 Slack user ID（U 開頭）即可，Slack 會自動開 DM。
 * 需要 bot token 具備 chat:write 與 im:write 權限。
 */
export function dmUser(slackUserId: string, text: string, blocks?: unknown[]) {
  return callSlack('chat.postMessage', { channel: slackUserId, text, blocks, unfurl_links: false })
}

/**
 * 一次送多人，訊息內容固定（不分語言）。單一個人送失敗（例如某人的
 * slack_user_id 填錯、或已離開 workspace）不應該讓整批通知失敗，所以用
 * allSettled 收集錯誤後回報，而不是讓第一個錯誤就中斷。
 */
export async function dmMany(slackUserIds: string[], text: string, blocks?: unknown[]) {
  const targets = [...new Set(slackUserIds.filter(Boolean))]
  const results = await Promise.allSettled(targets.map(id => dmUser(id, text, blocks)))
  const failures = results
    .map((r, i) => (r.status === 'rejected' ? `${targets[i]}: ${r.reason?.message ?? r.reason}` : null))
    .filter(Boolean)
  return { sent: targets.length - failures.length, failures }
}

/**
 * 一次送多人，但每個人用自己的語言。
 *
 * 先把收件人依語言分組，同一組共用一次 build(lang) 組出來的訊息內容，
 * 組數最多就是 2（zh／en），不會因為收件人多而重複組字串。
 *
 * 有給 push 的話，同一則內容也發 App 推播（2026-11「兩邊都發」）：有系統帳號 id
 * 的人都發，沒有 Slack ID 的人也一樣（只收得到推播）。push 可以是函式，讓不同的
 * 收件人點開通知時到不同的頁面（例如申請人到「我的假單」、通知對象到首頁）。
 */
export async function dmManyLocalized(
  recipients: Recipient[],
  build: (lang: Recipient['language']) => { text: string; blocks?: unknown[] },
  push?: PushOptions | ((r: Recipient) => PushOptions),
) {
  const byLang = new Map<Recipient['language'], Recipient[]>()
  for (const r of recipients) {
    const list = byLang.get(r.language) ?? []
    list.push(r)
    byLang.set(r.language, list)
  }

  let sent = 0
  const failures: string[] = []
  const pushed: string[] = []
  for (const [lang, group] of byLang) {
    const { text, blocks } = build(lang)
    const slackIds = group.map(r => r.slackUserId).filter(Boolean)
    if (slackIds.length) {
      const result = await dmMany(slackIds, text, blocks)
      sent += result.sent
      failures.push(...result.failures.filter((f): f is string => typeof f === 'string'))
    }
    if (push) {
      // 同一個網址的人一起發
      const byUrl = new Map<string, { opts: PushOptions; ids: string[] }>()
      for (const r of group) {
        if (!r.userId) continue
        const opts = typeof push === 'function' ? push(r) : push
        const k = JSON.stringify(opts)
        const entry = byUrl.get(k) ?? { opts, ids: [] }
        entry.ids.push(r.userId)
        byUrl.set(k, entry)
      }
      const text2 = slackToPush(text, blocks)
      for (const { opts, ids } of byUrl.values()) pushed.push(await pushToUsers(ids, text2, opts))
    }
  }
  return { sent, failures, ...(push ? { pushed } : {}) }
}

export function section(markdown: string) {
  return { type: 'section', text: { type: 'mrkdwn', text: markdown } }
}

export function contextLine(markdown: string) {
  return { type: 'context', elements: [{ type: 'mrkdwn', text: markdown }] }
}
