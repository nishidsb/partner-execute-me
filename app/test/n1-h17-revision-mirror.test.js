'use strict'
/**
 * H1.7-revision-mirror: the live justsaid mirror must project effective memory
 * revisions, while raw recentVoices events and repeat gates keep their source.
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
let userData = os.tmpdir()
const electronPath = require.resolve('electron')
require.cache[electronPath] = { id: electronPath, filename: electronPath, loaded: true, exports: { app: { getPath: () => userData } } }
const character = require('../src/main/companion/character')
const originalBase = character.base
const inner = require('../src/main/companion/inner')
const companionMemory = require('../src/main/companion/memory')
const self = require('../src/main/companion/self')
const companionRequire = createRequire(path.join(APP, 'src/main/companion/index.js'))
const imp = p => import(pathToFileURL(path.join(APP, 'src/assistant/core', p)).href)
const DAY = 24 * 60 * 60 * 1000
const OLD = '记住了，你喜欢红茶。'
const NEW = '好的，改喝绿茶吧。'
const OTHER = '今晚早点睡。'

function productionHost (w) {
  const cards = [
    { id: 'role-a', createdAt: w.now - 29 * DAY },
    { id: 'role-b', createdAt: w.now - 3 * DAY }
  ]
  let activeId = 'role-a'
  const workspaces = { 'role-a': w.wsA, 'role-b': w.wsB }
  const sandbox = {
    character: { get: id => cards.find(c => c.id === (id || activeId)) || cards[0], list: () => cards },
    dailyState: companionRequire('./daily-state'),
    sleepPolicy: companionRequire('./sleepPolicy'),
    goalsMod: companionRequire('./goals'),
    userEvents: companionRequire('./userEvents'),
    selfMod: self,
    memory: companionMemory,
    inner,
    curWsDir: w.wsA,
    nudgeRec: null,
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
  return { life: (...args) => sandbox.life(...args), sandbox, setActive: id => { activeId = id } }
}

async function world (t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ryza-h17-revision-mirror-'))
  userData = root
  character.base = () => path.join(root, 'companion')
  t.after(() => {
    inner.setContext({ wsDir: '', roleId: '' })
    character.base = originalBase
    fs.rmSync(root, { recursive: true, force: true })
  })
  const wsA = path.join(root, 'assistant', 'workspaces', 'role-a')
  const wsB = path.join(root, 'assistant', 'workspaces', 'role-b')
  fs.mkdirSync(wsA, { recursive: true })
  fs.mkdirSync(wsB, { recursive: true })
  const cfg = await imp('config.js')
  cfg.initDataDir(path.join(root, 'assistant'))
  cfg.getConfig().provider = { type: 'mock', model: 'fixture' }
  cfg.getConfig().languageGuard = false
  const { memory } = await imp('memory/memoryStore.js')
  const w = { root, wsA, wsB, memory, now: Date.now(), clock: { now: Date.now() } }
  w.host = productionHost(w)
  return w
}

async function sessionFixture (f) {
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

test('real memory revision → production lifeBlocksNow → real Session.send: old reply removed from justsaid, unrelated/new replies kept, raw mirror and disk keep source', async t => {
  const w = await world(t), h = await sessionFixture(w)
  try {
    w.memory.add('role-a', '用户喜欢红茶', { cat: 'preference' })
    inner.setContext({ wsDir: w.wsA, roleId: 'role-a', feedback: 'off', log: () => {}, llmCfg: null })
    inner.noteReply(OLD)
    inner.noteReply(OTHER)
    w.memory.observeUser('role-a', '我不再喜欢红茶，现在喜欢绿茶', { source: 'user:desktop' })
    inner.noteReply(NEW)
    const raw = inner.recentVoices(10, 30 * 60 * 1000)
    assert.ok(raw.includes(OLD), 'raw recentVoices keeps superseded text for hard repeat gates')
    const life = w.host.life('role-a', '那我现在喜欢喝什么？')
    assert.ok(life.justsaid.includes(NEW))
    assert.ok(life.justsaid.includes(OTHER))
    assert.ok(!life.justsaid.includes(OLD), 'justsaid drops the superseded old reply')
    await h.session.send('那我现在喜欢喝什么？')
    const system = h.captured.at(-1)[0].content
    assert.ok(system.includes(life.justsaid))
    assert.ok(!system.includes('记住了，你喜欢红茶。'))
    const day = self.dateStr(Date.now())
    const events = self.readEvents(w.wsA, day)
    assert.ok(events.some(e => e.kind === 'reply' && e.text === OLD), 'original reply event stays on disk')
  } finally {
    h.mod.setLifeBlocks(null)
  }
})

test('no revision keeps original mirror; revision in role A never filters role B; projection failure omits mirror instead of leaking raw', async t => {
  const w = await world(t)
  inner.setContext({ wsDir: w.wsA, roleId: 'role-a', feedback: 'off', log: () => {}, llmCfg: null })
  inner.noteReply('没有修订时这句照常保留。')
  assert.match(w.host.life('role-a', '聊聊吧').justsaid, /没有修订时这句照常保留/)

  w.memory.add('role-a', '用户喜欢红茶', { cat: 'preference' })
  w.memory.observeUser('role-a', '我不再喜欢红茶，现在喜欢绿茶', { source: 'user:desktop' })
  w.memory.add('role-b', '用户喜欢花草', { cat: 'preference' })
  inner.setContext({ wsDir: w.wsB, roleId: 'role-b', feedback: 'off', log: () => {}, llmCfg: null })
  inner.noteReply('B 的红茶偏好回复仍保留。')
  assert.ok(inner.recentVoices(10, 30 * 60 * 1000).includes('B 的红茶偏好回复仍保留。'))
  assert.equal(companionMemory.projectText('role-b', 'B 的红茶偏好回复仍保留。'), 'B 的红茶偏好回复仍保留。')
  w.host.setActive('role-b')
  w.host.sandbox.curWsDir = w.wsB
  const b = w.host.life('role-b', '聊聊吧')
  assert.match(b.justsaid, /B 的红茶偏好回复仍保留/)
  w.host.setActive('role-a')
  w.host.sandbox.curWsDir = w.wsA

  inner.setContext({ wsDir: w.wsA, roleId: 'role-a', feedback: 'off', log: () => {}, llmCfg: null })
  inner.noteReply('投影故障时也不能退回旧原文。')
  const original = companionMemory.projectText
  companionMemory.projectText = () => { throw new Error('fixture projection unavailable') }
  try {
    const broken = w.host.life('role-a', '聊聊吧')
    assert.equal(broken.justsaid, undefined, 'projection failure omits the whole mirror')
  } finally {
    companionMemory.projectText = original
  }
  assert.match(w.host.life('role-a', '聊聊吧').justsaid, /投影故障时也不能退回旧原文/)
})

test('reloaded inner/production callback still filters by persisted revision without deleting raw history', async t => {
  const w = await world(t)
  w.memory.add('role-a', '用户喜欢红茶', { cat: 'preference' })
  inner.setContext({ wsDir: w.wsA, roleId: 'role-a', feedback: 'off', log: () => {}, llmCfg: null })
  inner.noteReply(OLD)
  w.memory.observeUser('role-a', '我不再喜欢红茶，现在喜欢绿茶', { source: 'user:desktop' })
  inner.noteReply(NEW)
  const freshHost = productionHost(w)
  const life = freshHost.life('role-a', '喝点什么？')
  assert.ok(life.justsaid.includes(NEW))
  assert.ok(!life.justsaid.includes(OLD))
  assert.ok(inner.recentVoices(10, 30 * 60 * 1000).includes(OLD))
})
