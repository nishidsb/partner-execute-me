/**
 * background.js — MV3 Service Worker（0.52.5 Ryza CUA DOM 桥）
 *
 * 骨架抄自 AIRI computer-use-mcp chrome-extension background.js（MIT），莱莎化三处：
 *   ① WS 常连 ryza 主进程（127.0.0.1:8713，断线 1s→10s 指数退避重连）
 *   ② **只做只读观察** —— 点击/打字全部在浏览器外走 OS 级真实输入（engine.js），
 *      扩展永远不碰 DOM 状态（AIRI 也删光了 DOM 动作，纪律一致）
 *   ③ AIRI 的 frame 树偏移重建（buildFrameOffsets 602 行里的大头）整个不要 ——
 *      content.js 每个 frame 自己算物理屏幕坐标（window.screenX × dpr），零重建
 *
 * 白名单动作：getActiveTab / readAllFramesDOM / getClickTarget / findElements /
 *             readInputValue —— 全部只读，执行层在主进程白名单里再兜一道。
 */

/* global chrome */

const BRIDGE_URL = 'ws://127.0.0.1:8713'
const HELLO = { type: 'hello', source: 'ryza-chrome-extension', version: '1.0.0' }
const RECONNECT_MIN_MS = 1000
const RECONNECT_MAX_MS = 10000
const ACTION_TIMEOUT_MS = 8000

let socket = null
let reconnectDelayMs = RECONNECT_MIN_MS
let reconnectTimer = null
let heartbeatTimer = null

// MV3 SW 闲置约 30s 被休眠（WS 跟着被杀）。Chromium 116+ 规则：
// 只要有 WS 消息往来（收发均算），SW 就一直活着 → 每 20s 心跳一次保活。
// 本机回环小包，非 UIA 式轮询，不碰页面
function startHeartbeat () {
  stopHeartbeat()
  heartbeatTimer = setInterval(() => {
    try { sendPayload({ type: 'ping' }) } catch { }
  }, 20000)
}
function stopHeartbeat () {
  if (heartbeatTimer) { clearInterval(heartbeatTimer); heartbeatTimer = null }
}

function sendPayload (payload) {
  if (!socket || socket.readyState !== WebSocket.OPEN) return false
  socket.send(JSON.stringify(payload))
  return true
}

function scheduleReconnect () {
  if (reconnectTimer) return
  const delay = reconnectDelayMs
  reconnectDelayMs = Math.min(reconnectDelayMs * 2, RECONNECT_MAX_MS)
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null
    ensureConnected().catch(() => {})
  }, delay)
}

function ensureConnected () {
  if (socket && (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING)) {
    return Promise.resolve()
  }
  return new Promise((resolve) => {
    try {
      const s = new WebSocket(BRIDGE_URL)
      socket = s
      s.addEventListener('open', () => {
        reconnectDelayMs = RECONNECT_MIN_MS
        sendPayload(HELLO)
        startHeartbeat()
        resolve()
      })
      s.addEventListener('message', (evt) => {
        handleRaw(evt.data).catch(() => {})
      })
      s.addEventListener('close', () => {
        if (socket === s) socket = null
        stopHeartbeat()
        scheduleReconnect()
      })
      s.addEventListener('error', () => {
        try { s.close() } catch { }
      })
    } catch {
      scheduleReconnect()
      resolve()
    }
  })
}

async function handleRaw (raw) {
  let data
  try { data = JSON.parse(String(raw)) } catch { return }
  if (!data || typeof data !== 'object' || typeof data.id !== 'string') return
  // 只回应 ryza 主进程（hello 握手外，主进程发的命令都带 id）
  const response = await handleCommand(data)
  sendPayload(response)
}

/* ---- 标签页/frame 工具 ---- */

async function getActiveTab () {
  const tabs = await chrome.tabs.query({ active: true, lastFocusedWindow: true })
  return tabs[0] || null
}

/** 把命令发给指定 tab 的所有 frame（msg_bridge.js ISOLATED world 收） */
async function runCUAction (tabId, method, args) {
  let frames = []
  try { frames = await chrome.webNavigation.getAllFrames({ tabId }) } catch { }
  const frameIds = frames.map((f) => f.frameId)
  if (!frameIds.length) frameIds.push(0)

  return Promise.all(frameIds.map(async (frameId) => {
    const result = await new Promise((resolve) => {
      const timer = setTimeout(() => resolve({ success: false, error: 'timeout' }), ACTION_TIMEOUT_MS)
      try {
        chrome.tabs.sendMessage(
          tabId,
          { type: 'CU_ACTION', method, args: args || [] },
          { frameId },
          (response) => {
            clearTimeout(timer)
            if (chrome.runtime.lastError) resolve({ success: false, error: chrome.runtime.lastError.message })
            else resolve(response || { success: false, error: 'no response' })
          }
        )
      } catch (e) {
        clearTimeout(timer)
        resolve({ success: false, error: e.message || String(e) })
      }
    })
    return { frameId, result }
  }))
}

/** 挑出真正有货的 frame 结果（query 成功且有数据） */
function pickPayloads (frameResults) {
  const out = []
  for (const entry of frameResults) {
    const r = entry.result
    if (r && r.success && r.data != null) out.push({ frameId: entry.frameId, data: r.data })
  }
  return out
}

/* ---- 命令处理（白名单：全部只读） ---- */

async function handleCommand (cmd) {
  const { action, id } = cmd
  try {
    let result = null
    const tab = await getActiveTab()
    const tabId = cmd.tabId || (tab && tab.id)

    if (!tabId && action !== 'getActiveTab') {
      return { id, ok: false, error: 'no active tab' }
    }

    switch (action) {
      case 'getActiveTab':
        result = tab ? { id: tab.id, url: tab.url, title: tab.title } : null
        break

      case 'readAllFramesDOM': {
        const frames = await runCUAction(tabId, 'collectFrameDOM', [{ maxElements: cmd.maxElements || 60 }])
        result = pickPayloads(frames)
        break
      }

      case 'getClickTarget': {
        // 找到第一个命中的 frame（主 frame 优先：frameId 0 在最前）
        const frames = await runCUAction(tabId, 'getClickTarget', [cmd.selector || ''])
        const hit = pickPayloads(frames).find((p) => p.data && p.data.success)
        result = hit ? hit.data : { success: false, error: 'element not found in any frame' }
        break
      }

      case 'findElements': {
        const frames = await runCUAction(tabId, 'findElements', [cmd.selector || '', cmd.max || 10])
        result = pickPayloads(frames).map((p) => ({ frameId: p.frameId, elements: (p.data && p.data.elements) || [] }))
        break
      }

      case 'readInputValue': {
        const frames = await runCUAction(tabId, 'readInputValue', [cmd.selector || ''])
        const hit = pickPayloads(frames).find((p) => p.data && p.data.success)
        result = hit ? hit.data : { success: false, error: 'element not found in any frame' }
        break
      }

      default:
        return { id, ok: false, error: 'unknown action: ' + action }
    }

    return { id, ok: true, result }
  } catch (e) {
    return { id, ok: false, error: e.message || String(e) }
  }
}

chrome.runtime.onStartup && chrome.runtime.onStartup.addListener(() => { ensureConnected().catch(() => {}) })
chrome.runtime.onInstalled && chrome.runtime.onInstalled.addListener(() => { ensureConnected().catch(() => {}) })
ensureConnected().catch(() => {})
// MV3 SW 闲置约 30s 就被浏览器休眠，setTimeout 重连定时器会被一起杀掉——
// 若首次连接时主进程恰好没监听（比如莱莎正在重启），SW 会睡死再也连不上。
// 自愈：任何页面加载完成都唤醒 SW 并确保连接（事件驱动，非轮询，无常驻计时器）
chrome.webNavigation.onCompleted && chrome.webNavigation.onCompleted.addListener(() => { ensureConnected().catch(() => {}) })
