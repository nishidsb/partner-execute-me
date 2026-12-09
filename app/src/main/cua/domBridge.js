/**
 * CUA DOM 桥主进程端（0.52.5 第二批②，AIRI-COMPARE 决策）
 *
 * ws server（127.0.0.1，惰性启动）+ Chrome/Edge 扩展（../extension/）常连。
 * 职责只有一件：把「元素 → 物理屏幕坐标」的查询转给扩展，拿回结果。
 * 点击/打字执行不在这里 —— 那是 engine.js Win32 的事，扩展只「看」不「动」。
 *
 * 设计纪律：
 *   - 无连接时 call() 快速返回 null（绝不卡工具调用），调用方落回像素路径
 *   - 命令白名单（只读四件+读输入框），白名单外不转发
 *   - 只听 127.0.0.1；扩展 hello 握手校验 source
 */
'use strict'
const http = require('http')
const WebSocket = require('ws')
const { log } = require('../logger')

const DEFAULT_PORT = 8713
const CALL_TIMEOUT_MS = 6000
const ALLOWED_ACTIONS = new Set(['getActiveTab', 'readAllFramesDOM', 'getClickTarget', 'findElements', 'readInputValue'])

let server = null
let port = DEFAULT_PORT
let seq = 0
const pending = new Map() // id → { resolve, timer }

function extSocket () {
  // 单扩展设计：取第一个连上的扩展客户端
  for (const ws of server.clients) {
    if (ws.readyState === WebSocket.OPEN && ws.isRyzaExt) return ws
  }
  return null
}

function handleMessage (ws, raw) {
  let data
  try { data = JSON.parse(String(raw)) } catch { return }
  if (!data || typeof data !== 'object') return

  // 扩展握手
  if (data.type === 'hello') {
    if (data.source === 'ryza-chrome-extension') {
      ws.isRyzaExt = true
      log('[cua:dom] 浏览器扩展已连接（ grounding 可用：元素级点击）')
    }
    return
  }

  // 0.52.7 心跳保活：扩展每 20s 发 ping，必须回 pong——
  // MV3 SW 靠「收到 WS 消息」重置休眠计时器，只收 ping 不回包救不了它
  if (data.type === 'ping') {
    try { ws.send(JSON.stringify({ type: 'pong' })) } catch { }
    return
  }

  // 命令回执
  const p = typeof data.id === 'string' ? pending.get(data.id) : null
  if (!p) return
  pending.delete(data.id)
  clearTimeout(p.timer)
  p.resolve(data.ok === true ? (data.result ?? null) : null)
}

/** 惰性启动。cfg.cuaDomPort 可换端口（默认 8713）。 */
function ensure (cfgGet) {
  if (server) return server
  try {
    port = Number((cfgGet && cfgGet().cuaDomPort) || DEFAULT_PORT) || DEFAULT_PORT
    server = new WebSocket.Server({
      host: '127.0.0.1',
      port,
      // 本机回环只服务于浏览器扩展；不校验 Origin（扩展 SW 发起的 WS 无 Origin 或为 chrome-extension://）
      perMessageDeflate: false
    })
    server.on('connection', (ws) => {
      ws.on('message', (raw) => { try { handleMessage(ws, raw) } catch (e) { log('[cua:dom] 消息处理失败: ' + e.message) } })
      ws.on('close', () => { try { ws.isRyzaExt && log('[cua:dom] 扩展断开（会自动重连）') } catch { } })
      ws.on('error', () => { })
    })
    server.on('error', (e) => { log('[cua:dom] 服务错误: ' + e.message); try { server.close() } catch { } server = null })
    log('[cua:dom] DOM 桥就绪 ws://127.0.0.1:' + port + '（装扩展见 src/main/cua/extension/README.md）')
  } catch (e) {
    log('[cua:dom] 启动失败: ' + e.message)
    server = null
  }
  return server
}

function stop () {
  if (!server) return
  try { server.close() } catch { }
  server = null
}

/**
 * 转发一条查询给扩展。扩展不在线/超时/失败 → null（调用方落回像素路径）。
 * @param {string} action 白名单动作
 * @param {object} payload 动作参数（selector 等）
 */
function call (action, payload = {}) {
  if (!ALLOWED_ACTIONS.has(action)) return Promise.resolve(null)
  const ws = extSocket()
  if (!ws) return Promise.resolve(null)
  const id = 'r' + (++seq)
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      pending.delete(id)
      resolve(null)
    }, CALL_TIMEOUT_MS)
    pending.set(id, { resolve, timer })
    try {
      ws.send(JSON.stringify({ id, action, ...payload }))
    } catch {
      clearTimeout(timer)
      pending.delete(id)
      resolve(null)
    }
  })
}

/** 在线状态（诊断用） */
function status () {
  const ws = extSocket()
  return { serverUp: !!server, port, extConnected: !!ws }
}

module.exports = { ensure, stop, call, status, ALLOWED_ACTIONS, DEFAULT_PORT }
