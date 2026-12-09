'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { spawnSync } = require('node:child_process')
const self = require('../src/main/companion/self')
const host = require('../src/main/companion/memorySourceHost')
const jobs = require('../src/main/companion/dreamJobs')
const reflection = require('../src/main/companion/memoryReflection')
const { runDreamJob } = require('../src/main/companion/dreamJobRunner')
const review = require('../src/main/companion/review')
const { createReviewEnqueuer } = require('../src/main/companion/reviewEnqueuer')

const ROOT = path.resolve(__dirname, '..')
let serial = 0

function createWorkspace (t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ryza-dream-recovery-'))
  const workspace = path.join(root, 'role-workspace')
  const roleId = 'dream-recovery-' + (++serial)
  self.ensure(workspace)
  const today = self.dateStr()
  for (let age = 0; age < 3; age++) {
    const date = self.dateStr(Date.now() - age * 86400000)
    assert.equal(self.writeDay(workspace, date, `第${age + 1}天：我想给故事留一点空白，也保留人物犹豫的停顿。`), true)
  }
  const jobId = jobs.stableJobId({ workspace, roleId, date: today })
  const envelope = host.collect({ workspace, roleId, jobId, eventDays: [], diaries: self.recentDays(workspace, 3), self })
  assert.ok(envelope)
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  return { root, workspace, roleId, today, jobId, envelope }
}

function proposal (envelope) {
  const source = envelope.sources[0]
  return JSON.stringify({ proposals: [{ kind: 'memory', text: '给故事留一点空白', sourceRefs: [{ source: source.id, quote: '给故事留一点空白' }] }] })
}

function runnerArgs (w, overrides = {}) {
  return {
    workspace: w.workspace, roleId: w.roleId, today: w.today, jobId: w.jobId, envelope: w.envelope,
    self, jobs, host, reflection,
    writer: async () => ({ content: proposal(w.envelope), localTask: { stopConfirmed: true, finishReason: 'stop', discarded: false } }),
    enqueueReview: () => ({ ok: true, added: 1, committed: 0 }),
    generate: async work => {
      try { return { ok: true, value: await work() } } catch (error) { return { ok: false, error: error.message } }
    },
    isCurrent: () => true,
    ...overrides
  }
}

test('terminal dream reply survives a process restart and is committed without another local model call', async t => {
  const w = createWorkspace(t)
  const originalPrepare = reflection.prepare
  let modelCalls = 0
  reflection.prepare = options => originalPrepare({ ...options, writer: async request => {
    modelCalls++
    const envelope = w.envelope
    assert.ok(request.messages[0].content.includes('只输出JSON'))
    return { content: proposal(envelope), localTask: { stopConfirmed: true, finishReason: 'stop', discarded: false } }
  }, onTerminal: packet => {
    const saved = options.onTerminal(packet)
    if (saved) throw Error('simulated-exit-after-durable-terminal')
    return saved
  } })
  try {
    const interrupted = await runDreamJob(runnerArgs(w))
    assert.equal(interrupted.ok, false)
    assert.equal(interrupted.error, 'simulated-exit-after-durable-terminal')
    assert.equal(modelCalls, 1)
    const durable = jobs.readState(w.workspace, w.roleId)
    assert.equal(durable.ok, true)
    assert.equal(durable.rows[0].status, 'ready')
    assert.equal(durable.rows[0].terminal.stopConfirmed, true)
    assert.equal(durable.rows[0].rawSha256.length, 64)
  } finally { reflection.prepare = originalPrepare }

  const inputPath = path.join(w.root, 'recovery-input.json')
  const resultPath = path.join(w.root, 'recovery-result.json')
  fs.writeFileSync(inputPath, JSON.stringify({ workspace: w.workspace, roleId: w.roleId, today: w.today,
    jobId: w.jobId, envelope: w.envelope, resultPath }))
  const child = `
    const fs=require('node:fs'), input=JSON.parse(fs.readFileSync(${JSON.stringify(inputPath)},'utf8'))
    const self=require(${JSON.stringify(path.join(ROOT,'src/main/companion/self.js'))})
    const jobs=require(${JSON.stringify(path.join(ROOT,'src/main/companion/dreamJobs.js'))})
    const host=require(${JSON.stringify(path.join(ROOT,'src/main/companion/memorySourceHost.js'))})
    const reflection=require(${JSON.stringify(path.join(ROOT,'src/main/companion/memoryReflection.js'))})
    const {runDreamJob}=require(${JSON.stringify(path.join(ROOT,'src/main/companion/dreamJobRunner.js'))})
    const review=require(${JSON.stringify(path.join(ROOT,'src/main/companion/review.js'))})
    const {createReviewEnqueuer}=require(${JSON.stringify(path.join(ROOT,'src/main/companion/reviewEnqueuer.js'))})
    const enqueueReview=createReviewEnqueuer({review,cfgGet:()=>({dreamAutoApprove:false}),currentScope:()=>({workspace:input.workspace,roleId:input.roleId})})
    runDreamJob({...input,self,jobs,host,reflection,writer:async()=>{throw Error('ready dream must not regenerate')},enqueueReview,
      generate:async work=>({ok:true,value:await work()}),isCurrent:()=>true}).then(result=>{
        fs.writeFileSync(input.resultPath,JSON.stringify({result,lastDream:self.getState(input.workspace).lastDream,status:jobs.readState(input.workspace,input.roleId).rows[0]?.status}))
      }).catch(error=>{console.error(error);process.exitCode=1})
  `
  const run = spawnSync(process.execPath, ['-e', child], { cwd: ROOT, encoding: 'utf8', timeout: 30000 })
  assert.equal(run.status, 0, run.stderr || run.stdout)
  const recovered = JSON.parse(fs.readFileSync(resultPath, 'utf8'))
  assert.equal(recovered.result.ok, true, JSON.stringify(recovered.result))
  assert.equal(recovered.lastDream, w.today)
  assert.equal(recovered.status, 'done')
  assert.equal(modelCalls, 1)
  const queued = review.load(w.workspace)
  assert.equal(queued.length, 1)
  assert.equal(queued[0].memorySourceRequired, 1)
  assert.equal(queued[0].sourceRefs.length, 1)
})

test('an unknown interrupted dream generation is blocked before the writer can run again', async t => {
  const w = createWorkspace(t)
  const reserved = jobs.reserve({ workspace: w.workspace, roleId: w.roleId, jobId: w.jobId, envelope: w.envelope })
  assert.equal(reserved.status, 'started')
  let calls = 0
  const result = await runDreamJob(runnerArgs(w, { writer: async () => { calls++; throw Error('must not regenerate') } }))
  assert.equal(result.ok, false)
  assert.equal(result.error, 'dream-generation-interrupted')
  assert.equal(calls, 0)
  assert.equal(jobs.readState(w.workspace, w.roleId).rows[0].status, 'blocked')
})

test('a ready dream response is rejected if one of its source records changes', async t => {
  const w = createWorkspace(t)
  assert.equal(jobs.reserve({ workspace: w.workspace, roleId: w.roleId, jobId: w.jobId, envelope: w.envelope }).ok, true)
  assert.equal(jobs.markReady({ workspace: w.workspace, roleId: w.roleId, jobId: w.jobId, envelope: w.envelope,
    raw: proposal(w.envelope), terminal: { stopConfirmed: true, finishReason: 'stop', discarded: false } }).ok, true)
  const changedDate = JSON.parse(w.envelope.sources[0].recordRef).date
  self.writeDay(w.workspace, changedDate, '这份日记已修改，旧回想必须停止。')
  const changedEnvelope = host.collect({ workspace: w.workspace, roleId: w.roleId, jobId: w.jobId,
    eventDays: [], diaries: self.recentDays(w.workspace, 3), self })
  let calls = 0
  const result = await runDreamJob(runnerArgs({ ...w, envelope: changedEnvelope }, { writer: async () => { calls++; throw Error('stale reply cannot regenerate') } }))
  assert.equal(result.ok, false)
  assert.equal(result.error, 'dream-job-source-conflict')
  assert.equal(calls, 0)
  assert.equal(jobs.readState(w.workspace, w.roleId).rows[0].status, 'blocked')
  assert.equal(self.getState(w.workspace).lastDreamAt, undefined)
})

test('partial review, state-receipt, and done failures recover idempotently from one ready response', async t => {
  const w = createWorkspace(t)
  let calls = 0, failPartial = true, failState = true, failDone = true
  const originalReceipt = self.patchStateReceipt
  const originalDone = jobs.markDone
  self.patchStateReceipt = (...args) => {
    if (failState) { failState = false; return { ok: false, error: 'simulated-state-write-failure' } }
    return originalReceipt(...args)
  }
  jobs.markDone = (...args) => {
    if (failDone) { failDone = false; return { ok: false, error: 'simulated-done-write-failure' } }
    return originalDone(...args)
  }
  const actualEnqueue = createReviewEnqueuer({ review, cfgGet: () => ({ dreamAutoApprove: false }) })
  const enqueueReview = (entries, scope) => {
    const result = actualEnqueue(entries, scope)
    if (failPartial) { failPartial = false; return { ...result, ok: false, partial: true, error: 'simulated-partial-review-write' } }
    return result
  }
  try {
    const args = runnerArgs(w, { writer: async request => { calls++; return { content: proposal(w.envelope), localTask: { stopConfirmed: true, finishReason: 'stop', discarded: false } } }, enqueueReview })
    const partial = await runDreamJob(args)
    assert.equal(partial.ok, false)
    assert.equal(partial.error, 'simulated-partial-review-write')
    assert.equal(jobs.readState(w.workspace, w.roleId).rows[0].status, 'ready')
    assert.equal(review.load(w.workspace).length, 1)

    const stateFailure = await runDreamJob(args)
    assert.equal(stateFailure.ok, false)
    assert.equal(stateFailure.error, 'dream-state-save-failed')
    assert.equal(jobs.readState(w.workspace, w.roleId).rows[0].status, 'ready')
    assert.equal(review.load(w.workspace).length, 1)

    const doneFailure = await runDreamJob(args)
    assert.equal(doneFailure.ok, false)
    assert.equal(doneFailure.error, 'simulated-done-write-failure')
    assert.equal(doneFailure.queued, true)

    const recovered = await runDreamJob(args)
    assert.equal(recovered.ok, true)
    assert.equal(recovered.sourceReviewPassed, true)
    assert.equal(calls, 1)
    const rows = review.load(w.workspace)
    assert.equal(rows.length, 1)
    assert.equal(rows[0].votes, 1)
    assert.equal(jobs.readState(w.workspace, w.roleId).rows[0].status, 'done')
    assert.equal(self.getState(w.workspace).lastDream, w.today)
  } finally {
    self.patchStateReceipt = originalReceipt
    jobs.markDone = originalDone
  }
})
