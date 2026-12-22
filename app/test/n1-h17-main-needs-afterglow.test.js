'use strict'
/**
 * H1.7-main-needs-afterglow: the same effective needs.deflated afterglow already
 * consumed by afterglow/chatter must reach both direct-chat prompt paths without
 * writing the ledger or changing the stable prefix.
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
const ctxBudget = require('../src/main/companion/context')
const companionRequire = createRequire(path.join(APP, 'src/main/companion/index.js'))
const imp = p => import(pathToFileURL(path.join(APP, 'src/assistant/core', p)).href)
const DAY = 24 * 60 * 60 * 1000
const FADE_TO_WEAK_EDGE = 700000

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
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ryza-h17-main-afterglow-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const now = Date.now()
  const w = {
    root,
    now,
    clock: { now },
    wsA: path.join(root, 'ws-a'),
    wsB: path.join(root, 'ws-b')
  }
  fs.mkdirSync(w.wsA, { recursive: true })
  fs.mkdirSync(w.wsB, { recursive: true })
  w.needsFileA = path.join(w.wsA, 'needs-state.json')
  w.needsFileB = path.join(w.wsB, 'needs-state.json')
  w.writeNeeds = (wsFile, state) => fs.writeFileSync(wsFile, JSON.stringify(state), 'utf8')
  w.writeSelf = (wsDir, state) => {
    const file = path.join(wsDir, 'self', 'state.json')
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, JSON.stringify(state), 'utf8')
    return file
  }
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

function bubbleSystemPrompt (f, text = '你回来啦。') {
  const src = fs.readFileSync(path.join(APP, 'src/main/companion/index.js'), 'utf8')
  const start = src.indexOf('function systemPrompt (')
  const end = src.indexOf('\n}', start) + 2
  assert.ok(start >= 0 && end > start)
  const config = {
    styleOn: false,
    desktopAwarenessOn: true,
    visionOn: false,
    replyLang: 'zh',
    pcProfileOn: false,
    healthOn: false,
    diagContext: false
  }
  const role = { id: 'role-a', persona: 'FIXTURE-PERSONA', worldBook: [] }
  const sandbox = {
    cfg: () => config,
    memory: { summaryText: () => '' },
    dailyState: { block: () => '', daysTogether: () => 0 },
    getGoals: () => null,
    lifeBlocksNow: f.host.life,
    echoBlockOf: () => '',
    voiceprint: { block: () => '' },
    duePlanBlock: () => '',
    inner: { promptBlockFor: () => '', recentVoices: () => [], observesToday: () => [] },
    stylePool: [],
    userProfileText: () => '',
    watchSt: null,
    studyWatch: null,
    ledgerSummary: () => '',
    dayflow: { nowBlockOf: () => '', flowBlockOf: () => '' },
    senses: { blockOf: () => '' },
    selfImage: { blockOf: () => '', petActivity: () => ({}) },
    ctxBudget,
    SYSTEM_BUDGET: 40000,
    canSeeScreen: () => false,
    require: id => id === '../../shared/speech' ? require('../src/shared/speech') : (() => { throw new Error('unused ' + id) })(),
    log: () => {}
  }
  vm.createContext(sandbox)
  vm.runInContext(src.slice(start, end), sandbox)
  return sandbox.systemPrompt(role, text)
}

test('real needs owner → production lifeBlocksNow → real Session.send exposes strong/weak residual; rest clears it; stable prefix unchanged', async t => {
  const w = world(t), h = await sessionFixture(w)
  try {
    const base = { bodily: 'FIXTURE-BODILY' }
    const neutralDigest = (h.session.buildSystem('你回来啦。', base, { layout: 'stable-prefix' }), { ...h.session._lastPromptDigest })
    assert.equal(w.host.life('role-a', '你回来啦。').moodWarmth, undefined, 'neutral needs + neutral self has zero mood block')
    await h.session.send('你回来啦。')
    assert.doesNotMatch(h.captured.at(-1)[0].content, /扫兴|快散了/)

    w.writeNeeds(w.needsFileA, { t: w.now, curiosity: 20, share: 10, boredom: 15, deflated: 55 })
    const strong = w.host.life('role-a', '你回来啦。')
    const strongText = needs.moodBlockOf(needs.gainOf(needs.loadState(w.wsA, w.now), w.now, {}))
    assert.match(strongText, /有点扫兴，那股劲还没缓过来/)
    assert.equal(strong.moodWarmth, strongText, 'main chat reuses the owner wording and effective decay')
    await h.session.send('你回来啦。')
    assert.ok(h.captured.at(-1)[0].content.includes(strongText), 'actual Session provider request carries the strong afterglow')
    const strongDigest = { ...h.session._lastPromptDigest }
    assert.equal(strongDigest.stablePrefixHash, neutralDigest.stablePrefixHash)
    assert.equal(strongDigest.stablePolicyHash, neutralDigest.stablePolicyHash)

    w.clock.now = w.now + FADE_TO_WEAK_EDGE
    const weak = w.host.life('role-a', '你回来啦。')
    assert.match(weak.moodWarmth, /刚才那点扫兴快散了/)
    assert.doesNotMatch(weak.moodWarmth, /那股劲还没缓过来/)
    await h.session.send('你回来啦。')
    assert.match(h.captured.at(-1)[0].content, /刚才那点扫兴快散了/)

    w.clock.now = w.now + FADE_TO_WEAK_EDGE + 1
    assert.equal(w.host.life('role-a', '你回来啦。').moodWarmth, undefined, 'effective deflated below 20 disappears')
    await h.session.send('你回来啦。')
    assert.doesNotMatch(h.captured.at(-1)[0].content, /扫兴|快散了/)

    w.clock.now = w.now
    const owner = needs.create({ wsDir: () => w.wsA, now: () => w.clock.now, log: () => {} })
    const rested = owner.rest()
    assert.equal(rested.ok, true)
    assert.equal(JSON.parse(fs.readFileSync(w.needsFileA, 'utf8')).deflated, 0)
    assert.equal(w.host.life('role-a', '你回来啦。').moodWarmth, undefined, 'real rest() clears the direct-chat afterglow')
  } finally {
    h.mod.setLifeBlocks(null)
  }
})

test('workspace isolation, existing self mood preservation, malformed/missing ledgers and pure read-only behavior', t => {
  const w = world(t)
  const selfState = { mood: 0.2, moodAt: w.now, annoyed: 0.65, annoyedAt: w.now, displeasure: 0, cold: 0, quiet: 0 }
  w.writeSelf(w.wsA, selfState)
  w.writeNeeds(w.needsFileA, { t: w.now, curiosity: 20, share: 10, boredom: 15, deflated: 55 })
  w.writeNeeds(w.needsFileB, { t: w.now, curiosity: 20, share: 10, boredom: 15, deflated: 0 })
  const rawA = fs.readFileSync(w.needsFileA, 'utf8')
  const mtimeA = fs.statSync(w.needsFileA).mtimeMs
  const a = w.host.life('role-a', '接着聊吧。')
  const selfBlock = self.chatMoodBlock(w.wsA)
  assert.match(selfBlock, /心情还有点低/)
  assert.match(a.moodWarmth, /有点扫兴，那股劲还没缓过来/)
  assert.ok(a.moodWarmth.endsWith('\n' + selfBlock), 'needs afterglow leads and existing self projection remains intact')
  assert.equal(w.host.life('role-b', '接着聊吧。').moodWarmth, undefined, 'role A deflated never leaks to role B')
  w.writeNeeds(w.needsFileB, { t: w.now, curiosity: 20, share: 10, boredom: 15, deflated: 25 })
  assert.match(w.host.life('role-b', '接着聊吧。').moodWarmth, /刚才那点扫兴快散了/)
  assert.ok(w.host.life('role-a', '接着聊吧。').moodWarmth.includes(selfBlock), 'A keeps its own combination after reading B')
  assert.equal(fs.readFileSync(w.needsFileA, 'utf8'), rawA)
  assert.equal(fs.statSync(w.needsFileA).mtimeMs, mtimeA, 'projection never advances or rewrites the ledger')
  fs.writeFileSync(w.needsFileB, '{bad json', 'utf8')
  assert.equal(w.host.life('role-b', '接着聊吧。').moodWarmth, undefined)
  assert.equal(fs.readFileSync(w.needsFileB, 'utf8'), '{bad json')
  fs.rmSync(w.needsFileA)
  const missing = w.host.life('role-a', '接着聊吧。')
  assert.match(missing.moodWarmth, /心情还有点低/, 'missing needs ledger still preserves self projection')
  assert.doesNotMatch(missing.moodWarmth, /扫兴/)
  assert.equal(fs.existsSync(w.needsFileA), false, 'missing needs ledger is not created by reading')
})

test('real companion bubble systemPrompt consumes the same life.moodWarmth for strong/weak residual and stays empty when neutral/expired', t => {
  const w = world(t)
  const neutral = bubbleSystemPrompt(w)
  assert.match(neutral, /FIXTURE-PERSONA/)
  assert.doesNotMatch(neutral, /有点扫兴|快散了|此刻的情绪余温/)

  w.writeNeeds(w.needsFileA, { t: w.now, curiosity: 20, share: 10, boredom: 15, deflated: 55 })
  const strong = w.host.life('role-a', '你回来啦。').moodWarmth
  assert.match(strong, /有点扫兴，那股劲还没缓过来/)
  const strongPrompt = bubbleSystemPrompt(w)
  assert.ok(strongPrompt.includes(strong), 'bubble prompt carries the same dynamic moodWarmth as production lifeBlocksNow')

  w.clock.now = w.now + FADE_TO_WEAK_EDGE
  const weak = w.host.life('role-a', '你回来啦。').moodWarmth
  assert.match(weak, /刚才那点扫兴快散了/)
  assert.ok(bubbleSystemPrompt(w).includes(weak))

  w.clock.now = w.now + FADE_TO_WEAK_EDGE + 1
  const expired = bubbleSystemPrompt(w)
  assert.doesNotMatch(expired, /有点扫兴|快散了|此刻的情绪余温/)
})
