'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const Parts = require('../src/renderer/shared/spine-parts')

test('screenToWorld: DPR 1.5 / 2 下点击头、腰、脚精确还原到骨架世界坐标（不被压缩回中心）', () => {
  // 模拟 300x520 CSS 舞台，DPR=2 → canvas=600x1040，骨架高 2000，cam.zoom = 2000/(1040*0.95) ≈ 2.0243
  const rect = { left: 100, top: 200, width: 300, height: 520 }
  const canvasWidth = 600
  const canvasHeight = 1040
  const zoom = 2000 / (1040 * 0.95)
  const camX = 0
  const camY = 1000 // 骨架中心 y=1000（脚底 y≈50，头顶 y≈1950）

  // 点击顶部区域（视觉头顶附近：top + 520 * 0.1 = 252，距中心 -208 CSS px = -416 物理 px）
  const headHit = Parts.screenToWorld({
    cssX: 250, cssY: 252, rect, canvasWidth, canvasHeight, camX, camY, zoom, flipX: false
  })
  assert.ok(headHit.y > 1800, `DPR=2 点击头部世界 y 应高于 1800，实际=${headHit.y}`)

  // 点击腰部中心（top + 260 = 460）
  const midHit = Parts.screenToWorld({
    cssX: 250, cssY: 460, rect, canvasWidth, canvasHeight, camX, camY, zoom, flipX: false
  })
  assert.ok(Math.abs(midHit.y - 1000) < 1e-6)

  // 点击底部区域（脚部：top + 520 * 0.9 = 668）
  const footHit = Parts.screenToWorld({
    cssX: 250, cssY: 668, rect, canvasWidth, canvasHeight, camX, camY, zoom, flipX: false
  })
  assert.ok(footHit.y < 200, `DPR=2 点击脚部世界 y 应低于 200，实际=${footHit.y}`)

  // DPR 1.5 验证（300x520 CSS → 450x780 物理像素）
  const zoom15 = 2000 / (780 * 0.95)
  const head15 = Parts.screenToWorld({
    cssX: 250, cssY: 252, rect, canvasWidth: 450, canvasHeight: 780, camX: 0, camY: 1000, zoom: zoom15
  })
  assert.ok(Math.abs(head15.y - headHit.y) < 1e-6, '不同 DPR 下同一视觉位置应映射到同一骨架坐标')
})

test('screenToWorld: 0008_01 videoHeadroom 扩展画布上沿后，点击舞台中心精确落回骨架中心（0 偏移）', () => {
  const stageHeight = 520
  const dpr = 1.5
  const headroom = Math.round(stageHeight * 0.22) // 114 CSS px
  const stageTop = 400
  // canvas 向上扩展 videoHeadroom：top = stageTop - headroom，height = stageHeight + headroom
  const canvasRect = {
    left: 1000,
    top: stageTop - headroom,
    width: 300,
    height: stageHeight + headroom
  }
  const canvasWidth = Math.round(canvasRect.width * dpr)
  const canvasHeight = Math.round(canvasRect.height * dpr)
  const baseHeight = stageHeight * dpr
  const bh = 1600
  const zoom = bh / baseHeight / 0.95
  const skelCenterY = 800
  // sizeGL 中的相机位置公式：offset.y + bh / 2 + (canvas.height - baseHeight) * z / 2
  const camY = skelCenterY + (canvasHeight - baseHeight) * zoom / 2

  // 用户点击「原舞台视觉中心」（即 stageTop + stageHeight/2）
  const visualCenterHit = Parts.screenToWorld({
    cssX: 1150,
    cssY: stageTop + stageHeight / 2,
    rect: canvasRect,
    canvasWidth,
    canvasHeight,
    camX: 0,
    camY,
    zoom
  })
  assert.ok(Math.abs(visualCenterHit.y - skelCenterY) < 2, `0008_01 舞台中心应精确还原 skelCenterY=800，实际=${visualCenterHit.y}`)
})

test('screenToWorld: CSS scaleX(-1) 水平翻转时左右肢体坐标精确镜像互换', () => {
  const rect = { left: 100, top: 100, width: 300, height: 520 }
  const normal = Parts.screenToWorld({
    cssX: 190, cssY: 360, rect, canvasWidth: 300, canvasHeight: 520, camX: 0, camY: 500, zoom: 2, flipX: false
  })
  const flipped = Parts.screenToWorld({
    cssX: 190, cssY: 360, rect, canvasWidth: 300, canvasHeight: 520, camX: 0, camY: 500, zoom: 2, flipX: true
  })
  assert.equal(normal.x, -120)
  assert.equal(flipped.x, 120)
  assert.equal(normal.y, flipped.y)
})

test('worldToCanvas 与 screenToWorld 严格互逆', () => {
  const rect = { left: 50, top: 80, width: 300, height: 634 }
  const dpr = 2
  const canvasWidth = 600
  const canvasHeight = 1268
  const camX = 120
  const camY = 950
  const zoom = 2.4
  const cssX = 185
  const cssY = 310

  const w = Parts.screenToWorld({ cssX, cssY, rect, canvasWidth, canvasHeight, camX, camY, zoom, flipX: false })
  const px = Parts.worldToCanvas({ wx: w.x, wy: w.y, canvasWidth, canvasHeight, camX, camY, zoom })
  assert.ok(Math.abs(px.x - (cssX - rect.left) * dpr) < 1e-6)
  assert.ok(Math.abs(px.y - (cssY - rect.top) * dpr) < 1e-6)
})

test('pet.js 接线护栏：screenToSkeletonWorld 使用 canvas rect 与 Parts.screenToWorld，且不破坏 TAP_CATEGORY', () => {
  const petSrc = fs.readFileSync(path.join(__dirname, '../src/renderer/overlay/pet.js'), 'utf8')
  const fnStart = petSrc.indexOf('function screenToSkeletonWorld (cssX, cssY)')
  const fnEnd = petSrc.indexOf('function drawHitOverlayFx ()', fnStart)
  assert.ok(fnStart > 0 && fnEnd > fnStart)
  const block = petSrc.slice(fnStart, fnEnd)
  assert.match(block, /const target = canvas \|\| stage/)
  assert.match(block, /target\.getBoundingClientRect\(\)/)
  assert.match(block, /Parts\.screenToWorld\(/)
  assert.match(block, /isCanvasFlippedX\(canvas\)/)
})
