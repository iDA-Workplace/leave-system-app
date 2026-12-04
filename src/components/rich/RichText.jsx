import { useEffect, useState } from 'react'
import { isImageUrl, linkify, parseRich } from '../../lib/richMedia'
import './Rich.css'

/**
 * 顯示「文字＋夾在中間的 GIF／圖片」。
 * resolve(ref) → 圖片網址（或 null）：上傳的圖由呼叫的地方決定怎麼拿（各自的儲存空間、權限）。
 * 網路圖片（https）直接顯示；allowExternal=false 時不載入（意見箱：外部圖片會讓讀的人的 IP 被對方記到）。
 */
export default function RichText({ text, resolve, allowExternal = true, className = '' }) {
  const parts = parseRich(text)
  return (
    <div className={`rich ${className}`}>
      {parts.map((p, i) => (p.type === 'img'
        ? <RichImage key={i} refValue={p.ref} resolve={resolve} allowExternal={allowExternal} />
        : (
          <p key={i} className="rich__text">
            {linkify(p.text).map((s, j) => (s.url
              ? <a key={j} href={s.url} target="_blank" rel="noreferrer">{s.url}</a>
              : <span key={j}>{s.text}</span>))}
          </p>
        )))}
    </div>
  )
}

export function RichImage({ refValue, resolve, allowExternal = true, thumb = false }) {
  const external = isImageUrl(refValue)
  const direct = external && allowExternal ? refValue : null
  const [url, setUrl] = useState(direct)
  const [failed, setFailed] = useState(false)

  useEffect(() => {
    if (external || !resolve) return undefined
    let alive = true
    Promise.resolve(resolve(refValue)).then(u => { if (alive) { if (u) setUrl(u); else setFailed(true) } })
      .catch(() => { if (alive) setFailed(true) })
    return () => { alive = false }
  }, [refValue, resolve, external])

  if (failed || (external && !allowExternal)) return <div className="rich__missing">🖼️</div>
  if (!url) return <div className="rich__loading" />
  if (thumb) return <img className="rich__thumb" src={url} alt="" onError={() => setFailed(true)} />
  return (
    <a href={url} target="_blank" rel="noreferrer" className="rich__imglink">
      <img className="rich__img" src={url} alt="" loading="lazy" onError={() => setFailed(true)} />
    </a>
  )
}
