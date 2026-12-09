'use strict'

// Durable one-shot generation receipts for the weekly diary reflection.
// The job file stores a frozen source envelope and only a terminal local reply;
// an interrupted/unknown generation is never silently sent again.
const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')
const memorySource = require('../../shared/memorySource.cjs')

const SCHEMA = 'ryza-weekly-distill-jobs-v1'
const VERSION = 1
const FILE = 'weekly-distill-jobs.json'
const MAX_JOBS = 64
const MAX_FILE_BYTES = 2 * 1024 * 1024
const MAX_RAW_CHARS = 16000
// Completed weekly receipts are only useful for idempotent recovery while they
// are recent. Keep unresolved rows forever (they are the fail-closed record),
// and reclaim old completed rows when the bounded ledger reaches capacity.
const COMPLETED_RETENTION_MS = 180 * 24 * 60 * 60 * 1000
const STATUSES = new Set(['started', 'waiting', 'ready', 'blocked', 'done'])
const sha = value => crypto.createHash('sha256').update(value).digest('hex')
const HEX = /^[a-f0-9]{64}$/

function fileFor (workspace) { return path.join(workspace, 'self', FILE) }

function validateJob (job, workspace) {
  if (!job || typeof job !== 'object' || Array.isArray(job) || job.version !== VERSION ||
      typeof job.id !== 'string' || !job.id.startsWith('weekly:') || job.workspace !== memorySource.workspaceOf(workspace) ||
      typeof job.roleId !== 'string' || !job.roleId || !STATUSES.has(job.status) || !HEX.test(String(job.snapshotSha256 || '')) ||
      !memorySource.validate(job.memorySource, { roleId: job.roleId, workspace, jobId: job.id }).ok ||
      job.memorySource.binding.snapshotSha256 !== job.snapshotSha256) return false
  if (job.status === 'ready') {
    if (typeof job.raw !== 'string' || job.raw.length > MAX_RAW_CHARS || job.rawSha256 !== sha(job.raw) ||
        job.terminal?.stopConfirmed !== true || job.terminal?.finishReason !== 'stop' || job.terminal?.discarded !== false) return false
  }
  return true
}

function readState (workspace, roleId) {
  const file = fileFor(workspace)
  let raw
  try { raw = fs.readFileSync(file, 'utf8') } catch (error) {
    if (error && error.code === 'ENOENT') return { ok: true, rows: [], revision: null }
    return { ok: false, error: 'weekly-job-read-failed' }
  }
  if (Buffer.byteLength(raw) > MAX_FILE_BYTES) return { ok: false, error: 'weekly-job-file-too-large' }
  let state
  try { state = JSON.parse(raw) } catch { return { ok: false, error: 'weekly-job-file-invalid' } }
  if (!state || typeof state !== 'object' || Array.isArray(state) || state.schema !== SCHEMA || state.version !== VERSION ||
      !Array.isArray(state.jobs) || state.jobs.length > MAX_JOBS || state.jobs.some(job => !validateJob(job, workspace)) ||
      new Set(state.jobs.map(job => job.id)).size !== state.jobs.length) return { ok: false, error: 'weekly-job-version-or-scope-invalid' }
  return { ok: true, rows: state.jobs, revision: sha(raw) }
}

function writeState (workspace, roleId, before, rows) {
  const file = fileFor(workspace)
  let temp = ''
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    const raw = JSON.stringify({ schema: SCHEMA, version: VERSION, jobs: rows }, null, 2)
    if (Buffer.byteLength(raw) > MAX_FILE_BYTES) return { ok: false, error: 'weekly-job-file-too-large' }
    temp = file + '.' + process.pid + '.' + crypto.randomUUID() + '.tmp'
    fs.writeFileSync(temp, raw, { encoding: 'utf8', flag: 'wx' })
    const latest = readState(workspace, roleId)
    if (!latest.ok || latest.revision !== before.revision) {
      try { fs.unlinkSync(temp) } catch { }
      return { ok: false, error: latest.ok ? 'weekly-job-state-changed' : latest.error }
    }
    fs.renameSync(temp, file)
    const readback = readState(workspace, roleId)
    if (!readback.ok || JSON.stringify(readback.rows) !== JSON.stringify(rows)) return { ok: false, error: 'weekly-job-readback-failed' }
    return { ok: true }
  } catch (error) {
    if (temp) { try { fs.unlinkSync(temp) } catch { } }
    return { ok: false, error: error && error.code === 'ENOENT' ? 'weekly-job-write-failed' : 'weekly-job-write-failed' }
  }
}

function update (workspace, roleId, jobId, envelope, mutate) {
  const checked = memorySource.validate(envelope, { roleId, workspace, jobId })
  if (!checked.ok) return { ok: false, error: checked.reason }
  const state = readState(workspace, roleId)
  if (!state.ok) return state
  const index = state.rows.findIndex(row => row.id === jobId)
  if (index < 0) return { ok: false, error: 'weekly-job-missing' }
  const prior = state.rows[index]
  if (prior.snapshotSha256 !== checked.envelope.binding.snapshotSha256 || JSON.stringify(prior.memorySource) !== JSON.stringify(checked.envelope)) {
    return { ok: false, error: 'weekly-job-source-conflict' }
  }
  const rows = state.rows.slice()
  rows[index] = { ...prior, ...mutate(prior), touchedAt: Date.now() }
  return writeState(workspace, roleId, state, rows)
}

function pruneCompleted ({ workspace, roleId, now = Date.now(), maxAgeMs = COMPLETED_RETENTION_MS } = {}) {
  const state = readState(workspace, roleId)
  if (!state.ok) return state
  const cutoff = (Number(now) || Date.now()) - Math.max(0, Number(maxAgeMs) || COMPLETED_RETENTION_MS)
  const rows = state.rows.filter(row => !(row.status === 'done' && Number(row.touchedAt) > 0 && Number(row.touchedAt) <= cutoff))
  if (rows.length === state.rows.length) return { ok: true, removed: 0, rows: state.rows }
  const saved = writeState(workspace, roleId, state, rows)
  return saved.ok ? { ok: true, removed: state.rows.length - rows.length, rows } : saved
}

function reserve ({ workspace, roleId, jobId, envelope, now = Date.now() } = {}) {
  const checked = memorySource.validate(envelope, { roleId, workspace, jobId })
  if (!checked.ok) return { ok: false, error: checked.reason }
  const state = readState(workspace, roleId)
  if (!state.ok) return state
  const snapshotSha256 = checked.envelope.binding.snapshotSha256
  let index = state.rows.findIndex(row => row.id === jobId)
  if (index < 0) {
    let current = state
    if (state.rows.length >= MAX_JOBS) {
      const pruned = pruneCompleted({ workspace, roleId, now })
      if (!pruned.ok) return pruned
      if (pruned.removed === 0) return { ok: false, error: 'weekly-job-capacity' }
      current = readState(workspace, roleId)
      if (!current.ok) return current
      index = current.rows.findIndex(row => row.id === jobId)
      if (index >= 0) return reserve({ workspace, roleId, jobId, envelope, now })
    }
    if (current.rows.length >= MAX_JOBS) return { ok: false, error: 'weekly-job-capacity' }
    const row = { version: VERSION, id: jobId, roleId, workspace: memorySource.workspaceOf(workspace), snapshotSha256,
      memorySource: checked.envelope, status: 'started', attempts: 1, createdAt: Number(now) || Date.now(), touchedAt: Number(now) || Date.now() }
    const saved = writeState(workspace, roleId, current, [...current.rows, row])
    return saved.ok ? { ok: true, status: 'started', row } : saved
  }
  const row = state.rows[index]
  if (row.snapshotSha256 !== snapshotSha256 || JSON.stringify(row.memorySource) !== JSON.stringify(checked.envelope)) return { ok: false, error: 'weekly-job-source-conflict' }
  if (row.status === 'ready') {
    if (!validateJob(row, workspace)) return { ok: false, error: 'weekly-job-preparation-invalid', blocked: true }
    return { ok: true, status: 'ready', raw: row.raw, row }
  }
  if (row.status === 'waiting') {
    const rows = state.rows.slice()
    rows[index] = { ...row, status: 'started', attempts: row.attempts + 1, touchedAt: Number(now) || Date.now(), reason: '' }
    const saved = writeState(workspace, roleId, state, rows)
    return saved.ok ? { ok: true, status: 'started', row: rows[index] } : saved
  }
  if (row.status === 'done') return { ok: true, status: 'done', row }
  if (row.status === 'started') {
    update(workspace, roleId, jobId, envelope, () => ({ status: 'blocked', reason: 'weekly-generation-interrupted' }))
    return { ok: false, error: 'weekly-generation-interrupted', blocked: true }
  }
  return { ok: false, error: row.reason || 'weekly-job-blocked', blocked: true }
}

function markReady ({ workspace, roleId, jobId, envelope, raw, terminal } = {}) {
  if (typeof raw !== 'string' || !raw.trim() || raw.length > MAX_RAW_CHARS || terminal?.stopConfirmed !== true ||
      terminal?.finishReason !== 'stop' || terminal?.discarded !== false) return { ok: false, error: 'weekly-preparation-invalid' }
  return update(workspace, roleId, jobId, envelope, () => ({ status: 'ready', raw, rawSha256: sha(raw),
    terminal: { stopConfirmed: true, finishReason: 'stop', discarded: false }, reason: '' }))
}

function markWaiting ({ workspace, roleId, jobId, envelope, reason } = {}) {
  return update(workspace, roleId, jobId, envelope, () => ({ status: 'waiting', reason: String(reason || 'preflight-refused').slice(0, 160) }))
}

function markBlocked ({ workspace, roleId, jobId, envelope, reason } = {}) {
  return update(workspace, roleId, jobId, envelope, () => ({ status: 'blocked', reason: String(reason || 'generation-unresolved').slice(0, 160) }))
}

function markDone ({ workspace, roleId, jobId, envelope } = {}) {
  return update(workspace, roleId, jobId, envelope, () => ({ status: 'done', raw: null, rawSha256: null, terminal: null, reason: '' }))
}

function stableJobId ({ workspace, roleId, diaries } = {}) {
  const snapshot = JSON.stringify({ roleId: String(roleId || ''), workspace: memorySource.workspaceOf(workspace),
    // Dates define the scheduled weekly unit. Text stays in the source
    // envelope so an edited diary reuses the job and is rejected as stale.
    diaries: (Array.isArray(diaries) ? diaries : []).map(day => String(day?.date || '')) })
  return 'weekly:' + sha(snapshot)
}

module.exports = { SCHEMA, VERSION, COMPLETED_RETENTION_MS, stableJobId, reserve, pruneCompleted, markReady, markWaiting, markBlocked, markDone, readState }
