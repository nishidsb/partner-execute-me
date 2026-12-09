'use strict'
/**
 * CUA 幽灵指针层的桥（0.52.0）
 * 只往下发，不往上收：主进程是唯一的说话来源，渲染层只负责画（danmaku preload 同款约定）。
 */
const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('gh', {
  onAction: (cb) => ipcRenderer.on('ghost:action', (_e, v) => { try { cb(v) } catch { } })
})
