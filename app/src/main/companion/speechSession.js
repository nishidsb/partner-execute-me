'use strict'

const crypto = require('node:crypto')
const { performance } = require('node:perf_hooks')

const VERSION = 1
const MAX_SEGMENTS = 512
const MAX_SEGMENT_CHARS = 2000
const MAX_TOTAL_CHARS = 32000
const MAX_OPEN_SESSIONS = 64
const MAX_RETAINED_SESSIONS = 128
const MAX_AGE_MS = 5 * 60 * 1000

function sha256 (value) {
  return crypto.createHash('sha256').update(value).digest('hex')
}

function ownerKey (owner) {
  if (!owner || !Number.isSafeInteger(owner.senderId) || owner.senderId < 0 ||
      typeof owner.requestId !== 'string' || !owner.requestId || owner.requestId.length > 256) return ''
  return String(owner.senderId) + '\u0000' + owner.requestId
}

function normalizeScope (scope) {
  if (!scope || typeof scope !== 'object') return null
  const roleId = typeof scope.roleId === 'string' ? scope.roleId : ''
  const workspace = typeof scope.workspace === 'string' ? scope.workspace : ''
  const configFingerprint = typeof scope.configFingerprint === 'string' ? scope.configFingerprint : ''
  if (!roleId || !workspace || !configFingerprint) return null
  return { roleId, workspace, configFingerprint }
}

function normalizeSegment (segment) {
  if (!segment || typeof segment !== 'object' || typeof segment.say !== 'string') return null
  const acts = segment.acts == null ? [] : segment.acts
  if (!Array.isArray(acts) || acts.length > 32 || acts.some(act => typeof act !== 'string' || act.length > 120)) return null
  const out = { say: segment.say, acts: acts.slice() }
  if (segment.caption !== undefined) {
    if (typeof segment.caption !== 'string' || segment.caption.length > MAX_SEGMENT_CHARS) return null
    out.caption = segment.caption
  }
  return out
}

function reject (reason, extra = {}) {
  return { ok: false, reason, ...extra }
}

/**
 * Host-owned open/append/seal ledger for a single confirmed assistant speech.
 * The sealed list is handed to the existing serialized TTS batch path exactly
 * once; this first migration deliberately does not grant ordinary model deltas
 * permission to become audible.
 */
function createController ({ currentScope, startBatch, startDynamicBatch, appendDynamicBatch, sealDynamicBatch, cancelDynamicBatch, makeSessionId, now = Date.now } = {}) {
  if (typeof currentScope !== 'function' || typeof startBatch !== 'function') {
    throw new TypeError('speech session controller needs currentScope and startBatch')
  }
  const sessions = new Map()
  let nextId = 0

  function scopeNow () {
    try { return normalizeScope(currentScope()) } catch { return null }
  }

  function ownerFor (owner) {
    const key = ownerKey(owner)
    return key ? { key, owner: { senderId: owner.senderId, requestId: owner.requestId } } : null
  }

  function prune () {
    const t = now()
    for (const [id, session] of sessions) {
      if (t - session.touchedAt > MAX_AGE_MS && session.status !== 'sealing') {
        revoke(session, 'session-expired')
        sessions.delete(id)
      }
    }
    if (sessions.size < MAX_RETAINED_SESSIONS) return
    for (const [id, session] of sessions) {
      if (session.status !== 'open' && session.status !== 'sealing') sessions.delete(id)
      if (sessions.size < MAX_RETAINED_SESSIONS) break
    }
  }

  function current (session) {
    const snapshot = scopeNow()
    return !!snapshot && JSON.stringify(snapshot) === session.scopeKey
  }

  function find (owner, sessionId) {
    const auth = ownerFor(owner)
    const session = typeof sessionId === 'string' ? sessions.get(sessionId) : null
    if (!auth || !session || session.ownerKey !== auth.key) return null
    session.touchedAt = now()
    if (!current(session)) {
      revoke(session, 'scope-changed')
      return null
    }
    return session
  }

  function reserve (owner, mode = 'confirmed') {
    prune()
    const auth = ownerFor(owner)
    const scope = scopeNow()
    if (!auth || !scope) return { error: reject('invalid-owner-or-scope', { stale: true }) }
    let openCount = 0
    for (const session of sessions.values()) if (session.status === 'opening' || session.status === 'open' || session.status === 'sealing') openCount++
    if (openCount >= MAX_OPEN_SESSIONS) return { error: reject('session-capacity', { stale: true }) }
    if (sessions.size >= MAX_RETAINED_SESSIONS) prune()
    if (sessions.size >= MAX_RETAINED_SESSIONS) return { error: reject('session-capacity', { stale: true }) }
    const emptyPrefix = sha256('[]')
    let sessionId = ''
    for (let i = 0; i < 4; i++) {
      sessionId = typeof makeSessionId === 'function'
        ? String(makeSessionId())
        : 'speech-' + crypto.randomBytes(16).toString('hex') + '-' + (++nextId)
      if (sessionId && sessionId.length <= 128 && !sessions.has(sessionId)) break
      sessionId = ''
    }
    if (!sessionId) return { error: reject('session-id-unavailable', { stale: true }) }
    const createdAt = now()
    const session = {
      version: VERSION,
      sessionId,
      ownerKey: auth.key,
      owner: auth.owner,
      scopeKey: JSON.stringify(scope),
      mode,
      segments: [],
      prefixes: [emptyPrefix],
      totalChars: 0,
      createdAt,
      createdMonoMs: performance.now(),
      touchedAt: createdAt,
      status: mode === 'dynamic' ? 'opening' : 'open',
      batchRef: null,
      sealKey: null,
      result: null
    }
    sessions.set(sessionId, session)
    return { session, reply: { ok: true, version: VERSION, sessionId, prefixSha256: emptyPrefix } }
  }

  function open (owner) {
    const created = reserve(owner)
    return created.error || created.reply
  }

  async function openDynamic (owner) {
    if (typeof startDynamicBatch !== 'function' || typeof appendDynamicBatch !== 'function' || typeof sealDynamicBatch !== 'function') {
      return reject('dynamic-session-unavailable', { stale: true })
    }
    const created = reserve(owner, 'dynamic')
    if (created.error) return created.error
    const { session, reply } = created
    let batch = null
    try { batch = await startDynamicBatch(session.owner, session.sessionId) } catch {}
    if (session.status !== 'opening' || !current(session)) {
      if (batch && typeof cancelDynamicBatch === 'function') {
        try { cancelDynamicBatch(batch, 'open-became-stale') } catch {}
      }
      if (session.status === 'opening') revoke(session, 'scope-changed')
      return reject('stale-or-closed-session', { stale: true })
    }
    if (!batch || batch.ok !== true || !Number.isSafeInteger(batch.id)) {
      revoke(session, 'dynamic-batch-open-failed')
      return reject('dynamic-batch-open-failed', { stale: true, fallback: batch?.fallback === true })
    }
    session.batchRef = batch
    session.status = 'open'
    return { ...reply, dynamic: true, batchId: batch.id }
  }

  function revoke (session, reason) {
    if (!session || session.status === 'cancelled') return false
    session.status = 'cancelled'
    session.cancelReason = String(reason || 'cancelled').slice(0, 120)
    session.touchedAt = now()
    if (session.mode === 'dynamic' && session.batchRef && typeof cancelDynamicBatch === 'function') {
      try { cancelDynamicBatch(session.batchRef, session.cancelReason) } catch {}
    }
    return true
  }

  function append (owner, sessionId, index, segment, previousPrefixSha256) {
    const session = find(owner, sessionId)
    if (!session || session.status !== 'open') return reject('stale-or-closed-session', { stale: true })
    if (!Number.isInteger(index) || index < 0 || typeof previousPrefixSha256 !== 'string') return reject('invalid-append')
    if (index < session.segments.length) {
      const normalized = normalizeSegment(segment)
      if (!normalized || previousPrefixSha256 !== session.prefixes[index] ||
          JSON.stringify(normalized) !== JSON.stringify(session.segments[index])) return reject('append-conflict', { stale: true })
      return { ok: true, version: VERSION, sessionId, index, prefixSha256: session.prefixes[index + 1], duplicate: true }
    }
    if (index !== session.segments.length || previousPrefixSha256 !== session.prefixes[index]) return reject('append-order-or-prefix')
    if (session.segments.length >= MAX_SEGMENTS) return reject('script-too-long', { fallback: true })
    const normalized = normalizeSegment(segment)
    if (!normalized || normalized.say.length > MAX_SEGMENT_CHARS) return reject('invalid-segment')
    const totalChars = session.totalChars + normalized.say.length
    if (totalChars > MAX_TOTAL_CHARS) return reject('script-too-long', { fallback: true })
    if (session.mode === 'dynamic') {
      let accepted = false
      try { accepted = appendDynamicBatch(session.batchRef, index, normalized) === true } catch {}
      if (!accepted) {
        revoke(session, 'dynamic-append-rejected')
        return reject('dynamic-append-rejected', { stale: true })
      }
    }
    session.segments.push(normalized)
    session.totalChars = totalChars
    const prefixSha256 = sha256(JSON.stringify(session.segments))
    session.prefixes.push(prefixSha256)
    return { ok: true, version: VERSION, sessionId, index, prefixSha256 }
  }

  async function seal (owner, sessionId, finalCount, finalPrefixSha256) {
    const session = find(owner, sessionId)
    if (!session) return reject('stale-or-unknown-session', { stale: true })
    const sealKey = String(finalCount) + '\u0000' + String(finalPrefixSha256)
    if (session.status === 'sealed') {
      if (session.sealKey !== sealKey) return reject('seal-conflict', { stale: true })
      return session.result
    }
    if (session.status !== 'open') return reject('stale-or-closed-session', { stale: true })
    if (!Number.isInteger(finalCount) || finalCount <= 0 || finalCount !== session.segments.length ||
        finalPrefixSha256 !== session.prefixes[session.segments.length]) return reject('seal-mismatch')
    session.status = 'sealing'
    session.sealKey = sealKey
    let result
    try {
      if (session.mode === 'dynamic') {
        result = await sealDynamicBatch(session.batchRef, finalCount)
      } else {
        result = await startBatch(session.segments.map(segment => segment.say), session.owner, sessionId)
      }
      result = result && typeof result === 'object'
        ? { ...result, version: VERSION, sessionId }
        : reject('batch-start-failed', { sessionId })
    } catch (error) {
      result = reject('batch-start-failed', { sessionId, message: String(error?.message || error).slice(0, 180) })
    }
    session.status = 'sealed'
    session.result = result
    session.touchedAt = now()
    return result
  }

  function hasOwner (owner) {
    const auth = ownerFor(owner)
    if (!auth) return false
    return [...sessions.values()].some(session => session.ownerKey === auth.key &&
      (session.status === 'opening' || session.status === 'open' || session.status === 'sealing'))
  }

  function cancelOwner (owner, reason = 'cancelled') {
    const auth = ownerFor(owner)
    if (!auth) return 0
    let count = 0
    for (const session of sessions.values()) {
      if (session.ownerKey !== auth.key) continue
      if (revoke(session, reason)) count++
    }
    return count
  }

  function cancelSender (senderId, reason = 'sender-lifecycle-ended') {
    if (!Number.isSafeInteger(senderId) || senderId < 0) return 0
    let count = 0
    for (const session of sessions.values()) {
      if (session.owner.senderId !== senderId) continue
      if (revoke(session, reason)) count++
    }
    return count
  }

  function cancelOthers (keepSessionId = null, reason = 'superseded') {
    let count = 0
    for (const session of sessions.values()) {
      if (session.sessionId === keepSessionId) continue
      if (revoke(session, reason)) count++
    }
    return count
  }

  function cancelAll (reason = 'cancelled') {
    return cancelOthers(null, reason)
  }

  function inspect (sessionId) {
    const session = sessions.get(sessionId)
    if (!session) return null
    return { version: session.version, sessionId, status: session.status, count: session.segments.length, prefixSha256: session.prefixes[session.prefixes.length - 1] }
  }

  return { open, openDynamic, append, seal, hasOwner, cancelOwner, cancelSender, cancelOthers, cancelAll, inspect }
}

module.exports = { VERSION, createController }
