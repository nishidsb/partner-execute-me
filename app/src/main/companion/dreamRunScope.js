'use strict'

/** Owns the role/workspace lease for one asynchronous dream generation. */
function createDreamRunScope ({ currentScope = () => ({}) } = {}) {
  let generation = 0
  let nextId = 0
  let activeId = 0

  const normalize = (scope) => Object.freeze({
    workspace: String((scope && scope.workspace) || ''),
    roleId: String((scope && scope.roleId) || '')
  })
  const sameScope = (a, b) => a.workspace === b.workspace && a.roleId === b.roleId

  return {
    begin (requestedScope) {
      if (activeId) return { ok: false, error: 'busy' }
      const scope = normalize(requestedScope)
      if (!scope.workspace || !scope.roleId) return { ok: false, error: 'no-scope' }
      const token = Object.freeze({ id: ++nextId, generation, scope })
      activeId = token.id
      return { ok: true, token }
    },

    isCurrent (token) {
      if (!token || token.id !== activeId || token.generation !== generation) return false
      try { return sameScope(normalize(currentScope()), token.scope) } catch { return false }
    },

    async generate (token, work) {
      if (!this.isCurrent(token)) return { ok: false, error: 'stale-scope' }
      let value
      try { value = await work(token.scope) } catch (error) {
        return { ok: false, error: error && error.message ? error.message : String(error) }
      }
      if (!this.isCurrent(token)) return { ok: false, error: 'stale-scope' }
      return { ok: true, value }
    },

    /** Run all post-model side effects only while the original role still owns the lease. */
    commit (token, fn) {
      if (!this.isCurrent(token)) return { ok: false, error: 'stale-scope' }
      try { return { ok: true, value: fn(token.scope) } } catch (error) {
        return { ok: false, error: error && error.message ? error.message : String(error) }
      }
    },

    invalidate () { generation++ },

    end (token) {
      if (token && token.id === activeId) activeId = 0
    }
  }
}

module.exports = { createDreamRunScope }
