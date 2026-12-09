// 把畫面上的 SVG 圖轉成 PNG（升級之路年度報表匯出 Excel 用，2026-12）

/** 把畫面上的圖（SVG）轉成 PNG（base64），匯出 Excel 用。顏色用淺色版（印出來、Excel 裡都是白底） */
export async function svgToPng(id, scale = 2) {
  const svg = document.getElementById(id)
  if (!svg) return null
  const clone = svg.cloneNode(true)
  const vb = svg.viewBox.baseVal
  clone.setAttribute('width', String(vb.width))
  clone.setAttribute('height', String(vb.height))
  // CSS 變數在獨立的圖片裡讀不到：換成淺色版的實際顏色
  const light = { '--ms-chart-bg': '#ffffff', '--ms-chart-grid': '#ececee', '--ms-chart-muted': '#72708f', '--ms-chart-text': '#18181b', '--ms-chart-axis': '#c7c6d2' }
  let xml = new XMLSerializer().serializeToString(clone)
  xml = xml.replace(/var\((--ms-chart-[a-z]+),\s*([^)]+)\)/g, (_, name, fallback) => light[name] || fallback)
  const url = URL.createObjectURL(new Blob([xml], { type: 'image/svg+xml;charset=utf-8' }))
  try {
    const img = new Image()
    await new Promise((resolve, reject) => { img.onload = resolve; img.onerror = reject; img.src = url })
    const canvas = document.createElement('canvas')
    canvas.width = vb.width * scale
    canvas.height = vb.height * scale
    const ctx = canvas.getContext('2d')
    ctx.fillStyle = '#fff'
    ctx.fillRect(0, 0, canvas.width, canvas.height)
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height)
    return { base64: canvas.toDataURL('image/png'), width: vb.width, height: vb.height }
  } finally {
    URL.revokeObjectURL(url)
  }
}
