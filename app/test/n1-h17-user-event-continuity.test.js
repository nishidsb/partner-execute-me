'use strict'
/**
 * H1.7-user-event-continuity: the real userEvents ledger projection produced by
 * lifeBlocksNow must reach the only live direct-chat path, Session.buildSystem.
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
const userEvents = require('../src/main/companion/userEvents')
const companionRequire = createRequire(path.join(APP, 'src/main/companion/index.js'))
const imp = p => import(pathToFileURL(path.join(APP, 'src/assistant/core', p)).href)
const DAY = 24 * 60 * 60 * 1000
const MIN = 60 * 1000

function productionHost (w) {
  const cards = [
    { id: 'role-a', createdAt: w.now - 29 * DAY },
    { id: 'role-b', createdAt: w.now - 3 * DAY }
  ]
  const workspaces = { 'role-a': w.wsA, 'role-b': w.wsB }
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
    userEvents,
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
      ? { workspaceDirFor: role => workspaces[role] || '' }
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

function world (t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ryza-h17-userevent-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const now = 1000 * MIN
  const w = { root, now, clock: { now }, wsA: path.join(root, 'ws-a'), wsB: path.join(root, 'ws-b') }
  fs.mkdirSync(w.wsA, { recursive: true })
  fs.mkdirSync(w.wsB, { recursive: true })
  w.host = productionHost(w)
  return w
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
    return { content: '已经接上话题。', toolCalls: [] }
  }
  return { mod, session, captured }
}

test('real userEvents start/return → production lifeBlocksNow → real Session.send actual provider system carries phase and not-complete facts', async t => {
  const w = world(t), h = await sessionFixture(w)
  try {
    const base = { bodily: 'FIXTURE-BODILY' }
    const neutralDigest = (h.session.buildSystem('我回来了。', base, { layout: 'stable-prefix' }), { ...h.session._lastPromptDigest })
    assert.equal(w.host.life('role-a', '我回来了。').userEvent, undefined, 'no event produces no block')
    assert.ok(userEvents.noteUserWords(w.wsA, '我去煮饭，等下回来。', { channel: 'desktop', now: w.now }).handled)
    w.clock.now = w.now + 180000
    assert.ok(userEvents.noteUserWords(w.wsA, '我回来了。', { channel: 'desktop', now: w.clock.now }).handled)
    const life = w.host.life('role-a', '我回来了。')
    assert.match(life.userEvent, /【他正在做的事/)
    assert.match(life.userEvent, /目前阶段：还在准备/)
    assert.match(life.userEvent, /他刚说「回来了」/)
    assert.match(life.userEvent, /不等于这件事完成了/)
    await h.session.send('我回来了。')
    const system = h.captured.at(-1)[0].content
    assert.ok(system.includes(life.userEvent), 'actual provider system carries the exact production userEvent block')
    assert.match(system, /已经 3 分钟/)
    const digest = { ...h.session._lastPromptDigest }
    assert.equal(digest.stablePrefixHash, neutralDigest.stablePrefixHash)
    assert.equal(digest.stablePolicyHash, neutralDigest.stablePolicyHash)
  } finally {
    h.mod.setLifeBlocks(null)
  }
})

test('explicit done stays done; cancelled past fresh window disappears; other role/corrupt ledger/read-only boundaries hold', async t => {
  const w = world(t), h = await sessionFixture(w)
  try {
    userEvents.noteUserWords(w.wsA, '我去煮饭，等下回来。', { channel: 'desktop', now: w.now })
    userEvents.noteUserWords(w.wsA, '吃完了。', { channel: 'desktop', now: w.now + 30 * MIN })
    w.clock.now = w.now + 35 * MIN
    const done = w.host.life('role-a', '吃完了。')
    assert.match(done.userEvent, /确认的事实/)
    assert.match(done.userEvent, /别再问他做没做\/吃没吃/)
    assert.doesNotMatch(done.userEvent, /目前阶段：还在准备/)
    await h.session.send('吃完了。')
    assert.ok(h.captured.at(-1)[0].content.includes(done.userEvent))
    assert.equal(w.host.life('role-b', '吃完了。').userEvent, undefined, 'role A event never leaks to role B')

    const ledger = path.join(w.wsA, 'user-events.json')
    const raw = fs.readFileSync(ledger, 'utf8')
    const mtime = fs.statSync(ledger).mtimeMs
    assert.ok(w.host.life('role-a', '吃完了。').userEvent)
    assert.equal(fs.readFileSync(ledger, 'utf8'), raw)
    assert.equal(fs.statSync(ledger).mtimeMs, mtime, 'projection does not rewrite the ledger')

    userEvents.noteUserWords(w.wsA, '我去煮饭，等下回来。', { channel: 'desktop', now: w.now + 40 * MIN })
    userEvents.noteUserWords(w.wsA, '算了不做了。', { channel: 'desktop', now: w.now + 50 * MIN })
    w.clock.now = w.now + 50 * MIN + 12 * MIN
    const cancelled = w.host.life('role-a', '算了不做了。')
    assert.match(cancelled.userEvent, /取消了/)
    w.clock.now = w.now + 50 * MIN + userEvents.CONCLUDE_FRESH_MS + 1
    assert.equal(w.host.life('role-a', '算了不做了。').userEvent, undefined, 'old concluded events expire without placeholder')

    fs.writeFileSync(ledger, '{broken json', 'utf8')
    assert.equal(w.host.life('role-a', '接着聊吧。').userEvent, undefined)
    assert.equal(fs.readFileSync(ledger, 'utf8'), '{broken json', 'corrupt ledger stays untouched')
    await h.session.send('接着聊吧。')
    assert.doesNotMatch(h.captured.at(-1)[0].content, /【他正在做的事/)
  } finally {
    h.mod.setLifeBlocks(null)
  }
})

test('userEvent coexists dynamically with rc.50 needs and rc.51 shared low-mood blocks without touching stable prefix', async t => {
  const w = world(t), h = await sessionFixture(w)
  try {
    w.clock.now = w.now
    userEvents.noteUserWords(w.wsA, '我去煮饭，等下回来。', { channel: 'desktop', now: w.now })
    const selfFile = path.join(w.wsA, 'self', 'state.json')
    fs.mkdirSync(path.dirname(selfFile), { recursive: true })
    fs.writeFileSync(selfFile, JSON.stringify({ mood: 0.4, moodAt: w.now, annoyed: 0, cold: 0, quiet: 0 }), 'utf8')
    fs.writeFileSync(path.join(w.wsA, 'needs-state.json'), JSON.stringify({ t: w.now, curiosity: 20, share: 10, boredom: 15, deflated: 55 }), 'utf8')
    const life = w.host.life('role-a', '我回来了。')
    assert.ok(life.userEvent && life.moodWarmth)
    const withAll = h.session.buildSystem('我回来了。', life, { layout: 'stable-prefix' })
    const withAllDigest = { ...h.session._lastPromptDigest }
    const base = h.session.buildSystem('我回来了。', { bodily: life.bodily }, { layout: 'stable-prefix' })
    const baseDigest = { ...h.session._lastPromptDigest }
    assert.ok(withAll.includes(life.userEvent))
    assert.ok(withAll.includes(life.moodWarmth))
    assert.ok(!base.includes(life.userEvent))
    assert.equal(withAllDigest.stablePrefixHash, baseDigest.stablePrefixHash)
    assert.equal(withAllDigest.stablePolicyHash, baseDigest.stablePolicyHash)
  } finally {
    h.mod.setLifeBlocks(null)
  }
})
