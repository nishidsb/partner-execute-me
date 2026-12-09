'use strict'
/* 触摸反应候选动画语义取证 runner（0.95.1）：独立 electron 实例，不碰运行中的程序。
 * 用法：env -u ELECTRON_RUN_AS_NODE npx electron tools/touch-anim-sheet.js --dir=<skel目录> --anims=a,b,c
 * 产出：captures/touch-anim-sheet.png（每行一条动画 × 4 采样帧网格） */
const { app, BrowserWindow, protocol, net } = require('electron')
const fs = require('node:fs')
const path = require('node:path')

protocol.registerSchemesAsPrivileged([{ scheme: 'aura', privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true } }])

const anims = (process.argv.find(a => a.startsWith('--anims=')) || '').split('=')[1] || ''
const dir = (process.argv.find(a => a.startsWith('--dir=')) || '').split('=')[1] || ''
const outPng = (process.argv.find(a => a.startsWith('--out=')) || '').split('=')[1] || path.join(__dirname, '..', 'captures', 'touch-anim-sheet.png')

app.whenReady().then(async () => {
  protocol.handle('aura', async (request) => {
    const u = new URL(request.url)
    const abs = decodeURIComponent(u.pathname.replace(/^\//, ''))
    const res = await net.fetch('file:///' + abs.replace(/^\/+/, ''))
    const headers = new Headers({ 'access-control-allow-origin': '*' })
    const ct = res.headers.get('content-type')
    if (ct) headers.set('content-type', ct)
    return new Response(res.body, { status: res.status, statusText: res.statusText, headers })
  })
  const rows = anims.split(',').filter(Boolean).length || 1
  const win = new BrowserWindow({ width: 1200, height: Math.min(2200, 24 + rows * 438 + 30), show: false, webPreferences: { nodeIntegration: false, contextIsolation: true, webSecurity: false } })
  const q = new URLSearchParams()
  if (dir) q.set('dir', dir)
  if (anims) q.set('anims', anims)
  await win.loadFile(path.join(__dirname, 'touch-anim-sheet.html'), { query: Object.fromEntries(q) })
  let res = null
  for (let i = 0; i < 300; i++) {
    res = await win.webContents.executeJavaScript('window.__sheetResult ? JSON.stringify(window.__sheetResult) : null').catch(() => null)
    const title = await win.webContents.executeJavaScript('document.title').catch(() => '')
    if (res && /SHEET-(READY|FAIL)/.test(title)) break
    await new Promise(r => setTimeout(r, 100))
  }
  if (!res) { console.log('[sheet] FAIL 超时'); app.exit(1); return }
  const j = JSON.parse(res)
  if (!j.ok) { console.log('[sheet] FAIL ' + (j.error || '') + ' notes=' + (j.notes || []).join('|')); app.exit(1); return }
  const img = await win.webContents.capturePage()
  fs.mkdirSync(path.dirname(outPng), { recursive: true })
  fs.writeFileSync(outPng, img.toPNG())
  console.log('[sheet] ok rows=' + (j.anims || []).length + ' -> ' + outPng)
  console.log('[sheet] notes: ' + (j.notes || []).join(' | '))
  app.exit(0)
})
