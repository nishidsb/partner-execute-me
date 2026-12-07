'use strict'

const { randomUUID } = require('node:crypto')
const net = require('node:net')

function abortError () {
  return Object.assign(new Error('TTS cancelled'), { name: 'AbortError', code: 'ABORT_ERR' })
}

function laneError (code, message) {
  return Object.assign(new Error(message), { name: 'TtsEndpointError', code, backendStopped: false })
}

function endpointKey (endpoint) {
  const url = new URL(endpoint)
  if (!['http:', 'https:'].includes(url.protocol)) throw new TypeError('TTS endpoint must use HTTP(S)')
  let host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '')
  if (host === 'localhost' || host.endsWith('.localhost') || host === '::1' ||
      (net.isIP(host) === 4 && host.split('.')[0] === '127')) host = '127.0.0.1'
  return url.protocol + '//' + host + ':' + (url.port || (url.protocol === 'https:' ? '443' : '80'))
}

/** One app-owned transport per endpoint. Cancelling a consumer never releases
 * its submitted transport. Only a fully drained response permits the next job.
 * A transport failure leaves an unknown backend state, with no timed reset.
 * This does not serialize other clients or claim to stop server computation. */
function createEndpointLane ({ load, save } = {}) {
  const endpoints = new Map()
  let storageFailed = false

  const unknownError = () => laneError('TTS_BACKEND_STOP_UNCONFIRMED', '本地语音请求的后端结束状态未知，已暂停此端点的后续合成')
  const storageError = () => laneError('TTS_ENDPOINT_STATE_UNAVAILABLE', '无法可靠保存本地语音请求状态，已暂停后续合成')

  function snapshot () {
    const rows = []
    for (const [key, state] of endpoints) {
      const request = state.unknown || state.active
      if (request) rows.push({ key, state: state.unknown ? 'unknown' : 'active', requestId: request.requestId, startedAt: request.startedAt, reason: request.reason || 'submitted' })
    }
    return { version: 1, endpoints: rows }
  }

  function persist () {
    if (!save) return
    try { save(snapshot()) } catch { storageFailed = true; throw storageError() }
  }

  try {
    const stored = load && load()
    if (stored != null) {
      if (stored.version !== 1 || !Array.isArray(stored.endpoints)) throw new Error('invalid endpoint state')
      for (const row of stored.endpoints) {
        if (!row || typeof row.key !== 'string' || row.key.length > 1024 || !['active', 'unknown'].includes(row.state) ||
            typeof row.requestId !== 'string' || !Number.isFinite(row.startedAt)) throw new Error('invalid endpoint row')
        endpoints.set(row.key, { active: null, queue: [], unknown: { requestId: row.requestId, startedAt: row.startedAt, reason: row.state === 'active' ? 'restart-with-active-request' : row.reason } })
      }
    }
  } catch { storageFailed = true }

  function settle (job, error, value) {
    if (job.settled) return
    job.settled = true
    job.signal?.removeEventListener('abort', job.abort)
    if (error) job.reject(error)
    else job.resolve(value)
  }

  function rejectQueued (state, error) {
    for (const queued of state.queue.splice(0)) settle(queued, error)
  }

  function rejectAllQueued () {
    for (const state of endpoints.values()) rejectQueued(state, storageError())
  }

  function terminal (state, job, error, value, failed = false) {
    state.active = null
    if (failed) {
      state.unknown = {
        requestId: job.requestId,
        startedAt: job.startedAt,
        reason: error?.name === 'TimeoutError' ? 'transport-timeout' : 'transport-failed'
      }
    }
    try { persist() } catch { rejectAllQueued(); settle(job, storageError()); return }
    if (failed) {
      const stoppedUnknown = unknownError()
      settle(job, stoppedUnknown)
      rejectQueued(state, stoppedUnknown)
      return
    }
    settle(job, job.signal?.aborted ? abortError() : null, value)
    pump(state)
  }

  function pump (state) {
    if (state.active || state.unknown || storageFailed) return
    const job = state.queue.shift()
    if (!job) return
    if (job.signal?.aborted) { settle(job, abortError()); pump(state); return }
    state.active = job
    job.startedAt = Date.now()
    try { persist() } catch {
      state.active = null
      rejectAllQueued()
      settle(job, storageError())
      return
    }
    // No asynchronous gap between the final check and submitting the transport.
    if (job.signal?.aborted) { terminal(state, job, null); return }
    try { job.onTiming && job.onTiming('synthSubmit') } catch { }
    let pending
    try { pending = job.transport() } catch (error) { terminal(state, job, error, undefined, true); return }
    Promise.resolve(pending).then(
      value => terminal(state, job, null, value),
      error => terminal(state, job, error, undefined, true)
    )
  }

  function run (endpoint, transport, { signal, onTiming } = {}) {
    if (signal?.aborted) return Promise.reject(abortError())
    if (storageFailed) return Promise.reject(storageError())
    let key
    try { key = endpointKey(endpoint) } catch (error) { return Promise.reject(error) }
    let state = endpoints.get(key)
    if (!state) { state = { active: null, queue: [], unknown: null }; endpoints.set(key, state) }
    if (state.unknown) return Promise.reject(unknownError())
    return new Promise((resolve, reject) => {
      const job = {
        requestId: randomUUID(),
        startedAt: 0,
        transport,
        signal,
        onTiming: typeof onTiming === 'function' ? onTiming : null,
        resolve,
        reject,
        settled: false
      }
      job.abort = () => {
        const queuedIndex = state.queue.indexOf(job)
        if (queuedIndex >= 0) state.queue.splice(queuedIndex, 1)
        // Active work remains owned until terminal(), despite immediate rejection.
        settle(job, abortError())
      }
      signal?.addEventListener('abort', job.abort, { once: true })
      state.queue.push(job)
      try { job.onTiming && job.onTiming('queued') } catch { }
      if (signal?.aborted) job.abort()
      pump(state)
    })
  }

  function status (endpoint) {
    if (storageFailed) return { state: 'unavailable', waiting: 0, backendStopped: false }
    const state = endpoints.get(endpointKey(endpoint))
    return {
      state: state?.unknown ? 'unknown' : state?.active ? 'active' : 'idle',
      waiting: state?.queue.length || 0,
      backendStopped: state?.unknown || state?.active ? false : null
    }
  }

  return { run, status }
}

module.exports = { createEndpointLane }
