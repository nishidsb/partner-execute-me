/**
 * msg_bridge.js — ISOLATED world message bridge（0.52.5 CUA DOM 桥）
 *
 * 架构（1:1 抄自 AIRI computer-use-mcp chrome-extension 的纯中继，MIT）：
 *   background.js --chrome.tabs.sendMessage--> msg_bridge.js (ISOLATED)
 *                                                    |
 *                                            window.postMessage
 *                                                    |
 *                                            content.js (MAIN world, __RYZA_DG__)
 *
 * 为什么需要这个桥：
 * - chrome.runtime.onMessage 只能被 ISOLATED world 收到
 * - __RYZA_DG__ 住在 MAIN world（要摸真 DOM）
 * - 两个 world 之间只能走 window.postMessage
 *
 * 纯中继，无任何逻辑改动。
 */
(function () {
  'use strict'

  // 待回执请求：reqId → { sendResponse, timer }
  const pending = new Map()
  let seqId = 0

  // 收 background 的命令
  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (msg.type !== 'CU_ACTION') return false

    const reqId = `__cu_req_${++seqId}`
    const { method, args } = msg

    const timer = setTimeout(() => {
      pending.delete(reqId)
      sendResponse({ success: false, error: 'timeout' })
    }, 8000)

    pending.set(reqId, { sendResponse, timer })

    // 转发给 MAIN world 的 content.js
    window.postMessage({
      type: '__CU_CALL__',
      reqId,
      method,
      args: args || []
    }, '*')

    return true // 保持 sendResponse 异步可用
  })

  // 收 MAIN world 的回执
  window.addEventListener('message', (evt) => {
    if (evt.source !== window) return
    const data = evt.data
    if (!data || data.type !== '__CU_REPLY__') return

    const entry = pending.get(data.reqId)
    if (!entry) return

    pending.delete(data.reqId)
    clearTimeout(entry.timer)
    entry.sendResponse(data.result)
  })
})()
