'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const vm = require('node:vm')
const Parts = require('../src/renderer/shared/spine-parts')

const pet = fs.readFileSync(require.resolve('../src/renderer/overlay/pet.js'), 'utf8')
const overlay = fs.readFileSync(require.resolve('../src/renderer/overlay/app.js'), 'utf8')
const main = fs.readFileSync(require.resolve('../src/main/main.js'), 'utf8')
const close = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-8, actual + ' != ' + expected)

function toScreen (point, rect, canvasWidth, canvasHeight, flipX) {
  return {
    cssX: rect.left + (flipX ? canvasWidth - point.x : point.x) / canvasWidth * rect.width,
    cssY: rect.top + point.y / canvasHeight * rect.height
  }
}

for (const dpr of [1.5, 2]) test('projection round trips at DPR ' + dpr + ' with CSS petScale', () => {
  const rect = { left: 33.5, top: 82.25, width: 450, height: 780 }
  const camera = { canvasWidth: 300 * dpr, canvasHeight: 520 * dpr, camX: 37, camY: 944, zoom: 3.75 }
  for (const [wx, wy] of [[37, 944], [-415, 1732], [523, 251]]) {
    const pixel = Parts.worldToCanvas({ wx, wy, ...camera })
    const screen = toScreen(pixel, rect, camera.canvasWidth, camera.canvasHeight, false)
    const world = Parts.screenToWorld({ ...screen, rect, ...camera })
    close(world.x, wx); close(world.y, wy)
  }
  const world = Parts.screenToWorld({ cssX: rect.left + rect.width, cssY: rect.top, rect, ...camera })
  close(world.x, camera.camX + camera.canvasWidth / 2 * camera.zoom)
  close(world.y, camera.camY + camera.canvasHeight / 2 * camera.zoom)
})

test('0008_01 +22% video headroom and raised camera preserve the visible base-stage projection', () => {
  const rect = { left: 100, top: 50, width: 300, height: 500 }
  const dpr = 2, headroom = rect.height * 0.22, zoom = 3
  const base = { canvasWidth: rect.width * dpr, canvasHeight: rect.height * dpr, camX: 0, camY: 900, zoom }
  const expanded = { ...rect, top: rect.top - headroom, height: rect.height + headroom }
  const raised = { ...base, canvasHeight: expanded.height * dpr, camY: base.camY + headroom * dpr * zoom / 2 }
  for (const cssY of [50, 125, 300, 550]) {
    const a = Parts.screenToWorld({ cssX: 175, cssY, rect, ...base })
    const b = Parts.screenToWorld({ cssX: 175, cssY, rect: expanded, ...raised })
    close(a.x, b.x); close(a.y, b.y)
  }
  assert.ok(expanded.top < 0, 'fixture covers a canvas crossing the top of the viewport')
})

test('scaleX(-1) restores anatomical left/right and worldToCanvas keeps raw pixels for mirrored overlays', () => {
  const rect = { left: 80, top: -60, width: 300, height: 634 }
  const camera = { canvasWidth: 600, canvasHeight: 1268, camX: 50, camY: 900, zoom: 2 }
  for (const wx of [-250, 350]) {
    const raw = Parts.worldToCanvas({ wx, wy: 1200, ...camera })
    const screen = toScreen(raw, rect, camera.canvasWidth, camera.canvasHeight, true)
    const unflipped = Parts.screenToWorld({ ...screen, rect, ...camera })
    const flipped = Parts.screenToWorld({ ...screen, rect, ...camera, flipX: true })
    close(flipped.x, wx); close(flipped.y, 1200)
    close(unflipped.x, 2 * camera.camX - wx)
  }
  assert.equal(Parts.screenToWorld({ cssX: 0, cssY: 0, rect: { left: 0, top: 0, width: 0, height: 1 }, ...camera }), null)
  assert.equal(Parts.worldToCanvas({ wx: 0, wy: 0, ...camera, zoom: 0 }), null)
})

function maskHarness () {
  const rect = { left: 100, top: -120, width: 300, height: 640 }
  const visual = { hidden: false, offsetWidth: 300, offsetHeight: 640, style: { transform: '' }, getBoundingClientRect: () => rect }
  const hiddenVisual = { ...visual, hidden: true }
  const stage = { id: 'petStage', hidden: false, closest: () => null, querySelectorAll: () => [hiddenVisual, visual], getBoundingClientRect: () => ({ left: 100, top: 0, width: 300, height: 520 }) }
  let mirrored = false, saved = [], pixels
  const calls = [], payloads = []
  const g = {
    clearRect () {},
    save () { saved.push(mirrored) },
    restore () { mirrored = saved.pop() },
    translate (...args) { calls.push(['translate', ...args]) },
    scale (x, y) { calls.push(['scale', x, y]); if (x < 0) mirrored = !mirrored },
    drawImage () {
      pixels = new Uint8ClampedArray(48 * 84 * 4)
      for (let y = 20; y < 28; y++) for (let x = 10; x < 18; x++) pixels[(y * 48 + (mirrored ? 47 - x : x)) * 4 + 3] = 255
    },
    getImageData: () => ({ data: pixels })
  }
  const ctx = {
    document: { getElementById: () => stage, querySelectorAll: () => [stage], createElement: () => ({ getContext: () => g }) },
    getComputedStyle: el => ({ display: 'block', visibility: 'visible', opacity: '1', transform: el.style.transform || 'none' }),
    window: { innerWidth: 1000, innerHeight: 800, aura: { setHotRects: p => payloads.push(p) } },
    lastMouse: { x: -1, y: -1 }, mouseHot: false, hotRects: []
  }
  const start = overlay.indexOf('const MASK_W = 48'), end = overlay.indexOf('function scheduleShape', start)
  vm.createContext(ctx)
  vm.runInContext(overlay.slice(start, end) + '\nglobalThis.api = { samplePetMask, computeShape, hitHot, isPetVisualFlippedX };', ctx)
  vm.runInContext(main.match(/function hitHotRects \(rects, lx, ly\) \{[\s\S]*?\n\}/)[0], ctx)
  return { api: ctx.api, visual, rect, payloads, calls, hitMain: ctx.hitHotRects }
}

test('hot region and mask share the active canvas full rect above the viewport in renderer and main', () => {
  const h = maskHarness()
  h.api.samplePetMask(); h.api.computeShape()
  const reported = h.payloads.at(-1)[0]
  assert.deepEqual({ x: reported.x, y: reported.y, width: reported.width, height: reported.height }, { x: 100, y: -120, width: 300, height: 640 })
  const x = h.rect.left + 13.5 / 48 * h.rect.width
  const y = h.rect.top + 23.5 / 84 * h.rect.height
  assert.ok(y > 0)
  assert.equal(h.api.hitHot(x, y), true)
  assert.equal(h.hitMain(h.payloads.at(-1), x, y), true)
  assert.equal(h.hitMain(h.payloads.at(-1), 390, y), false, 'transparent background passes through')
})

test('mask flips with scaleX(-1), including an immediate turn before the next sampling interval', () => {
  const h = maskHarness()
  h.api.samplePetMask(); h.api.computeShape()
  h.visual.style.transform = 'scaleX(-1)'
  h.api.computeShape()
  assert.ok(h.calls.some(c => c[0] === 'translate' && c[1] === 48 && c[2] === 0))
  assert.ok(h.calls.some(c => c[0] === 'scale' && c[1] === -1 && c[2] === 1))
  const leftX = h.rect.left + 13.5 / 48 * h.rect.width
  const rightX = h.rect.left + (48 - 13.5) / 48 * h.rect.width
  const y = h.rect.top + 23.5 / 84 * h.rect.height
  assert.equal(h.api.hitHot(leftX, y), false)
  assert.equal(h.api.hitHot(rightX, y), true)
  assert.equal(h.hitMain(h.payloads.at(-1), rightX, y), true)
  h.visual.style.transform = 'matrix(-1, 0, 0, 1, 0, 0)'
  assert.equal(h.api.isPetVisualFlippedX(h.visual), true)
})

test('pet hit and gaze use the shared projection and debug labels counter-flip locally', () => {
  const screen = pet.slice(pet.indexOf('function screenToSkeletonWorld'), pet.indexOf('function drawHitOverlayFx'))
  assert.match(screen, /canvas\.getBoundingClientRect\(\)/)
  assert.match(screen, /screenToWorld\(/)
  assert.match(screen, /canvasWidth:\s*canvas\.width/)
  assert.match(screen, /canvasHeight:\s*canvas\.height/)
  assert.match(screen, /flipX:\s*isCanvasFlippedX\(canvas\)/)
  assert.doesNotMatch(screen, /stage\.getBoundingClientRect/)
  const debug = pet.slice(pet.indexOf('function drawHitOverlayFx'), pet.indexOf('function resetGaze'))
  assert.match(debug, /worldToCanvas\(/)
  assert.doesNotMatch(debug, /stage\.getBoundingClientRect|ctx2d\.scale\(dpr, dpr\)/)
  assert.match(debug, /isCanvasFlippedX\(canvas\)/)
  assert.match(debug, /ctx2d\.scale\(-1, 1\)/)
  assert.match(debug, /ctx2d\.fillText\(/)
  assert.match(pet, /const p = screenToSkeletonWorld\(cssX, cssY\)/)
  assert.match(pet, /screenToSkeletonWorld\(cursorScreen\.x - \(window\.screenX \|\| 0\), cursorScreen\.y - \(window\.screenY \|\| 0\)\)/)
})

test('debug label transform cancels the canvas mirror while preserving its projected anchor', () => {
  const debug = pet.slice(pet.indexOf('function drawHitOverlayFx'), pet.indexOf('function resetGaze'))
  const camera = { zoom: 2, position: { x: 10, y: 100 } }
  const canvas = { width: 600, height: 1200 }
  for (const flipped of [false, true]) {
    const labelTransforms = [], outlines = []
    let state = { sx: 1, tx: 0, ty: 0 }, stack = []
    const ctx2d = {
      save () { stack.push({ ...state }) },
      restore () { state = stack.pop() },
      translate (x, y) { state.tx += x * state.sx; state.ty += y },
      scale (x) { state.sx *= x },
      beginPath () {}, stroke () {},
      arc: (...args) => outlines.push(args),
      fillText (text, x, y) { labelTransforms.push({ text, x: state.tx + state.sx * x, y: state.ty + y, sx: state.sx }) }
    }
    const circle = { cx: 110, cy: 300, r: 20 }
    const ctx = { $: () => canvas, window: { RyzaSpineParts: Parts }, cam: camera, ctx2d,
      lastHitFx: { at: Date.now(), regions: [{ circle }], hit: { circle, part: 'palm', side: 'left', source: 'bone' } },
      isCanvasFlippedX: () => flipped }
    vm.createContext(ctx); vm.runInContext(debug + '\ndrawHitOverlayFx()', ctx)
    assert.deepEqual(outlines, [[350, 500, 10, 0, Math.PI * 2]])
    assert.equal(labelTransforms.length, 1)
    assert.equal(labelTransforms[0].x, 356); assert.equal(labelTransforms[0].y, 494)
    assert.equal(labelTransforms[0].sx * (flipped ? -1 : 1), 1, 'local text axis and CSS mirror cancel')
    assert.equal(stack.length, 0)
  }
})
