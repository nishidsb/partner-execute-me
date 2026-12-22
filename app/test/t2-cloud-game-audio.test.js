'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const Module = require('node:module')
const vm = require('node:vm')
const bus = require('../src/main/companion/inferBus').singleton

function asrSlice () {
  const source = fs.readFileSync(path.join(__dirname, '../src/main/companion/index.js'), 'utf8')
  const begin = source.indexOf('async function transcribe (base64, mime, pcmB64, via) {')
  const end = source.indexOf('/* 0.80.5 云端兜底提示节流', begin)
  assert.ok(begin >= 0 && end > begin)
  return source.slice(begin, end)
}

function deferred () {
  let resolve, reject
  const promise = new Promise((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}

async function withTts (fetchImpl, run) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 't2-cloud-game-tts-'))
  const modulePath = require.resolve('../src/main/companion/tts')
  const cached = require.cache[modulePath]
  const originalLoad = Module._load
  delete require.cache[modulePath]
  Module._load = function (request, parent, isMain) {
    if (request === 'electron') return {
      app: { getPath: () => root }, net: { fetch: fetchImpl },
      session: { fromPartition: () => ({ setProxy: async () => {} }) }
    }
    if (request === '../logger' && parent?.filename === modulePath) return { log: () => {} }
    if (request === './selfLedger' && parent?.filename === modulePath) return { record: () => true }
    return originalLoad.call(this, request, parent, isMain)
  }
  try {
    const tts = require(modulePath)
    await run(tts)
  } finally {
    Module._load = originalLoad
    delete require.cache[modulePath]
    if (cached) require.cache[modulePath] = cached
    fs.rmSync(root, { recursive: true, force: true })
  }
}

test('game transition does not abort an in-flight cloud TTS request', async t => {
  bus._reset()
  t.after(() => bus._reset())
  const pending = deferred()
  let requestSignal
  await withTts(async (_url, opts) => {
    requestSignal = opts.signal
    return pending.promise
  }, async tts => {
    const speaking = tts.speak({ provider: 'openai', baseUrl: 'https://speech.synthetic.invalid/v1', text: '远程语音', fallback: { baseUrl: 'http://127.0.0.1:9880', refAudio: 'fixture.wav' } })
    await new Promise(resolve => setImmediate(resolve))
    assert.ok(requestSignal)
    await bus.setGameMode(true)
    assert.equal(requestSignal.aborted, false)
    pending.resolve({ ok: true, arrayBuffer: async () => Buffer.alloc(4096, 1) })
    const result = await speaking
    assert.equal(result.url.startsWith('file:'), true)
  })
})

test('cloud TTS failure during a game never falls back to local SoVITS', async t => {
  bus._reset()
  t.after(() => bus._reset())
  await bus.setGameMode(true)
  let requests = 0
  await withTts(async () => {
    requests++
    return { ok: false, status: 503, text: async () => 'synthetic outage' }
  }, async tts => {
    await assert.rejects(tts.speak({ provider: 'openai', baseUrl: 'https://speech.synthetic.invalid/v1', text: '远程语音', fallback: { baseUrl: 'http://127.0.0.1:9880', refAudio: 'fixture.wav' } }), /TTS 503/)
    assert.equal(requests, 1, 'only the explicit remote request was made')
  })
})

test('entering a game aborts an in-flight local TTS transport', async t => {
  bus._reset()
  t.after(() => bus._reset())
  let requestSignal
  await withTts(async (_url, opts) => {
    requestSignal = opts.signal
    return new Promise((resolve, reject) => opts.signal.addEventListener('abort', () => reject(opts.signal.reason), { once: true }))
  }, async tts => {
    const speaking = tts.speak({ provider: 'gptsovits', baseUrl: 'http://localhost:9880', refAudio: 'synthetic-ref.wav', text: '本地语音' })
    const rejected = assert.rejects(speaking, /game-yield|TTS cancelled/)
    await new Promise(resolve => setImmediate(resolve))
    assert.ok(requestSignal)
    await bus.setGameMode(true)
    assert.equal(requestSignal.aborted, true)
    await rejected
  })
})

test('local ASR, TTS, VAD, voiceprint and OCR yield during an active game', async t => {
  bus._reset()
  t.after(() => bus._reset())
  await bus.setGameMode(true)

  const localTts = require('../src/main/companion/ttsLocal')
  await assert.rejects(localTts.synthesize('fixture', 'zh', () => ({})), /game-yield/)
  await assert.rejects(localTts.synthesizeSovits('fixture', 'zh', () => ({})), /game-yield/)

  const transcribe = require('../src/main/bili/transcribe')
  await assert.rejects(transcribe.transcribeAudioFile('', 'fixture.wav'), /game-yield/)
  await assert.rejects(transcribe.transcribeBvid('', 'BVfixture', {}), /game-yield/)
  await assert.rejects(require('../src/main/bili/asr-service').transcribe('', 'fixture.wav'), /game-yield/)

  assert.equal((await require('../src/main/companion/vad').ensure()).reason, 'game-yield')
  assert.equal((await require('../src/main/companion/voiceprint').ensureEngine(null, { allowDownload: false })).reason, 'game-yield')
  const ocr = require('../src/main/companion/screentext/ocr')
  const result = await ocr.readFrame({ home: 'synthetic-home', srcDir: 'synthetic-resources', bgra: Buffer.alloc(4), w: 1, h: 1 })
  assert.equal(result.ok, false)
  assert.match(result.error, /game-yield/)
  assert.equal(localTts._state.proc, null)
  assert.equal(localTts._sovitsState.proc, null)
})

test('game blocks traditional screenshot, OCR warm-up and WMI before local work starts', async t => {
  bus._reset()
  t.after(() => bus._reset())
  await bus.setGameMode(true)
  let localWork = 0
  const trap = () => { localWork++; throw Error('local work must not start') }
  const capSource = fs.readFileSync(path.join(__dirname, '../src/main/companion/screentext/capture.js'), 'utf8')
  const module = { exports: {} }
  vm.runInNewContext(capSource, {
    module,
    require: name => name === 'electron'
      ? { desktopCapturer: { getSources: trap }, screen: { getDisplayNearestPoint: trap } }
      : { singleton: bus }
  })
  assert.equal((await module.exports.grabRegion({ x: 0, y: 0, w: 100, h: 100 })).error, 'game-yield')
  const ocr = require('../src/main/companion/screentext/ocr')
  assert.equal((await ocr.warm({ home: 'synthetic-home', srcDir: 'synthetic-resources' })).error, 'game-yield')
  const resources = require('../src/main/companion/localTalkResources').create({ eligible: () => true, platform: 'win32', exec: trap, readCpu: trap })
  resources.sample()
  resources.stop()
  assert.equal(localWork, 0)
})

test('entering a game stops owned local TTS and rejects queued work before another POST', async t => {
  bus._reset()
  const localTts = require('../src/main/companion/ttsLocal')
  const pending = deferred()
  let posts = 0, killed = 0
  localTts._setEnsureServer(async () => pending.promise)
  localTts._setPostTts(async () => { posts++; return Buffer.alloc(4096) })
  t.after(() => {
    localTts._setEnsureServer(null)
    localTts._setPostTts(null)
    localTts.stopServer()
    bus._reset()
  })
  const first = localTts.synthesize('first', 'en', () => ({ indexTtsRef: 'synthetic-ref.wav' }))
  const second = localTts.synthesize('second', 'en', () => ({ indexTtsRef: 'synthetic-ref.wav' }))
  localTts._state.proc = { kill () { killed++ } }
  localTts._state.port = 1234
  const results = Promise.allSettled([first, second])
  await bus.setGameMode(true)
  assert.equal(killed, 1)
  assert.equal(localTts._state.proc, null)
  assert.equal(localTts._state.queue.length, 0)
  for (const result of await results) {
    assert.equal(result.status, 'rejected')
    assert.match(result.reason.message, /game-yield/)
  }
  pending.resolve(1234)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(posts, 0)
  assert.equal(localTts._state.draining, false)
})

for (const provider of ['openai', 'local']) test('active game routes '+provider+' ASR directly to configured cloud without local probes', async t => {
  bus._reset()
  t.after(() => bus._reset())
  await bus.setGameMode(true)
  const calls = []
  const trap = new Proxy({}, { get () { throw Error('local audio work must not run') } })
  const endpoints = require('../src/shared/model-endpoint')
  const ctx = vm.createContext({
    cfg: () => ({ asrProvider: provider, asrBaseUrl: 'https://asr.synthetic.invalid/v1', asrModel: 'fixture', voiceprintOn: true }),
    require: name => {
      assert.equal(name, './inferBus')
      return { singleton: bus }
    },
    voiceprint: trap, vad: trap,
    log () { throw Error('unexpected local audio log') },
    ...endpoints, Buffer, Blob, FormData,
    fetch: async (url, opts) => {
      calls.push({ url, signal: opts.signal })
      return { ok: true, json: async () => ({ text: 'synthetic transcript' }) }
    }
  })
  vm.runInContext(asrSlice(), ctx)
  const result = await ctx.transcribe(Buffer.from('synthetic recording').toString('base64'), 'audio/webm', 'synthetic PCM', 'mic')
  assert.equal(result.ok, true)
  assert.equal(result.text, 'synthetic transcript')
  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, 'https://asr.synthetic.invalid/v1/audio/transcriptions')
  assert.equal(calls[0].signal.aborted, false)
})

for (const endpoint of ['', 'http://127.0.0.1:11434/v1', 'http://localhost:5000/v1']) test('active game blocks local-only ASR '+(endpoint || '(unset)'), async t => {
  bus._reset()
  t.after(() => bus._reset())
  await bus.setGameMode(true)
  const endpoints = require('../src/shared/model-endpoint')
  const ctx = vm.createContext({
    cfg: () => ({ asrProvider: 'local', asrBaseUrl: endpoint }),
    require: name => {
      assert.equal(name, './inferBus')
      return { singleton: bus }
    },
    ...endpoints,
    fetch () { throw Error('no endpoint may be contacted') }
  })
  vm.runInContext(asrSlice(), ctx)
  const result = await ctx.transcribe('synthetic', 'audio/webm', '', 'mic')
  assert.equal(result.ok, false)
  assert.equal(result.message, 'game-yield')
})
