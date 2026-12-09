'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const { EventEmitter } = require('node:events')
const { createRequire } = require('node:module')

function deferred () {
  let resolve
  const promise = new Promise(done => { resolve = done })
  return { promise, resolve }
}

function fixture ({ healthGate, postGate } = {}) {
  const filename = require.resolve('../src/main/companion/ttsLocal')
  const nativeRequire = createRequire(filename)
  const writes = []
  const requests = []
  const healthStarted = deferred()
  const postStarted = deferred()
  const fakeNet = {
    connect () {
      const socket = new EventEmitter()
      socket.setTimeout = () => socket
      socket.destroy = () => { socket.destroyed = true }
      socket.write = request => {
        requests.push(request)
        postStarted.resolve()
        Promise.resolve(postGate && postGate.promise).then(() => {
          const wav = Buffer.alloc(4096, 7)
          socket.emit('data', Buffer.concat([
            Buffer.from('HTTP/1.1 200 OK\r\nContent-Length: ' + wav.length + '\r\n\r\n'),
            wav
          ]))
          socket.emit('end')
        })
      }
      // An existing test process answers health checks; the first connection is
      // health and the next is the synthesis request. No real socket is opened.
      const health = !fakeNet.healthConnected
      if (health) fakeNet.healthConnected = true
      queueMicrotask(async () => {
        if (health) {
          healthStarted.resolve()
          if (healthGate) await healthGate.promise
        }
        socket.emit('connect')
      })
      return socket
    }
  }
  const localRequire = id => {
    if (id === 'fs') return {
      existsSync: () => true,
      readdirSync: () => [],
      mkdirSync: () => {},
      appendFileSync: () => {},
      writeFileSync: (file, bytes) => { writes.push({ file, bytes }) }
    }
    if (id === 'net') return fakeNet
    if (id === 'child_process') return { spawn: () => { throw new Error('unexpected process launch') } }
    if (id === './tts') return { tmpDir: () => path.resolve('fixture-tts-output') }
    if (id === './envelope') return { envelopeFromWav: () => null }
    return nativeRequire(id)
  }
  const module = { exports: {} }
  const context = vm.createContext({ Buffer, console: { log: () => {} }, process, setTimeout, clearTimeout, queueMicrotask })
  const compile = vm.runInContext('(function(require,module,exports){\n' + fs.readFileSync(filename, 'utf8') + '\n})', context, { filename })
  compile(localRequire, module, module.exports)
  const tts = module.exports
  tts._sovitsState.proc = {}
  tts._sovitsState.port = 9894
  return { tts, writes, requests, healthStarted, postStarted }
}

test('IndexTTS cancelled during startup does not issue its first POST or write audio', async () => {
  const { tts, writes } = fixture()
  const ready = deferred()
  let posts = 0
  tts._setEnsureServer(() => ready.promise)
  tts._setPostTts(async () => { posts++; return Buffer.alloc(3200, 1) })
  const result = tts.synthesize('这是一句短句。', 'zh', () => ({}))
  tts.cancelPending('cancel during startup')
  ready.resolve(9891)
  await assert.rejects(result, /打断|取消/)
  assert.equal(posts, 0)
  assert.equal(writes.length, 0)
})

test('IndexTTS single POST cancelled before response cannot publish or write audio', async () => {
  const { tts, writes } = fixture()
  const response = deferred()
  const started = deferred()
  tts._setEnsureServer(async () => 9891)
  tts._setPostTts(() => { started.resolve(); return response.promise })
  const result = tts.synthesize('这是一句短句。', 'zh', () => ({}))
  await started.promise
  tts.cancelPending('cancel during POST')
  response.resolve(Buffer.alloc(3200, 1))
  await assert.rejects(result, /打断|取消/)
  assert.equal(writes.length, 0)
})

test('IndexTTS cancellation on the final chunk prevents concatenation output', async () => {
  const { tts, writes } = fixture()
  const text = 'あ'.repeat(60)
  const chunkCount = tts.splitForIndexTts(text).length
  let posts = 0
  tts._setEnsureServer(async () => 9891)
  tts._setPostTts(async () => {
    posts++
    if (posts === chunkCount) tts.cancelPending('cancel final chunk')
    return Buffer.alloc(3200, 1)
  })
  await assert.rejects(tts.synthesize(text, 'ja', () => ({})), /打断|取消/)
  assert.equal(posts, chunkCount)
  assert.equal(writes.length, 0)
})

test('SoVITS cancelled while checking service readiness never sends a POST', async () => {
  const healthGate = deferred()
  const { tts, writes, requests, healthStarted } = fixture({ healthGate })
  const result = tts.synthesizeSovits('取消前の短い言葉。', 'ja', () => ({ sovitsRef: 'fixture.wav' }))
  await healthStarted.promise
  tts.cancelPending('cancel readiness')
  healthGate.resolve()
  await assert.rejects(result, /打断|取消/)
  assert.equal(requests.length, 0)
  assert.equal(writes.length, 0)
})

test('SoVITS POST cancelled before response cannot publish or write its WAV', async () => {
  const postGate = deferred()
  const { tts, writes, requests, postStarted } = fixture({ postGate })
  const result = tts.synthesizeSovits('取消前の短い言葉。', 'ja', () => ({ sovitsRef: 'fixture.wav' }))
  await postStarted.promise
  tts.cancelPending('cancel response')
  postGate.resolve()
  await assert.rejects(result, /打断|取消/)
  assert.equal(requests.length, 1)
  assert.equal(writes.length, 0)
})

test('queued IndexTTS jobs cancelled before startup never call the backend', async () => {
  const { tts, writes } = fixture()
  const ready = deferred()
  let starts = 0
  let posts = 0
  tts._setEnsureServer(() => { starts++; return ready.promise })
  tts._setPostTts(async () => { posts++; return Buffer.alloc(3200, 1) })
  const first = tts.synthesize('第一句。', 'zh', () => ({}))
  const queued = tts.synthesize('第二句。', 'zh', () => ({}))
  const rejected = Promise.all([
    assert.rejects(first, /打断|取消/),
    assert.rejects(queued, /打断|取消/)
  ])
  tts.cancelPending()
  ready.resolve(9891)
  await rejected
  assert.equal(starts, 1)
  assert.equal(posts, 0)
  assert.equal(writes.length, 0)
})

test('non-cancelled SoVITS request still writes its unchanged response', async () => {
  const { tts, writes, requests } = fixture()
  const result = await tts.synthesizeSovits('そのまま読んで。', 'ja', () => ({ sovitsRef: 'fixture.wav' }))
  assert.equal(result.ok, true)
  assert.equal(requests.length, 1)
  assert.equal(writes.length, 1)
  assert.deepEqual(writes[0].bytes, Buffer.alloc(4096, 7))
})
