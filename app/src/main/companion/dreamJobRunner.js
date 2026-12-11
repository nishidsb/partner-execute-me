'use strict'

// Executes one source-bound dream job. All model work remains outside commit;
// only a terminal local reply is cached, and downstream writes can be retried
// from that exact reply without creating a second generation request.
function defaultCommit (callback, scope) {
  try { return { ok: true, value: callback(scope) } } catch (error) { return { ok: false, error: error?.message || String(error) } }
}

function currentTrue () { return true }
function ignoreHabitAging () {}

async function runDreamJob (options = {}) {
  const workspace = options.workspace
  const roleId = options.roleId
  const today = options.today
  const jobId = options.jobId
  const envelope = options.envelope
  const self = options.self
  const jobs = options.jobs
  const host = options.host
  const reflection = options.reflection
  const writer = options.writer
  const enqueueReview = options.enqueueReview
  const generate = options.generate
  const isCurrent = typeof options.isCurrent === 'function' ? options.isCurrent : currentTrue
  const commitRunner = typeof options.commit === 'function' ? options.commit : defaultCommit
  const readProfile = options.readProfile
  const habitAging = typeof options.habitAging === 'function' ? options.habitAging : ignoreHabitAging
  const now = typeof options.now === 'function' ? options.now : Date.now
  const scope = { workspace, roleId }
  const reserved = jobs.reserve({ ...scope, jobId, envelope, now: now() })
  if (!reserved.ok) return { ok: false, error: reserved.error, blocked: reserved.blocked === true }
  if (reserved.status === 'done') return { ok: true, alreadyDone: true }

  let prepared, terminalCached = reserved.status === 'ready'
  if (reserved.status === 'ready') {
    prepared = reflection.fromRaw({ envelope, raw: reserved.raw, context: '回看最近两天的发言、作品和想法', allowPersona: true })
  } else {
    try {
      const generated = await generate(() => reflection.prepare({ envelope, writer, allowPersona: true,
        context: '回看最近两天的发言、作品和想法',
        onTerminal: ({ raw, terminal }) => {
          const saved = jobs.markReady({ ...scope, jobId, envelope, raw, terminal })
          terminalCached = saved.ok === true
          return terminalCached
        }
      }))
      if (!generated?.ok) {
        if (!terminalCached) jobs.markBlocked({ ...scope, jobId, envelope, reason: generated?.error || 'stale-scope' })
        return { ok: false, error: generated?.error || 'stale-scope' }
      }
      prepared = generated.value
    } catch (error) {
      if (!terminalCached) jobs.markBlocked({ ...scope, jobId, envelope, reason: error?.message || 'dream-generation-threw' })
      return { ok: false, error: error?.message || 'dream-generation-threw' }
    }
    if (!prepared?.ok) {
      if (prepared?.preflightOnly) jobs.markWaiting({ ...scope, jobId, envelope, reason: prepared.error })
      else if (!terminalCached) jobs.markBlocked({ ...scope, jobId, envelope, reason: prepared?.error || 'dream-preparation-invalid' })
      return prepared || { ok: false, error: 'dream-preparation-invalid' }
    }
  }

  if (!prepared?.ok) {
    if (!terminalCached) jobs.markBlocked({ ...scope, jobId, envelope, reason: prepared?.error || 'dream-preparation-invalid' })
    return prepared || { ok: false, error: 'dream-preparation-invalid' }
  }
  if (!isCurrent()) return { ok: false, error: 'stale-scope' }
  if (!envelope.sources.every(source => host.current(source, envelope, { self, readProfile }))) {
    jobs.markBlocked({ ...scope, jobId, envelope, reason: 'memory-source-stale' })
    return { ok: false, error: 'memory-source-stale' }
  }

  const committed = commitRunner(currentScope => {
    if (!isCurrent()) throw Error('stale-scope')
    if (!envelope.sources.every(source => host.current(source, envelope, { self, readProfile }))) throw Error('memory-source-stale')
    const result = enqueueReview(prepared.entries, currentScope || scope)
    if (!result || result.ok === false) throw Error(result?.error || 'review-enqueue-failed')
    const receipt = self.patchStateReceipt(currentScope?.workspace || workspace, { lastDream: today, lastDreamAt: now() })
    if (!receipt?.ok) throw Error('dream-state-save-failed')
    return result
  }, scope)
  if (!committed?.ok) return { ok: false, error: committed?.error || 'stale-scope' }

  const completed = jobs.markDone({ ...scope, jobId, envelope })
  if (!completed.ok) return { ok: false, error: completed.error || 'dream-job-complete-save-failed', queued: true }
  try { habitAging(workspace) } catch { }
  const result = committed.value || {}
  return { ok: true, added: result.added || 0, dup: result.dup || 0, committed: result.committed || 0,
    blocked: result.blocked || 0, sourceReviewPassed: prepared.sourceReviewPassed === true, entries: prepared.entries }
}

module.exports = { runDreamJob }
