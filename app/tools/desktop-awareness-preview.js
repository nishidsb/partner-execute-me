'use strict'
// Offline review artifact. Never imports Electron, launches the app, calls a real endpoint or reads user history.
const fs = require('node:fs')
const path = require('node:path')
const { createHash } = require('node:crypto')
const { EventEmitter } = require('node:events')
const { create } = require('../src/main/companion/desktopAwarenessHost')
const { createInferBus } = require('../src/main/companion/inferBus')
const hash = v => createHash('sha256').update(v).digest('hex')
async function main () {
  const out = path.resolve(process.argv[2] || path.join(__dirname, '../.preview/desktop-awareness'))
  fs.mkdirSync(out, { recursive: true })
  let time = 1795248000000, pixel = '0123456789abcdef', fg = null, input = { available: true, humanIdleMs: 12 }
  const events = new EventEmitter(), power = new EventEmitter(), bus = createInferBus(), audit = [], http = [], trace = []
  const cfg = { watchEnabled: true, desktopAwarenessOn: true, desktopAwarenessVisual: true }
  const approved = { ok: true, model: 'qwen3.5:0.8b', digest: 'a'.repeat(64), backend: 'CONTROLLED STUB', profile: 'cpu' }
  power.getSystemIdleState = () => 'active'
  const a = create({ cfgGet: () => cfg, role: () => 'preview-role', now: () => time,
    fullscreen: { foreground: () => fg, onSample: fn => { events.on('sample', fn); return () => events.off('sample', fn) } },
    inputSource: { snapshot: () => input }, powerMonitor: power, bus, getApproval: () => approved,
    hashImage: () => pixel, audit: e => audit.push(e),
    screens: { captureForeground: async o => o.allowed() ? { image: 'data:image/png;base64,AA==' } : null },
    fetchImpl: async (url, options = {}) => {
      const body = options.body ? JSON.parse(options.body) : null
      http.push({ at: time, transport: 'IN-MEMORY STUB; no network', path: new URL(url).pathname,
        ...(body ? { model: body.model, think: body.think, keepAlive: body.keep_alive, options: body.options,
          imageCount: body.messages[0].images.length, imageSha256: hash(body.messages[0].images[0]) } : {}) })
      return { ok: true, json: async () => url.endsWith('/api/tags') ? { models: [{ name: approved.model, digest: approved.digest }] }
        : url.endsWith('/api/ps') ? { models: [] } : { done: true, model: approved.model, message: { content: '{"scene":"editor","phase":"editing"}' } } }
    } })
  a.start()
  async function step (label, patch = {}, dt = 1000) {
    time += dt
    if ('fg' in patch) fg = patch.fg
    if (patch.input) input = patch.input
    if (patch.cfg) { Object.assign(cfg, patch.cfg); a.reconfigure() }
    if (patch.pixel) pixel = patch.pixel
    if (patch.lock != null) power.emit(patch.lock ? 'lock-screen' : 'unlock-screen')
    events.emit('sample', fg)
    for (let i = 0; i < 12; i++) await Promise.resolve()
    await new Promise(resolve => setTimeout(resolve, 1))
    const s = a.status()
    trace.push({ label, at: time, elapsedMs: dt, ...s,
      chatFacts: a.block({ roleId: 'preview-role', userText: '刚才屏幕上你看到了什么' }),
      proactiveFacts: a.block({ roleId: 'preview-role', proactive: true }) })
  }
  await step('浏览器：候选', { fg: { name: 'chrome', hwnd: '10', title: 'PRIVATE A' } })
  await step('浏览器：稳定 1 秒')
  await step('同一窗口局部运动：没有独立事件', { pixel: 'ffffffff00000000' }, 16000)
  await step('快速切窗 A', { fg: { name: 'code', hwnd: '20', title: 'PRIVATE B' } }, 100)
  await step('快速切窗 B', { fg: { name: 'chrome', hwnd: '30', title: 'PRIVATE C' } }, 100)
  await step('最终编辑器', { fg: { name: 'code', hwnd: '20', title: 'PRIVATE B' } }, 100)
  await step('编辑器稳定 1 秒')
  await step('边框游戏开始', { fg: { name: 'StarRail', hwnd: '40', title: 'PRIVATE GAME', full: false } })
  await step('边框游戏稳定：零新增推理')
  await step('游戏暂离', { input: { available: true, humanIdleMs: 310000 } })
  await step('回到游戏', { input: { available: true, humanIdleMs: 10 } })
  await step('回到游戏稳定')
  await step('退出游戏，只处理当前编辑器', { fg: { name: 'code', hwnd: '20', title: 'PRIVATE B' } }, 17000)
  await step('接回编辑器')
  await step('输入失联', { input: { available: false, humanIdleMs: null } })
  await step('输入恢复', { input: { available: true, humanIdleMs: 10 } })
  await step('恢复稳定')
  await step('锁屏', { lock: true })
  await step('解锁', { lock: false })
  await step('解锁稳定')
  await step('未知前台', { fg: { name: 'unclassified', hwnd: '50' } })
  await step('未知前台稳定')
  await step('排除应用', { cfg: { desktopAwarenessExclude: 'secret' }, fg: { name: 'secret', hwnd: '60', title: 'PRIVATE SECRET' } })
  await step('关闭开关', { cfg: { desktopAwarenessOn: false } })
  a.stop(); bus.stop()
  const evidence = { generatedAt: new Date().toISOString(), evidenceClass: 'controlled production modules; synthetic foreground/input; HTTP transport stub',
    realModelLoadedByThisTool: false, actualNetworkRequests: 0, paidRequests: 0,
    trace, http, audit, acceptance: { DA01: 'controlled PASS; real INCOMPLETE', DA02: 'INCOMPLETE: no 40 human-labelled images or real inference',
      DA03: 'controlled PASS; backend real cancellation INCOMPLETE', DA04: 'INCOMPLETE: no real game/input/two-hour test', DA05: 'controlled PASS; natural INCOMPLETE' } }
  const json = JSON.stringify(evidence, null, 2)
  if (/PRIVATE/.test(json)) throw Error('Sensitive foreground title escaped into evidence')
  fs.writeFileSync(path.join(out, 'controlled-replay.json'), json)
  const escaped = json.replace(/</g, '\\u003c')
  const html = `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'"><title>持续桌面感知 · 隔离预览</title><style>
  :root{color-scheme:light;font-family:system-ui,"Microsoft YaHei",sans-serif;color:#152c33;background:#f2f5f4}body{max-width:1100px;margin:36px auto;padding:0 24px}h1{font-size:28px;margin-bottom:8px}.sub{color:#52646a;line-height:1.7}.badge{display:inline-block;padding:5px 10px;background:#e0ebe7;border-radius:5px;font-size:13px;margin:6px 8px 16px 0}.warning{padding:16px 20px;border-left:4px solid #b27e28;background:#fff8e8;line-height:1.7}main{display:grid;grid-template-columns:340px 1fr;gap:20px;margin-top:24px}.panel{background:white;padding:22px;border:1px solid #d9e2df;border-radius:8px}select,button{font:inherit;padding:9px 12px;width:100%;margin:8px 0;border:1px solid #9eb3ad;border-radius:4px;background:white;text-align:left}button{cursor:pointer;background:#176c60;color:white;border:0}dt{color:#647574;font-size:13px;margin-top:16px}dd{margin:5px 0;line-height:1.5;font-weight:600}pre{white-space:pre-wrap;overflow-wrap:anywhere;background:#f5f7f6;padding:16px;line-height:1.65;font-size:12px;font-weight:400}h2{font-size:18px;margin-top:0}.empty{color:#6d7b79;font-weight:400}footer{color:#647574;margin:24px 0;line-height:1.7;font-size:13px}@media(max-width:750px){main{grid-template-columns:1fr}}
  </style><h1>持续桌面感知与陪伴感</h1><p class="sub">0.97.0 源码候选 · 受控生产链路回放 · 2026-11-21</p><span class="badge">实际网络请求 0</span><span class="badge">真实模型加载 0</span><span class="badge">未连接正式实例</span><div class="warning">这是合成前台与输入信号的离线预览。下方“本地视觉”来自内存 HTTP 桩，不代表小模型准确率或游戏性能通过。正式小模型验收锁仍关闭。</div><main><section class="panel"><h2>选择一个状态</h2><select id="step" aria-label="回放步骤"></select><button id="next">下一步</button><dl><dt>活动模式</dt><dd id="mode"></dd><dt>当前活动</dt><dd id="activity"></dd><dt>跳过原因</dt><dd id="skip"></dd><dt>参与证据</dt><dd id="participation"></dd><dt>视觉尝试 / 实际提交</dt><dd id="calls"></dd><dt>在飞 / 等待</dt><dd id="queue"></dd></dl></section><section class="panel"><h2>聊天真正能够取得的最小事实</h2><pre id="facts"></pre><h2>主动表达入口</h2><pre id="silent"></pre><p class="sub">忙碌、没有素材或处于同一阶段时允许保持沉默。没有观察到游戏细节，就不能补写战况。</p></section></main><footer>源模块：desktopAwarenessHost → desktopAwareness → desktopVision → inferBus。此文件没有网络、截图、输入控制或启动程序能力。实机 DA02 / DA04 及自然 DA05 留待签收。</footer><script>const data=${escaped};const select=document.getElementById('step');data.trace.forEach((s,i)=>{const o=document.createElement('option');o.value=i;o.textContent=(i+1)+' · '+s.label;select.appendChild(o)});function show(){const s=data.trace[Number(select.value)],put=(id,t)=>document.getElementById(id).textContent=t;put('mode',s.mode);put('activity',s.activity?s.activity.label:'没有可用活动');put('skip',s.skip||'等待独立事件');put('participation',s.activity?.participating?'前台 + 新鲜输入，只能推测活动类别':'未确认用户持续参与');put('calls',s.counts.requests+' / '+s.counts.nativeRequests);put('queue',s.inFlight+' / '+s.pending);put('facts',s.chatFacts||'本轮不注入桌面事实');put('silent',s.proactiveFacts||'保持沉默：忙碌、无相关新素材或来源未知')}select.addEventListener('change',show);document.getElementById('next').addEventListener('click',()=>{select.value=(Number(select.value)+1)%data.trace.length;show()});show();</script></html>`
  fs.writeFileSync(path.join(out, 'index.html'), html)
  console.log(JSON.stringify({ out, steps: trace.length, controlledNativePosts: http.filter(h => h.path === '/api/chat').length,
    actualNetworkRequests: 0, paidRequests: 0, realModelLoads: 0 }, null, 2))
}
main().catch(e => { console.error(e.message); process.exitCode = 1 })
