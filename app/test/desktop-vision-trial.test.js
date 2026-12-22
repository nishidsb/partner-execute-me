'use strict'
const test = require('node:test'), assert = require('node:assert/strict'), crypto = require('node:crypto'), path = require('node:path'), fs = require('node:fs')
const policy = require('../src/main/companion/desktopVisionTrial'), vision = require('../src/main/companion/desktopVision')
const { create } = require('../src/main/companion/desktopAwareness'), { createInferBus } = require('../src/main/companion/inferBus')
const hash = b => crypto.createHash('sha256').update(b).digest('hex')
function entry () {
  const runtime = process.execPath, guardian = path.resolve(__dirname, '../resources/desktop-vision-guard-win.exe')
  return { id: 'fixture', label: 'fixture', mode: 'revocable-assistance', eligible: true, family: 'qwen35-08', backend: 'ollama-native', profile: 'cpu',
    threads: 2, context: 2048, batch: 32, longEdge: 512, gpuLayers: 0, maxTokens: 24, modelId: 'qwen3.5:0.8b', output: 'label-json', prompt: 'fixture', promptSha256: hash('fixture'),
    quality: { correct: 28, total: 40 }, evidence: { manifestSha256: 'a'.repeat(64), run: 'frozen-fixture' }, cost: { hotP95Ms: 9000 },
    minIntervalMs: 30000, perMinute: 2, idleTtlMs: 60000, allowGameCpu: true, runtime, modelsDirectory: path.dirname(runtime), digest: 'a'.repeat(64),
    guardianSha256: hash(fs.readFileSync(guardian)), artifacts: [{ role: 'runtime', path: runtime, sha256: 'b'.repeat(64) }, { role: 'model', path: runtime, sha256: 'b'.repeat(64) }, { role: 'projector', path: runtime, sha256: 'b'.repeat(64) }] }
}
function approval (e = entry()) { return { ...e, ok: true, trial: true, ownedBackend: true, model: e.modelId, gameCpuOptIn: true } }
test('70% trial is separately opt-in; exact 70 passes, 67.5 fails; no latency veto or official approval change', () => {
  const e = entry(), records = { schema: 1, mode: e.mode, defaultId: e.id, entries: [e] }
  assert.equal(policy.approved({}, records).ok, false)
  assert.equal(policy.approved({ desktopAwarenessTrialOn: true }, records).ok, true)
  assert.equal(policy.validateEntry({ ...e, quality: { correct: 27, total: 40 } }), false)
  for (const patch of [{ threads: 4 }, { gpuLayers: 1 }, { prompt: 'changed' }, { artifacts: [] }]) assert.equal(policy.validateEntry({ ...e, ...patch }), false)
  assert.equal(vision.approved().ok, false)
  assert.equal(vision.resolveApproval({ desktopAwarenessTrialOn: true, desktopAwarenessTrialId: 'missing' }).ok, false)
})
test('strict bus retains default game 0; including validated owned CPU opt-in', async () => {
  const bus = createInferBus(), a = approval(); let calls = 0
  bus.setGameProbe(() => true, { holdMs: 0 })
  for (const opts of [{}, { trialApproval: { ...a, threads: 4 } }, { trialApproval: { ...a, gameCpuOptIn: false } }]) await bus.runAutoVision(() => ++calls, opts)
  assert.equal(calls, 0)
  await bus.runAutoVision(() => ++calls, { trialApproval: a }); assert.equal(calls, 0)
  bus._reset()
})
test('fusion retains raw errors separately, withdraws dark/own/corrected and never claims reading from a frame', () => {
  for (const evidence of [{ own: true }, { corrected: true }, { quality: { darkFraction: 1, grayStd: 0 } }]) assert.equal(policy.fuse('game', evidence).adopted, false)
  assert.equal(policy.fuse('editor').phase, 'unknown')
  assert.equal(require('../src/main/companion/desktopAwareness').visualCandidate({ scene: 'editor', phase: 'editing' }, true).phase, 'unknown')
  const q = require('../src/main/companion/desktopVisionPixels').quality(Buffer.alloc(64 * 4)); assert.equal(q.darkFraction, 1)
})
test('existing human sequence schedules bounded changes; identical frame submits zero extra requests, busy/game remains quiet', async () => {
  let t = 1000000, seq = 1, calls = 0, captures = 0
  const cfg = { desktopAwarenessOn: true, watchEnabled: true, desktopAwarenessVisual: true, desktopAwarenessGameCpuTrial: true }
  const a = create({ cfgGet: () => cfg, approval: () => approval(), role: () => 'r', now: () => t,
    capture: async o => { captures++; assert.equal(o.maxEdge, 512); return { image: 'data:image/png;base64,AA==', hash: '00000000ffffffff' } },
    visual: async (image, o) => { calls++; o.onRequest(); return { ok: true, trial: true, value: { scene: 'game', phase: 'editing' }, backendStopped: true } } })
  let game = false
  const tick = (ms = 1000) => { t += ms; a.sample({ at: t, fg: { name: game ? 'starrail' : 'code', hwnd: '1' }, input: { available: true, humanIdleMs: 1, humanSeq: seq }, gameMode: game }) }
  tick(); tick(); await a.drain(); assert.equal(calls, 1)
  for (let i = 0; i < 5; i++) { seq++; tick(); await a.drain() } assert.equal(captures, 1)
  seq++; tick(30000); await a.drain(); assert.equal(captures, 2); assert.equal(calls, 1)
  assert.match(a.block({ proactive: true }), /visible-content-only/)
  assert.doesNotMatch(a.block({ proactive: true }), /"phase":"(?:reading|editing|menu)"/)
  a.onUserText('不是游戏，你看错屏幕了'); assert.ok(!a.block({ userText: '屏幕' }).includes('local-vision'))
  game = true; seq++; tick(31000); tick(); await a.drain(); assert.equal(captures, 2); assert.equal(calls, 1)
  cfg.desktopAwarenessGameCpuTrial = false; seq++; tick(); await a.drain(); assert.equal(calls, 1)
  a.stop()
})
test('private backend abort cannot resume until kernel job stop proof; confirmed stop allows new latest request', async () => {
  const e = entry(), a = approval(e), file = process.execPath
  e.artifacts = a.artifacts = e.artifacts.map(f => ({ ...f, path: file, sha256: hash(fs.readFileSync(file)) }))
  let owners = 0, posts = 0, resolveStop, abortRequest
  const records = [], backend = require('../src/main/companion/desktopVisionTrialBackend').create({
    createOwned: () => { owners++; return { started: Promise.resolve({ rootPid: 1 }), metrics: async () => ({ activeProcesses: 1, availableMemoryBytes: 8 * 1024 ** 3 }), stop: () => records[owners - 1] ||= new Promise(r => { resolveStop = () => r({ backendStopped: true, activeProcesses: 0, rootExited: true }) }) } },
    fetchImpl: async (url, o = {}) => {
      if (url.endsWith('/api/tags')) return { json: async () => ({ models: [{ name: a.modelId, digest: a.digest }] }) }
      if (!o.method) return { ok: true }
      posts++; if (posts === 1) return new Promise((resolve, reject) => { abortRequest = () => reject(Error('aborted')); o.signal.addEventListener('abort', abortRequest, { once: true }) })
      return { ok: true, json: async () => ({ model: a.modelId, done: true, message: { content: '"editor"' } }) }
    } })
  const controller = new AbortController(), image = 'data:image/png;base64,AA=='
  const first = backend.describe(image, { signal: controller.signal, allowed: () => true }, a)
  while (!abortRequest) await new Promise(r => setImmediate(r))
  controller.abort(); await new Promise(r => setImmediate(r))
  const denied = await backend.describe(image, { allowed: () => true }, a); assert.equal(denied.reason, 'single-flight'); assert.equal(posts, 1)
  resolveStop(); assert.equal((await first).backendStopped, true)
  const next = await backend.describe(image, { allowed: () => true }, a); assert.equal(next.value.scene, 'editor'); assert.equal(owners, 2)
  const disposal = backend.dispose(); await new Promise(r => setImmediate(r)); resolveStop(); await disposal
})
test('source timeout/switch/pause/game all discard old output and resume latest only after confirmed stop', async () => {
  for (const reason of ['timeout', 'switch', 'pause', 'game']) {
    let t = 1000000, n = 0, done, signal
    const cfg = { desktopAwarenessOn: true, watchEnabled: true, desktopAwarenessVisual: true }, a = create({ cfgGet: () => cfg, approval: () => approval(), role: () => 'r', now: () => t,
      limits: { timeoutMs: reason === 'timeout' ? 15 : 5000 }, capture: async () => ({ image: 'fixture', hash: n ? 'ffffffff00000000' : '00000000ffffffff' }),
      visual: async (image, o) => { n++; o.onRequest(); if (n === 1) { signal = o.signal; return new Promise(resolve => { done = () => resolve({ ok: true, value: { scene: 'browser' }, backendStopped: true }) }) } return { ok: true, value: { scene: 'editor' }, backendStopped: true } } })
    const tick = (hwnd = '1', extra = {}) => { t += 1000; a.sample({ at: t, fg: { name: 'code', hwnd }, input: { available: true, humanIdleMs: 1 }, ...extra }) }
    tick(); tick(); const old = a.drain(); while (!done) await new Promise(r => setImmediate(r))
    if (reason === 'timeout') await new Promise(r => setTimeout(r, 30))
    if (reason === 'switch') tick('2')
    if (reason === 'pause') { cfg.desktopAwarenessPaused = true; tick() }
    if (reason === 'game') tick('3', { gameMode: true })
    assert.equal(signal.aborted, true, reason)
    await a.drain(); assert.equal(n, 1, reason + ' must not overlap unconfirmed old backend')
    done(); await old; assert.equal(a.status().counts.accepted, 0)
    cfg.desktopAwarenessPaused = false; t += 61000; tick('4'); tick('4'); await a.drain()
    assert.equal(n, 2, reason + ' resumes latest'); assert.equal(a.status().counts.accepted, 1); a.stop()
  }
})
module.exports = { entry }
