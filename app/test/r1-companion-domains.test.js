'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const presenceMod = require('../src/main/companion/presence')
const contactSessionMod = require('../src/main/companion/contactSession')
const activeCompanionship = require('../src/main/companion/activeCompanionship')
const { createPresenceGate } = require('../src/main/companion/presenceGate')

test('R1-1: presenceGate 导入无副作用，睡眠门禁与用户回归判定与权威 owner 一致', () => {
  let sleeping = true
  let idleSec = 600
  let snapshot = { available: true, humanIdleMs: 600000 }
  let nudgeRec = { workspace: 'ws-a', sleepArmed: 1, sleepEvent: { at: Date.now() - 1000 } }
  let presenceCalls = 0
  const spyPresence = {
    createPresence: (opts) => {
      presenceCalls++
      return presenceMod.createPresence(opts)
    }
  }
  const gate = createPresenceGate({
    presence: spyPresence,
    inputSource: { singleton: { snapshot: () => snapshot }, idleSec: () => idleSec },
    activeCompanionship,
    contactSessionMod,
    sleepQuietNow: () => sleeping,
    getNudgeRec: () => nudgeRec,
    cfg: () => ({}),
    study: { active: () => false },
    getStudySess: () => null,
    inner: { hushAllows: () => true },
    chatBusy: () => false,
    isGameHeavyNow: () => false,
    getPetBridge: () => ({ voiceStats: () => ({ lastSpeakSeq: 0 }), voiceOutcome: () => ({ status: 'idle' }), speaking: () => false }),
    getPowerMonitor: () => ({ getSystemIdleState: () => 'active' }),
    getInUse: () => ({ now: () => false }),
    log: () => { }
  })
  assert.equal(presenceCalls, 0, '创建后按需才初始化 presence 单例')

  // 用户声明睡眠 → 门禁放行=false
  const gSleep = gate.activeExpressionGate()
  assert.equal(gSleep.ok, false)
  assert.equal(gSleep.why, 'user-sleep')
  assert.equal(gate.userAwakeNow(), false)
  assert.equal(presenceCalls, 1)

  // 用户明确宣布回来（且输入活跃）→ 门禁恢复
  sleeping = false
  idleSec = 0
  const now = Date.now()
  snapshot = { available: true, humanIdleMs: 0 }
  nudgeRec = { workspace: 'ws-a', sleepArmed: 0 }
  gate.getPresence().noteUserMessage('我回来了')
  assert.equal(gate.presenceState(), 'here')
  assert.equal(gate.userAwakeNow(), true)

  // 切角色 resetContactSession 安全可调用
  gate.resetContactSession()
})

test('R1-2: studyCoordinator 开始/停止与取消仅执行一次并保持端口先后顺序', async () => {
  const studyMod = require('../src/main/companion/study')
  const { createStudyCoordinator } = require('../src/main/companion/studyCoordinator')
  const events = []
  let sess = null
  let watchSt = null
  const coord = createStudyCoordinator({
    study: studyMod,
    studyWatch: { normGoal: s => String(s || '').trim(), levelOf: () => 'calm', sulking: () => false, report: () => '' },
    cfg: () => ({ apiBaseUrl: 'http://127.0.0.1:11434/v1', apiModel: 'qwen', studyOn: true }),
    patchCfg: (p) => events.push(['patchCfg', p]),
    getStudySess: () => sess,
    setStudySess: (s) => { sess = s; events.push(['setStudySess', !!s?.on]) },
    getWatchSt: () => watchSt,
    startStudyTimer: () => events.push(['startStudyTimer']),
    stopStudyTimer: () => events.push(['stopStudyTimer']),
    watchBegin: (o) => { watchSt = { on: true, ...o }; events.push(['watchBegin']) },
    watchEnd: (silent, o) => { watchSt = { on: false }; events.push(['watchEnd', !!silent, !!(o && o.quiet)]) },
    watchOnce: async () => null,
    studyTrayPoke: () => events.push(['studyTrayPoke']),
    studySpeak: async (kind) => events.push(['studySpeak', kind]),
    studyEndMemory: () => events.push(['studyEndMemory']),
    ledgerSummary: () => ({}),
    log: () => { }
  })

  const r1 = await coord.start({ goal: '写测试' })
  assert.equal(r1.ok, true)
  const rDup = await coord.start({ goal: '写测试' })
  assert.equal(rDup.ok, false)
  assert.equal(rDup.reason, 'already')

  const rStop = await coord.stop(false)
  assert.equal(rStop.ok, true)
  // 再次 stop 只会返回 not-active，不重复触发 stopStudyTimer / studyEndMemory / studySpeak
  const rStopDup = await coord.stop(false)
  assert.equal(rStopDup.ok, false)
  assert.equal(rStopDup.reason, 'not-active')

  assert.equal(events.filter(e => e[0] === 'startStudyTimer').length, 1)
  assert.equal(events.filter(e => e[0] === 'stopStudyTimer').length, 1)
  assert.equal(events.filter(e => e[0] === 'studyEndMemory').length, 1)
  assert.deepEqual(events.map(e => e[0]), [
    'patchCfg', 'setStudySess', 'startStudyTimer', 'watchBegin', 'studyTrayPoke', 'studySpeak',
    'setStudySess', 'stopStudyTimer', 'watchEnd', 'studyTrayPoke', 'studyEndMemory', 'studySpeak'
  ])
})

test('R1-3: speechOrchestrator 切角取消与迟到回调不复活（复用 speechSession / ttsTiming）', async () => {
  const speechSessionMod = require('../src/main/companion/speechSession')
  const ttsTiming = require('../src/main/companion/ttsTiming')
  const { createSpeechOrchestrator } = require('../src/main/companion/speechOrchestrator')
  let curRole = 'role-a'
  let capturedScopeValid = null
  const broadcasts = []
  const localCancels = []
  let resolveSynth
  const synthPromise = new Promise(r => { resolveSynth = r })
  const orch = createSpeechOrchestrator({
    ipcMain: null,
    cfg: () => ({ ttsMode: 'api', ttsProvider: 'gptsovits', ttsLocalPreferred: true, replyLang: 'zh' }),
    character: { get: () => ({ id: curRole, voice: {} }), list: () => [] },
    curRoleId: () => curRole,
    getCurWsDir: () => '/ws/' + curRole,
    tts: {
      speak: async ({ signal }) => {
        const res = await synthPromise
        return res
      }
    },
    ttsLocal: { cancelPending: r => localCancels.push(r), synthesizeSovits: async () => ({}), synthesize: async () => ({}) },
    ttsTiming,
    speechSessionMod,
    resolveTtsRoute: () => ({ provider: 'gptsovits', baseUrl: 'http://127.0.0.1:9880', refAudio: 'r.wav', textLang: 'zh', localPreferred: true }),
    cardVoiceParams: () => ({}),
    spokenOnly: t => t,
    subtitleFor: async () => '',
    translateLine: async () => '',
    langMismatch: () => false,
    getInferBus: () => ({ run: (_k, fn) => fn() }),
    getNarrationPreparation: () => null,
    getPetBridge: () => ({ trustedDeliverySender: () => false }),
    bcast: (ch, payload) => broadcasts.push({ ch, payload }),
    log: () => { }
  })

  const pending = orch.speakWithCurrentConfig('正在合成一句话', { senderId: 1, requestId: 'req-r1-3' })
  assert.equal(orch.cancelSpeech('role-switched'), true)
  assert.ok(localCancels.includes('role-switched'))
  assert.ok(broadcasts.some(b => b.ch === 'companion:speech-cancel'))
  assert.equal(ttsTiming.summary('req-r1-3').outcome, 'cancelled')

  curRole = 'role-b'
  resolveSynth({ url: 'file:///late.wav', env: null, speed: 1 })
  const res = await pending
  assert.equal(res.ok, false)
  assert.equal(res.stale, true)
  assert.equal(ttsTiming.summary('req-r1-3').outcome, 'cancelled')
  void capturedScopeValid
})

test('R1-4: ipcRegister 幂等防重复注册、支持清理注销、preload 通道全覆盖', async () => {
  const { createIpcRegistrar } = require('../src/main/companion/ipcRegister')
  const handles = new Map()
  const listeners = new Map()
  const fakeIpc = {
    handle (ch, fn) {
      if (handles.has(ch)) throw new Error('duplicate handler: ' + ch)
      handles.set(ch, fn)
    },
    on (ch, fn) { listeners.set(ch, fn) },
    removeHandler (ch) { handles.delete(ch) },
    removeListener (ch) { listeners.delete(ch) }
  }
  const registrar = createIpcRegistrar({
    ipcMain: fakeIpc,
    watchAndPet: {
      getWatch: () => ({ status: () => ({}), patch: () => ({}) }),
      updateAnimCache: () => { },
      markAnimRequested: () => { },
      getAnimCache: () => ({ charId: '', list: [] }),
      getAlarms: () => ({ list: () => [], add: () => ({}), remove: () => true, setEnabled: () => true }),
      character: { get: () => ({ id: 'ryza' }) },
      bcast: () => { },
      patchCfg: () => { },
      pet: { setPaused: () => { } },
      log: () => { }
    },
    afterGroups: (ipc) => {
      ipc.handle('companion:test-after', () => 'ok')
    }
  })

  assert.equal(registrar.register(), true)
  assert.equal(registrar.isRegistered(), true)
  assert.equal(handles.has('watch:status'), true)
  assert.equal(handles.has('companion:test-after'), true)
  assert.equal(listeners.has('pet:anim-report'), true)
  const countAfterFirst = handles.size

  // 重复初始化不抛 duplicate handler 错误，返回 false 保持幂等
  assert.equal(registrar.register(), false)
  assert.equal(handles.size, countAfterFirst)

  // 注销清理后可重新注册
  assert.equal(registrar.unregister(), true)
  assert.equal(registrar.isRegistered(), false)
  assert.equal(handles.size, 0)
  assert.equal(listeners.size, 0)
  assert.equal(registrar.register(), true)
  assert.equal(handles.has('watch:status'), true)
})

test('R1-boot: companion/index.js 顶层加载无 TDZ，且重复 registerIpc 不重复注册', () => {
  const fs = require('node:fs')
  const os = require('node:os')
  const path = require('node:path')
  const Module = require('node:module')
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ryza-r1-boot-'))
  const compPath = require.resolve('../src/main/companion')
  const orig = Module._load
  const handles = new Map()
  const noop = () => { }
  delete require.cache[compPath]
  Module._load = function (req, parent, isMain) {
    if (req === 'electron') {
      return {
        app: { getPath: () => dir, getAppPath: () => process.cwd(), getVersion: () => '0.0.0-test', relaunch: noop, exit: noop, on: noop },
        ipcMain: {
          handle (ch, fn) { if (handles.has(ch)) throw new Error('duplicate handle: ' + ch); handles.set(ch, fn) },
          on: noop,
          removeHandler (ch) { handles.delete(ch) },
          removeListener: noop
        },
        BrowserWindow: class { },
        dialog: {},
        screen: { getAllDisplays: () => [{}], getPrimaryDisplay: () => ({ workArea: { x: 0, y: 0, width: 1920, height: 1080 }, bounds: { x: 0, y: 0, width: 1920, height: 1080 } }) },
        powerMonitor: { getSystemIdleState: () => 'active' },
        net: { fetch: async () => ({ ok: false }) },
        session: { fromPartition: () => ({ setProxy: async () => { } }) },
        clipboard: { readText: () => '' }
      }
    }
    return orig.call(this, req, parent, isMain)
  }
  let comp = null
  try {
    comp = require(compPath)
    assert.ok(typeof comp.registerIpc === 'function')
    assert.equal(comp.registerIpc(), true)
    assert.ok(handles.has('mind:snapshot'))
    assert.ok(handles.has('companion:tts'))
    const firstCount = handles.size
    assert.equal(comp.registerIpc(), false)
    assert.equal(handles.size, firstCount)
  } finally {
    try { comp && comp.stop() } catch { }
    Module._load = orig
    delete require.cache[compPath]
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

