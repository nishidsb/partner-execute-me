'use strict'
// 一次性诊断：沿若干竖直列扫描 PNG 像素，输出颜色分界（屁股/座垫面/沙发边）。
// 用法: env -u ELECTRON_RUN_AS_NODE npx electron tools/scan-col.js <in.png> <x1,x2,...> [y0] [y1]
const { app, BrowserWindow } = require('electron')
const fs = require('node:fs')
const path = require('node:path')
const { pathToFileURL } = require('node:url')

const [IN, XS, Y0, Y1] = process.argv.slice(2)
const wait = (ms) => new Promise((r) => setTimeout(r, ms))

function classify (r, g, b) {
  if (r > 150 && g > 110 && b < 110 && r - b > 60) return 'YELLOW' // 座垫格纹
  if (r > 170 && g > 120 && b > 90 && r > b + 30 && g > b + 10) return 'SKIN'
  if (r < 90 && g < 80 && b < 80) return 'DARK'
  if (r > 200 && g > 200 && b > 200) return 'WHITE'
  return 'other'
}

app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: false, webPreferences: { webSecurity: false } })
  const html = `<!DOCTYPE html><html><body><canvas id="c"></canvas><script>
    const img = new Image()
    img.onload = () => {
      const c = document.getElementById('c')
      c.width = img.width; c.height = img.height
      const g = c.getContext('2d')
      g.drawImage(img, 0, 0)
      window.data = g.getImageData(0, 0, c.width, c.height).data
      window.w = c.width; window.h = c.height
      document.title = 'DONE'
    }
    img.src = '${pathToFileURL(path.resolve(IN)).toString()}'
  </script></body></html>`
  await win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html))
  for (let i = 0; i < 30; i++) { await wait(200); if ((await win.webContents.executeJavaScript('document.title')) === 'DONE') break }
  const out = await win.webContents.executeJavaScript(`(() => {
    const d = window.data, w = window.w, h = window.h
    const cls = (r, g, b) => {
      if (r > 150 && g > 110 && b < 110 && r - b > 60) return 'YELLOW'
      if (r > 170 && g > 120 && b > 90 && r > b + 30 && g > b + 10) return 'SKIN'
      if (r < 90 && g < 80 && b < 80) return 'DARK'
      if (r > 200 && g > 200 && b > 200) return 'WHITE'
      return 'other'
    }
    const res = {}
    for (const x of [${XS}]) {
      const rows = []
      for (let y = ${Number(Y0) || 0}; y <= ${Number(Y1) || 1439}; y++) {
        const i = (y * w + x) * 4
        rows.push({ y, c: cls(d[i], d[i+1], d[i+2]), rgb: [d[i], d[i+1], d[i+2]] })
      }
      // 压缩：只留类别变化点
      const seg = []
      let prev = null
      for (const r of rows) { if (r.c !== prev) { seg.push(r.y + ':' + r.c + '(' + r.rgb.join(',') + ')'); prev = r.c } }
      res[x] = seg
    }
    return JSON.stringify(res)
  })()`)
  const j = JSON.parse(out)
  for (const [x, seg] of Object.entries(j)) console.log('x=' + x + '\n  ' + seg.join('\n  '))
  app.exit(0)
})
