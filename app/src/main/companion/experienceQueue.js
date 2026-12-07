'use strict'

const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')
const memorySource = require('../../shared/memorySource.cjs')
const sourceMarked = row => Object.hasOwn(row, 'memorySource') || Object.hasOwn(row, 'memorySourceRequired') || Object.hasOwn(row, 'sourcePolicy')
function sourceCheck (row) {
  if (!sourceMarked(row)) return { ok: true, legacy: true }
  if (Object.hasOwn(row, 'sourcePolicy') || row.memorySourceRequired !== 1) return { ok: false, reason: 'memory-source-version' }
  return memorySource.validate(row.memorySource, { roleId: row.roleId, workspace: row.workspace, jobId: row.id })
}

function fileFor (workspace) { return path.join(workspace, 'self', 'experience-distill-queue.jsonl') }

function readJobs (workspace) {
  try {
    const rows = fs.readFileSync(fileFor(workspace), 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line))
    if (rows.some(row => !row || !row.id || row.workspace !== workspace)) throw Error('experience-queue-invalid')
    return rows
  } catch (error) { if (error.code === 'ENOENT') return []; throw error }
}

function writeJobs (workspace, rows) {
  const file = fileFor(workspace)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const temp = file + '.tmp'
  fs.writeFileSync(temp, rows.map((row) => JSON.stringify(row)).join('\n') + (rows.length ? '\n' : ''), 'utf8')
  fs.renameSync(temp, file)
}

/**
 * Serial queue for short memory-distillation jobs. Every job owns the role and
 * workspace that were active when its experience arrived, so a later role
 * switch cannot redirect its result.
 */
function createExperienceQueue ({ process, log = () => {}, maxPending = 128, persist = true, retryDelayMs = 5 * 60 * 1000, now = () => Date.now() } = {}) {
  if (typeof process !== 'function') throw new TypeError('experience queue requires process(job)')
  const limit = Math.max(1, Math.floor(Number(maxPending) || 128))
  const jobs = []
  const queuedIds = new Set()
  let running = false

  function updatePersisted (data, update) {
    if (!persist) return true
    if (!data.workspace) throw Error('experience-queue-missing-scope')
    const rows = readJobs(data.workspace)
    const index = rows.findIndex((row) => row.id === data.id)
    if (index < 0) throw Error('experience-queue-job-missing')
    if (update === null) rows.splice(index, 1)
    else rows[index] = Object.assign({}, rows[index], update)
    writeJobs(data.workspace, rows)
    return true
  }

  async function pump () {
    if (running) return
    running = true
    while (jobs.length) {
      const job = jobs.shift()
      const attempt = (Number(job.data.attempts) || 0) + 1
      job.data.attempts = attempt
      try { updatePersisted(job.data, { attempts: attempt, lastAttemptAt: Date.now() }) } catch (err) {
        const message = String((err && err.message) || err || 'persistence failed')
        try { log('[experienceQueue] could not update durable job: ' + message) } catch { }
        job.resolve({ ok: false, error: 'persistence-failed: ' + message })
        queuedIds.delete(job.data.id)
        continue
      }
      try {
        const source = sourceCheck(job.data)
        if (!source.ok) {
          updatePersisted(job.data, { blocked: true, blockedReason: source.reason })
          job.resolve({ ok: false, reason: source.reason, blocked: true })
          continue
        }
        const snapshot = Object.assign({}, job.data)
        Object.defineProperty(snapshot, 'savePreparation', { enumerable: false, value: preparation => {
          const encoded = JSON.stringify(preparation)
          if (typeof encoded !== 'string' || encoded.length > 40000) throw Error('experience-preparation-invalid')
          const safe = JSON.parse(encoded)
          updatePersisted(job.data, { preparation: safe }); job.data.preparation = safe
          return true
        } })
        const result = await process(Object.freeze(snapshot))
        if (!result || result.ok !== false) {
          try { updatePersisted(job.data, null) } catch (err) {
            try { log('[experienceQueue] completed job remains durable after write failure: ' + (err && err.message)) } catch { }
          }
        } else if (result.blocked === true) {
          updatePersisted(job.data, { blocked: true, blockedReason: result.reason || result.error || 'preparation-unresolved' })
        } else {
          try { updatePersisted(job.data, { retryAfter: now() + Math.max(0, Number(retryDelayMs) || 0) }) } catch { }
          try { log('[experienceQueue] job retained for recovery role=' + (job.data.roleId || '-') + ' attempt=' + attempt) } catch { }
        }
        job.resolve(result)
      } catch (err) {
        const message = String((err && err.message) || err || 'unknown error')
        try { updatePersisted(job.data, { retryAfter: now() + Math.max(0, Number(retryDelayMs) || 0) }) } catch { }
        try { log('[experienceQueue] job failed role=' + (job.data.roleId || '-') + ': ' + message) } catch { }
        job.resolve({ ok: false, error: message })
      } finally {
        queuedIds.delete(job.data.id)
      }
    }
    running = false
  }

  function enqueue (input = {}) {
    const text = String(input.text || '').trim()
    if (!text) return Promise.resolve({ ok: false, reason: 'empty' })
    const outstanding = jobs.length + (running ? 1 : 0)
    if (outstanding >= limit) {
      try { log('[experienceQueue] queue full; refused one event role=' + (input.roleId || '-')) } catch { }
      return Promise.resolve({ ok: false, reason: 'queue-full' })
    }
    const data = {
      id: String(input.id || input.memorySource?.binding?.jobId || crypto.randomUUID()),
      text,
      tag: String(input.tag || '自主活动'),
      roleId: String(input.roleId || ''),
      workspace: String(input.workspace || ''),
      attempts: Number(input.attempts) || 0,
      createdAt: Number(input.createdAt) || Date.now()
    }
    if (Object.hasOwn(input, 'sourcePolicy')) return Promise.resolve({ ok: false, reason: 'memory-source-version' })
    if (Object.hasOwn(input, 'memorySource') || Object.hasOwn(input, 'memorySourceRequired')) {
      data.memorySourceRequired = input.memorySourceRequired === undefined ? 1 : input.memorySourceRequired
      data.memorySource = input.memorySource
      const checked = sourceCheck(data)
      if (!checked.ok) return Promise.resolve({ ok: false, reason: checked.reason })
      data.memorySource = checked.envelope
    }
    if (queuedIds.has(data.id)) return Promise.resolve({ ok: false, reason: 'already-queued' })
    if (persist) {
      if (!data.workspace || !data.roleId) return Promise.resolve({ ok: false, reason: 'missing-persist-scope' })
      try {
        const rows = readJobs(data.workspace)
        if (rows.length >= limit) {
          try { log('[experienceQueue] durable queue full; refused one event role=' + data.roleId) } catch { }
          return Promise.resolve({ ok: false, reason: 'queue-full' })
        }
        const prior = rows.find((row) => row.id === data.id)
        if (prior) return Promise.resolve({ ok: false, reason: 'already-persisted', retained: true })
        if (!prior) {
          rows.push(data)
          writeJobs(data.workspace, rows)
        }
      } catch (err) {
        try { log('[experienceQueue] could not persist job role=' + data.roleId + ': ' + (err && err.message)) } catch { }
        return Promise.resolve({ ok: false, reason: 'persist-failed' })
      }
    }
    return new Promise((resolve) => {
      queuedIds.add(data.id)
      jobs.push({ data, resolve })
      void pump()
    })
  }

  function recover ({ workspace, roleId } = {}) {
    const dir = String(workspace || '')
    const role = String(roleId || '')
    if (!persist || !dir || !role) return Promise.resolve(0)
    let recovered = 0
    let rows
    try { rows = readJobs(dir) } catch { return Promise.resolve(0) }
    for (const row of rows) {
      if (row.roleId !== role || row.blocked || queuedIds.has(row.id) || jobs.length + (running ? 1 : 0) >= limit) continue
      if ((Number(row.retryAfter) || 0) > now()) continue
      queuedIds.add(row.id)
      recovered++
      jobs.push({ data: row, resolve: () => {} })
    }
    if (recovered) void pump()
    return Promise.resolve(recovered)
  }

  function status () {
    return { running, pending: jobs.length }
  }

  return { enqueue, recover, status }
}

module.exports = { createExperienceQueue }
