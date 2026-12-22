'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const { createInferBus, singleton: bus } = require('../src/main/companion/inferBus')
const identity = require('../src/main/windowIdentity')

const mainSrc = fs.readFileSync(path.join(__dirname, '../src/main/main.js'), 'utf8')
const overlayAppSrc = fs.readFileSync(path.join(__dirname, '../src/renderer/overlay/app.js'), 'utf8')
const overlayPetSrc = fs.readFileSync(path.join(__dirname, '../src/renderer/overlay/pet.js'), 'utf8')
const companionIdxSrc = fs.readFileSync(path.join(__dirname, '../src/main/companion/index.js'), 'utf8')
const companionAppSrc = fs.readFileSync(path.join(__dirname, '../src/renderer/companion/app.js'), 'utf8')
const assistantIdxSrc = fs.readFileSync(path.join(__dirname, '../src/main/assistant/index.js'), 'utf8')

function sliceBetween (src, from, until) {
  const a = src.indexOf(from)
  assert.ok(a >= 0, 'missing start anchor: ' + from)
  const b = src.indexOf(until, a + from.length)
  assert.ok(b > a, 'missing end anchor: ' + until)
  return src.slice(a, b)
}

test('T2-S1: fullscreen hide -> cursor sweep while hidden -> restore -> stage & chat hit-test + chat-focus sync', () => {
  const baseline = mainSrc.match(/function overlayBaseline \(win\) \{[\s\S]*?\n\}/)?.[0]
  const hit = mainSrc.match(/function hitHotRects \(rects, lx, ly\) \{[\s\S]*?\n\}/)?.[0]
  const hideFn = mainSrc.match(/function hideOverlayWindow \(key, w\) \{[\s\S]*?\n\}/)?.[0]
  const syncHitFn = mainSrc.match(/function syncOverlayHitNow \(key, w\) \{[\s\S]*?\n\}/)?.[0]
  const restoreFn = mainSrc.match(/function restoreOverlayWindow \(key, w, opts = \{\}\) \{[\s\S]*?\n\}/)?.[0]
  const syncFsFn = mainSrc.match(/function syncOverlaysFullscreen \(isFull[^)]*\) \{[\s\S]*?\n\}/)?.[0]
  const toggleFn = mainSrc.match(/function toggleOverlays \(\) \{[\s\S]*?\n\}/)?.[0]
  const showIfHiddenFn = mainSrc.match(/function showOverlaysIfHidden \(\) \{[\s\S]*?\n\}/)?.[0]
  const chatFocusFn = mainSrc.match(/ipcMain\.handle\('pet:chat-focus',[\s\S]*?\n  \}\)/)?.[0]
  const hotRectsFn = mainSrc.match(/ipcMain\.on\('overlay:hot-rects',[\s\S]*?\n\}\)/)?.[0]
  const ignoreMouseFn = mainSrc.match(/ipcMain\.on\('overlay:ignore-mouse',[\s\S]*?\n\}\)/)?.[0]
  const pollFn = mainSrc.match(/const hotZoneByWin = new WeakMap\(\)[\s\S]*?\n    \}, 80\)/)?.[0]

  assert.ok(baseline && hit && hideFn && syncHitFn && restoreFn && syncFsFn && toggleFn && showIfHiddenFn && chatFocusFn && hotRectsFn && ignoreMouseFn && pollFn)

  const key = 'primary'
  let visible = true
  let focusable = false
  let focused = false
  let ignoreMouse = true
  const nativeCalls = []
  const sentEvents = []
  const petEvents = []
  let petVis = true
  let cursor = { x: 200, y: 300 }

  const win = {
    webContents: { id: 1, send: (ch, data) => sentEvents.push({ ch, data }) },
    isDestroyed: () => false,
    isVisible: () => visible,
    isFocused: () => focused,
    getBounds: () => ({ x: 0, y: 0, width: 1920, height: 1080 }),
    setBounds: () => {},
    hide () { visible = false; focused = false; nativeCalls.push(['hide']) },
    showInactive () { visible = true; nativeCalls.push(['showInactive']) },
    setFocusable (on) { focusable = !!on; nativeCalls.push(['setFocusable', !!on]) },
    focus () { focused = true; nativeCalls.push(['focus']) },
    setIgnoreMouseEvents (on) { ignoreMouse = !!on; nativeCalls.push(['setIgnoreMouseEvents', !!on]) }
  }

  let tick = null
  let onHotRects = null
  let onIgnoreMouse = null
  let onChatFocus = null
  const fakeTimers = new Map()
  let nextTimer = 0
  const overlayWins = new Map([[key, win]])
  const overlayInteractive = new Map()
  const overlayFocusHold = new Map()
  const hotRectsByWin = new Map()
  const fsHidden = new Set()

  const fakePet = {
    isVisible: () => petVis,
    setSuspended (on) { petEvents.push(['setSuspended', !!on]); if (on) petVis = false; else petVis = true },
    ensureVisible (opts) { petEvents.push(['ensureVisible', opts]); petVis = true },
    pushTo (w) { petEvents.push(['pushTo', w === win]) }
  }

  const ctx = vm.createContext({
    CAPTURE: false,
    cuaParked: false,
    userHidesOverlays: false,
    isPetDragging: () => false,
    petFullscreenHideOn: () => true,
    overlayWins,
    winKey: new Map([[1, key]]),
    overlayInteractive,
    overlayFocusHold,
    hotRectsByWin,
    fsHidden,
    displayKey: () => key,
    screen: {
      getCursorScreenPoint: () => cursor,
      getAllDisplays: () => [{ id: 1, bounds: { x: 0, y: 0, width: 1920, height: 1080 } }]
    },
    store: { get: () => ({ global: { alwaysOnTop: true } }) },
    BrowserWindow: { fromWebContents: (wc) => (wc === win.webContents ? win : null) },
    ipcMain: {
      on: (ch, fn) => {
        if (ch === 'overlay:hot-rects') onHotRects = fn
        if (ch === 'overlay:ignore-mouse') onIgnoreMouse = fn
      },
      handle: (ch, fn) => { if (ch === 'pet:chat-focus') onChatFocus = fn }
    },
    setInterval: (fn, ms) => { if (ms === 80) tick = fn },
    setTimeout: (fn, ms) => { const id = ++nextTimer; fakeTimers.set(id, { fn, ms }); return id },
    clearTimeout: (id) => fakeTimers.delete(id),
    applyTopLevel: () => nativeCalls.push(['applyTopLevel']),
    raiseOverlays: (force) => nativeCalls.push(['raiseOverlays', !!force]),
    refreshTrayMenu: () => nativeCalls.push(['refreshTrayMenu']),
    log: () => {},
    require: (id) => {
      if (id === './companion/pet') return fakePet
      throw new Error('unexpected require: ' + id)
    }
  })

  vm.runInContext([baseline, hit, hideFn, syncHitFn, restoreFn, syncFsFn, toggleFn, showIfHiddenFn, chatFocusFn, hotRectsFn, ignoreMouseFn, pollFn].join('\n'), ctx)

  const stageRect = { x: 100, y: 100, width: 300, height: 520, pixel: false, zone: 'petStage' }
  const chatRect = { x: 120, y: 628, width: 280, height: 64, pixel: false, zone: 'petChat' }
  onHotRects({ sender: win.webContents }, [stageRect, chatRect])
  tick()
  assert.equal(overlayInteractive.get(key), true)
  assert.equal(ignoreMouse, false)

  // Enter fullscreen game -> overlay hides and clears dirty interactive cache
  nativeCalls.length = 0
  sentEvents.length = 0
  ctx.syncOverlaysFullscreen(true)
  assert.equal(visible, false)
  assert.equal(overlayInteractive.get(key), false)
  assert.equal(focusable, false)

  // While hidden, cursor sweeps over old stage & chat coords: poll must NOT toggle ignoreMouse or raiseOverlays
  nativeCalls.length = 0
  cursor = { x: 200, y: 300 }
  tick()
  cursor = { x: 200, y: 650 }
  tick()
  assert.equal(nativeCalls.filter(c => c[0] === 'setIgnoreMouseEvents' || c[0] === 'raiseOverlays').length, 0)
  assert.equal(overlayInteractive.get(key), false)

  // Exit fullscreen while cursor is STILL over #petChat -> restore must immediately enable interaction
  nativeCalls.length = 0
  sentEvents.length = 0
  ctx.syncOverlaysFullscreen(false)
  assert.equal(visible, true)
  assert.ok(sentEvents.some(e => e.ch === 'overlay:restored'), 'renderer notified to force hot-rects recompute')
  assert.equal(overlayInteractive.get(key), true)
  assert.equal(ignoreMouse, false)

  // Move cursor outside -> click-through restored
  cursor = { x: 900, y: 900 }
  tick()
  assert.equal(overlayInteractive.get(key), false)
  assert.equal(ignoreMouse, true)

  // Hotkey open-input focuses #petChat while cursor is outside. Keep the
  // window mouse-receiving so the next click cannot pass through to the desk.
  assert.equal(onChatFocus({ sender: win.webContents }, true, true), true)
  assert.equal(focusable, true)
  assert.equal(focused, true)
  assert.equal(overlayInteractive.get(key), true)
  assert.equal(ignoreMouse, false)
  assert.ok(overlayFocusHold.get(key))

  // Moving into a reported hot rect ends the bounded lease and enables clicks.
  cursor = { x: 220, y: 650 }
  tick()
  assert.equal(overlayInteractive.get(key), true)
  assert.equal(ignoreMouse, false)
  assert.equal(overlayFocusHold.has(key), false)

  // The lease does not keep capturing the full screen after the cursor leaves.
  cursor = { x: 900, y: 900 }
  tick()
  assert.equal(overlayInteractive.get(key), false)
  assert.equal(ignoreMouse, true)

  // If the pointer never reaches an overlay hotspot, the lease expires cleanly.
  assert.equal(onChatFocus({ sender: win.webContents }, true, true), true)
  const lease = overlayFocusHold.get(key)
  assert.ok(lease)
  assert.equal(fakeTimers.get(lease).ms, 4000)
  fakeTimers.get(lease).fn()
  fakeTimers.delete(lease)
  assert.equal(overlayFocusHold.has(key), false)
  assert.equal(overlayInteractive.get(key), false)
  assert.equal(ignoreMouse, true)

  // A real pointerdown inside the chat uses hot-rect focus without another lease.
  cursor = { x: 220, y: 650 }
  assert.equal(onChatFocus({ sender: win.webContents }, true, false), true)
  assert.equal(overlayInteractive.get(key), true)
  assert.equal(ignoreMouse, false)
  assert.equal(overlayFocusHold.has(key), false)

  // First hot-rect report after renderer restore immediately resamples the cursor.
  hotRectsByWin.delete(key)
  onHotRects({ sender: win.webContents }, [stageRect, chatRect])
  assert.equal(overlayInteractive.get(key), true)
  assert.equal(ignoreMouse, false)
  onIgnoreMouse({ sender: win.webContents }, true)
  assert.equal(overlayInteractive.get(key), true)
  assert.equal(ignoreMouse, false)

  // Closing #petChat calls pet:chat-focus(false) while cursor outside -> stays click-through and synced
  cursor = { x: 900, y: 900 }
  hotRectsByWin.delete(key)
  assert.equal(onChatFocus({ sender: win.webContents }, false), true)
  assert.equal(focusable, false)
  assert.equal(overlayInteractive.get(key), false)
  assert.equal(ignoreMouse, true)
  assert.equal(overlayFocusHold.has(key), false)
  onHotRects({ sender: win.webContents }, [stageRect, chatRect])
  tick()

  // Right-click pet:hide leaves window visible but petVis=false -> toggleOverlays restores pet visibility too
  petVis = false
  petEvents.length = 0
  ctx.toggleOverlays()
  assert.equal(petVis, true)
  assert.ok(petEvents.some(e => e[0] === 'ensureVisible'))

  // Manual hide via toggleOverlays -> showOverlaysIfHidden restores window + pet + interactive hit
  ctx.toggleOverlays()
  assert.equal(visible, false)
  cursor = { x: 200, y: 300 }
  ctx.showOverlaysIfHidden()
  assert.equal(visible, true)
  assert.equal(overlayInteractive.get(key), true)
  assert.equal(ignoreMouse, false)
})

test('T2-S1: showSpine single-flight prevents concurrent double-fire dispose race and stale load self-aborts', async () => {
  const disposeCode = sliceBetween(overlayPetSrc, 'let spineLoading = null', '/* WebGL 上下文丢失自愈')
  const showSpineCode = sliceBetween(overlayPetSrc, 'async function showSpine (v) {', '/* ---------------- 3D（VRM')

  let resolveFirstFetch
  let fetchCount = 0
  let disposeCount = 0
  let runtimeBuildCount = 0
  const tapReports = []

  const canvas = {
    width: 300,
    height: 520,
    clientWidth: 300,
    clientHeight: 520,
    style: {},
    parentElement: { clientHeight: 520, style: {} },
    getBoundingClientRect: () => ({ left: 100, top: 200, width: 300, height: 520 }),
    getContext: () => ({
      clearRect () {},
      save () {},
      restore () {},
      translate () {},
      scale () {},
      drawImage () {}
    })
  }

  class Vec2 {
    constructor (x = 0, y = 0) { this.x = x; this.y = y }
    set (x, y) { this.x = x; this.y = y }
  }
  class FakeAssetManager {
    constructor () { this.downloader = { rawDataUris: {} }; this.errors = {} }
    loadTextureAtlas () {}
    loadText () {}
    loadBinary () {}
    isLoadingComplete () { return true }
    require () { return {} }
  }
  class FakeSkeleton {
    constructor (data) { this.data = data; this.bones = []; this.slots = [] }
    setSkin () {}
    updateWorldTransform () {}
    getBounds (off, size) { off.x = -100; off.y = 0; size.x = 200; size.y = 400 }
  }
  class FakeAnimState {
    constructor () { this.data = {}; this.tracks = [] }
    setAnimation () {}
    update () {}
    apply () {}
  }
  class FakeRenderer {
    constructor () { runtimeBuildCount++ }
    draw () {}
  }

  const fakeSpine = {
    Vector2: Vec2,
    Physics: { none: 0, update: 1 },
    AssetManager: FakeAssetManager,
    AtlasAttachmentLoader: function () {},
    SkeletonJson: function () { return { readSkeletonData: () => ({ width: 200, height: 400, skins: [], animations: [{ name: 'motion_A_001_idle' }] }) } },
    SkeletonBinary: function () { return { readSkeletonData: () => ({ width: 200, height: 400, skins: [], animations: [{ name: 'motion_A_001_idle' }] }) } },
    Skeleton: FakeSkeleton,
    AnimationStateData: function () {},
    AnimationState: FakeAnimState,
    SkeletonRenderer: FakeRenderer
  }

  const ctx = vm.createContext({
    console: { warn () {}, error () {}, log () {} },
    setTimeout,
    clearTimeout,
    setInterval: () => 1,
    clearInterval: () => {},
    performance: { now: () => Date.now() },
    document: { hidden: false, baseURI: 'file:///test/' },
    window: {
      devicePixelRatio: 1,
      AuraLibs: { SPINE: fakeSpine, AuraSpine: { '4.2': fakeSpine } }, // no AuraSpineGL -> exercises 2D Canvas fallback too!
      SPINE_RUNTIME_COMPAT: { resetSetupPoseSlots () {}, currentTrack: () => null },
      SpinePosture: { create: () => ({ enter () {}, exit () {}, dispose () {}, snapshot: () => ({}) }) },
      RyzaSpineParts: {
        deriveRegions: () => [{ part: 'head', side: 'center', label: '头', source: 'mesh', kind: 'mesh' }],
        hitTest: (_regions, wx, wy) => (Math.abs(wx) < 120 && wy > -50 && wy < 450 ? { part: 'head', side: 'center', label: '头', source: 'mesh', kind: 'mesh' } : null)
      },
      RyzaTouchReactions: { resolve: () => ({ kind: 'anim', name: 'motion_touch_head', why: 'match' }) },
      aura: {
        petTap: (payload) => tapReports.push(payload)
      }
    },
    $: (id) => (id === 'petSpineCanvas' ? canvas : { hidden: false }),
    basename: (s) => String(s).split('/').pop(),
    assetUrl: async (p) => 'aura://local/' + p,
    detectSpineVersion: async (url) => {
      fetchCount++
      if (fetchCount === 1) {
        await new Promise((r) => { resolveFirstFetch = r })
      }
      return '4.2'
    },
    fetch: async () => ({ text: async () => '' }),
    patchSpineSeam: () => {},
    spineSkelFor: (v) => ({ skel: v.spine.skel, atlas: v.spine.atlas, png: v.spine.png, reason: 'same' }),
    spineSkelMode: 'stand',
    pendingSkelMode: null,
    spineRuntime: null,
    spineAnimCtx: null,
    spineVideoLoadGeneration: 0,
    spineLoadGen: 0,
    spineRafStarted: false,
    spineTalkActive: false,
    spineTalkEnv: null,
    spineTalkDynamics: null,
    spineMouthPack: null,
    spineTalkTimer: null,
    blinkSkelGen: 0,
    currentSig: '',
    petHosted: true,
    petSuspendHidden: false,
    crossedLegsWanted: false,
    walkState: { on: false, dir: 1, speed: 0 },
    petFps: 30,
    petBusy: () => false,
    TRACE: () => false,
    isCanvasFlippedX: (el) => /scaleX\(\s*-1\s*\)/.test(String(el.style.transform || '')),
    resetPendingTouch: () => {},
    spineTalkStop: () => {},
    stopBlinkScheduler: () => {},
    startBlinkScheduler: () => {},
    scheduleIdleRotate: () => {},
    playTouchMotion: () => null,
    legacyKeyOf: (p) => p,
    speakTouch: () => {},
    hitDebug: false,
    lastHitFx: null,
    onTapHook: null
  })

  vm.runInContext(disposeCode + '\nconst __origDispose = disposeSpine; disposeSpine = () => { __disposeHook(); return __origDispose() }\n' + showSpineCode, ctx)
  ctx.__disposeHook = () => { disposeCount++ }

  const visualA = { mode: 'spine', spine: { atlas: 'a.atlas', skel: 'a.skel', png: 'a.png' } }
  const p1 = ctx.showSpine(visualA)
  await new Promise((r) => setImmediate(r))
  // Second concurrent call for the SAME sig must join single-flight and NOT dispose or re-fetch
  const p2 = ctx.showSpine(visualA)
  resolveFirstFetch()
  await Promise.all([p1, p2])

  assert.equal(fetchCount, 1, 'same-sig concurrent showSpine only fetches once')
  assert.equal(disposeCount, 1, 'same-sig concurrent showSpine only disposes once')
  assert.ok(ctx.spineRuntime && ctx.spineRuntime.sig.includes('a.skel'), 'spineRuntime created')
  assert.equal(typeof ctx.onTapHook, 'function', 'Canvas fallback binds onTapHook')

  // Verify Canvas fallback tap projection & petTap report (unflipped & flipped)
  ctx.onTapHook(250, 450)
  assert.equal(tapReports.length, 1)
  assert.equal(tapReports[0].part, 'head')

  canvas.style.transform = 'scaleX(-1)'
  ctx.onTapHook(250, 450)
  assert.equal(tapReports.length, 2)
  assert.equal(tapReports[1].part, 'head')

  // Verify stale load self-aborts when superseded by a different sig
  let releaseOld
  ctx.detectSpineVersion = async (url) => {
    if (url.includes('old.skel')) {
      await new Promise((r) => { releaseOld = r })
    }
    return '4.2'
  }
  const pOld = ctx.showSpine({ mode: 'spine', spine: { atlas: 'old.atlas', skel: 'old.skel' } })
  await new Promise((r) => setImmediate(r))
  const pNew = ctx.showSpine({ mode: 'spine', spine: { atlas: 'new.atlas', skel: 'new.skel' } })
  await pNew
  assert.ok(ctx.spineRuntime.sig.includes('new.skel'))
  const newHook = ctx.onTapHook
  releaseOld()
  await pOld
  assert.ok(ctx.spineRuntime.sig.includes('new.skel'), 'stale load must not overwrite newer spineRuntime')
  assert.equal(ctx.onTapHook, newHook, 'stale load must not overwrite newer onTapHook')
})

test('T2-S1: overlay pet.js send() and companion app.js sendText() immediately unlock on { ok: false }', async () => {
  // 1) overlay/pet.js send()
  const setupChatHead = sliceBetween(overlayPetSrc, 'function setupChat () {', '  /* ---- 助手核心联动')
  const statuses = []
  let sentCount = 0
  const input = { value: 'hello', style: {}, isConnected: true, addEventListener () {}, focus () {}, blur () {} }
  const sendBtnHandlers = {}
  const sendBtn = { addEventListener (ev, fn) { sendBtnHandlers[ev] = fn } }
  const nodes = {
    petStage: { addEventListener () {}, hidden: false },
    petChat: { addEventListener () {}, hidden: false },
    petChatInput: input,
    petSendBtn: sendBtn,
    petManageBtn: { addEventListener () {} },
    petMic: { classList: { contains: () => false } }
  }
  const petCtx = vm.createContext({
    window: {
      addEventListener () {},
      aura: {
        petChatSend: async () => { sentCount++; return { ok: false, silent: true, error: '游戏中已暂停模型调用' } },
        petChatFocus: async () => true,
        petRoamHold () {},
        onHotLost () {}
      }
    },
    document: { addEventListener () {}, activeElement: null },
    $: (id) => nodes[id],
    hostHooks: [],
    petInputBubble: true,
    petHosted: true,
    petSuspendHidden: false,
    postureCharacter: 'a',
    generating: false,
    cancelSpeechPlayback () {},
    statusSet: (k, msg) => statuses.push([k, msg]),
    statusClear: () => statuses.push(['clear']),
    requestAnimationFrame () {},
    setTimeout: () => 1,
    clearTimeout () {}
  })
  vm.runInContext(setupChatHead + '\n}\nsetupChat()', petCtx)
  await sendBtnHandlers.click()
  assert.equal(petCtx.generating, false, 'overlay #petChat unlocks generating on { ok: false }')
  assert.equal(sentCount, 1)
  assert.equal(statuses[0][1], '游戏中已暂停模型调用')

  // Second send after rejection must NOT be blocked
  input.value = 'second try'
  await sendBtnHandlers.click()
  assert.equal(sentCount, 2)
  assert.equal(petCtx.generating, false)

  // 2) companion/app.js sendText()
  const sendTextCode = sliceBetween(companionAppSrc, 'async function sendText () {', "$('btnSend').addEventListener")
  const busyTrace = []
  const msgs = []
  let compSends = 0
  const compInput = { value: 'hi', style: {} }
  const compCtx = vm.createContext({
    $: (id) => (id === 'input' ? compInput : {}),
    generating: false,
    composingAt: 0,
    composingFired: false,
    curAudio: null,
    spineRuntime: null,
    pendingAi: null,
    lastDeltaSeq: null,
    document: { body: { id: '' } },
    window: {},
    localStorage: { removeItem () {} },
    draftKey: () => 'd',
    addMsg: (role, text, cls) => msgs.push({ role, text, cls }),
    setBusy: (b) => { compCtx.generating = !!b; busyTrace.push(!!b) },
    t: (k) => k,
    A: { send: async () => { compSends++; return { ok: false, silent: true, error: '游戏中已暂停模型调用' } } }
  })
  vm.runInContext(sendTextCode, compCtx)
  await compCtx.sendText()
  assert.deepEqual(busyTrace, [true, false], 'companion sendText releases busy lock on { ok: false }')
  assert.equal(compCtx.generating, false)
  assert.ok(msgs.some(m => m.cls === 'syserr' && m.text.includes('游戏中已暂停模型调用')))

  compInput.value = 'try again'
  await compCtx.sendText()
  assert.equal(compSends, 2)
  assert.equal(compCtx.generating, false)
})

test('T2-S1: all dream entry points stay held through the post-game background window', () => {
  const body = sliceBetween(companionIdxSrc, 'async function dreamRun (reason) {', '/** 做梦调度（60s 一看）')
  assert.match(body, /singleton\.isGamePeriod\(\)/)
  assert.doesNotMatch(body, /isGameActiveNow/)
})

test('T2-S1: renderer releases the temporary full-window focus lease outside chat and only open-input requests one', () => {
  assert.match(overlayPetSrc, /let chatFocusWanted = false/)
  assert.match(overlayPetSrc, /if \(!chatFocusWanted\) return/)
  assert.match(overlayPetSrc, /if \(chatFocusWanted && !insidePanel && !insideAsk\) releaseFocusLease\(\)/)
  assert.match(overlayPetSrc, /window\.addEventListener\('blur', \(\) => \{ if \(chatFocusWanted\) releaseFocusLease\(\) \}\)/)
  assert.match(overlayPetSrc, /focusInput\(true, true\)/)
  assert.match(overlayPetSrc, /petChatFocus\(true, firstPointerLease\)/)
  assert.match(overlayPetSrc, /input\.focus\(\)/)
  assert.match(mainSrc, /\}, 4000\)/)
})

test('T2-S1: inactive chat focus never emits false IPC; awaited grant focuses input and visible petAsk keeps its focus', async () => {
  const setupChatHead = sliceBetween(overlayPetSrc, 'function setupChat () {', '  /* ---- 助手核心联动')
  const handlers = { document: {}, window: {}, input: {}, stage: {}, panel: {} }
  const calls = []
  let resolveFocus
  let focusCount = 0
  const input = {
    value: '', style: {}, isConnected: true,
    addEventListener (name, fn) { handlers.input[name] = fn },
    focus () { focusCount++ }, select () {}, blur () {}
  }
  const stage = {
    hidden: false,
    addEventListener (name, fn) { handlers.stage[name] = fn },
    getBoundingClientRect: () => ({ left: 10, top: 10, right: 210, bottom: 410, width: 200, height: 400 })
  }
  const panel = {
    hidden: false, offsetWidth: 300, offsetHeight: 120, style: {},
    contains: target => target === panel || target === input,
    addEventListener (name, fn) { handlers.panel[name] = fn }
  }
  const ask = { hidden: false, contains: target => target === ask || target === askInput }
  const askInput = {}
  const nodes = {
    petStage: stage, petChat: panel, petChatInput: input,
    petBubble: { hidden: true, classList: { remove () {}, add () {} } },
    petMic: { classList: { contains: () => false }, title: '' },
    petSendBtn: { addEventListener () {} },
    petManageBtn: { addEventListener () {} }
  }
  const ctx = vm.createContext({
    window: {
      innerWidth: 1920,
      addEventListener (name, fn) { handlers.window[name] = fn },
      aura: {
        petChatFocus (on, lease) {
          calls.push([on, lease])
          return on ? new Promise(resolve => { resolveFocus = resolve }) : Promise.resolve(true)
        },
        petRoamHold () {}, onHotLost () {}
      }
    },
    document: {
      hidden: false, activeElement: null,
      addEventListener (name, fn) { handlers.document[name] = fn },
      getElementById: id => id === 'petAsk' ? ask : null
    },
    $: id => nodes[id],
    requestAnimationFrame: fn => fn(),
    setTimeout: () => 1, clearTimeout () {},
    hostHooks: [], petInputBubble: true, petHosted: true, petSuspendHidden: false,
    postureCharacter: 'role-a', generating: false,
    statusSet () {}, statusClear () {}, cancelSpeechPlayback () {},
    isQuiet: () => false,
    hitPetChatBridge: () => false
  })
  vm.runInContext(setupChatHead + '\n}\nsetupChat()', ctx)

  handlers.document.pointerdown({ target: stage })
  handlers.document.pointerdown({ target: askInput })
  handlers.window.blur()
  assert.deepEqual(calls, [], 'stage, visible #petAsk and blur with no active lease send no release IPC')

  const pending = handlers.input.pointerdown({ button: 0 })
  assert.equal(focusCount, 0, 'do not focus before the native focus grant resolves')
  assert.deepEqual(calls, [[true, false]])
  resolveFocus(true)
  await pending
  assert.equal(focusCount, 1, 'focus input after petChatFocus(true) is granted')

  handlers.document.pointerdown({ target: askInput })
  assert.deepEqual(calls, [[true, false]], 'visible #petAsk does not release chat focus')
  handlers.window.blur()
  assert.deepEqual(calls, [[true, false], [false, undefined]], 'blur releases an active chat lease')
  handlers.document.pointerdown({ target: stage })
  assert.deepEqual(calls, [[true, false], [false, undefined]], 'outside click after blur does not release again')
  handlers.document.pointerdown({ target: stage })
  handlers.window.blur()
  assert.equal(calls.length, 2, 'repeated outside input cannot release a nonexistent lease')

  const refocus = handlers.input.pointerdown({ button: 0 })
  resolveFocus(true)
  await refocus
  handlers.document.pointerdown({ target: stage })
  assert.deepEqual(calls.slice(-2), [[true, false], [false, undefined]], 'an outside stage click releases one active lease')

  const lateFocus = handlers.input.pointerdown({ button: 0 })
  ctx.hideInputPanel()
  resolveFocus(true)
  await lateFocus
  assert.equal(focusCount, 2, 'late native grant cannot refocus a hidden input')
  assert.deepEqual(calls.slice(-2), [[true, false], [false, undefined]], 'hide releases an outstanding native focus request')
})

test('T2-S1: ASR queue rechecks active-game gate after an in-flight transcription resolves', () => {
  const body = sliceBetween(companionIdxSrc, 'async function transcribeForIpc (base64, mime, pcmB64, via) {', 'function registerIpc ()')
  const awaited = body.indexOf('await transcribeQueued(base64, mime, pcmB64, via)')
  const recheck = body.indexOf("singleton.isGameActiveNow() && /^local-whisper/", awaited)
  const returnResult = body.indexOf('return r', awaited)
  assert.ok(awaited >= 0 && recheck > awaited && returnResult > recheck)
})

test('T2-S1: game exit inside 10-min sticky hold keeps background paused but immediately allows foreground chat & voice', async (t) => {
  const listeners = new Set()
  const state = { fg: { name: 'code', pid: 0 }, manual: false, by: '', full: false }
  const alivePids = new Set([42424])
  bus._reset()
  t.after(() => bus._reset())

  const fullscreen = {
    foreground: () => state.fg,
    isFull: () => state.full,
    onSample (cb) { listeners.add(cb); return () => listeners.delete(cb) }
  }
  const inputSource = {
    singleton: { snapshot: () => ({ humanSeq: 1 }), on: () => () => {} }
  }
  const modules = {
    '../fullscreen': fullscreen,
    '../gameMode': { state: () => ({ on: state.manual, by: state.by }) },
    '../windowIdentity': identity,
    '../launcher': { cards: () => [] },
    './inferBus': { singleton: bus }
  }
  const env = {
    process: {
      kill (pid, sig) {
        assert.equal(sig, 0)
        if (!alivePids.has(pid)) {
          const e = new Error('ESRCH')
          e.code = 'ESRCH'
          throw e
        }
      }
    },
    inputSource,
    talkResources: { suspend () {} },
    cancelSpeech () {},
    blankInst: null,
    stageInst: { invalidate () {} },
    autonomyInst: null,
    store: { get: () => ({ global: { companion: {} } }) },
    require: (n) => modules[n]
  }
  const stop = vm.runInNewContext(
    sliceBetween(companionIdxSrc, 'function gameExeSet ()', 'function startAutonomy ()') + '\nstartGameGate(); stopGameGate',
    env
  )
  t.after(() => stop())

  const emitFg = (fg, full) => {
    state.fg = fg
    state.full = full
    for (const fn of listeners) fn(fg, full)
  }

  // 1) Game enters foreground (with PID 42424)
  emitFg({ name: 'starrail', pid: 42424 }, true)
  state.manual = true
  state.by = 'auto:starrail'
  assert.equal(bus.isGamePeriod(), true)
  assert.equal(bus.isGameActiveNow(), true)
  await assert.rejects(() => bus.guard(async () => 'fg', { background: false }), /game-yield/)
  await assert.rejects(() => bus.guard(async () => 'bg', { background: true }), /game-yield/)

  // 2) User alt-tabs to desktop while game process 42424 is STILL alive -> still active
  emitFg({ name: 'code', pid: 100 }, false)
  assert.equal(bus.isGamePeriod(), true)
  assert.equal(bus.isGameActiveNow(), true)

  // 3) Game process 42424 EXITS (still within 10-min sticky hold & gameAuto 3-min grace!)
  alivePids.delete(42424)
  assert.equal(bus.isGamePeriod(), true, 'background 10-min sticky hold stays active')
  assert.equal(bus.isGameActiveNow(), false, 'foreground active game check immediately clears once process exits')

  // Background work is still blocked; foreground chat & TTS/ASR are immediately allowed!
  await assert.rejects(() => bus.guard(async () => 'bg', { background: true }), /game-yield/)
  assert.equal(await bus.guard(async () => 'fg-ok', { background: false }), 'fg-ok')

  // Verify assistant/index.js handleSend uses isGameActiveNow() rather than isGamePeriod()
  const handleSendHead = sliceBetween(assistantIdxSrc, 'async function handleSend (', 'if (!ready) return')
  assert.match(handleSendHead, /bus\.isGameActiveNow\(\)/)
  assert.doesNotMatch(handleSendHead, /bus\.isGamePeriod\(\)/)
})
