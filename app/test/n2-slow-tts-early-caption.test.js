'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const root = path.join(__dirname, '..')
const pet = fs.readFileSync(path.join(root, 'src/renderer/overlay/pet.js'), 'utf8')
const helper = require('../src/shared/assistant-speech-plan')
const reply = require('../src/shared/reply-delivery')
const TEST_SLOW_CAPTION_MS = 45

function deferred () {
  let resolve
  const promise = new Promise(r => { resolve = r })
  return { promise, resolve }
}

function scope (extra = {}) {
  return { seq: 71, turnId: 'n2-turn', roleId: 'ryza', workspace: '/synthetic/ryza', generation: 3, ...extra }
}

function makePlan () {
  const content = 'ゆっくり返事をしています。'
  const response = { contentChars: content.length, toolCount: 0, transport: {
    sawFinish: true, finishReason: 'stop', ended: 'eof', readError: false, parseErrors: 0
  } }
  const result = { turnId: 'n2-turn', content, toolResults: [],
    delivery: { status: 'delivered', reason: 'text' },
    diagnostics: { status: 'delivered', reason: 'text', responses: [response] } }
  const plan = helper.freezePlan(result, content, scope())
  return Object.freeze({ ...plan, questionReceipt: { seq: 71, turnId: 'n2-turn', roleId: 'ryza', workspace: '/synthetic/ryza', generation: 3 } })
}

function renderer (extra = {}) {
  const { useProductionSpeech = false, speakReplyStub, ...contextExtra } = extra
  const callbacks = {}, voices = [], shown = [], receipts = [], kept = [], cleared = [], gestures = []
  const timers = []
  let activePoseOwner = null
  const stoppedPoseOwners = []
  const aura = {
    onAssistantDelta: cb => { callbacks.delta = cb },
    onAssistantTool: cb => { callbacks.tool = cb },
    onAssistantDone: cb => { callbacks.done = cb },
    onAssistantError: cb => { callbacks.error = cb },
    onAssistantSpeechPlan: cb => { callbacks.plan = cb },
    cancelSpeech: () => {},
    replyDelivery: data => { receipts.push(data); return Promise.resolve({ accepted: true }) }
  }
  if (typeof speakReplyStub === 'function') aura.speakReply = speakReplyStub
  const context = vm.createContext({
    window: { aura, replyDelivery: reply, assistantSpeechPlan: helper },
    petHosted: true,
    readReply: true,
    generating: true,
    isQuiet: () => false,
    document: { visibilityState: 'visible' },
    bubble: { hidden: true, textContent: '', isConnected: true,
      getBoundingClientRect: () => ({ width: 300, height: 60 }) },
    requestAnimationFrame: fn => fn(),
    setTimeout: (fn, delay) => { const timer = { fn, delay, cleared: false }; timers.push(timer); return timer },
    clearTimeout: timer => { if (timer) timer.cleared = true },
    statusClear: () => cleared.push(true),
    statusSet: () => {},
    console: { warn () {} },
    syncRoamHold () {},
    reportPetDelivery () {},
    stopVoice () {},
    cleanForSpeech: text => String(text || ''),
    splitSpeechScript: text => [{ say: String(text || ''), acts: [] }],
    wishDriveStart: (name, owner) => { gestures.push(name); activePoseOwner = owner; return true },
    wishDriveStop: owner => {
      stoppedPoseOwners.push(owner)
      if (activePoseOwner !== owner) return false
      activePoseOwner = null
      return true
    },
    spineAnimCtx: { video: { owns: () => false } },
    napShow: { on: false },
    petPaused: false,
    petSuspendHidden: false,
    TOOL_KIND: {},
    shown,
    voices,
    receipts,
    kept,
    ...contextExtra
  })

  const bubbleStart = pet.indexOf('  async function bubbleHoldVoice (')
  const bubbleEnd = pet.indexOf('\n  const show = () =>', bubbleStart)
  const chatStart = pet.indexOf('  if (window.aura.onAssistantDelta) {')
  const chatEnd = pet.indexOf('  /* ---------------- S3：', chatStart)
  const chatBlock = pet.slice(chatStart, chatEnd).replace('const SLOW_CAPTION_MS = 4500', `const SLOW_CAPTION_MS = ${TEST_SLOW_CAPTION_MS}`)
  const speechStart = pet.indexOf('async function speakReplyText (')
  const speechEnd = pet.indexOf('\nfunction gazeInfluence', speechStart)
  const productionSpeech = pet.slice(speechStart, speechEnd)
  assert.ok(bubbleStart >= 0 && bubbleEnd > bubbleStart, 'bubbleHoldVoice cut anchor stays intact')
  assert.ok(chatStart >= 0 && chatEnd > chatStart, 'assistant chat callback block stays intact')
  if (useProductionSpeech) assert.ok(speechStart >= 0 && speechEnd > speechStart, 'the production speech function is available')

  const configLine = pet.split('\n').find(line => line.includes('if (c && c.readReply != null)'))
  vm.runInContext(`
    let assistantSpeechCancel = () => {}, readSeq = 0, speechRequestId = null, speechBatchCaptions = false
    let bubbleSeq = 0, voiceBubbleOwner = 0, bubbleTimer = null, holdBubble = false
    const speechCancelWaiters = new Set()
    function bubbleShow (text) {
      shown.push(text)
      bubble.textContent = text
      bubble.hidden = false
      bubbleSeq++
    }
    function bubbleKeep (ms) { kept.push(ms) }
    ${pet.slice(pet.indexOf('function cancelSpeechPlayback ('), pet.indexOf('\n}', pet.indexOf('function cancelSpeechPlayback (')) + 2)}
    ${useProductionSpeech ? productionSpeech : `function speakReplyText (content, opts) {
      let resolveVoice
      const promise = new Promise(resolve => { resolveVoice = resolve })
      voices.push({ content, opts, finish: () => resolveVoice({ completed: true }) })
      return promise
    }`}
    ${pet.slice(bubbleStart, bubbleEnd)}
    ${chatBlock}
    globalThis.n2State = () => ({ bubbleSeq, voiceBubbleOwner })
    globalThis.n2Cancel = () => cancelSpeechPlayback(false)
    globalThis.n2Config = c => { ${configLine} }
  `, context)

  return {
    context, callbacks, voices, shown, receipts, kept, cleared, timers, aura, gestures, stoppedPoseOwners,
    poseOwner: () => activePoseOwner,
    reset: (extraScope = {}) => callbacks.delta({ ...scope(), ...extraScope, text: '', reset: true }),
    fireSlow: () => {
      const timer = timers.find(t => !t.cleared && t.delay === TEST_SLOW_CAPTION_MS)
      assert.ok(timer, 'done must arm the configured slow-caption timer')
      timer.fn()
      return timer
    },
    startVoice: index => {
      const voice = voices[index]
      voice.opts.onPlayingUnit?.(voice.content, 0)
      voice.opts.onCaption?.(voice.content)
    },
    finishVoice: index => voices[index].finish()
  }
}

test('N2.1 slice anchors and typeof guards remain compatible with the VM fixtures', () => {
  assert.ok(pet.includes('\n  const show = () =>'), 'bubbleHoldVoice ending anchor is byte-for-byte stable')
  assert.ok(pet.includes('  if (window.aura.onAssistantDelta) {'), 'assistant callback block anchor is stable')
  assert.ok(pet.includes('    let asstSeq = null'), 'asstSeq anchor is byte-for-byte stable')
  const chatStart = pet.indexOf('  if (window.aura.onAssistantDelta) {')
  const chatEnd = pet.indexOf('  /* ---------------- S3：', chatStart)
  const block = pet.slice(chatStart, chatEnd)
  for (const guard of [
    "typeof setTimeout === 'function'",
    "typeof clearTimeout === 'function'",
    "typeof wishDriveStart === 'function'",
    "typeof wishDriveStop === 'function'",
    "typeof spineAnimCtx !== 'undefined'",
    "typeof resetGaze === 'function'"
  ]) assert.ok(block.includes(guard), `VM-safe guard remains: ${guard}`)
  const voiceStart = pet.indexOf('  async function bubbleHoldVoice (')
  const voiceEnd = pet.indexOf('\n  const show = () =>', voiceStart)
  const voice = pet.slice(voiceStart, voiceEnd)
  assert.ok(voice.indexOf('\n  }') > voice.indexOf('bubbleKeep(1800)'), 'no two-space nested close truncates the bubbleHoldVoice VM slice')
})

test('N2 thinking gesture releases only its owning wish when playback or cancellation takes control', () => {
  const start = pet.indexOf('    wishDriveStop = owner =>')
  const end = pet.indexOf('\n    function wishStep (dt)', start)
  assert.ok(start >= 0 && end > start, 'owner-scoped wish stop remains available')
  const context = vm.createContext({
    wishDrive: { owner: 'turn-a' },
    gaze: { h: { x: 4, y: -2 }, b: { x: 3, y: 1 } },
    gazeDbg: '',
    resetGazeCalls: 0
  })
  context.resetGaze = () => { context.resetGazeCalls++ }
  vm.runInContext(`${pet.slice(start, end)}\nglobalThis.stopWish = wishDriveStop`, context)
  assert.equal(context.stopWish('turn-b'), false, 'a stale owner cannot cancel a newer wish')
  assert.ok(context.wishDrive)
  assert.equal(context.stopWish('turn-a'), true)
  assert.equal(context.wishDrive, null)
  assert.equal(context.gaze.h.x, 0)
  assert.equal(context.gaze.h.y, 0)
  assert.equal(context.gaze.b.x, 0)
  assert.equal(context.gaze.b.y, 0)
  assert.equal(context.resetGazeCalls, 1)

  const chatStart = pet.indexOf('  if (window.aura.onAssistantDelta) {')
  const chatEnd = pet.indexOf('  /* ---------------- S3：', chatStart)
  const block = pet.slice(chatStart, chatEnd)
  assert.ok(block.includes('if (typeof stopThinkingPose === \'function\') stopThinkingPose(asstScope)'), 'playback and cancellation return control to the pose owner')
  assert.ok(block.includes('stopThinkingPose(active.poseOwner)'), 'both speech completion paths release the captured pose owner')
  assert.ok(block.includes("onAssistantError(({ seq, message }) => {"), 'assistant error cleanup remains inside the guarded chat slice')
  assert.ok(block.indexOf("if (typeof stopThinkingPose === 'function') stopThinkingPose(typeof asstScope !== 'undefined' ? asstScope : null)", block.indexOf('window.aura.onAssistantError')) >= 0, 'assistant errors release the thinking pose')
  assert.ok(block.includes("if (typeof wishDriveStop === 'function') wishDriveStop(active)"), 'pose cancellation is optional in isolated VM fixtures')
})

test('N2.1 speechPlan: fast synthesis stays synchronized; slow finalized subtitle reveals only at threshold', async () => {
  const view = renderer()
  view.reset()
  const plan = makePlan()
  view.callbacks.plan(plan)
  assert.equal(view.voices.length, 1)
  view.callbacks.done({ ...scope(), content: plan.content, display: '完整中文最终字幕', speechPlan: plan })

  assert.deepEqual(view.shown, [], 'no caption appears before the threshold')
  const timer = view.timers.find(t => !t.cleared && t.delay === TEST_SLOW_CAPTION_MS)
  assert.ok(timer, 'valid same-turn done arms a bounded slow caption timer')
  timer.fn()
  assert.deepEqual(view.shown, ['完整中文最终字幕'])
  assert.ok(view.cleared.length > 0, 'the thinking bubble clears when the finalized caption is revealed')
  assert.deepEqual(view.receipts.map(r => r.phase), ['displayed'], 'early reveal acknowledges display but never playback')
  assert.deepEqual(view.kept, [], 'the bubble stays visible until speech completes')

  const bubbleSeqAfterEarlyReveal = view.context.n2State().bubbleSeq
  view.startVoice(0)
  assert.deepEqual(view.shown, ['完整中文最终字幕'], 'onplaying does not repaint or flash the subtitle')
  assert.equal(view.context.n2State().bubbleSeq, bubbleSeqAfterEarlyReveal, 'bubble ownership stays aligned')
  assert.deepEqual(view.receipts.map(r => r.phase), ['displayed', 'playback-started'])
  view.finishVoice(0)
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(view.kept, [1800], 'the finished voice follows the normal 1.8s fade path')
})

test('N2.1 done-only/tool turn: no delta draft is exposed; final caption uses bubbleHoldVoice control and fades after voice', async () => {
  const view = renderer()
  view.reset()
  view.callbacks.delta({ ...scope(), text: '工具调用前的半截草稿' })
  view.callbacks.tool({ name: 'calc' })
  assert.deepEqual(view.shown, [], 'partial delta stays hidden while the assistant is working')
  view.callbacks.done({ seq: 71, content: '最终完整正文', display: '工具轮最终中文字幕', turnId: 'n2-turn', roleId: 'ryza', workspace: '/synthetic/ryza', generation: 3,
    questionReceipt: { seq: 71, turnId: 'n2-turn', roleId: 'ryza', workspace: '/synthetic/ryza', generation: 3 } })
  assert.equal(view.voices.length, 1, 'done-only reply starts one full-paragraph synthesis')
  assert.deepEqual(view.shown, [])
  const timer = view.timers.find(t => !t.cleared && t.delay === TEST_SLOW_CAPTION_MS)
  assert.ok(timer, 'done-only voice owns its slow-caption timer')
  timer.fn()
  assert.deepEqual(view.shown, ['工具轮最终中文字幕'])
  assert.deepEqual(view.receipts.map(r => r.phase), ['displayed'])
  const owner = view.context.n2State()
  assert.equal(owner.voiceBubbleOwner, owner.bubbleSeq, 'the internal bubbleHoldVoice owner tracks the visible caption')
  view.startVoice(0)
  assert.deepEqual(view.shown, ['工具轮最终中文字幕'], 'playback start does not reveal a duplicate/original caption')
  assert.deepEqual(view.receipts.map(r => r.phase), ['displayed', 'playback-started'])
  view.finishVoice(0)
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(view.kept, [1800])
})

test('N2.1 assistant:done must precede any slow caption; later message invalidates the stale timer', () => {
  const view = renderer()
  view.reset()
  view.callbacks.delta({ ...scope(), text: '未经终态校验的字幕草稿' })
  assert.deepEqual(view.shown, [])
  assert.equal(view.timers.some(t => t.delay === TEST_SLOW_CAPTION_MS), false,
    'ordinary delta never arms a timer that could reveal draft text')

  const plan = makePlan()
  view.callbacks.plan(plan)
  view.callbacks.done({ ...scope(), content: plan.content, display: '即将被下一轮取代', speechPlan: plan })
  const timer = view.timers.find(t => !t.cleared && t.delay === TEST_SLOW_CAPTION_MS)
  assert.ok(timer)
  view.callbacks.delta({ seq: 72, turnId: 'next', roleId: 'ryza', workspace: '/synthetic/ryza', generation: 3, reset: true, text: '' })
  assert.equal(timer.cleared, true, 'next turn cancels the old slow-caption timeout')
  timer.fn()
  assert.deepEqual(view.shown, [], 'a stale timeout cannot reveal the previous turn subtitle')
})

test('N2.1 done-only replies reject cross-role, workspace, generation and receipt-turn mismatches', () => {
  const view = renderer()
  view.reset()
  const base = { seq: 71, content: 'cross-scope', display: 'cross-scope', turnId: 'n2-turn', roleId: 'ryza', workspace: '/synthetic/ryza', generation: 3 }
  for (const change of [
    { roleId: 'other' }, { workspace: '/synthetic/other' }, { generation: 4 },
    { turnId: 'other-turn', questionReceipt: { seq: 71, turnId: 'other-turn', roleId: 'ryza', workspace: '/synthetic/ryza', generation: 3 } }
  ]) {
    view.callbacks.done({ ...base, ...change })
    assert.equal(view.voices.length, 0, JSON.stringify(change))
  }
})

test('N2.1 done-only cancellation clears its owned slow-caption timer', () => {
  const view = renderer()
  view.reset()
  view.callbacks.done({ seq: 71, content: '待取消', display: '待取消', turnId: 'n2-turn', roleId: 'ryza', workspace: '/synthetic/ryza', generation: 3 })
  const timer = view.timers.find(t => !t.cleared && t.delay === TEST_SLOW_CAPTION_MS)
  assert.ok(timer)
  view.context.n2Cancel()
  assert.equal(timer.cleared, true)
  timer.fn()
  assert.deepEqual(view.shown, [])
})

test('N2.1 fast playback cancels slow reveal and away/sleep gate suppresses thinking gesture', () => {
  const fast = renderer()
  fast.reset()
  const plan = makePlan()
  fast.callbacks.plan(plan)
  fast.callbacks.done({ ...scope(), content: plan.content, display: '快字幕', speechPlan: plan })
  const slow = fast.timers.find(t => !t.cleared && t.delay === TEST_SLOW_CAPTION_MS)
  assert.ok(slow)
  fast.startVoice(0)
  assert.equal(slow.cleared, true)
  slow.fn()
  assert.deepEqual(fast.shown, ['快字幕'], 'fast playback reveals only through onplaying')

  const gated = renderer()
  gated.reset({ canThink: false })
  assert.equal(gated.timers.some(t => !t.cleared && t.delay === 300), false)
})

for (const planned of [false, true]) {
  const pathName = planned ? 'speech-plan' : 'done-only'
  test(`N2 TTS synthesis failure releases the thinking pose on the ${pathName} path`, async () => {
    const synthesis = deferred()
    let requests = 0
    const view = renderer({ useProductionSpeech: true, speakReplyStub: () => { requests++; return synthesis.promise } })
    view.reset()
    const think = view.timers.find(t => !t.cleared && t.delay === 300)
    assert.ok(think, 'thinking pose is scheduled for the current assistant turn')
    think.fn()
    const poseOwner = view.poseOwner()
    assert.ok(poseOwner?.thinkingPose, 'the real assistant scope owns the started thinking pose')

    if (planned) {
      const plan = makePlan()
      view.callbacks.plan(plan)
      view.callbacks.done({ ...scope(), content: plan.content, display: '合成失败时的最终字幕', speechPlan: plan })
    } else {
      view.callbacks.done({ ...scope(), content: 'A complete answer.', display: '合成失败时的最终字幕' })
    }
    assert.equal(requests, 1, 'the production speech function starts a single synthetic TTS request')

    synthesis.resolve({ ok: false, fallback: false })
    await new Promise(resolve => setImmediate(resolve))
    await new Promise(resolve => setImmediate(resolve))

    assert.equal(view.receipts.some(r => r.phase === 'playback-started'), false, 'failed synthesis never reports playback')
    assert.equal(poseOwner.thinkingPose, false, 'the captured scope releases its own thinking pose on failure')
    assert.ok(view.stoppedPoseOwners.includes(poseOwner))
    assert.equal(view.poseOwner(), null, 'the failed turn no longer owns the active pose')
  })

  test(`N2 a late ${pathName} synthesis completion cannot stop the next turn's pose`, async () => {
    let now = 10000
    const synthesis = deferred()
    let requests = 0
    const view = renderer({ useProductionSpeech: true, speakReplyStub: () => { requests++; return synthesis.promise } })
    view.context.Date = { now: () => now }
    view.reset()
    const firstThink = view.timers.find(t => !t.cleared && t.delay === 300)
    assert.ok(firstThink)
    firstThink.fn()
    const oldOwner = view.poseOwner()
    assert.ok(oldOwner?.thinkingPose)

    if (planned) {
      const plan = makePlan()
      view.callbacks.plan(plan)
      view.callbacks.done({ ...scope(), content: plan.content, display: '旧轮字幕', speechPlan: plan })
    } else {
      view.callbacks.done({ ...scope(), content: 'Old complete answer.', display: '旧轮字幕' })
    }
    assert.equal(requests, 1)

    now += 7000
    view.callbacks.delta({ ...scope({ seq: 72, turnId: 'next-turn' }), text: '', reset: true })
    const nextThink = view.timers.filter(t => !t.cleared && t.delay === 300).at(-1)
    assert.ok(nextThink, 'the new turn can schedule its own thinking pose')
    nextThink.fn()
    const newOwner = view.poseOwner()
    assert.ok(newOwner?.thinkingPose)
    assert.notEqual(newOwner, oldOwner)

    synthesis.resolve({ ok: false, fallback: false })
    await new Promise(resolve => setImmediate(resolve))
    await new Promise(resolve => setImmediate(resolve))

    assert.equal(oldOwner.thinkingPose, false)
    assert.equal(view.poseOwner(), newOwner, 'the old promise cleanup is owner-scoped and leaves the new pose active')
    assert.equal(newOwner.thinkingPose, true)
    assert.equal(view.stoppedPoseOwners.includes(newOwner), false, 'the old cleanup never requests cancellation of the new owner')
  })
}
