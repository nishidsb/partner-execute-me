'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const root = path.join(__dirname, '..')
const production = root
const helper = require('../src/shared/assistant-speech-plan')
const reply = require(path.join(production, 'src/shared/reply-delivery'))
const pet = fs.readFileSync(path.join(root, 'src/renderer/overlay/pet.js'), 'utf8')
const host = fs.readFileSync(path.join(root, 'src/main/assistant/index.js'), 'utf8')
function deferred () { let resolve, reject; const promise = new Promise((r, j) => { resolve = r; reject = j }); return { promise, resolve, reject } }
const tick = () => new Promise(resolve => setImmediate(resolve))
function completeResult (content = 'こんにちは。続きです。') {
  const response = { contentChars: content.length, toolCount: 0, transport: {
    sawDone: true, sawFinish: true, finishReason: 'stop', ended: 'eof', readError: false, parseErrors: 0
  } }
  return { turnId: 'turn-a', content, toolResults: [], ms: 90,
    delivery: { status: 'delivered', reason: 'text' },
    diagnostics: { status: 'delivered', reason: 'text', responses: [response] } }
}
function scope (overrides = {}) { return { seq: 41, roleId: 'a', workspace: '/workspace/a', generation: 2, ...overrides } }
function plan (overrides = {}) { const r = completeResult(); return { ...helper.freezePlan(r, r.content, scope()), ...overrides } }
function fn (source, name) {
  const start = source.indexOf('function ' + name + ' (')
  assert.ok(start >= 0)
  return source.slice(start, source.indexOf('\n}', start) + 2)
}
function renderer ({ hosted = true, voice = true, quiet = false } = {}) {
  const callbacks = {}, voices = [], shown = [], statuses = [], cancellations = [], kept = [], cleared = [], receipts = []
  const aura = {}
  for (const [api, kind] of Object.entries({ onAssistantDelta: 'delta', onAssistantTool: 'tool', onAssistantDone: 'done', onAssistantError: 'error', onAssistantSpeechPlan: 'plan' })) aura[api] = cb => { callbacks[kind] = cb }
  aura.cancelSpeech = id => cancellations.push(id)
  aura.replyDelivery = data => { receipts.push(data); return Promise.resolve({ accepted: true }) }
  const ctx = vm.createContext({
    window: { aura, replyDelivery: reply, assistantSpeechPlan: helper },
    petHosted: hosted, readReply: voice, quiet, generating: true,
    isQuiet: () => ctx.quiet, bubble: { hidden: true, textContent: '', isConnected: true, getBoundingClientRect: () => ({ width: 300, height: 60 }) }, clearTimeout () {}, syncRoamHold () {},
    document: { visibilityState: 'visible' }, requestAnimationFrame: callback => callback(),
    statusClear: () => cleared.push(true), statusSet: (...v) => statuses.push(v), TOOL_KIND: {},
    console: { warn () {} }, shown, voices, kept, reportPetDelivery () {}, stopVoice () {}
  })
  const start = pet.indexOf('  async function bubbleHoldVoice (')
  const bubble = pet.slice(start, pet.indexOf('\n  }', start) + 4)
  const chatStart = pet.indexOf('  if (window.aura.onAssistantDelta) {')
  const chatEnd = pet.indexOf('  /* ---------------- S3：', chatStart)
  assert.ok(chatEnd > chatStart)
  const configLine = pet.split('\n').find(line => line.includes('if (c && c.readReply != null)'))
  vm.runInContext(`
    let assistantSpeechCancel = () => {}, readSeq = 0, speechRequestId = null, speechBatchCaptions = false
    let bubbleSeq = 0, voiceBubbleOwner = 0, bubbleTimer = null, holdBubble = false
    const speechCancelWaiters = new Set()
    ${fn(pet, 'cancelSpeechPlayback')}
    function bubbleShow (text) { shown.push(text); bubble.textContent = text; bubble.hidden = false; bubbleSeq++ }
    function bubbleKeep (ms) { kept.push(ms) }
    function speakReplyText (content, opts) {
      cancelSpeechPlayback(true, opts?.speechPlan === true)
      return new Promise(resolve => {
        const finish = () => { speechCancelWaiters.delete(finish); resolve(true) }
        voices.push({ content, opts, finish })
        speechCancelWaiters.add(finish)
      })
    }
    ${bubble}
    ${pet.slice(chatStart, chatEnd)}
    globalThis.globalCancel = () => cancelSpeechPlayback(false)
    globalThis.config = c => { ${configLine} }
  `, ctx)
  return { callbacks, voices, shown, statuses, cancellations, kept, cleared, receipts, ctx,
    reset: s => callbacks.delta({ ...s, text: '', reset: true }),
    open: (index, text) => { voices[index].opts.onPlayingUnit?.(voices[index].content, 0); voices[index].opts.onCaption(text) },
    finish: index => voices[index].finish() }
}
function installRealReplyFunction (view) {
  const media = []
  view.ctx.cleanForSpeech = text => text
  view.ctx.splitSpeechScript = text => [{ say: text, acts: [] }]
  view.ctx.window.aura.speakReply = async () => ({ ok: true, url: 'fixture.wav' })
  view.ctx.playVoice = (_url, _speed, _vol, _env, opts) => new Promise(resolve => {
    media.push({ open: () => opts.onStart?.(), finish: () => resolve({ completed: true }) })
  })
  const start = pet.indexOf('async function speakReplyText (')
  vm.runInContext(pet.slice(start, pet.indexOf('\n}', start) + 2), view.ctx)
  return media
}
function hostTail ({ r = completeResult(), translated = '你好。后面还有。', rejectTranslation = false,
  current = () => true, config = { ttsMode: 'api', ttsProvider: 'gptsovits', readReply: true }, emit = () => {}, rewrite = null } = {}) {
  const translation = deferred(), events = [], order = [], history = [{ role: 'assistant', content: r.content }]
  let translateCalls = 0
  const session = { history, saveHistory () {}, translate: async content => { translateCalls++; order.push('translate'); const value = await translation.promise; if (rejectTranslation) throw Error('subtitle-offline'); return value } }
  const ctx = vm.createContext({
    channel: 'desktop', questionScope: () => scope(), questionSenders: () => [],
    questionReceipts: require('../src/main/assistant/replyReceipt').create({ current: () => scope(), classify: () => 'tell', confirm: () => false }),
    r, lang: { reply: 'ja', sub: 'zh' }, isVoice: false, t: 'question', seq: 41, speechScope: scope(),
    session, LANG_NAME: { zh: '中文' }, langMismatch: () => true, chatResult: 'done',
    companionCfg: () => config, turnIsCurrent: current, staleTurn: () => ({ stale: true }), log () {},
    bcastAll: (channel, value) => { order.push(channel); events.push({ channel, value }); emit(channel, value) },
    require: name => {
      if (name === '../../shared/reply-delivery') return reply
      if (name === '../../shared/assistant-speech-plan') return helper
      if (name === '../petBridge') return { peelActMarks: text => ({ bare: text, rewrap: text => text }) }
      if (name === '../companion/autonomy') return { detangleCloseLine: async text => rewrite || text }
      if (name === '../companion/presenceClaims') return { clean: text => text }
      throw Error('unexpected dependency ' + name)
    }
  })
  const start = host.indexOf('    const silentReply = isVoice &&')
  const end = host.indexOf('    // 0.90.0（DC 任务书', start)
  assert.ok(start > 0 && end > start)
  vm.runInContext('globalThis.run = async () => {\n' + host.slice(start, end) + '\nreturn {content:r.content,display}\n}', ctx)
  const pending = ctx.run()
  return { events, order, history, pending, get translateCalls () { return translateCalls }, release: () => translation.resolve(translated) }
}

test('terminal gate refuses retained/unknown/incomplete/filter/tool bodies; permits documented complete stop', () => {
  assert.equal(helper.terminalComplete(completeResult()), true)
  const cases = [r => { delete r.diagnostics }, r => { r.delivery.reason = 'partial-retained' },
    r => { r.diagnostics.responses[0].transport.readError = true },
    r => { r.diagnostics.responses[0].transport.parseErrors = 1 },
    r => { r.diagnostics.responses[0].transport.sawFinish = false },
    r => { r.diagnostics.responses[0].transport.finishReason = 'length' },
    r => { r.diagnostics.responses[0].transport.finishReason = 'content_filter' },
    r => { r.diagnostics.responses[0].transport.ended = 'stream-error' },
    r => { r.diagnostics.responses[0].toolCount = 1 },
    r => { r.diagnostics.responses.unshift({ ...r.diagnostics.responses[0], transport: { ...r.diagnostics.responses[0].transport, readError: true } }) }]
  for (const change of cases) { const r = completeResult(); change(r); assert.equal(helper.freezePlan(r, r.content, scope()), null) }
})

test('production Fish host freezes the whole final body before translation; late display refreshes the playing bubble without replay', async () => {
  const view = renderer(); view.reset(scope())
  const h = hostTail({ r: completeResult('旧正文。'), rewrite: 'こんにちは。続きです。', config: { ttsMode: 'api', ttsProvider: 'fish', readReply: true }, emit: (channel, value) => {
    if (channel === 'assistant:speech-plan') view.callbacks.plan(value)
    if (channel === 'assistant:done') view.callbacks.done(value)
  } })
  await tick()
  assert.equal(h.translateCalls, 1)
  assert.deepEqual(h.order.slice(0, 2), ['assistant:speech-plan', 'translate'])
  assert.equal(view.voices.length, 1); assert.equal(view.voices[0].content, 'こんにちは。続きです。')
  assert.equal(view.shown.length, 0)
  view.open(0, 'こんにちは。続きです。')
  h.release(); const done = await h.pending
  assert.equal(done.content, 'こんにちは。続きです。'); assert.equal(done.display, '你好。后面还有。')
  assert.equal(h.history[0].content, 'こんにちは。続きです。'); assert.equal(h.history[0].sub, '你好。后面还有。')
  assert.equal(view.voices.length, 1); assert.deepEqual(view.shown, ['こんにちは。続きです。', '你好。后面还有。'])
  assert.equal(view.ctx.bubble.textContent, '你好。后面还有。')
  view.finish(0); await tick()
  assert.equal(view.voices.length, 1)
})

test('translated display arriving before onplaying remains hidden during synthesis and is the first visible caption', async () => {
  const view = renderer(); const media = installRealReplyFunction(view)
  view.reset(scope())
  const p = plan(); view.callbacks.plan(p)
  await tick(); assert.equal(media.length, 1)
  view.callbacks.done({ ...p, speechPlan: p, display: '开播前已就绪的完整译文' })
  assert.deepEqual(view.shown, [])
  media[0].open()
  assert.deepEqual(view.shown, ['开播前已就绪的完整译文'])
  media[0].finish(); await tick()
  assert.equal(media.length, 1)
})

test('translated plan captions acknowledge displayed questions both before and after onplaying without a second voice request', async () => {
  for (const translationFirst of [true, false]) {
    const view = renderer(); const media = installRealReplyFunction(view)
    view.reset(scope())
    const ticket = { receiptId: 'question-caption-' + translationFirst }
    const p = plan({ questionReceipt: ticket }); view.callbacks.plan(p)
    await tick()
    const done = () => view.callbacks.done({ ...p, speechPlan: p, display: '你现在还好吗？', questionReceipt: ticket })
    if (translationFirst) done()
    media[0].open()
    if (!translationFirst) done()
    assert.equal(view.ctx.bubble.textContent, '你现在还好吗？')
    const displayed = view.receipts.filter(r => r.phase === 'displayed')
    assert.ok(displayed.length >= 1, 'translated caption has a displayed receipt')
    assert.equal(displayed.at(-1).receiptId, ticket.receiptId)
    assert.equal(view.receipts.filter(r => r.phase === 'playback-started').length, 1)
    assert.equal(media.length, 1)
    media[0].finish(); await tick()
  }
})

test('subtitle backfill rejects any mismatched seq, turnId, roleId, workspace or generation', async () => {
  for (const mismatch of [{ seq: 42 }, { turnId: 'old-turn' }, { roleId: 'b' }, { workspace: '/workspace/b' }, { generation: 3 }]) {
    const view = renderer(); const media = installRealReplyFunction(view)
    view.reset(scope()); const p = plan(); view.callbacks.plan(p)
    await tick(); media[0].open()
    view.callbacks.done({ ...p, speechPlan: p, display: '错误身份的译文', ...mismatch })
    assert.equal(media.length, 1)
    assert.ok(!view.shown.includes('错误身份的译文'), JSON.stringify(mismatch))
    media[0].finish(); await tick()
  }
})

test('thinking state survives plan synthesis and early done, then clears on real onplaying', async () => {
  const view = renderer(); const media = installRealReplyFunction(view)
  view.reset(scope())
  const clears = view.cleared.length
  const p = plan(); view.callbacks.plan(p)
  await tick()
  assert.equal(view.cleared.length, clears, 'offering finalized speech does not end thinking during synthesis')
  view.callbacks.done({ ...p, speechPlan: p, display: '完整译文' })
  assert.equal(view.cleared.length, clears, 'done with a pending planned voice preserves synthesis state')
  assert.deepEqual(view.shown, [])
  media[0].open()
  assert.equal(view.cleared.length, clears + 1, 'real onplaying ends the waiting state')
  assert.deepEqual(view.shown, ['完整译文'])
  media[0].finish(); await tick()
})

test('failed synthesis and cancellation clear state without revealing late translated captions or restarting audio', async () => {
  for (const cancelled of [false, true]) {
    const view = renderer(); const media = installRealReplyFunction(view)
    const synthesis = deferred()
    view.ctx.window.aura.speakReply = () => synthesis.promise
    view.reset(scope()); const clears = view.cleared.length
    const p = plan(); view.callbacks.plan(p)
    view.callbacks.done({ ...p, speechPlan: p, display: '合成期收到的译文' })
    assert.equal(view.cleared.length, clears)
    if (cancelled) view.ctx.globalCancel()
    synthesis.resolve(cancelled ? { ok: true, url: 'stale.wav' } : { ok: false, fallback: false })
    await tick(); await tick()
    assert.ok(view.cleared.length > clears)
    view.callbacks.done({ ...p, speechPlan: p, display: '失败后才到的译文' })
    assert.deepEqual(view.shown, [])
    assert.equal(media.length, 0)
  }
})

test('subtitle translator throws after speech started: production host still publishes complete done with original display, no replay', async () => {
  const view = renderer(); view.reset(scope())
  const h = hostTail({ rejectTranslation: true, emit: (channel, value) => {
    if (channel === 'assistant:speech-plan') view.callbacks.plan(value)
    if (channel === 'assistant:done') view.callbacks.done(value)
  } })
  await tick(); view.open(0, completeResult().content); h.release(); await h.pending
  assert.equal(h.events.filter(e => e.channel === 'assistant:done').length, 1)
  assert.equal(h.events.at(-1).value.display, completeResult().content)
  assert.equal(view.voices.length, 1); assert.ok(view.shown.every(text => text === completeResult().content))
  view.finish(0)
})

test('duplicate plan and duplicate done never repeat speech; missing/malformed metadata cannot fall back to replay', async () => {
  for (const invalid of ['missing', 'malformed', 'changed']) {
    const view = renderer(); view.reset(scope()); const p = plan()
    view.callbacks.plan(p); view.callbacks.plan(p)
    const done = { ...scope(), turnId: p.turnId, content: p.content, display: '全文译文', speechPlan: p }
    if (invalid === 'missing') delete done.speechPlan
    if (invalid === 'malformed') done.speechPlan = { content: p.content }
    if (invalid === 'changed') done.content += '变更'
    view.callbacks.done(done); view.callbacks.done(done)
    assert.equal(view.voices.length, 1); assert.deepEqual(view.shown, [])
    assert.ok(view.statuses.some(s => String(s[1]).includes('台词已变化')))
    await tick()
  }
  const view = renderer(); view.reset(scope()); const p = plan(); view.callbacks.plan(p)
  const done = { ...p, speechPlan: p, display: '全文字幕' }
  view.callbacks.done(done); view.callbacks.done(done); assert.equal(view.voices.length, 1)
  view.finish(0)
})

test('new message and role A→B→A discard old plan, done and delayed captions', async () => {
  const view = renderer(); view.reset(scope()); const p = plan(); view.callbacks.plan(p)
  view.reset(scope({ seq: 42, roleId: 'b', workspace: '/workspace/b', generation: 3 }))
  view.reset(scope({ seq: 43, generation: 4 }))
  view.callbacks.plan(p); view.callbacks.done({ ...p, speechPlan: p })
  view.open(0, '旧字幕'); await tick()
  assert.equal(view.voices.length, 1); assert.deepEqual(view.shown, [])
  const fresh = plan({ ...scope({ seq: 43, generation: 4 }), turnId: 'turn-new' })
  view.callbacks.plan(fresh); assert.equal(view.voices.length, 2); view.open(1, '新字幕'); view.finish(1)
  assert.deepEqual(view.shown, ['新字幕'])
})

const historyCleared = { historyCleared: true, silent: true, content: '', display: '' }

test('history clearing releases the overlay before a delta; late microphone replies cannot release a new send', async () => {
  const view = renderer(), old = deferred()
  view.ctx.petVoiceSendSeq = 0
  view.ctx.window.aura.petChatSend = () => old.promise
  vm.runInContext(fn(pet, 'sendPetVoice') + '\nsendPetVoice("old")', view.ctx)
  view.callbacks.done(historyCleared)
  assert.equal(view.ctx.generating, false)
  view.reset(scope({ seq: 42 }))
  old.resolve({ stale: true, ok: false })
  await tick()
  assert.equal(view.ctx.generating, true)
  view.callbacks.done({ ...scope({ seq: 42 }), silent: true })
  assert.equal(view.ctx.generating, false)
})

test('history clearing during subtitle translation retires the plan, its receipt and the caption', async () => {
  const view = renderer(), frames = []
  view.ctx.requestAnimationFrame = callback => frames.push(callback)
  const p = plan({ questionReceipt: { turnId: 'turn-a' } })
  view.reset(scope())
  view.callbacks.plan(p)
  view.open(0, '旧字幕')
  assert.equal(view.ctx.bubble.hidden, false)
  view.callbacks.done(historyCleared)
  assert.equal(view.ctx.generating, false)
  assert.equal(view.ctx.bubble.hidden, true)
  view.callbacks.plan(p)
  view.callbacks.done({ ...p, display: '迟到字幕' })
  assert.equal(view.voices.length, 1)
  view.reset(scope({ seq: 42 }))
  view.open(0, '再次迟到')
  view.finish(0)
  await tick()
  for (const draw of frames) draw()
  assert.deepEqual(view.receipts.map(r => r.phase), ['playback-started'])
  assert.deepEqual(view.shown, ['旧字幕'])
  assert.equal(view.ctx.generating, true)
  view.callbacks.done({ ...scope({ seq: 42 }), content: '新正文' })
  assert.equal(view.voices.length, 2)
  view.finish(1)
})

test('history clearing leaves autonomous speech alone and retires streamed chat text', () => {
  const view = renderer({ voice: false })
  view.reset(scope())
  view.callbacks.delta({ seq: 41, text: '写了一半' })
  view.callbacks.done(historyCleared)
  assert.equal(view.ctx.bubble.hidden, true)
  vm.runInContext("cancelSpeechPlayback(); speechRequestId = 'autonomous'; bubbleShow('自主发言')", view.ctx)
  view.callbacks.done(historyCleared)
  assert.equal(view.ctx.bubble.hidden, false)
  assert.equal(view.ctx.bubble.textContent, '自主发言')
  assert.deepEqual(view.cancellations, [])
})

test('history clearing releases the companion composer and removes the unfinished reply', () => {
  const panel = fs.readFileSync(path.join(root, 'src/renderer/companion/app.js'), 'utf8')
  const start = panel.indexOf('  A.onDone('), end = panel.indexOf('  A.onError(', start)
  let done, removed = false, reset = false, busy = true
  const ctx = vm.createContext({ A: { onDone: fn => { done = fn } }, setBusy: b => { busy = b },
    $: () => null, lastDeltaSeq: 41, pendingAi: { remove: () => { removed = true } }, aiTyper: { reset: () => { reset = true } } })
  vm.runInContext(panel.slice(start, end), ctx)
  done(historyCleared)
  assert.ok(removed && reset && !busy)
  assert.equal(ctx.pendingAi, null)
  assert.equal(ctx.lastDeltaSeq, null)
})

test('not hosted, readReply off and quiet plans cannot reveal missed speech after becoming voice enabled', async () => {
  for (const options of [{ hosted: false }, { voice: false }, { quiet: true }]) {
    const view = renderer(options); view.reset(scope()); const p = plan(); view.callbacks.plan(p)
    assert.equal(view.voices.length, 0)
    view.ctx.petHosted = true; view.ctx.readReply = true; view.ctx.quiet = false
    view.callbacks.done({ ...p, speechPlan: p, display: '完整译文' })
    assert.equal(view.voices.length, 0)
    assert.deepEqual(view.shown, [], 'currently voice-enabled bubble must wait for actual onplaying')
  }
})

test('persistent text-only or quiet mode keeps readable done text without requesting a voice', () => {
  for (const options of [{ voice: false }, { quiet: true }]) {
    const view = renderer(options); view.reset(scope()); const p = plan(); view.callbacks.plan(p)
    const clears = view.cleared.length
    view.callbacks.done({ ...p, speechPlan: p, display: '完整译文' })
    assert.equal(view.voices.length, 0); assert.deepEqual(view.shown, ['完整译文'])
    assert.ok(view.cleared.length > clears, 'voice-disabled completion clears thinking')
  }
  const hidden = renderer({ hosted: false }); hidden.reset(scope()); const p = plan(); hidden.callbacks.plan(p)
  hidden.callbacks.done({ ...p, speechPlan: p, display: '完整译文' })
  assert.deepEqual(hidden.shown, [])
})

test('readReply config/global cancellation and current errors revoke voice and ignore late segment captions', async () => {
  for (const kind of ['config', 'global', 'error']) {
    const view = renderer(); view.reset(scope()); const p = plan(); view.callbacks.plan(p)
    if (kind === 'config') view.ctx.config({ readReply: false })
    if (kind === 'global') view.ctx.globalCancel()
    if (kind === 'error') view.callbacks.error({ seq: 41, message: 'failed' })
    view.open(0, '迟到字幕'); view.callbacks.done({ ...p, speechPlan: p, display: '不可抢跑的全文' }); await tick()
    assert.deepEqual(view.shown, []); assert.equal(view.voices.length, 1)
  }
})

test('a conflicting duplicate plan stops the old plan; reloaded overlay never replays unseen plan from done', async () => {
  const view = renderer(); view.reset(scope()); const p = plan(); view.callbacks.plan(p)
  view.callbacks.plan({ ...p, content: '修改后的内容。' })
  view.callbacks.done({ ...p, speechPlan: p }); view.open(0, '旧的迟到字幕'); await tick()
  assert.equal(view.voices.length, 1); assert.deepEqual(view.shown, [])
  const reloaded = renderer(); reloaded.callbacks.done({ ...p, speechPlan: p, display: '全文' })
  assert.equal(reloaded.voices.length, 0); assert.deepEqual(reloaded.shown, [])
})

test('real production speakReplyText startup preserves legacy and prepared-plan bubble ownership', async () => {
  const view = renderer(); const media = installRealReplyFunction(view)
  view.reset(scope()); view.callbacks.done({ ...scope(), content: 'legacy reply', display: '普通字幕' })
  await tick(); assert.equal(media.length, 1); media[0].open(); media[0].finish(); await tick()
  assert.deepEqual(view.shown, ['普通字幕'], 'internal start cancellation must not invalidate its own bubble')
  view.reset(scope({ seq: 42 })); const p = plan({ seq: 42 }); view.callbacks.plan(p)
  await tick(); assert.equal(media.length, 2); media[1].open(); media[1].finish(); await tick()
  view.callbacks.done({ ...p, speechPlan: p, display: '整段译文' })
  assert.equal(media.length, 2); assert.deepEqual(view.shown, ['普通字幕', p.content, '整段译文'])
  assert.equal(view.kept.at(-1), 1800, 'backfill after playback retains the normal closing timeout')
})

test('a finished short audio accepts translated display while its bubble is visible, but never resurrects a hidden bubble', async () => {
  for (const hidden of [false, true]) {
    const view = renderer(); const media = installRealReplyFunction(view)
    view.reset(scope()); const p = plan(); view.callbacks.plan(p)
    await tick(); media[0].open(); media[0].finish(); await tick()
    assert.deepEqual(view.shown, [p.content])
    if (hidden) view.ctx.bubble.hidden = true
    view.callbacks.done({ ...p, speechPlan: p, display: '短语音播完才到的译文' })
    assert.equal(media.length, 1)
    assert.deepEqual(view.shown, hidden ? [p.content] : [p.content, '短语音播完才到的译文'])
    assert.equal(view.ctx.bubble.hidden, hidden)
    if (!hidden) assert.equal(view.kept.at(-1), 1800)
  }
})

test('main-chat final speech synthesizes one full paragraph before starting one playback', async () => {
  const view = renderer(); const media = installRealReplyFunction(view)
  const synthesis = deferred(), requests = [], batches = []
  view.ctx.window.aura.openSpeechSession = () => ({ ok: true })
  view.ctx.speakScriptBatch = (...args) => { batches.push(args); return Promise.resolve(true) }
  view.ctx.window.aura.speakReply = (text, requestId) => {
    requests.push({ text, requestId })
    return synthesis.promise
  }

  view.reset(scope())
  const p = plan({ content: '第一句完整的话。第二句也完整。' })
  view.callbacks.plan(p)
  await tick()
  assert.deepEqual(requests.map(request => request.text), [p.content], 'one synthesis request receives the complete finalized paragraph')
  assert.equal(batches.length, 0, 'the main-chat plan bypasses per-sentence batch playback')
  assert.equal(media.length, 0, 'playback waits for the complete synthesis result')

  synthesis.resolve({ ok: true, url: 'fixture-whole-paragraph.wav' })
  await tick()
  assert.equal(media.length, 1, 'the full paragraph is played as one audio file')
  assert.deepEqual(view.shown, [], 'the caption remains hidden until the audio actually starts')
  media[0].open()
  assert.deepEqual(view.shown, [p.content], 'the whole paragraph appears at the real playback start')
  media[0].finish()
  await tick()
  assert.equal(media.length, 1, 'finishing the full audio does not trigger a second synthesis or playback')
})

test('main-chat done fallback without a speech plan also synthesizes the full paragraph once', async () => {
  const view = renderer(); const media = installRealReplyFunction(view)
  const synthesis = deferred(), requests = [], batches = []
  view.ctx.window.aura.openSpeechSession = () => ({ ok: true })
  view.ctx.speakScriptBatch = (...args) => { batches.push(args); return Promise.resolve(true) }
  view.ctx.window.aura.speakReply = (text, requestId) => {
    requests.push({ text, requestId })
    return synthesis.promise
  }

  view.reset(scope())
  const clears = view.cleared.length
  const content = '工具完成后，第一句回复。接下来是第二句。'
  const display = '工具完成后的完整译文。'
  view.callbacks.done({ ...scope(), content, display })
  await tick()
  assert.deepEqual(requests.map(request => request.text), [content], 'done fallback sends the complete reply to one TTS request')
  assert.equal(batches.length, 0, 'done fallback bypasses per-sentence batch playback even when batch IPC exists')
  assert.equal(media.length, 0, 'the bubble and audio wait for complete synthesis')
  assert.equal(view.cleared.length, clears, 'done-only speech keeps thinking during synthesis')

  synthesis.resolve({ ok: true, url: 'fixture-done-paragraph.wav' })
  await tick()
  assert.equal(media.length, 1)
  media[0].open()
  assert.equal(view.cleared.length, clears + 1, 'done-only speech clears thinking at real onplaying')
  assert.deepEqual(view.shown, [display], 'the full transcript caption appears only at actual playback start')
  media[0].finish()
  await tick()
  assert.equal(media.length, 1)
})

test('done-only failed synthesis clears thinking without starting any audio', async () => {
  const view = renderer(); const media = installRealReplyFunction(view)
  const synthesis = deferred()
  view.ctx.window.aura.speakReply = () => synthesis.promise
  view.reset(scope()); const clears = view.cleared.length
  view.callbacks.done({ ...scope(), content: '工具轮最终完整正文', display: '完整字幕' })
  assert.equal(view.cleared.length, clears)
  synthesis.resolve({ ok: false, fallback: false })
  await tick(); await tick()
  assert.ok(view.cleared.length > clears)
  assert.equal(media.length, 0)
})

test('a cancelled full-paragraph synthesis cannot start stale audio when its result arrives late', async () => {
  const view = renderer(); const media = installRealReplyFunction(view)
  const synthesis = deferred(), requests = [], cancellations = []
  view.ctx.window.aura.cancelSpeech = requestId => cancellations.push(requestId)
  view.ctx.window.aura.speakReply = (text, requestId) => {
    requests.push({ text, requestId })
    return synthesis.promise
  }
  view.reset(scope())
  const p = plan({ content: '这段完整正文会在取消后才合成完成。' })
  view.callbacks.plan(p)
  await tick()
  assert.equal(requests.length, 1)
  assert.equal(media.length, 0)

  vm.runInContext('cancelSpeechPlayback()', view.ctx)
  assert.deepEqual(cancellations, [requests[0].requestId])
  synthesis.resolve({ ok: true, url: 'stale-whole-paragraph.wav' })
  await tick()
  await tick()
  assert.equal(media.length, 0, 'late synthesis is discarded after the reply owner is cancelled')
  assert.deepEqual(view.shown, [])
})

test('cancellation before plan offer blocks its late arrival and done; ordinary deltas never start a plan', () => {
  const view = renderer(); view.reset(scope()); view.callbacks.delta({ seq: 41, text: '完整但未经确认的草稿。' })
  assert.equal(view.voices.length, 0)
  view.ctx.globalCancel(); const p = plan(); view.callbacks.plan(p); view.callbacks.done({ ...p, speechPlan: p })
  assert.equal(view.voices.length, 0); assert.deepEqual(view.shown, [])
})

test('failed planned speech never dumps the full unspoken reply or retries it from done', async () => {
  const view = renderer(); view.reset(scope()); const p = plan(); view.callbacks.plan(p)
  view.finish(0); await tick()
  view.callbacks.done({ ...p, speechPlan: p, display: '未开口的完整译文' })
  assert.equal(view.voices.length, 1); assert.deepEqual(view.shown, [])
})

test('partial and non-API paths stay done-only; every API route may overlap translation and stale tails produce no done', async () => {
  const partial = completeResult(); partial.delivery.reason = 'partial-retained'
  const h = hostTail({ r: partial }); await tick(); assert.equal(h.events.length, 0); h.release(); await h.pending
  assert.equal(h.events[0].channel, 'assistant:done'); assert.equal(h.events[0].value.speechPlan, undefined)
  for (const ttsProvider of ['fish', 'openai', 'gptsovits']) {
    const api = hostTail({ config: { ttsMode: 'api', ttsProvider, readReply: true } })
    await tick()
    assert.deepEqual(api.order.slice(0, 2), ['assistant:speech-plan', 'translate'], ttsProvider)
    api.release(); await api.pending
    assert.equal(api.events.filter(e => e.channel === 'assistant:speech-plan').length, 1)
  }
  for (const config of [{ ttsMode: 'system', readReply: true }, { ttsMode: 'api', ttsProvider: 'fish', readReply: false }]) {
    const disabled = hostTail({ config }); await tick(); assert.equal(disabled.events.length, 0)
    disabled.release(); await disabled.pending
    assert.equal(disabled.events[0].channel, 'assistant:done')
    assert.equal(disabled.events[0].value.speechPlan, undefined)
  }
  let live = true; const stale = hostTail({ current: () => live }); await tick(); live = false; stale.release()
  assert.equal((await stale.pending).stale, true); assert.equal(stale.events.filter(e => e.channel === 'assistant:done').length, 0)
  const effective = { ttsMode: 'api', ttsProvider: 'gptsovits', readReply: true }
  const changed = hostTail({ config: effective }); effective.readReply = false
  await tick(); assert.equal(changed.events.length, 0, 'late effective configuration is checked after body rewrite')
  changed.release(); await changed.pending
})

test('host final-text plan is offered for a complete API reply as soon as final text is validated', async () => {
  const h = hostTail({
    config: { ttsMode: 'api', ttsProvider: 'gptsovits', readReply: true },
    translated: 'unused'
  })
  // The fixture's language mismatch keeps the translation seam present; the
  // production host now emits the plan as soon as the complete API final text
  // is validated, before that independent subtitle request is released.
  await tick()
  const planEvents = h.events.filter(e => e.channel === 'assistant:speech-plan')
  assert.equal(planEvents.length, 1)
  assert.equal(planEvents[0].value.content, 'こんにちは。続きです。')
  h.release()
  const result = await h.pending
  assert.equal(result.content, 'こんにちは。続きです。')
  assert.equal(h.events.filter(e => e.channel === 'assistant:done').length, 1)
})

test('a reply that used tools stays done-only and never receives a final-text speech plan', async () => {
  const r = completeResult()
  r.toolResults = [{ name: 'calc', result: '2' }]
  const h = hostTail({ r, config: { ttsMode: 'api', ttsProvider: 'gptsovits', readReply: true } })
  await tick()
  assert.equal(h.events.filter(e => e.channel === 'assistant:speech-plan').length, 0)
  h.release()
  await h.pending
  assert.equal(h.events.filter(e => e.channel === 'assistant:done').length, 1)
})

test('new messages and history clearing invalidate a previous host continuation; empty input does not', () => {
  const entry = host.slice(host.indexOf('async function handleSend ('), host.indexOf('  const isVoice = voice === true', host.indexOf('async function handleSend (')))
  const session = { historyEpoch: 0 }
  const ctx = vm.createContext({ ready: true, roleGeneration: 2, replySendGeneration: 0, getSession: () => ({ session }),
    getProvider: () => ({ baseUrl: 'https://synthetic.invalid/v1' }),
    isLocalModelEndpoint: () => false,
    cfgMod: { getConfig: () => ({ currentRole: 'a' }) }, workspaceDirFor: id => '/workspace/' + id,
    require: name => name === '../companion/inferBus'
      ? { singleton: { cancelBackground () {}, isGameActiveNow: () => false } }
      : { createTurnScope: (id, resolve, generation) => ({ roleId: id, workspace: resolve(id), generation, isCurrent: (current, gen) => current === id && gen === generation }) } })
  vm.runInContext(entry + '\nreturn turnIsCurrent\n}\nglobalThis.begin = handleSend', ctx)
  return (async () => {
    const first = await ctx.begin(null, 'first'); assert.equal(first(), true)
    const empty = await ctx.begin(null, ''); assert.equal(empty.ok, false); assert.equal(first(), true)
    const second = await ctx.begin(null, 'second'); assert.equal(first(), false); assert.equal(second(), true)
    session.historyEpoch++
    assert.equal(second(), false)
  })()
})
