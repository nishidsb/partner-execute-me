'use strict'
/**
 * 0.52.5 CUA DOM 桥测试（第二批②）
 *
 * 主人拍板的纪律都在这里锁死：
 *   - 扩展只「看」不「动」：read-only 白名单，网页里永远不发生点击/打字
 *   - 桥不在线 = 原像素路径照走（行为永不劣化）
 *   - 只听 127.0.0.1（数据不出机器）
 *   - UIA 0.51.1 血泪教训不重犯：DOM 桥不经 UIA，不存在无条件轮询
 */
const test = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const path = require('node:path')
const http = require('node:http')
const WebSocket = require('ws')

const R = (rel) => fs.readFileSync(path.join(__dirname, rel), 'utf8')
const EXT = '../src/main/cua/extension/'

/* ---------------- 静态护栏：扩展只读 + 安全 ---------------- */

test('0.52.5 扩展四件套存在且 manifest 最小权限', () => {
  const dir = path.join(__dirname, '../src/main/cua/extension')
  for (const f of ['manifest.json', 'content.js', 'msg_bridge.js', 'background.js', 'README.md']) {
    assert.ok(fs.existsSync(path.join(dir, f)), f + ' 必须存在')
  }
  const m = JSON.parse(R(EXT + 'manifest.json'))
  assert.strictEqual(m.manifest_version, 3, 'MV3')
  assert.deepStrictEqual(m.permissions.sort(), ['activeTab', 'tabs', 'webNavigation'].sort(),
    '权限最小化：不许出现 scripting / debugger / nativeMessaging 等危险权限')
  assert.ok(!JSON.stringify(m).includes('icons'), '不引用不存在的图标文件（manifest 无 icons 字段）')
  // 双 world：MAIN 摸真 DOM，ISOLATED 做消息中继
  assert.ok(m.content_scripts.some((c) => c.world === 'MAIN'), 'content.js 必须在 MAIN world')
  assert.ok(m.content_scripts.some((c) => c.world === 'ISOLATED'), 'msg_bridge.js 必须在 ISOLATED world')
})

test('0.52.5 content.js 铁律：只读（网页里永不点击/打字/改 DOM）', () => {
  const src = R(EXT + 'content.js')
  // 执行类 API 一概不许出现（点击全在浏览器外 Win32 执行）
  assert.ok(!/\.(click|focus|submit|select)\(\s*\)/.test(src), '不得调用 .click()/.focus()/.submit()')
  assert.ok(!/dispatchEvent|KeyboardEvent|MouseEvent/.test(src), '不得合成事件')
  assert.ok(!/innerHTML\s*=|outerHTML\s*=|document\.write|insertAdjacentHTML/.test(src), '不得改 DOM')
  assert.ok(!/window\.location\s*=|location\.href\s*=|\.reload\(\)/.test(src), '不得导航')
  // 莱莎化两点必须在
  assert.ok(src.includes('screenPointOf'), '物理屏幕坐标换算必须有（frame 逐个算，省 AIRI 的偏移重建）')
  assert.ok(src.includes('devicePixelRatio'), '系统缩放+页面 zoom 必须折算')
  assert.ok(src.includes('cssPath'), 'css 回指 selector 必须有（模型点元素靠它）')
  assert.ok(src.includes('__RYZA_DG__'), '命名空间')
})

test('0.52.5 background.js：白名单只读动作 + 本地 WS + 自动重连', () => {
  const src = R(EXT + 'background.js')
  assert.ok(src.includes('ws://127.0.0.1'), '只连本机')
  for (const act of ['getActiveTab', 'readAllFramesDOM', 'getClickTarget', 'findElements', 'readInputValue']) {
    assert.ok(src.includes("'" + act + "'"), '白名单动作 ' + act)
  }
  // AIRI 已删的 DOM 动作命令绝不能回流（执行在浏览器外）
  assert.ok(!/clickAt|typeAt|hoverAt|scrollAt|simulateDragDrop|setStorage|injectCSS|executeScript/.test(src),
    '不得出现 DOM 变更类动作')
  assert.ok(!/function buildFrameOffsets/.test(src), 'frame 偏移重建层不要（content.js 逐 frame 算屏幕坐标替代；注释里说明性提及不算）')
  assert.ok(src.includes('scheduleReconnect'), '断线自动重连')
  assert.ok(src.includes('ryza-chrome-extension'), 'hello 握手 source')
})

/* ---------------- 单测：domBridge 服务端 ---------------- */

test('0.52.5 domBridge：扩展握手→转发→回执，白名单外拒绝', async () => {
  const domBridge = require('../src/main/cua/domBridge.js')
  // 用独立端口起服务，避免和真机 8713 打架
  const cfgGet = () => ({ cuaDomPort: 18713 })
  domBridge.ensure(cfgGet)
  try {
    // 模拟扩展连入并握手
    const ws = new WebSocket('ws://127.0.0.1:18713')
    await new Promise((res, rej) => { ws.on('open', res); ws.on('error', rej) })
    ws.send(JSON.stringify({ type: 'hello', source: 'ryza-chrome-extension' }))
    await new Promise((r) => setTimeout(r, 100))

    // status：扩展在线
    assert.strictEqual(domBridge.status().extConnected, true, '握手后扩展应在线')

    // 正常回执流
    const p = domBridge.call('getClickTarget', { selector: '#kw' })
    const msg = await new Promise((res) => {
      ws.on('message', (raw) => {
        const d = JSON.parse(String(raw))
        if (d.id) res(d)
      })
      setTimeout(() => res(null), 3000)
    })
    assert.ok(msg && msg.id, '服务端下发了命令（带 id）')
    assert.strictEqual(msg.action, 'getClickTarget')
    ws.send(JSON.stringify({ id: msg.id, ok: true, result: { success: true, screen: { x: 800, y: 300 } } }))
    const got = await p
    assert.deepStrictEqual(got, { success: true, screen: { x: 800, y: 300 } }, '回执透传给调用方')

    // 白名单外：服务端直接拒绝（不下发）
    const denied = await domBridge.call('clickAt', {})
    assert.strictEqual(denied, null, '白名单外动作必须 null')
    ws.close()
  } finally {
    domBridge.stop()
  }
})

test('0.52.5 domBridge：无扩展在线时 call 快速返回 null（像素路径兜底）', async () => {
  const domBridge = require('../src/main/cua/domBridge.js')
  domBridge.ensure(() => ({ cuaDomPort: 18714 }))
  try {
    const t0 = Date.now()
    const got = await domBridge.call('getClickTarget', { selector: '#x' })
    assert.strictEqual(got, null, '无连接 → null')
    assert.ok(Date.now() - t0 < 300, '快速失败（不卡工具调用）')
  } finally {
    domBridge.stop()
  }
})

/* ---------------- 静态护栏：cua/index.js 与工具声明层接线 ---------------- */

test('0.52.5 cua/index.js：click 元素级路径 + 屏界校验 + 像素兜底', () => {
  const src = R('../src/main/cua/index.js')
  assert.ok(src.includes("require('./domBridge')"), 'DOM 桥接入')
  assert.ok(src.includes('domClickTarget'), '元素定位函数')
  assert.ok(src.includes('screenPointValid'), '屏界合法性校验（防点到屏外）')
  assert.ok(src.includes("getAllDisplays()"), '用显示器边界校验')
  assert.ok(src.includes("via: 'dom'"), 'DOM 命中标记')
  assert.ok(src.includes('case \'read_page\''), 'read_page 只读动作')
  // 兜底：像素路径原样保留（resolvePoint 调用仍在 click 分支）
  assert.ok(src.includes("case 'click'"), 'click 分支存在')
})

test('0.52.5 工具声明层：click 带 selector、read_page 注册、提示词改口', () => {
  const src = fs.readFileSync(path.join(__dirname, '../src/assistant/core/tools/cua.js'), 'utf8')
  assert.ok(src.includes('read_page'), 'read_page 工具注册')
  assert.ok(src.includes('selector:'), 'click 带 selector 参数')
  assert.ok(src.includes("name: 'click'"), 'click 仍在')
  assert.ok(src.includes('read_page：要操作网页时先调它'), 'BASE_PROMPT 引导先 read_page')
  // risk 分级：read_page 只读 = low；click 仍是 medium（真动鼠标）
  const rp = src.slice(src.indexOf("name: 'read_page'"))
  assert.ok(/risk: 'low'/.test(rp.slice(0, rp.indexOf('})'))), 'read_page risk=low')
})

test('0.52.5 主进程 WS 纪律：只听回环 + 端口独立', () => {
  const src = R('../src/main/cua/domBridge.js')
  assert.ok(src.includes("'127.0.0.1'"), '只听 127.0.0.1')
  assert.strictEqual(require('../src/main/cua/domBridge.js').DEFAULT_PORT, 8713,
    '默认 8713（8712 obs / 8720 remote 已占用，避开）')
  assert.ok(src.includes("ALLOWED_ACTIONS"), '服务端命令白名单（第二道闸）')
})

test('0.52.6 桥启动即监听（用户装扩展后可立刻验证连接）', () => {
  const cua = R('../src/main/cua/index.js')
  assert.ok(cua.includes('startDomBridge'), 'cua/index.js 必须暴露 startDomBridge')
  const main = R('../src/main/main.js')
  assert.ok(/startDomBridge\(\)/.test(main), 'main.js 启动时必须调用 startDomBridge（惰性启动=扩展连不上且无法验证）')
})

test('0.52.7 WS 心跳保活：扩展定时 ping，服务端必须回 pong', async () => {
  // 静态：两头接线在
  const bg = R(EXT + 'background.js')
  assert.ok(bg.includes("type: 'ping'"), '扩展必须定时发 ping')
  assert.ok(bg.includes('startHeartbeat'), '扩展连接打开时必须启动心跳')
  assert.ok(bg.includes('stopHeartbeat'), '断开时必须停心跳')
  assert.ok(/20000/.test(bg), '心跳间隔 20s（<30s 休眠线）')
  const bridge = R('../src/main/cua/domBridge.js')
  assert.ok(bridge.includes("'pong'"), '服务端必须回 pong（SW 靠收到消息重置休眠计时器）')
  // 动态：ping 进 pong 出
  const domBridge = require('../src/main/cua/domBridge.js')
  domBridge.ensure(() => ({ cuaDomPort: 18715 }))
  try {
    const ws = new WebSocket('ws://127.0.0.1:18715')
    await new Promise((res, rej) => { ws.on('open', res); ws.on('error', rej) })
    ws.send(JSON.stringify({ type: 'hello', source: 'ryza-chrome-extension' }))
    ws.send(JSON.stringify({ type: 'ping' }))
    const pong = await new Promise((res) => {
      ws.on('message', (raw) => { const d = JSON.parse(String(raw)); if (d.type === 'pong') res(d) })
      setTimeout(() => res(null), 2000)
    })
    assert.ok(pong, '服务端对 ping 回 pong')
    ws.close()
  } finally {
    domBridge.stop()
  }
})
