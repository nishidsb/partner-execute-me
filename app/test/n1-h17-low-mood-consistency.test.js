'use strict'
/**
 * H1.7-low-mood-consistency: direct chat must see the same mild low-mood range
 * (0.35 <= effective self.mood < 0.45) already projected by needs.lowMoodBlockOf
 * for proactive expression, without changing the established <0.35 wording.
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
const needs = require('../src/main/companion/needs')
const self = require('../src/main/companion/self')
const companionRequire = createRequire(path.join(APP, 'src/main/companion/index.js'))
const imp = p => import(pathToFileURL(path.join(APP, 'src/assistant/core', p)).href)
const DAY = 24 * 60 * 60 * 1000
const MILD_LOW = '心情有点低，比平时安静。语气里带一点点提不太起来的劲儿，但平常该说的照说'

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
    userEvents: companionRequire('./userEvents'),
    selfMod: self,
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
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ryza-h17-low-mood-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const now = Date.now()
  const w = { root, now, clock: { now }, wsA: path.join(root, 'ws-a'), wsB: path.join(root, 'ws-b') }
  fs.mkdirSync(w.wsA, { recursive: true })
  fs.mkdirSync(w.wsB, { recursive: true })
  w.writeSelf = (ws, state) => {
    const file = path.join(ws, 'self', 'state.json')
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, JSON.stringify(state), 'utf8')
    return file
  }
  w.host = productionHost(w)
  return w
}

function productionChatterMood (w, needsText = '') {
  const src = fs.readFileSync(path.join(APP, 'src/main/companion/index.js'), 'utf8')
  const start = src.indexOf('    mood: () => {')
  const end = src.indexOf('\n    // 0.74.0', start)
  assert.ok(start >= 0 && end > start, 'production chatter deps.mood callback extracted')
  const expr = src.slice(start, end).trim().replace(/^mood:\s*/, '').replace(/,$/, '')
  const sandbox = {
    getNeeds: () => ({ moodBlock: () => needsText }),
    selfMod: { chatMoodBlock: ws => self.chatMoodBlock(ws), getState: ws => self.getState(ws) },
    curWsDir: w.wsA,
    require: id => id === './needs' ? needs : (() => { throw new Error('unused ' + id) })(),
    log: () => {}
  }
  vm.createContext(sandbox)
  vm.runInContext('this.mood = (' + expr + ')', sandbox)
  return sandbox.mood()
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

test('real self 0.40 → production lifeBlocksNow → real Session.send carries the same mild low-mood wording as needs.lowMoodBlockOf; stable prefix unchanged', async t => {
  const w = world(t), h = await sessionFixture(w)
  try {
    const base = { bodily: 'FIXTURE-BODILY' }
    const neutralDigest = (h.session.buildSystem('接着聊吧。', base, { layout: 'stable-prefix' }), { ...h.session._lastPromptDigest })
    w.writeSelf(w.wsA, { mood: 0.4, moodAt: w.now, annoyed: 0, cold: 0, quiet: 0 })
    const mild = needs.lowMoodBlockOf(0.4)
    assert.ok(mild.includes(MILD_LOW))
    const life = w.host.life('role-a', '接着聊吧。')
    assert.match(life.moodWarmth, new RegExp(MILD_LOW))
    assert.doesNotMatch(life.moodWarmth, /心情还有点低/)
    await h.session.send('接着聊吧。')
    assert.ok(h.captured.at(-1)[0].content.includes(life.moodWarmth), 'actual provider request carries the dynamic mild low-mood block')
    const digest = { ...h.session._lastPromptDigest }
    assert.equal(digest.stablePrefixHash, neutralDigest.stablePrefixHash)
    assert.equal(digest.stablePolicyHash, neutralDigest.stablePolicyHash)
  } finally {
    h.mod.setLifeBlocks(null)
  }
})

test('threshold/recovery boundaries: 0.45 and recovered>=0.45 empty; 0.449/0.35 mild; <0.35 keeps legacy strong wording once; other shades/roles/read-only preserved', t => {
  const w = world(t)
  const fileA = w.writeSelf(w.wsA, { mood: 0.45, moodAt: w.now, annoyed: 0, cold: 0, quiet: 0 })
  w.writeSelf(w.wsB, { mood: 0.5, moodAt: w.now })
  assert.equal(w.host.life('role-a', '接着聊吧。').moodWarmth, undefined, '0.45 is outside both low-mood projections')
  w.writeSelf(w.wsA, { mood: 0.449, moodAt: w.now, annoyed: 0, cold: 0, quiet: 0 })
  assert.match(w.host.life('role-a', '接着聊吧。').moodWarmth, new RegExp(MILD_LOW))
  w.writeSelf(w.wsA, { mood: 0.35, moodAt: w.now, annoyed: 0, cold: 0, quiet: 0 })
  assert.match(w.host.life('role-a', '接着聊吧。').moodWarmth, new RegExp(MILD_LOW), 'inclusive lower boundary matches needs.lowMoodBlockOf')
  w.writeSelf(w.wsA, { mood: 0.349, moodAt: w.now, annoyed: 0, cold: 0, quiet: 0 })
  const strong = w.host.life('role-a', '接着聊吧。').moodWarmth
  assert.match(strong, /心情还有点低，语气可以沉一点，不用硬撑精神/)
  assert.equal(strong.split(MILD_LOW).length - 1, 0, 'legacy strong wording is not duplicated by mild wording')

  w.writeSelf(w.wsA, { mood: 0.4, moodAt: w.now, annoyed: 0.65, annoyedAt: w.now, cold: 0, quiet: 0 })
  const both = w.host.life('role-a', '接着聊吧。').moodWarmth
  assert.ok(both.includes('烦') && both.includes(MILD_LOW))
  assert.ok(both.indexOf('烦') < both.indexOf(MILD_LOW), 'existing shade priority is preserved')
  assert.equal(w.host.life('role-b', '接着聊吧。').moodWarmth, undefined, 'role A mood never leaks to role B')

  w.writeSelf(w.wsA, { mood: 0.44, moodAt: w.now - 60 * 60 * 1000, annoyed: 0, cold: 0, quiet: 0 })
  assert.ok(self.moodAfter(0.44, 1) >= 0.45)
  assert.equal(w.host.life('role-a', '接着聊吧。').moodWarmth, undefined, 'existing pure recovery crosses out of mild range')

  const state = { mood: 0.4, moodAt: w.now, annoyed: 0, cold: 0, quiet: 0 }
  const file = w.writeSelf(w.wsA, state)
  const raw = fs.readFileSync(file, 'utf8')
  const mtime = fs.statSync(file).mtimeMs
  assert.match(w.host.life('role-a', '接着聊吧。').moodWarmth, new RegExp(MILD_LOW))
  assert.equal(fs.readFileSync(file, 'utf8'), raw)
  assert.equal(fs.statSync(file).mtimeMs, mtime, 'projection is read-only')
})

test('mild low mood coexists with rc.50 needs afterglow in stable order and keeps block bounded', t => {
  const w = world(t)
  w.writeSelf(w.wsA, { mood: 0.4, moodAt: w.now, annoyed: 0, cold: 0, quiet: 0 })
  fs.writeFileSync(path.join(w.wsA, 'needs-state.json'), JSON.stringify({ t: w.now, curiosity: 20, share: 10, boredom: 15, deflated: 55 }), 'utf8')
  const life = w.host.life('role-a', '接着聊吧。')
  assert.match(life.moodWarmth, /有点扫兴，那股劲还没缓过来/)
  assert.ok(life.moodWarmth.endsWith('\n' + self.chatMoodBlock(w.wsA)))
  assert.ok(life.moodWarmth.includes(MILD_LOW))
  assert.ok(self.chatMoodBlock(w.wsA).length < 180, 'single self block remains bounded')
})

test('live chatter deps.mood uses the exact same needs+self chatMoodBlock projection for low mood, annoyed, cold/quiet and recent soothing', t => {
  const w = world(t)
  const cases = [
    { mood: 0.44, moodAt: w.now, annoyed: 0, cold: 0, quiet: 0 },
    { mood: 0.32, moodAt: w.now, annoyed: 0, cold: 0, quiet: 0 },
    { mood: 0.2, moodAt: w.now, annoyed: 0, cold: 0, quiet: 0 },
    { mood: 0.5, moodAt: w.now, annoyed: 0.65, annoyedAt: w.now, cold: 0, quiet: 0 },
    { mood: 0.5, moodAt: w.now, cold: 0.5, quiet: 0.5 },
    { mood: 0.7, moodAt: w.now, touchLog: [{ a: 'pet', t: w.now - 2000 }, { a: 'pet', t: w.now - 1000 }] }
  ]
  for (const state of cases) {
    w.writeSelf(w.wsA, state)
    const selfBlock = self.chatMoodBlock(w.wsA)
    assert.ok(selfBlock, 'fixture produces a self mood projection for ' + JSON.stringify(state))
    assert.equal(productionChatterMood(w, ''), selfBlock, 'chatter without needs uses identical self projection')
  }

  w.writeSelf(w.wsA, { mood: 0.4, moodAt: w.now, annoyed: 0.65, annoyedAt: w.now, cold: 0, quiet: 0 })
  fs.writeFileSync(path.join(w.wsA, 'needs-state.json'), JSON.stringify({ t: w.now, curiosity: 20, share: 10, boredom: 15, deflated: 55 }), 'utf8')
  const needsBlock = needs.moodBlockOf(needs.gainOf(needs.loadState(w.wsA, w.now), w.now, {}))
  const selfBlock = self.chatMoodBlock(w.wsA)
  assert.ok(needsBlock && selfBlock)
  assert.equal(productionChatterMood(w, needsBlock), needsBlock + '\n' + selfBlock, 'chatter keeps needs first then the shared self projection')
  assert.equal(productionChatterMood(w, needsBlock), w.host.life('role-a', '接着聊吧。').moodWarmth, 'live chatter and direct chat receive byte-identical mood projection')
})
