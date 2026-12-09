'use strict'

function createDeferredReturnQueue ({ onRun, setTimer = setTimeout, clearTimer = clearTimeout } = {}) {
  let current = null

  function pending () { return current }

  function cancel () {
    const entry = current
    if (!entry) return null
    current = null
    try { if (entry.timer) clearTimer(entry.timer) } catch { }
    return entry
  }

  function schedule (payload, delayMs) {
    if (current) return { ok: false, reason: 'already-pending' }
    const entry = { ...(payload || {}), timer: null }
    entry.timer = setTimer(() => {
      if (current !== entry) return
      current = null
      if (typeof entry.isCurrent === 'function' && !entry.isCurrent()) return
      try { Promise.resolve(onRun && onRun(entry)).catch(() => {}) } catch { }
    }, Math.max(0, Number(delayMs) || 0))
    try { entry.timer.unref() } catch { }
    current = entry
    return { ok: true, entry }
  }

  return { pending, cancel, schedule }
}

module.exports = { createDeferredReturnQueue }
