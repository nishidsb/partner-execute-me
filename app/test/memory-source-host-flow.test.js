'use strict'
// Execute exact index.js host functions, not a second implementation. The VM
// replaces the Electron shell, admitted provider and outward notification only;
// reflection, review, final memory files, summary and recall are production.
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const vm = require('node:vm')
const { createRequire } = require('node:module')
const self = require('../src/main/companion/self')
const inner = require('../src/main/companion/inner')
const memory = require('../src/main/companion/memory')
const character = require('../src/main/companion/character')
const review = require('../src/main/companion/review')
const memorySourceHost = require('../src/main/companion/memorySourceHost')
const memorySourceSink = require('../src/main/companion/memorySourceSink')
const { createReviewEnqueuer } = require('../src/main/companion/reviewEnqueuer')
const { createDreamRunScope } = require('../src/main/companion/dreamRunScope')
const { createIpcRegistrar } = require('../src/main/companion/ipcRegister')
const indexFile = path.resolve(__dirname, '../src/main/companion/index.js')
let seq = 0
const STORY = '故事里，修鞋匠把蓝鞋留在门边；这不是我的现实经历。'
const THOUGHT = '我觉得给故事开头留一点空白，比急着说明更有趣。'
const DIARY = '今天写下的故事有一双蓝鞋；我想保留人物犹豫的停顿。'
const FALSE_FACT = '用户买了蓝鞋并且放在现实桌上'
function region (code, start, end) {
  const a = code.indexOf(start), b = code.indexOf(end, a + start.length)
  assert.ok(a >= 0 && b > a, 'exact production extraction markers must exist: ' + start)
  assert.equal(code.indexOf(start, a + start.length), -1, 'production start marker must be unique')
  return code.slice(a, b)
}
function envelopeFrom (request) {
  assert.equal(request.jsonMode, true)
  assert.equal(request.jsonSchema.type, 'object')
  const prompt = request.messages.find(m => m.role === 'user').content
  const at = prompt.indexOf('{"schema":')
  assert.ok(at >= 0, 'use the exact production source bundle shown to the provider')
  const line = prompt.slice(at).split('\n')[0]
  return JSON.parse(line)
}
function replyFor (request, selectors, text = FALSE_FACT) {
  const envelope = envelopeFrom(request)
  return {
    content: JSON.stringify({ proposals: selectors.map(selector => {
      const source = envelope.sources.find(s => selector(s))
      assert.ok(source, 'requested original source must reach the actual provider prompt')
      return { kind: 'fact', text, sourceRefs: [{ source: source.id, quote: source.text }] }
    }) }),
    localTask: { stopConfirmed: true, finishReason: 'stop', discarded: false }
  }
}
function reviewHandlers (deps) {
  const handlers = new Map()
  const registrar = createIpcRegistrar({ ipcMain: { handle: (channel, fn) => handlers.set(channel, fn) }, mind: deps })
  assert.equal(registrar.register(), true)
  return { decide: handlers.get('mind:review-decide'), rollback: handlers.get('mind:review-rollback') }
}
function fixture (t, { auto = true, seed = true } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ryza-source-host-flow-'))
  const roleId = 'host-flow-' + (++seq), workspace = path.join(root, 'workspaces', roleId)
  const otherRoleId = roleId + '-other', otherWorkspace = path.join(root, 'workspaces', otherRoleId)
  const base = path.join(root, 'characters'), previousBase = character.base
  character.base = () => base
  const date = self.dateStr()
  self.ensure(workspace); self.ensure(otherWorkspace)
  if (seed) {
    self.appendEvent(workspace, { kind: 'narration', text: STORY, meta: { world: 'fiction', policy: 'utterance-only' } })
    self.appendEvent(workspace, { kind: 'narration', text: THOUGHT, meta: { world: 'utterance', policy: 'utterance-only' } })
    self.writeDay(workspace, date, DIARY)
  }
  const partner = path.join(workspace, 'PARTNER.md'), partnerText = '# 隔离关系记录\n用户现行约定：可以直接夸奖。\n'
  fs.writeFileSync(partner, partnerText)
  const state = { roleId, config: { dreamOn: true, dreamAutoApprove: auto, pcProfileOn: false, replyLang: 'zh' }, provider: null }
  const requests = [], notifications = [], logs = []
  const context = {
    fs, path, require: createRequire(indexFile), self, inner, memory, character, review,
    memorySourceHost, memorySourceSink, createReviewEnqueuer,
    dreamJobs: require('../src/main/companion/dreamJobs'),
    dreamJobRunner: require('../src/main/companion/dreamJobRunner'),
    cfg: () => state.config, curWsDir: workspace, curRoleId: () => state.roleId,
    statBump: () => {}, log: text => logs.push(text),
    dreaming: false, dreamBootAt: 0, sleepWantedAt: 0, chatBusy: () => false,
    dream: require('../src/main/companion/dream'),
    idleNudge: { noteSelfSpoke: value => value }, nudgeRec: {}, saveNudgeRec: () => {},
    sayProactive: async (...args) => { notifications.push(args); return { ok: true } },
    chatForTalk: async request => {
      assert.equal(request.taskKind, 'writing'); assert.equal(request.writingSource, 'memory')
      requests.push(request)
      assert.equal(typeof state.provider, 'function', 'no implicit provider or network fallback')
      return state.provider(request)
    }
  }
  context.dreamRunScope = createDreamRunScope({ currentScope: () => ({ workspace: context.curWsDir, roleId: state.roleId }) })
  vm.createContext(context)
  const code = fs.readFileSync(indexFile, 'utf8')
  vm.runInContext(region(code, 'function applyReviewItem (item, scope) {', '\n/** 入队') +
    region(code, 'const enqueueReviewScoped = createReviewEnqueuer({', '\n/** 做梦一次') +
    region(code, 'async function dreamRun (reason) {', '\n/** 做梦调度') +
    '\nthis.runDream = dreamRun; this.enqueue = reviewEnqueue; this.apply = applyReviewItem;', context)
  const handlers = reviewHandlers({
    getCurWsDir: () => workspace, curRoleId: () => state.roleId, review,
    applyReviewItem: context.apply, cfg: () => state.config, log: text => logs.push(text)
  })
  t.after(() => {
    inner.setContext({ wsDir: '', roleId: '', memoryWriter: null, enqueueReview: undefined, llmCfg: null })
    character.base = previousBase
    fs.rmSync(root, { recursive: true, force: true })
  })
  const diskEvents = (id = roleId) => {
    const file = path.join(base, id, 'memory.json')
    return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')).events : []
  }
  return { root, roleId, workspace, otherRoleId, otherWorkspace, base, date, state, context,
    requests, notifications, logs, manual: (...args) => handlers.decide(...args), diskEvents,
    unchangedPartner: () => assert.equal(fs.readFileSync(partner, 'utf8'), partnerText) }
}
function actualConsumption (w, query = '蓝鞋 故事 空白 犹豫') {
  const summary = memory.summaryText(w.roleId, query)
  const recalled = memory.execTool(w.roleId, 'recall_memory', { query })
  assert.doesNotMatch(summary + recalled, new RegExp(FALSE_FACT))
  assert.match(summary, /原话\/作品，不是现实事实或现行规则/)
  assert.match(recalled, /不独立证明现实事实或现行约定/)
  return { summary, recalled }
}
test('actual dream host persists concrete fiction, subjective utterance and diary through final production consumers', async t => {
  const w = fixture(t)
  w.state.provider = request => replyFor(request, [s => s.text === STORY, s => s.text === THOUGHT, s => s.text === DIARY])
  const result = await w.context.runDream('manual')
  assert.equal(result.ok, true, JSON.stringify(result)); assert.equal(result.committed, 3)
  assert.equal(w.requests.length, 1)
  const rows = w.diskEvents()
  assert.equal(rows.length, 3); assert.deepEqual(new Set(rows.map(r => r.sourceProjection.world)), new Set(['fiction', 'utterance', 'document']))
  for (const row of rows) {
    assert.equal(row.cat, 'source-memory'); assert.equal(row.sourceProjection.contentFactVerified, false)
    assert.equal(row.sourceProjection.promoteAuthorFacts, false); assert.doesNotMatch(row.text, new RegExp(FALSE_FACT))
  }
  for (const original of [STORY, THOUGHT, DIARY]) assert.ok(rows.some(r => r.text.includes(original)), 'retain the actual source rather than an empty generic life record')
  const { summary, recalled } = actualConsumption(w)
  for (const fragment of ['修鞋匠', '留一点空白', '犹豫的停顿']) assert.ok(summary.includes(fragment) && recalled.includes(fragment))
  assert.ok(review.load(w.workspace).every(r => r.status === 'applied'))
  assert.ok(self.getState(w.workspace).lastDreamAt > 0)
  w.unchangedPartner()
})
test('actual dream requires local terminal proof before any review or final memory side effect', async t => {
  for (const proof of [{}, { stopConfirmed: false, finishReason: 'stop' }, { stopConfirmed: true, finishReason: 'length' }, { stopConfirmed: true, finishReason: 'stop', discarded: true }]) {
    await t.test(JSON.stringify(proof), async st => {
      const w = fixture(st)
      w.state.provider = request => ({ ...replyFor(request, [s => s.text === STORY]), localTask: proof })
      const result = await w.context.runDream('manual')
      assert.equal(result.ok, false); assert.equal(result.error, 'local-memory-stop-unconfirmed')
      assert.equal(review.load(w.workspace).length, 0); assert.equal(w.diskEvents().length, 0)
      assert.equal(self.getState(w.workspace).lastDreamAt, undefined); assert.equal(w.notifications.length, 0)
      w.unchangedPartner()
    })
  }
})
test('actual dream rejects source drift and role switch during its admitted local await without writing either role', async t => {
  for (const change of ['source', 'role']) await t.test(change, async st => {
    const w = fixture(st)
    w.state.provider = request => {
      const result = replyFor(request, [s => s.text === DIARY])
      if (change === 'source') self.writeDay(w.workspace, w.date, '日记已由主人修改，旧内容撤回。')
      else { w.context.curWsDir = w.otherWorkspace; w.state.roleId = w.otherRoleId }
      return result
    }
    const result = await w.context.runDream('manual')
    assert.equal(result.ok, false); assert.equal(result.error, change === 'source' ? 'memory-source-stale' : 'stale-scope')
    assert.equal(w.diskEvents().length, 0); assert.equal(w.diskEvents(w.otherRoleId).length, 0)
    assert.equal(review.load(w.workspace).length, 0); assert.equal(review.load(w.otherWorkspace).length, 0)
    assert.equal(w.notifications.length, 0); w.unchangedPartner()
  })
})
test('actual weekly distill captures its original role, persists source-bound text and is consumed after live role changes', async t => {
  const w = fixture(t)
  for (let n = 1; n < 3; n++) self.writeDay(w.workspace, self.dateStr(new Date(Date.now() - n * 86400000)), '旧日记 ' + n + '：我在想故事中的人物应该自己决定。')
  let calls = 0
  inner.setContext({ wsDir: w.workspace, roleId: w.roleId, memoryWriter: async request => {
    calls++
    const result = replyFor(request, [s => s.text === DIARY], '角色每天真的穿蓝鞋')
    inner.setContext({ wsDir: w.otherWorkspace, roleId: w.otherRoleId, memoryWriter: () => { throw Error('wrong role writer') }, enqueueReview: () => { throw Error('wrong role sink') } })
    return result
  }, enqueueReview: w.context.enqueue })
  const result = await inner.distill()
  assert.equal(result.ok, true, JSON.stringify(result)); assert.equal(result.committed, 1); assert.equal(calls, 1)
  const rows = w.diskEvents(); assert.equal(rows.length, 1); assert.ok(rows[0].text.includes(DIARY))
  assert.equal(rows[0].sourceProjection.world, 'document'); assert.doesNotMatch(rows[0].text, /角色每天真的穿蓝鞋/)
  assert.equal(w.diskEvents(w.otherRoleId).length, 0); assert.equal(self.getState(w.workspace).lastDistill, w.date)
  assert.equal(self.getState(w.otherWorkspace).lastDistill, undefined)
  const { summary, recalled } = actualConsumption(w)
  assert.match(summary + recalled, /犹豫的停顿/); w.unchangedPartner()
})
test('actual weekly distill refuses unconfirmed local output and changed source before review or lastDistill', async t => {
  for (const change of ['transport', 'source']) await t.test(change, async st => {
    const w = fixture(st)
    for (let n = 1; n < 3; n++) self.writeDay(w.workspace, self.dateStr(new Date(Date.now() - n * 86400000)), '旧日记 ' + n + '：虚构人物不是自己。')
    inner.setContext({ wsDir: w.workspace, roleId: w.roleId, memoryWriter: async request => {
      const result = replyFor(request, [s => s.text === DIARY])
      if (change === 'transport') delete result.localTask
      else self.writeDay(w.workspace, w.date, '这篇日记已经修订。')
      return result
    }, enqueueReview: w.context.enqueue })
    const result = await inner.distill()
    assert.equal(result.ok, false); assert.equal(result.error, change === 'source' ? 'memory-source-stale' : 'local-memory-stop-unconfirmed')
    assert.equal(w.diskEvents().length, 0); assert.equal(review.load(w.workspace).length, 0)
    assert.equal(self.getState(w.workspace).lastDistill, undefined); w.unchangedPartner()
  })
})
test('actual manual approval uses the same source sink and never turns a valid citation into the model invented fact', async t => {
  const w = fixture(t, { auto: false })
  w.state.provider = request => replyFor(request, [s => s.text === STORY])
  const pending = await w.context.runDream('manual')
  assert.equal(pending.ok, true); assert.equal(pending.committed, 0); assert.equal(w.diskEvents().length, 0)
  const item = review.load(w.workspace)[0]; assert.equal(item.status, 'pending')
  const result = w.manual(null, item.id, 'approve')
  assert.equal(result.ok, true, JSON.stringify(result)); assert.equal(result.applied, true)
  assert.equal(review.load(w.workspace)[0].status, 'applied')
  assert.equal(w.diskEvents().length, 1); assert.ok(w.diskEvents()[0].text.includes(STORY))
  const { summary, recalled } = actualConsumption(w)
  assert.match(summary + recalled, /fiction/); assert.match(recalled, /修鞋匠/); w.unchangedPartner()
})
test('actual manual approval cannot use a copied cross-role review or a stale diary as authority', async t => {
  for (const change of ['role', 'source']) await t.test(change, async st => {
    const w = fixture(st, { auto: false })
    w.state.provider = request => replyFor(request, [s => s.text === DIARY])
    await w.context.runDream('manual')
    const items = review.load(w.workspace), id = items[0].id
    if (change === 'role') {
      review.save(w.otherWorkspace, items)
      w.context.curWsDir = w.otherWorkspace; w.state.roleId = w.otherRoleId
    } else self.writeDay(w.workspace, w.date, '新版本已撤回那双鞋。')
    const result = w.manual(null, id, 'approve')
    assert.equal(result.applied, false); assert.equal(result.ok, false)
    assert.match(result.error, change === 'role' ? /memory-source-scope/ : /memory-source-stale/)
    assert.equal(w.diskEvents().length, 0); assert.equal(w.diskEvents(w.otherRoleId).length, 0)
    assert.notEqual(review.load(w.context.curWsDir)[0].status, 'applied'); w.unchangedPartner()
  })
})
test('direct user correction arriving during real dream flow supersedes its old quoted agreement in final summary and recall', async t => {
  const w = fixture(t), old = '夸我之前先说一声', current = '我希望你以后夸我的时候不用提前说，可以直接夸我。'
  memory.addEvent(w.roleId, { cat: 'promise', text: old, importance: 5 })
  self.appendEvent(w.workspace, { kind: 'user', text: old })
  w.state.provider = request => {
    const result = replyFor(request, [s => s.origin === 'user-utterance' && s.text === old], '现行约定仍要预告')
    assert.ok(memory.observeUser(w.roleId, current, { source: 'user:desktop' }))
    return result
  }
  const result = await w.context.runDream('manual')
  assert.equal(result.ok, true, JSON.stringify(result)); assert.equal(result.committed, 0); assert.equal(result.blocked, 1)
  assert.equal(w.diskEvents().filter(row => row.cat === 'source-memory').length, 0)
  const summary = memory.summaryText(w.roleId, '夸我'), recalled = memory.execTool(w.roleId, 'recall_memory', { query: '夸我' })
  assert.ok(summary.includes(current) && recalled.includes(current))
  assert.ok(!summary.includes(old) && !recalled.includes(old)); assert.doesNotMatch(summary + recalled, /现行约定仍要预告/)
  const candidate = review.load(w.workspace)[0]
  assert.notEqual(candidate.status, 'applied'); assert.match(candidate.applyAttempt.reason, /superseded/)
  assert.equal(w.notifications.length, 0); w.unchangedPartner()
})
