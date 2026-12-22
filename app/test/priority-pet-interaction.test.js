'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const gesture = require('../src/renderer/shared/touchGesture')

const pet = fs.readFileSync(path.join(__dirname, '../src/renderer/overlay/pet.js'), 'utf8')
function part (from, until) {
  const start = pet.indexOf(from)
  const end = pet.indexOf(until, start)
  assert.ok(start >= 0 && end > start, from)
  return pet.slice(start, end)
}

function target () {
  const events = {}
  return {
    addEventListener (name, fn) { events[name] = fn },
    fire (type, props = {}) { return events[type]?.({ type, target: this, button: 0, ...props }) }
  }
}

function chat () {
  const stage = target()
  const panel = { ...target(), hidden: true }
  const document = { ...target(), activeElement: null }
  const input = { ...target(), isConnected: true, focus () { document.activeElement = input }, blur () { document.activeElement = null } }
  const nodes = { petStage: stage, petChat: panel, petChatInput: input, petSendBtn: target(), petManageBtn: target(), petMic: { classList: { contains: () => false } } }
  const grants = []
  const requests = []
  const timers = new Map()
  const aura = {
    petChatFocus (on) {
      requests.push(on)
      if (on) return new Promise(resolve => grants.push(resolve))
      return true
    },
    petRoamHold () {}, onHotLost (cb) { this.lost = cb }
  }
  const ctx = vm.createContext({
    window: { ...target(), aura }, document, $: id => nodes[id], hostHooks: [],
    petInputBubble: true, petHosted: true, petSuspendHidden: false, postureCharacter: 'a',
    requestAnimationFrame () {}, setTimeout (cb, ms) { timers.set(cb, ms); return cb }, clearTimeout: id => timers.delete(id),
    hitPetChatBridge: (x, y) => x === 100 && y > 520 && y < 528
  })
  vm.runInContext(part('function setupChat () {', '  if (window.aura.onAssistantDelta) {') + '\n}\nsetupChat()', ctx)
  function elapse () {
    for (const [fn, ms] of timers) { assert.equal(ms, 1800); timers.delete(fn); fn() }
  }
  stage.fire('pointerenter')
  return { ctx, document, stage, panel, input, requests, grants, aura, elapse }
}

test('T: hover never requests focus, click waits for native focus and keeps the typing panel visible', async () => {
  const c = chat()
  assert.equal(c.panel.hidden, false)
  assert.deepEqual(c.requests, [])
  const click = c.input.fire('pointerdown')
  assert.equal(c.document.activeElement, null)
  assert.deepEqual(c.requests, [true])
  c.grants[0](true)
  await click
  assert.equal(c.document.activeElement, c.input)
  c.aura.lost()
  c.elapse()
  assert.equal(c.panel.hidden, false)
  assert.deepEqual(c.requests, [true])
})

test('T: denied or stale activation cannot steal focus from a later action, owner or hover session', async () => {
  for (const reason of ['denied', 'hidden', 'reopened', 'other-control', 'other-screen', 'other-role', 'hot-lost', 'blur']) {
    const c = chat()
    const click = c.input.fire('pointerdown')
    if (reason === 'hidden') c.panel.hidden = true
    if (reason === 'reopened') { c.aura.lost(); c.elapse(); c.stage.fire('pointerenter') }
    if (reason === 'other-control') c.document.fire('pointerdown', { target: target() })
    if (reason === 'other-screen') c.ctx.petHosted = false
    if (reason === 'other-role') c.ctx.postureCharacter = 'b'
    if (reason === 'hot-lost') c.aura.lost()
    if (reason === 'blur') c.ctx.window.fire('blur')
    c.grants[0](reason !== 'denied')
    await click
    assert.equal(c.document.activeElement, null, reason)
  }
})

test('T: either side can enter the chat gap without starting a hide timer, leaving it still closes the panel', () => {
  const c = chat()
  for (const el of [c.stage, c.panel]) {
    el.fire('pointerleave', { clientX: 100, clientY: 524 })
    c.elapse()
    assert.equal(c.panel.hidden, false)
  }
  c.aura.lost()
  c.elapse()
  assert.equal(c.panel.hidden, true)
  c.stage.fire('pointerenter')
  c.stage.fire('pointerleave', { clientX: 80, clientY: 524 })
  c.elapse()
  assert.equal(c.panel.hidden, true)
})

function drag () {
  const calls = []
  const stage = { ...target(), setPointerCapture () {} }
  const window = { ...target(), RyzaTouchGesture: gesture, dispatchEvent () {},
    aura: { petDragStart: () => calls.push('drag'), petDragEnd: () => calls.push('drop') } }
  const ctx = vm.createContext({
    window, $: () => stage, petGlobal: { x: 15, y: 15 }, applyGlobalPos () {}, Event, clearTimeout,
    onTapHook: () => calls.push('tap'), vrmTapHit: () => calls.push('vrm'),
    spineVideoLoadGeneration: 1, spineRuntime: null, spineAnimCtx: null, spineTalkStop () {}, blinkSkelGen: 1, stopBlinkScheduler () {}
  })
  vm.runInContext(part('function disposeSpine () {', '/* WebGL') + part('function setupDrag () {', '/* ---------------- 启动 & 刷新') + '\nsetupDrag()', ctx)
  return { ctx, calls, fire (type, button = 0, clientX = 15) {
    const receiver = ['pointerdown', 'pointermove'].includes(type) ? stage : window
    receiver.fire(type, { button, clientX, clientY: 15, pointerId: 1, preventDefault () {} })
  } }
}

test('T: secondary button does not arm gestures; primary tap → drag → cancel → tap stays independent', () => {
  const { fire, calls } = drag()
  fire('pointerdown', 2); fire('pointerup', 2)
  fire('pointerdown', 2); fire('pointermove', 2, 55); fire('pointerup', 2)
  assert.deepEqual(calls, [])
  fire('pointerdown'); fire('pointerup')
  fire('pointerdown'); fire('pointermove', 0, 35); fire('pointerup')
  fire('pointerdown'); fire('pointercancel'); fire('pointerup')
  fire('pointerdown'); fire('pointerup')
  assert.deepEqual(calls, ['tap', 'drag', 'drop', 'tap'])
})

test('T: disposing the skeleton clears its hook and an old pending pointerup cannot tap a replacement', () => {
  const { ctx, fire, calls } = drag()
  fire('pointerdown')
  ctx.disposeSpine()
  assert.equal(ctx.onTapHook, null)
  ctx.onTapHook = () => calls.push('new')
  fire('pointerup')
  assert.deepEqual(calls, [])
  fire('pointerdown'); fire('pointerup')
  assert.deepEqual(calls, ['new'])
})
