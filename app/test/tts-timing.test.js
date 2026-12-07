'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const Module = require('node:module')

const ttsTiming = require('../src/main/companion/ttsTiming')
const { createEndpointLane } = require('../src/main/companion/ttsEndpointLane')

function buildMinimalWav (samples = 1600, sampleRate = 16000) {
  const dataBytes = samples * 2
  const buf = Buffer.alloc(44 + dataBytes)
  buf.write('RIFF', 0)
  buf.writeUInt32LE(36 + dataBytes, 4)
  buf.write('WAVE', 8)
  buf.write('fmt ', 12)
  buf.writeUInt32LE(16, 16)
  buf.writeUInt16LE(1, 20)
  buf.writeUInt16LE(1, 22)
  buf.writeUInt32LE(sampleRate, 24)
  buf.writeUInt32LE(sampleRate * 2, 28)
  buf.writeUInt16LE(2, 32)
  buf.writeUInt16LE(16, 34)
  buf.write('data', 36)
  buf.writeUInt32LE(dataBytes, 40)
  for (let i = 0; i < samples; i++) {
    const v = Math.round(Math.sin(i * 0.2) * 16000)
    buf.writeInt16LE(v, 44 + i * 2)
  }
  return buf
}

test('E3-1: ttsTiming 单调阶段计时、字数分组、onplaying 播放器口径与零隐私文本保存', () => {
  ttsTiming.noteUserSubmit('ryza')
  const id = 'corr-e3-1'
  ttsTiming.start(id, { roleId: 'ryza', charLength: 42, provider: 'gptsovits' })
  ttsTiming.setMeta(id, { mode: 'warm', attempts: 1 })
  ttsTiming.mark(id, 'textReady')
  ttsTiming.mark(id, 'queued')
  ttsTiming.mark(id, 'synthSubmit')
  ttsTiming.mark(id, 'audioReady')
  ttsTiming.setMeta(id, { playerPrepareMs: 14 })
  ttsTiming.mark(id, 'onplaying')
  const snap = ttsTiming.finish(id, 'played')

  assert.equal(snap.ok, true)
  assert.equal(snap.id, id)
  assert.equal(snap.provider, 'gptsovits')
  assert.equal(snap.mode, 'warm')
  assert.equal(snap.attempts, 1)
  assert.equal(snap.charBucket, '21-60')
  assert.equal(snap.onplayingIsPlayerEvidence, true)
  assert.equal(snap.outcome, 'played')
  assert.equal(snap.playerPrepareMs, 14)
  assert.equal(typeof snap.userSubmitToFirstSoundMs, 'number')
  assert.equal(typeof snap.textReadyToOnplayingMs, 'number')
  assert.equal(typeof snap.queueWaitMs, 'number')
  assert.equal(typeof snap.synthMs, 'number')
  assert.match(snap.line, /\[tts-timing\] id=corr-e3-1 provider=gptsovits mode=warm bucket=21-60/)
  assert.equal(Object.hasOwn(snap, 'text'), false)
  assert.equal(Object.hasOwn(snap, 'refAudio'), false)

  // 待用 userSubmit 锚只消费一次，不会被无关下一次复读占用
  ttsTiming.start('corr-e3-1b', { roleId: 'ryza', charLength: 10, provider: 'gptsovits' })
  const snapB = ttsTiming.finish('corr-e3-1b', 'played')
  assert.equal(snapB.marks.userSubmit, null)
  assert.equal(snapB.charBucket, '<=20')
})

test('E3-2: ttsEndpointLane 按 queued -> synthSubmit 顺序触发回调且保持取消与隔离', async () => {
  const lane = createEndpointLane()
  const events = []
  const r = await lane.run('http://127.0.0.1:9880/tts', async () => 'done', {
    onTiming: (stage) => events.push(stage)
  })
  assert.equal(r, 'done')
  assert.deepEqual(events, ['queued', 'synthSubmit'])

  const ac = new AbortController()
  ac.abort()
  const eventsAborted = []
  await assert.rejects(
    lane.run('http://127.0.0.1:9880/tts', async () => 'never', {
      signal: ac.signal,
      onTiming: (stage) => eventsAborted.push(stage)
    }),
    { code: 'ABORT_ERR' }
  )
  assert.deepEqual(eventsAborted, [])
})

test('E3-3: 本地 GPT-SoVITS WAV 体检与写入只解码一次 envelopeFromWav，并走直连免代理绕行', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ryza-tts-e3-'))
  const modulePath = require.resolve('../src/main/companion/tts')
  const envPath = require.resolve('../src/main/companion/envelope')
  const cachedTts = require.cache[modulePath]
  const cachedEnv = require.cache[envPath]
  const originalLoad = Module._load
  const envelopeMod = require(envPath)
  const originalEnvelopeFromWav = envelopeMod.envelopeFromWav
  let decodeCalls = 0
  let seenFetchOpts = null
  const wav = buildMinimalWav(16000, 16000)

  envelopeMod.envelopeFromWav = (...args) => {
    decodeCalls++
    return originalEnvelopeFromWav.apply(envelopeMod, args)
  }

  delete require.cache[modulePath]
  Module._load = function (request, parent, isMain) {
    if (request === 'electron') {
      return {
        app: { getPath: () => root },
        net: {
          fetch: async (_url, opts) => {
            seenFetchOpts = opts
            return { ok: true, status: 200, arrayBuffer: async () => wav }
          }
        },
        session: { fromPartition: () => ({ setProxy: async () => {} }) }
      }
    }
    if (request === '../logger' && parent && parent.filename === modulePath) return { log: () => {} }
    if (request === './selfLedger' && parent && parent.filename === modulePath) return { record: () => true }
    return originalLoad.call(this, request, parent, isMain)
  }

  try {
    const tts = require(modulePath)
    const cid = 'corr-e3-wav'
    ttsTiming.start(cid, { roleId: 'ryza', charLength: 6, provider: 'gptsovits' })
    ttsTiming.mark(cid, 'textReady')
    const out = await tts.speak({
      provider: 'gptsovits',
      baseUrl: 'http://127.0.0.1:9880',
      refAudio: 'C:/dummy/ref.wav',
      text: '测试一句',
      correlationId: cid
    })
    assert.ok(out && out.url)
    assert.ok(out.env && Array.isArray(out.env.values))
    assert.equal(decodeCalls, 1, 'WAV 包络体检后写入复用，不得二次解码')
    assert.ok(seenFetchOpts && seenFetchOpts.session, 'loopback 请求使用 direct partition session 免代理绕行')

    const snap = ttsTiming.summary(cid)
    assert.equal(snap.mode, 'cold')
    assert.equal(snap.attempts, 1)
    assert.ok(snap.marks.queued != null)
    assert.ok(snap.marks.synthSubmit != null)
    assert.ok(snap.marks.audioReady != null)
    ttsTiming.finish(cid, 'played')
  } finally {
    envelopeMod.envelopeFromWav = originalEnvelopeFromWav
    Module._load = originalLoad
    delete require.cache[modulePath]
    if (cachedTts) require.cache[modulePath] = cachedTts
    if (cachedEnv) require.cache[envPath] = cachedEnv
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('E3-4: 取消或切角后迟到的 onplaying 不得复活已完成/取消的计时记录', () => {
  const id = 'corr-e3-cancel'
  ttsTiming.start(id, { roleId: 'ryza', charLength: 80, provider: 'gptsovits' })
  ttsTiming.mark(id, 'textReady')
  ttsTiming.mark(id, 'queued')
  const cancelled = ttsTiming.cancel(id, 'role-switched')
  assert.equal(cancelled.outcome, 'cancelled')
  assert.equal(cancelled.reason, 'role-switched')
  assert.equal(cancelled.charBucket, '61-140')

  assert.equal(ttsTiming.mark(id, 'onplaying'), false)
  assert.equal(ttsTiming.finish(id, 'played'), null)
  const snap = ttsTiming.summary(id)
  assert.equal(snap.outcome, 'cancelled')
  assert.equal(snap.marks.onplaying, null)
})

test('E3-5: Fish TTS 路径补齐 attempts=1、synthSubmit 与 audioReady 单调打点（纯离线 mock）', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ryza-tts-fish-'))
  const modulePath = require.resolve('../src/main/companion/tts')
  const cachedTts = require.cache[modulePath]
  const originalLoad = Module._load
  const wav = buildMinimalWav(1600, 16000)

  delete require.cache[modulePath]
  Module._load = function (request, parent, isMain) {
    if (request === 'electron') {
      return {
        app: { getPath: () => root },
        net: {
          fetch: async () => ({
            ok: true,
            status: 200,
            headers: new Map(),
            arrayBuffer: async () => wav
          })
        },
        session: { fromPartition: () => ({ setProxy: async () => {} }) }
      }
    }
    if (request === '../logger' && parent && parent.filename === modulePath) return { log: () => {} }
    if (request === './selfLedger' && parent && parent.filename === modulePath) return { record: () => true }
    return originalLoad.call(this, request, parent, isMain)
  }

  try {
    const tts = require(modulePath)
    const cid = 'corr-e3-fish'
    ttsTiming.start(cid, { roleId: 'ryza', charLength: 8, provider: 'fish' })
    ttsTiming.mark(cid, 'textReady')
    const out = await tts.speak({
      provider: 'fish',
      baseUrl: 'http://127.0.0.1:0/v1/tts',
      apiKey: 'mock-fish-key-1234',
      voiceId: 'mock-voice-92c8',
      fishModel: 's3-pro-free',
      text: '测试一句Fish',
      correlationId: cid
    })
    assert.ok(out && out.url)
    const snap = ttsTiming.summary(cid)
    assert.equal(snap.provider, 'fish')
    assert.equal(snap.attempts, 1)
    assert.ok(snap.marks.synthSubmit != null)
    assert.ok(snap.marks.audioReady != null)
    assert.ok(snap.marks.audioReady >= snap.marks.synthSubmit)
    ttsTiming.finish(cid, 'played')
  } finally {
    Module._load = originalLoad
    delete require.cache[modulePath]
    if (cachedTts) require.cache[modulePath] = cachedTts
    fs.rmSync(root, { recursive: true, force: true })
  }
})
