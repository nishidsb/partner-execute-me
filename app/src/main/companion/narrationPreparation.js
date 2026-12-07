'use strict'

const { randomUUID } = require('node:crypto')

/** Private, bounded preparation for a successor narration. Nothing in this
 * module allocates a say sequence, plays audio, or acknowledges delivery.
 * Aborting a preparation revokes its result; it is not backend stop proof. */
function createPreparation ({
  context,
  eligible,
  parentOutcome,
  synthesize,
  now = Date.now,
  ttlMs = 180000,
  maxPending = 1,
  setTimeout: schedule = setTimeout,
  clearTimeout: clear = clearTimeout
} = {}) {
  if (![context, eligible, parentOutcome, synthesize, now, schedule, clear].every(fn => typeof fn === 'function')) {
    throw new TypeError('Narration preparation requires context, admission, parent outcome and synthesis functions')
  }
  const lifetime = Number.isFinite(ttlMs) && ttlMs > 0 ? ttlMs : 180000
  const capacity = Number.isFinite(maxPending) && maxPending >= 1 ? Math.floor(maxPending) : 1
  const pending = new Map()
  // Claimed jobs remain here while awaiting audio, so invalidate can revoke
  // them and so concurrent claims cannot evade the preparation bound.
  const jobs = new Map()
  let epoch = 0
  let observedAt = null

  function failure (reason, job) {
    return { ok: false, reason, ...(job ? { parentSeq: job.parentSeq } : {}) }
  }

  function forget (job) {
    pending.delete(job.token)
    jobs.delete(job.token)
    if (job.timer != null) clear(job.timer)
    job.timer = null
  }

  function revoke (job, reason) {
    if (!jobs.has(job.token)) return false
    job.invalidReason = reason
    forget(job)
    try { job.controller.abort() } catch {}
    job.releaseCancellation(failure(reason, job))
    return true
  }

  function invalidate (reason = 'invalidated') {
    epoch++
    const active = [...jobs.values()]
    for (const job of active) revoke(job, String(reason || 'invalidated'))
    return active.length
  }

  function readClock () {
    let at
    try { at = now() } catch {}
    if (!Number.isFinite(at)) {
      invalidate('invalid-clock')
      return { ok: false, reason: 'invalid-clock' }
    }
    if (observedAt != null && at < observedAt) {
      observedAt = at
      invalidate('clock-rollback')
      return { ok: false, reason: 'clock-rollback' }
    }
    observedAt = at
    return { ok: true, at }
  }

  function readContext () {
    try {
      const value = context()
      return typeof value === 'string' ? value : null
    } catch { return null }
  }

  function parentStatus (seq) {
    try { return parentOutcome(seq)?.status || 'unknown' } catch { return 'unknown' }
  }

  function admitted (seq, stage) {
    try { return eligible(seq, stage)?.ok === true } catch { return false }
  }

  function current (job, at) {
    if (job.invalidReason) return job.invalidReason
    if (job.epoch !== epoch || !jobs.has(job.token) || job.controller.signal.aborted) return 'invalidated'
    if (at < job.createdAt) return 'clock-rollback'
    if (at >= job.expiresAt) return 'expired'
    const value = readContext()
    if (value == null || value !== job.context) return 'context-changed'
    return ''
  }

  function armExpiry (job, at) {
    job.timer = schedule(() => {
      if (!jobs.has(job.token)) return
      const clock = readClock()
      if (!clock.ok) return
      if (clock.at >= job.expiresAt) revoke(job, 'expired')
      else armExpiry(job, clock.at)
    }, Math.max(1, job.expiresAt - at))
    job.timer?.unref?.()
  }

  function prepare (text, { parentSeq } = {}) {
    const clock = readClock()
    if (!clock.ok || typeof text !== 'string' || !text.trim() || !Number.isSafeInteger(parentSeq) || parentSeq <= 0) return null
    const prepareEpoch = epoch
    const scope = readContext()
    if (scope == null || parentStatus(parentSeq) !== 'playing' || !admitted(parentSeq, 'prepare') || readContext() !== scope || epoch !== prepareEpoch) return null
    // Capacity limits speculative work, not how often the character may speak.
    while (jobs.size >= capacity) revoke(jobs.values().next().value, 'replaced')
    const job = {
      token: 'narration:' + randomUUID(), text, parentSeq, context: scope,
      epoch, createdAt: clock.at, expiresAt: clock.at + lifetime,
      controller: new AbortController(), invalidReason: '', timer: null
    }
    job.cancelled = new Promise(resolve => { job.releaseCancellation = resolve })
    pending.set(job.token, job)
    jobs.set(job.token, job)
    armExpiry(job, clock.at)
    // Defer submission so every synchronous invalidation wins before a POST.
    // Both rejection paths become values, including adapters that ignore abort.
    job.ready = Promise.resolve().then(async () => {
      const before = readClock()
      const invalid = before.ok ? current(job, before.at) : before.reason
      if (invalid) return failure(invalid, job)
      if (!['playing', 'ended'].includes(parentStatus(parentSeq)) || !admitted(parentSeq, 'prepare')) return failure('prepare-refused', job)
      if (readContext() !== job.context || job.epoch !== epoch || job.controller.signal.aborted) return failure('context-changed', job)
      const result = await synthesize(text, { signal: job.controller.signal, parentSeq })
      if (!result || result.ok !== true || typeof result.url !== 'string' || !result.url) return failure('synthesis-failed', job)
      // Do not pass arbitrary adapter fields through to the eventual outlet.
      return { ok: true, voice: { url: result.url, speed: result.speed, env: result.env, caption: result.caption } }
    }).catch(() => failure(job.invalidReason || 'synthesis-failed', job))
    return job.token
  }

  function claimCheck (job, text) {
    const clock = readClock()
    if (!clock.ok) return clock.reason
    const invalid = current(job, clock.at)
    if (invalid) return invalid
    if (text !== job.text) return 'text-mismatch'
    if (parentStatus(job.parentSeq) !== 'ended') return 'parent-not-ended'
    if (!admitted(job.parentSeq, 'commit')) return 'commit-refused'
    // Admission and parent readers are host callbacks; recheck identity after
    // them too, so their synchronous side effects cannot authorize a new scope.
    const after = readClock()
    return after.ok ? current(job, after.at) : after.reason
  }

  async function claim (token, text) {
    const job = pending.get(token)
    if (!job) return failure('missing-token')
    pending.delete(token) // one claimant, including while synthesis is pending
    let invalid = claimCheck(job, text)
    if (invalid) { revoke(job, invalid); return failure(invalid, job) }
    const result = await Promise.race([job.ready, job.cancelled])
    invalid = claimCheck(job, text)
    if (invalid) { revoke(job, invalid); return failure(invalid, job) }
    if (!result.ok) { revoke(job, result.reason || 'synthesis-failed'); return failure(result.reason || 'synthesis-failed', job) }
    forget(job)
    return { ok: true, parentSeq: job.parentSeq, voice: result.voice }
  }

  function cancel (token) {
    const job = jobs.get(token)
    return job ? revoke(job, 'cancelled') : false
  }

  return { prepare, claim, cancel, invalidate }
}

module.exports = { createPreparation }
