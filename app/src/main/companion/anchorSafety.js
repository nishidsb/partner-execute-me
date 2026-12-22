'use strict'
/**
 * Unified whole-body safe anchor clamping for the desktop pet.
 * Anchor = horizontal center / bottom of the 300x520 base stage.
 * 0008_01 video motions need +24% headroom above the stage top; all other
 * visuals use +4%. The clamp always keeps the full silhouette inside the
 * host display work area and never lets the head cross the display top.
 */
const STAGE_W = 300
const STAGE_H = 520
const VIDEO_HEADROOM = 1.24
const NORMAL_HEADROOM = 1.04

function clamp (v, lo, hi) {
  if (!Number.isFinite(v)) return lo
  if (hi < lo) return lo
  return Math.max(lo, Math.min(hi, v))
}

function stageMetrics (opts = {}) {
  const raw = Number(opts.scale)
  const scale = Number.isFinite(raw) && raw > 0.1 ? raw : 1
  const stageW = STAGE_W * scale
  const stageH = STAGE_H * scale
  const headroom = opts.isVideoTarget ? VIDEO_HEADROOM : NORMAL_HEADROOM
  const fullH = Math.ceil(stageH * headroom)
  return { scale, stageW, stageH, fullH, headroom }
}

/**
 * @param {object} opts
 * @param {{x:number,y:number}} opts.pos anchor (bottom center) in global DIP
 * @param {{x:number,y:number,width:number,height:number}} opts.workArea display workArea
 * @param {{x:number,y:number,width:number,height:number}} [opts.displayBounds] display bounds
 * @param {number} opts.scale effective scale (petScale or active gameMode scale)
 * @param {boolean} [opts.isVideoTarget] 0008_01 visual active
 */
function clampFullBodyAnchor (opts = {}) {
  const pos = opts.pos || { x: 0, y: 0 }
  const wa = opts.workArea || opts.displayBounds || { x: 0, y: 0, width: 1920, height: 1080 }
  const db = opts.displayBounds || wa
  const m = stageMetrics(opts)
  const marginX = m.stageW / 2 + 12
  const minX = wa.x + marginX
  const maxX = wa.x + wa.width - marginX
  const x = clamp(Number(pos.x), minX, Math.max(minX, maxX))
  // Head must stay at least 12px below the workArea top and 8px below display top.
  const minY = Math.max(wa.y + m.fullH + 12, db.y + m.fullH + 8)
  const maxY = wa.y + wa.height - 6
  const y = clamp(Number(pos.y), minY, Math.max(minY, maxY))
  return {
    x: Math.round(x),
    y: Math.round(y),
    scale: m.scale,
    stageW: m.stageW,
    stageH: m.stageH,
    fullH: m.fullH,
    minX,
    maxX,
    minY,
    maxY
  }
}

function headTop (y, opts = {}) {
  return Number(y) - stageMetrics(opts).fullH
}

module.exports = {
  STAGE_W,
  STAGE_H,
  VIDEO_HEADROOM,
  NORMAL_HEADROOM,
  stageMetrics,
  clampFullBodyAnchor,
  headTop
}
