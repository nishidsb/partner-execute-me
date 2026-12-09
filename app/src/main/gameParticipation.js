'use strict'
// Confirmed participation is a bounded overlap with foreground game and fresh local interaction.
// The process runtime/fullscreen time is retained separately. Never extrapolate across gaps/restarts.
const { performance } = require('node:perf_hooks')
function create ({ mono = () => performance.now(), now = Date.now, instanceId = require('node:crypto').randomUUID() } = {}) {
  let last = mono(), eligible = false, expiry = last, credited = 0, running = 0
  let sessionId = '', name = '', seen = new Set()
  function begin (game, { resume = false } = {}) {
    if (!resume || name !== game) { credited = 0; running = 0; sessionId = require('node:crypto').randomUUID(); seen = new Set() }
    name = game; last = mono(); eligible = false; expiry = last
    return sessionId
  }
  function sample (facts = {}) {
    const t = mono(), dt = Math.max(0, t - last)
    // Heartbeats are normally 1s. A suspended process cannot claim the unobserved interval.
    if (dt <= 5000) { running += dt; if (eligible) credited += Math.max(0, Math.min(t, expiry) - last) }
    const idle = Number(facts.localIdleMs)
    eligible = facts.gameForeground === true && facts.sleeping !== true && facts.sourceAvailable === true &&
      facts.localIdleMs != null && Number.isFinite(idle) && idle >= 0 && idle < 120000
    expiry = eligible ? t + 120000 - idle : t
    last = t
    return state()
  }
  function state () { return { sessionId, instanceId, name, confirmedMs: Math.round(credited), runtimeMs: Math.round(running), at: now(), participating: eligible } }
  function finish (id) { if (!id || id !== sessionId || seen.has(id)) return { ...state(), duplicate: true }; seen.add(id); eligible = false; return state() }
  return { begin, sample, state, finish }
}
module.exports = { create }
