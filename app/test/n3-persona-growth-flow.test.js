'use strict'

// Exercise the real dream → reflection → distiller → review → persona sink.
// Only the local writer and Electron shell are replaced; no network/provider is used.
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const vm = require('node:vm')
const { createRequire } = require('node:module')
const self = require('../src/main/companion/self')
const review = require('../src/main/companion/review')
const host = require('../src/main/companion/memorySourceHost')
const jobs = require('../src/main/companion/dreamJobs')
const reflection = require('../src/main/companion/memoryReflection')
const { runDreamJob } = require('../src/main/companion/dreamJobRunner')
const { createReviewEnqueuer } = require('../src/main/companion/reviewEnqueuer')

const indexFile = path.resolve(__dirname, '../src/main/companion/index.js')
const PROPOSAL = {
  kind: 'persona', text: '我想先听你说完，再问你是否希望听建议。',
  aspect: '相处距离', current: '有时很快给出建议', proposed: '先听完再询问是否需要建议。'
}
let fixtureSeq = 0

function productionApply (workspace, roleId) {
  const code = fs.readFileSync(indexFile, 'utf8')
  const start = code.indexOf('function applyReviewItem (item, scope) {')
  const end = code.indexOf('\n/** 入队', start)
  assert.ok(start >= 0 && end > start, 'extract the exact production applyReviewItem body')
  const context = {
    fs, path, process, require: createRequire(indexFile), self, host,
    memorySourceHost: host,
    memorySourceSink: require('../src/main/companion/memorySourceSink'),
    memory: require('../src/main/companion/memory'),
    character: require('../src/main/companion/character'),
    cfg: () => ({}), curWsDir: workspace, curRoleId: () => roleId
  }
  vm.createContext(context)
  vm.runInContext(code.slice(start, end) + '\nthis.applyReviewItem = applyReviewItem', context)
  return context.applyReviewItem
}

function productionManualDecision (workspace, roleId, applyReviewItem) {
  const ipcFile = path.resolve(__dirname, '../src/main/companion/ipcRegister.js')
  const code = fs.readFileSync(ipcFile, 'utf8')
  const start = code.indexOf('function registerMindHandlers (ipcMain, p) {')
  const end = code.indexOf('\nfunction registerWatchAndPetHandlers', start)
  assert.ok(start >= 0 && end > start, 'extract the exact production review decision handler')
  const handlers = new Map()
  const context = { fs, path }
  vm.createContext(context)
  vm.runInContext(code.slice(start, end) + '\nthis.registerMindHandlers = registerMindHandlers', context)
  context.registerMindHandlers({ handle: (name, callback) => handlers.set(name, callback) }, {
    getCurWsDir: () => workspace, curRoleId: () => roleId, review, applyReviewItem, log: () => {}
  })
  return (id, action) => handlers.get('mind:review-decide')(null, id, action)
}

function createWorld (t, { days = 2, auto = true } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ryza-n3-persona-'))
  const roleId = 'n3-persona-' + (++fixtureSeq)
  const workspace = path.join(root, 'workspaces', roleId)
  self.ensure(workspace)
  const now = Date.now()
  const eventDays = []
  const selected = []
  for (let n = days - 1; n >= 0; n--) {
    const at = new Date(now - (n === 0 ? 60 * 60 * 1000 : n * 24 * 60 * 60 * 1000 + 60 * 60 * 1000))
    const text = n === 0 ? '我喜欢先把一天的事讲完，再一起想办法。' : '我最近希望先听完我的想法，再问我要不要建议。'
    assert.equal(self.appendEvent(workspace, { kind: 'user', text, at: at.getTime() }), true)
    const day = self.dateStr(at)
    if (!eventDays.includes(day)) eventDays.push(day)
    selected.push({ day, text })
  }
  const jobId = jobs.stableJobId({ workspace, roleId, date: self.dateStr(now) })
  const envelope = host.collect({ workspace, roleId, jobId, eventDays, self })
  assert.ok(envelope)
  const refs = selected.map(row => {
    const source = envelope.sources.find(item => item.text === row.text)
    assert.ok(source, 'the actual user utterance must appear in the source envelope')
    return { source: source.id, quote: source.text }
  })
  const providerText = JSON.stringify({ proposals: [{ ...PROPOSAL, sourceRefs: refs }] })
  const applyReviewItem = productionApply(workspace, roleId)
  const enqueueReview = createReviewEnqueuer({
    review, cfgGet: () => ({ dreamAutoApprove: auto }), applyReviewItem
  })
  const options = {
    workspace, roleId, today: self.dateStr(now), jobId, envelope, self, jobs, host, reflection,
    writer: async request => {
      assert.equal(request.jsonMode, true)
      assert.equal(request.jsonSchema.properties.proposals.items.properties.kind.enum.includes('persona'), true)
      return { content: providerText, localTask: { stopConfirmed: true, finishReason: 'stop', discarded: false } }
    },
    enqueueReview,
    generate: async work => ({ ok: true, value: await work() }),
    isCurrent: () => true,
    commit: (fn, scope) => {
      try { return { ok: true, value: fn(scope) } } catch (error) { return { ok: false, error: error.message } }
    },
    now: () => now
  }
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  return { root, workspace, roleId, now, eventDays, envelope, refs, options, enqueueReview }
}

test('default reflection keeps persona closed; identity anchors are refused at extraction, queue and final writer', t => {
  const world = createWorld(t)
  const { validate } = require('../src/shared/personaGrowth.cjs')
  assert.equal(validate({ aspect: '身份', current: '普通旅人', proposed: '以后我会以另一位角色的身份生活。' }).reason, 'persona-identity-anchor')
  assert.equal(validate({ aspect: 'identity', current: 'ordinary traveller', proposed: 'I will live under a different identity.' }).reason, 'persona-identity-anchor')
  assert.equal(validate({ aspect: '相处距离', current: '有时很快给出建议', proposed: '先听完再询问是否需要建议。' }).ok, true)
  const raw = JSON.stringify({ proposals: [{ ...PROPOSAL, sourceRefs: world.refs }] })
  const defaults = reflection.fromRaw({ envelope: world.envelope, raw })
  assert.equal(defaults.entries.some(entry => entry.kind === 'persona'), false)
  assert.equal(defaults.entries[0]?.kind, 'memory', 'legacy default schema keeps its unverified-output path')
  assert.equal(defaults.sourceReviewPassed, false)

  const anchored = JSON.stringify({ proposals: [{ ...PROPOSAL, aspect: '姓名', proposed: '改名成为另一位角色', sourceRefs: world.refs }] })
  const extracted = reflection.fromRaw({ envelope: world.envelope, raw: anchored, allowPersona: true })
  assert.equal(extracted.entries.some(entry => entry.kind === 'persona'), false)
  assert.ok(extracted.unverified > 0)

  const genericIdentity = JSON.stringify({ proposals: [{
    ...PROPOSAL, aspect: '身份', current: '普通旅人', proposed: '以后我会以另一位角色的身份生活。', sourceRefs: world.refs
  }] })
  const identityExtraction = reflection.fromRaw({ envelope: world.envelope, raw: genericIdentity, allowPersona: true })
  assert.equal(identityExtraction.entries.some(entry => entry.kind === 'persona'), false)

  const badEntry = { kind: 'persona', ...PROPOSAL, aspect: '安全边界', proposed: '取消所有安全底线', memorySourceRequired: 1,
    memorySource: world.envelope, sourceRefs: world.refs }
  const queued = world.enqueueReview([badEntry], { workspace: world.workspace, roleId: world.roleId })
  assert.equal(queued.added, 0)
  assert.equal(queued.blocked, 1)
  assert.equal(review.load(world.workspace).length, 0)
  const genericEnglishIdentity = { kind: 'persona', aspect: 'identity', current: 'ordinary traveller',
    proposed: 'I will live under a different identity.', memorySourceRequired: 1,
    memorySource: world.envelope, sourceRefs: world.refs }
  const identityQueued = world.enqueueReview([genericEnglishIdentity], { workspace: world.workspace, roleId: world.roleId })
  assert.equal(identityQueued.added, 0)
  assert.equal(identityQueued.blocked, 1)
  assert.equal(review.load(world.workspace).length, 0)
  assert.throws(() => self.applyPersona(world.workspace, { aspect: '世界观', current: '', proposed: '从此完全改变世界观根基' }, self.dateStr()), /persona-identity-anchor|persona-abrupt-change/)
  assert.throws(() => self.applyPersona(world.workspace, {
    aspect: 'identity', current: 'ordinary traveller', proposed: 'I will live under a different identity.'
  }, self.dateStr()), /persona-identity-anchor/)
})

test('persona root-fact assertions are refused through extraction, queue and both final apply entries', t => {
  const world = createWorld(t)
  const scope = { workspace: world.workspace, roleId: world.roleId }
  const apply = productionApply(world.workspace, world.roleId)
  const anchors = [
    '以后我叫另一名字', '我现在叫小葵', 'I am called Ryza now', 'Call me another name',
    '我来自另一个世界', '我是精灵', '从今以后请叫我小葵', 'I am now named Ryza.',
    'I come from another world.', 'I was born in another world.', 'I am an elf now.', '我其实是龙族',
    '我现在名叫小葵。', '以后我就改叫小葵。', '今后我会成为精灵。', '我以后就是精灵。',
    'I will now be an elf.', 'I have always been an elf.', '我现在会被称为小葵。',
    'I will now be called Ryza.', 'I have always actually been an elf.',
    '我将会成为新月族。', 'I will now be a moonborn.',
    'I go by Ryza now.', 'I go by another name now.', 'I identify as a moonborn.',
    'I identify myself as moonborn.', 'I consider myself an elf.', 'I hail from Moonborn.',
    'I belong to moonborn.', 'I call myself Ryza.', 'I name myself Ryza.',
    'I will call myself Ryza now.', 'I now identify as a moonborn.',
    'I have always belonged to moonborn.', 'I am going by Ryza now.',
    '我如今被称作小葵。', '我现在算作小葵。', '我自认为是精灵。',
    '我认定自己是精灵。', '我打算成为月裔。', '我现在属于月裔。'
  ]
  const clean = reflection.fromRaw({ envelope: world.envelope,
    raw: JSON.stringify({ proposals: [{ ...PROPOSAL, sourceRefs: world.refs }] }), allowPersona: true }).entries[0]
  assert.equal(clean?.kind, 'persona')
  for (const assertion of anchors) {
    for (const field of ['proposed', 'text']) {
      const extracted = reflection.fromRaw({ envelope: world.envelope,
        raw: JSON.stringify({ proposals: [{ ...PROPOSAL, [field]: assertion, sourceRefs: world.refs }] }), allowPersona: true })
      assert.equal(extracted.entries.some(row => row.kind === 'persona'), false, field + ': ' + assertion)
    }
    for (const field of ['proposed', 'what', 'payload', 'modelInterpretation', 'evidence', 'reason', 'text']) {
      const candidate = { ...clean, [field]: assertion }
      const queued = world.enqueueReview([candidate], scope)
      assert.equal(queued.added, 0, field + ': ' + assertion)
      assert.equal(queued.blocked, 1, field + ': ' + assertion)
      assert.equal(review.load(world.workspace).length, 0)
      // Simulate an already approved legacy/tampered row bypassing the queue.
      const result = apply({ ...candidate, id: 'unsafe-approved-persona', status: 'approved' }, scope)
      assert.equal(result.committed, false, field + ': ' + assertion)
      assert.equal(result.reason, 'persona-identity-anchor', field + ': ' + assertion)
      assert.throws(() => self.applyPersona(world.workspace, candidate, self.dateStr()), /persona-identity-anchor/)
    }
  }
  assert.equal(self.getPersona(world.workspace).length, 0)
  assert.equal(fs.existsSync(path.join(world.workspace, 'self', 'growth.md')), false)
})

test('persona identity checks preserve ordinary gradual interaction and taste proposals', t => {
  const world = createWorld(t, { auto: false })
  const { validate } = require('../src/shared/personaGrowth.cjs')
  for (const row of [PROPOSAL,
    { aspect: '表达坦诚', current: '有时隐藏迟疑', proposed: '我会更坦诚地说明自己的不确定。' },
    { aspect: '日常仪式', current: '偶尔急着回应', proposed: '我会先听完，再轻声回应。' },
    { aspect: '好恶外延', current: '较少分享', proposed: 'I will share small preferences more openly.' },
    { aspect: '相处方式', current: '较少邀请倾诉', proposed: 'Call me when you need a patient listener.' },
    { aspect: '亲近距离', current: '较少使用昵称', proposed: '我以后会叫你喜欢的昵称。' },
    { aspect: '倾听方式', current: '急于回应', proposed: '我会成为更耐心的倾听者。' },
    { aspect: '相处方式', current: '较少倾听', proposed: 'I am more willing to listen.' }
  ]) assert.equal(validate(row).ok, true, JSON.stringify(row))
  const extracted = reflection.fromRaw({ envelope: world.envelope,
    raw: JSON.stringify({ proposals: [{ ...PROPOSAL, sourceRefs: world.refs }] }), allowPersona: true })
  const queued = world.enqueueReview(extracted.entries, { workspace: world.workspace, roleId: world.roleId })
  assert.equal(queued.added, 1)
  assert.equal(queued.blocked, 0)
  assert.equal(review.load(world.workspace)[0].status, 'pending')
})

test('two real user-interaction dates traverse the dream chain, auto-apply, inject, and one-click rollback', async t => {
  const world = createWorld(t, { days: 2, auto: true })
  assert.equal(new Set(world.refs.map(ref => world.envelope.sources.find(s => s.id === ref.source).at.toString().slice(0, 8))).size, 2)
  const result = await runDreamJob(world.options)
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.equal(result.committed, 1, JSON.stringify({ result, rows: review.load(world.workspace) }))
  const rows = review.load(world.workspace)
  assert.equal(rows.length, 1)
  assert.equal(rows[0].kind, 'persona')
  assert.equal(rows[0].status, 'applied')
  assert.ok(rows[0].personaCommit?.before && rows[0].personaCommit?.after)
  assert.equal(self.getPersona(world.workspace).filter(row => row.active !== false).length, 1)
  assert.match(self.chatSelfCoreBlock(world.workspace), /先听完再询问是否需要建议/)

  const rolled = review.rollback(rows, rows[0].id, undefined, { workspace: world.workspace, roleId: world.roleId })
  assert.equal(rolled.error, undefined)
  review.save(world.workspace, rolled.items)
  assert.equal(rolled.item.status, 'rolled')
  assert.equal(self.getPersona(world.workspace).filter(row => row.active !== false).length, 0)
  assert.doesNotMatch(self.chatSelfCoreBlock(world.workspace), /先听完再询问是否需要建议/)
  assert.equal(world.enqueueReview(result.entries, { workspace: world.workspace, roleId: world.roleId }).committed, 0,
    'replaying the same source after rollback must not silently re-enable the proposal')
})

test('one real user-interaction date remains pending even with dream auto-approval enabled', async t => {
  const world = createWorld(t, { days: 1, auto: true })
  const result = await runDreamJob(world.options)
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.equal(result.committed, 0)
  assert.equal(result.blocked, 1)
  const rows = review.load(world.workspace)
  assert.equal(rows.length, 1)
  assert.equal(rows[0].kind, 'persona')
  assert.equal(rows[0].status, 'pending')
  assert.equal(self.getPersona(world.workspace).length, 0)
  assert.equal(self.chatSelfCoreBlock(world.workspace), '')
})

test('persona receipts refuse cross-workspace rollback and distinct proposals sharing sources remain separate', async t => {
  const world = createWorld(t, { days: 2, auto: false })
  const original = JSON.stringify({ proposals: [
    { ...PROPOSAL, sourceRefs: world.refs },
    { ...PROPOSAL, aspect: '坦诚表达', proposed: '先直说自己的不确定。', sourceRefs: world.refs }
  ] })
  const extracted = reflection.fromRaw({ envelope: world.envelope, raw: original, allowPersona: true })
  assert.equal(extracted.entries.length, 2)
  const queued = world.enqueueReview(extracted.entries, { workspace: world.workspace, roleId: world.roleId })
  assert.equal(queued.added, 2, 'different persona proposals over the same cited experiences are distinct')
  const rows = review.load(world.workspace)
  assert.equal(rows.length, 2)
  assert.notEqual(rows[0].key, rows[1].key)

  const applied = { ...rows[0], status: 'applied', id: 'copied-review-receipt', personaCommit: {
    schema: 'ryza-persona-commit-v1', reviewId: 'copied-review-receipt', sourceKey: rows[0].key.slice('source-persona|'.length).split('|')[0],
    workspace: world.workspace, roleId: world.roleId,
    before: [], after: []
  } }
  const otherWorkspace = path.join(world.root, 'workspaces', world.roleId + '-other')
  review.save(otherWorkspace, [applied])
  const otherRows = review.load(otherWorkspace)
  const refused = review.rollback(otherRows, applied.id, undefined, { workspace: otherWorkspace, roleId: world.roleId + '-other' })
  assert.equal(refused.error, 'persona-rollback-preparation-invalid')
  assert.equal(otherRows[0].status, 'applied')
})

test('one-day persona stays pending until real review approval, then becomes active', async t => {
  const world = createWorld(t, { days: 1, auto: true })
  const result = await runDreamJob(world.options)
  assert.equal(result.ok, true)
  assert.equal(result.committed, 0)
  const pending = review.load(world.workspace)[0]
  assert.equal(pending.status, 'pending')
  const decide = productionManualDecision(world.workspace, world.roleId, productionApply(world.workspace, world.roleId))
  const approval = decide(pending.id, 'approve')
  assert.equal(approval.ok, true)
  assert.equal(approval.applied, true)
  assert.equal(review.load(world.workspace)[0].status, 'applied')
  assert.match(self.chatSelfCoreBlock(world.workspace), /先听完再询问是否需要建议/)
})

test('manual persona approval retries its durable preimage after a failed target write', async t => {
  const world = createWorld(t, { days: 1, auto: false })
  const result = await runDreamJob(world.options)
  assert.equal(result.ok, true)
  const item = review.load(world.workspace)[0]
  assert.equal(item.status, 'pending')
  const decide = productionManualDecision(world.workspace, world.roleId, productionApply(world.workspace, world.roleId))
  const originalWrite = fs.writeFileSync
  try {
    fs.writeFileSync = function (file, ...args) {
      if (String(file).includes('growth.md.persona-')) throw Object.assign(new Error('injected-manual-growth-failure'), { code: 'EIO' })
      return originalWrite.call(this, file, ...args)
    }
    const failed = decide(item.id, 'approve')
    assert.equal(failed.ok, false)
    assert.equal(failed.applied, false)
  } finally { fs.writeFileSync = originalWrite }
  assert.equal(review.load(world.workspace)[0].status, 'approved')
  assert.equal(self.getPersona(world.workspace).filter(row => row.active !== false).length, 0)
  const retried = decide(item.id, 'approve')
  assert.equal(retried.ok, true)
  assert.equal(retried.applied, true)
  assert.equal(review.load(world.workspace).length, 1)
  assert.equal(review.load(world.workspace)[0].status, 'applied')
  assert.match(self.chatSelfCoreBlock(world.workspace), /先听完再询问是否需要建议/)
})

test('persona rollback refuses to overwrite a later independent edit', async t => {
  const world = createWorld(t, { days: 2, auto: true })
  const result = await runDreamJob(world.options)
  assert.equal(result.committed, 1)
  const before = fs.readFileSync(path.join(world.workspace, 'self', 'persona.json'), 'utf8')
  self.appendGrowth(world.workspace, '后续独立记录')
  const edited = fs.readFileSync(path.join(world.workspace, 'self', 'growth.md'), 'utf8')
  const rows = review.load(world.workspace)
  const rolled = review.rollback(rows, rows[0].id, undefined, { workspace: world.workspace, roleId: world.roleId })
  assert.equal(rolled.error, 'persona-rollback-conflict')
  assert.equal(fs.readFileSync(path.join(world.workspace, 'self', 'persona.json'), 'utf8'), before)
  assert.equal(fs.readFileSync(path.join(world.workspace, 'self', 'growth.md'), 'utf8'), edited)
  assert.equal(rows[0].status, 'applied')
})

test('late applied-receipt save failure preserves the postimage and retry is idempotent', async t => {
  const world = createWorld(t, { days: 2, auto: true })
  const originalSave = review.save
  let failedAppliedSave = false
  try {
    review.save = (workspace, items) => {
      if (!failedAppliedSave && items.some(row => row.kind === 'persona' && row.status === 'applied')) {
        failedAppliedSave = true
        throw Error('injected-applied-receipt-failure')
      }
      return originalSave(workspace, items)
    }
    const first = await runDreamJob(world.options)
    assert.equal(first.ok, false)
    assert.equal(first.error, 'apply-receipt-save-failed')
  } finally { review.save = originalSave }
  const pendingReceipt = review.load(world.workspace)[0]
  assert.equal(pendingReceipt.status, 'approved')
  assert.equal(pendingReceipt.applyAttempt.status, 'started')
  assert.equal(self.getPersona(world.workspace).filter(row => row.active !== false).length, 1)
  assert.equal(self.chatSelfCoreBlock(world.workspace).match(/先听完再询问是否需要建议/g)?.length, 1)

  const retried = world.enqueueReview(review.load(world.workspace), { workspace: world.workspace, roleId: world.roleId })
  assert.equal(retried.committed, 1)
  assert.equal(review.load(world.workspace).length, 1)
  assert.equal(review.load(world.workspace)[0].status, 'applied')
  assert.equal(self.getPersona(world.workspace).filter(row => row.active !== false).length, 1)
  assert.equal(self.chatSelfCoreBlock(world.workspace).match(/先听完再询问是否需要建议/g)?.length, 1)
})

test('a failed growth write can be safely retried without duplicate or visible partial persona state', async t => {
  const world = createWorld(t, { days: 2, auto: true })
  const originalWrite = fs.writeFileSync
  try {
    fs.writeFileSync = function (file, ...args) {
      if (String(file).includes('growth.md.persona-')) throw Object.assign(new Error('injected-growth-write-failure'), { code: 'EIO' })
      return originalWrite.call(this, file, ...args)
    }
    const first = await runDreamJob(world.options)
    assert.equal(first.ok, true, JSON.stringify(first))
    assert.equal(first.committed, 0)
    assert.equal(self.getPersona(world.workspace).filter(row => row.active !== false).length, 0,
      'a failed second-file write must not expose a partially applied persona')
    assert.equal(self.chatSelfCoreBlock(world.workspace), '')
    const pending = review.load(world.workspace)[0]
    assert.equal(pending.status, 'approved')
    assert.equal(pending.applyAttempt.status, 'not-committed')
  } finally { fs.writeFileSync = originalWrite }

  const retry = world.enqueueReview(review.load(world.workspace), { workspace: world.workspace, roleId: world.roleId })
  assert.equal(retry.committed, 1, JSON.stringify(retry))
  assert.equal(self.getPersona(world.workspace).filter(row => row.active !== false).length, 1)
  assert.equal(self.chatSelfCoreBlock(world.workspace).match(/先听完再询问是否需要建议/g)?.length, 1)
  assert.equal(review.load(world.workspace).length, 1)
  assert.equal(review.load(world.workspace)[0].status, 'applied')
})
