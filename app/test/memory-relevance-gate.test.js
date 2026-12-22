'use strict'
const test = require('node:test'), assert = require('node:assert/strict')
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), crypto = require('node:crypto')
const { pathToFileURL } = require('node:url'), { syncBuiltinESMExports } = require('node:module')
const appRoot = path.resolve(__dirname, '..'), T0 = Date.parse('2026-12-04T12:00:00+08:00'), DAY = 86400000, SEED = 1511464998
const RealDate = Date, oldRandom = Math.random, oldUuid = crypto.randomUUID
let clock = T0, randomState = SEED >>> 0, uuidCounter = 0, activeRoot = os.tmpdir()
const sha = value => crypto.createHash('sha256').update(Buffer.isBuffer(value) || typeof value === 'string' ? value : JSON.stringify(value)).digest('hex')
global.Date = class extends RealDate { constructor(...args) { super(...(args.length ? args : [clock])) } static now() { return clock } }
Math.random = () => { randomState ^= randomState << 13; randomState ^= randomState >>> 17; randomState ^= randomState << 5; return (randomState >>> 0) / 4294967296 }
crypto.randomUUID = () => { const h = sha(SEED + ':' + ++uuidCounter); return h.slice(0, 8) + '-' + h.slice(8, 12) + '-4' + h.slice(13, 16) + '-a' + h.slice(17, 20) + '-' + h.slice(20, 32) }
syncBuiltinESMExports()
const ep = require.resolve('electron')
require.cache[ep] = { id: ep, filename: ep, loaded: true, exports: { app: { getPath: () => activeRoot } } }
const character = require('../src/main/companion/character'), cm = require('../src/main/companion/memory'), previousBase = character.base
test.after(() => { global.Date = RealDate; Math.random = oldRandom; crypto.randomUUID = oldUuid; syncBuiltinESMExports(); character.base = previousBase })
const imp = file => import(pathToFileURL(path.join(appRoot, 'src/assistant/core', file)).href)
const note = '我喜欢无糖茶。', unrelated = 'quasarvolcano'
const row = (id, extra = {}) => ({ id, seq: 1, cat: 'preference', text: note, keywords: [], importance: 5, strength: 1,
  source: 'synthetic:user-report', sourceKey: 'fixture-' + id, contentFactVerified: false, at: T0, date: '12-04', ...extra })
function filesUnder(dir) {
  if (!fs.existsSync(dir)) return []
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap(e => e.isDirectory() ? filesUnder(path.join(dir, e.name)) : e.isFile() ? [path.join(dir, e.name)] : []).sort()
}
async function world(t, { core = [], companion = [] } = {}) {
  clock = T0; randomState = SEED >>> 0; uuidCounter = 0
  const root = fs.mkdtempSync(path.join(process.env.NPC_A2_SANDBOX || os.tmpdir(), 'a2-case-')), role = 'a2-role'
  activeRoot = root; character.base = () => path.join(root, 'companion')
  const cfg = await imp('config.js'); cfg.initDataDir(path.join(root, 'assistant')); cfg.loadConfig()
  Object.assign(cfg.getConfig(), { provider: { type: 'openai', baseUrl: 'http://unreachable-fixture.invalid/v1' }, apiKey: '', model: 'controlled-A2-provider', languageGuard: false, promptCacheLayout: 'legacy' })
  const store = await imp('memory/memoryStore.js')
  const coreFile = path.join(root, 'assistant/memory', role + '.json'), companionFile = path.join(root, 'companion', role, 'memory.json')
  fs.mkdirSync(path.dirname(coreFile), { recursive: true }); fs.mkdirSync(path.dirname(companionFile), { recursive: true })
  fs.writeFileSync(coreFile, JSON.stringify({ facts: core, pending: [], recent: [] }, null, 2))
  fs.writeFileSync(companionFile, JSON.stringify({ events: companion, seq: Math.max(0, ...companion.map(e => e.seq || 0)) }, null, 2))
  const w = { root, role, cfg, store, coreFile, companionFile, advance: ms => { clock += ms }, own: entry => entry === 'core' ? store.memory.list(role) : cm.get(role).events }
  w.freeze = () => { w.initial = filesUnder(root).map(file => ({ file: path.relative(root, file).replaceAll('\\', '/'), bytes: fs.statSync(file).size, sha256: sha(fs.readFileSync(file)), raw: fs.readFileSync(file) })) }
  w.freeze()
  t.after(() => { character.base = previousBase; if (!process.env.NPC_A2_OBSERVATIONS) fs.rmSync(root, { recursive: true, force: true }) })
  return w
}
function record(id, kind, w, data, met) {
  if (process.env.NPC_A2_OBSERVATIONS) {
    const initial = w.initial.map(({ raw, ...row }) => row)
    const traceRoot = path.join(process.env.NPC_A2_TRACE_DIR, id)
    fs.mkdirSync(traceRoot, { recursive: true })
    for (const f of w.initial) { const file = path.join(traceRoot, 'initial', f.file); fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, f.raw) }
    const final = filesUnder(w.root).map(file => ({ file: path.relative(w.root, file).replaceAll('\\', '/'), bytes: fs.statSync(file).size, sha256: sha(fs.readFileSync(file)) }))
    fs.writeFileSync(path.join(traceRoot, 'initial-state.json'), JSON.stringify({ role: w.role, at: T0, files: initial }, null, 2) + '\n')
    fs.appendFileSync(process.env.NPC_A2_OBSERVATIONS, JSON.stringify({ id, kind, phase: process.env.NPC_A2_PHASE || 'standalone', root: w.root, initial, final, data, met }) + '\n')
  }
  assert.equal(met, true, id)
}
const select = (entry, w, query, limit = 20) => entry === 'core' ? w.store.memory.search(w.role, query, limit) : cm.recall(w.role, query, limit)
for (const entry of ['core', 'companion']) test(entry + ': ordinary zero query match cannot be replaced by importance or strength', async t => {
  const w = await world(t, { core: [row('core-high', { seq: 900000 })], companion: [row('peer-high', { seq: 700000, cat: 'fact' })] })
  const hits = select(entry, w, unrelated)
  record(entry + '-zero-match', 'target', w, { query: unrelated, ids: hits.map(e => e.id) }, hits.length === 0)
})
for (const entry of ['core', 'companion']) test(entry + ': rejected ordinary rows receive no hit feedback', async t => {
  const fixture = row('rejected', { importance: 3, strength: 0.3, hits: 7, lastAt: T0 - DAY })
  const w = await world(t, entry === 'core' ? { core: [fixture] } : { companion: [fixture] })
  const file = entry === 'core' ? w.coreFile : w.companionFile, before = fs.readFileSync(file, 'utf8')
  w.advance(1000)
  const result = entry === 'core' ? w.store.memory.recallForPrompt(w.role, unrelated, 8) : cm.summaryText(w.role, unrelated)
  const after = fs.readFileSync(file, 'utf8')
  record(entry + '-rejected-feedback', 'target', w, { query: unrelated, result, before, after }, before === after)
})
for (const entry of ['core', 'companion']) test(entry + ': related Chinese candidates and their eligible order remain available', async t => {
  const w = await world(t, { core: [row('older-low', { seq: 1, at: T0 - DAY, importance: 2, strength: 0.5 }), row('newer-high', { seq: 3 })],
    companion: [row('promise', { seq: 2, cat: 'promise', text: '合成约定：讨论项目时保留用户边界', importance: 3 })] })
  const hits = select(entry, w, '无糖茶')
  const ids = hits.map(e => e.id)
  record(entry + '-related', 'engineering', w, { query: '无糖茶', ids }, ['older-low', 'newer-high', 'promise'].every(id => ids.includes(id)))
})
for (const entry of ['core', 'companion']) test(entry + ': English text and keywords keep equivalent lowercase query matches', async t => {
  const w = await world(t, { core: [row('text-case', { text: 'MixedCaseNotebook is the synthetic subject', seq: 1 })],
    companion: [row('keyword-case', { text: '合成索引内容', keywords: ['MIXEDCASENOTEBOOK'], seq: 2 })] })
  const hits = select(entry, w, 'mixedcasenotebook'), ids = hits.map(e => e.id)
  record(entry + '-english', 'engineering', w, { query: 'mixedcasenotebook', ids }, ids.includes('text-case') && ids.includes('keyword-case'))
})
for (const entry of ['core', 'companion']) test(entry + ': existing protected promise and relation retain priority without ordinary query overlap', async t => {
  const w = await world(t, { core: [row('promise', { cat: 'promise', text: '合成明确约定：项目不公开', seq: 1 })],
    companion: [row('relation', { cat: 'relation', text: '合成关系边界记录', seq: 2 })] })
  const ids = select(entry, w, unrelated).map(e => e.id)
  record(entry + '-protected', 'engineering', w, { query: unrelated, ids }, ids.includes('promise') && ids.includes('relation'))
})
for (const entry of ['core', 'companion']) test(entry + ': actual current correction survives a cross-topic query and rejects the obsolete rule', async t => {
  const old = '夸奖前先通知我', fresh = '以后夸奖不用提前通知，可以直接夸奖'
  const w = await world(t, entry === 'core' ? { core: [row('old-rule', { text: old, cat: 'promise' })] } : { companion: [row('old-rule', { text: old, cat: 'promise' })] })
  const changed = entry === 'core' ? w.store.memory.observeUser(w.role, fresh, { source: 'user:desktop' }) : cm.observeUser(w.role, fresh, { source: 'user:desktop' })
  assert.ok(changed); w.freeze()
  const hits = select(entry, w, unrelated)
  record(entry + '-revision', 'engineering', w, { query: unrelated, ids: hits.map(e => e.id), text: hits.map(e => e.text) }, hits.some(e => e.revision && e.text.includes('直接夸奖')) && !hits.some(e => e.text === old))
})
for (const entry of ['core', 'companion']) test(entry + ': revoked expired and superseded protected rows remain invalid', async t => {
  const w = await world(t, { core: [row('revoked', { cat: 'promise', status: 'revoked', seq: 1 }), row('expired', { cat: 'relation', expiresAt: T0 - 1, seq: 2 })],
    companion: [row('superseded', { cat: 'promise', status: 'superseded', seq: 3 }), row('valid-relation', { cat: 'relation', text: '合成仍有效的关系边界', seq: 4 })] })
  const ids = select(entry, w, unrelated).map(e => e.id)
  record(entry + '-invalid', 'engineering', w, { ids }, ids.length === 1 && ids[0] === 'valid-relation')
})
for (const entry of ['core', 'companion']) test(entry + ': empty and tokenless queries retain finite fallback and pure selection', async t => {
  const w = await world(t, { core: [row('low', { seq: 1, importance: 2, strength: 0.6, at: T0 - DAY * 2 }), row('high', { seq: 3 })],
    companion: [row('promise', { cat: 'promise', text: '合成项目约定', seq: 2, importance: 1, at: T0 - DAY })] })
  const before = [fs.readFileSync(w.coreFile, 'utf8'), fs.readFileSync(w.companionFile, 'utf8')]
  const query = q => entry === 'core' ? w.store.searchFacts(w.store.memory.effective(w.role), q, 20) : cm.recall(w.role, q, 20)
  const emptyIds = query('').map(e => e.id), tokenlessIds = query('🙂').map(e => e.id)
  const after = [fs.readFileSync(w.coreFile, 'utf8'), fs.readFileSync(w.companionFile, 'utf8')]
  const pure = JSON.stringify(before) === JSON.stringify(after)
  const summary = cm.summaryText(w.role, '')
  record(entry + '-fallback', 'engineering', w, { emptyIds, tokenlessIds, pure, summary, summarySha256: sha(summary) }, emptyIds.length === 3 && JSON.stringify(emptyIds) === JSON.stringify(tokenlessIds) && pure)
})
test('companion: H1.3 repeated prompt hits leave accessibility, source and factual verification untouched', async t => {
  const w = await world(t, { companion: [row('allowed', { importance: 3, strength: 0.3, hits: 2, lastAt: T0 - DAY })] })
  const before = cm.get(w.role).events[0]; w.advance(4000)
  for (let i = 0; i < 8; i++) assert.ok(cm.summaryText(w.role, '无糖茶').includes(note))
  const after = cm.get(w.role).events[0]
  record('companion-allowed-feedback', 'engineering', w, { before, after }, JSON.stringify(before) === JSON.stringify(after) && after.contentFactVerified === false)
  assert.ok(cm.addEventResult(w.role, { text: note, source: 'user:chat' }).duplicate)
  const repeated = cm.get(w.role).events[0]
  assert.ok(repeated.hits === before.hits + 1 && repeated.strength > before.strength && repeated.lastAt > before.lastAt)
  assert.equal(repeated.contentFactVerified, false)
})
test('Session: actual in-memory provider payload excludes unrelated ordinary memory and keeps the current rule', async t => {
  const w = await world(t)
  w.store.memory.extractTurn(w.role, note, '', T0)
  assert.ok(w.store.memory.observeUser(w.role, '以后夸奖不用提前通知，可以直接夸奖', { source: 'user:desktop' }))
  const { Session } = await imp('core/session.js'), s = new Session({ id: w.role, name: 'A2合成角色', persona: '仅用于A2隔离工程验证。', worldInfo: [] })
  s.history = []; const payloads = []
  s.provider = { baseUrl: 'mock://A2', model: 'controlled-A2-provider', chat: async args => {
    payloads.push({ system: String(args.messages[0]?.content || ''), messageRoles: args.messages.map(m => m.role) }); return { content: '这是固定脚本回执。' }
  } }
  w.freeze(); const r = await s.send(unrelated, { vision: false })
  const system = payloads.map(p => p.system).join('\n')
  record('session-context', 'target', w, { query: unrelated, payloads, scriptedProviderCallbacks: payloads.length, response: r.content, systemSha256: sha(system) }, payloads.length > 0 && !system.includes(note) && system.includes('直接夸奖'))
})
test('companion: actual query summary excludes unrelated ordinary memory and retains the current rule', async t => {
  const w = await world(t, { companion: [row('ordinary-context')] })
  assert.ok(cm.observeUser(w.role, '以后夸奖不用提前通知，可以直接夸奖', { source: 'user:desktop' })); w.freeze()
  const summary = cm.summaryText(w.role, unrelated)
  record('companion-context', 'target', w, { query: unrelated, summary, summarySha256: sha(summary) }, !summary.includes(note) && summary.includes('直接夸奖'))
})
test('core: supplementary keyword evidence must come from quoted content, not attribution labels', async t => {
  const w = await world(t)
  w.store.memory.extractTurn(w.role, '', '故事里，我收到了一双不合脚的鞋。', T0); w.freeze()
  const rows = w.store.memory.list(w.role), query = '记得星云吗'
  const hits = w.store.memory.recallForPrompt(w.role, query, 8)
  record('core-label-is-not-content', 'engineering', w, { query, stored: rows.map(e => ({ text: e.text, claimText: e.claimText })), ids: hits.map(e => e.id) }, hits.length === 0)
})
test('both selectors: unrelated meaningful CJK queries do not rescue high-salience ordinary rows', async t => {
  const w = await world(t, { core: [row('core-cjk-high')], companion: [row('companion-cjk-high', { cat: 'fact' })] })
  const query = '天文望远镜观测', coreIds = select('core', w, query).map(e => e.id), companionIds = select('companion', w, query).map(e => e.id)
  record('unrelated-cjk', 'engineering', w, { query, coreIds, companionIds }, !coreIds.length && !companionIds.length)
})

test('core F1: single kana in a valid user quote reaches actual recallForPrompt and Session', async t => {
  const w = await world(t), literal = '我喜欢ぬ。', query = 'ぬ'
  w.store.memory.extractTurn(w.role, literal, '', T0)
  const peer = cm.addEvent(w.role, { text: literal, cat: 'preference', source: 'user:chat', importance: 3 })
  const ownBefore = w.store.memory.list(w.role), peerBefore = cm.get(w.role).events
  assert.equal(ownBefore.length, 1); assert.ok(peer)
  const source = require('../src/shared/memorySource.cjs'), original = ownBefore[0]
  assert.equal(source.validate(original.memorySource, { roleId: w.role, workspace: path.join(w.root, 'assistant/workspaces', w.role) }).ok, true)
  w.freeze()
  const terms = w.store.tokenize(query), hits = w.store.memory.recallForPrompt(w.role, query, 8)
  const { Session } = await imp('core/session.js'), session = new Session({ id: w.role, name: 'F1合成角色', persona: '', worldInfo: [] })
  session.history = []; const system = session.buildSystem(query)
  const ownAfter = w.store.memory.list(w.role), peerAfter = cm.get(w.role).events
  const withoutAccessibility = e => Object.fromEntries(Object.entries(e).filter(([key]) => !['strength', 'lastAt', 'hits'].includes(key)))
  const sourcePreserved = JSON.stringify(ownBefore.map(withoutAccessibility)) === JSON.stringify(ownAfter.map(withoutAccessibility)) && JSON.stringify(peerBefore) === JSON.stringify(peerAfter)
  const ids = hits.map(e => e.id), containsLiteral = system.includes(literal)
  record('core-f1-kana-positive', 'target', w, { literal, query, terms, queryKeywordExpansion: terms.flatMap(w.store.keywordsOf),
    original, peer, ids, shown: hits.map(e => e.shown), system, systemSha256: sha(system), containsLiteral, sourcePreserved,
    ownBefore, ownAfter, peerBefore, peerAfter, providerInvoked: false },
  JSON.stringify(terms) === '["ぬ"]' && ids.length === 2 && ids.includes(original.id) && ids.includes(peer.id) && containsLiteral &&
    hits.find(e => e.id === original.id)?.contentFactVerified === false && sourcePreserved)
})

test('core F1: unrelated kana and English stay excluded without feedback in recall and Session', async t => {
  const w = await world(t), literal = '我喜欢ぬ。'
  w.store.memory.extractTurn(w.role, literal, '', T0)
  cm.addEvent(w.role, { text: literal, cat: 'preference', source: 'user:chat', importance: 3 }); w.freeze(); w.advance(1000)
  const { Session } = await imp('core/session.js'), session = new Session({ id: w.role, name: 'F1合成角色', persona: '', worldInfo: [] })
  session.history = []
  const files = () => [fs.readFileSync(w.coreFile, 'utf8'), fs.readFileSync(w.companionFile, 'utf8')], before = files()
  const rejected = ['ね', unrelated].map(query => {
    const hits = w.store.memory.recallForPrompt(w.role, query, 8), system = session.buildSystem(query)
    return { query, terms: w.store.tokenize(query), ids: hits.map(e => e.id), containsLiteral: system.includes(literal), system, systemSha256: sha(system) }
  })
  const afterRejected = files(), noFeedback = JSON.stringify(before) === JSON.stringify(afterRejected)
  const related = w.store.memory.recallForPrompt(w.role, '喜欢', 8)
  record('core-f1-kana-unrelated', 'engineering', w, { literal, rejected, before, afterRejected, noFeedback, relatedIds: related.map(e => e.id), providerInvoked: false },
    rejected.every(e => e.terms.length > 0 && e.ids.length === 0 && !e.containsLiteral) && noFeedback && related.length === 2)
})

test('core F1: original keyword evidence retains its attribution and labels supply no supplementary evidence', async t => {
  const w = await world(t, { core: [row('original-keyword', { text: '合成索引内容', keywords: ['ぬ'], importance: 3 })] })
  w.store.memory.extractTurn(w.role, '', '故事里，我收到了一双不合脚的鞋。', T0); w.freeze()
  const before = w.store.memory.list(w.role), keywordHits = w.store.memory.recallForPrompt(w.role, 'ぬ', 8)
  const labelQuery = '记', labelHits = w.store.memory.recallForPrompt(w.role, labelQuery, 8), after = w.store.memory.list(w.role)
  const original = keywordHits.find(e => e.id === 'original-keyword'), storyBefore = before.find(e => e.cat === 'source-memory'), storyAfter = after.find(e => e.id === storyBefore.id)
  record('core-f1-keyword-attribution', 'engineering', w, { query: 'ぬ', labelQuery, before, keywordHits, labelHits, after },
    keywordHits.length === 1 && original?.text === '合成索引内容' && JSON.stringify(original?.keywords) === '["ぬ"]' && original?.source === 'synthetic:user-report' && original?.contentFactVerified === false &&
    storyBefore.text.includes('记录') && !storyBefore.memorySource.sources.some(e => e.text.includes(labelQuery)) && labelHits.length === 0 && JSON.stringify(storyBefore) === JSON.stringify(storyAfter))
})
