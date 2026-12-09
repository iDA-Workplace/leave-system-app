import { supabase } from './supabase'
import { RELEASE_DRAFTS } from '../data/releaseDrafts'
import { announceBulletin, notifyBulletinChanged } from './bulletin'

/**
 * 系統更新草稿（2026-12）：規則見 migration 20261214_release_drafts.sql。
 * 只有發布人看得到；資料庫會再確認一次身分。
 */

/** 還沒處理的草稿（不是發布人 → 空的） */
export async function fetchPendingDrafts() {
  if (!RELEASE_DRAFTS.length) return []
  const { data: me } = await supabase.rpc('is_release_publisher')
  if (me !== true) return []
  const { data: handled, error } = await supabase.rpc('handled_release_notes', { p_keys: RELEASE_DRAFTS.map(d => d.seed_key) })
  if (error) return []
  const done = new Set(handled || [])
  return RELEASE_DRAFTS.filter(d => !done.has(d.seed_key))
}

/** 發布：新增系統更新公告 → 請後台發到請假群組＋推播（只發一次） */
export async function publishDraft(seedKey, { title, title_en, body, body_en, items }) {
  const { data: id, error } = await supabase.rpc('publish_release_note', {
    p_seed_key: seedKey, p_title: title, p_title_en: title_en || null, p_body: body || '', p_body_en: body_en || null,
    p_items: items.map(({ kind, audience, zh, en }) => ({ kind, audience, zh: zh.trim(), en: (en || '').trim() })),
  })
  if (error) throw new Error(error.message)
  await announceBulletin(id)
  notifyBulletinChanged()
  return id
}

export async function skipDraft(seedKey) {
  const { error } = await supabase.rpc('skip_release_note', { p_seed_key: seedKey })
  if (error) throw new Error(error.message)
}
