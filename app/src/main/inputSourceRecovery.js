'use strict'
// 0.97.2: existing health tick drives at most two transient-source recoveries.
// Emergency/manual detach is never undone. Brief ready frames do not reset budget.
function create ({ snapshot, restart, enabled, now = Date.now, log = () => {} }) {
  let attempts = [], due = null, busy = false, readySince = null, last = null
  const transient = reason => /^(?:native-reason:[1236]|native-exit:[1236]|late-native-frame|parent-lease-expired|worker-exited)/.test(String(reason || ''))
  function tick () {
    const t = now(), s = snapshot()
    attempts = attempts.filter(at => t - at < 600000)
    if (!enabled()) { due = null; return }
    if (s.available) {
      due = null; readySince ??= t
      if (t - readySince >= 300000) attempts = []
      return
    }
    readySince = null
    if (busy || !transient(s.health?.reason) || attempts.length >= 2) { due = null; return }
    due ??= t + (attempts.length ? 30000 : 2000)
    if (t < due) return
    busy = true; attempts.push(t); due = null
    Promise.resolve().then(() => restart('bounded-transient-recovery')).then(result => {
      last = { at: now(), stopped: result?.stopped === true, started: result?.started === true }
      log('[input-source] bounded recovery ' + attempts.length + ': ' + (last.started ? 'started' : 'not-started'))
    }, () => { last = { at: now(), stopped: false, started: false } }).finally(() => { busy = false })
  }
  return { tick, status: () => ({ busy, attempts: attempts.length, maximum: 2, exhausted: attempts.length >= 2, nextAt: due, last }) }
}
module.exports = { create }
