'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const bounded = require('../src/main/boundedOverlay')

const mainSrc = fs.readFileSync(path.join(__dirname, '../src/main/main.js'), 'utf8')
const danmakuSrc = fs.readFileSync(path.join(__dirname, '../src/main/danmaku.js'), 'utf8')
const gameModeSrc = fs.readFileSync(path.join(__dirname, '../src/main/gameMode.js'), 'utf8')
const overlayAppSrc = fs.readFileSync(path.join(__dirname, '../src/renderer/overlay/app.js'), 'utf8')
const overlayPetSrc = fs.readFileSync(path.join(__dirname, '../src/renderer/overlay/pet.js'), 'utf8')

const DUAL_DISPLAYS = [
  { id: 1, primary: true, bounds: { x: 0, y: 0, width: 2560, height: 1440 }, workArea: { x: 0, y: 0, width: 2560, height: 1400 } },
  { id: 2, primary: false, bounds: { x: -2560, y: 0, width: 2560, height: 1440 }, workArea: { x: -2560, y: 0, width: 2560, height: 1400 } }
]

test('A-afmf21: bounded rect on left negative-x monitor never leaks onto right gaming monitor', () => {
  const r = bounded.computeBoundedRect({
    pos: { x: -1200, y: 1320 },
    scale: 1,
    displays: DUAL_DISPLAYS
  })
  assert.equal(r.displayId, 2)
  assert.ok(r.x >= -2560, 'left edge clamped to left monitor')
  assert.ok(r.x + r.width <= 0, 'right edge must not spill onto right gaming monitor')
  assert.ok(r.width < 2560 && r.height < 1440, 'window is strictly bounded, not fullscreen')

  // Near right edge of left monitor with popup extras extending past x=0 -> still clamped <= 0 when not dragging
  const edge = bounded.computeBoundedRect({
    pos: { x: -120, y: 1200 },
    scale: 1,
    displays: DUAL_DISPLAYS,
    extras: { left: -260, top: 600, right: 80, bottom: 1350 },
    dragging: false
  })
  assert.equal(edge.displayId, 2)
  assert.ok(edge.x + edge.width <= 0, 'non-dragging bounded window never spills 1px onto gaming monitor')

  // Dragging across monitors IS allowed to cross x=0 smoothly
  const drag = bounded.computeBoundedRect({
    pos: { x: -20, y: 1000 },
    scale: 1,
    displays: DUAL_DISPLAYS,
    dragging: true
  })
  assert.ok(drag.x < 0 && drag.x + drag.width > 0, 'dragging bounded window smoothly crosses monitor boundary')
})

test('A-afmf21: right-monitor fullscreen does not match left-monitor bounded overlay', () => {
  const leftWin = { x: -1600, y: 600, width: 444, height: 790 }
  assert.equal(bounded.isWindowOnMonitor(leftWin, { x: 0, y: 0 }, DUAL_DISPLAYS), false)
  assert.equal(bounded.isWindowOnMonitor(leftWin, { x: -2560, y: 0 }, DUAL_DISPLAYS), true)
})

test('A-afmf21: overlayWindowMode defaults to bounded, petFullscreenHideOn defaults to false in bounded mode, and rollback works', () => {
  const modeFn = mainSrc.match(/function overlayWindowMode \(\) \{[\s\S]*?\n\}/)?.[0]
  const fsHideFn = mainSrc.match(/function petFullscreenHideOn \(\) \{[\s\S]*?\n\}/)?.[0]
  assert.ok(modeFn && fsHideFn)

  let companionCfg = {}
  const ctx = vm.createContext({
    CAPTURE: false,
    store: { get: () => ({ global: { companion: companionCfg } }) }
  })
  vm.runInContext(modeFn + '\n' + fsHideFn, ctx)

  assert.equal(ctx.overlayWindowMode(), 'bounded')
  assert.equal(ctx.petFullscreenHideOn(), false, 'bounded mode keeps character visible during fullscreen games by default')

  companionCfg = { petFullscreenHideInBounded: true }
  assert.equal(ctx.petFullscreenHideOn(), true)

  companionCfg = { overlayWindowMode: 'fullscreen' }
  assert.equal(ctx.overlayWindowMode(), 'fullscreen')
  assert.equal(ctx.petFullscreenHideOn(), true, 'legacy fullscreen mode retains auto-hide default')
})

test('A-afmf21: no unconditional 1s invalidate timer and no default fullscreen fly danmaku window in gameMode', () => {
  const showNow = mainSrc.match(/const showNow = \(\) => \{[\s\S]*?\n    \}/)?.[0]
  assert.ok(showNow)
  assert.match(showNow, /overlayDiagInvalidate === true/, '1s invalidate must be gated behind explicit diagnostic flag')
  assert.match(danmakuSrc, /if \(cfg\(\)\.danmakuFlyOn === true\) createFly\(\)/, 'fullscreen fly danmaku requires explicit opt-in')
  assert.match(gameModeSrc, /if \(c\.danmakuOn === true\)/, 'gameMode does not auto-spawn danmaku unless explicitly enabled')
})

test('A-afmf21: overlay applyScale uses host screen size and applyGlobalPos trusts boundedWinBounds on negative coordinates', () => {
  assert.match(overlayAppSrc, /\(S && S\.screen && S\.screen\.height\)/, 'bounded window keeps monitor-based --ui scale')
  assert.match(overlayPetSrc, /const inside = window\.__overlayBounded \? true :/, 'bounded window always claims petHosted=true')
  assert.match(overlayPetSrc, /const wb = window\.__overlayWinBounds/, 'applyGlobalPos reads synchronous bounded window bounds')
})
