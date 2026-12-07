'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')
const vm = require('node:vm')
const { pathToFileURL } = require('node:url')
const root = path.join(__dirname, '..')
const goals = require('../src/main/companion/goals')
const dailyState = require('../src/main/companion/daily-state')
const self = require('../src/main/companion/self')
const userEvents = require('../src/main/companion/userEvents')
const touchFacts = require('../src/main/companion/touchFacts')
const continuity = require('../src/main/companion/continuityContext')
const sleepPolicy = require('../src/main/companion/sleepPolicy')
const imp = p => import(pathToFileURL(path.join(root, 'src/assistant/core', p)))

// Execute the production host callback, not a test-written replacement of it.
// Source override lets the same behavior replay against the saved red baseline.
function fixture () {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'life-scope-'))
  const now = new Date(2026, 10, 29, 14, 0).getTime() // Sunday exercises the weekly path.
  const cards = [
    { id: 'role-a', createdAt: now - 29 * 86400000 },
    { id: 'role-b', createdAt: now - 2 * 86400000 }
  ]
  const workspaces = Object.fromEntries(cards.map(c => [c.id, path.join(temp, c.id)]))
  for (const card of cards) {
    const ws = workspaces[card.id]
    goals.createGoals({ wsDir: ws }).add({ title: card.id + '-GOAL' })
    for (const kind of ['memory', 'study', 'dream']) {
      self.appendEvent(ws, { kind, text: card.id + '-WEEK-' + kind, at: now - 1000 })
    }
    userEvents.save(ws, { events: [{ id: card.id, kind: 'cook', stage: 'prepare',
      channel: 'desktop', raw: card.id + '-COOK', startedAt: now - 1000, stageAt: now - 1000 }] })
    touchFacts.noteFact(ws, { eventId: card.id, part: card.id === 'role-a' ? 'palm' : 'calf', side: 'left', ts: now - 1000 })
  }
  class FixedDate extends Date {
    constructor (...args) { super(...(args.length ? args : [now])) }
    static now () { return now }
  }
  let active = 'role-a'
  const desktopReads = []
  const sandbox = {
    Date: FixedDate,
    character: { get: id => cards.find(c => c.id === (id || active)) || cards.find(c => c.id === active), list: () => cards },
    dailyState, sleepPolicy, goalsMod: goals, userEvents, selfMod: self,
    curWsDir: workspaces[active],
    nudgeRec: { workspace: workspaces[active], sleepArmed: 1, sleepEvent: { at: now - 1000 } },
    inner: { recentVoices: () => [active + '-VOICE'] }, log: () => {},
    getDesktopAwareness: () => ({
      onUserText: text => desktopReads.push({ active, text }),
      block: ({ roleId }) => roleId + '-DESKTOP'
    }),
    require: id => id === '../assistant' ? { workspaceDirFor: role => workspaces[role] || '' }
      : id === './continuityContext' ? continuity
        : id === './touchFacts' ? touchFacts : (() => { throw new Error('unexpected import: ' + id) })()
  }
  const source = fs.readFileSync(process.env.LIFE_SCOPE_SOURCE || path.join(root, 'src/main/companion/index.js'), 'utf8')
  const helperStart = source.includes('function lifeScopeFor (') ? source.indexOf('function lifeScopeFor (') : source.indexOf('let goalsInst = null')
  const helperEnd = source.indexOf('\nfunction goalAdd', helperStart)
  const callbackStart = source.indexOf('function lifeBlocksNow (')
  const callbackEnd = source.indexOf('\nfunction attachLifeBlocks', callbackStart)
  assert.ok(helperStart >= 0 && helperEnd > helperStart && callbackStart >= 0 && callbackEnd > callbackStart)
  vm.createContext(sandbox)
  vm.runInContext(source.slice(helperStart, helperEnd) + '\n' + source.slice(callbackStart, callbackEnd) +
    '\nthis.life = lifeBlocksNow; this.goals = getGoals;', sandbox)
  return { temp, now, sandbox, desktopReads, workspaces,
    life: (...args) => sandbox.life(...args), goals: (...args) => sandbox.goals(...args),
    activate: role => {
      active = role
      sandbox.curWsDir = workspaces[role]
      sandbox.nudgeRec = { workspace: workspaces[role], sleepArmed: 1, sleepEvent: { at: now - 1000 } }
    },
    close: () => fs.rmSync(temp, { recursive: true, force: true }) }
}

async function sessionFixture (f) {
  const cfg = await imp('config.js')
  cfg.initDataDir(path.join(f.temp, 'core'))
  cfg.getConfig().provider = { type: 'mock', model: 'fixture' }
  cfg.getConfig().languageGuard = false
  const mod = await imp('core/session.js')
  mod.setLifeBlocks(f.life)
  const captured = []
  function create (id) {
    const session = new mod.Session({ id, name: id, persona: 'fixture', worldInfo: [] })
    session.provider.chat = async request => {
      captured.push({ roleId: id, messages: structuredClone(request.messages) })
      return { content: '已经接上话题。', toolCalls: [] }
    }
    return session
  }
  return { mod, captured, create }
}

test('production life callback → real Session provider: inactive B gets B days/goals/week, never A live state', async () => {
  const f = fixture(), h = await sessionFixture(f)
  try {
    await h.create('role-b').send('我们认识几天了，还记得自己的目标和这一周吗？')
    const system = h.captured[0].messages[0].content
    assert.match(system, /认识第 3 天/)
    assert.match(system, /role-b-GOAL/)
    assert.match(system, /role-b-WEEK-memory/)
    assert.doesNotMatch(system, /role-a-(GOAL|WEEK|VOICE|DESKTOP)|认识第 30 天|用户睡眠声明仍有效/)
    const blocks = f.life('role-b', '午饭')
    assert.match(blocks.userEvent, /role-b-COOK/)
    assert.doesNotMatch(blocks.userEvent, /role-a-COOK/)
    assert.equal(blocks.justsaid, undefined)
    assert.equal(blocks.desktopActivity, undefined)
    assert.equal(f.desktopReads.length, 0, 'an inactive Session must not correct the active desktop observer')
  } finally { h.mod.setLifeBlocks(null); f.close() }
})

test('A → B → A real provider requests follow exact role and keep active live-state compatibility', async () => {
  const f = fixture(), h = await sessionFixture(f)
  try {
    const sessions = { 'role-a': h.create('role-a'), 'role-b': h.create('role-b') }
    for (const role of ['role-a', 'role-b', 'role-a']) {
      f.activate(role)
      await sessions[role].send('今天还惦记着什么？')
      const system = h.captured.at(-1).messages[0].content
      const other = role === 'role-a' ? 'role-b' : 'role-a'
      assert.match(system, new RegExp(role + '-GOAL'))
      assert.match(system, new RegExp(role + '-WEEK-memory'))
      assert.match(system, new RegExp(role + '-VOICE'))
      assert.match(system, new RegExp(role + '-DESKTOP'))
      assert.match(system, /用户睡眠声明仍有效/)
      assert.doesNotMatch(system, new RegExp(other + '-(GOAL|WEEK|VOICE|DESKTOP)'))
    }
    assert.equal(f.desktopReads.length, 3)
    assert.match(f.life(undefined, '').goals, /role-a-GOAL/, 'omitted role retains active-role behavior')
  } finally { h.mod.setLifeBlocks(null); f.close() }
})

test('missing role rejects card fallback, including the real Session provider path', async () => {
  const f = fixture(), h = await sessionFixture(f)
  try {
    assert.equal(Object.keys(f.life('missing-id', '午饭')).length, 0)
    assert.equal(f.goals('missing-id'), null)
    await h.create('missing-id').send('我们认识多久了？')
    assert.doesNotMatch(h.captured[0].messages[0].content, /role-[ab]-(GOAL|WEEK|VOICE|DESKTOP)|你们认识第|用户睡眠声明仍有效/)
    assert.equal(f.desktopReads.length, 0)
  } finally { h.mod.setLifeBlocks(null); f.close() }
})

test('active card with stale workspace cannot borrow desktop, speech mirror or sleep singleton', () => {
  const f = fixture()
  try {
    f.sandbox.curWsDir = f.workspaces['role-b']
    const blocks = f.life('role-a', '午饭')
    assert.match(blocks.goals, /role-a-GOAL/)
    assert.match(blocks.week, /role-a-WEEK/)
    assert.equal(blocks.userPresence, undefined)
    assert.equal(blocks.justsaid, undefined)
    assert.equal(blocks.desktopActivity, undefined)
    assert.equal(f.desktopReads.length, 0)
    f.sandbox.curWsDir = f.workspaces['role-a']
    f.sandbox.nudgeRec.workspace = f.workspaces['role-b']
    assert.equal(f.life('role-a', '').userPresence, undefined, 'sleep declaration needs its own matching workspace')
  } finally { f.close() }
})

test('goal instances bind explicit workspace; interleaved reads and updates never select current role implicitly', () => {
  const f = fixture()
  try {
    const a = f.goals('role-a'), b = f.goals('role-b')
    assert.notEqual(a, b)
    assert.equal(b.add({ title: 'role-b-SECOND' }).ok, true)
    f.activate('role-b')
    assert.equal(f.goals('role-a'), a)
    f.activate('role-a')
    assert.equal(f.goals('role-b'), b)
    assert.match(f.life('role-b', '').goals, /role-b-SECOND/)
    assert.doesNotMatch(f.life('role-a', '').goals, /role-b-SECOND/)
    assert.equal(goals.createGoals({ wsDir: f.workspaces['role-a'] }).listRaw().length, 1)
    assert.equal(goals.createGoals({ wsDir: f.workspaces['role-b'] }).listRaw().length, 2)
  } finally { f.close() }
})
