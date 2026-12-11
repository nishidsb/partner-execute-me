'use strict'
const memorySource = require('../../shared/memorySource.cjs')
const personaGrowth = require('../../shared/personaGrowth.cjs')

/** Candidate and approval persist before target writes. They are not a
 * cross-file transaction; a receipt failure explicitly reports partial commit. */
function createReviewEnqueuer ({ review, cfgGet = () => ({}), applyReviewItem = () => [], statBump = () => {}, log = () => {}, currentScope = () => ({}) } = {}) {
  if (!review || typeof review.load !== 'function' || typeof review.save !== 'function') throw new TypeError('review enqueuer requires review.load/save')
  return function enqueueReview (entries, requestedScope) {
    const scope = requestedScope && typeof requestedScope === 'object' ? requestedScope : (currentScope() || {})
    const workspace = String(scope.workspace || ''), roleId = String(scope.roleId || '')
    if (!workspace) return { ok: false, added: 0, dup: 0, committed: 0, error: 'no-ws' }
    const loaded = typeof review.loadReceipt === 'function' ? review.loadReceipt(workspace) : { ok: true, items: review.load(workspace) }
    if (!loaded.ok) return { ok: false, added: 0, dup: 0, committed: 0, error: loaded.reason || 'review-read-failed' }
    let items = loaded.items, added = 0, dup = 0, committed = 0, blocked = 0, auto = false
    try { auto = cfgGet().dreamAutoApprove === true } catch { }
    const persist = () => review.save(workspace, items)
    for (const entry of entries || []) {
      if (entry.kind === 'persona' && !personaGrowth.validate(entry).ok) { blocked++; continue }
      if (Object.hasOwn(entry, 'memorySource')) {
        const owned = memorySource.validate(entry.memorySource, { workspace, roleId, ...(entry.sourceJobId ? { jobId: entry.sourceJobId } : {}) })
        if (!owned.ok) return { ok: false, added, dup, committed, error: owned.reason }
      }
      const result = review.enqueue(items, entry); items = result.items
      const prior = result.item
      const retry = result.dup && ['memory', 'persona'].includes(prior?.kind) && prior.memorySourceRequired === 1 && prior.status === 'approved' && ['started', 'not-committed'].includes(prior.applyAttempt?.status)
      if (result.dup) { dup++; if (!retry) continue }
      try { if (!result.dup) { persist(); added++ } } catch (error) {
        log('[review] 候选保存失败: ' + error.message)
        return { ok: false, added, dup, committed, error: 'save-failed', partial: committed > 0 }
      }
      if (!auto) continue
      const item = result.item
      if (item.kind === 'persona') {
        const checked = item.sourceJobId
          ? personaGrowth.evidence(item, { workspace, roleId, jobId: item.sourceJobId })
          : { ok: false, reason: 'memory-source-scope' }
        if (!checked.ok || !checked.crossDay) {
          item.sourceReason = checked.reason || 'persona-cross-day-required'; blocked++
          try { persist() } catch { return { ok: false, added, dup, committed, error: 'save-failed' } }
          continue
        }
      }
      if (['memory', 'fact', 'habit', 'taste'].includes(item.kind)) {
        const checked = item.memorySourceRequired === 1 ? memorySource.projectProposal(item, { workspace, roleId }) : { ok: false, reason: 'memory-source-missing' }
        if (!checked.ok) {
          item.sourceStatus = 'unverified-source'; item.sourceReason = checked.reason; blocked++
          try { persist() } catch { return { ok: false, added, dup, committed, error: 'save-failed' } }
          continue
        }
      }
      const decision = retry ? { items, item } : review.decide(items, item.id, 'approve'); items = decision.items
      if (!decision.item) continue
      decision.item.applyAttempt = { status: 'started', at: Date.now(), key: decision.item.key }
      try { persist() } catch { return { ok: false, added, dup, committed, error: 'approval-save-failed' } }
      let receipt
      try { receipt = applyReviewItem(decision.item, { workspace, roleId }) } catch (error) { receipt = { ok: false, committed: false, reason: error.message } }
      if (Array.isArray(receipt) && !['memory', 'fact', 'habit', 'taste', 'persona'].includes(item.kind)) receipt = { ok: true, committed: true, before: receipt }
      if (!receipt || receipt.ok !== true || receipt.committed !== true) {
        decision.item.applyAttempt = { ...decision.item.applyAttempt, status: 'not-committed', reason: receipt?.reason || receipt?.error || 'commit-unconfirmed' }
        decision.item.sourceStatus = 'unverified-source'; blocked++
        try { persist() } catch { return { ok: false, added, dup, committed, error: 'apply-failure-save-failed' } }
        continue
      }
      committed++
      items = review.markApplied(items, item.id, receipt.before || []).items
      const applied = items.find(row => row.id === item.id)
      if (applied) { applied.applyAttempt = { ...applied.applyAttempt, status: 'committed' }; if (receipt.projectionKind) applied.projectionKind = receipt.projectionKind }
      try { persist() } catch { return { ok: false, added, dup, committed, error: 'apply-receipt-save-failed', partial: true } }
    }
    if (added) { try { statBump('reviewAdded', added) } catch { } }
    return { ok: true, added, dup, committed, blocked }
  }
}
module.exports = { createReviewEnqueuer }
