'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const vm = require('node:vm')
const { pathToFileURL } = require('node:url')
const root = path.join(__dirname, '..')
const goals = require('../src/main/companion/goals')
const imp = p => import(pathToFileURL(path.join(root, 'src/assistant/core', p)))
const pause = () => { let resolve; const promise = new Promise(r => { resolve = r }); return { promise, resolve } }
let moduleSeq = 0

async function fixture () {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'goal-scope-'))
  const cards = [{ id: 'role-a' }, { id: 'role-b' }]
  const workspaces = Object.fromEntries(cards.map(c => [c.id, path.join(temp, c.id)]))
  let active = 'role-a', route, hold = null
  const read = (normal, backup) => fs.readFileSync(process.env.GOAL_SCOPE_BEFORE
    ? path.join(process.env.GOAL_SCOPE_BEFORE, backup) : path.join(root, normal), 'utf8')
  const companionSource = read('src/main/companion/index.js', 'companion-index.js')
  const start = companionSource.indexOf('function lifeScopeFor (')
  const end = companionSource.indexOf('\n/* 0.74.0 缝②', start)
  assert.ok(start >= 0 && end > start)
  const companionContext = {
    character: { get: id => cards.find(c => c.id === (id || active)) || cards.find(c => c.id === active), list: () => cards },
    curWsDir: workspaces[active], goalsMod: goals, log: () => {},
    require: id => { assert.equal(id, '../assistant'); return { workspaceDirFor: role => workspaces[role] || '' } }
  }
  vm.createContext(companionContext)
  vm.runInContext(companionSource.slice(start, end) + '\nthis.api = {goalAdd,goalProgress,goalClose,goalList};', companionContext)
  const petSource = read('src/main/petBridge.js', 'petBridge.js')
  const petStart = petSource.indexOf('async function invoke (')
  const petEnd = petSource.indexOf('\nmodule.exports', petStart)
  const petContext = {
    require: id => { assert.equal(id, './companion'); return companionContext.api }
  }
  vm.createContext(petContext)
  vm.runInContext(petSource.slice(petStart, petEnd) + '\nthis.api = {invoke};', petContext)

  const cfg = await imp('config.js')
  cfg.initDataDir(path.join(temp, 'core'))
  cfg.getConfig().provider = { type: 'mock', model: 'fixture' }
  cfg.getConfig().languageGuard = false
  const sessionMod = await imp('core/session.js')
  // Import the production goal module into the same registry used by Session.
  // Relocating its one import permits replay of the immutable backup as well.
  const goalSource = read('src/assistant/core/tools/goal.js', 'goal.js')
    .replace("from './registry.js'", 'from ' + JSON.stringify(pathToFileURL(path.join(root, 'src/assistant/core/tools/registry.js')).href))
  const goalMod = await import('data:text/javascript;base64,' + Buffer.from(goalSource + '\n// instance ' + (++moduleSeq)).toString('base64'))
  const mainSource = read('src/main/assistant/index.js', 'assistant-index.js')
  const mainStart = mainSource.indexOf("  if (tools && typeof tools.setGoalBridge === 'function')")
  const mainEnd = mainSource.indexOf('\n  // 0.46.31', mainStart)
  const mainContext = {
    tools: { setGoalBridge: fn => {
      route = fn
      goalMod.setGoalBridge(async (...args) => {
        if (hold) { const waiting = hold; waiting.entered.resolve(args); await waiting.release.promise }
        return fn(...args)
      })
    } },
    require: id => { assert.equal(id, '../petBridge'); return petContext.api }
  }
  vm.runInNewContext(mainSource.slice(mainStart, mainEnd), mainContext)
  const providerRequests = []
  function session (roleId, name, args) {
    const s = new sessionMod.Session({ id: roleId, name: roleId, persona: 'fixture', worldInfo: [] })
    let count = 0
    s.provider.chat = async request => {
      providerRequests.push({ roleId, messages: structuredClone(request.messages) })
      return ++count === 1
        ? { content: '', toolCalls: [{ id: 'goal-call-' + count, name, arguments: JSON.stringify(args) }] }
        : { content: '这件事已核对。', toolCalls: [] }
    }
    return s
  }
  return { temp, workspaces, cards, providerRequests, route, bridge: petContext.api,
    session, activate: role => { active = role; companionContext.curWsDir = workspaces[role] },
    list: role => goals.createGoals({ wsDir: workspaces[role] }).listRaw(),
    hold: () => { hold = { entered: pause(), release: pause() }; return hold },
    close: () => { goalMod.setGoalBridge(null); fs.rmSync(temp, { recursive: true, force: true }) } }
}

test('real Session → goal module → host bridge → petBridge → persisted goals follows inactive Session role', async () => {
  const f = await fixture()
  try {
    // The model-supplied roleId must not override Session.role.id.
    const result = await f.session('role-b', 'goal_set', { title: 'B的具体计划', roleId: 'role-a' }).send('给自己记一个计划')
    assert.equal(result.toolResults[0].ok, true)
    assert.equal(f.list('role-a').length, 0)
    assert.equal(f.list('role-b')[0].title, 'B的具体计划')
    assert.equal(f.providerRequests.length, 2, 'real tool result returns into the same Session provider loop')
    assert.match(f.providerRequests[1].messages.find(m => m.role === 'tool').content, /B的具体计划/)
  } finally { f.close() }
})

test('A and B list/progress/close through real Session tools remain in their original workspace after active switch', async () => {
  const f = await fixture()
  try {
    await f.session('role-a', 'goal_set', { title: 'A的计划' }).send('记下来')
    await f.session('role-b', 'goal_set', { title: 'B的计划' }).send('记下来')
    const aId = f.list('role-a')[0].id, bId = f.list('role-b')[0].id
    f.activate('role-b')
    const listed = await f.session('role-a', 'goal_list', {}).send('列出自己的计划')
    assert.equal(listed.toolResults[0].result.count, 1)
    assert.equal(listed.toolResults[0].result.goals[0].id, aId)
    assert.equal((await f.session('role-a', 'goal_update', { id: aId, action: 'progress', note: '比较了两个方法' }).send('记录进展')).toolResults[0].ok, true)
    f.activate('role-a')
    assert.equal((await f.session('role-b', 'goal_update', { id: bId, action: 'done', note: '检查后已完成' }).send('记录完成')).toolResults[0].ok, true)
    assert.equal(f.list('role-a')[0].status, 'active')
    assert.equal(f.list('role-a')[0].progress[0].note, '比较了两个方法')
    assert.equal(f.list('role-b')[0].status, 'done')
    assert.equal((await f.session('role-a', 'goal_update', { id: aId, action: 'abandon', note: '改了主意' }).send('放下这个计划')).toolResults[0].ok, true)
    assert.equal(f.list('role-a')[0].status, 'abandoned')
  } finally { f.close() }
})

test('missing Session role and malformed explicit contexts fail without falling back to active goals', async () => {
  const f = await fixture()
  try {
    const result = await f.session('missing-id', 'goal_set', { title: '不能写给A' }).send('记下来')
    assert.equal(result.toolResults[0].ok, false)
    assert.match(result.toolResults[0].error, /目标角色不存在/)
    const listed = await f.session('missing-id', 'goal_list', {}).send('列出自己的计划')
    assert.equal(listed.toolResults[0].ok, false)
    for (const context of [{}, { roleId: '' }, { roleId: null }, { roleId: 'missing-id' }, null]) {
      await assert.rejects(f.bridge.invoke('goal_set', { title: '无效上下文' }, context), /目标角色不存在/)
      await assert.rejects(f.bridge.invoke('goal_list', {}, context), /目标角色不存在/)
    }
    assert.equal(f.list('role-a').length, 0)
    assert.equal(f.list('role-b').length, 0)
  } finally { f.close() }
})

test('a delayed real Session tool cannot use a deleted role or its cached goals instance', async () => {
  const f = await fixture()
  try {
    await f.session('role-a', 'goal_set', { title: 'A原计划' }).send('先记下来')
    const before = fs.readFileSync(path.join(f.workspaces['role-a'], 'goals.json'), 'utf8')
    const aId = f.list('role-a')[0].id
    const h = f.hold()
    const pending = f.session('role-a', 'goal_update', { id: aId, action: 'done', note: '迟到完成' }).send('完成了')
    const forwarded = await h.entered.promise
    f.cards.splice(f.cards.findIndex(c => c.id === 'role-a'), 1)
    f.activate('role-b')
    h.release.resolve()
    const result = await pending
    assert.equal(forwarded[2]?.roleId, 'role-a')
    assert.equal(result.toolResults[0].ok, false)
    assert.match(result.toolResults[0].error, /目标角色不存在/)
    assert.equal(fs.readFileSync(path.join(f.workspaces['role-a'], 'goals.json'), 'utf8'), before)
    assert.equal(f.list('role-b').length, 0)
  } finally { f.close() }
})

test('omitted-context UI calls keep current-role behavior; model args cannot target another role', async () => {
  const f = await fixture()
  try {
    const a = await f.bridge.invoke('goal_set', { title: 'UI的A计划', roleId: 'role-b' })
    assert.equal(f.list('role-a')[0].id, a.id)
    f.activate('role-b')
    const b = await f.bridge.invoke('goal_set', { title: 'UI的B计划' })
    assert.equal((await f.bridge.invoke('goal_list', {})).goals[0].id, b.id)
    await f.bridge.invoke('goal_update', { id: b.id, action: 'done', note: '完成' })
    assert.equal(f.list('role-a')[0].status, 'active')
    assert.equal(f.list('role-b')[0].status, 'done')
  } finally { f.close() }
})

test('legacy companion prompt explicitly reads the supplied character goal ledger', () => {
  const src = fs.readFileSync(path.join(root, 'src/main/companion/index.js'), 'utf8')
  const begin = src.indexOf('function systemPrompt (char, userText)')
  const end = src.indexOf('const life = lifeBlocksNow(char.id, userText)', begin)
  assert.match(src.slice(begin, end), /getGoals\(char\.id\)/)
})
