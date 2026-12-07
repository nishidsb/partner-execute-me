'use strict'
/**
 * 0.24.0 出门方案第 1 期 · 随身服务（remote）
 *
 * 手机网页 ←→ 电脑上的「她」。原则：脑子永远在电脑里，手机只是眼睛+手+嘴。
 *   - 记忆天然同源：手机上的对话走同一条 assistant 管线，桌面端能实时看到
 *   - 只监听 127.0.0.1 + Tailscale 网段（有网卡的才绑），公网摸不到
 *   - 口令鉴权：首次开启自动生成 32 位 hex，手机页面填一次存在 localStorage
 *
 * 端点（全部走 ?t= 或 x-token 头鉴权）：
 *   GET  /                 → 手机页面（token 已内嵌）
 *   POST /api/say          {text}                → 聊天 → {reply, display, audio}
 *   POST /api/see          {image(dataURL), note?} → 让她看 → {reply, audio}
 *   POST /api/voice        {audio(dataURL webm)} → 本地/云 ASR → 聊天 → {text, reply, audio}
 *   POST /api/touch        {part}                → 触摸事件（并入触摸管线：情绪账本+通知）
 *   GET  /api/status                             → {ok, charName, obsPort, tsIp}
 *
 * audio = {mime, b64}：用当前 TTS 配置（含本地回退链）合成的她的声音，手机直接播。
 */
const http = require('node:http')
const https = require('node:https')
const os = require('node:os')
const crypto = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')
const { fileURLToPath } = require('node:url')

/* HTTPS：Chrome/Edge 规定 getUserMedia（摄像头/麦克风）只在 https 或 localhost 可用，
 * 手机页必须提供 https 入口（自签证书，首次访问点一次「继续前往」）。 */
const selfsigned = require('selfsigned')

const STATE = {
  running: false,
  servers: [],
  port: 0,
  wantedPort: 0,
  tlsPort: 0,
  token: '',
  hosts: [],
  tsIp: '',
  tsFqdn: '',
  tsServeOn: false,
  lastError: '',
  startedAt: 0,
  reqCount: 0,
  says: []   // 0.59.0 她主动说过的话（近况流，新→旧）
}

let BR = null // bridges：companion 注入的回调集

function log (msg) { try { BR && BR.log && BR.log('[remote] ' + msg) } catch { } }

/** 找 Tailscale 的 IPv4（Windows 网卡名含 Tailscale；Linux/mac 是 tailscale0/tun0 风格） */
function detectTailscaleIp () {
  try {
    const ifs = os.networkInterfaces()
    for (const [name, addrs] of Object.entries(ifs)) {
      if (!/tailscale/i.test(name)) continue
      for (const a of addrs || []) {
        if (a.family === 'IPv4' && !a.internal) return a.address
      }
    }
  } catch { }
  return ''
}

/** 0.59.0 普通局域网的 IPv4（排除回环/Tailscale）：同一路由器下的手机不开
 *  Tailscale 也能连——主人的要求「局域网内自动同步」。只绑具体内网地址，
 *  不会变成 0.0.0.0 公网监听，口令鉴权照旧。 */
function detectLanIps () {
  const out = []
  try {
    const ifs = os.networkInterfaces()
    for (const [name, addrs] of Object.entries(ifs)) {
      if (/tailscale/i.test(name)) continue
      for (const a of addrs || []) {
        if (a && a.family === 'IPv4' && !a.internal) out.push(a.address)
      }
    }
  } catch { }
  return [...new Set(out)]
}

/** 0.59.0 她主动说过的话进「近况」流（宿主在嘀咕/回复出口调用；只留最近 50 条） */
const SAYS_CAP = 50

/** 0.60.0 出门省流判定：这条连接是不是从 Tailscale（=出门在外）进来的。
 * 两条路：① 直连本机 tsIp（socket.localAddress 就是 Tailscale 的 100.64/10 段地址）；
 * ② tailscale serve 反代（localAddress 是 127.0.0.1，但会带 X-Forwarded-For 暴露真实来源）。
 * 局域网入口与本机回环不算省流。 */
function isLeanConn (localAddr, headers) {
  if (STATE.tsIp && localAddr === STATE.tsIp) return true
  if (typeof localAddr === 'string' && /^100\.(6[4-9]|[78][0-9]|1[01][0-9]|12[0-7])\./.test(localAddr)) return true
  const xff = headers && headers['x-forwarded-for']
  if (typeof xff === 'string' && /(^|[,\s])100\./.test(xff)) return true
  return false
}

function noteSay (s) {
  const t = String(s && s.text || '').trim()
  if (!t) return false
  STATE.says.unshift({ kind: String(s.kind || 'narration'), text: t.slice(0, 300), at: Date.now() })
  while (STATE.says.length > SAYS_CAP) STATE.says.pop()
  return true
}

/* ---------------- 0.78.0 同一个她上手机：实时事件通道（SSE） ----------------
 * 桌面 petBridge 的 pet:cmd 广播（say/act/quiet…）镜像到这里，推给手机页——
 * 手机上渲染她的 Spine 身体，动作/台词与桌面同帧跟随（大脑仍在电脑上，手机只是
 * 她的另一具身体）。零依赖：不用 WebSocket，SSE 长连 + 15s 心跳。 */
const SSE_CLIENTS = new Set()
let SSE_HB = null
function ssePayload (ev, obj) { return 'event: ' + ev + '\ndata: ' + JSON.stringify(obj) + '\n\n' }
/** 宿主（main.js petBridge.attach 的 bcast 闭包）调用：镜像广播给手机页 */
function noteBcast (ch, data) {
  if (!SSE_CLIENTS.size) return
  const payload = ssePayload('pet', { ch, data })
  for (const res of SSE_CLIENTS) {
    try { res.write(payload) } catch { SSE_CLIENTS.delete(res) }
  }
}
function sseHeartbeat () {
  if (!SSE_CLIENTS.size) return
  for (const res of SSE_CLIENTS) {
    try { res.write(': hb\n\n') } catch { SSE_CLIENTS.delete(res) }
  }
}

function checkToken (req, urlObj) {
  const q = urlObj.searchParams.get('t')
  const h = req.headers['x-token']
  const t = (typeof h === 'string' && h) || (typeof q === 'string' ? q : '')
  if (!!STATE.token && t === STATE.token) return true
  // 0.80.1 cookie 免重输：首次带 ?t= 打开后种下 ryza_token，之后直接开 / 就能进
  // （应用分身/PWA 从主屏图标启动不带 query——没有这条每次都要拼口令，等于没法用）
  const ck = String(req.headers.cookie || '')
  const m = ck.match(/(?:^|;\s*)ryza_token=([A-Za-z0-9]+)/)
  return !!(m && STATE.token && m[1] === STATE.token)
}

function sendJson (res, code, obj) {
  const body = JSON.stringify(obj)
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Access-Control-Allow-Origin': '*'
  })
  res.end(body)
}

/* 0.78.0 手机端 Spine 资产直发：仅限白名单扩展名，basename 查找防路径穿越 */
const SERVE_MIME = {
  '.skel': 'application/octet-stream',
  '.atlas': 'text/plain; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.webp': 'image/webp',
  '.js': 'text/javascript; charset=utf-8'
}
function serveFile (res, abs) {
  let buf
  try { buf = fs.readFileSync(abs) } catch { return sendJson(res, 404, { ok: false, error: '文件不存在' }) }
  const ext = (abs.match(/\.[a-z0-9]+$/i) || [''])[0].toLowerCase()
  res.writeHead(200, {
    'Content-Type': SERVE_MIME[ext] || 'application/octet-stream',
    'Cache-Control': ext === '.js' ? 'no-store' : 'public, max-age=86400',
    'Access-Control-Allow-Origin': '*'
  })
  res.end(buf)
}

function readBody (req, cap) {
  return new Promise((resolve) => {
    const chunks = []
    let size = 0
    req.on('data', (c) => {
      size += c.length
      if (size > (cap || 16 * 1024 * 1024)) { resolve(null); req.destroy(); return }
      chunks.push(c)
    })
    req.on('end', () => resolve(Buffer.concat(chunks)))
    req.on('error', () => resolve(null))
  })
}

/** file:// URL → {mime, b64}（她的声音随 JSON 一起回手机，省一个鉴权端点） */
function audioPayload (ttsResult) {
  try {
    if (!ttsResult || !ttsResult.ok || !ttsResult.url) return null
    const p = fileURLToPath(ttsResult.url)
    const buf = fs.readFileSync(p)
    const mime = /\.wav$/i.test(p) ? 'audio/wav' : (/\.ogg$/i.test(p) ? 'audio/ogg' : 'audio/mpeg')
    return { mime, b64: buf.toString('base64') }
  } catch { return null }
}

/* 自签证书：每个安装生成一次并落盘（浏览器记住了「继续访问」就不反复弹） */
let CERT = null
async function ensureCert (tsIp) {
  if (CERT) return CERT
  const dir = (BR && BR.certDir) || ''
  const kf = dir ? dir + '/remote-key.pem' : ''
  const cf = dir ? dir + '/remote-cert.pem' : ''
  try {
    if (kf && fs.existsSync(kf) && fs.existsSync(cf)) {
      CERT = { key: fs.readFileSync(kf, 'utf8'), cert: fs.readFileSync(cf, 'utf8') }
      return CERT
    }
  } catch { }
  const altNames = [{ type: 7, ip: '127.0.0.1' }, { type: 2, value: 'localhost' }]
  if (tsIp) altNames.push({ type: 7, ip: tsIp })
  const p = await selfsigned.generate([{ name: 'commonName', value: 'ryza-remote' }], {
    keySize: 2048, algorithm: 'sha256', days: 3650,
    extensions: [{ name: 'subjectAltName', altNames }]
  })
  CERT = { key: p.private, cert: p.cert }
  try {
    if (kf) { fs.writeFileSync(kf, CERT.key); fs.writeFileSync(cf, CERT.cert) }
  } catch (e) { log('证书落盘失败: ' + e.message) }
  return CERT
}

/** OBS 同源代理：/obs/… → http://127.0.0.1:obsPort/…
 * 手机页的 iframe 走这个（同源、随主页面一起 https），避开 https 页面嵌 http iframe 的混合内容拦截 */
function proxyObs (req, res, urlObj) {
  const info = BR.statusInfo ? BR.statusInfo() : {}
  const port = Number(info.obsPort) || 0
  if (!port) { res.writeHead(503, { 'Content-Type': 'text/plain; charset=utf-8' }); return res.end('OBS 画面导出没开') }
  const up = http.request({
    host: '127.0.0.1', port, method: req.method,
    path: urlObj.pathname.replace(/^\/obs/, '') + urlObj.search,
    headers: Object.assign({}, req.headers, { host: '127.0.0.1:' + port })
  }, (ur) => {
    res.writeHead(ur.statusCode || 502, ur.headers)
    ur.pipe(res)
  })
  up.on('error', () => { try { res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end('OBS 连不上') } catch { } })
  req.pipe(up)
}

/* ---------------- Tailscale Serve：真证书入口（自签证书的浏览器会拦摄像头，这条不拦） ---------------- */
const { spawn, execFileSync } = require('node:child_process')

function findTailscaleExe () {
  const candidates = process.platform === 'win32'
    ? [
        'C:\\Program Files\\Tailscale\\tailscale.exe',
        'C:\\Program Files (x86)\\Tailscale\\tailscale.exe'
      ]
    : ['/usr/bin/tailscale', '/usr/local/bin/tailscale', '/opt/homebrew/bin/tailscale']
  for (const p of candidates) { try { if (fs.existsSync(p)) return p } catch { } }
  return null
}

/** 起tailscale serve（--bg 挂后台），成功后手机可用 https://<机器名>.ts.net 直连（Let's Encrypt 真证书）
 *  失败不致命：八成是 tailnet 没开 Serve，日志里留开启链接，自签 https 仍可用。
 *  0.62.4：断电重启实锤——开机瞬间 tailscaled 还没就绪（unexpected state: NoState），
 *  原版只试一次就永久放弃，手机 ts.net 入口一直断到下次重启。按退避序列重试。 */
const TS_RETRY_DELAYS = [30, 60, 120, 300, 600]
function cancelTailscaleRetry () {
  if (STATE.tsRetryTimer) { clearTimeout(STATE.tsRetryTimer); STATE.tsRetryTimer = null }
}
function setupTailscaleServe (port, attempt = 0) {
  cancelTailscaleRetry()
  const exe = findTailscaleExe()
  if (!exe) { log('没找到 tailscale 命令行，跳过真证书入口'); return }
  const retryLater = (why) => {
    if (attempt >= TS_RETRY_DELAYS.length) {
      log('tailscale serve 重试 ' + attempt + ' 次仍失败，放弃（局域网入口不受影响）: ' + why)
      return
    }
    const wait = TS_RETRY_DELAYS[attempt]
    log('tailscale serve 失败（' + why + '），' + wait + ' 秒后重试（第 ' + (attempt + 1) + '/' + TS_RETRY_DELAYS.length + ' 次）')
    STATE.tsRetryTimer = setTimeout(() => { STATE.tsRetryTimer = null; setupTailscaleServe(port, attempt + 1) }, wait * 1000)
    if (STATE.tsRetryTimer.unref) STATE.tsRetryTimer.unref()
  }
  try {
    const fqdn = String(JSON.parse(execFileSync(exe, ['status', '--json'], { timeout: 8000 }).toString()).Self?.DNSName || '').replace(/\.$/, '')
    if (!fqdn) { log('tailscale 没给出机器域名，跳过真证书入口'); return }
    STATE.tsFqdn = fqdn
    const r = spawn(exe, ['serve', '--bg', String(port)], { stdio: ['ignore', 'pipe', 'pipe'] })
    let out = ''
    r.stderr.on('data', (c) => { out += c })
    r.stdout.on('data', (c) => { out += c })
    r.on('error', (e) => { retryLater(String(e && e.message).slice(0, 120)) })
    r.on('close', (code) => {
      const text = out.trim()
      if (code === 0) {
        STATE.tsServeOn = true
        log(`tailscale serve 已挂上：https://${fqdn}/（真证书，摄像头/麦克风可用）`)
      } else if (/not enabled/i.test(text)) {
        const link = (text.match(/https:\/\/login\.tailscale\.com\/\S+/) || [''])[0]
        log('tailnet 没开 Serve。要真证书入口请先点这个链接开启（一次性）：' + (link || 'https://login.tailscale.com/admin/settings/serve'))
        if (link) STATE.tsServeHint = link
      } else {
        retryLater(text.slice(0, 120) || ('exit ' + code))
      }
    })
  } catch (e) { retryLater(String(e && e.message).slice(0, 120)) }
}

function teardownTailscaleServe () {
  cancelTailscaleRetry()
  if (!STATE.tsServeOn) return
  STATE.tsServeOn = false
  const exe = findTailscaleExe()
  if (!exe) return
  try { spawn(exe, ['serve', 'reset'], { stdio: 'ignore' }) } catch { }
}

async function handleApi (req, res, urlObj) {
  const route = urlObj.pathname
  // ---------- 无需 body 的 ----------
  if (req.method === 'GET' && route === '/api/status') {
    return sendJson(res, 200, {
      ok: true, running: STATE.running, port: STATE.port, tlsPort: STATE.tlsPort, tsIp: STATE.tsIp, tsFqdn: STATE.tsFqdn,
      hosts: STATE.hosts,
      ...(BR.statusInfo ? BR.statusInfo() : {})
    })
  }
  // 0.59.0 她的近况：心情/目标/手记最新段 + 她主动说过的话（宿主 nearState 现算）
  if (req.method === 'GET' && route === '/api/state') {
    return sendJson(res, 200, Object.assign({ ok: true, says: STATE.says }, BR.nearState ? BR.nearState() : {}))
  }
  // 0.78.0 实时事件流（SSE）：连上先推一帧快照（近况+她的 Spine 资产清单），
  // 之后 petBridge 广播镜像实时推（say=台词、act=动作词、quiet…）。零依赖长连。
  if (req.method === 'GET' && route === '/api/events') {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-store',
      'Connection': 'keep-alive',
      'Access-Control-Allow-Origin': '*'
    })
    const spine = BR.spineState ? BR.spineState() : null
    const snap = {
      ok: true,
      says: STATE.says.slice(0, 8),
      mood: BR.nearState ? (BR.nearState().mood) : null,
      spine
    }
    res.write(ssePayload('snapshot', snap))
    SSE_CLIENTS.add(res)
    log('手机端身体接入（SSE）→ 在线 ' + SSE_CLIENTS.size)
    req.on('close', () => { SSE_CLIENTS.delete(res) })
    return
  }
  // 0.78.0 手机端 Spine 身体渲染资产：runtime 库 + 四个共享动作模块 + 手机端渲染器
  if (req.method === 'GET' && /^\/spine\/(lib|phone-pet)\.js$/.test(route)) {
    const name = route === '/spine/lib.js' ? 'renderer/companion/libs.js' : 'renderer/phone-pet.js'
    return serveFile(res, path.join(__dirname, '..', name))
  }
  if (req.method === 'GET' && /^\/spine\/shared\/spine-(words|actions|drivers|skin)\.js$/.test(route)) {
    return serveFile(res, path.join(__dirname, '..', 'renderer', 'shared', route.split('/').pop()))
  }
  // 她的骨架/贴图：只发 BR.spineState() 报备过的文件（basename 查找，防穿越）
  if (req.method === 'GET' && /^\/spine\/asset\/[A-Za-z0-9._-]+$/.test(route)) {
    const want = route.split('/').pop()
    const st = BR.spineState ? BR.spineState() : null
    if (!st || !Array.isArray(st.files)) return sendJson(res, 404, { ok: false, error: '角色没有 Spine 资产' })
    const hit = st.files.find((f) => path.basename(f) === want)
    if (!hit) return sendJson(res, 404, { ok: false, error: '文件不在资产白名单' })
    return serveFile(res, hit)
  }
  // 0.75.8 热重载 overlay：渲染层 JS 改动后免重启应用（GPU 看门狗同款语义）
  if (req.method === 'GET' && route === '/api/reload') {
    if (!BR.reloadOverlays) return sendJson(res, 200, { ok: false, error: '电脑端还没接上重载能力（需更新主程序）' })
    try { BR.reloadOverlays() } catch (e) { return sendJson(res, 200, { ok: false, error: String((e && e.message) || e) }) }
    return sendJson(res, 200, { ok: true })
  }
  // 0.75.9 开发直调（零 LLM token）：行为点播不走对话管线——坐姿/家具校准这类
  // 测试以前靠 /api/say 真跑一遍模型（烧 token 且污染记忆），现在本地 curl 直调。
  // kind: sofa|bed（点播家具）| sit|stand（原地坐/起立）| nap（右下角打盹）
  //       | nudge（坐姿微调，参数 for=sofa|bed&dx=..&dy=..，值落盘重启不丢）
  if (req.method === 'GET' && route === '/api/dev/act') {
    if (!BR.devAct) return sendJson(res, 200, { ok: false, error: '电脑端还没接上直调能力（需更新主程序）' })
    const kind = String(urlObj.searchParams.get('kind') || '').trim()
    if (!kind) return sendJson(res, 400, { ok: false, error: '缺 kind（sofa|bed|sit|stand|nap|nudge）' })
    let r = null
    try { r = BR.devAct(kind, urlObj.searchParams) } catch (e) { return sendJson(res, 200, { ok: false, error: String((e && e.message) || e) }) }
    return sendJson(res, 200, Object.assign({ ok: true, kind }, r || {}))
  }
  // 0.75.9 开发截屏：抓家具所在屏的 overlay 整窗（透明底 PNG，角色+家具同帧）——
  // 坐姿像素校准用（截图量屁股 vs 座垫面差几像素 → nudge 修正 → 再截验证）。
  // 返回 JSON {b64}，本地落盘看图。
  if (req.method === 'GET' && route === '/api/dev/shot') {
    if (!BR.devShot) return sendJson(res, 200, { ok: false, error: '电脑端还没接上截屏能力（需更新主程序）' })
    let r = null
    try { r = await BR.devShot(urlObj.searchParams) } catch (e) { return sendJson(res, 200, { ok: false, error: String((e && e.message) || e) }) }
    return sendJson(res, 200, Object.assign({ ok: true }, r || {}))
  }
  // 0.75.9 开发快照：家具布局矩形/座位面/她当前坐标/微调值——配合本机截屏
  // 做坐姿像素校准（截图量偏差 px → nudge 修正 → 再截屏验证，全程不惊动她的大脑）
  if (req.method === 'GET' && route === '/api/dev/snap') {
    if (!BR.devSnap) return sendJson(res, 200, { ok: false, error: '电脑端还没接上快照能力（需更新主程序）' })
    let r = null
    try { r = BR.devSnap() } catch (e) { return sendJson(res, 200, { ok: false, error: String((e && e.message) || e) }) }
    return sendJson(res, 200, Object.assign({ ok: true }, r || {}))
  }
  const bodyRaw = await readBody(req, req.method === 'POST' && route === '/api/see' ? 14 * 1024 * 1024 : 16 * 1024 * 1024)
  if (!bodyRaw) return sendJson(res, 400, { ok: false, error: '请求体读取失败或超限' })
  let body = {}
  try { body = JSON.parse(bodyRaw.toString('utf8') || '{}') } catch { return sendJson(res, 400, { ok: false, error: 'JSON 解析失败' }) }

  // ---------- 触摸：并入触摸管线（情绪账本 + 2.5s 合并注入），桌面手机同一份账本 ----------
  if (route === '/api/touch') {
    const part = String(body.part || '').slice(0, 20)
    if (!part) return sendJson(res, 400, { ok: false, error: '缺 part' })
    try { if (BR.touch) BR.touch(part) } catch { }
    return sendJson(res, 200, { ok: true })
  }

  // ---------- 手机本地数据同步（0.24.0 第 3 期）：手机上先存本地，你点「同步」才上来 ----------
  // items: [{type:'health'|'note'|'mood', at, data:{...}}]，宿主决定怎么落盘（健康记录/自我层事件）
  if (route === '/api/sync') {
    const items = Array.isArray(body.items) ? body.items.slice(0, 300) : []
    if (!items.length) return sendJson(res, 400, { ok: false, error: '没有要同步的内容' })
    if (!BR.sync) return sendJson(res, 200, { ok: false, error: '电脑端还没接上同步能力' })
    try {
      const r = await BR.sync(items)
      return sendJson(res, 200, r)
    } catch (e) {
      return sendJson(res, 200, { ok: false, error: String((e && e.message) || e) })
    }
  }

  // ---------- 让她看：拍一张 + 一句话，走同一条聊天管线（视觉模型看图） ----------
  if (route === '/api/see') {
    const img = String(body.image || '')
    const note = String(body.note || '').trim().slice(0, 300)
    if (!/^data:image\/(png|jpeg|jpg|webp);base64,/.test(img)) {
      return sendJson(res, 400, { ok: false, error: 'image 要是 dataURL' })
    }
    const text = (note ? note + '\n' : '') + '（这是我现在用手机摄像头看到的画面，看看有什么想说的）'
    const r = await BR.send(text, [img])
    if (!r.ok) return sendJson(res, 200, { ok: false, error: r.error || '她没答上来' })
    const audio = await BR.ttsSpeak(r.content)
    return sendJson(res, 200, { ok: true, reply: r.content, display: r.display || r.content, audio: audioPayload(audio) })
  }

  // ---------- 语音留言：ASR → 聊天 → 她的声音 ----------
  if (route === '/api/voice') {
    const audio = String(body.audio || '')
    const m = audio.match(/^data:(audio\/[\w.+-]+);base64,(.+)$/)
    if (!m) return sendJson(res, 400, { ok: false, error: 'audio 要是 dataURL' })
    const tr = await BR.transcribe(m[2], m[1])
    if (!tr.ok) return sendJson(res, 200, { ok: false, error: tr.message || '没听清' })
    const r = await BR.send(tr.text, [])
    if (!r.ok) return sendJson(res, 200, { ok: true, text: tr.text, reply: '', error: r.error || '她没答上来' })
    const tts = await BR.ttsSpeak(r.content)
    return sendJson(res, 200, { ok: true, text: tr.text, reply: r.content, display: r.display || r.content, audio: audioPayload(tts) })
  }

  // ---------- 打字聊天 ----------
  if (route === '/api/say') {
    let text = String(body.text || '').trim().slice(0, 4000)
    if (!text) return sendJson(res, 400, { ok: false, error: '内容为空' })
    /* 0.45.71 防伪：这条管线写的是「主人亲口说的话」——记录、记忆、语气样本全当真。
     * 我 10-31 23:42 拿它做端到端验证，一句「盯着我刷行测，今天要学到一点」就被当成了他的约定，
     * 她抱着这个没发生过的约定过了一夜。以后测试一律带 probe=1，落进数据的文本自带
     * 〔测试注入〕前缀，tools/purge-probe.js 一键能清干净。 */
    if (String(body.probe || '') === '1' || /[?&]probe=1\b/.test(String(req.url || ''))) {
      text = '〔测试注入〕' + text
    }
    const r = await BR.send(text, [])
    if (!r.ok) return sendJson(res, 200, { ok: false, error: r.error || '她没答上来' })
    const tts = await BR.ttsSpeak(r.content)
    return sendJson(res, 200, { ok: true, reply: r.content, display: r.display || r.content, audio: audioPayload(tts) })
  }

  return sendJson(res, 404, { ok: false, error: 'unknown endpoint' })
}

/* ---------------- 0.80.1 PWA：应用分身化（manifest / 图标 / 登录页） ---------------- */

function manifestJson () {
  return JSON.stringify({
    name: '她 · 随身', short_name: '莱莎',
    start_url: '/', display: 'standalone',
    background_color: '#0f1115', theme_color: '#0f1115',
    icons: [
      { src: '/icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
      { src: '/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any maskable' }
    ]
  })
}

/** 登录页（没带口令/口令不对时）：粘一次口令跳转，cookie 种下后从此免输 */
function loginPageHtml () {
  return '<!doctype html><html><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<title>她 · 随身 — 登录</title>' +
    '<style>body{background:#0f1115;color:#e8e6e0;font:16px/1.7 system-ui,-apple-system,sans-serif;' +
    'display:flex;flex-direction:column;align-items:center;justify-content:center;height:100vh;margin:0}' +
    'input{background:#22262d;border:1px solid #333842;color:#e8e6e0;border-radius:12px;' +
    'padding:12px 14px;font-size:16px;width:min(320px,80vw);outline:none}' +
    'button{margin-top:16px;background:#2b4a7a;color:#fff;border:0;border-radius:12px;padding:12px 30px;font-size:16px}</style>' +
    '</head><body><div style="font-size:22px">她 · 随身</div>' +
    '<div style="color:#8b8f98;font-size:13px;margin:8px 0 24px">粘贴电脑设置里的「随身服务」访问口令</div>' +
    '<input id="t" placeholder="口令" autocomplete="off">' +
    '<button onclick="go()">进去</button>' +
    '<script>function go(){var v=document.getElementById("t").value.trim();' +
    'if(v)location.href="/?t="+encodeURIComponent(v)}' +
    'document.getElementById("t").addEventListener("keydown",function(e){if(e.key==="Enter")go()});' +
    'document.getElementById("t").focus()</script></body></html>'
}

/* 图标：零依赖手绘 PNG（圆角方块 + 奶油心，莱莎棕配色）——不引任何图片库 */
let CRC_T = null
function crc32 (buf) {
  if (!CRC_T) {
    CRC_T = []
    for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1); CRC_T[n] = c }
  }
  let c = 0xFFFFFFFF
  for (let i = 0; i < buf.length; i++) c = CRC_T[(c ^ buf[i]) & 0xFF] ^ (c >>> 8)
  return (c ^ 0xFFFFFFFF) >>> 0
}
function pngChunk (type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length)
  const td = Buffer.concat([Buffer.from(type, 'ascii'), data])
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td))
  return Buffer.concat([len, td, crc])
}
const ICON_CACHE = {}
function iconPng (size) {
  if (ICON_CACHE[size]) return ICON_CACHE[size]
  const px = Buffer.alloc(size * size * 4)
  const r = Math.round(size * 0.22)
  const bg = [0x6b, 0x4a, 0x3a] // 莱莎棕
  const fg = [0xf2, 0xe3, 0xc9] // 奶油
  const cx = size / 2, cy = size * 0.52, hs = size * 0.34
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const i = (y * size + x) * 4
      // 圆角方块：四角在圆外则透明
      let inside = true
      const ex = x < r ? r - x : (x >= size - r ? x - (size - 1 - r) : 0)
      const ey = y < r ? r - y : (y >= size - r ? y - (size - 1 - r) : 0)
      if (ex > 0 && ey > 0 && ex * ex + ey * ey > r * r) inside = false
      // 心形：隐式方程 (x²+y²-1)³ - x²y³ ≤ 0
      let isHeart = false
      if (inside) {
        const nx = (x - cx) / hs, ny = -(y - cy) / hs
        const v = nx * nx + ny * ny - 1
        if (nx * nx + ny * ny <= 1.3 && Math.pow(v, 3) - nx * nx * ny * ny * ny <= 0) isHeart = true
      }
      const c = isHeart ? fg : bg
      px[i] = c[0]; px[i + 1] = c[1]; px[i + 2] = c[2]; px[i + 3] = inside ? 255 : 0
    }
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(size, 0); ihdr.writeUInt32BE(size, 4)
  ihdr[8] = 8; ihdr[9] = 6 // 8bit RGBA
  const stride = size * 4 + 1
  const raw = Buffer.alloc(size * stride)
  for (let y = 0; y < size; y++) {
    raw[y * stride] = 0 // filter: none
    px.copy(raw, y * stride + 1, y * size * 4, (y + 1) * size * 4)
  }
  const png = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', require('zlib').deflateSync(raw, { level: 9 })),
    pngChunk('IEND', Buffer.alloc(0))
  ])
  ICON_CACHE[size] = png
  return png
}

/* ---------------- 手机页面 ---------------- */

const PAGE = `<!doctype html>
<html lang="zh"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1,user-scalable=no,viewport-fit=cover">
<link rel="manifest" href="/manifest.webmanifest">
<link rel="icon" href="/icon-192.png">
<link rel="apple-touch-icon" href="/icon-192.png">
<meta name="theme-color" content="#0f1115">
<meta name="mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-status-bar-style" content="black-translucent">
<title>她 · 随身</title>
<style>
  html,body{margin:0;height:100%;background:#0f1115;color:#e8e6e0;font:15px/1.6 system-ui,-apple-system,'Segoe UI',sans-serif;
    display:flex;flex-direction:column;overflow:hidden;-webkit-tap-highlight-color:transparent}
  #her{position:fixed;inset:0;z-index:0;display:flex;align-items:flex-end;justify-content:center;background:#0f1115}
  #her img{width:100%;height:100%;object-fit:cover;background:transparent}
  #touch{position:absolute;inset:0}
  #chat{position:relative;z-index:1;flex:1;display:flex;flex-direction:column;justify-content:flex-end;min-height:0;
    pointer-events:none} /* 全屏容器不能挡住下面的触摸层，交互只留给具体控件 */
  #grip,#bar{pointer-events:auto}
  #msgs{flex:none;height:44vh;overflow-y:auto;padding:10px 14px;background:transparent;pointer-events:none}
  #grip{height:20px;display:flex;align-items:center;justify-content:center;touch-action:none;cursor:ns-resize}
  #grip::before{content:'';width:46px;height:4px;border-radius:2px;background:rgba(255,255,255,.35)}
  .m{max-width:86%;padding:8px 12px;border-radius:14px;margin-bottom:8px;word-break:break-word}
  .me{background:#2b4a7a;margin-left:auto}
  .her{background:#26292f}
  .sys{color:#8b8f98;font-size:12px;text-align:center;margin:4px 0}
  #bar{display:flex;gap:8px;padding:8px 10px calc(8px + env(safe-area-inset-bottom));background:rgba(23,26,32,.72)}
  #txt{flex:1;background:#22262d;border:1px solid #333842;color:#e8e6e0;border-radius:18px;padding:9px 14px;font-size:15px;outline:none}
  button{background:#2b4a7a;color:#fff;border:0;border-radius:50%;width:44px;height:44px;font-size:20px;flex:none}
  button:active{filter:brightness(1.2)}
  #mic.rec{background:#a33}
  #cam{background:#2f6e4f}
  #status{font-size:11px;color:#8b8f98;text-align:center;padding:2px 0}
  /* 0.59.0 近况面板：她的心情/目标/手记/嘀咕 */
  #nearbtn{position:fixed;top:calc(10px + env(safe-area-inset-top));right:10px;z-index:3;background:rgba(23,26,32,.78);
    color:#e8e6e0;border:1px solid #333842;border-radius:16px;padding:5px 13px;font-size:13px}
  /* 0.78.0 真身模式：她的 Spine 身体直接在手机上渲染（大脑仍在电脑） */
  #truebtn{position:fixed;top:calc(10px + env(safe-area-inset-top));left:10px;z-index:3;background:rgba(23,26,32,.78);
    color:#e8e6e0;border:1px solid #333842;border-radius:16px;width:auto;height:auto;padding:5px 13px;font-size:13px}
  #petBubble{position:absolute;left:50%;transform:translateX(-50%);bottom:38%;max-width:80%;background:rgba(23,26,32,.86);
    border:1px solid #333842;color:#e8e6e0;border-radius:14px;padding:8px 12px;font-size:14px;display:none;z-index:2;
    word-break:break-word}
  #near{position:fixed;left:10px;right:10px;top:calc(48px + env(safe-area-inset-top));bottom:110px;z-index:2;
    overflow-y:auto;background:rgba(20,23,29,.94);border:1px solid #333842;border-radius:14px;
    padding:12px 14px;display:none;font-size:13px;line-height:1.6}
  #near h3{font-size:12px;color:#8b8f98;font-weight:400;margin:10px 0 4px}
  #near h3:first-child{margin-top:0}
  #near .mut{color:#8b8f98}
  #near .s{padding:4px 0;border-bottom:1px dashed #333842}
  #near .bar{height:6px;border-radius:3px;background:#333842;overflow:hidden;margin:3px 0}
  #near .bar i{display:block;height:100%;background:#7ab0ff;border-radius:3px}
</style></head><body>
<div id="her"><div id="herbox" style="position:absolute;inset:0;display:flex;align-items:flex-end;justify-content:center"></div></div>
<div id="chat">
  <div id="grip" title="拖动调整聊天区高度"></div>
  <div id="msgs"></div>
  <div id="status">连接中…</div>
  <div id="bar">
    <button id="cam" title="让她看">📷</button>
    <input id="txt" placeholder="跟她说点什么…"/>
    <button id="send">➤</button>
    <button id="mic" title="按住说话">🎤</button>
  </div>
</div>
<button id="nearbtn">近况</button>
<button id="truebtn">真身</button>
<div id="near"></div>
<script>
var TOKEN = '__TOKEN__'
/* 0.60.0 出门省流：服务端按入口网卡判定（Tailscale 段=出门），客户端再兜一层 ts.net 域名判定 */
var LEAN = __LEAN__ || /(^|\\.)ts\\.net$/.test(location.hostname)
var api = function (path, body) {
  return fetch(path, { method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-token': TOKEN },
    body: JSON.stringify(body || {}) })
    .then(function (r) { return r.json() })
}
var msgs = document.getElementById('msgs'), statusEl = document.getElementById('status')
function addMsg (cls, text) {
  var d = document.createElement('div'); d.className = 'm ' + cls; d.textContent = text
  msgs.appendChild(d); msgs.scrollTop = msgs.scrollHeight
  return d
}
function playAudio (a) {
  if (!a || !a.b64) return
  try {
    var bin = atob(a.b64), arr = new Uint8Array(bin.length)
    for (var i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i)
    var u = URL.createObjectURL(new Blob([arr], { type: a.mime }))
    new Audio(u).play().catch(function () {})
  } catch (e) {}
}
var busy = false
function ask (path, body, hold) {
  if (busy) return Promise.resolve()
  busy = true; statusEl.textContent = '她在想…'
  var my = addMsg('me', hold || '…')
  return api(path, body).then(function (r) {
    if (!r.ok) { my.textContent = hold || '(发送失败)'; addMsg('sys', r.error || '失败了，再试一次？'); return }
    if (r.text) my.textContent = r.text; else my.textContent = hold
    if (r.reply) addMsg('her', r.display || r.reply)
    playAudio(r.audio)
  }).catch(function () { addMsg('sys', '网络不通了') })
    .finally(function () { busy = false; statusEl.textContent = '已连接 · ' + (STATE_NAME || '') })
}
var STATE_NAME = ''
var herReady = false // 形象流注入过就不再重复（OBS 后开也能自动出现）
var statusTimer = null
function loadStatus () {
  fetch('/api/status?t=' + TOKEN).then(function (r) { return r.json() }).then(function (s) {
  STATE_NAME = s.charName || ''
  statusEl.textContent = '已连接 · ' + STATE_NAME
  /* 0.59.0：局域网直连也是入口了——只有「连本机+局域网都没有、Tailscale 也没有」才提示出门连不上 */
  if (!s.tsIp && !(s.hosts && s.hosts.length > 1)) statusEl.textContent += '（注意：没有可用的外部地址，出门就连不上了）'
  /* 她的形象：复用 OBS 画面导出那路流（同一台电脑、同一个 hostname，端口不同）。
     OBS 后开也没关系：拿不到 obsPort 就每 5 秒重查，一开形象自动出现 */
  if (s.obsPort) {
    if (statusTimer) { clearInterval(statusTimer); statusTimer = null }
    if (herReady) return
    herReady = true
    var box = document.getElementById('herbox')
    /* 不再嵌 OBS 的 iframe——它内部 fetch('/frame') 是绝对路径，在 /obs/ 代理下会打到自家服务上 401。
       手机页自己拉 /obs/frame（同源代理，跟随 http/https），双缓冲换 src 防闪 */
    box.innerHTML = '<img id="herimg" alt="" style="width:100%;height:100%;object-fit:cover;background:transparent">' +
      '<div id="touch" style="position:absolute;inset:0"></div>'
    var herImg = document.getElementById('herimg')
    /* 拉帧：fetch→blob→离屏解码完再换 src。
       旧写法（新 URL 直接赋给 img.src）会在加载瞬间清空画面 → 背景一闪一闪，且每帧实际请求两次。
       帧率/画质/分辨率跟随电脑端设置（streamFps/streamQ/streamH） */
    var SFPS = Math.max(1, Math.min(30, Number(s.streamFps) || 10))
    var SQ = Math.max(40, Math.min(95, Number(s.streamQ) || 75))
    var SH = Number(s.streamH) || 0
    var frameMs = Math.max(33, Math.round(1000 / SFPS))
    if (LEAN) {
      /* 出门省流：1080p@10fps 在 4G/中继链路上必卡——降成 360p@0.4fps（带宽 ~1/50），
         聊天与近况不受影响；想看清楚可以回到局域网再开 */
      SFPS = 1; SQ = Math.min(SQ, 45); SH = 360; frameMs = 2500
      addMsg('sys', '（出门省流模式：画面降到约每 2.5 秒一帧以省流量，聊天不受影响）')
    }
    ;(function pull () {
      var t0 = Date.now()
      fetch('/obs/frame?fmt=jpg&q=' + SQ + '&h=' + SH + '&t=' + TOKEN, { cache: 'no-store' })
        .then(function (r) { return r.ok ? r.blob() : null })
        .then(function (b) {
          if (!b) { setTimeout(pull, 800); return }
          var url = URL.createObjectURL(b)
          var im = new Image()
          im.onload = function () {
            var old = herImg.src
            herImg.src = url
            if (old && old.indexOf('blob:') === 0) { try { URL.revokeObjectURL(old) } catch (e) {} }
            setTimeout(pull, Math.max(0, frameMs - (Date.now() - t0)))
          }
          im.onerror = function () { try { URL.revokeObjectURL(url) } catch (e) {} ; setTimeout(pull, 1000) }
          im.src = url
        })
        .catch(function () { setTimeout(pull, 1200) })
    })()
    bindTouch()
  } else if (!herReady) {
    if (!statusTimer) {
      addMsg('sys', '（把电脑设置里的「OBS 画面导出」打开，这里就能看到她、摸到她——开着的话 5 秒内会自动出现）')
      statusTimer = setInterval(loadStatus, 5000)
    }
  }
  /* 摄像头/麦克风只有受信任的 https 才能用（浏览器安全规定）：
     优先给 ts.net 真证书入口（无任何警告），退而求其次给自签 https（首次要点「继续前往」，部分浏览器仍会拦摄像头） */
  var needTls = !location.origin.startsWith('https') || (s.tsFqdn && location.hostname !== s.tsFqdn)
  if (needTls && !window.__tlsHinted && (s.tsFqdn || s.tlsPort)) {
    window.__tlsHinted = true
    var a = document.createElement('div'); a.className = 'm sys'
    var link = document.createElement('a')
    if (s.tsFqdn) {
      link.href = 'https://' + s.tsFqdn + '/?t=' + TOKEN
      link.textContent = '① 点这里换到正式证书入口（语音/摄像头都能用，无任何警告）'
    } else {
      link.href = 'https://' + location.hostname + ':' + s.tlsPort + '/?t=' + TOKEN
      link.textContent = '① 点这里切换到语音/摄像头可用的入口（首次会提示证书风险：点「高级」→「继续前往」）'
    }
    link.style.color = '#7ab0ff'
    a.appendChild(link); msgs.appendChild(a); msgs.scrollTop = msgs.scrollHeight
  }
}).catch(function () { statusEl.textContent = '连不上电脑'; if (!herReady) setTimeout(loadStatus, 5000) })
}
loadStatus()
addMsg('sys', '（长按 📷 可切换前/后摄像头，拖动上面的横条可调整聊天区高度）')
/* 聊天区高度拖拽：抓住 grip 上下拉，记住偏好 */
var grip = document.getElementById('grip')
var gdrag = null
function applyMsgsH (h) {
  var max = window.innerHeight * 0.82 - 110
  var min = window.innerHeight * 0.14
  h = Math.max(min, Math.min(max, h))
  document.getElementById('msgs').style.height = h + 'px'
  return h
}
try {
  var savedMsgsH = Number(localStorage.getItem('ryzaMsgsH'))
  if (savedMsgsH > 0) applyMsgsH(savedMsgsH)
} catch (e) { }
grip.addEventListener('pointerdown', function (e) {
  gdrag = { y: e.clientY, h: document.getElementById('msgs').getBoundingClientRect().height }
  try { grip.setPointerCapture(e.pointerId) } catch (e2) { }
})
grip.addEventListener('pointermove', function (e) {
  if (!gdrag) return
  applyMsgsH(gdrag.h - (e.clientY - gdrag.y))
})
grip.addEventListener('pointerup', function () {
  if (!gdrag) return
  gdrag = null
  try { localStorage.setItem('ryzaMsgsH', String(document.getElementById('msgs').getBoundingClientRect().height)) } catch (e) { }
})
document.getElementById('send').onclick = function () {
  var t = document.getElementById('txt'); var v = t.value.trim()
  if (!v) return; t.value = ''; ask('/api/say', { text: v }, v)
}
document.getElementById('txt').addEventListener('keydown', function (e) {
  if (e.key === 'Enter') document.getElementById('send').click()
})
/* 触摸层：摸她的头/身体 —— 事件进同一套情绪账本 */
function bindTouch () {
  var touch = document.getElementById('touch')
  if (!touch) return
  var lastTap = 0
  touch.addEventListener('pointerup', function (e) {
    var now = Date.now()
    if (now - lastTap < 250) return
    lastTap = now
    var r = touch.getBoundingClientRect()
    var part = (e.clientY - r.top) < r.height * 0.38 ? 'head' : 'body'
    api('/api/touch', { part: part }).then(function (res) {
      /* 电脑那边她会反应（气泡/动作）；手机上先给个即时反馈 */
      addMsg('sys', part === 'head' ? '（你摸了摸她的头）' : '（你碰了碰她）')
    }).catch(function () { addMsg('sys', '没摸到——网络不通了') })
  })
}
/* 按住说话 */
var mic = document.getElementById('mic'), rec = null, chunks = []
mic.addEventListener('pointerdown', function () {
  if (busy) return
  if (!navigator.mediaDevices || !window.MediaRecorder) { addMsg('sys', 'http 页面给不了麦克风——用上面那条 https 链接重新打开'); return }
  navigator.mediaDevices.getUserMedia({ audio: true }).then(function (stream) {
    chunks = []
    rec = new MediaRecorder(stream)
    rec.ondataavailable = function (e) { if (e.data.size) chunks.push(e.data) }
    rec.onstop = function () {
      stream.getTracks().forEach(function (t) { t.stop() })
      mic.classList.remove('rec')
      if (!chunks.length) return
      var blob = new Blob(chunks, { type: chunks[0].type || 'audio/webm' })
      var fr = new FileReader()
      fr.onload = function () { ask('/api/voice', { audio: fr.result }, '（语音）') }
      fr.readAsDataURL(blob)
    }
    rec.start(); mic.classList.add('rec')
  }).catch(function (err) {
    var name = (err && err.name) || ''
    var msg
    if (window.isSecureContext === false) msg = '麦克风在这个入口不受浏览器信任——用上面的 ts.net 链接打开就能说了'
    else if (name === 'NotAllowedError') msg = '麦克风被浏览器拒了——点地址栏左边的 🔒/ⓘ →「权限」→「麦克风」改成允许，再按一次 🎤'
    else if (name === 'NotReadableError') msg = '麦克风被别的 App 占用中，关掉再按 🎤'
    else msg = '麦克风开不了（' + (name || '未知原因') + '）'
    addMsg('sys', msg)
  })
})
mic.addEventListener('pointerup', function () { try { if (rec && rec.state !== 'inactive') rec.stop() } catch (e) {} })
mic.addEventListener('pointerleave', function () { try { if (rec && rec.state !== 'inactive') rec.stop() } catch (e) {} })
/* 让她看 */
var facing = 'environment'
document.getElementById('cam').onclick = function () {
  if (busy) return
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) { addMsg('sys', 'http 页面开不了摄像头——用上面那条 https 链接重新打开'); return }
  busy = true; statusEl.textContent = '眨眨眼…'
  var openCam = function (constraints) {
    return navigator.mediaDevices.getUserMedia(constraints)
  }
  openCam({ video: { facingMode: facing, width: { ideal: 1280 } } })
    .catch(function (err) {
      /* 指定摄像头在个别机型上会 OverconstrainedError——退回默认摄像头再试一次 */
      if ((err && err.name === 'OverconstrainedError') || (err && err.name === 'NotFoundError')) return openCam({ video: true })
      throw err
    })
    .then(function (stream) {
      var v = document.createElement('video')
      v.srcObject = stream; v.muted = true
      return v.play().then(function () { return new Promise(function (ok) { setTimeout(ok, 600) }) }).then(function () { return { v: v, stream: stream } })
    })
    .then(function (r) {
      var v = r.v, stream = r.stream
      var c = document.createElement('canvas')
      c.width = v.videoWidth || 1280; c.height = v.videoHeight || 720
      c.getContext('2d').drawImage(v, 0, 0)
      stream.getTracks().forEach(function (t) { t.stop() })
      var dataUrl = c.toDataURL('image/jpeg', 0.72)
      busy = false
      return ask('/api/see', { image: dataUrl }, '（让她看了看眼前）')
    })
    .catch(function (err) {
      busy = false
      var name = (err && err.name) || ''
      var msg
      if (window.isSecureContext === false) msg = '这个入口不受浏览器信任（自签证书），摄像头会被拦——用上面的 ts.net 链接打开就能拍了'
      else if (name === 'NotAllowedError') msg = '摄像头被浏览器拒了——点地址栏左边的 🔒/ⓘ →「权限」→「相机」改成允许，再点一次 👁（之前拒绝过一次就会被记住）'
      else if (name === 'NotReadableError') msg = '摄像头被别的 App 占用中，关掉占用的应用再点一次 👁'
      else if (name) msg = '摄像头开不了（' + name + (err && err.message ? '：' + err.message : '') + '）'
      else msg = '摄像头开不了（浏览器没说原因，通常是权限被记住了——点地址栏 🔒/ⓘ 查相机权限）'
      addMsg('sys', msg)
    })
}
/* 长按 📷 切换前/后摄像头（手机浏览器长按会触发 contextmenu） */
document.getElementById('cam').addEventListener('contextmenu', function (e) {
  e.preventDefault()
  facing = facing === 'environment' ? 'user' : 'environment'
  addMsg('sys', '已切换到「' + (facing === 'environment' ? '后置' : '前置') + '」摄像头，点一下 📷 拍照')
})
/* 0.59.0 近况面板：打开时每 5 秒拉一次她的状态（局域网自动同步） */
function escN (s) { var d = document.createElement('div'); d.textContent = String(s == null ? '' : s); return d.innerHTML }
function fmtN (t) { var d = new Date(Number(t) || 0); return ('0' + (d.getMonth() + 1)).slice(-2) + '/' + ('0' + d.getDate()).slice(-2) + ' ' + ('0' + d.getHours()).slice(-2) + ':' + ('0' + d.getMinutes()).slice(-2) }
var nearOn = false, nearTimer = null
function renderNear () {
  fetch('/api/state?t=' + TOKEN).then(function (r) { return r.json() }).then(function (s) {
    var h = ''
    var m = Number(s.mood)
    h += '<h3>心情</h3>'
    if (isFinite(m)) h += '<div class="bar"><i style="width:' + Math.round(m * 100) + '%"></i></div><div class="mut">' + Math.round(m * 100) + '%</div>'
    else h += '<div class="mut">—</div>'
    h += '<h3>她的目标</h3>'
    h += (s.goals && s.goals.length)
      ? s.goals.map(function (g) { return '<div>· ' + escN(g.title) + (g.prog ? '<div class="mut" style="font-size:12px">' + escN(g.prog) + '</div>' : '') + '</div>' }).join('')
      : '<div class="mut">她最近没给自己定目标</div>'
    h += '<h3>小屏幕手记（最新一段）</h3><div>' + escN(s.memoTail || '（还没写过）') + '</div>'
    h += '<h3>她最近的嘀咕</h3>'
    h += (s.says && s.says.length)
      ? s.says.slice(0, 15).map(function (x) { return '<div class="s"><span class="mut" style="font-size:11px">' + fmtN(x.at) + '</span> ' + escN(x.text) + '</div>' }).join('')
      : '<div class="mut">还没有</div>'
    document.getElementById('near').innerHTML = h
  }).catch(function () { })
}
document.getElementById('nearbtn').onclick = function () {
  nearOn = !nearOn
  document.getElementById('near').style.display = nearOn ? 'block' : 'none'
  if (nearOn) { renderNear(); nearTimer = setInterval(renderNear, LEAN ? 15000 : 5000) }
  else if (nearTimer) { clearInterval(nearTimer); nearTimer = null }
}
/* ---------------- 0.78.0 真身模式：同一个她，身体直接在手机上渲染 ----------------
 * 画面流（上面的 OBS 镜像）是「看她的转播」；真身是「她本人在这块屏上」：
 * 加载同一副官方骨架本地渲染（约 12MB 一次性），动作/台词经 SSE 实时跟随桌面大脑，
 * 摸她走 /api/touch 进同一个情绪账本。关闭 = 回到转播画面（整页重载最干净）。 */
var trueOn = false, evtSrc = null
var trueBtn = document.getElementById('truebtn')
function startTrue () {
  addMsg('sys', '（真身模式：加载她的身体约 12MB，弱网稍等一会儿）')
  window.RYZA_TOKEN = TOKEN
  evtSrc = new EventSource('/api/events?t=' + TOKEN)
  evtSrc.addEventListener('snapshot', function (ev) {
    try {
      var snap = JSON.parse(ev.data)
      if (!snap.spine || !snap.spine.skel) { addMsg('sys', '（这台电脑上的角色没有 Spine 资产，真身模式用不了）'); return }
      var box = document.getElementById('herbox')
      box.innerHTML = '<canvas id="petTrueCanvas" style="width:100%;height:100%;display:block"></canvas>' +
        '<div id="petBubble"></div>'
      // 先载渲染器本体，再让它拉 runtime/共享模块/骨架
      var pet = document.createElement('script')
      pet.src = '/spine/phone-pet.js?t=' + TOKEN
      pet.onload = function () {
        RyzaPhonePet.start('petTrueCanvas', { skel: snap.spine.skel, atlas: snap.spine.atlas, png: snap.spine.png })
          .then(function () { addMsg('sys', '（真身已上线：她桌面上的动作和台词会实时同步过来）') })
          .catch(function (e) { addMsg('sys', '真身加载失败：' + (e.message || e)) })
      }
      pet.onerror = function () { addMsg('sys', '真身渲染器加载失败') }
      document.head.appendChild(pet)
    } catch (e) {}
  })
  evtSrc.addEventListener('pet', function (ev) {
    try {
      var m = JSON.parse(ev.data)
      if (!m || m.ch !== 'pet:cmd' || !m.data) return
      var d = m.data
      if (d.kind === 'act' && d.actions) { if (window.RyzaPhonePet) RyzaPhonePet.act(d.actions) }
      else if (d.kind === 'say' && d.text) { if (window.RyzaPhonePet) RyzaPhonePet.say(d.text); if (!d.dm) addMsg('her', d.text) }
      else if (d.kind === 'say-sub' && d.text) { if (window.RyzaPhonePet) RyzaPhonePet.say(d.text) }
    } catch (e) {}
  })
  evtSrc.onerror = function () { if (trueOn) addMsg('sys', '（事件流断了，浏览器会自动重连）') }
}
trueBtn.onclick = function () {
  trueOn = !trueOn
  trueBtn.textContent = trueOn ? '画面' : '真身'
  if (trueOn) startTrue()
  else {
    if (evtSrc) { try { evtSrc.close() } catch (e) {} evtSrc = null }
    if (window.RyzaPhonePet) { try { RyzaPhonePet.stop() } catch (e) {} }
    location.reload()
  }
}
</script></body></html>`

/** 页面注入：__TOKEN__=口令、__LEAN__=是否出门省流（Tailscale 入口降帧率） */
function pageHtml (lean) {
  return PAGE.replace('__TOKEN__', STATE.token).replace('__LEAN__', lean ? 'true' : 'false')
}

function handle (req, res) {
  STATE.reqCount++
  let urlObj
  try { urlObj = new URL(req.url, 'http://x') } catch { return sendJson(res, 400, { ok: false, error: 'bad url' }) }
  // 0.80.1 PWA 公共资产（不带口令也可取——图标/清单不含敏感数据）：
  // 「添加到主屏幕」= 应用分身效果（自己的图标、全屏无浏览器栏）
  if (urlObj.pathname === '/manifest.webmanifest' && req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'application/manifest+json; charset=utf-8', 'Cache-Control': 'no-store' })
    return res.end(manifestJson())
  }
  const iconM = urlObj.pathname.match(/^\/icon-(192|512)\.png$/)
  if (iconM && req.method === 'GET') {
    try {
      const b = iconPng(Number(iconM[1]))
      res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'max-age=86400' })
      return res.end(b)
    } catch (e) { log('图标生成失败: ' + (e && e.message)); return sendJson(res, 500, { ok: false, error: 'icon' }) }
  }
  if (urlObj.pathname === '/' && req.method === 'GET') {
    if (!checkToken(req, urlObj)) {
      // 0.80.1 口令不对/没带口令 → 交互式登录页（粘一次口令就行），不再是要手拼网址的死路
      // 0.80.0 访问留痕：口令不对也记一行（手机上输错口令时，电脑日志能看到「有人来过」）
      log('页面访问：口令不对（' + String((req.socket && req.socket.remoteAddress) || '?') + '）')
      res.writeHead(401, { 'Content-Type': 'text/html; charset=utf-8' })
      return res.end(loginPageHtml())
    }
    // 0.80.0 访问留痕：之前页面打开完全无日志，「手机上运行怎么样」无从查起
    log('页面已打开（' + (String(req.headers['user-agent'] || '').slice(0, 60) || '未知设备') + '）')
    /* 0.60.0 出门省流：按这条连接实际到达的网卡判定（100.x=出门） */
    const lean = (() => {
      try { return isLeanConn(req.socket && req.socket.localAddress, req.headers) } catch { return false }
    })()
    // 0.80.1 种 cookie：之后从主屏图标直接开 / 不用再拼 ?t=（应用分身的关键体验）
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store',
      'Set-Cookie': 'ryza_token=' + encodeURIComponent(STATE.token) + '; Path=/; Max-Age=31536000; SameSite=Lax'
    })
    return res.end(pageHtml(lean))
  }
  if (!checkToken(req, urlObj)) return sendJson(res, 401, { ok: false, error: '口令不对' })
  // OBS 同源代理（iframe 用；鉴权靠 ?t=）
  if (/^\/obs(\/|$)/.test(urlObj.pathname)) return proxyObs(req, res, urlObj)
  handleApi(req, res, urlObj).catch((err) => {
    log('api 失败: ' + (err && err.message))
    try { sendJson(res, 500, { ok: false, error: err && err.message }) } catch { }
  })
}

/** 启动。bridges: {cfgGet, cfgSet, send, transcribe, ttsSpeak, touch, statusInfo, obsPort, log} */
function start (bridges) {
  BR = bridges || BR
  if (!BR || typeof BR.send !== 'function') return { ok: false, error: 'bridges 未注入' }
  if (STATE.running) return { ok: true, port: STATE.port, tsIp: STATE.tsIp }
  // 口令：cfg 里没有就生成一个并落盘（cfgSet 由 companion 提供，写 companion 配置）
  let cfg = BR.cfgGet() || {}
  STATE.token = String(cfg.remoteToken || '')
  if (!STATE.token) {
    STATE.token = crypto.randomBytes(16).toString('hex')
    try { BR.cfgSet({ remoteToken: STATE.token }) } catch (e) { return { ok: false, error: '口令写不进配置: ' + e.message } }
  }
  STATE.tsIp = detectTailscaleIp()
  const wanted = Number(cfg.remotePort) || 8720
  STATE.wantedPort = wanted
  let port = wanted
  const tryListen = (host, p) => new Promise((done) => {
    const s = http.createServer(handle)
    s.on('error', () => done(null))
    s.listen(p, host, () => { STATE.servers.push(s); done(p) })
  })
  return (async () => {
    // 主口（本机回环）：被占就从 wanted+1 顺延找 10 个
    let actual = await tryListen('127.0.0.1', port)
    if (!actual) {
      for (let q = wanted + 1; q <= wanted + 10 && !actual; q++) actual = await tryListen('127.0.0.1', q)
    }
    if (!actual) { STATE.lastError = '端口都被占用'; return { ok: false, error: STATE.lastError } }
    STATE.hosts.push('127.0.0.1')
    // 副口（Tailscale）：跟主口同一个端口，网卡没在就不绑
    if (STATE.tsIp) {
      const p2 = await tryListen(STATE.tsIp, actual)
      if (p2) STATE.hosts.push(STATE.tsIp)
      else log('Tailscale 地址 ' + STATE.tsIp + ' 绑定失败（不影响本机使用）')
    }
    // 0.59.0 副口（普通局域网）：主人要求「局域网内手机直接连」——同一路由器
    // 下的设备不开 Tailscale 也能用。口令鉴权不变；只绑具体内网地址，公网摸不到。
    // remoteLanOn=false 可关（回到只绑 127.0.0.1+Tailscale 的老行为）。
    if (cfg.remoteLanOn !== false) {
      for (const ip of detectLanIps()) {
        if (STATE.hosts.includes(ip)) continue
        const p3 = await tryListen(ip, actual)
        if (p3) STATE.hosts.push(ip)
        else log('局域网地址 ' + ip + ' 绑定失败（不影响其它入口）')
      }
    }
    STATE.port = actual
    STATE.running = true
    STATE.startedAt = Date.now()
    if (!SSE_HB) SSE_HB = setInterval(sseHeartbeat, 15000) // 0.78.0 SSE 心跳防中间层断连
    // HTTPS 副口（主口 +1）：摄像头/麦克风只在 https 下能用；证书生成失败就只留 http
    let tlsPort = 0
    try {
      const cert = await ensureCert(STATE.tsIp)
      if (cert) {
        const tryListenTls = (host, p) => new Promise((done) => {
          const s = https.createServer(cert, handle)
          s.on('error', () => done(null))
          s.listen(p, host, () => { STATE.servers.push(s); done(p) })
        })
        let tp = await tryListenTls('127.0.0.1', actual + 1)
        for (let q = actual + 2; q <= actual + 5 && !tp; q++) tp = await tryListenTls('127.0.0.1', q)
        if (tp && STATE.tsIp) await tryListenTls(STATE.tsIp, tp)
        tlsPort = tp || 0
      }
    } catch (e) { log('HTTPS 起不来（不影响 http 使用）: ' + (e && e.message)) }
    STATE.tlsPort = tlsPort
    // Tailscale 真证书入口：ts.net 域名 + Let's Encrypt，浏览器完全信任（摄像头/麦克风不拦）
    // 只在宿主显式开启（companion 传 tailscaleServe:true）时才动系统 tailscale，测试环境不碰
    if (STATE.tsIp && BR.tailscaleServe) setupTailscaleServe(STATE.port)
    const remoteHosts = STATE.hosts.filter((h) => h !== '127.0.0.1')
    const where = remoteHosts.length
      ? ` 与 ` + remoteHosts.map((h) => `http://${h}:${STATE.port}/`).join(' 与 ') + `（手机用这个，口令在电脑设置里）`
      : '（未检测到 Tailscale / 局域网地址，手机连不上）'
    log(`已启动 http://127.0.0.1:${STATE.port}/` + where + (tlsPort ? `；https://127.0.0.1:${tlsPort}/（说话/看镜头走这个）` : '；https 不可用'))
    return { ok: true, port: STATE.port, tlsPort, tsIp: STATE.tsIp, token: STATE.token }
  })()
}

function stop () {
  for (const s of STATE.servers) { try { s.close() } catch { } }
  STATE.servers = []
  STATE.running = false
  STATE.port = 0
  STATE.tlsPort = 0
  for (const res of SSE_CLIENTS) { try { res.end() } catch { } }
  SSE_CLIENTS.clear()
  if (SSE_HB) { clearInterval(SSE_HB); SSE_HB = null }
  teardownTailscaleServe()
}

function status () {
  return {
    ok: true, running: STATE.running, port: STATE.port, wantedPort: STATE.wantedPort, tlsPort: STATE.tlsPort, tsIp: STATE.tsIp, tsFqdn: STATE.tsFqdn,
    hosts: STATE.hosts, lastError: STATE.lastError, reqCount: STATE.reqCount,
    hasToken: !!STATE.token
  }
}

module.exports = { start, stop, status, detectTailscaleIp, detectLanIps, noteSay, noteBcast, checkToken, audioPayload, isLeanConn, pageHtml }
