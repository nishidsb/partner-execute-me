'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { pathToFileURL } = require('node:url')
const care = require('../src/main/companion/crossDayCare')
const source = require('../src/shared/memorySource.cjs')
const { groundingReasons } = require('../src/assistant/core/core/reply-grounding.js')
const imp = p => import(pathToFileURL(path.resolve(__dirname, '../src/assistant/core', p)).href)
const HOUR = 3600 * 1000

async function fixture (t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ryza-n3-cross-day-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const cfg = await imp('config.js')
  cfg.initDataDir(root)
  Object.assign(cfg.getConfig(), { provider: { type: 'mock', model: 'fixture' }, languageGuard: false })
  const [{ memory }, { Session, setLifeBlocks }, { workspaceDir }] = await Promise.all([
    imp('memory/memoryStore.js'), imp('core/session.js'), imp('memory/partner.js')
  ])
  const captures = []
  setLifeBlocks((roleId, userText, context) => {
    captures.push({ roleId, userText, context: structuredClone(context) })
    return {
      crossDayCare: care.block({ roleId, workspace: workspaceDir(roleId), events: [],
        memoryCandidates: context?.memoryCandidates, prevUserAt: context?.prevUserAt, now: Date.now() })
    }
  })
  t.after(() => setLifeBlocks(null))
  function session (roleId, previousAt = Date.now() - 9 * HOUR) {
    const value = new Session({ id: roleId, name: roleId, persona: '', worldInfo: [] })
    value.history = [{ role: 'user', content: '前一条真实用户消息', at: previousAt }]
    const requests = []
    value.provider.chat = async request => {
      requests.push(structuredClone(request))
      return { content: '考试那边还顺利吗？', toolCalls: [] }
    }
    return { value, requests }
  }
  return { root, cfg, memory, Session, captures, session, workspaceDir }
}

function userReport (roleId, workspace, text, at, id = 'care-source') {
  return source.create({ roleId, workspace, jobId: 'synthetic-care-' + id, policy: 'reported-content', sources: [
    { id, origin: 'user-utterance', world: 'user-report', subject: 'user', at,
      recordRef: 'synthetic-user-turn:' + id, revision: 'user-input', text }
  ] })
}

test('real Session.send synchronously forwards a verified prior report across role-cache rebuilds and extinguishes it on the next turn', async t => {
  const f = await fixture(t)
  const now = Date.now(), previousAt = now - 9 * HOUR
  f.memory.extractTurn('role-a', '我明天准备去医院复查，心里有点担心。', '', previousAt)
  f.memory.extractTurn('role-b', '我明天要参加考试，最近有些紧张。', '', previousAt)
  const a = f.session('role-a', previousAt), b = f.session('role-b', previousAt)
  // Each role keeps its own history/cache. Rebuild A from its saved prior
  // history after visiting B instead of reusing the A session whose send has
  // already advanced prevUserAt and correctly closed the eight-hour window.
  const aRebuilt = f.session('role-a', previousAt)

  for (const [roleId, handle, own, other] of [
    ['role-a', a, /医院复查/, /参加考试/],
    ['role-b', b, /参加考试/, /医院复查/],
    ['role-a', aRebuilt, /医院复查/, /参加考试/]
  ]) {
    await handle.value.send('早上好。', { vision: false })
    const record = f.captures.at(-1)
    assert.equal(record.roleId, roleId)
    assert.equal(record.context.memoryCandidates.length, 1)
    assert.equal(record.context.memoryCandidates[0].roleId, roleId)
    assert.match(handle.requests.at(-1).messages[0].content, own)
    assert.doesNotMatch(handle.requests.at(-1).messages[0].content, other)
    assert.ok(!groundingReasons('早上好。', '考试那边还顺利吗？').includes('attributed-source-claim'))
  }

  await aRebuilt.value.send('我刚才想起来了。', { vision: false })
  assert.equal(f.captures.at(-1).context.prevUserAt > previousAt, true)
  assert.equal(f.captures.at(-1).context.memoryCandidates.length, 0, 'the current real user turn closes the 8-hour gap')
  assert.doesNotMatch(aRebuilt.requests.at(-1).messages[0].content, /跨天轻惦记/)
  assert.equal(fs.existsSync(path.join(f.workspaceDir('role-a'), 'cross-day-care.json')), false)
})

test('Session.send rejects unbound, fictional, character-utterance, corrected, cold-start, and stale memory candidates', async t => {
  const f = await fixture(t)
  const now = Date.now(), role = 'candidate-filter', workspace = f.workspaceDir(role)
  const previousAt = now - 9 * HOUR
  // A real promise is captured with a bound original user utterance.
  f.memory.extractTurn(role, '我明天准备参加资格考试，最近很担心。', '', previousAt)
  const valid = f.memory.effective(role).find(row => row.cat === 'task' && row.importance >= 3)
  assert.ok(valid)
  assert.equal(valid.world, 'user-report')
  assert.equal(valid.subject, 'user')

  // A story can retain the source but must not elevate fictional first person.
  f.memory.extractTurn(role, '故事里，我明天准备参加资格考试，最近很担心。', '', previousAt + 1)
  // A character's own utterance is never a report about the user.
  f.memory.extractTurn(role, '', '我明天准备参加资格考试。', previousAt + 2)
  // A real explicit correction targets the full original report and the
  // authoritative effective projection removes that exact old source.
  const correction = f.memory.observeUser(role,
    '取消“我明天准备参加资格考试，最近很担心。”这件事，改成我今天在家休息。',
    { source: 'user:chat' }, previousAt + 3)
  assert.ok(correction?.revision, 'the correction must be parsed as an effective revision')
  const corrected = f.memory.effective(role)
  assert.ok(!corrected.some(row => row.id === valid.id), 'the old source is no longer effective after the owner correction')
  assert.ok(f.memory.list(role).some(row => row.id === valid.id), 'the corrected record remains in the append-only audit history')

  const cold = f.session(role, 0)
  await cold.value.send('早上好。', { vision: false })
  assert.deepEqual(f.captures.at(-1).context.memoryCandidates, [])

  const live = f.session(role, previousAt + 3)
  await live.value.send('早上好。', { vision: false })
  assert.deepEqual(f.captures.at(-1).context.memoryCandidates, [])

  // A high-importance local entry without a bound user source stays ineligible.
  const unboundRole = 'candidate-filter-unbound'
  f.memory.add(unboundRole, '我明天准备去整理档案柜。', { cat: 'task', importance: 5, source: 'local' })
  const unbound = f.session(unboundRole, previousAt)
  await unbound.value.send('早上好。', { vision: false })
  assert.deepEqual(f.captures.at(-1).context.memoryCandidates, [])

  // Fresh, stale, fictional, character-authored and unbound records all remain
  // ineligible through the real Session.send prefilter, independently of the
  // correction case above.
  const currentRole = 'candidate-filter-current'
  f.memory.extractTurn(currentRole, '我下周要去参加面试。', '', previousAt)
  f.memory.extractTurn(currentRole, '故事里，我明天准备参加资格考试，最近很担心。', '', previousAt + 1)
  f.memory.extractTurn(currentRole, '', '我明天准备参加资格考试，最近很担心。', previousAt + 2)
  f.memory.extractTurn(currentRole, '我下周准备预约牙医，想确认时间。', '', now - 74 * HOUR)
  f.memory.add(currentRole, '我明天准备去整理档案柜。', { cat: 'task', importance: 5, source: 'local' })
  // Raise only the synthetic story row's stored salience so this assertion
  // proves the narrative gate itself, rather than passing on low importance.
  const ledgerPath = f.cfg.dataPath('memory', currentRole + '.json')
  const ledger = JSON.parse(fs.readFileSync(ledgerPath, 'utf8'))
  const story = ledger.facts.find(row => row.memorySource?.sources?.some(item => item.text.startsWith('故事里，我明天准备参加资格考试')))
  assert.ok(story, 'the story fixture must exist as a source-bound ledger row')
  story.importance = 5
  fs.writeFileSync(ledgerPath, JSON.stringify(ledger, null, 2))
  const fresh = f.session(currentRole, previousAt)
  await fresh.value.send('早上好。', { vision: false })
  assert.equal(f.captures.at(-1).context.memoryCandidates.length, 1)
  assert.equal(f.captures.at(-1).context.memoryCandidates[0].cat, 'task')
  assert.match(f.captures.at(-1).context.memoryCandidates[0].raw, /面试/)
  assert.doesNotMatch(JSON.stringify(f.captures.at(-1).context.memoryCandidates), /资格考试|故事里|在家休息/)
})

test('mixed or ambiguous subjects stay ordinary through extractTurn, Session.send and both CJS care sources', async t => {
  const f = await fixture(t)
  const now = Date.now(), previousAt = now - 9 * HOUR
  const reports = [
    '我今天有点担心小明，他明天准备参加考试。',
    '我非常担心小明明天去参加考试。',
    '我知道小明明天准备参加考试。',
    '小明明天准备参加考试，我很担心。',
    '我很担心小明，明天要去考试。',
    '我明天准备陪小明参加考试。',
    '我很开心，明天小明要参加考试。',
    "I'm worried about Ming; he is taking an exam tomorrow.",
    'I know Ming is going to take an exam tomorrow.',
    'My friend is taking an exam tomorrow and I feel very worried.',
    "Tomorrow Ming is taking an exam; I'm worried.",
    '我弟弟明天准备参加考试。', '我家小明明天准备参加考试。', '我妻子明天准备参加考试。',
    '我喜欢的小明明天准备参加考试。', 'I am worried Ming has an exam tomorrow.',
    'I worry that Ming is taking an exam tomorrow.', 'I am sad because Ming is taking an exam tomorrow.',
    '我准备的学生明天要去参加考试。', '我计划小明明天去参加考试。',
    'I have a brother taking an exam tomorrow.', 'I am with Ming who is taking an exam tomorrow.',
    'I am planning for Ming to take an exam tomorrow.',
    'I am taking Ming to an exam tomorrow.', 'I will make Ming attend an exam tomorrow.',
    'I am planning to send Ming to an exam tomorrow.', '私が心配している明さんは明日試験を受けます。'
  ]
  for (const [i, text] of reports.entries()) {
    const roleId = 'mixed-subject-' + i, workspace = f.workspaceDir(roleId)
    const added = f.memory.extractTurn(roleId, text, '', previousAt)
    assert.ok(added.length, 'ordinary source recall remains available: ' + text)
    assert.ok(added.every(row => row.importance <= 2), text)
    const session = f.session(roleId, previousAt)
    await session.value.send('早上好。', { vision: false })
    assert.deepEqual(f.captures.at(-1).context.memoryCandidates, [], text)
    assert.doesNotMatch(session.requests.at(-1).messages[0].content, /跨天轻惦记/, text)

    // Old or externally produced high-importance rows must be rechecked by
    // Session, independently of the corrected extraction weight.
    const effective = f.memory.effective
    try {
      f.memory.effective = id => id === roleId ? added.map(row => ({ ...row, importance: 5 })) : effective(id)
      const inflated = f.session(roleId, previousAt)
      await inflated.value.send('早上好。', { vision: false })
      assert.deepEqual(f.captures.at(-1).context.memoryCandidates, [], text)
      assert.doesNotMatch(inflated.requests.at(-1).messages[0].content, /跨天轻惦记/, text)
    } finally { f.memory.effective = effective }

    const envelope = userReport(roleId, workspace, text, previousAt, 'mixed-' + i)
    const sourceRow = envelope.sources[0]
    const candidate = { id: 'mixed', roleId, workspace, cat: 'task', importance: 5,
      world: 'user-report', subject: 'user', at: previousAt, recordedAt: previousAt,
      raw: text.slice(0, 80), memorySourceRequired: 1, memorySource: envelope,
      sourceRefs: [{ source: sourceRow.id, quote: text }] }
    const options = { roleId, workspace, now, prevUserAt: previousAt }
    assert.equal(care.block({ ...options, memoryCandidates: [candidate] }), '', text)
    assert.equal(care.block({ ...options, events: [{ id: 'mixed-native', kind: 'work', stage: 'doing',
      raw: text, channel: 'desktop', startedAt: previousAt,
      evidence: [{ text, channel: 'desktop', at: previousAt }] }] }), '', text)
  }
  for (const [i, text] of ['I am taking an exam tomorrow, and I feel very worried.', '私は明日試験を受けます。'].entries()) {
    const roleId = 'direct-subject-positive-' + i
    assert.ok(f.memory.extractTurn(roleId, text, '', previousAt).some(row => row.importance >= 3))
    const session = f.session(roleId, previousAt)
    await session.value.send('早上好。', { vision: false })
    assert.ok(f.captures.at(-1).context.memoryCandidates.length >= 1, text)
    assert.ok(f.captures.at(-1).context.memoryCandidates.every(row => row.raw === text.slice(0, 80)), text)
    assert.equal(session.requests.at(-1).messages[0].content.match(/跨天轻惦记/g)?.length, 1, text)
  }
})

test('CJS fallback rejects stale, fictional, assistant, unbound and cross-scope candidates', () => {
  const now = Date.now(), previousAt = now - 9 * HOUR
  const workspace = path.join(os.tmpdir(), 'n3-care-role-a')
  const envelope = userReport('role-a', workspace, '我明天准备参加资格考试，最近很担心。', previousAt)
  const sourceRow = envelope.sources[0]
  const candidate = {
    id: 'fact-a', roleId: 'role-a', workspace, cat: 'promise', proposedCategory: 'promise', importance: 5,
    world: 'user-report', subject: 'user', at: previousAt, recordedAt: previousAt, raw: sourceRow.text,
    memorySourceRequired: 1, memorySource: envelope, sourceRefs: [{ source: sourceRow.id, quote: sourceRow.text }]
  }
  const options = { events: [], memoryCandidates: [candidate], roleId: 'role-a', workspace, prevUserAt: previousAt, now }
  assert.match(care.block(options), /考试/)
  assert.equal(care.block({ ...options, roleId: 'role-b' }), '')
  assert.equal(care.block({ ...options, workspace: workspace + '-other' }), '')
  assert.equal(care.block({ ...options, prevUserAt: previousAt - 1 }), '')
  assert.equal(care.block({ ...options, now: previousAt + 72 * HOUR + 1 }), '')
  assert.equal(care.block({ ...options, memoryCandidates: [{ ...candidate, memorySourceRequired: 0 }] }), '')
  assert.equal(care.block({ ...options, memoryCandidates: [{ ...candidate, cat: 'preference' }] }), '')
  assert.equal(care.block({ ...options, memoryCandidates: [{ ...candidate, memorySource: undefined, sourceRefs: undefined }] }), '')
  const utterance = userReport('role-a', workspace, '我明天准备参加资格考试，最近很担心。', previousAt, 'character-source')
  const badWorld = { ...candidate, memorySource: source.create({ ...utterance.binding, jobId: 'synthetic-care-utterance', policy: 'reported-content', sources: [
    { id: 'character-source', origin: 'character-utterance', world: 'utterance', subject: 'role-a', at: previousAt,
      recordRef: 'synthetic-role-turn', revision: 'delivery-unconfirmed', text: '我明天准备参加资格考试，最近很担心。' }
  ] }), sourceRefs: [{ source: 'character-source', quote: '我明天准备参加资格考试，最近很担心。' }] }
  assert.equal(care.block({ ...options, memoryCandidates: [badWorld] }), '')
  const fiction = userReport('role-a', workspace, '故事里，我明天准备参加资格考试，最近很担心。', previousAt, 'fiction-source')
  const fictional = { ...candidate, importance: 5, world: 'user-report',
    memorySource: fiction, sourceRefs: [{ source: 'fiction-source', quote: fiction.sources[0].text }], raw: fiction.sources[0].text }
  assert.equal(care.block({ ...options, memoryCandidates: [fictional] }), '')
  const assistant = source.create({ roleId: 'role-a', workspace, jobId: 'synthetic-care-assistant', policy: 'reported-content', sources: [
    { id: 'assistant-source', origin: 'character-utterance', world: 'utterance', subject: 'role-a', at: previousAt,
      recordRef: 'synthetic-role-turn', revision: 'delivery-unconfirmed', text: '我明天准备参加资格考试，最近很担心。' }
  ] })
  const characterReport = { ...candidate, importance: 5, world: 'utterance', subject: 'role-a',
    memorySource: assistant, sourceRefs: [{ source: 'assistant-source', quote: assistant.sources[0].text }], raw: assistant.sources[0].text }
  assert.equal(care.block({ ...options, memoryCandidates: [characterReport] }), '')
  assert.match(care.block({ ...options, events: [{ id: 'native', kind: 'work', stage: 'doing', channel: 'desktop',
    raw: '我去上合成课了', startedAt: previousAt, evidence: [{ text: '我去上合成课了', at: previousAt, channel: 'desktop' }] }] }), /我去上合成课了/,
  'a valid native userEvent takes precedence over a memory fallback')
})
