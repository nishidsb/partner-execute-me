'use strict'

const { FRESH_INPUT_MS } = require('./activeCompanionship')

const DEFAULT_DURATION_MS = 20 * 60 * 1000

/* A short-lived, evidence-backed desktop contact window; never persisted. */
function createContactSession ({ facts = () => null, input = () => null, locked = () => false,
  now = () => Date.now(), durationMs = DEFAULT_DURATION_MS } = {}) {
  let until = 0
  let lastHumanAt = 0
  let lastLocalAt = 0
  let scope = ''
  let blockedAt = 0
  let lastReadAt = 0

  function read () {
    const t = now()
    let f = null
    let i = null
    let isLocked = true
    try { f = facts() } catch { }
    try { i = f && f.input ? f.input : input() } catch { }
    try { isLocked = locked() === true } catch { }

    const nextScope = JSON.stringify([f && f.workspace || '', f && f.roleId || ''])
    if (nextScope !== scope || (lastReadAt && t < lastReadAt)) {
      until = 0; lastHumanAt = 0; lastLocalAt = 0
      if (scope) blockedAt = t
      scope = nextScope
    }
    lastReadAt = t
    const humanAt = Number(i && i.humanAt) || 0
    const localAt = Number(f && f.lastLocalAt) || 0

    const sleeping = !!(f && f.sleeping)
    const away = !!(f && (f.declaredAway || f.soft))
    if (sleeping || away || isLocked) {
      until = 0; blockedAt = t
      lastHumanAt = Math.max(lastHumanAt, humanAt)
      lastLocalAt = Math.max(lastLocalAt, localAt)
      return { active: false, until: 0, source: sleeping ? 'sleep' : away ? 'declared-away' : 'locked' }
    }
    if (!i || i.available !== true) {
      until = 0; blockedAt = t
      lastHumanAt = Math.max(lastHumanAt, humanAt)
      lastLocalAt = Math.max(lastLocalAt, localAt)
      return { active: false, until: 0, source: 'input-unavailable' }
    }

    const newHuman = humanAt > lastHumanAt
    const newLocal = localAt > lastLocalAt
    lastHumanAt = Math.max(lastHumanAt, humanAt)
    lastLocalAt = Math.max(lastLocalAt, localAt)

    const idle = i.humanIdleMs
    const fresh = Number.isFinite(idle) && idle >= 0 && idle < FRESH_INPUT_MS
    const freshAt = fresh ? (humanAt > 0 ? humanAt : t - idle) : 0
    const evidenceAt = Math.max(newHuman ? humanAt : 0, newLocal ? localAt : 0, freshAt)
    if (evidenceAt > blockedAt && evidenceAt <= t) until = Math.max(until, evidenceAt + durationMs)

    const active = until > t
    return { active, until: active ? until : 0,
      source: active ? (newLocal ? 'user-message' : newHuman || fresh ? 'recent-input' : 'bounded-session')
        : i && i.available === true ? 'expired-or-unconfirmed' : 'input-unavailable' }
  }

  function reset () {
    until = 0
    lastHumanAt = 0
    lastLocalAt = 0
    blockedAt = now()
  }

  return { read, reset }
}

module.exports = { createContactSession, DEFAULT_DURATION_MS }
