'use strict'
/**
 * CUA 幽灵指针层（0.52.0，模式抄 AIRI desktop-overlay）
 *
 * 她操作电脑时，主人原来只能事后翻 logs/cua/shot-*.png——CUA 是个黑箱。
 * 这一层把她每次点击/拖拽/输入画在全屏透明层上（幽灵光点+拖拽轨迹+动作徽章），
 * 主人可以「围观她在用电脑」——陪伴感的直接形态。
 *
 * 硬保证（对齐 danmaku/stage 已真机验证的参数）：
 *   - focusable:false + 永真 setIgnoreMouseEvents(true)：鼠标键盘永远穿透，一分控制权不占
 *   - alwaysOnTop screen-saver + visibleOnAllWorkspaces：全屏游戏上也浮着
 *   - setContentProtection(true)：防自截——她截屏不会把自己的指针层截进模型视野（防递归混淆）
 *
 * 惰性生命周期：CUA 是低频活动，第一条动作来了才建窗（每块屏一块）；
 * 120 秒没有新动作自动拆窗，不留常驻开销。
 */
const { BrowserWindow, screen } = require('electron')
const path = require('node:path')
const { log } = require('../logger')

const IDLE_MS = 120000
const state = { wins: [], ready: 0, pending: [], idleTimer: null }

function cfgOn () {
  const g = require('../store').get()
  return !(((g.global && g.global.companion) || {}).cuaGhostOff)
}

function destroyWins () {
  for (const w of state.wins) { try { w.destroy() } catch { } }
  state.wins = []
  state.ready = 0
}

function createWins () {
  destroyWins()
  for (const d of screen.getAllDisplays()) {
    let win
    try {
      win = new BrowserWindow({
        x: d.bounds.x,
        y: d.bounds.y,
        width: d.bounds.width,
        height: d.bounds.height,
        frame: false,
        transparent: true,
        backgroundColor: '#00000000',
        resizable: false,
        minimizable: false,
        maximizable: false,
        fullscreenable: false,
        skipTaskbar: true,
        hasShadow: false,
        show: false,
        movable: false,
        focusable: false,          // 硬保证：永不抢焦点
        acceptFirstMouse: false,
        webPreferences: {
          preload: path.join(__dirname, '../../preload/ghost.js'),
          contextIsolation: true,
          nodeIntegration: false,
          backgroundThrottling: false
        }
      })
    } catch (e) {
      log('[ghost] 建窗失败: ' + (e && e.message))
      continue
    }
    win.loadFile(path.join(__dirname, '../../renderer/ghost/index.html'))
    win.webContents.on('did-finish-load', () => { state.ready++; drain() })
    win.once('ready-to-show', () => {
      if (win.isDestroyed()) return
      win.showInactive()
      win.setIgnoreMouseEvents(true)   // 硬保证：永真穿透
      win.setAlwaysOnTop(true, 'screen-saver')
      try { win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true }) } catch { }
      try { win.setContentProtection(true) } catch { }
    })
    win.on('closed', () => { state.wins = state.wins.filter((x) => x !== win) })
    state.wins.push(win)
  }
  log('[ghost] 幽灵指针层上屏 ' + state.wins.length + ' 块屏')
}

function armIdleTimer () {
  clearTimeout(state.idleTimer)
  state.idleTimer = setTimeout(() => {
    if (state.wins.length) log('[ghost] 120s 无动作，指针层下屏')
    destroyWins()
  }, IDLE_MS)
}

function drain () {
  if (!state.pending.length) return
  const q = state.pending.splice(0)
  for (const p of q) sendOne(p)
}

/** 全局坐标 → 每块屏各自换算成窗口本地坐标；不在本屏（±40px 容差）的不发 */
function sendOne (action) {
  for (const win of state.wins) {
    if (!win || win.isDestroyed()) continue
    const b = win.getBounds()
    const inside = (v) => v != null && Math.round(v - b.x) >= -40 && Math.round(v - b.x) <= b.width + 40
    const lx = inside(action.x) ? Math.round(action.x - b.x) : null
    const ly = action.x != null ? Math.round(action.y - b.y) : null
    const lx2 = inside(action.x2) ? Math.round(action.x2 - b.x) : null
    const ly2 = action.x2 != null ? Math.round(action.y2 - b.y) : null
    if (lx == null && lx2 == null && action.x != null) continue
    try { win.webContents.send('ghost:action', { ...action, x: lx, y: ly, x2: lx2, y2: ly2 }) } catch { }
  }
}

/** exec() 各动作挂钩入口。p={x,y} 全局屏幕坐标；p2 仅 drag。label 显示在徽章上 */
function report (kind, p, label, p2) {
  try {
    if (!cfgOn()) return
    if (!state.wins.length || state.ready < state.wins.length) {
      if (!state.wins.length) createWins()
    }
    armIdleTimer()
    const action = {
      kind: String(kind || ''),
      x: p && Number(p.x), y: p && Number(p.y),
      x2: p2 && Number(p2.x), y2: p2 && Number(p2.y),
      label: String(label || '').slice(0, 24),
      at: Date.now()
    }
    if (state.ready < state.wins.length) { state.pending.push(action); return }
    sendOne(action)
  } catch { /* 指针层任何异常都不许影响 CUA 本体 */ }
}

function stop (reason) {
  clearTimeout(state.idleTimer)
  if (state.wins.length) log('[ghost] 关 reason=' + (reason || 'manual'))
  destroyWins()
}

function status () { return { on: state.wins.length > 0, screens: state.wins.length } }

module.exports = { report, stop, status }
