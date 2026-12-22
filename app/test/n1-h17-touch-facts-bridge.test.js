'use strict'
/**
 * H1.7-touch-facts-bridge: legacy string taps (phone /api/touch and VRM string
 * callers) must get a unique eventId in production normTouch so the real
 * noteTouch -> touchFacts -> production lifeBlocksNow -> Session chain carries
 * recent body facts across turns. Object and raw payload semantics stay intact.
 */
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const vm = require('node:vm')
const { pathToFileURL } = require('node:url')
const { createRequire } = require('node:module')

const APP = path.resolve(__dirname, '..')
const parts = require('../src/main/companion/parts')
const touchFacts = require('../src/main/companion/touchFacts')
const assistant = require('../src/main/assistant')
const companionRequire = createRequire(path.join(APP, 'src/main/companion/index.js'))
const imp = p => import(pathToFileURL(path.join(APP, 'src/assistant/core', p)).href)
const MIN = 60 * 1000
const DAY = 24 * 60 * 60 * 1000

function world (t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ryza-h17-touchfacts-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const w = {
    root,
    clock: { now: Date.now() },
    wsA: path.join(root, 'ws-a'),
    wsB: path.join(root, 'ws-b'),
    role: 'role-a',
    workspaces: {}
  }
  w.workspaces['role-a'] = w.wsA
  w.workspaces['role-b'] = w.wsB
  fs.mkdirSync(w.wsA, { recursive: true })
  fs.mkdirSync(w.wsB, { recursive: true })
  w.host = productionHost(w)
  w.bridge = touchBridge(w)
  return w
}

function productionHost (w) {
  const cards = [
    { id: 'role-a', createdAt: w.clock.now - 29 * DAY },
    { id: 'role-b', createdAt: w.clock.now - 3 * DAY }
  ]
  const SandboxDate = class FakeDate extends Date {
    constructor (...args) { super(...(args.length ? args : [w.clock.now])) }
    static now () { return w.clock.now }
  }
  const sandbox = {
    Date: SandboxDate,
    character: { get: id => cards.find(c => c.id === (id || 'role-a')) || cards[0], list: () => cards },
    dailyState: companionRequire('./daily-state'),
    sleepPolicy: companionRequire('./sleepPolicy'),
    goalsMod: companionRequire('./goals'),
    userEvents: companionRequire('./userEvents'),
    selfMod: companionRequire('./self'),
    curWsDir: w.wsA,
    nudgeRec: null,
    inner: { recentVoices: () => [], observesToday: () => [] },
    cfg: () => ({ styleOn: false, desktopAwarenessOn: false, watchEnabled: false, replyLang: 'auto' }),
    styleMod: companionRequire('./style'),
    evoCorrections: () => '',
    log: () => {},
    sleepQuietNow: () => false,
    getRoleAway: () => ({ status: () => ({ active: false }), resumeEvent: () => null, planNow: () => null }),
    getDesktopAwareness: () => ({ onUserText: () => {}, block: () => '' }),
    require: id => id === '../assistant'
      ? { workspaceDirFor: role => w.workspaces[role] || '' }
      : companionRequire(id)
  }
  const src = fs.readFileSync(path.join(APP, 'src/main/companion/index.js'), 'utf8')
  const helperStart = src.indexOf('function lifeScopeFor (')
  const helperEnd = src.indexOf('\nfunction goalAdd', helperStart)
  const callbackStart = src.indexOf('function lifeBlocksNow (')
  const callbackEnd = src.indexOf('\nfunction attachLifeBlocks', callbackStart)
  assert.ok(helperStart >= 0 && helperEnd > helperStart && callbackStart >= 0 && callbackEnd > callbackStart)
  vm.createContext(sandbox)
  vm.runInContext(src.slice(helperStart, helperEnd) + '\n' + src.slice(callbackStart, callbackEnd) +
    '\nthis.life = lifeBlocksNow;', sandbox)
  return { life: (...args) => sandbox.life(...args) }
}

function touchBridge (w) {
  const SandboxDate = class FakeDate extends Date {
    constructor (...args) { super(...(args.length ? args : [w.clock.now])) }
    static now () { return w.clock.now }
  }
  const innerCalls = []
  const logs = []
  const sandbox = {
    Date: SandboxDate,
    parts,
    ready: true,
    cfgMod: { getConfig: () => ({ currentRole: w.role }) },
    workspaceDirFor: role => w.workspaces[role] || '',
    log: m => logs.push(String(m)),
    setTimeout: () => 1,
    clearTimeout: () => {},
    require: id => {
      if (id === '../companion/inner') return { noteTouch: (...args) => innerCalls.push(args), annoyedLevel: () => '' }
      if (id === '../companion/touchFacts') return touchFacts
      if (id === '../companion/reaction') return companionRequire('./reaction')
      if (id === '../store') return { get: () => ({ global: { companion: { reactionMode: 'quiet', reactionTypes: [] } } }) }
      return require(id)
    }
  }
  const src = fs.readFileSync(path.join(APP, 'src/main/assistant/index.js'), 'utf8')
  const start = src.indexOf('const TOUCH_NAME =')
  const end = src.indexOf('/* ---------------- 自主动作感知', start)
  assert.ok(start >= 0 && end > start, 'production touch section exists')
  vm.createContext(sandbox)
  vm.runInContext(src.slice(start, end) + '\nthis.api = { normTouch, noteTouch };', sandbox)
  return {
    norm: p => sandbox.api.normTouch(p),
    note: p => sandbox.api.noteTouch(p),
    innerCalls,
    logs
  }
}

async function sessionFixture (f) {
  const cfg = await imp('config.js')
  cfg.initDataDir(path.join(f.root, 'core'))
  cfg.getConfig().provider = { type: 'mock', model: 'fixture' }
  cfg.getConfig().languageGuard = false
  const mod = await imp('core/session.js')
  mod.setLifeBlocks(f.host.life)
  const captured = []
  const session = new mod.Session({ id: 'role-a', name: 'role-a', persona: 'fixture', worldInfo: [] })
  session.provider.chat = async request => {
    captured.push(structuredClone(request.messages))
    return { content: '嗯，我感觉得到。', toolCalls: [] }
  }
  return { mod, session, captured }
}

test('exported normTouch: string taps get fresh unique ids; object payloads and raw grab/drop/throw/crash stay unchanged', () => {
  const a = assistant.normTouch('palm')
  const b = assistant.normTouch('palm')
  assert.equal(a.kind, 'tap')
  assert.equal(a.part, 'palm')
  assert.equal(a.side, 'unknown', 'string palm must not guess left/right')
  assert.equal(a.unknown, false)
  assert.equal(a.type, 'tap')
  assert.equal(a.poseGen, 0)
  assert.equal(typeof a.eventId, 'string')
  assert.ok(a.eventId.length > 0 && a.eventId.length <= 64, 'legacy string tap gets a bounded non-empty id')
  assert.notEqual(a.eventId, b.eventId, 'each legacy tap call gets its own one-time id')
  assert.ok(Number.isFinite(a.ts) && Math.abs(Date.now() - a.ts) < 5000)
  assert.equal(assistant.normTouch('arm_l').part, 'arm')
  assert.equal(assistant.normTouch('arm_l').side, 'left', 'legacy alias keeps its known side')

  const obj = assistant.normTouch({ part: 'foot', side: 'right', eventId: 'renderer-e1', ts: 12345, type: 'tap', poseGen: 2, source: 'bone' })
  assert.deepEqual(obj, {
    kind: 'tap', part: 'foot', side: 'right', unknown: false, eventId: 'renderer-e1', ts: 12345, type: 'tap', poseGen: 2,
    react: null, label: '', source: 'spine-bone', uncertain: false
  })
  const noId = assistant.normTouch({ part: 'palm', side: 'left' })
  assert.equal(noId.eventId, '', 'object payload without eventId is not silently rewritten')
  assert.equal(noId.side, 'left')

  for (const raw of ['grab', 'drop', 'throw', 'crash']) {
    const r = assistant.normTouch(raw)
    assert.equal(r.kind, 'raw')
    assert.equal(r.part, raw)
    assert.equal(r.eventId, '', 'raw drag events keep legacy shape')
  }
  assert.equal(assistant.normTouch(''), null)
  assert.equal(assistant.normTouch(null), null)
})

test('string tap through real noteTouch -> touchFacts -> production lifeBlocksNow -> real Session system, visible next turns', async t => {
  const w = world(t), h = await sessionFixture(w)
  try {
    const t0 = w.clock.now
    w.bridge.note('palm')
    const facts = touchFacts._load(w.wsA)
    assert.equal(facts.length, 1, 'string palm tap is recorded in touchFacts instead of being rejected for empty id')
    const f = facts[0]
    assert.ok(f.eventId && f.eventId.length <= 64)
    assert.equal(f.part, 'palm')
    assert.equal(f.side, 'unknown', 'unknown side stays unknown in persisted fact')
    assert.equal(f.type, 'tap')
    assert.equal(f.ts, t0, 'string branch keeps its original timestamp')
    assert.equal(f.source, 'tap-report')
    assert.equal(w.bridge.innerCalls.at(-1)[2].eventId, f.eventId, 'inner ledger and touchFacts share the same generated id')
    assert.ok(w.bridge.logs.some(l => l.includes('fact in eventId=' + f.eventId)))

    const life = w.host.life('role-a', '刚才是不是有人碰了你？')
    assert.ok(life.touchFacts, 'production lifeBlocksNow emits touchFacts for the live role')
    assert.match(life.touchFacts, /【最近被碰的地方/)
    assert.match(life.touchFacts, /手/)
    assert.doesNotMatch(life.touchFacts, /左手|右手/, 'unknown side is not guessed as left or right')

    await h.session.send('刚才是不是有人碰了你？')
    assert.ok(h.captured.at(-1)[0].content.includes(life.touchFacts), 'actual provider system carries the touchFacts block')

    w.clock.now = t0 + 5 * MIN
    const second = w.bridge.note('palm')
    const after = touchFacts.recent(w.wsA, { now: w.clock.now })
    assert.equal(after.length, 2, 'a second string tap is a distinct fact, not deduplicated')
    assert.notEqual(after[0].eventId, after[1].eventId, 'each legacy tap call gets a unique id')
    const lifeNext = w.host.life('role-a', '那刚才呢？')
    assert.match(lifeNext.touchFacts, /手/)
    await h.session.send('那刚才呢？')
    assert.ok(h.captured.at(-1)[0].content.includes(lifeNext.touchFacts), 'touchFacts still reaches a later turn without re-touching')
    assert.equal(second, undefined, 'noteTouch returns nothing as before')
  } finally {
    h.mod.setLifeBlocks(null)
  }
})

test('object path stays authoritative; raw and id-less object payloads do not enter touchFacts; dedup preserved', async t => {
  const w = world(t), h = await sessionFixture(w)
  try {
    const t0 = w.clock.now
    w.bridge.note({ part: 'palm', side: 'left', eventId: 'renderer-1', ts: t0, type: 'tap', poseGen: 3 })
    w.bridge.note({ part: 'palm', side: 'left', eventId: 'renderer-1', ts: t0 + 1, type: 'tap', poseGen: 3 })
    let facts = touchFacts._load(w.wsA)
    assert.equal(facts.length, 1, 'object eventId dedup unchanged')
    assert.equal(facts[0].eventId, 'renderer-1')
    assert.equal(facts[0].side, 'left')
    assert.equal(facts[0].poseGen, 3)
    assert.equal(facts[0].ts, t0)
    const life = w.host.life('role-a', '哪边？')
    assert.match(life.touchFacts, /左手/, 'known object side is preserved')
    await h.session.send('哪边？')
    assert.ok(h.captured.at(-1)[0].content.includes(life.touchFacts))

    w.bridge.note({ part: 'head', side: 'right', eventId: '' })
    w.bridge.note('grab')
    w.bridge.note('drop')
    w.bridge.note('throw')
    w.bridge.note('crash')
    facts = touchFacts._load(w.wsA)
    assert.equal(facts.length, 1, 'id-less object and raw grab/drop/throw/crash never enter touchFacts')
    const rawCalls = w.bridge.innerCalls.filter(c => ['grab', 'drop', 'throw', 'crash'].includes(c[0]))
    assert.equal(rawCalls.length, 4, 'raw events still reach inner ledger as before')
    assert.ok(rawCalls.every(c => c[2].eventId === ''), 'raw events keep empty eventId')
    assert.equal(w.bridge.norm('grab').kind, 'raw')

    w.bridge.note('arm_l')
    facts = touchFacts._load(w.wsA)
    assert.equal(facts.length, 2)
    assert.equal(facts[1].part, 'arm')
    assert.equal(facts[1].side, 'left', 'legacy alias side survives string bridge')
    assert.match(w.host.life('role-a', '哪边？').touchFacts, /左手臂/)
  } finally {
    h.mod.setLifeBlocks(null)
  }
})

test('cross-role isolation, 30-minute TTL expiry without renewal, and reload keep persisted facts bounded to original time', async t => {
  const w = world(t), h = await sessionFixture(w)
  try {
    const t0 = w.clock.now
    w.role = 'role-a'
    w.bridge.note('palm')
    w.clock.now = t0 + MIN
    w.role = 'role-b'
    w.bridge.note('head')
    assert.equal(touchFacts.recent(w.wsA, { now: w.clock.now }).length, 1)
    assert.equal(touchFacts.recent(w.wsB, { now: w.clock.now }).length, 1)
    assert.equal(touchFacts._load(w.wsA)[0].part, 'palm')
    assert.equal(touchFacts._load(w.wsB)[0].part, 'head')
    assert.match(w.host.life('role-a', '摸摸').touchFacts, /手/)
    assert.doesNotMatch(w.host.life('role-a', '摸摸').touchFacts, /头/)
    assert.match(w.host.life('role-b', '摸摸').touchFacts, /头/)
    assert.doesNotMatch(w.host.life('role-b', '摸摸').touchFacts, /手/)

    w.clock.now = t0 + 10 * MIN
    await h.session.send('刚才碰了哪里？')
    assert.match(h.captured.at(-1)[0].content, /【最近被碰的地方/)
    delete require.cache[require.resolve('../src/main/companion/touchFacts')]
    const reloaded = require('../src/main/companion/touchFacts')
    const persisted = reloaded.recent(w.wsA, { now: w.clock.now })
    assert.equal(persisted.length, 1, 'reload still reads the persisted fact')
    assert.equal(persisted[0].part, 'palm')

    w.clock.now = t0 + 30 * MIN
    assert.equal(reloaded.block(w.wsA, { now: w.clock.now }), '', '30-minute TTL expires at original timestamp despite mentions')
    assert.equal(w.host.life('role-a', '还在吗？').touchFacts, undefined, 'expired facts do not reach production lifeBlocksNow')
    assert.equal(touchFacts.recent(w.wsB, { now: w.clock.now }).length, 1, 'role B recorded 1 minute later is still valid at this instant')
    w.clock.now = t0 + 31 * MIN
    assert.equal(w.host.life('role-b', '还在吗？').touchFacts, undefined, 'role B expires at its own original timestamp')
  } finally {
    h.mod.setLifeBlocks(null)
  }
})
