'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { pathToFileURL } = require('node:url')
const source = require('../src/shared/memorySource.cjs')
const root = path.resolve(__dirname, '..')
const imp = file => import(pathToFileURL(path.join(root, 'src/assistant/core', file)).href)
const NOW = Date.parse('2026-12-10T12:00:00+08:00')
const DAY = 86400000

async function fixture (t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ryza-n3-significance-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const config = await imp('config.js')
  config.initDataDir(path.join(dir, 'assistant'))
  const store = await imp('memory/memoryStore.js')
  return { ...store, file: role => path.join(dir, 'assistant', 'memory', role + '.json'),
    scope: role => ({ roleId: role, workspace: path.join(dir, 'assistant', 'workspaces', role) }) }
}

function row (id, patch = {}) {
  return { id, seq: 1, text: 'synthetic telescope project', cat: 'fact', keywords: ['telescope'],
    importance: 2, strength: 0.7, hits: 0, at: Date.now(), ...patch }
}

test('N3 personal recent plans, major appointments and strong emotions receive distinct initial recall value', async t => {
  const w = await fixture(t)
  const cases = [
    { text: '我准备明天下午去钓鱼。', cat: 'task', min: 3, max: 3 },
    { text: '最近我计划完成摄影作业。', cat: 'task', min: 3, max: 3 },
    { text: '我下周要去参加面试。', cat: 'task', min: 4, max: 4 },
    { text: '我非常难过，整夜都没有缓过来。', cat: 'fact', min: 3, max: 3 },
    { text: '我最近压力大得睡不着。', cat: 'fact', min: 3, max: 3 },
    { text: '我们约好周六一起去看海。', cat: 'promise', min: 5, max: 5 },
    { text: '我已经原谅你，我们和好了。', cat: 'relation', min: 4, max: 5 },
    { text: 'I am taking an exam tomorrow, and I feel very worried.', cat: 'task', min: 4, max: 4 },
    { text: 'Tomorrow I am going to an interview.', cat: 'task', min: 4, max: 4 },
    { text: '私は明日試験を受けます。', cat: 'task', min: 4, max: 4 }
  ]
  for (const [i, entry] of cases.entries()) {
    const role = 'n3-personal-' + i
    const added = w.extractTurn(role, entry.text, '', NOW)
    const fact = added.find(f => f.cat === entry.cat)
    assert.ok(fact, entry.text)
    assert.ok(fact.importance >= entry.min && fact.importance <= entry.max, entry.text)
    assert.equal(fact.world, 'user-report')
    assert.equal(fact.subject, 'user')
    assert.equal(fact.contentFactVerified, false, 'a higher recall value does not certify the report as fact')
    assert.equal(fact.memorySource.sources[0].text, entry.text, 'the full original source is retained')
    assert.equal(source.projectProposal(fact, w.scope(role)).ok, true)
  }
})

test('N3 ordinary moods, assistant replies and third-party or fictional reports do not gain personal significance', async t => {
  const w = await fixture(t)
  const cases = [
    { user: '我今天有点难过。', assistant: '' },
    { user: '', assistant: '我非常难过，明天还要去面试。' },
    { user: '我的朋友明天要去参加考试，他非常难过。', assistant: '' },
    { user: '小明准备明天去面试。', assistant: '' },
    { user: '我听说小明下周结婚。', assistant: '' },
    { user: '故事里，我约好明天与朋友结婚。', assistant: '' },
    { user: '如果我明天去面试，我可能会很开心。', assistant: '' },
    { user: '你还记得我们明天的约定吗？', assistant: '' }
  ]
  for (const [i, entry] of cases.entries()) {
    const role = 'n3-ordinary-' + i
    const added = w.extractTurn(role, entry.user, entry.assistant, NOW)
    assert.ok(added.length, 'a source remains available for attributed recall: ' + JSON.stringify(entry))
    assert.ok(added.every(f => f.importance <= 2), JSON.stringify(entry))
    assert.ok(added.every(f => !['promise', 'relation'].includes(f.cat)), 'non-personal material cannot gain sticky protected status')
    for (const fact of added) {
      assert.equal(fact.world, entry.assistant ? 'utterance' : 'user-report')
      assert.equal(fact.subject, entry.assistant ? role : 'user')
      assert.equal(fact.memorySource.sources[0].text, entry.assistant || entry.user)
      assert.equal(source.projectProposal(fact, w.scope(role)).ok, true)
    }
  }
})

test('N3 lexical hits outrank unrelated protected history and bounded repeated recall', async t => {
  const { searchFacts } = await fixture(t)
  const direct = row('current-topic', { importance: 1, strength: 0.15 })
  const unrelated = [
    row('protected-agreement', { cat: 'promise', text: 'synthetic old vacation agreement', keywords: [], importance: 5, hits: Number.MAX_SAFE_INTEGER }),
    row('protected-relationship', { cat: 'relation', text: 'synthetic old friendship', keywords: [], importance: 5, hits: Number.MAX_SAFE_INTEGER }),
    row('ordinary-favorite', { text: 'synthetic coffee preference', keywords: [], importance: 5, hits: Number.MAX_SAFE_INTEGER })
  ]
  assert.equal(searchFacts([...unrelated, direct], 'telescope', 1)[0]?.id, direct.id)
  assert.ok(!searchFacts([...unrelated, direct], 'telescope', 8).some(f => f.id === 'ordinary-favorite'), 'hits and importance never create missing lexical evidence')
  const old = row('keyword-over-hits', { strength: 0.15 })
  const familiar = row('less-specific', { text: 'synthetic project', keywords: [], importance: 5, hits: Number.MAX_SAFE_INTEGER })
  assert.equal(searchFacts([familiar, old], 'telescope', 1)[0]?.id, old.id)
})

test('N3 importance, current effective strength and bounded hits each affect eligible ties', async t => {
  const { searchFacts } = await fixture(t)
  const base = row('base')
  const important = row('important', { importance: 3 })
  assert.equal(searchFacts([base, important], 'telescope', 1)[0].id, 'important')
  const stronger = row('stronger', { strength: 0.95 })
  assert.equal(searchFacts([base, stronger], 'telescope', 1)[0].id, 'stronger')
  const familiar = row('familiar', { hits: 12 })
  assert.equal(searchFacts([base, familiar], 'telescope', 1)[0].id, 'familiar')
  const ancient = row('ancient', { at: Date.now() - 200 * DAY, importance: 2, strength: 0.95 })
  assert.equal(searchFacts([ancient, base], 'telescope', 1)[0].id, 'base', 'the weighting consumes effectiveStrength instead of an undegraded stored number')
  const modestDirect = row('strong-direct', { importance: 2, strength: 0.95 })
  const inflated = row('inflated-hits', { importance: 2, strength: 0.15, hits: Number.MAX_SAFE_INTEGER })
  assert.equal(searchFacts([inflated, modestDirect], 'telescope', 1)[0].id, 'strong-direct', 'arbitrary hit counts cannot take over eligibility ranking')
})

test('N3 legacy arrays and v2 ledger reads need no rewrite or parallel significance fields', async t => {
  const w = await fixture(t)
  const legacy = [{ id: 'legacy', text: 'legacy telescope detail', at: NOW, unknownHistoricalField: 'keep' }]
  const modern = { facts: [row('modern')], pending: [], recent: [] }
  for (const [role, document] of [['n3-legacy', legacy], ['n3-modern', modern]]) {
    const file = w.file(role), raw = JSON.stringify(document, null, 1)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, raw)
    assert.deepEqual(w.memory.list(role), Array.isArray(document) ? document : document.facts)
    assert.ok(w.searchFacts(w.memory.list(role), 'telescope', 3).length)
    assert.equal(fs.readFileSync(file, 'utf8'), raw, 'read/query ranking does not migrate the ledger')
  }
  w.memory.extractTurn('n3-feedback', '我准备明天写摄影作业。', '', NOW)
  const before = w.memory.list('n3-feedback')[0]
  w.memory.recallForPrompt('n3-feedback', '摄影', 3)
  const after = w.memory.list('n3-feedback')[0]
  assert.deepEqual(after, before, 'H1.3 prompt selection alone is no new evidence')
  w.memory.extractTurn('n3-feedback', '我准备明天写摄影作业。', '', NOW + 60000)
  assert.equal(w.memory.list('n3-feedback')[0].hits, (before.hits || 0) + 1, 'a new report still reinforces the existing entry')
  assert.equal(after.memorySource.binding.snapshotSha256, before.memorySource.binding.snapshotSha256)
  assert.deepEqual(after.sourceRefs, before.sourceRefs)
  assert.equal(after.world, before.world)
  assert.equal(after.subject, before.subject)
  assert.equal(Object.hasOwn(after, 'salience'), false)
  assert.equal(Object.hasOwn(after, 'recallCount'), false)
  assert.equal(w.memory.list('n3-other-role').length, 0)
  w.memory.extractTurn('n3-peer-role', '我准备明天写摄影作业。', '', NOW)
  assert.notEqual(w.memory.list('n3-peer-role')[0].memorySource.binding.roleId, after.memorySource.binding.roleId)
  assert.equal(w.memory.list('n3-feedback')[0].sourceKey, after.sourceKey, 'another role writes only its own ledger')
})
