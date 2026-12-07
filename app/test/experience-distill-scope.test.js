'use strict'

const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const test = require('node:test')
const review = require('../src/main/companion/review')
const { createExperienceQueue } = require('../src/main/companion/experienceQueue')
const { createReviewEnqueuer } = require('../src/main/companion/reviewEnqueuer')
const { createExperienceDistiller } = require('../src/main/companion/experienceDistiller')
const { createRememberFactWriter } = require('../src/main/assistant/rememberFact')

function deferred () {
  let resolve
  const promise = new Promise((r) => { resolve = r })
  return { promise, resolve }
}

test('experience distillation queues concurrent events and commits each to its captured role workspace', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ryza-distill-scope-'))
  const workspaceA = path.join(root, 'role-a')
  const workspaceB = path.join(root, 'role-b')
  const gate = deferred()
  const started = deferred()
  const applied = []
  const logs = []
  let active = 0
  let maxActive = 0
  const enqueueReview = createReviewEnqueuer({
    review,
    cfgGet: () => ({ dreamAutoApprove: true }),
    applyReviewItem: (item, scope) => { applied.push({ what: item.what, ...scope }); return {ok:true,committed:true,before:[]} },
    currentScope: () => ({ roleId: 'role-b', workspace: workspaceB }),
    log: (line) => logs.push(line)
  })
  const process = createExperienceDistiller({
    chatOnce: async ({ messages }) => {
      const experience = messages[1].content
      active++
      maxActive = Math.max(maxActive, active)
      try {
        if (experience.includes('first experience')) {
          started.resolve()
          await gate.promise
        }
      } finally { active-- }
      return {content:JSON.stringify({proposals:[{kind:'fact',text:experience.includes('first experience')?'first stable fact':'second stable fact',
        sourceRefs:[{source:'s1',quote:experience.includes('first experience')?'first experience':'second experience'}]}]}),localTask:{stopConfirmed:true,finishReason:'stop'}}
    },
    enqueueReview,
    log: (line) => logs.push(line)
  })
  const queue = createExperienceQueue({
    maxPending: 4,
    log: (line) => logs.push(line),
    process
  })

  try {
    const first = queue.enqueue({ text: 'first experience', tag: '自主活动', roleId: 'role-a', workspace: workspaceA })
    await started.promise
    const second = queue.enqueue({ text: 'second experience', tag: '陪学', roleId: 'role-b', workspace: workspaceB })
    assert.deepEqual(queue.status(), { running: true, pending: 1 })
    gate.resolve()
    const results = await Promise.all([first, second])

    assert.equal(maxActive, 1, 'shared model/记忆管线串行，不互抢忙锁')
    assert.deepEqual(results.map((result) => result.added), [1, 1])
    assert.deepEqual(review.load(workspaceA).map((item) => item.what), ['first stable fact'])
    assert.deepEqual(review.load(workspaceB).map((item) => item.what), ['second stable fact'])
    assert.deepEqual(applied.map(({ what, roleId, workspace }) => ({ what, roleId, workspace })), [
      { what: 'first stable fact', roleId: 'role-a', workspace: workspaceA },
      { what: 'second stable fact', roleId: 'role-b', workspace: workspaceB }
    ])
    const sourceJobId = review.load(workspaceA)[0].sourceJobId
    const duplicate = enqueueReview([{ ...review.load(workspaceA)[0], sourceJobId }], { roleId: 'role-a', workspace: workspaceA })
    assert.equal(duplicate.added, 0, '重放同一完成经历时不重复应用长期记忆')
    assert.deepEqual(queue.status(), { running: false, pending: 0 })
    assert.equal(logs.some((line) => line.includes('failed')), false)
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('a failed distillation is reported and does not strand later queued experiences', async () => {
  const seen = []
  const logs = []
  const queue = createExperienceQueue({
    persist: false,
    process: async (job) => {
      seen.push(job.text)
      if (job.text === 'fails') throw new Error('provider unavailable')
      return { ok: true }
    },
    log: (line) => logs.push(line)
  })

  const results = await Promise.all([
    queue.enqueue({ text: 'fails', roleId: 'r', workspace: 'w' }),
    queue.enqueue({ text: 'survives', roleId: 'r', workspace: 'w' })
  ])
  assert.deepEqual(seen, ['fails', 'survives'])
  assert.equal(results[0].ok, false)
  assert.equal(results[0].error, 'provider unavailable')
  assert.deepEqual(results[1], { ok: true })
  assert.equal(logs.length, 1)
  assert.deepEqual(queue.status(), { running: false, pending: 0 })
})

test('bounded experience queue refuses overflow explicitly', async () => {
  const gate = deferred()
  const started = deferred()
  const queue = createExperienceQueue({
    persist: false,
    maxPending: 1,
    process: async () => { started.resolve(); await gate.promise; return { ok: true } },
    log: () => {}
  })
  const first = queue.enqueue({ text: 'one', roleId: 'r', workspace: 'w' })
  await started.promise
  const overflow = await queue.enqueue({ text: 'two', roleId: 'r', workspace: 'w' })
  gate.resolve()
  await first
  assert.deepEqual(overflow, { ok: false, reason: 'queue-full' })
})

test('failed jobs survive process recreation and recover only into their owning role', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ryza-distill-recovery-'))
  const workspaceA = path.join(root, 'role-a')
  const workspaceB = path.join(root, 'role-b')
  let now = Date.now()
  const failed = createExperienceQueue({ process: async () => ({ ok: false, reason: 'provider-unavailable' }), log: () => {}, now: () => now, retryDelayMs: 300000 })
  try {
    const result = await failed.enqueue({ text: 'remember me across restart', tag: '自主活动', roleId: 'role-a', workspace: workspaceA })
    assert.equal(result.ok, false)
    assert.deepEqual(failed.status(), { running: false, pending: 0 })
    assert.equal(fs.readFileSync(path.join(workspaceA, 'self', 'experience-distill-queue.jsonl'), 'utf8').includes('remember me across restart'), true)

    const completed = deferred()
    const recovered = createExperienceQueue({ process: async (job) => { completed.resolve(job); return { ok: true } }, log: () => {}, now: () => now })
    assert.equal(await recovered.recover({ workspace: workspaceB, roleId: 'role-b' }), 0)
    assert.equal(await recovered.recover({ workspace: workspaceA, roleId: 'role-a' }), 0, '失败后不立即重试，避免资源忙时反复轰击provider')
    now += 300001
    assert.equal(await recovered.recover({ workspace: workspaceA, roleId: 'role-a' }), 1)
    const job = await completed.promise
    assert.equal(job.roleId, 'role-a')
    assert.equal(job.workspace, workspaceA)
    assert.equal(fs.readFileSync(path.join(workspaceA, 'self', 'experience-distill-queue.jsonl'), 'utf8'), '')
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('automatic long-term fact writes keep the captured role after the current role changes', () => {
  let currentRole = 'role-b'
  const docs = new Map([['role-a', ''], ['role-b', '']])
  const writes = []
  const writer = createRememberFactWriter({
    partner: {
      readDoc: (roleId) => docs.get(roleId) || '',
      remember: (fact, opts) => { writes.push({ fact, roleId: opts.scope }); docs.set(opts.scope, fact) }
    },
    factGuard: { hasSimilarFact: () => false },
    currentRole: () => currentRole
  })
  assert.equal(writer('an important shared fact', 'role-a'), true)
  assert.equal(writer('another current fact'), true)
  assert.deepEqual(writes, [
    { fact: 'an important shared fact', roleId: 'role-a' },
    { fact: 'another current fact', roleId: 'role-b' }
  ])
  assert.equal(docs.get('role-a'), 'an important shared fact')
  assert.equal(docs.get('role-b'), 'another current fact')
})
