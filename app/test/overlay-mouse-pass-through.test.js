'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const vm = require('node:vm')

const main = fs.readFileSync(require.resolve('../src/main/main.js'), 'utf8')
const app = fs.readFileSync(require.resolve('../src/renderer/overlay/app.js'), 'utf8')
const poll = main.match(/const hotZoneByWin = new WeakMap\(\)[\s\S]*?\n    \}, 80\)/)?.[0]

test('overlay startup and restore keep the pass-through path free of forwarded mouse events', () => {
  const baseline = main.match(/function overlayBaseline \(win\) \{[\s\S]*?\n\}/)?.[0]
  const showNow = main.match(/const showNow = \(\) => \{[\s\S]*?\n    \}/)?.[0]
  assert.ok(baseline, 'overlay baseline exists')
  assert.ok(showNow, 'overlay startup path exists')
  assert.match(baseline, /win\.setIgnoreMouseEvents\(true\)/)
  assert.doesNotMatch(baseline, /forward\s*:\s*true/, 'restoring a missing/empty hit-zone set must not re-enable legacy forwarding')
  assert.match(showNow, /overlayBaseline\(win\)/)
  assert.doesNotMatch(showNow, /forward\s*:\s*true/, 'new overlays must not forward full-screen mouse moves while hit zones initialize')
  const legacyRequest = main.match(/ipcMain\.on\('overlay:ignore-mouse',[\s\S]*?\n\}\)/)?.[0]
  assert.ok(legacyRequest, 'legacy renderer request handler exists')
  assert.match(legacyRequest, /win\.setIgnoreMouseEvents\(!!on\)/, 'legacy pass-through requests retain their state transition')
  assert.doesNotMatch(legacyRequest, /forward\s*:\s*true|forward\s*:\s*!!on/, 'legacy requests must not re-enable full-screen mouse forwarding')
  assert.match(main, /screen\.getCursorScreenPoint\(\)/, 'main-process cursor polling remains the hit-zone source')
  assert.match(main, /w\.setIgnoreMouseEvents\(!hot\)/, 'the poll still enables interaction only over a hot zone')
})

test('a hot cursor during the first fullscreen check can still click after show, without leaving and re-entering', () => {
  const baseline = main.match(/function overlayBaseline \(win\) \{[\s\S]*?\n\}/)?.[0]
  const hit = main.match(/function hitHotRects \(rects, lx, ly\) \{[\s\S]*?\n\}/)?.[0]
  const show = main.match(/const showNow = \(\) => \{[\s\S]*?\n    \}/)?.[0]
  const register = main.match(/ipcMain\.on\('overlay:hot-rects',[\s\S]*?\n\}\)/)?.[0]
  assert.ok(baseline && hit && show && register && poll, 'production startup, registration and poll available')
  const key = 'secondary'
  const cursor = { x: -150, y: 130 }
  const native = []
  const win = {
    isDestroyed: () => false, showInactive: () => {}, getBounds: () => ({ x: -200, y: 100 }),
    setIgnoreMouseEvents: (...args) => native.push(args), webContents: { send: () => {} }
  }
  const overlayInteractive = new Map()
  let tick, report
  const ctx = vm.createContext({
    key, win, overlayInteractive, winKey: new Map([[7, key]]), overlayWins: new Map([[key, win]]),
    hotRectsByWin: new Map(), screen: { getCursorScreenPoint: () => cursor },
    ipcMain: { on: (_, fn) => { report = fn } }, setInterval: (fn, ms) => { if (ms === 80) tick = fn },
    CAPTURE: false, cuaParked: false, isPetDragging: () => false, fsMod: { isFull: () => false },
    applyTopLevel: () => {}, raiseOverlays: () => {}, log: () => {}
  })
  vm.runInContext([baseline, hit, register, poll, show].join('\n'), ctx)
  const sender = { sender: { id: 7 } }
  const rects = [{ x: 40, y: 20, width: 20, height: 20 }]
  report(sender, rects)
  tick()
  assert.deepEqual(native, [[true], [false]], 'hot before ready-to-show finishes')
  vm.runInContext('showNow()', ctx)
  tick()
  assert.deepEqual(native.at(-1), [false], 'the same hot cursor must regain native input')
  assert.equal(overlayInteractive.get(key), true)
  report(sender, rects)
  tick()
  assert.deepEqual(native, [[true], [false], [true], [false]], 'steady hot reports do not re-toggle mouse policy')
  cursor.x = -190
  tick()
  assert.deepEqual(native.at(-1), [true], 'outside remains click-through with no forwarding')
})

test('legacy IPC never forwards mouse moves before hit zones register and yields control afterwards', () => {
  const handlerSource = main.match(/ipcMain\.on\('overlay:ignore-mouse',[\s\S]*?\n\}\)/)?.[0]
  assert.ok(handlerSource, 'production IPC callback exists')
  const calls = []
  let destroyed = false
  const win = { isDestroyed: () => destroyed, setIgnoreMouseEvents: (...args) => calls.push(args) }
  const winKey = new Map([[7, 'display']])
  const overlayWins = new Map([['display', win]])
  const hotRectsByWin = new Map()
  let handler
  vm.runInNewContext(handlerSource, {
    ipcMain: { on: (channel, callback) => { handler = callback } },
    winKey, overlayWins, hotRectsByWin
  })
  const event = { sender: { id: 7 } }
  handler(event, true)
  handler(event, false)
  assert.deepEqual(calls, [[true], [false]], 'pre-registration requests must not enable forwarding')
  hotRectsByWin.set('display', [])
  handler(event, true)
  handler(event, false)
  assert.equal(calls.length, 2, 'poll owns the state even when the registered hit-zone set is empty')
  hotRectsByWin.delete('display')
  destroyed = true
  handler(event, true)
  handler({ sender: { id: 999 } }, true)
  assert.equal(calls.length, 2, 'destroyed and unrecognized windows receive no mouse policy changes')
})

test('chat activation grants only the requesting display focus and restores its mouse policy', () => {
  const calls = []
  function display (id) {
    return { webContents: { id }, isDestroyed: () => false, isVisible: () => true, isFocused: () => false,
      setFocusable: on => calls.push([id, 'keyboard', on]), setIgnoreMouseEvents: on => calls.push([id, 'ignore', on]),
      focus: () => calls.push([id, 'focus']) }
  }
  const left = display(1), right = display(2), outsider = display(3)
  const overlayWins = new Map([['left', left], ['right', right]])
  const overlayInteractive = new Map([['left', true], ['right', false]])
  let invoke, dragging = false
  const ctx = vm.createContext({
    overlayWins, overlayInteractive, winKey: new Map([[1, 'left'], [2, 'right']]), cuaParked: false,
    isPetDragging: () => dragging, BrowserWindow: { fromWebContents: s => [left, right, outsider].find(w => w.webContents === s) },
    ipcMain: { handle: (_, fn) => { invoke = (w, on) => fn({ sender: w.webContents }, on) } }
  })
  vm.runInContext(main.match(/ipcMain.handle\('pet:chat-focus',[\s\S]*?\n  \}\)/)[0], ctx)
  assert.equal(invoke(left, true), true)
  assert.deepEqual(calls.splice(0), [[1, 'keyboard', true], [1, 'ignore', false], [1, 'focus']])
  invoke(right, false)
  assert.deepEqual(calls.splice(0), [[2, 'keyboard', false], [2, 'ignore', true]])
  ctx.cuaParked = true
  assert.equal(invoke(left, true), false)
  invoke(left, false)
  assert.deepEqual(calls.splice(0), [[1, 'keyboard', false], [1, 'ignore', true]])
  ctx.cuaParked = false
  dragging = true
  assert.equal(invoke(right, true), false)
  invoke(right, false)
  assert.deepEqual(calls.splice(0), [[2, 'keyboard', false], [2, 'ignore', false]])
  dragging = false
  assert.equal(invoke(outsider, true), false)
  left.isDestroyed = () => true
  assert.equal(invoke(left, true), false)
  overlayWins.set('right', display(2))
  assert.equal(invoke(right, true), false, 'old renderer cannot focus its replacement')
  assert.deepEqual(calls, [])
})

for (const above of [false, true]) test('continuous stage ↔ chat crossing and scoped re-raise, panel ' + (above ? 'above' : 'below'), () => {
  function box (id, left, top, width, height) {
    return { id, hidden: false, closest () { return this.hidden }, querySelectorAll: () => [],
      getBoundingClientRect: () => ({ left, top, right: left + width, bottom: top + height, width, height }) }
  }
  const stage = box('petStage', 100, 200, 300, 520)
  const chat = box('petChat', 150, above ? 132 : 728, 300, 60)
  const native = [], events = [], raises = []
  const w = { isDestroyed: () => false, isVisible: () => true, getBounds: () => ({ x: -2560, y: 0 }),
    setIgnoreMouseEvents: ignore => native.push(ignore), webContents: { send: ch => events.push(ch) } }
  const cursor = { x: -2560 + 235, y: 400 }
  const rects = new Map()
  let tick
  const ctx = vm.createContext({
    window: { innerWidth: 2560, innerHeight: 1440, aura: { setHotRects: rs => rects.set('left', rs) } },
    document: { querySelectorAll: () => [stage, chat] }, hotRectsByWin: rects, overlayInteractive: new Map(),
    overlayWins: new Map([['left', w]]), screen: { getCursorScreenPoint: () => cursor },
    store: { get: () => ({ global: { alwaysOnTop: true } }) }, setInterval: cb => { tick = cb },
    cuaParked: false, isPetDragging: () => false, log () {}, applyTopLevel: win => raises.push(win), raiseOverlays: () => raises.push('initial')
  })
  const hit = main.match(/function hitHotRects \(rects, lx, ly\) \{[\s\S]*?\n\}/)[0]
  vm.runInContext([app.slice(app.indexOf('let shapeRaf'), app.indexOf('function scheduleShape')), hit, poll,
    'petMask = { w: 3, h: 3, alpha: new Uint8Array(9).fill(255) }; computeShape()'].join('\n'), ctx)
  const seam = above ? 196 : 724
  assert.equal(ctx.hitPetChatBridge(235, seam), true)
  assert.equal(ctx.hitHot(149, seam), false)
  assert.equal(ctx.hitHot(401, seam), false)
  for (const y of [400, seam, above ? 155 : 752, above ? 154 : 754, seam, 400, 400]) {
    cursor.y = y
    assert.equal(ctx.hitHot(235, y), true)
    tick()
  }
  assert.deepEqual(native, [false])
  assert.deepEqual(raises, ['initial', w, w])
  assert.equal(events.includes('overlay:hot-lost'), false)
  cursor.y = seam
  cursor.x = -2560 + 120
  tick()
  assert.deepEqual(native, [false, true])
  assert.equal(events.at(-1), 'overlay:hot-lost')
  chat.hidden = true
  ctx.computeShape()
  assert.equal(ctx.hitHot(235, seam), false)
})
