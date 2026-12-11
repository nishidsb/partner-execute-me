'use strict'
/**
 * ttsTiming —— 本地 TTS 阶段级单调计时与关联跟踪（E3）
 *
 * 原则：
 *  · 单调时钟：统一采用 node:perf_hooks 的 performance.now()，不受系统挂钟回拨影响。
 *  · 零隐私落盘/日志：绝不接收或保存台词正文、参考音频路径/内容、密钥或用户原话。
 *  · onplaying 口径明确：onplaying 仅代表播放器开始播放事件（onplayingIsPlayerEvidence=true），
 *    不能替代物理扬声器实听听感。
 *  · 终态不可逆：一旦 cancel / finish 落定，迟到的 onplaying 等事件不得复活记录。
 */
const { performance } = require('node:perf_hooks')
const { log } = require('../logger')

const MAX_COMPLETED = 200
const MAX_ACTIVE = 64
const USER_SUBMIT_TTL_MS = 120 * 1000

const active = new Map()
const completed = new Map()
let pendingUserSubmit = null // { roleId, at }

function charBucketOf (len) {
  const n = Math.max(0, Number(len) || 0)
  if (n <= 20) return '<=20'
  if (n <= 60) return '21-60'
  if (n <= 140) return '61-140'
  return '>140'
}

function roundDiff (end, start) {
  if (!Number.isFinite(end) || !Number.isFinite(start)) return null
  return Math.max(0, Math.round(end - start))
}

function noteUserSubmit (roleId = '') {
  pendingUserSubmit = {
    roleId: String(roleId || ''),
    at: performance.now()
  }
  return pendingUserSubmit.at
}

function start (correlationId, { roleId = '', charLength = 0, provider = '', source = 'speech', consumeUserSubmit = true } = {}) {
  const id = String(correlationId || '')
  if (!id) return null
  const now = performance.now()
  const rid = String(roleId || '')
  let userSubmit = null
  if (consumeUserSubmit && pendingUserSubmit && (!rid || !pendingUserSubmit.roleId || pendingUserSubmit.roleId === rid)) {
    if (now - pendingUserSubmit.at <= USER_SUBMIT_TTL_MS) {
      userSubmit = pendingUserSubmit.at
    }
    pendingUserSubmit = null
  }
  const rec = {
    id,
    provider: String(provider || ''),
    source: String(source || 'speech'),
    mode: 'unknown',
    attempts: 0,
    charBucket: charBucketOf(charLength),
    onplayingIsPlayerEvidence: true,
    outcome: 'active',
    reason: '',
    playerPrepareMs: null,
    marks: {
      userSubmit,
      textReady: null,
      queued: null,
      synthSubmit: null,
      audioReady: null,
      playerPrepare: null,
      onplaying: null,
      end: null,
      cancel: null
    }
  }
  active.set(id, rec)
  if (active.size > MAX_ACTIVE) {
    active.delete(active.keys().next().value)
  }
  return id
}

function mark (correlationId, stage) {
  const id = String(correlationId || '')
  const rec = active.get(id)
  if (!rec || rec.outcome !== 'active') return false
  if (!Object.prototype.hasOwnProperty.call(rec.marks, stage)) return false
  if (rec.marks[stage] == null) {
    rec.marks[stage] = performance.now()
  }
  return true
}

function setMeta (correlationId, patch = {}) {
  const id = String(correlationId || '')
  const rec = active.get(id)
  if (!rec || rec.outcome !== 'active' || !patch || typeof patch !== 'object') return false
  if (patch.provider !== undefined) rec.provider = String(patch.provider || '')
  if (patch.mode === 'cold' || patch.mode === 'warm' || patch.mode === 'unknown') rec.mode = patch.mode
  if (Number.isFinite(Number(patch.attempts)) && Number(patch.attempts) >= 0) {
    rec.attempts = Math.floor(Number(patch.attempts))
  }
  if (Number.isFinite(Number(patch.playerPrepareMs)) && Number(patch.playerPrepareMs) >= 0) {
    rec.playerPrepareMs = Math.round(Number(patch.playerPrepareMs))
  }
  return true
}

// Slow-channel observability is deliberately technical-only: no text,
// reference audio, credentials, or provider payloads are included.
function noteSlow (correlationId, elapsedMs, provider = '') {
  const ms = Math.round(Number(elapsedMs) || 0)
  if (ms > 8000 && String(provider || '').toLowerCase() === 'fish') {
    log('[companion-tts] Fish 慢速响应 synth=' + ms + 'ms' + (correlationId ? ' id=' + String(correlationId) : ''))
  }
  return ms > 8000
}

function buildSnapshot (rec) {
  const m = rec.marks
  const prepMs = rec.playerPrepareMs != null
    ? rec.playerPrepareMs
    : roundDiff(m.onplaying, m.audioReady)
  const snap = {
    ok: true,
    id: rec.id,
    provider: rec.provider,
    source: rec.source,
    mode: rec.mode,
    attempts: rec.attempts,
    charBucket: rec.charBucket,
    onplayingIsPlayerEvidence: true,
    outcome: rec.outcome,
    reason: rec.reason,
    marks: { ...m },
    userSubmitToFirstSoundMs: roundDiff(m.onplaying, m.userSubmit),
    textReadyToOnplayingMs: roundDiff(m.onplaying, m.textReady),
    queueWaitMs: roundDiff(m.synthSubmit, m.queued),
    synthMs: roundDiff(m.audioReady, m.synthSubmit),
    playerPrepareMs: prepMs
  }
  const fmt = (v) => (v == null ? 'na' : `${v}ms`)
  snap.line = `[tts-timing] id=${snap.id} provider=${snap.provider || 'unknown'} mode=${snap.mode} ` +
    `bucket=${snap.charBucket} attempts=${snap.attempts} ` +
    `userSubmit->onplaying=${fmt(snap.userSubmitToFirstSoundMs)} ` +
    `textReady->onplaying=${fmt(snap.textReadyToOnplayingMs)} ` +
    `queue=${fmt(snap.queueWaitMs)} synth=${fmt(snap.synthMs)} prep=${fmt(snap.playerPrepareMs)} ` +
    `outcome=${snap.outcome}${snap.reason ? ':' + snap.reason : ''}`
  return snap
}

function settle (correlationId, outcome, reason) {
  const id = String(correlationId || '')
  const rec = active.get(id)
  if (!rec || rec.outcome !== 'active') return null
  const stage = outcome === 'cancelled' ? 'cancel' : 'end'
  rec.marks[stage] = performance.now()
  rec.outcome = outcome
  rec.reason = String(reason || '')
  active.delete(id)
  const snap = buildSnapshot(rec)
  completed.set(id, snap)
  if (completed.size > MAX_COMPLETED) {
    completed.delete(completed.keys().next().value)
  }
  return snap
}

function finish (correlationId, reason = 'played') {
  return settle(correlationId, 'played', reason)
}

function cancel (correlationId, reason = 'cancelled') {
  return settle(correlationId, 'cancelled', reason)
}

function summary (correlationId) {
  const id = String(correlationId || '')
  const done = completed.get(id)
  if (done) return done
  const cur = active.get(id)
  if (cur) return buildSnapshot(cur)
  return null
}

module.exports = {
  noteUserSubmit,
  start,
  mark,
  setMeta,
  noteSlow,
  finish,
  cancel,
  summary
}
