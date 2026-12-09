'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const vm = require('node:vm')
const self = require('../src/main/companion/self')
const inner = require('../src/main/companion/inner')
const { createSpeechOrchestrator } = require('../src/main/companion/speechOrchestrator')
const ttsTiming = require('../src/main/companion/ttsTiming')

test('T1: self 权威分级保留自然衰减，连碰升级与摸头安抚同步投影，切角不串状态', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ryza-touch-hints-'))
  const a = path.join(root, 'a')
  const b = path.join(root, 'b')
  const hints = []
  const bind = (wsDir, roleId) => inner.setContext({
    wsDir, roleId, feedback: 'on', log: () => {},
    onTouchAttention: () => hints.push({ roleId, ...self.touchReactionHint(self.getState(wsDir)) })
  })
  try {
    bind(a, 'a')
    self.patchState(a, { mood: 0.5, moodAt: Date.now(), annoyed: 0, annoyedAt: 0 })
    inner.noteTouch('invade', 'chest')
    assert.equal(hints.at(-1).annoyedLevel, '', '首次轻碰仍是轻反应')
    inner.noteTouch('invade', 'waist')
    inner.noteTouch('invade', 'thigh')
    assert.equal(hints.at(-1).annoyedLevel, 'mid')
    inner.noteTouch('invade', 'chest')
    inner.noteTouch('invade', 'waist')
    assert.equal(hints.at(-1).annoyedLevel, 'high')
    for (let i = 0; i < 8; i++) inner.noteTouch('pet', 'head')
    assert.equal(hints.at(-1).annoyedLevel, '')
    assert.equal(hints.length, 13, '每次触摸更新后立即发布只读快照')
    bind(b, 'b')
    inner.noteTouch('pet', 'head')
    assert.equal(hints.at(-1).roleId, 'b')
    assert.equal(hints.at(-1).annoyedLevel, '')
    assert.equal(self.getState(b).touchLog.length, 1)
    assert.equal(self.getState(a).touchLog.length, 13)
    assert.equal(self.touchReactionHint({ mood: 0.2, annoyed: 0.9, annoyedAt: Date.now() - 3 * 3600e3 }).annoyedLevel, '')
    assert.equal(self.touchReactionHint({ mood: 0.2 }).moodTier, 'low')
    assert.equal(self.touchReactionHint({ mood: 0.8 }).moodTier, 'warm')
  } finally {
    inner.setContext({ wsDir: '', roleId: '', onTouchAttention: null })
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('T1: face-hint 首拍即发、去重包含角色与分级，切角强制刷新', () => {
  const src = fs.readFileSync(path.join(__dirname, '../src/main/companion/index.js'), 'utf8')
  const start = src.indexOf('let faceHintTimer = null')
  const end = src.indexOf('/** 跨天项目', start)
  assert.ok(start >= 0 && end > start)
  let roleId = 'a'
  let st = { mood: 0.2, annoyed: 0.8, annoyedAt: Date.now() }
  let tick = null
  const broadcasts = []
  const context = vm.createContext({
    getNeeds: () => ({ state: () => ({ deflated: 3 }) }),
    curRoleId: () => roleId, curWsDir: '/synthetic-workspace',
    selfMod: { getState: () => st, touchReactionHint: self.touchReactionHint },
    bcast: (channel, data) => broadcasts.push({ channel, data }),
    setInterval: fn => { tick = fn; return { unref: () => {} } }, clearInterval: () => {}
  })
  vm.runInContext(src.slice(start, end), context)
  vm.runInContext('startFaceHint()', context)
  assert.equal(broadcasts.length, 1)
  assert.equal(broadcasts[0].data.roleId, 'a')
  assert.equal(broadcasts[0].data.moodTier, 'low')
  assert.equal(broadcasts[0].data.annoyedLevel, 'high')
  tick()
  assert.equal(broadcasts.length, 1, '同档不重复广播')
  roleId = 'b'
  st = { mood: 0.8, annoyed: 0 }
  vm.runInContext('publishFaceHint(true)', context)
  assert.equal(broadcasts.at(-1).data.roleId, 'b')
  assert.equal(broadcasts.at(-1).data.annoyedLevel, '')
  assert.equal(broadcasts.at(-1).data.moodTier, 'warm')
  const sync = src.slice(src.indexOf('function syncInner (char)'), src.indexOf('/** 切换当前角色'))
  assert.match(sync, /onTouchAttention: \(\) => publishFaceHint\(true\)/)
  assert.match(sync, /publishFaceHint\(true\)/)
})

test('T1: companion:tts 独立触摸来源不消费主聊天提交计时，下一主回复仍关联原锚', async () => {
  const handlers = new Map()
  const fakeIpc = { handle: (ch, fn) => handlers.set(ch, fn), on: () => {} }
  const orch = createSpeechOrchestrator({
    ipcMain: fakeIpc,
    cfg: () => ({ ttsMode: 'api', ttsProvider: 'test', ttsGsvFallback: false, replyLang: 'zh' }),
    character: { get: () => ({ id: 'a', voice: {} }), list: () => [] },
    curRoleId: () => 'a', getCurWsDir: () => '/synthetic-a',
    tts: { speak: async () => ({ url: 'file:///synthetic.wav', speed: 1 }) },
    ttsLocal: { cancelPending: () => {} }, ttsTiming,
    speechSessionMod: require('../src/main/companion/speechSession'),
    resolveTtsRoute: () => null, cardVoiceParams: () => ({}), spokenOnly: text => text,
    subtitleFor: async () => '', translateLine: async () => '', langMismatch: () => false,
    getInferBus: () => ({ run: (_kind, fn) => fn() }), getNarrationPreparation: () => null,
    getPetBridge: () => ({ trustedDeliverySender: () => false }), bcast: () => {}, log: () => {}
  })
  orch.registerSpeechIpc()
  const event = { sender: { id: 7, on: () => {} } }
  const submitAt = ttsTiming.noteUserSubmit('a')
  const touch = await handlers.get('companion:tts')(event, '轻碰', 'test-touch-one')
  assert.equal(touch.ok, true)
  assert.equal(ttsTiming.summary('test-touch-one').source, 'touch')
  assert.equal(ttsTiming.summary('test-touch-one').marks.userSubmit, null)
  const chat = await handlers.get('companion:speak')(event, '完整回复', 'test-main-one')
  assert.equal(chat.ok, true)
  assert.equal(ttsTiming.summary('test-main-one').source, 'speech')
  assert.equal(ttsTiming.summary('test-main-one').marks.userSubmit, submitAt)
  ttsTiming.cancel('test-touch-one', 'test-complete')
  ttsTiming.cancel('test-main-one', 'test-complete')
})

function touchRenderer () {
  const source = fs.readFileSync(path.join(__dirname, '../src/renderer/overlay/pet.js'), 'utf8')
  const begin = source.indexOf('const TOUCH_VOICE = {')
  const end = source.indexOf('/* ---------- 状态气泡', begin)
  assert.ok(begin >= 0 && end > begin)
  const requests = []
  const expressions = []
  let now = 10000
  let cancels = 0
  let onFaceHint = null
  const speechSynthesis = { speaking: false }
  const context = vm.createContext({
    Date: { now: () => now }, Math: { random: () => 0, floor: Math.floor, max: Math.max },
    generating: false, petVoiceSendSeq: 0, nowPlaying: null, speechRequestId: null, readSeq: 0,
    petHosted: true, isQuiet: () => false, postureCharacter: 'a', crossedLegsWanted: false,
    faceHint: null, faceHintAppliedAt: 0,
    spineAnimCtx: {
      anims: [{ name: 'facial_blink', duration: 1 }],
      state: { setAnimation: (...args) => expressions.push(args), addEmptyAnimation: () => {} }
    },
    speechSynthesis,
    window: {
      speechSynthesis,
      aura: {
        petSpeak: (text, requestId) => { requests.push({ text, requestId }); return Promise.resolve({ ok: false }) },
        onPetFaceHint: fn => { onFaceHint = fn }
      },
      SpinePosture: { recall: () => false }, localStorage: {}
    },
    cancelSpeechPlayback: () => { cancels++; context.readSeq++; context.speechRequestId = null },
    $: () => ({}), exitCrossedLegs: () => {}, console
  })
  const hintBegin = source.indexOf('let touchReactionHint = ')
  const hintEnd = source.indexOf('const MOOD_FACES', hintBegin)
  assert.ok(hintBegin >= 0 && hintEnd > hintBegin)
  vm.runInContext(source.slice(hintBegin, hintEnd), context)
  vm.runInContext(source.slice(begin, end), context)
  const hintHandlerBegin = source.indexOf('if (window.aura.onPetFaceHint) {')
  const hintHandlerEnd = source.indexOf('  // 0.45.45', hintHandlerBegin)
  assert.ok(hintHandlerBegin >= 0 && hintHandlerEnd > hintHandlerBegin)
  vm.runInContext(source.slice(hintHandlerBegin, hintHandlerEnd), context)
  const visualBegin = source.indexOf('async function showVisual (char) {')
  const visualEnd = source.indexOf('/* 读骨架文件头部版本号', visualBegin)
  assert.ok(visualBegin >= 0 && visualEnd > visualBegin)
  vm.runInContext(source.slice(visualBegin, visualEnd), context)
  return {
    context, requests, expressions,
    setNow: value => { now = value },
    hint: payload => onFaceHint(payload),
    cancels: () => cancels,
    run: code => vm.runInContext(code, context)
  }
}

test('T1: 真实骨架微表情命名、贴片循环与轨 5 覆盖保护', () => {
  const r = touchRenderer()
  r.run("spineAnimCtx.anims = [{ name: 'facial_eye_002_active', duration: 1.1 }]")
  r.run("touchExpression('face')")
  assert.equal(r.expressions.at(-1)[1], 'facial_eye_002_active')
  assert.equal(r.expressions.at(-1)[2], false)
  const before = r.expressions.length
  r.run("touchExpression('face', { track: 5, name: 'neutral' })")
  assert.equal(r.expressions.length, before, '动作层已占轨 5 时不再同帧覆盖')
  r.run("spineAnimCtx.anims = [{ name: 'facial_add_blush_001_on', duration: 0 }]")
  r.run("touchExpression('face')")
  assert.equal(r.expressions.at(-1)[1], 'facial_add_blush_001_on')
  assert.equal(r.expressions.at(-1)[2], true, '0 秒贴片按循环语义播放')
  r.hint({ roleId: 'a', moodTier: 'low', annoyedLevel: 'high' })
  r.run("spineAnimCtx.anims = [{ name: 'facial_add_sweat_on', duration: 0 }]")
  r.run("touchExpression('thigh')")
  assert.equal(r.expressions.at(-1)[1], 'facial_add_sweat_on')
  assert.equal(r.expressions.at(-1)[2], true)
  const source = fs.readFileSync(path.join(__dirname, '../src/renderer/overlay/pet.js'), 'utf8')
  assert.match(source, /const touchMotion = playTouchMotion\(hit\.part, hit\.side\)/)
  assert.match(source, /speakTouch\(hit\.part, lk, touchMotion\)/)
})

test('T1: 慢速同部位连点三秒内继续升级，语音节流仍保持 2.2 秒', () => {
  const r = touchRenderer()
  r.run("touchBurst = { part: 'thigh', at: 10000, count: 1 }")
  r.setNow(12750)
  r.run("speakTouch('thigh', 'body')")
  assert.equal(r.run('touchBurst.count'), 2, '2.75 秒内不重置同部位连点')
  r.setNow(14949)
  r.run("speakTouch('thigh', 'body')")
  assert.equal(r.requests.length, 1, '2.2 秒语音节流仍生效')
  assert.equal(r.run('touchBurst.count'), 3)
})

test('T1: petChatSend 静默/过期/失败/拒绝均释放生成守卫，成功回复继续等待 done', async () => {
  const source = fs.readFileSync(path.join(__dirname, '../src/renderer/overlay/pet.js'), 'utf8')
  const start = source.indexOf('let generating = false')
  const end = source.indexOf('\nfunction isCanvasFlippedX', start)
  assert.ok(start >= 0 && end > start)
  for (const outcome of [{ silent: true }, { stale: true }, { ok: false }]) {
    let resolve, reject
    const context = vm.createContext({
      Promise, window: { aura: { petChatSend: () => new Promise((res, rej) => { resolve = res; reject = rej }) } },
      console
    })
    vm.runInContext(source.slice(start, end), context)
    vm.runInContext('generating = true; sendPetVoice("voice")', context)
    resolve(outcome)
    await new Promise(setImmediate)
    assert.equal(vm.runInContext('generating', context), false, JSON.stringify(outcome))
  }
  {
    let reject
    const context = vm.createContext({
      Promise, window: { aura: { petChatSend: () => new Promise((_res, rej) => { reject = rej }) } },
      console
    })
    vm.runInContext(source.slice(start, end), context)
    vm.runInContext('generating = true; sendPetVoice("voice")', context)
    reject(new Error('stale synthetic request'))
    await new Promise(setImmediate)
    assert.equal(vm.runInContext('generating', context), false)
  }
  {
    const context = vm.createContext({
      Promise, window: { aura: { petChatSend: () => Promise.resolve({ ok: true }) } },
      console
    })
    vm.runInContext(source.slice(start, end), context)
    vm.runInContext('generating = true; sendPetVoice("voice")', context)
    await new Promise(setImmediate)
    assert.equal(vm.runInContext('generating', context), true, '正常送入后由 assistant:done/error 收口')
  }
  {
    let firstResolve, secondResolve
    let calls = 0
    const context = vm.createContext({
      Promise,
      window: { aura: { petChatSend: () => new Promise(resolve => {
        if (calls++ === 0) firstResolve = resolve
        else secondResolve = resolve
      }) } },
      console
    })
    vm.runInContext(source.slice(start, end), context)
    vm.runInContext('generating = true; sendPetVoice("old-role"); petVoiceSendSeq++; generating = true; sendPetVoice("new-role")', context)
    firstResolve({ stale: true })
    await new Promise(setImmediate)
    assert.equal(vm.runInContext('generating', context), true, '旧角色迟到回执不能清除新轮次')
    secondResolve({ silent: true })
    await new Promise(setImmediate)
    assert.equal(vm.runInContext('generating', context), false)
  }
})

test('T1: speakTouch 四个主语音忙碌守卫均只做微表情，不取消也不提交 TTS', () => {
  for (const busy of ['generating = true', 'nowPlaying = {}', "speechRequestId = 'assistant-synth-inflight'", 'speechSynthesis.speaking = true']) {
    const r = touchRenderer()
    r.run(busy)
    r.run("speakTouch('face', 'body')")
    assert.equal(r.requests.length, 0, busy)
    assert.equal(r.cancels(), 0, busy)
    assert.equal(r.expressions.length, 1, '忙碌仍即时执行微表情：' + busy)
  }
})

test('T1: speakTouch 2.2s 语音节流保留每次反馈，canonical 短语优先兼容键与 body', () => {
  const r = touchRenderer()
  r.run("speakTouch('face', 'body')")
  assert.equal(r.requests.length, 1)
  assert.equal(r.requests[0].text, r.run('TOUCH_VOICE.zh.face[0]'))
  assert.match(r.requests[0].requestId, /-touch-/)
  r.setNow(12199)
  r.run("speakTouch('face', 'body')")
  assert.equal(r.requests.length, 1, '2199ms 内不重发')
  assert.equal(r.cancels(), 1, '节流时不取消已有触摸音频')
  assert.equal(r.expressions.length, 2, '节流不丢微表情')
  r.setNow(12200)
  r.run("speakTouch('face', 'body')")
  assert.equal(r.requests.length, 2, '2200ms 后可再发')
  r.setNow(14400)
  r.run("speakTouch('arm', 'arm_l')")
  assert.equal(r.requests.at(-1).text, r.run('TOUCH_VOICE.zh.arm_l[0]'), 'canonical 缺失时取兼容键')
  r.setNow(16600)
  r.run("speakTouch('unknown', 'unknown')")
  assert.equal(r.requests.at(-1).text, r.run('TOUCH_VOICE.zh.body[0]'), '两种键均缺失才取 body')
})

test('T1: showVisual 角色切换清除触摸短窗/节流，拒用其他角色权威快照', async () => {
  const r = touchRenderer()
  r.run("speakTouch('thigh', 'body')")
  r.setNow(10500)
  r.run("speakTouch('thigh', 'body')")
  assert.equal(r.run('touchBurst.count'), 2)
  r.hint({ roleId: 'a', moodTier: 'low', annoyedLevel: 'high' })
  await r.run("showVisual({ id: 'b' })")
  assert.equal(r.run('postureCharacter'), 'b')
  assert.equal(r.run('touchBurst.count'), 0)
  assert.equal(r.run('touchVoiceAt'), 0)
  assert.equal(r.run('touchReactionHint.roleId'), 'a', '保留带角色标签的单个快照')
  assert.equal(r.run('currentTouchHint().annoyedLevel'), '', '新角色不消费另一角色的分级')
  r.run("speakTouch('thigh', 'body')")
  assert.equal(r.requests.length, 2, '新角色不承接旧角色的语音节流')
  assert.equal(r.requests.at(-1).text, r.run('TOUCH_VOICE.zh.thigh[0]'), '新角色首碰不承接旧短窗升级')
  await r.run("showVisual({ id: 'b' })")
  assert.equal(r.run('touchBurst.count'), 1, '同角色普通重绘保留当前短窗')
})

test('T1: pet:face-hint 先于隐藏角色视觉到达，showVisual 后仍消费同角色快照', async () => {
  const r = touchRenderer()
  r.hint({ roleId: 'b', deflated: 0, moodTier: 'low', annoyedLevel: 'high' })
  assert.equal(r.run('currentTouchHint().annoyedLevel'), '', '视觉还在 A 时不消费 B 快照')
  await r.run("showVisual({ id: 'b' })")
  assert.equal(r.run('currentTouchHint().annoyedLevel'), 'high', '视觉切到 B 保留先到快照')
  r.run("speakTouch('palm', 'body')")
  assert.equal(r.requests.at(-1).text, r.run('TOUCH_VOICE.zh.firm[0]'))
})

test('T1: 主回复结束或合成失败释放触摸守卫，旧任务不清除新任务', async () => {
  const source = fs.readFileSync(path.join(__dirname, '../src/renderer/overlay/pet.js'), 'utf8')
  const start = source.indexOf('async function speakReplyText (')
  const end = source.indexOf('\n}', start) + 2
  for (const failure of [false, true]) {
    const r = touchRenderer()
    let resolveSynthesis, resolvePlayback
    r.context.cleanForSpeech = x => x
    r.context.splitSpeechScript = text => [{ say: text, acts: [] }]
    r.context.reportPetDelivery = () => {}
    r.context.window.aura.speakReply = () => new Promise(resolve => { resolveSynthesis = resolve })
    r.context.playVoice = () => new Promise(resolve => { resolvePlayback = resolve })
    vm.runInContext(source.slice(start, end), r.context)
    const pending = r.run("speakReplyText('完整主回复', {singleParagraph:true})")
    assert.ok(r.context.speechRequestId)
    r.run("speakTouch('face', 'body')")
    assert.equal(r.requests.length, 0, '合成在途不抢主回复')
    resolveSynthesis(failure ? { ok: false } : { ok: true, url: 'fixture.wav' })
    await new Promise(resolve => setImmediate(resolve))
    if (!failure) {
      assert.ok(r.context.speechRequestId, '播放结束前仍在途')
      resolvePlayback({ completed: true })
    }
    await pending
    assert.equal(r.context.speechRequestId, null)
    r.run("speakTouch('face', 'body')")
    assert.equal(r.requests.length, 1, '结束/失败后触摸可正常出声')
  }
  const r = touchRenderer()
  let complete
  r.context.cleanForSpeech = x => x
  r.context.splitSpeechScript = text => [{ say: text, acts: [] }]
  r.context.reportPetDelivery = () => {}
  r.context.window.aura.speakReply = () => new Promise(resolve => { complete = resolve })
  vm.runInContext(source.slice(start, end), r.context)
  const pending = r.run("speakReplyText('旧主回复', {singleParagraph:true})")
  r.run("readSeq++; speechRequestId='new-main-request'")
  complete({ ok: false })
  await pending
  assert.equal(r.context.speechRequestId, 'new-main-request')
})
