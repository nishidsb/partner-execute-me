'use strict'
/* 触摸命中取证 runner（B 任务书）：独立 electron 实例，不碰运行中的程序。
 * 用法：env -u ELECTRON_RUN_AS_NODE npx electron tools/touch-hit-dump.js
 * 产出：captures/touch-hit-dump.png（角色+区域叠层+采样点）
 *       captures/touch-hit-dump.json（骨架/区域/采样点命中结果） */
const { app, BrowserWindow, protocol, net } = require('electron')
const fs = require('node:fs')
const path = require('node:path')

protocol.registerSchemesAsPrivileged([{ scheme: 'aura', privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true } }])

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
  const win = new BrowserWindow({
    width: 580, height: 1100, show: false,
    webPreferences: { nodeIntegration: false, contextIsolation: true, webSecurity: false }
  })
  await win.loadFile(path.join(__dirname, 'touch-hit-dump.html'))
  // 等页面取证就绪（最长 25s）
  let res = null
  for (let i = 0; i < 250; i++) {
    res = await win.webContents.executeJavaScript('window.__dumpResult ? JSON.stringify(window.__dumpResult) : null').catch(() => null)
    const title = await win.webContents.executeJavaScript('document.title').catch(() => '')
    if (res && /DUMP-(READY|FAIL)/.test(title)) break
    await new Promise(r => setTimeout(r, 100))
  }
  const outDir = path.join(__dirname, '..', 'captures')
  fs.mkdirSync(outDir, { recursive: true })
  if (res) {
    const j = JSON.parse(res)
    fs.writeFileSync(path.join(outDir, 'touch-hit-dump.json'), JSON.stringify(j, null, 1))
    console.log('[dump] json 落盘 ok=' + j.ok + (j.error ? ' error=' + j.error : ''))
    if (j.ok) {
      const img = await win.webContents.capturePage()
      fs.writeFileSync(path.join(outDir, 'touch-hit-dump.png'), img.toPNG())
      console.log('[dump] png 落盘')
      // 摘要
      const byPart = {}
      for (const smp of j.samples || []) {
        const k = smp.part + (smp.side && smp.side !== 'unknown' ? ':' + smp.side : '')
        byPart[k] = byPart[k] || { inner: 0, boundary: 0, bg: 0, hitOk: 0 }
        if (smp.kind === 'background') byPart[k].bg++
        else if (/boundary/.test(smp.kind)) byPart[k].boundary++
        else byPart[k].inner++
        if (smp.hit && smp.hit.part === smp.part) byPart[k].hitOk++
      }
      for (const [k, v] of Object.entries(byPart)) console.log('  ' + k + '  ' + JSON.stringify(v))
    }
  } else console.log('[dump] 页面 25s 未就绪')
  app.exit(0)
})
