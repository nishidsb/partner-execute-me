'use strict'

function createTurnScope (roleId, workspaceDirFor, generation = 0) {
  const id = String(roleId || '')
  const workspace = typeof workspaceDirFor === 'function' ? String(workspaceDirFor(id) || '') : ''
  const turnGeneration = Number(generation) || 0
  return Object.freeze({
    roleId: id,
    workspace,
    generation: turnGeneration,
    isCurrent: (currentRoleId, currentGeneration) =>
      String(currentRoleId || '') === id && Number(currentGeneration) === turnGeneration
  })
}

function createTurnSink (scope, getCurrent, sink) {
  return (...args) => {
    const current = typeof getCurrent === 'function' ? getCurrent() : null
    if (!scope || typeof scope.isCurrent !== 'function' || !current ||
      !scope.isCurrent(current.roleId, current.generation)) return false
    if (typeof sink === 'function') sink(...args)
    return true
  }
}

module.exports = { createTurnScope, createTurnSink }
