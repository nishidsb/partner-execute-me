'use strict'

/** Write a reviewed stable fact into the explicitly targeted role's long-term doc. */
function createRememberFactWriter ({ partner, factGuard, currentRole = () => '', log = () => {} } = {}) {
  if (!partner || typeof partner.readDoc !== 'function' || typeof partner.remember !== 'function') {
    throw new TypeError('remember fact writer requires partner.readDoc/remember')
  }
  return function rememberFact (text, roleId) {
    try {
      const fact = String(text || '').trim()
      const targetRole = String(roleId || currentRole() || '')
      if (!fact || !targetRole) return false
      try {
        if (factGuard && factGuard.hasSimilarFact(partner.readDoc(targetRole) || '', fact)) return false
      } catch { }
      partner.remember(fact, { section: 'fact', scope: targetRole })
      return true
    } catch (err) {
      try { log('[memory] 写长期事实失败: ' + (err && err.message)) } catch { }
      return false
    }
  }
}

module.exports = { createRememberFactWriter }
