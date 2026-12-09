'use strict'

function createDraftResolver (deps) {
  const dpt = deps.dpt

  return async function resolveDraft (input = {}) {
    const isCurrent = (scope) => {
      if (typeof deps.isCurrent === 'function' && !deps.isCurrent(scope)) return false
      return typeof input.isCurrent !== 'function' || input.isCurrent()
    }
    const scope = typeof deps.captureScope === 'function'
      ? deps.captureScope(input.scope, input.isCurrent)
      : null
    if (!scope || !scope.state || !isCurrent(scope)) {
      return { ok: false, stale: true, why: 'stale-scope' }
    }

    const now = typeof deps.now === 'function' ? deps.now() : Date.now()
    const choice = dpt.openChoiceOf(scope.state, { ws: scope.workspace, roleId: scope.roleId, now })
    if (!choice) return { ok: false, why: 'no-choice' }
    if (input.choiceId !== undefined && (input.choiceId !== choice.id || input.docId !== choice.docId || input.baseRev !== choice.baseRev)) return { ok: false, why: 'stale-choice' }

    let byKey = String(input.by || '')
    if (!byKey && input.text) {
      const parsed = dpt.textResolveParse(input.text)
      if (!parsed) return { ok: false, why: 'not-choice' }
      byKey = 'text-' + parsed
    }
    if (!byKey && input.pick) byKey = 'button-' + input.pick

    const result = dpt.resolveChoice(scope.state, { choice, by: byKey, text: input.text, roleId: scope.roleId, now })
    if (typeof deps.persist === 'function') deps.persist(scope.state, scope)
    const emit = (payload) => {
      if (isCurrent(scope) && typeof deps.broadcast === 'function') deps.broadcast(scope, payload)
    }
    emit({ kind: result.ok ? 'resolved' : 'reject', choice: dpt.publicChoice(choice), why: result.why })

    if (result.ok && (result.action === 'adopt' || result.action === 'preset')) {
      if (typeof deps.adopt === 'function') {
        result.adoption = await deps.adopt(choice, scope.state, scope, result)
      }
      if (typeof deps.persist === 'function') deps.persist(scope.state, scope)
      emit({ kind: 'resolved', choice: dpt.publicChoice(choice) })
    } else if (result.ok && result.action === 'cancel' && typeof deps.restore === 'function') {
      const restored = await deps.restore(choice, scope.state, scope)
      if (typeof deps.persist === 'function') deps.persist(scope.state, scope)
      result.restored = !!(restored && restored.ok && restored.restored)
      result.restoreAlready = !!(restored && restored.already)
      result.restoreWhy = String((restored && restored.why) || '')
    }

    if (!isCurrent(scope)) return { ...result, stale: true }
    return result
  }
}

module.exports = { createDraftResolver }
