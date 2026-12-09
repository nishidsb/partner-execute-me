'use strict'
// Explicit, isolated native input acceptance. Never opens a real account or writes userData.
const { app, BrowserWindow, ipcMain } = require('electron')
const fs = require('node:fs'), path = require('node:path'), http = require('node:http')
const out = process.argv[2]
if (!out || !path.isAbsolute(out)) throw Error('An explicit absolute evidence directory is required')
fs.mkdirSync(out, { recursive: true }); app.setPath('userData', path.join(out, 'user-data'))
const timeline = []
const record = (type, data) => { const e = { at: new Date().toISOString(), type, ...data }; timeline.push(e); if (timeline.length > 128) timeline.shift(); fs.appendFileSync(path.join(out, 'native-timeline.jsonl'), JSON.stringify(e) + '\n') }
let win, clicks = 0, busy = false
let source, cua, server, observationTimer
const wait = ms => new Promise(r => setTimeout(r, ms))
app.whenReady().then(async () => {
  source = require('../src/main/inputSource'); source.start()
  cua = require('../src/main/cua')
  const ws=path.join(out,'workspace'); fs.mkdirSync(ws,{recursive:true})
  const nudge=require('../src/main/companion/idleNudge')
  const sleep=nudge.onSleepDeclared({},Date.now());sleep.sleepEvent={id:'native-sleep',at:Date.now()}
  const presence=require('../src/main/companion/presence').createPresence({inputFacts:source.singleton.snapshot,sleepState:()=>sleep,idleSec:source.idleSec})
  presence.setContext({dir:ws,roleId:'native-probe'})
  const returns=[],leaves=[]
  const expression=require('../src/main/companion/expression');expression.setWsDir(()=>ws)
  const missing=require('../src/main/companion/returnEvents').create({getFacts:presence.get,onLeave:e=>leaves.push(e),onBack:e=>{returns.push(e);require('../src/main/companion/returnEvents').raiseBack(expression,e)}})
  observationTimer=setInterval(()=>{missing.tick();const p=presence.get();record('host-observation',{source:source.singleton.snapshot(),sleep:p.sleeping,presence:p.state,returnSignal:p.returnSignal,returns:returns.length,candidates:expression.list({dir:ws}).filter(e=>e.kind==='back').length,spoken:0,gameFacts:0})},1000)
  source.singleton.on('action', e => record('action', e))
  let lastInputId = ''
  source.singleton.on('snapshot', s => {
    if (s.lastEvent && lastInputId !== s.lastEvent.id) { lastInputId = s.lastEvent.id; record('input', s.lastEvent) }
  })
  win = new BrowserWindow({ width: 600, height: 320, title: 'Partner overnight input probe', show: true,
    webPreferences: { nodeIntegration: true, contextIsolation: false } })
  await win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(`<html><head><title>Partner overnight input probe</title></head><body style="font:20px sans-serif;padding:24px;background:#eef4fa"><h3>隔离输入验证窗口</h3><p>这里的点击仅增加测试计数，不操作其他应用。</p><button id="probe" style="width:220px;height:64px">安全测试按钮（0）</button><script>const {ipcRenderer}=require('electron');let n=0;document.querySelector('button').onclick=()=>{document.querySelector('button').textContent='安全测试按钮（'+(++n)+'）';ipcRenderer.send('probe-click',n)};</script></body></html>`))
  ipcMain.on('probe-click', (_e,n) => { clicks=n; record('target-click', { clicks }) })
  function state () { const p=presence.get();return { source: source.singleton.snapshot(), clicks, busy, at: Date.now(),sleep:p.sleeping,presence:p.state,returns:returns.length } }
  async function run (op) {
    if (busy) return { busy: true }
    busy = true
    const before = state(), rawBefore = await cua._call('idle')
    record('test-begin', { op, before, rawBefore })
    try {
      if(op==='move'||op==='takeover'||op==='source-failure'){
        if(op==='source-failure')source.stop()
        const moves=op==='takeover'?200:1
        const base=source.singleton.checkpoint()
        const tools=require('../src/main/companion/autonomy').freeToolsOf({cua:{invoke:async(name,args)=>cua._call(name,args)},userBack:()=>source.singleton.yieldSince(base).yield,journal:e=>record('tool',e)})
        for(let i=0;i<moves;i++) {
          const r=await tools.exec('move',{x:800,y:450})
          if(tools.stopped())throw Error(String(r))
          if(moves>1)await wait(50)
        }
        await wait(100);missing.tick()
        const result={op,before,after:state(),rawBefore,rawAfter:await cua._call('idle')}
        record('test-complete',result);return result
      }
      // Coordinates come from this test window's committed DOM and actual OS content bounds.
      const rect = await win.webContents.executeJavaScript('JSON.stringify(document.querySelector("button").getBoundingClientRect())')
      const r = JSON.parse(rect), b = win.getContentBounds()
      const x = b.x + r.x + r.width / 2, y = b.y + r.y + r.height / 2
      const expectedHwnd = String(win.getNativeWindowHandle().readBigUInt64LE())
      await cua._call('windows', { includeHidden: true })
      const focus = await cua._call('focus', { hwnd: Number(expectedHwnd) })
      if (!focus.ok) throw Error('probe-focus-failed')
      const result = await cua._call(op === 'drag' ? 'drag' : 'click', op === 'drag'
        ? { expectedHwnd, x1: x, y1: y, x2: x + 18, y2: y, durationMs: 5000 }
        : { expectedHwnd, x, y, button: 'left', count: 1 })
      await wait(150)
      const rawAfter = await cua._call('idle'), after = state()
      record('test-complete', { op, result, after, rawAfter })
      return { op, before, after, rawBefore, rawAfter, result }
    } catch (e) { const result = { op, error: e.message, before, after: state() }; record('test-failed', result); return result }
    finally { busy = false }
  }
  server = http.createServer(async (req,res) => {
    res.setHeader('Content-Type','application/json')
    if (req.url === '/state') return res.end(JSON.stringify(state()))
    if (req.method === 'POST' && req.url === '/show') { win.show(); win.restore(); win.focus(); res.end(JSON.stringify({ visible: win.isVisible(), focused: win.isFocused() })); return }
    if (req.method === 'POST' && ['/click','/drag','/move','/takeover','/source-failure'].includes(req.url)) return res.end(JSON.stringify(await run(req.url.slice(1))))
    if (req.method === 'POST' && req.url === '/stop') { res.end('{}'); setTimeout(()=>app.quit(),50); return }
    res.statusCode=404; res.end('{}')
  }).listen(0,'127.0.0.1',()=>{ fs.writeFileSync(path.join(out,'endpoint.json'),JSON.stringify({port:server.address().port})); record('ready',{port:server.address().port,pid:process.pid}) })
})
app.on('before-quit',()=>{ clearInterval(observationTimer);if(cua)cua.stop(); if(source)source.stop(); if(server)server.close(); record('stopped',{}) })
