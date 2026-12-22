'use strict'
/**
 * A-afmf21 有界原生窗口（Bounded Native Overlay）几何计算纯函数模块。
 *
 * 目标：替代“每块屏常驻 2560x1440 整屏透明 BrowserWindow”，仅在角色所在宿主屏上
 * 创建包裹角色舞台 + 当前可见附属浮层（气泡/状态/小聊天框/提问框/右键菜单）的有界原生窗：
 * - 非宿主屏（例如右屏游戏主屏）零 overlay 原生窗口覆盖，避免踢掉 DXGI 独立翻转与 AFMF 2.1；
 * - 拖拽期间允许平滑跨屏移动，松手后严格钳在宿主屏 bounds 内不漏 1px 到邻屏。
 */

const { clampFullBodyAnchor } = require('./companion/anchorSafety')

const STAGE_BASE_W = 300
const STAGE_BASE_H = 520

function clamp (v, lo, hi) {
  if (hi < lo) return lo
  return Math.max(lo, Math.min(hi, v))
}

function defaultAnchor (displays) {
  const list = Array.isArray(displays) ? displays : []
  const d = list.find((x) => x && x.primary) || list[0]
  if (!d) return { x: 1720, y: 990 }
  const wa = d.workArea || d.bounds || { x: 0, y: 0, width: 1920, height: 1080 }
  return {
    x: Math.round(wa.x + wa.width - 200),
    y: Math.round(wa.y + wa.height - 90)
  }
}

function findDisplayForPoint (pos, displays) {
  const list = Array.isArray(displays) ? displays.filter((d) => d && d.bounds) : []
  if (!list.length) return null
  if (!pos || !Number.isFinite(pos.x) || !Number.isFinite(pos.y)) {
    return list.find((d) => d.primary) || list[0]
  }
  let best = list[0]
  let bestDist = Infinity
  let bestInX = false
  for (const d of list) {
    const b = d.bounds
    const dx = pos.x < b.x ? b.x - pos.x : pos.x > b.x + b.width ? pos.x - (b.x + b.width) : 0
    const dy = pos.y < b.y ? b.y - pos.y : pos.y > b.y + b.height ? pos.y - (b.y + b.height) : 0
    const dist = dx + dy
    const inX = dx === 0
    if (dist < bestDist || (dist === bestDist && inX && !bestInX)) {
      best = d
      bestDist = dist
      bestInX = inX
    }
  }
  return best
}

function virtualUnion (displays) {
  const list = Array.isArray(displays) ? displays.filter((d) => d && d.bounds) : []
  if (!list.length) return { x: 0, y: 0, width: 1920, height: 1080 }
  let minX = Infinity
  let minY = Infinity
  let maxX = -Infinity
  let maxY = -Infinity
  for (const d of list) {
    const b = d.bounds
    minX = Math.min(minX, b.x)
    minY = Math.min(minY, b.y)
    maxX = Math.max(maxX, b.x + b.width)
    maxY = Math.max(maxY, b.y + b.height)
  }
  return { x: minX, y: minY, width: Math.max(320, maxX - minX), height: Math.max(320, maxY - minY) }
}

/**
 * 计算有界原生覆盖层窗口的全局 DIP bounds。
 * @param {object} opts
 * @param {{x:number,y:number}|null} opts.pos 角色舞台底边中点全局 DIP 坐标
 * @param {number} [opts.scale=1] petScale
 * @param {Array} opts.displays screen.getAllDisplays() 列表
 * @param {{left:number,top:number,right:number,bottom:number}|null} [opts.extras] 渲染层上报的可见附属浮层全局并集
 * @param {boolean} [opts.dragging=false] 是否跨屏拖拽中
 */
function computeBoundedRect ({ pos, scale = 1, displays = [], extras = null, dragging = false, isVideoTarget = false } = {}) {
  const sc = Number.isFinite(Number(scale)) && Number(scale) > 0.1 ? clamp(Number(scale), 0.25, 4) : 1
  const rawAnchor = (pos && Number.isFinite(pos.x) && Number.isFinite(pos.y)) ? pos : defaultAnchor(displays)
  const host = findDisplayForPoint(rawAnchor, displays)
  const hostBounds = (host && host.bounds) || { x: 0, y: 0, width: 1920, height: 1080 }
  const hostWork = (host && host.workArea) || hostBounds
  // Unified whole-body safe anchor clamp: head (incl. 0008_01 +24% headroom)
  // never crosses the display top and the stage never clips sideways.
  const safe = clampFullBodyAnchor({
    pos: rawAnchor,
    workArea: hostWork,
    displayBounds: hostBounds,
    scale: sc,
    isVideoTarget
  })
  const anchor = { x: safe.x, y: safe.y }
  const clampBox = dragging ? virtualUnion(displays) : hostBounds

  const stageW = Math.round(STAGE_BASE_W * sc)
  const stageH = Math.round(STAGE_BASE_H * sc)
  // 留出 0008_01 22% 站立 headroom + 气泡/状态顶距 + 底部 #petChat 默认展开余量
  const padX = Math.max(56, Math.round(72 * sc))
  const padTop = Math.max(120, Math.round(stageH * 0.28) + 48)
  const padBottom = Math.max(96, Math.round(112 * sc))

  let left = Math.floor(anchor.x - stageW / 2 - padX)
  let right = Math.ceil(anchor.x + stageW / 2 + padX)
  let top = Math.floor(anchor.y - stageH - padTop)
  let bottom = Math.ceil(anchor.y + padBottom)

  if (extras &&
      Number.isFinite(extras.left) && Number.isFinite(extras.top) &&
      Number.isFinite(extras.right) && Number.isFinite(extras.bottom) &&
      extras.right > extras.left && extras.bottom > extras.top) {
    const pad = 16
    left = Math.min(left, Math.floor(extras.left - pad))
    right = Math.max(right, Math.ceil(extras.right + pad))
    top = Math.min(top, Math.floor(extras.top - pad))
    bottom = Math.max(bottom, Math.ceil(extras.bottom + pad))
  }

  // 严格限制在目标屏（拖拽中为虚拟桌面并集）内，防止跨界污染邻屏游戏 MPO/AFMF
  const cLeft = clampBox.x
  const cTop = clampBox.y
  const cRight = clampBox.x + clampBox.width
  const cBottom = clampBox.y + clampBox.height

  left = clamp(left, cLeft, cRight - 1)
  right = clamp(right, left + 1, cRight)
  top = clamp(top, cTop, cBottom - 1)
  bottom = clamp(bottom, top + 1, cBottom)

  const minW = Math.min(clampBox.width, Math.max(320, stageW + 40))
  const minH = Math.min(clampBox.height, Math.max(420, stageH + 40))
  let width = right - left
  let height = bottom - top
  if (width < minW) {
    const need = minW - width
    left = clamp(left - Math.floor(need / 2), cLeft, cRight - minW)
    width = minW
  }
  if (height < minH) {
    const need = minH - height
    top = clamp(top - Math.floor(need / 2), cTop, cBottom - minH)
    height = minH
  }

  return {
    x: Math.round(left),
    y: Math.round(top),
    width: Math.round(Math.min(width, clampBox.width)),
    height: Math.round(Math.min(height, clampBox.height)),
    displayId: host ? host.id : null,
    displayBounds: { ...hostBounds },
    anchor,
    fullH: safe.fullH,
    headTop: safe.y - safe.fullH
  }
}

function boundsEqual (a, b, tol = 1) {
  if (!a || !b) return false
  return Math.abs(a.x - b.x) <= tol &&
    Math.abs(a.y - b.y) <= tol &&
    Math.abs(a.width - b.width) <= tol &&
    Math.abs(a.height - b.height) <= tol
}

/**
 * 判断某个 overlay 窗口是否位于全屏应用所在的同一显示器上。
 * monitorOrigin 来自 fullscreen.js（{ x, y }）；无 monitorOrigin 时按保守匹配处理。
 */
function isWindowOnMonitor (winBounds, monitorOrigin, displays) {
  if (!winBounds || !monitorOrigin || !Number.isFinite(monitorOrigin.x) || !Number.isFinite(monitorOrigin.y)) {
    return true
  }
  const cx = winBounds.x + (winBounds.width || 0) / 2
  const cy = winBounds.y + (winBounds.height || 0) / 2
  const host = findDisplayForPoint({ x: cx, y: cy }, displays)
  if (!host || !host.bounds) return true
  return Math.abs(host.bounds.x - monitorOrigin.x) <= 2 && Math.abs(host.bounds.y - monitorOrigin.y) <= 2
}

module.exports = {
  STAGE_BASE_W,
  STAGE_BASE_H,
  defaultAnchor,
  findDisplayForPoint,
  virtualUnion,
  computeBoundedRect,
  boundsEqual,
  isWindowOnMonitor
}
