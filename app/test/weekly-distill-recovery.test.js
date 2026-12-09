'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { spawnSync } = require('node:child_process')
const self = require('../src/main/companion/self')
const inner = require('../src/main/companion/inner')
const jobs = require('../src/main/companion/weeklyDistillJobs')
const reflection = require('../src/main/companion/memoryReflection')
const review = require('../src/main/companion/review')
const { createReviewEnqueuer } = require('../src/main/companion/reviewEnqueuer')

const ROOT = path.resolve(__dirname, '..')
let serial = 0

function createWorkspace (t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ryza-weekly-recovery-'))
  const workspace = path.join(root, 'role-workspace')
  const roleId = 'weekly-recovery-' + (++serial)
  self.ensure(workspace)
  for (let age = 0; age < 3; age++) {
    const date = self.dateStr(new Date(Date.now() - age * 86400000))
    assert.equal(self.writeDay(workspace, date, `第${age + 1}天：我想给故事留一点空白，也保留人物犹豫的停顿。`), true)
  }
  t.after(() => {
    inner.setContext({ wsDir: '', roleId: '', memoryWriter: null, enqueueReview: undefined })
    fs.rmSync(root, { recursive: true, force: true })
  })
  return { root, workspace, roleId }
}

function proposal (request) {
  const prompt = request.messages.find(message => message.role === 'user').content
  const envelope = JSON.parse(prompt.slice(prompt.indexOf('{"schema":')).split('\n')[0])
  const source = envelope.sources.find(row => row.world === 'document')
  assert.ok(source)
  return {
    content: JSON.stringify({ proposals: [{ kind: 'memory', text: '给故事留一点空白', sourceRefs: [{ source: source.id, quote: source.text }] }] }),
    localTask: { stopConfirmed: true, finishReason: 'stop', discarded: false }
  }
}

test('weekly terminal reply survives a process restart without another model request', async t => {
  const w = createWorkspace(t)
  const reviewFile = path.join(w.root, 'review.json')
  const modelCalls = []
  const enqueueReview = entries => {
    fs.writeFileSync(reviewFile, JSON.stringify(entries))
    return { ok: true, added: entries.length, committed: 0 }
  }
  const originalPrepare = reflection.prepare

  // Emulate termination immediately after the durable terminal response write:
  // the host callback completes, then the current process disappears before
  // parsing, enqueueing review, or updating lastDistill.
  reflection.prepare = options => originalPrepare({ ...options, onTerminal: packet => {
    assert.equal(options.onTerminal(packet), true)
    throw Error('simulated-process-exit-after-terminal-cache')
  } })
  try {
    inner.setContext({ wsDir: w.workspace, roleId: w.roleId,
      memoryWriter: async request => { modelCalls.push(request); return proposal(request) }, enqueueReview })
    const interrupted = await inner.distill()
    assert.equal(interrupted.ok, false)
    assert.equal(interrupted.error, 'simulated-process-exit-after-terminal-cache')
    assert.equal(modelCalls.length, 1)
    assert.equal(fs.existsSync(reviewFile), false)
    assert.equal(self.getState(w.workspace).lastDistill, undefined)
    const durable = jobs.readState(w.workspace, w.roleId)
    assert.equal(durable.ok, true)
    assert.equal(durable.rows.length, 1)
    assert.equal(durable.rows[0].status, 'ready', JSON.stringify({ durable, interrupted }))
    assert.equal(durable.rows[0].terminal.stopConfirmed, true)
    assert.equal(durable.rows[0].rawSha256.length, 64)
  } finally { reflection.prepare = originalPrepare }

  const child = `
    const fs=require('node:fs')
    const inner=require(${JSON.stringify(path.join(ROOT, 'src/main/companion/inner.js'))})
    const self=require(${JSON.stringify(path.join(ROOT, 'src/main/companion/self.js'))})
    const jobs=require(${JSON.stringify(path.join(ROOT, 'src/main/companion/weeklyDistillJobs.js'))})
    const workspace=${JSON.stringify(w.workspace)}, roleId=${JSON.stringify(w.roleId)}
    const reviewFile=${JSON.stringify(reviewFile)}, modelFile=${JSON.stringify(path.join(w.root, 'model-called'))}
    inner.setContext({wsDir:workspace,roleId,
      memoryWriter:async()=>{fs.writeFileSync(modelFile,'unexpected');throw Error('ready weekly job must not POST')},
      enqueueReview:(entries)=>{fs.writeFileSync(reviewFile,JSON.stringify(entries));return{ok:true,added:entries.length,committed:0}}})
    inner.distill().then(result=>{
      fs.writeFileSync(${JSON.stringify(path.join(w.root, 'child-result.json'))},JSON.stringify({result,lastDistill:self.getState(workspace).lastDistill,status:jobs.readState(workspace,roleId).rows[0]?.status}))
    }).catch(error=>{console.error(error);process.exitCode=1})
  `
  const run = spawnSync(process.execPath, ['-e', child], { cwd: ROOT, encoding: 'utf8', timeout: 30000 })
  assert.equal(run.status, 0, run.stderr || run.stdout)
  assert.equal(fs.existsSync(path.join(w.root, 'model-called')), false)
  const recovered = JSON.parse(fs.readFileSync(path.join(w.root, 'child-result.json'), 'utf8'))
  assert.equal(recovered.result.ok, true, JSON.stringify(recovered.result))
  assert.equal(recovered.lastDistill, self.dateStr())
  assert.equal(recovered.status, 'done')
  const entries = JSON.parse(fs.readFileSync(reviewFile, 'utf8'))
  assert.equal(entries.length, 1)
  assert.equal(entries[0].memorySourceRequired, 1)
  assert.equal(entries[0].sourceRefs.length, 1)
  assert.ok(entries[0].memorySource.sources.some(source => source.world === 'document'))
  assert.equal(jobs.readState(w.workspace, w.roleId).rows[0].raw, null)
})

test('unknown interrupted weekly generation blocks before a second model call', async t => {
  const w = createWorkspace(t)
  const days = self.recentDays(w.workspace, 7)
  const jobId = jobs.stableJobId({ workspace: w.workspace, roleId: w.roleId, diaries: days })
  const envelope = require('../src/main/companion/memorySourceHost').collect({ workspace: w.workspace, roleId: w.roleId, jobId, diaries: days, self })
  assert.equal(jobs.reserve({ workspace: w.workspace, roleId: w.roleId, jobId, envelope }).status, 'started')
  let calls = 0
  inner.setContext({ wsDir: w.workspace, roleId: w.roleId, memoryWriter: async () => { calls++; throw Error('must not regenerate') }, enqueueReview: () => { throw Error('must not enqueue') } })
  const result = await inner.distill()
  assert.equal(result.ok, false)
  assert.equal(result.blocked, true)
  assert.equal(result.error, 'weekly-generation-interrupted')
  assert.equal(calls, 0)
  assert.equal(jobs.readState(w.workspace, w.roleId).rows[0].status, 'blocked')
})

test('cached weekly output is not applied after its diary source changes', async t => {
  const w = createWorkspace(t)
  const days = self.recentDays(w.workspace, 7)
  const jobId = jobs.stableJobId({ workspace: w.workspace, roleId: w.roleId, diaries: days })
  const envelope = require('../src/main/companion/memorySourceHost').collect({ workspace: w.workspace, roleId: w.roleId, jobId, diaries: days, self })
  assert.equal(jobs.reserve({ workspace: w.workspace, roleId: w.roleId, jobId, envelope }).ok, true)
  assert.equal(jobs.markReady({ workspace: w.workspace, roleId: w.roleId, jobId, envelope,
    raw: JSON.stringify({ proposals: [] }), terminal: { stopConfirmed: true, finishReason: 'stop', discarded: false } }).ok, true)
  const prior = days.find(day => day.date !== self.dateStr())
  assert.ok(prior)
  self.writeDay(w.workspace, prior.date, '原日记已修订，旧内容不再成立。')
  let calls = 0
  inner.setContext({ wsDir: w.workspace, roleId: w.roleId, memoryWriter: async () => { calls++; throw Error('cached response should be reused') }, enqueueReview: () => { throw Error('stale source must not be committed') } })
  const result = await inner.distill()
  assert.equal(result.ok, false)
  assert.equal(result.error, 'weekly-job-source-conflict')
  assert.equal(calls, 0)
  assert.equal(self.getState(w.workspace).lastDistill, undefined)
})

test('preflight refusal is retryable while unknown-generation and changed job bindings fail closed', async t => {
  const w = createWorkspace(t)
  const days = self.recentDays(w.workspace, 7)
  const jobId = jobs.stableJobId({ workspace: w.workspace, roleId: w.roleId, diaries: days })
  const envelope = require('../src/main/companion/memorySourceHost').collect({ workspace: w.workspace, roleId: w.roleId, jobId, diaries: days, self })
  assert.equal(jobs.reserve({ workspace: w.workspace, roleId: w.roleId, jobId, envelope }).status, 'started')
  assert.equal(jobs.markWaiting({ workspace: w.workspace, roleId: w.roleId, jobId, envelope, reason: 'resource-busy' }).ok, true)
  const retry = jobs.reserve({ workspace: w.workspace, roleId: w.roleId, jobId, envelope })
  assert.equal(retry.ok, true)
  assert.equal(retry.status, 'started')
  const changed = { ...envelope, binding: { ...envelope.binding, jobId: 'weekly:wrong' } }
  assert.equal(jobs.reserve({ workspace: w.workspace, roleId: w.roleId, jobId, envelope: changed }).ok, false)
  const file = path.join(w.workspace, 'self', 'weekly-distill-jobs.json')
  fs.writeFileSync(file, '{corrupt')
  assert.equal(jobs.readState(w.workspace, w.roleId).ok, false)
})

test('legacy terminal receipts normalize missing discarded while explicit discard is refused', async () => {
  const envelope = require('../src/shared/memorySource.cjs').create({
    roleId: 'role-legacy-terminal', workspace: 'C:/workspace/role-legacy-terminal', jobId: 'weekly:legacy-terminal',
    policy: 'reported-content', sources: [{ id: 's1', origin: 'authored-document', world: 'document', subject: 'role-legacy-terminal',
      at: Date.now(), recordRef: 'diary:2026-11-29', text: '我想给故事留一点空白。' }]
  })
  const raw = JSON.stringify({ proposals: [] })
  const absent = await reflection.prepare({ envelope, writer: async () => ({
    content: raw, localTask: { stopConfirmed: true, finishReason: 'stop' }
  }) })
  assert.equal(absent.ok, true)
  assert.deepEqual(absent.terminal, { stopConfirmed: true, finishReason: 'stop', discarded: false })
  const discarded = await reflection.prepare({ envelope, writer: async () => ({
    content: raw, localTask: { stopConfirmed: true, finishReason: 'stop', discarded: true }
  }) })
  assert.equal(discarded.ok, false)
  assert.equal(discarded.error, 'local-memory-stop-unconfirmed')
})

test('empty terminal output is blocked instead of becoming an unrecoverable ready job', async t => {
  const w = createWorkspace(t)
  let calls = 0
  inner.setContext({ wsDir: w.workspace, roleId: w.roleId,
    memoryWriter: async () => { calls++; return { content: '  ', localTask: { stopConfirmed: true, finishReason: 'stop', discarded: false } } },
    enqueueReview: () => { throw Error('empty output cannot reach review') } })
  const result = await inner.distill()
  const state = jobs.readState(w.workspace, w.roleId)
  assert.equal(result.ok, false)
  assert.equal(result.error, 'memory-preparation-save-failed')
  assert.equal(calls, 1)
  assert.equal(state.rows[0].status, 'blocked')
  assert.notEqual(state.rows[0].status, 'ready')
})

test('manual and scheduled callers share one in-flight weekly generation', async t => {
  const w = createWorkspace(t)
  let calls = 0, reviews = 0, release
  const gate = new Promise(resolve => { release = resolve })
  inner.setContext({ wsDir: w.workspace, roleId: w.roleId,
    memoryWriter: async request => { calls++; await gate; return proposal(request) },
    enqueueReview: entries => { reviews++; return { ok: true, added: entries.length, committed: 0 } } })
  const first = inner.distill()
  assert.equal(calls, 1)
  const second = inner.distill()
  release()
  const results = await Promise.all([first, second])
  assert.equal(calls, 1)
  assert.equal(reviews, 1)
  assert.equal(results[0].ok, true)
  assert.deepEqual(results[1], results[0])
  assert.equal(jobs.readState(w.workspace, w.roleId).rows[0].status, 'done')
})

test('partial review enqueue and receipt/done failures recover idempotently from the same ready response', async t => {
  const w = createWorkspace(t)
  let calls = 0, failReceipt = true, failDone = true, failPartialEnqueue = true
  const originalReceipt = self.patchStateReceipt
  const originalDone = jobs.markDone
  self.patchStateReceipt = (...args) => {
    if (failReceipt) { failReceipt = false; return { ok: false, error: 'simulated-state-write-failure' } }
    return originalReceipt(...args)
  }
  jobs.markDone = (...args) => {
    if (failDone) { failDone = false; return { ok: false, error: 'simulated-done-write-failure' } }
    return originalDone(...args)
  }
  const actualEnqueue = createReviewEnqueuer({ review, cfgGet: () => ({ dreamAutoApprove: false }) })
  const enqueueReview = (entries, scope) => {
    const result = actualEnqueue(entries, scope)
    if (failPartialEnqueue) {
      failPartialEnqueue = false
      return { ...result, ok: false, partial: true, error: 'simulated-partial-review-write' }
    }
    return result
  }
  inner.setContext({ wsDir: w.workspace, roleId: w.roleId,
    memoryWriter: async request => { calls++; return proposal(request) }, enqueueReview })
  try {
    const partial = await inner.distill()
    assert.equal(partial.ok, false)
    assert.equal(partial.error, 'simulated-partial-review-write')
    assert.equal(jobs.readState(w.workspace, w.roleId).rows[0].status, 'ready')
    assert.equal(review.load(w.workspace).length, 1)

    const receiptFailure = await inner.distill()
    assert.equal(receiptFailure.ok, false)
    assert.equal(receiptFailure.error, 'distill-state-save-failed')
    assert.equal(receiptFailure.queued, true)
    assert.equal(review.load(w.workspace).length, 1)

    const doneFailure = await inner.distill()
    assert.equal(doneFailure.ok, false)
    assert.equal(doneFailure.error, 'simulated-done-write-failure')
    assert.equal(doneFailure.queued, true)
    assert.equal(review.load(w.workspace).length, 1)

    const recovered = await inner.distill()
    assert.equal(recovered.ok, true)
    assert.equal(calls, 1)
    const rows = review.load(w.workspace)
    assert.equal(rows.length, 1)
    assert.equal(rows[0].votes, 1)
    assert.equal(jobs.readState(w.workspace, w.roleId).rows[0].status, 'done')
    assert.ok(self.getState(w.workspace).lastDistill)
  } finally {
    self.patchStateReceipt = originalReceipt
    jobs.markDone = originalDone
  }
})

test('weekly job ledger reclaims only old completed rows at capacity', async t => {
  const w = createWorkspace(t)
  const host = require('../src/main/companion/memorySourceHost')
  const rows = []
  const now = Date.now()
  for (let i = 0; i < 64; i++) {
    const id = 'weekly:capacity-' + i
    const envelope = host.collect({ workspace: w.workspace, roleId: w.roleId, jobId: id, diaries: self.recentDays(w.workspace, 7), self })
    const reserved = jobs.reserve({ workspace: w.workspace, roleId: w.roleId, jobId: id, envelope, now: now - i * 1000 })
    assert.equal(reserved.ok, true)
    assert.equal(jobs.markDone({ workspace: w.workspace, roleId: w.roleId, jobId: id, envelope }).ok, true)
  }
  // Make the oldest completed rows eligible for retention without touching
  // unresolved rows; reserve must reclaim and then create the new job.
  const stateFile = path.join(w.workspace, 'self', 'weekly-distill-jobs.json')
  const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'))
  state.jobs[0].touchedAt = now - jobs.COMPLETED_RETENTION_MS - 1
  fs.writeFileSync(stateFile, JSON.stringify(state, null, 2))
  const id = 'weekly:capacity-new'
  const envelope = host.collect({ workspace: w.workspace, roleId: w.roleId, jobId: id, diaries: self.recentDays(w.workspace, 7), self })
  const created = jobs.reserve({ workspace: w.workspace, roleId: w.roleId, jobId: id, envelope, now })
  assert.equal(created.ok, true)
  assert.equal(jobs.readState(w.workspace, w.roleId).rows.some(row => row.id === id), true)
})

test('weekly ledger refuses capacity when all rows are unresolved', async t => {
  const w = createWorkspace(t)
  const host = require('../src/main/companion/memorySourceHost')
  const now = Date.now() - jobs.COMPLETED_RETENTION_MS - 1
  for (let i = 0; i < 64; i++) {
    const id = 'weekly:unresolved-' + i
    const envelope = host.collect({ workspace: w.workspace, roleId: w.roleId, jobId: id, diaries: self.recentDays(w.workspace, 7), self })
    assert.equal(jobs.reserve({ workspace: w.workspace, roleId: w.roleId, jobId: id, envelope, now }).ok, true)
    assert.equal(jobs.markBlocked({ workspace: w.workspace, roleId: w.roleId, jobId: id, envelope, reason: 'unknown-generation' }).ok, true)
  }
  const id = 'weekly:unresolved-new'
  const envelope = host.collect({ workspace: w.workspace, roleId: w.roleId, jobId: id, diaries: self.recentDays(w.workspace, 7), self })
  const refused = jobs.reserve({ workspace: w.workspace, roleId: w.roleId, jobId: id, envelope, now: Date.now() })
  assert.equal(refused.ok, false)
  assert.equal(refused.error, 'weekly-job-capacity')
  assert.equal(jobs.readState(w.workspace, w.roleId).rows.filter(row => row.status === 'blocked').length, 64)
})
