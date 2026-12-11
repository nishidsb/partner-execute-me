'use strict'

// A bounded derivative of the existing input/presence snapshots. It never owns
// input, presence, attention, a timer, or an experience ledger. The host calls
// tick from its existing pulse and may use the returned short-lived edge as a
// scheduling hint; it is not evidence of what the user was thinking or doing.
const defaultActionGate = require('./actionGate')
const MIN_COOLDOWN_MS = 120_000
const MIN_TYPING_MS = 120_000
const MAX_SAMPLE_GAP_MS = 90_000

function create ({ now = Date.now, emitCommand, actionGate = defaultActionGate, cooldownMs = MIN_COOLDOWN_MS } = {}) {
  const cooldown = Math.max(MIN_COOLDOWN_MS, Number(cooldownMs) || MIN_COOLDOWN_MS)
  let previous = null
  let typing = null
  let lastEmittedAt = null

  function reset () {
    previous = null
    typing = null
    // A role change or monitor reset must not create another action allowance.
  }

  function tick (facts = {}) {
    const t = Number(now())
    const roleId = String(facts.roleId || '')
    const workspace = String(facts.workspace || '')
    const input = facts.input || {}
    const result = (why, transition = null, emitted = false) => ({ why, transition, emitted })
    if (!Number.isFinite(t) || !roleId || !workspace) { reset(); return result('missing-scope') }
    if (input.available !== true || !Number.isFinite(input.humanIdleMs) || input.humanIdleMs < 0 ||
      !Number.isSafeInteger(input.humanSeq) || input.humanSeq < 0 ||
      !Number.isSafeInteger(input.humanKeySeq) || input.humanKeySeq < 0 ||
      !input.instanceId || !input.workerId) { reset(); return result('input-unavailable') }
    const sample = { at: t, roleId, workspace, instanceId: input.instanceId, workerId: input.workerId,
      humanSeq: input.humanSeq, keySeq: input.humanKeySeq, idle: input.humanIdleMs,
      humanAt: Number(input.humanAt), presence: String(facts.presence || 'unknown'),
      desktop: typeof facts.desktop?.active === 'boolean' ? facts.desktop.active : null }
    const before = previous
    previous = sample
    if (!before || before.roleId !== roleId || before.workspace !== workspace ||
      before.instanceId !== sample.instanceId || before.workerId !== sample.workerId ||
      t < before.at || t - before.at > MAX_SAMPLE_GAP_MS ||
      sample.humanSeq < before.humanSeq || sample.keySeq < before.keySeq) {
      typing = null
      return result('baseline')
    }
    const c = facts.config || {}
    // Always advance the sampled baseline, including while disabled/blocked.
    // Do not bank typing or an edge for replay after a hard gate opens.
    if (c.quietPresenceOn === false || c.petOn === false || c.petPaused === true || facts.petActive === false) {
      typing = null
      return result('disabled')
    }
    if (facts.gate?.ok !== true || facts.sleeping === true || facts.locked === true || facts.focused === true ||
      facts.busy === true || facts.game === true || !['here', 'session'].includes(sample.presence)) {
      typing = null
      return result('presence-blocked')
    }

    let kind = ''
    if (sample.keySeq > before.keySeq && sample.idle < 20_000 &&
      Number.isFinite(sample.humanAt) && sample.humanAt <= t && sample.humanAt > 0) {
      if (!typing || sample.humanAt - typing.lastKeyAt > MAX_SAMPLE_GAP_MS) {
        typing = { startedAt: before.at, lastKeyAt: sample.humanAt, keys: sample.keySeq - before.keySeq }
      } else {
        typing.lastKeyAt = sample.humanAt
        typing.keys += sample.keySeq - before.keySeq
      }
    }
    if (typing && sample.idle >= 20_000 && sample.idle <= 90_000 &&
      typing.keys >= Math.max(40, (typing.lastKeyAt - typing.startedAt) / 2000) &&
      typing.lastKeyAt - typing.startedAt >= MIN_TYPING_MS) {
      kind = 'focus-pause'
      typing = null // consume once even when the current safety gate says no
    } else if (sample.idle > 90_000) typing = null

    const freshInput = sample.humanSeq > before.humanSeq && sample.idle < 20_000
    if (!kind && freshInput && before.desktop === false && sample.desktop === true) kind = 'desktop-return'
    if (!kind && freshInput && ['away', 'gone'].includes(before.presence) && sample.presence === 'here') kind = 'presence-return'
    if (!kind) return result('no-transition')

    const transition = { kind, id: 'quiet:' + roleId + ':' + kind + ':' + sample.humanSeq + ':' + sample.humanAt,
      at: t, expiresAt: t + 90_000, roleId, workspace }
    if (lastEmittedAt !== null && t - lastEmittedAt < cooldown) return result('cooldown', transition)
    const hour = new Date(t).getHours()
    const subtle = Number(facts.cadence?.gestureBias) >= 0.65 || facts.cadence?.archetype === 'reserved' || hour >= 23 || hour < 7
    const action = subtle || kind === 'focus-pause' ? 'action:drv:neutral_l_1' : 'action:drv:cuddle_h_1'
    let allowed
    try {
      allowed = actionGate.allow({ outlet: 'quiet-presence', state: facts.state || 'idle', at: t, now: t,
        signature: action, lastAt: lastEmittedAt })
    } catch { return result('action-gate-unavailable', transition) }
    if (allowed?.ok !== true) return result(allowed?.why || 'action-blocked', transition)
    if (typeof emitCommand !== 'function') return result('outlet-unavailable', transition)
    try {
      const sent = emitCommand({ kind: 'act', actions: [action], priority: 'ambient', source: 'quiet-presence' },
        { roleId, workspace, at: t, transitionId: transition.id })
      // Do not count mere eligibility or a Promise as actual delivery. The
      // synchronous host adapter must explicitly acknowledge dispatch.
      if (!(sent === true || sent?.ok === true || sent?.sent === true)) return result('not-dispatched', transition)
      lastEmittedAt = t
      return result('emitted', transition, true)
    } catch { return result('dispatch-failed', transition) }
  }

  return { tick, reset }
}

module.exports = { create }
