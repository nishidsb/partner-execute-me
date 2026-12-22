'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { pathToFileURL } = require('node:url')
const imp = p => import(pathToFileURL(path.join(__dirname, '../src/assistant/core', p)).href)
const role = 'h13-ferry', bookshelf = '我答应过你周末一起整理书架。'
const ticket = '我在白桦湾找到了那张蓝色船票。', cue = '白桦湾那张船票，还记得吗？'
const spark = s => s.match(/【刚刚想起】[\s\S]*?(?=\n按标注|\n\n|$)/u)?.[0] || ''
let root
const electron = require.resolve('electron')
require.cache[electron] = { id: electron, filename: electron, loaded: true, exports: { app: { getPath: () => root } } }
const character = require('../src/main/companion/character')
const companion = require('../src/main/companion/memory')
const originalBase = character.base
const initialFetch = global.fetch
let fetches = 0
global.fetch = async () => { fetches++; throw Error('No network in H1.3') }
test.after(() => {
  character.base = originalBase
  global.fetch = initialFetch
  assert.equal(fetches, 0)
})
async function world (t, layout = 'legacy') {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'h13-episode-'))
  root = tmp
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }))
  character.base = () => path.join(tmp, 'companion')
  const cfg = await imp('config.js')
  cfg.initDataDir(path.join(tmp, 'assistant'))
  cfg.loadConfig()
  Object.assign(cfg.getConfig(), { memoryTopK: 5, promptCacheLayout: layout, languageGuard: false,
    provider: { type: 'openai', baseUrl: 'https://fixture.invalid/v1', apiKey: '' } })
  const { memory } = await imp('memory/memoryStore.js')
  const { Session } = await imp('core/session.js')
  const at = Date.now() - 86400000
  const session = (id = role) => new Session({ id, name: '渡口', persona: '合成测试', worldInfo: [], tools: [] })
  const file = path.join(tmp, 'assistant/memory', role + '.json')
  const peer = path.join(tmp, 'companion', role, 'memory.json')
  return { at, memory, session, file, peer, cfg }
}

for (const layout of ['legacy', 'stable-prefix']) {
  for (const revoke of [false, true]) test('S04 ' + layout + (revoke ? ' withdrawn episode cannot trigger an unrelated spark' : ' direct cue selects its source ahead of an older agreement'), async t => {
    const { memory, session, at, file } = await world(t, layout)
    memory.extractTurn(role, bookshelf, '', at - 5000)
    const [row] = memory.extractTurn(role, ticket, '', at)
    assert.equal(row.world, 'user-report')
    assert.ok(memory.list(role).some(f => f.cat === 'promise'))
    if (revoke) assert.equal(memory.remove(role, row.id), true)
    const before = fs.readFileSync(file, 'utf8')
    const s = session(), requests = []
    assert.deepEqual(s.history, [])
    s.provider = { baseUrl: 'mock://local', model: 'fixed', chat: async ({ messages }) => {
      requests.push(messages[0].content)
      return { content: spark(messages[0].content).includes(ticket) ? '是蓝色的那张。' : '我没想起来具体是哪张。' }
    } }
    const reply = await s.send(cue, { vision: false })
    assert.equal(requests.length, 1)
    const system = requests[0]
    assert.ok(system.includes(bookshelf), 'the standing rule remains available')
    assert.equal(system.includes(ticket), !revoke)
    if (revoke) assert.equal(spark(system), '')
    else {
      assert.ok(spark(system).includes(ticket))
      assert.ok(spark(system).includes('用户原话'))
      assert.ok(spark(system).includes(new Date(at).toISOString()))
      assert.equal(system.split(ticket).length, 2, 'an episode is shown once')
    }
    assert.equal(reply.content, revoke ? '我没想起来具体是哪张。' : '是蓝色的那张。')
    assert.equal(fs.readFileSync(file, 'utf8'), before, 'reading a cue is not another occurrence')
  })
}

test('S04 user-reported joint results persist, keep full source, and are chosen with one slot', async t => {
  const { memory, session, at, cfg } = await world(t)
  const text = '我们一起修好了那只蓝色木船。'
  memory.extractTurn(role, '我答应和你一起整理书架。', '', at - 1000)
  const added = memory.extractTurn(role, text, '', at)
  assert.equal(added.length, 1)
  const [row] = added
  assert.equal(row.subject, 'user')
  assert.equal(row.world, 'user-report')
  assert.equal(row.contentFactVerified, false)
  assert.equal(row.memorySource.sources[0].text, text)
  assert.equal(row.memorySource.sources[0].at, at)
  cfg.getConfig().memoryTopK = 1
  const q = '还记得我们一起修的那只木船吗？'
  assert.ok(spark(session().buildSystem(q)).includes(text))
  assert.equal(companion.recall(role, q, 1)[0].id, row.id)
  assert.equal(spark(session('another-role').buildSystem(q)), '')
  assert.equal(spark(session().buildSystem('还记得我们一起吗？')), '')
  assert.equal(spark(session().buildSystem('今天一起做什么？')), '')
})

test('S04 plans, negatives, questions, attributed stories and assistant prose cannot supply a joint outcome', async t => {
  const { memory, session, at } = await world(t)
  for (const text of ['如果我们一起修好了木船就好了。', '我们没有修好木船。', '我们修好了木船吗？', '我们计划修好木船。',
    '故事里我们修好了木船。', '他们一起修好了木船。', '我听说我们修好了木船。', '“我们一起修好了木船。”']) {
    const reports = memory.extractTurn(role, text, '', at)
    assert.ok(!reports.some(f => f.cat === 'fact' && f.claimText?.includes('修好')), text)
  }
  memory.extractTurn(role, '', '我找到了一只木船。', at + 1)
  memory.extractTurn(role, '小说里我找到了一只木船。', '', at + 2)
  assert.equal(spark(session().buildSystem('木船')), '')
})

test('rebuilding one request deduplicates the source and rechecks removal while the standing rule stays', async t => {
  const { memory, session, at } = await world(t)
  memory.extractTurn(role, bookshelf, '', at)
  const [row] = memory.extractTurn(role, ticket, '', at + 1)
  const s = session()
  const first = s.buildSystem(cue), second = s.buildSystem(cue)
  assert.ok(spark(first).includes(ticket))
  assert.equal(spark(second), spark(first))
  assert.equal(second.split(ticket).length, 2)
  assert.equal(memory.remove(role, row.id), true)
  const third = s.buildSystem(cue)
  assert.ok(third.includes(bookshelf))
  assert.ok(!third.includes(ticket))
  assert.equal(spark(third), '')
  s.clearHistory()
  assert.equal(s._recallKey, null)
})

test('one source in two categories is withdrawn as a whole, while a new independent report remains eligible', async t => {
  const { memory, session, at } = await world(t)
  const text = '我找到了蓝色船票，我喜欢它。'
  const rows = memory.extractTurn(role, text, '', at)
  assert.ok(rows.length >= 2)
  assert.equal(new Set(rows.map(f => f.sourceKey)).size, 1)
  const s = session()
  for (let i = 0; i < 2; i++) assert.equal(s.buildSystem(cue).split(text).length, 2)
  assert.equal(memory.remove(role, rows[0].id), true)
  assert.ok(!s.buildSystem(cue).includes(text))
  assert.equal(memory.search(role, '船票').length, 0)
  assert.equal(companion.recall(role, '船票').length, 0)
  assert.ok(!session().buildSystem(cue).includes(text))
  memory.extractTurn(role, text, '', at + 5000)
  assert.ok(spark(session().buildSystem(cue)).includes(text))
})

test('a late consolidation cannot revive a removed experience, unrelated pending turns can still finish', async t => {
  const { memory, at, file } = await world(t)
  const [row] = memory.extractTurn(role, ticket, '', at)
  for (let i = 1; i <= 3; i++) memory.extractTurn(role, '另一份清单' + i, '', at + i)
  let calls = 0
  const result = await memory.maybeConsolidate(role, { complete: async () => {
    calls++
    assert.equal(memory.remove(role, row.id), true)
    return JSON.stringify({ summary: ticket })
  } })
  assert.equal(result, null)
  assert.equal(calls, 1)
  assert.equal(memory.recent(role, 8).length, 0)
  const retry = await memory.maybeConsolidate(role, { complete: async messages => {
    calls++
    assert.ok(!JSON.stringify(messages).includes('船票'))
    return JSON.stringify({ summary: '另有三张清单', entries: [] })
  } })
  assert.equal(calls, 3)
  assert.equal(retry.summary, '另有三张清单')
  assert.equal(JSON.parse(fs.readFileSync(file)).pending.length, 0)
  assert.equal(memory.recallForPrompt(role, cue, 3).length, 0)
})

test('withdrawal invalidates recent summaries derived from that source in both projections', async t => {
  const { memory, at } = await world(t)
  const [row] = memory.extractTurn(role, ticket, '', at)
  for (let i = 1; i <= 3; i++) memory.extractTurn(role, '另一份清单' + i, '', at + i)
  await memory.maybeConsolidate(role, { complete: async () => JSON.stringify({ summary: '白桦湾的蓝色船票', entries: [] }) })
  assert.equal(memory.recent(role, 8).length, 1)
  assert.ok(companion.summaryText(role, '').includes('船票'))
  assert.equal(memory.remove(role, row.id), true)
  assert.equal(memory.recent(role, 8).length, 0)
  assert.ok(!companion.summaryText(role, '').includes('船票'))
})

test('idle and query reads and tool recall cannot reinforce another ledger with the same sequence', async t => {
  const { memory, at, file, peer } = await world(t)
  const [row] = memory.extractTurn(role, ticket, '', at)
  const local = companion.addEvent(role, { text: '合成海螺', importance: 1, source: 'local' })
  assert.equal(local.seq, row.seq)
  const snapshots = () => [file, peer].map(p => fs.readFileSync(p, 'utf8'))
  const before = snapshots()
  for (let i = 0; i < 4; i++) {
    assert.ok(companion.execTool(role, 'recall_memory', { query: '船票' }).includes(ticket))
    assert.ok(companion.summaryText(role, '').includes('海螺'))
    assert.ok(companion.summaryText(role, '海螺').includes('海螺'))
    assert.ok(memory.recallForPrompt(role, '船票').some(r => r.id === row.id))
  }
  assert.deepEqual(snapshots(), before)
})

test('a repeated user report survives a same-turn addition, a replay and generated echo do not reinforce it again', async t => {
  const { memory, at } = await world(t)
  const [old] = memory.extractTurn(role, '我喜欢深蓝色的木帆船。', '', at)
  const next = '我喜欢深蓝色的木帆船。我收到了一张明信片。'
  memory.extractTurn(role, next, '我喜欢深蓝色的木帆船。', at + 1000)
  const after = memory.list(role)
  assert.equal(after.find(f => f.id === old.id).hits, 1)
  assert.ok(after.some(f => f.claimText.includes('明信片')))
  memory.extractTurn(role, next, '我喜欢深蓝色的木帆船。', at + 1000)
  memory.extractTurn(role, '', '我喜欢深蓝色的木帆船。', at + 2000)
  assert.deepEqual(memory.list(role), after)
})

test('unsupported evidence and changed scope cannot supply a spark or leak a different workspace', async t => {
  const { memory, file, session, at } = await world(t)
  memory.extractTurn(role, ticket, '', at)
  const copy = JSON.parse(fs.readFileSync(file))
  fs.writeFileSync(path.join(path.dirname(file), 'foreign.json'), JSON.stringify(copy))
  const foreign = session('foreign').buildSystem(cue)
  assert.ok(!foreign.includes(ticket))
  copy.facts[0].memorySource.sources[0].text = '我捡到了第三张船票。'
  fs.writeFileSync(file, JSON.stringify(copy))
  assert.equal(spark(session().buildSystem(cue)), '')
})

test('corrected user report and same-turn source must not be used as an earlier episode', async t => {
  const { memory, session, at } = await world(t)
  memory.extractTurn(role, '我喜欢苹果茶。', '', at)
  const s = session()
  assert.ok(spark(s.buildSystem('苹果茶')).includes('我喜欢苹果茶'))
  memory.observeUser(role, '我现在不喜欢苹果茶，改为喜欢冰水。')
  const corrected = s.buildSystem('苹果茶')
  assert.equal(spark(corrected), '')
  assert.ok(!corrected.includes('我喜欢苹果茶'))
  assert.ok(corrected.includes('冰水'))
  const other = session()
  memory.extractTurn(role, ticket, '', at + 5)
  other._recallSourceBeforeAt = at + 5
  assert.equal(spark(other.buildSystem(cue)), '')
})


test('saved work is recalled as a host operation, never as lived fiction or an untrusted cached caption', async t => {
  const { memory, session, peer, at } = await world(t)
  const src = require('../src/shared/memorySource.cjs')
  const scope = { roleId: role, workspace: path.join(root, 'assistant', 'workspaces', role) }
  const operation = '保存了数字手记《北极星的旅程》。', document = '故事里我在冰川上遇到了蓝鲸。'
  const envelope = src.create({ ...scope, jobId: 'work-test', policy: 'work-only', sources: [
    { id: 'op', recordRef: 'work-operation', subject: role, at, origin: 'host-operation', world: 'author-operation', text: operation },
    { id: 'doc', recordRef: 'work-document', subject: role, at, origin: 'authored-document', world: 'document', text: document }
  ] })
  for (const s of envelope.sources) {
    const checked = src.projectProposal({ memorySource: envelope, sourceRefs: [{ source: s.id, quote: s.text }] }, scope)
    assert.ok(companion.addAttributedEvent(role, checked).committed)
  }
  const ledger = JSON.parse(fs.readFileSync(peer))
  ledger.events[0].text = '北极星是我的现实居所。'
  ledger.events.forEach(e => { e.at = at + 1 })
  fs.writeFileSync(peer, JSON.stringify(ledger))
  const system = session().buildSystem('还记得那份北极星的手记吗？')
  assert.match(spark(system), /宿主操作记录/)
  assert.ok(spark(system).includes(operation))
  assert.ok(!system.includes('现实居所'))
  assert.equal(spark(session().buildSystem('冰川上的蓝鲸呢？')), '')
  assert.ok(memory.search(role, '蓝鲸').some(f => f.text.includes('作品正文')))
  const foreign = path.join(root, 'companion', 'foreign', 'memory.json')
  fs.mkdirSync(path.dirname(foreign), { recursive: true })
  fs.copyFileSync(peer, foreign)
  assert.equal(companion.summaryText('foreign', ''), '')
  assert.deepEqual(companion.recall('foreign', '北极星'), [])
  ledger.events[0].sourceProjection.sourceBinding.workspace = path.join(root, 'another-workspace')
  fs.writeFileSync(peer, JSON.stringify(ledger))
  assert.equal(spark(session().buildSystem('北极星')), '')
  assert.deepEqual(companion.recall(role, '北极星'), [])
})


test('production chat without a supplied timestamp cannot resurrect an episode on a later clock tick', async t => {
  const { memory, file } = await world(t)
  const realClock = Date.now
  let tick = realClock() - 86400000
  Date.now = () => ++tick
  try {
    const [row] = memory.extractTurn(role, ticket, '好的。')
    const state = JSON.parse(fs.readFileSync(file))
    assert.equal(state.pending[0].memorySource.sources[0].sourceSha256, row.memorySource.sources[0].sourceSha256)
    assert.ok(memory.remove(role, row.id))
    for (let i = 1; i <= 3; i++) memory.extractTurn(role, '另外的合成内容' + i, '')
    const result = await memory.maybeConsolidate(role, { complete: async messages => {
      assert.ok(!JSON.stringify(messages).includes('船票'))
      return JSON.stringify({ summary: '新内容。', entries: [] })
    } })
    assert.ok(result)
    assert.ok(!JSON.stringify(memory.recent(role)).includes('船票'))
  } finally { Date.now = realClock }
})


for (const removeTool of [true, false]) test('real remember and host extraction share a user occurrence, revoke ' + (removeTool ? 'tool' : 'fact'), async t => {
  const { memory, file, session } = await world(t)
  await imp('tools/memory.js')
  const chat = session()
  chat.role.tools = ['remember']
  let round = 0
  chat.provider = { baseUrl: 'mock://local', model: 'fixed', chat: async () => ++round === 1
    ? { content: '', toolCalls: [{ id: 'keep', name: 'remember', arguments: JSON.stringify({ text: ticket }) }] }
    : { content: '好的。', toolCalls: [] } }
  const reply = await chat.send(ticket, { vision: false })
  const original = chat.history.find(m => m.role === 'user')
  assert.equal(reply.sourceUserAt, original.at)
  assert.ok(reply.toolResults.some(r => r.name === 'remember' && r.result.ok))
  const host = fs.readFileSync(path.join(__dirname, '../src/main/assistant/index.js'), 'utf8')
  const extract = host.slice(host.indexOf('function memoryExtract ('), host.indexOf('function memoryFacts ('))
  const call = host.match(/memoryExtract\(turnScope\.roleId, t, r\.content[^)]+\)/)[0]
  const later = original.at + 60000
  const result = require('node:vm').runInNewContext(extract + '\n' + call, {
    memory, ready: true, turnScope: { roleId: role }, t: ticket, r: reply, Date: { now: () => later },
    require: id => { assert.equal(id, '../companion/inferBus'); return require('../src/main/companion/inferBus') },
    getProvider: () => null
  })
  assert.equal(result.length, 1)
  const { facts, pending } = JSON.parse(fs.readFileSync(file))
  assert.equal(facts.length, 2)
  const tool = facts.find(f => f.toolRemember), fact = facts.find(f => f.cat === 'fact')
  assert.equal(tool.sourceKey, fact.sourceKey)
  assert.equal(pending[0].memorySource.sources[0].at, original.at)
  assert.equal(pending[0].memorySource.sources[1].at, later)
  assert.ok(memory.remove(role, (removeTool ? tool : fact).id))
  assert.deepEqual(memory.search(role, '船票'), [])
  assert.ok(!session().buildSystem(cue).includes(ticket))
  assert.ok(!companion.summaryText(role, cue).includes(ticket))
  memory.extractTurn(role, ticket, '', later + 1000)
  assert.ok(memory.search(role, '船票').some(f => f.text.includes(ticket)))
})


for (const fromPeer of [false, true]) test('withdrawal in ' + (fromPeer ? 'peer' : 'core') + ' suppresses the batch summary and unverified paraphrase', async t => {
  const { memory, session, at } = await world(t)
  const [row] = memory.extractTurn(role, ticket, '', at)
  for (let i = 1; i <= 3; i++) memory.extractTurn(role, '其他内容' + i, '', at + i)
  const copy = fromPeer && companion.addAttributedEvent(role, require('../src/shared/memorySource.cjs').projectProposal(row))
  let n = 0
  const answer = await memory.maybeConsolidate(role, { complete: async () => JSON.stringify(++n === 1
    ? { summary: '蓝色船票的经历。' } : { entries: [{ text: '蓝色船票是白桦湾那次出行的纪念物。', importance: 4 }] }) })
  assert.equal(answer.added, 1)
  const insight = memory.list(role).find(f => f.cat === 'insight')
  assert.ok(insight && !insight.memorySource && !insight.contentFactVerified)
  assert.ok(companion.summaryText(role, cue).includes('纪念物'))
  if (fromPeer) assert.equal(companion.removeEvent(role, copy.event.seq), 1)
  else assert.ok(memory.remove(role, row.id))
  assert.deepEqual(memory.search(role, cue), [])
  assert.deepEqual(memory.recent(role), [])
  assert.ok(!session().buildSystem(cue).includes('蓝色船票'))
  assert.ok(!companion.summaryText(role, cue).includes('蓝色船票'))
  assert.ok(!companion.summaryText(role, '').includes('蓝色船票'))
  assert.ok(!companion.execTool(role, 'recall_memory', { query: cue }).includes('蓝色船票'))
})

for (const when of ['before', 'during', 'after']) test('peer withdrawal ' + when + ' long consolidation also covers a reference outside the pending batch', async t => {
  const { memory, file, at } = await world(t)
  const { extractTurn } = await imp('memory/memoryStore.js')
  const [row] = extractTurn(role, ticket, '', at)
  const copy = companion.addAttributedEvent(role, require('../src/shared/memorySource.cjs').projectProposal(row))
  const revoke = () => companion.removeEvent(role, copy.event.seq)
  for (let i = 1; i <= 4; i++) memory.extractTurn(role, '其他清单' + i, '', at + i)
  if (when === 'before') assert.equal(revoke(), 1)
  const requests = []
  let removed
  const answer = await memory.maybeConsolidate(role, { complete: async messages => {
    requests.push(messages[1].content)
    if (requests.length === 1) return JSON.stringify({ summary: '讨论了清单。' })
    if (when === 'during') removed = revoke()
    return JSON.stringify({ entries: when === 'before' ? [] : [{ text: '那张蓝色船票是本次行程的纪念物。' }] })
  } })
  assert.equal(requests.length, 2)
  assert.ok(!requests[0].includes('船票'))
  assert.equal(requests[1].includes('船票'), when !== 'before')
  if (when === 'during') {
    assert.equal(removed, 1)
    assert.equal(answer, null)
    assert.equal(JSON.parse(fs.readFileSync(file)).pending.length, 4)
    assert.equal(memory.list(role).some(f => f.cat === 'insight'), false)
  } else {
    assert.ok(answer)
    if (when === 'after') {
      assert.ok(companion.summaryText(role, cue).includes('纪念物'))
      assert.equal(revoke(), 1)
    }
  }
  assert.deepEqual(memory.search(role, cue), [])
  assert.ok(!companion.summaryText(role, cue).includes('船票'))
})
