'use strict'
/**
 * Independent static bounded 3D furniture window geometry (bounded overlay mode).
 * Strictly wraps the furnitureLayout() rectangles on the furniture display
 * (secondary first, clamped to workArea/bounds) with ~24px shadow bleed;
 * never crosses 1px onto a neighbouring display.
 */
const BLEED = 24

function clamp (v, lo, hi) {
  if (hi < lo) return lo
  return Math.max(lo, Math.min(hi, v))
}

function computeFurnitureBoundedRect (opts = {}) {
  const items = Array.isArray(opts.items) ? opts.items.filter((it) => it && Number.isFinite(it.x) && Number.isFinite(it.y) && Number.isFinite(it.w) && Number.isFinite(it.h)) : []
  if (!items.length) return null
  const displays = Array.isArray(opts.displays) ? opts.displays.filter((d) => d && d.bounds) : []
  const displayId = opts.displayId
  const host = displays.find((d) => d.id === displayId) || null
  if (!host) return null
  const wa = host.workArea || host.bounds
  const db = host.bounds
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity
  for (const it of items) {
    minX = Math.min(minX, it.x)
    minY = Math.min(minY, it.y)
    maxX = Math.max(maxX, it.x + it.w)
    maxY = Math.max(maxY, it.y + it.h)
  }
  const bleed = Number.isFinite(opts.bleed) ? Number(opts.bleed) : BLEED
  let left = Math.floor(minX - bleed)
  let top = Math.floor(minY - bleed)
  let right = Math.ceil(maxX + bleed)
  let bottom = Math.ceil(maxY + bleed)
  // Clamp to display bounds (workArea is slightly smaller; bounds guarantee zero spill).
  const cLeft = db.x
  const cTop = db.y
  const cRight = db.x + db.width
  const cBottom = db.y + db.height
  left = clamp(left, cLeft, cRight - 1)
  right = clamp(right, left + 1, cRight)
  top = clamp(top, cTop, cBottom - 1)
  bottom = clamp(bottom, top + 1, cBottom)
  // Prefer workArea bottom/right edge when the layout is inside it.
  if (Number.isFinite(wa.x) && Number.isFinite(wa.y) && Number.isFinite(wa.width) && Number.isFinite(wa.height)) {
    const wRight = wa.x + wa.width
    const wBottom = wa.y + wa.height
    if (right > wRight + 400) right = Math.min(right, cRight)
    if (bottom > wBottom + 400) bottom = Math.min(bottom, cBottom)
  }
  return {
    x: left,
    y: top,
    width: right - left,
    height: bottom - top,
    displayId: host.id,
    displayBounds: { ...db }
  }
}

function containsTitleZone (rect, items) {
  if (!rect || !Array.isArray(items) || !items.length) return false
  for (const it of items) {
    const x = Number(it.x), y = Number(it.y), w = Number(it.w), h = Number(it.h)
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(w) || !Number.isFinite(h)) continue
    if (x < rect.x || y < rect.y || x + w > rect.x + rect.width || y + h > rect.y + rect.height) return false
  }
  return true
}

module.exports = { BLEED, computeFurnitureBoundedRect, containsTitleZone }
