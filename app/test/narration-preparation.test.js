'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const { createPreparation } = require('../src/main/companion/narrationPreparation')

function deferred () {
  let resolve, reject
  const promise = new Promise((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}

const flush = () => new Promise(resolve => setImmediate(resolve))

function fixture (options = {}) {
  let at = 1000
  let context = 'role-a|workspace-a|session-1|scene-a|voice-1'
  let admission = { prepare: true, commit: true }
  const outcomes = new Map([[7, 'playing'], [8, 'playing']])
  const requests = [], checks = [], timers = new Set()
  const api = createPreparation({
    context: () => context,
    eligible: (seq, stage) => { checks.push({ seq, stage }); return { ok: admission[stage] } },
    parentOutcome: seq => ({ status: outcomes.get(seq) || 'unknown' }),
    synthesize: (text, opts) => { const result = deferred(); requests.push({ text, ...opts, result }); return result.promise },
    now: () => at,
    ttlMs: 10000,
    setTimeout: (fn, ms) => { const timer = { at: at + ms, fn }; timers.add(timer); return timer },
    clearTimeout: timer => timers.delete(timer),
    ...options
  })
  function advance (ms) {
    const until = at + ms
    for (;;) {
      const timer = [...timers].filter(t => t.at <= until).sort((a, b) => a.at - b.at)[0]
      if (!timer) break
      at = timer.at
      timers.delete(timer)
      timer.fn()
    }
    at = until
  }
  return { api, requests, checks, timers, outcomes, advance,
    time: value => { at = value },
    scope: value => { context = value },
    admission: value => { admission = { ...admission, ...value } }
  }
}

test('preparation remains private and a normally ended parent permits one handoff', async () => {
  const f = fixture()
  const token = f.api.prepare('次の一言。', { parentSeq: 7 })
  assert.equal(typeof token, 'string')
  assert.equal(f.requests.length, 0, 'prepare returns the private token synchronously before submission')
  await flush()
  assert.equal(f.requests.length, 1)
  assert.equal(f.requests[0].text, '次の一言。')
  assert.equal(f.requests[0].parentSeq, 7)
  assert.equal(f.requests[0].signal.aborted, false)
  f.requests[0].result.resolve({ ok: true, url: 'private.wav', speed: 1, env: { values: [1] }, caption: '下一句。', said: true, deliveryKey: 'never-pass-through' })
  await flush()
  assert.ok(!f.checks.some(x => x.stage === 'commit'), 'preparation performs no commitment or delivery')
  f.outcomes.set(7, 'ended')
  const result = await f.api.claim(token, '次の一言。')
  assert.deepEqual(result, { ok: true, parentSeq: 7, voice: { url: 'private.wav', speed: 1, env: { values: [1] }, caption: '下一句。' } })
  assert.equal((await f.api.claim(token, '次の一言。')).ok, false)
  assert.equal(f.requests.length, 1, 'claim never resynthesizes or retries')
  assert.equal(f.timers.size, 0)
})

test('prepare requires the actual parent playing and the independent preparation gate', async () => {
  const f = fixture()
  for (const outcome of ['ended', 'failed', 'timeout', 'stale', 'unknown', 'preparing']) {
    f.outcomes.set(7, outcome)
    assert.equal(f.api.prepare('next', { parentSeq: 7 }), null)
  }
  f.outcomes.set(7, 'playing')
  f.admission({ prepare: false })
  assert.equal(f.api.prepare('next', { parentSeq: 7 }), null)
  for (const parentSeq of [0, -1, undefined, '7', NaN, 7.5]) assert.equal(f.api.prepare('next', { parentSeq }), null)
  assert.equal(f.api.prepare('   ', { parentSeq: 7 }), null)
  await flush()
  assert.equal(f.requests.length, 0)
})

for (const status of ['playing', 'preparing', 'failed', 'timeout', 'stale', 'interrupted', 'unknown']) {
  test('a parent with its own ' + status + ' outcome cannot commit a prepared successor', async () => {
    const f = fixture()
    const token = f.api.prepare('next', { parentSeq: 7 })
    await flush()
    f.outcomes.set(7, status)
    const result = await f.api.claim(token, 'next')
    assert.equal(result.ok, false)
    assert.equal(result.reason, 'parent-not-ended')
    assert.equal(f.requests[0].signal.aborted, true)
    f.requests[0].result.resolve({ ok: true, url: 'late.wav' })
    assert.equal(f.timers.size, 0)
  })
}

test('the same text is required exactly, and a mismatched claim consumes the capability', async () => {
  const f = fixture()
  const token = f.api.prepare('original line', { parentSeq: 7 })
  f.outcomes.set(7, 'ended')
  assert.equal((await f.api.claim(token, 'original line ')).reason, 'text-mismatch')
  assert.equal((await f.api.claim(token, 'original line')).reason, 'missing-token')
  await flush()
  assert.equal(f.requests.length, 0)
})

test('concurrent claims have one owner while the voice is still pending', async () => {
  const f = fixture()
  const token = f.api.prepare('next', { parentSeq: 7 })
  await flush()
  f.outcomes.set(7, 'ended')
  const first = f.api.claim(token, 'next')
  assert.equal((await f.api.claim(token, 'next')).reason, 'missing-token')
  f.requests[0].result.resolve({ ok: true, url: 'first.wav' })
  assert.equal((await first).ok, true)
})

test('a user interruption revokes a claim already awaiting a backend that ignores abort', async () => {
  const f = fixture()
  const token = f.api.prepare('next', { parentSeq: 7 })
  await flush()
  f.outcomes.set(7, 'ended')
  const pending = f.api.claim(token, 'next')
  assert.equal(f.api.invalidate('user-spoke'), 1)
  const result = await pending
  assert.equal(result.ok, false)
  assert.equal(result.reason, 'user-spoke')
  assert.equal(f.requests[0].signal.aborted, true)
  f.requests[0].result.resolve({ ok: true, url: 'old.wav' })
  await flush()
  assert.equal((await f.api.claim(token, 'next')).reason, 'missing-token')
  assert.equal(f.timers.size, 0)
})

test('invalidate prevents A to B to A from reviving an old preparation', async () => {
  const f = fixture()
  const token = f.api.prepare('next', { parentSeq: 7 })
  await flush()
  f.scope('role-b|workspace-b|session-1|scene-a|voice-1')
  f.api.invalidate('role-switched')
  f.scope('role-a|workspace-a|session-1|scene-a|voice-1')
  f.outcomes.set(7, 'ended')
  assert.equal((await f.api.claim(token, 'next')).ok, false)
  f.requests[0].result.resolve({ ok: true, url: 'late.wav' })
})

test('context changes after synthesis, and while a claim waits, cannot enter the new outlet', async () => {
  for (const stage of ['ready', 'claim-waiting']) {
    const f = fixture()
    const token = f.api.prepare('next', { parentSeq: 7 })
    await flush()
    let pending
    f.outcomes.set(7, 'ended')
    if (stage === 'claim-waiting') pending = f.api.claim(token, 'next')
    f.scope('role-a|workspace-a|session-1|scene-a|voice-2')
    f.requests[0].result.resolve({ ok: true, url: 'wrong-voice.wav' })
    const result = await (pending || f.api.claim(token, 'next'))
    assert.equal(result.ok, false)
    assert.equal(result.reason, 'context-changed')
    assert.equal(f.timers.size, 0)
  }
})

test('commit admission is checked before and after waiting for prepared audio', async () => {
  const f = fixture()
  const token = f.api.prepare('next', { parentSeq: 7 })
  await flush()
  f.outcomes.set(7, 'ended')
  const pending = f.api.claim(token, 'next')
  f.admission({ commit: false })
  f.requests[0].result.resolve({ ok: true, url: 'should-stay-private.wav' })
  assert.equal((await pending).reason, 'commit-refused')
  assert.equal(f.requests.length, 1)
})

test('a failed parent while audio is pending cannot commit even if another parent ended', async () => {
  const f = fixture()
  const token = f.api.prepare('next', { parentSeq: 7 })
  await flush()
  f.outcomes.set(7, 'ended')
  const pending = f.api.claim(token, 'next')
  f.outcomes.set(7, 'failed')
  f.outcomes.set(8, 'ended')
  f.requests[0].result.resolve({ ok: true, url: 'not-seven.wav' })
  assert.equal((await pending).reason, 'parent-not-ended')
})

test('the preparation window replaces old work without touching its parent voice', async () => {
  const f = fixture()
  const old = f.api.prepare('old next', { parentSeq: 7 })
  await flush()
  const current = f.api.prepare('new next', { parentSeq: 8 })
  assert.equal(f.requests[0].signal.aborted, true)
  assert.equal(f.outcomes.get(7), 'playing')
  await flush()
  assert.equal(f.requests.length, 2)
  assert.equal((await f.api.claim(old, 'old next')).reason, 'missing-token')
  assert.equal(f.timers.size, 1)
  f.outcomes.set(8, 'ended')
  f.requests[1].result.resolve({ ok: true, url: 'current.wav' })
  assert.equal((await f.api.claim(current, 'new next')).ok, true)
  f.requests[0].result.resolve({ ok: true, url: 'old.wav' })
})

test('claimed waiting work also counts toward the bounded preparation window', async () => {
  const f = fixture()
  const old = f.api.prepare('old', { parentSeq: 7 })
  await flush()
  f.outcomes.set(7, 'ended')
  const waiting = f.api.claim(old, 'old')
  const token = f.api.prepare('current', { parentSeq: 8 })
  f.api.cancel(token)
  assert.equal((await waiting).reason, 'replaced')
  assert.equal(f.requests[0].signal.aborted, true)
  f.requests[0].result.resolve({ ok: true, url: 'discarded.wav' })
  await flush()
  assert.equal(f.requests.length, 1)
})

test('expiry settles a claimed backend wait immediately and never returns its late audio', async () => {
  const f = fixture()
  const token = f.api.prepare('next', { parentSeq: 7 })
  await flush()
  f.outcomes.set(7, 'ended')
  const pending = f.api.claim(token, 'next')
  f.advance(10000)
  assert.equal((await pending).reason, 'expired')
  assert.equal(f.requests[0].signal.aborted, true)
  f.requests[0].result.resolve({ ok: true, url: 'too-late.wav' })
  assert.equal(f.timers.size, 0)
})

test('a ready token expires too, and a clock rollback invalidates all pending capabilities', async () => {
  const f = fixture()
  const token = f.api.prepare('next', { parentSeq: 7 })
  await flush()
  f.requests[0].result.resolve({ ok: true, url: 'ready.wav' })
  await flush()
  f.advance(10000)
  f.outcomes.set(7, 'ended')
  assert.equal((await f.api.claim(token, 'next')).ok, false)
  f.outcomes.set(7, 'playing')
  const later = f.api.prepare('later', { parentSeq: 7 })
  await flush()
  f.time(999)
  f.outcomes.set(7, 'ended')
  assert.equal((await f.api.claim(later, 'later')).reason, 'clock-rollback')
  assert.equal(f.requests[1].signal.aborted, true)
  f.requests[1].result.reject(new Error('ignored abort'))
  await flush()
})

test('synthesis rejection and false or empty results do not retry or escape as unhandled failures', async () => {
  for (const kind of ['throw', 'false', 'empty']) {
    const f = fixture()
    const token = f.api.prepare('next', { parentSeq: 7 })
    await flush()
    if (kind === 'throw') f.requests[0].result.reject(new Error('offline'))
    else f.requests[0].result.resolve(kind === 'false' ? { ok: false } : { ok: true, url: '' })
    f.outcomes.set(7, 'ended')
    assert.equal((await f.api.claim(token, 'next')).reason, 'synthesis-failed')
    assert.equal(f.requests.length, 1)
    assert.equal(f.timers.size, 0)
  }
})

test('cancel can revoke claimed work and repeated cancellation does not affect another token', async () => {
  const f = fixture()
  const token = f.api.prepare('next', { parentSeq: 7 })
  await flush()
  f.outcomes.set(7, 'ended')
  const pending = f.api.claim(token, 'next')
  assert.equal(f.api.cancel(token), true)
  assert.equal(f.api.cancel(token), false)
  assert.equal((await pending).reason, 'cancelled')
  f.requests[0].result.resolve({ ok: true, url: 'cancelled.wav' })
})

test('synchronous scope or admission changes before background submission prevent a POST', async () => {
  const f = fixture()
  const token = f.api.prepare('next', { parentSeq: 7 })
  f.admission({ prepare: false })
  await flush()
  assert.equal(f.requests.length, 0)
  f.outcomes.set(7, 'ended')
  assert.equal((await f.api.claim(token, 'next')).reason, 'prepare-refused')
})
