/* A finalized reply may start speech while its full transcript subtitle translates.
 * Ordinary model deltas never authorize this path. Shared by host and overlay. */
;(function (root) {
  'use strict'

  function completeResponse (response) {
    const t = response?.transport
    return !!(response && response.contentChars > 0 && response.toolCount === 0 && t &&
      t.sawFinish === true && t.finishReason === 'stop' && t.ended === 'eof' &&
      t.readError === false && t.parseErrors === 0)
  }
  function terminalComplete (result) {
    const diagnostic = result?.diagnostics
    const responses = diagnostic?.responses
    if (result?.delivery?.status !== 'delivered' || result.delivery.reason !== 'text' ||
      diagnostic?.status !== 'delivered' || diagnostic.reason !== 'text' ||
      !Array.isArray(responses) || !responses.length || !completeResponse(responses.at(-1))) return false
    // A later language-correction request can be complete while the retained
    // original was partial. Fail closed for every non-tool body candidate.
    return responses.every(r => !r?.contentChars || r.toolCount !== 0 || completeResponse(r))
  }
  function validScope (scope) {
    return !!(scope && Number.isSafeInteger(scope.seq) && scope.seq > 0 &&
      typeof scope.roleId === 'string' && scope.roleId &&
      typeof scope.workspace === 'string' && scope.workspace &&
      Number.isSafeInteger(scope.generation) && scope.generation >= 0)
  }
  function sameScope (a, b) {
    return validScope(a) && validScope(b) && a.seq === b.seq && a.roleId === b.roleId &&
      a.workspace === b.workspace && a.generation === b.generation
  }
  function validPlan (plan) {
    return validScope(plan) && plan.version === 1 && typeof plan.turnId === 'string' && !!plan.turnId &&
      typeof plan.content === 'string' && !!plan.content.trim() && plan.content.length <= 32000
  }
  function samePlan (a, b) {
    return validPlan(a) && validPlan(b) && sameScope(a, b) &&
      a.turnId === b.turnId && a.content === b.content
  }
  function freezePlan (result, content, scope) {
    if (!terminalComplete(result) || !validScope(scope) || typeof content !== 'string' ||
      !content.trim() || content.trim() === '<listen>' || content.length > 32000 || !result.turnId) return null
    return Object.freeze({ version: 1, seq: scope.seq, turnId: String(result.turnId),
      roleId: scope.roleId, workspace: scope.workspace, generation: scope.generation, content })
  }
  function createController ({ enabled, visible, play, cancel, conflict } = {}) {
    let expected = null
    let state = null
    let blocked = false
    const revoke = () => { blocked = true; if (state) state.revoked = true }
    function reset (scope) {
      revoke()
      expected = validScope(scope) ? { ...scope } : null
      state = null
      blocked = false
    }
    function offer (plan) {
      if (blocked || !validPlan(plan) || !sameScope(expected, plan)) return false
      if (state) {
        if (!samePlan(state.plan, plan) && !state.revoked) {
          const wasStarted = state.started
          revoke()
          if (wasStarted) cancel?.()
          conflict?.('speech-content-conflict')
          state.conflicted = true
        }
        return false
      }
      state = { plan: Object.freeze({ ...plan }), started: false, revoked: false, finished: false, conflicted: false }
      if (!enabled?.()) return false
      state.started = true
      const owner = state
      const current = () => state === owner && !owner.revoked
      try { Promise.resolve(play?.(plan.content, current, plan)).catch(() => { if (current()) revoke() }) } catch { revoke() }
      return true
    }
    function finish (event) {
      const plan = event?.speechPlan
      if (!state) return { handled: !!plan }
      if (event?.seq != null && event.seq !== state.plan.seq) return { handled: !!plan }
      // Reloaded/newly hosted overlays must not replay a missed finalized plan.
      if (!sameScope(expected, state.plan)) return { handled: true }
      if (!samePlan(state.plan, plan) || !sameScope(plan, event) ||
        event.turnId !== state.plan.turnId || event.content !== state.plan.content) {
        const wasLive = state.started && !state.revoked
        revoke()
        if (wasLive) cancel?.()
        if (!state.conflicted) conflict?.('speech-content-conflict')
        state.conflicted = true
        return { handled: true }
      }
      if (state.finished) return { handled: true }
      state.finished = true
      return { handled: true, text: !state.started && !state.revoked && !!visible?.() && !enabled?.() }
    }
    return { reset, offer, finish, revoke }
  }
  const api = { terminalComplete, freezePlan, createController, sameScope, samePlan }
  root.assistantSpeechPlan = api
  if (typeof module !== 'undefined' && module.exports) module.exports = api
})(typeof window !== 'undefined' ? window : globalThis)
