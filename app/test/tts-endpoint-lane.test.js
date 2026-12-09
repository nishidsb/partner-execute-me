'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const { createEndpointLane } = require('../src/main/companion/ttsEndpointLane')

const endpoint = 'http://127.0.0.1:9880/tts'
const tick = () => new Promise(resolve => setImmediate(resolve))

function deferred () {
  let resolve, reject
  const promise = new Promise((done, fail) => { resolve = done; reject = fail })
  return { promise, resolve, reject }
}

test('cancelling the active consumer does not release its submitted transport', async () => {
  const lane = createEndpointLane()
  const firstTransport = deferred()
  const controller = new AbortController()
  const posts = []
  const first = lane.run(endpoint, () => { posts.push(1); return firstTransport.promise }, { signal: controller.signal })
  const firstRejected = assert.rejects(first, { name: 'AbortError' })
  controller.abort()
  await firstRejected
  const second = lane.run(endpoint, async () => { posts.push(2); return 'second response' })
  await tick()
  assert.deepEqual(posts, [1])
  assert.deepEqual(lane.status(endpoint), { state: 'active', waiting: 1, backendStopped: false })
  firstTransport.resolve('discarded response')
  assert.equal(await second, 'second response')
  assert.deepEqual(posts, [1, 2])
  assert.equal(lane.status(endpoint).state, 'idle')
})

test('cancelling a queued consumer removes it without any transport call', async () => {
  const lane = createEndpointLane()
  const running = deferred()
  const first = lane.run(endpoint, () => running.promise)
  const controller = new AbortController()
  let secondPosts = 0
  const queued = lane.run(endpoint, async () => { secondPosts++; return 'unexpected' }, { signal: controller.signal })
  const rejected = assert.rejects(queued, { name: 'AbortError' })
  controller.abort()
  await rejected
  running.resolve('done')
  assert.equal(await first, 'done')
  await tick()
  assert.equal(secondPosts, 0)
  assert.equal(lane.status(endpoint).state, 'idle')
})

test('transport failure quarantines its endpoint, including queued and later requests', async () => {
  const lane = createEndpointLane()
  const transport = deferred()
  let queuedPosts = 0
  const failed = lane.run(endpoint, () => transport.promise)
  const queued = lane.run(endpoint, async () => { queuedPosts++; return 'unexpected' })
  const failedCheck = assert.rejects(failed, { code: 'TTS_BACKEND_STOP_UNCONFIRMED', backendStopped: false })
  const queuedCheck = assert.rejects(queued, { code: 'TTS_BACKEND_STOP_UNCONFIRMED' })
  transport.reject(Object.assign(new Error('socket disconnected'), { code: 'ECONNRESET' }))
  await Promise.all([failedCheck, queuedCheck])
  await assert.rejects(lane.run(endpoint, async () => { queuedPosts++ }), { code: 'TTS_BACKEND_STOP_UNCONFIRMED' })
  assert.equal(queuedPosts, 0)
  assert.deepEqual(lane.status(endpoint), { state: 'unknown', waiting: 0, backendStopped: false })
})

test('a timeout after consumer cancellation still quarantines the unfinished backend', async () => {
  const lane = createEndpointLane()
  const transport = deferred()
  const controller = new AbortController()
  const cancelled = lane.run(endpoint, () => transport.promise, { signal: controller.signal })
  const cancelledCheck = assert.rejects(cancelled, { name: 'AbortError' })
  controller.abort()
  await cancelledCheck
  transport.reject(Object.assign(new Error('transport deadline'), { name: 'TimeoutError' }))
  await tick()
  await assert.rejects(lane.run(endpoint, async () => 'unexpected'), { code: 'TTS_BACKEND_STOP_UNCONFIRMED' })
  assert.equal(lane.status(endpoint).state, 'unknown')
})

test('successful responses allow reuse, while a different port has its own lane', async () => {
  const lane = createEndpointLane()
  const held = deferred()
  const first = lane.run(endpoint, () => held.promise)
  assert.equal(await lane.run('http://127.0.0.1:9881/tts', async () => 'other service'), 'other service')
  held.resolve('one')
  assert.equal(await first, 'one')
  assert.equal(await lane.run(endpoint, async () => 'two'), 'two')
  assert.equal(lane.status(endpoint).state, 'idle')
})

test('localhost, IPv6 loopback and paths cannot bypass an active loopback service lane', async () => {
  const lane = createEndpointLane()
  const held = deferred()
  const posts = []
  const first = lane.run(endpoint, () => { posts.push(1); return held.promise })
  const second = lane.run('http://localhost:9880/tts/', async () => { posts.push(2) })
  const third = lane.run('http://[::1]:9880/custom/tts', async () => { posts.push(3) })
  assert.deepEqual(posts, [1])
  held.resolve()
  await Promise.all([first, second, third])
  assert.deepEqual(posts, [1, 2, 3])
})

test('submitted state is persisted before POST and removed only after transport completion', async () => {
  const saved = []
  const lane = createEndpointLane({ save: state => saved.push(structuredClone(state)) })
  const held = deferred()
  const result = lane.run(endpoint, () => {
    assert.equal(saved.at(-1).endpoints[0].state, 'active')
    return held.promise
  })
  assert.equal(saved.at(-1).endpoints[0].state, 'active')
  held.resolve('done')
  assert.equal(await result, 'done')
  assert.deepEqual(saved.at(-1).endpoints, [])
})

test('an active marker left by a previous app process is treated as unknown', async () => {
  let state
  const previous = createEndpointLane({ save: saved => { state = structuredClone(saved) } })
  const held = deferred()
  const original = previous.run(endpoint, () => held.promise)
  const resumed = createEndpointLane({ load: () => state })
  let posts = 0
  await assert.rejects(resumed.run(endpoint, async () => { posts++ }), { code: 'TTS_BACKEND_STOP_UNCONFIRMED' })
  assert.equal(posts, 0)
  assert.equal(resumed.status(endpoint).state, 'unknown')
  held.resolve()
  await original
})

test('unreadable persistence or a failed active-marker save prevents submitting a POST', async () => {
  let posts = 0
  for (const options of [
    { load: () => { throw new Error('unreadable') } },
    { load: () => ({ version: 1, endpoints: [null] }) },
    { save: () => { throw new Error('disk full') } }
  ]) {
    const lane = createEndpointLane(options)
    await assert.rejects(lane.run(endpoint, async () => { posts++ }), { code: 'TTS_ENDPOINT_STATE_UNAVAILABLE' })
    assert.equal(lane.status(endpoint).state, 'unavailable')
  }
  assert.equal(posts, 0)
})

test('even a transport rejection without an Error object leaves backend state unknown', async () => {
  const lane = createEndpointLane()
  await assert.rejects(lane.run(endpoint, () => Promise.reject(null)), { code: 'TTS_BACKEND_STOP_UNCONFIRMED' })
  assert.equal(lane.status(endpoint).state, 'unknown')
})

test('failure to persist transport completion prevents queued work from submitting', async () => {
  let saves = 0
  let queuedPosts = 0
  const lane = createEndpointLane({ save: () => { if (++saves > 1) throw new Error('disk full') } })
  const held = deferred()
  const first = lane.run(endpoint, () => held.promise)
  const queued = lane.run(endpoint, async () => { queuedPosts++ })
  const firstCheck = assert.rejects(first, { code: 'TTS_ENDPOINT_STATE_UNAVAILABLE' })
  const queuedCheck = assert.rejects(queued, { code: 'TTS_ENDPOINT_STATE_UNAVAILABLE' })
  held.resolve('complete')
  await Promise.all([firstCheck, queuedCheck])
  assert.equal(queuedPosts, 0)
  assert.equal(lane.status(endpoint).state, 'unavailable')
})
