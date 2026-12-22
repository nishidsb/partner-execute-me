'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const Module = require('node:module')

async function withTts (fetch, run) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ryza-tts-cancel-'))
  const modulePath = require.resolve('../src/main/companion/tts')
  const cachedModule = require.cache[modulePath]
  const originalLoad = Module._load
  const writes = []
  const originalWriteFileSync = fs.writeFileSync

  delete require.cache[modulePath]
  Module._load = function (request, parent, isMain) {
    if (request === 'electron') {
      return {
        app: { getPath: () => root },
        net: { fetch },
        session: { fromPartition: () => ({ setProxy: async () => {} }) }
      }
    }
    if (request === '../logger' && parent && parent.filename === modulePath) return { log: () => {} }
    if (request === './selfLedger' && parent && parent.filename === modulePath) return { record: () => true }
    return originalLoad.call(this, request, parent, isMain)
  }

  let tts
  try { tts = require(modulePath) } catch (error) { Module._load = originalLoad; throw error }

  fs.writeFileSync = function (file, ...args) {
    if (/\.(?:wav|mp3)$/i.test(String(file))) writes.push(file)
    return originalWriteFileSync.call(this, file, ...args)
  }

  try {
    return await run({ tts, root, writes })
  } finally {
    Module._load = originalLoad
    fs.writeFileSync = originalWriteFileSync
    delete require.cache[modulePath]
    if (cachedModule) require.cache[modulePath] = cachedModule
    fs.rmSync(root, { recursive: true, force: true })
  }
}

function okAudioResponse (arrayBuffer) {
  return { ok: true, status: 200, arrayBuffer }
}

function deferred () {
  let resolve, reject
  const promise = new Promise((done, fail) => { resolve = done; reject = fail })
  return { promise, resolve, reject }
}

const tick = () => new Promise(resolve => setImmediate(resolve))

function voicedWav (durationMs) {
  const samples = Math.round(32000 * durationMs / 1000)
  const wav = Buffer.alloc(44 + samples * 2)
  wav.write('RIFF', 0)
  wav.writeUInt32LE(wav.length - 8, 4)
  wav.write('WAVEfmt ', 8)
  wav.writeUInt32LE(16, 16)
  wav.writeUInt16LE(1, 20)
  wav.writeUInt16LE(1, 22)
  wav.writeUInt32LE(32000, 24)
  wav.writeUInt32LE(64000, 28)
  wav.writeUInt16LE(2, 32)
  wav.writeUInt16LE(16, 34)
  wav.write('data', 36)
  wav.writeUInt32LE(samples * 2, 40)
  for (let i = 0; i < samples; i++) wav.writeInt16LE(Math.round(Math.sin(i * Math.PI / 37) * 4000), 44 + i * 2)
  return wav
}

test('GPT-SoVITS cancellation after response body prevents retries and audio writes', async () => {
  const controller = new AbortController()
  let requests = 0

  await withTts(async () => {
    requests++
    return okAudioResponse(async () => {
      controller.abort()
      return Buffer.alloc(4096, 1)
    })
  }, async ({ tts, writes }) => {
    await assert.rejects(tts.speak({
      provider: 'gptsovits',
      baseUrl: 'http://127.0.0.1:9880',
      refAudio: 'fixture.wav',
      text: '取消后不能落盘',
      signal: controller.signal
    }), { name: 'AbortError' })
    assert.equal(requests, 1)
    assert.equal(writes.length, 0)
  })
})

test('an aborted cloud request does not trigger proxy retry or local fallback', async () => {
  const controller = new AbortController()
  let requests = 0

  await withTts(async () => {
    requests++
    controller.abort()
    throw Object.assign(new Error('ERR_PROXY_CONNECTION_FAILED'), { name: 'TypeError' })
  }, async ({ tts, writes }) => {
    await assert.rejects(tts.speak({
      provider: 'openai',
      baseUrl: 'https://speech.example/v1',
      text: '取消云端请求',
      signal: controller.signal,
      fallback: { baseUrl: 'http://127.0.0.1:9880', refAudio: 'fixture.wav' }
    }), { name: 'AbortError' })
    assert.equal(requests, 1)
    assert.equal(writes.length, 0)
  })
})

test('cancelling an active GPT-SoVITS fallback rejects delivery while its owned transport drains', async () => {
  const controller = new AbortController()
  let requests = 0
  const fallbackStarted = deferred()
  const responseBody = deferred()
  let drained = false

  await withTts(async (_url, options) => {
    requests++
    if (requests === 1) return { ok: false, status: 503, text: async () => 'unavailable' }
    fallbackStarted.resolve(options.signal)
    return okAudioResponse(async () => {
      await responseBody.promise
      drained = true
      return Buffer.alloc(4096, 1)
    })
  }, async ({ tts, writes }) => {
    const pending = tts.speak({
      provider: 'openai',
      baseUrl: 'https://speech.example/v1',
      text: '回退中的语音',
      signal: controller.signal,
      fallback: { baseUrl: 'http://127.0.0.1:9880', refAudio: 'fixture.wav' }
    })
    let outcome = null
    const settled = pending.then(() => { outcome = 'delivered' }, error => { outcome = error })
    const fallbackSignal = await fallbackStarted.promise
    assert.equal(fallbackSignal.aborted, false)
    controller.abort()
    await tick()
    const immediateOutcome = outcome
    const transportAborted = fallbackSignal.aborted
    const drainedBeforeResponse = drained
    responseBody.resolve()
    await settled
    await tick()
    assert.equal(immediateOutcome && immediateOutcome.name, 'AbortError', 'delivery cancellation must not wait for synthesis')
    assert.equal(transportAborted, false, 'caller cancellation must not abort an already-submitted transport')
    assert.equal(drainedBeforeResponse, false)
    assert.equal(drained, true)
    assert.equal(requests, 2)
    assert.equal(writes.length, 0)
  })
})

test('cancelled GSV request holds the shared endpoint until the entire response body is drained', async () => {
  const controller = new AbortController()
  const bodyReady = deferred()
  const bodyStarted = deferred()
  let requests = 0
  await withTts(async () => {
    requests++
    if (requests === 1) return okAudioResponse(async () => {
      bodyStarted.resolve()
      await bodyReady.promise
      return Buffer.alloc(4096, 1)
    })
    return okAudioResponse(async () => Buffer.alloc(4096, 2))
  }, async ({ tts, writes }) => {
    const options = { provider: 'gptsovits', baseUrl: 'http://127.0.0.1:9880', refAudio: 'fixture.wav', text: '第一句。' }
    const first = tts.speak({ ...options, signal: controller.signal })
    let firstOutcome = null
    const firstSettled = first.then(() => { firstOutcome = 'delivered' }, error => { firstOutcome = error })
    await bodyStarted.promise
    controller.abort()
    await tick()
    const immediateOutcome = firstOutcome
    const second = tts.speak({ ...options, baseUrl: 'http://localhost:9880/tts', text: '第二句。' })
    await tick()
    const requestsBeforeDrain = requests
    const writesBeforeDrain = writes.length
    bodyReady.resolve()
    await firstSettled
    const result = await second
    assert.equal(immediateOutcome && immediateOutcome.name, 'AbortError', 'old delivery must cancel immediately')
    assert.equal(requestsBeforeDrain, 1, 'headers alone must not release the endpoint')
    assert.equal(writesBeforeDrain, 0)
    assert.equal(requests, 2)
    assert.equal(writes.length, 1, 'only the non-cancelled second response can be written')
    assert.equal(result.url.startsWith('file:'), true)
  })
})

test('GSV transport disconnect quarantines the endpoint and prevents a second POST', async () => {
  let requests = 0
  await withTts(async () => {
    requests++
    return okAudioResponse(async () => { throw Object.assign(new Error('disconnected'), { code: 'ECONNRESET' }) })
  }, async ({ tts, writes }) => {
    const options = { provider: 'gptsovits', baseUrl: 'http://127.0.0.1:9880', refAudio: 'fixture.wav', text: '断连句。' }
    await assert.rejects(tts.speak(options), { code: 'TTS_BACKEND_STOP_UNCONFIRMED' })
    await assert.rejects(tts.speak(options), { code: 'TTS_BACKEND_STOP_UNCONFIRMED' })
    assert.equal(requests, 1)
    assert.equal(writes.length, 0)
  })
})

test('a fully drained HTTP error does not quarantine the GSV endpoint', async () => {
  let requests = 0
  await withTts(async () => {
    requests++
    if (requests === 1) return { ok: false, status: 400, text: async () => 'invalid text' }
    return okAudioResponse(async () => Buffer.alloc(4096, 1))
  }, async ({ tts, writes }) => {
    const options = { provider: 'gptsovits', baseUrl: 'http://127.0.0.1:9880', refAudio: 'fixture.wav', text: 'はい。' }
    await assert.rejects(tts.speak(options), /GPT-SoVITS 400/)
    assert.equal((await tts.speak(options)).url.startsWith('file:'), true)
    assert.equal(requests, 2)
    assert.equal(writes.length, 1)
  })
})

test('GSV quality retry keeps its recipe and writes only the selected complete response', async () => {
  const requests = []
  const weak = voicedWav(40)
  const strong = voicedWav(600)
  await withTts(async (_url, options) => {
    requests.push(JSON.parse(options.body))
    return okAudioResponse(async () => requests.length === 1 ? weak : strong)
  }, async ({ tts, writes }) => {
    const result = await tts.speak({ provider: 'gptsovits', baseUrl: 'http://127.0.0.1:9880', refAudio: 'fixture.wav', text: 'はい。', textLang: 'ja', promptLang: 'ja' })
    assert.equal(requests.length, 2)
    assert.deepEqual(requests[0], requests[1])
    assert.equal(requests[0].temperature, 0.6)
    assert.equal(requests[0].top_p, 0.9)
    assert.equal(requests[0].top_k, 15)
    assert.equal(requests[0].streaming_mode, false)
    assert.equal(writes.length, 1)
    assert.deepEqual(fs.readFileSync(new URL(result.url)), strong)
  })
})

test('a GSV fallback and direct GSV request share the same transport ownership', async () => {
  const heldBody = deferred()
  const fallbackBodyStarted = deferred()
  let requests = 0
  await withTts(async () => {
    requests++
    if (requests === 1) return { ok: false, status: 503, text: async () => 'cloud failed' }
    if (requests === 2) return okAudioResponse(async () => {
      fallbackBodyStarted.resolve()
      await heldBody.promise
      return Buffer.alloc(4096, 1)
    })
    return okAudioResponse(async () => Buffer.alloc(4096, 2))
  }, async ({ tts, writes }) => {
    const fallback = tts.speak({ provider: 'openai', baseUrl: 'https://speech.example/v1', text: '云端回退句。', fallback: { baseUrl: 'http://127.0.0.1:9880', refAudio: 'fixture.wav' } })
    await fallbackBodyStarted.promise
    const direct = tts.speak({ provider: 'gptsovits', baseUrl: 'http://localhost:9880', refAudio: 'fixture.wav', text: '直接本地句。' })
    await tick()
    const requestsBeforeDrain = requests
    heldBody.resolve()
    await Promise.all([fallback, direct])
    assert.equal(requestsBeforeDrain, 2)
    assert.equal(requests, 3)
    assert.equal(writes.length, 2)
  })
})

test('a non-cancelled primary failure still uses the configured local fallback', async () => {
  let requests = 0
  await withTts(async () => {
    requests++
    if (requests === 1) return { ok: false, status: 503, text: async () => 'unavailable' }
    return okAudioResponse(async () => Buffer.alloc(4096, 1))
  }, async ({ tts, writes }) => {
    const result = await tts.speak({
      provider: 'openai',
      baseUrl: 'https://speech.example/v1',
      text: '保留原有回退行为',
      fallback: { baseUrl: 'http://127.0.0.1:9880', refAudio: 'fixture.wav' }
    })
    assert.equal(requests, 2)
    assert.equal(writes.length, 1)
    assert.equal(result.url.startsWith('file:'), true)
  })
})

test('S1 entering a game preserves remote Fish voice list retrieval', async t => {
  const bus = require('../src/main/companion/inferBus').singleton
  bus._reset()
  t.after(() => bus._reset())
  let calls = 0, pending, finish
  await withTts(async (_, {signal}) => {
    calls++
    pending = signal
    return new Promise((resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), {once:true})
      finish = () => resolve({ ok: true, json: async () => ({ items: [] }) })
    })
  }, async ({tts}) => {
    const request = tts.listFishVoices('fixture-only')
    assert.equal(calls, 1)
    await bus.setGameMode(true)
    assert.equal(pending.aborted, false)
    // Complete the in-flight cloud request after the game transition.
    finish()
    assert.deepEqual(await request, [])
    assert.equal(calls, 1)
  })
})
