'use strict'

// Durable one-shot receipts for source-bound dream reflection. An interrupted
// model call stays unresolved and is never repeated automatically; a confirmed
// terminal response is reused for idempotent review/state recovery.
const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')
const memorySource = require('../../shared/memorySource.cjs')

const SCHEMA = 'ryza-dream-jobs-v1'
const VERSION = 1
const FILE = 'dream-jobs.json'
const MAX_JOBS = 48
const MAX_FILE_BYTES = 2 * 1024 * 1024
const MAX_RAW_CHARS = 16000
const COMPLETED_RETENTION_MS = 90 * 24 * 60 * 60 * 1000
const STATUSES = new Set(['started', 'waiting', 'ready', 'blocked', 'done'])
const HEX = /^[a-f0-9]{64}$/
const sha = value => crypto.createHash('sha256').update(value).digest('hex')

function fileFor (workspace) { return path.join(workspace, 'self', FILE) }

function stableJobId ({ workspace, roleId, date } = {}) {
  const identity = JSON.stringify({ workspace: memorySource.workspaceOf(workspace), roleId: String(roleId || ''), date: String(date || '') })
  return 'dream:' + sha(identity)
}

function validRow (row, workspace) {
  if (!row || typeof row !== 'object' || Array.isArray(row) || row.version !== VERSION ||
      typeof row.id !== 'string' || !row.id.startsWith('dream:') ||
      row.workspace !== memorySource.workspaceOf(workspace) || typeof row.roleId !== 'string' || !row.roleId ||
      !STATUSES.has(row.status) || !HEX.test(String(row.snapshotSha256 || '')) ||
      !memorySource.validate(row.memorySource, { roleId: row.roleId, workspace, jobId: row.id }).ok ||
      row.memorySource.binding.snapshotSha256 !== row.snapshotSha256) return false
  if (row.status === 'ready' && (typeof row.raw !== 'string' || !row.raw.trim() || row.raw.length > MAX_RAW_CHARS ||
      row.rawSha256 !== sha(row.raw) || row.terminal?.stopConfirmed !== true || row.terminal?.finishReason !== 'stop' ||
      row.terminal?.discarded !== false)) return false
  return true
}

function readState (workspace, roleId) {
  const file = fileFor(workspace)
  let raw
  try { raw = fs.readFileSync(file, 'utf8') } catch (error) {
    if (error && error.code === 'ENOENT') return { ok: true, rows: [], revision: null }
    return { ok: false, error: 'dream-job-read-failed' }
  }
  if (Buffer.byteLength(raw) > MAX_FILE_BYTES) return { ok: false, error: 'dream-job-file-too-large' }
  let state
  try { state = JSON.parse(raw) } catch { return { ok: false, error: 'dream-job-file-invalid' } }
  if (!state || typeof state !== 'object' || Array.isArray(state) || state.schema !== SCHEMA || state.version !== VERSION ||
      !Array.isArray(state.jobs) || state.jobs.length > MAX_JOBS || state.jobs.some(row => !validRow(row, workspace)) ||
      new Set(state.jobs.map(row => row.id)).size !== state.jobs.length ||
      state.jobs.some(row => row.roleId !== String(roleId || ''))) return { ok: false, error: 'dream-job-version-or-scope-invalid' }
  return { ok: true, rows: state.jobs, revision: sha(raw) }
}

function writeState (workspace, roleId, before, rows) {
  const file = fileFor(workspace)
  let temp = ''
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    const raw = JSON.stringify({ schema: SCHEMA, version: VERSION, jobs: rows }, null, 2)
    if (Buffer.byteLength(raw) > MAX_FILE_BYTES) return { ok: false, error: 'dream-job-file-too-large' }
    temp = file + '.' + process.pid + '.' + crypto.randomUUID() + '.tmp'
    fs.writeFileSync(temp, raw, { encoding: 'utf8', flag: 'wx' })
    const latest = readState(workspace, roleId)
    if (!latest.ok || latest.revision !== before.revision) {
      try { fs.unlinkSync(temp) } catch { }
      return { ok: false, error: latest.ok ? 'dream-job-state-changed' : latest.error }
    }
    fs.renameSync(temp, file)
    const readback = readState(workspace, roleId)
    if (!readback.ok || JSON.stringify(readback.rows) !== JSON.stringify(rows)) return { ok: false, error: 'dream-job-readback-failed' }
    return { ok: true }
  } catch {
    if (temp) { try { fs.unlinkSync(temp) } catch { } }
    return { ok: false, error: 'dream-job-write-failed' }
  }
}

function update (workspace, roleId, jobId, envelope, mutate) {
  const checked = memorySource.validate(envelope, { roleId, workspace, jobId })
  if (!checked.ok) return { ok: false, error: checked.reason }
  const state = readState(workspace, roleId)
  if (!state.ok) return state
  const index = state.rows.findIndex(row => row.id === jobId)
  if (index < 0) return { ok: false, error: 'dream-job-missing' }
  const prior = state.rows[index]
  if (prior.snapshotSha256 !== checked.envelope.binding.snapshotSha256 || JSON.stringify(prior.memorySource) !== JSON.stringify(checked.envelope)) {
    return { ok: false, error: 'dream-job-source-conflict' }
  }
  const rows = state.rows.slice()
  rows[index] = { ...prior, ...mutate(prior), touchedAt: Date.now() }
  const saved = writeState(workspace, roleId, state, rows)
  return saved.ok ? { ...saved, row: rows[index] } : saved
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
  let state = readState(workspace, roleId)
  if (!state.ok) return state
  const snapshotSha256 = checked.envelope.binding.snapshotSha256
  let index = state.rows.findIndex(row => row.id === jobId)
  if (index < 0) {
    if (state.rows.length >= MAX_JOBS) {
      const pruned = pruneCompleted({ workspace, roleId, now })
      if (!pruned.ok) return pruned
      if (!pruned.removed) return { ok: false, error: 'dream-job-capacity' }
      state = readState(workspace, roleId)
      if (!state.ok) return state
    }
    const row = { version: VERSION, id: jobId, roleId, workspace: memorySource.workspaceOf(workspace), snapshotSha256,
      memorySource: checked.envelope, status: 'started', attempts: 1, createdAt: Number(now) || Date.now(), touchedAt: Number(now) || Date.now() }
    const saved = writeState(workspace, roleId, state, [...state.rows, row])
    return saved.ok ? { ok: true, status: 'started', row } : saved
  }
  const row = state.rows[index]
  if (row.snapshotSha256 !== snapshotSha256 || JSON.stringify(row.memorySource) !== JSON.stringify(checked.envelope)) {
    if (['started', 'waiting', 'ready'].includes(row.status)) {
      update(workspace, roleId, jobId, row.memorySource, () => ({ status: 'blocked', raw: null, rawSha256: null, terminal: null, reason: 'dream-job-source-conflict' }))
    }
    return { ok: false, error: 'dream-job-source-conflict', blocked: true }
  }
  if (row.status === 'ready') return { ok: true, status: 'ready', raw: row.raw, row }
  if (row.status === 'waiting') {
    const rows = state.rows.slice()
    rows[index] = { ...row, status: 'started', attempts: row.attempts + 1, touchedAt: Number(now) || Date.now(), reason: '' }
    const saved = writeState(workspace, roleId, state, rows)
    return saved.ok ? { ok: true, status: 'started', row: rows[index] } : saved
  }
  if (row.status === 'done') return { ok: true, status: 'done', row }
  if (row.status === 'started') {
    update(workspace, roleId, jobId, envelope, () => ({ status: 'blocked', reason: 'dream-generation-interrupted' }))
    return { ok: false, error: 'dream-generation-interrupted', blocked: true }
  }
  return { ok: false, error: row.reason || 'dream-job-blocked', blocked: true }
}

function markReady ({ workspace, roleId, jobId, envelope, raw, terminal } = {}) {
  if (typeof raw !== 'string' || !raw.trim() || raw.length > MAX_RAW_CHARS || terminal?.stopConfirmed !== true ||
      terminal?.finishReason !== 'stop' || terminal?.discarded !== false) return { ok: false, error: 'dream-preparation-invalid' }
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

function hasRecoverable ({ workspace, roleId, jobId } = {}) {
  const state = readState(workspace, roleId)
  if (!state.ok) return state
  const row = state.rows.find(item => item.id === jobId)
  return { ok: true, row, recoverable: !!row && ['started', 'waiting', 'ready'].includes(row.status) }
}

function findRecoverable ({ workspace, roleId } = {}) {
  const state = readState(workspace, roleId)
  if (!state.ok) return state
  const row = state.rows.filter(item => ['started', 'waiting', 'ready'].includes(item.status))
    .sort((a, b) => Number(b.createdAt || 0) - Number(a.createdAt || 0))[0]
  return { ok: true, row, recoverable: !!row }
}

module.exports = { SCHEMA, VERSION, COMPLETED_RETENTION_MS, stableJobId, reserve, pruneCompleted,
  markReady, markWaiting, markBlocked, markDone, readState, hasRecoverable, findRecoverable }
