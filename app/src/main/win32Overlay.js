'use strict'
/**
 * Win32 overlay 窗口原生层薄封装（仅只读样式查询与 HWND_TOPMOST Z-order 提升）。
 *
 * 实测根因：Windows Electron NativeWindowViews::SetFocusable(false) 修改 WS_EX_NOACTIVATE 时，
 * 会把透明覆盖层窗口压到同级 screen-saver 置顶窗口（如 AuraDesk 底栏）之下，导致点击 #petChat
 * 落到下层窗口。通过 SetWindowPos(HWND_TOPMOST, SWP_NOMOVE|SWP_NOSIZE|SWP_NOACTIVATE) 显式
 * 重排 Z-order，同时提供无隐私 GWL_EXSTYLE 十六进制诊断读数。
 */

const GWL_EXSTYLE = -20
const GW_HWNDPREV = 3
const HWND_TOPMOST = -1
const SWP_NOSIZE = 0x0001
const SWP_NOMOVE = 0x0002
const SWP_NOACTIVATE = 0x0010

let api = null
let initAttempted = false

function loadApi () {
  if (initAttempted) return api
  initAttempted = true
  if (process.platform !== 'win32') return null
  try {
    const koffi = require('koffi')
    const user32 = koffi.load('user32.dll')
    api = {
      GetWindowLongPtrW: user32.func('intptr_t GetWindowLongPtrW(intptr_t hwnd, int index)'),
      GetWindow: user32.func('intptr_t GetWindow(intptr_t hwnd, uint32_t uCmd)'),
      SetWindowPos: user32.func('bool SetWindowPos(intptr_t hWnd, intptr_t hWndInsertAfter, int X, int Y, int cx, int cy, uint32_t uFlags)')
    }
  } catch {
    api = null
  }
  return api
}

function hwndOf (win) {
  if (!win || typeof win.getNativeWindowHandle !== 'function') return 0
  try {
    const buf = win.getNativeWindowHandle()
    if (!buf || buf.length < 4) return 0
    if (buf.length >= 8 && typeof buf.readBigUInt64LE === 'function') {
      return Number(buf.readBigUInt64LE(0))
    }
    return buf.readUInt32LE(0)
  } catch {
    return 0
  }
}

function getExStyle (win) {
  const u = loadApi()
  if (!u) return null
  const hwnd = hwndOf(win)
  if (!hwnd) return null
  try {
    return Number(u.GetWindowLongPtrW(hwnd, GWL_EXSTYLE)) >>> 0
  } catch {
    return null
  }
}

function formatExStyle (win) {
  const v = getExStyle(win)
  return v == null ? 'n/a' : '0x' + v.toString(16)
}

function raiseTopmost (win) {
  const u = loadApi()
  if (!u) return false
  const hwnd = hwndOf(win)
  if (!hwnd) return false
  try {
    return !!u.SetWindowPos(hwnd, HWND_TOPMOST, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE)
  } catch {
    return false
  }
}

function isAboveWindow (winA, winB) {
  const u = loadApi()
  if (!u) return null
  const hA = hwndOf(winA)
  const hB = hwndOf(winB)
  if (!hA || !hB) return null
  try {
    let cur = hB
    let steps = 0
    while (cur && steps < 500) {
      cur = Number(u.GetWindow(cur, GW_HWNDPREV))
      if (cur === hA) return true
      steps++
    }
    return false
  } catch {
    return null
  }
}

module.exports = {
  hwndOf,
  getExStyle,
  formatExStyle,
  raiseTopmost,
  isAboveWindow
}
