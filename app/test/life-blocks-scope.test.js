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
const style = require('../src/main/companion/style')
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
  let sleeping = false
  let away = false
  let awarenessConfig = { styleOn: false, desktopAwarenessOn: false, watchEnabled: false }
  const observations = Object.fromEntries(cards.map(c => [c.id, []]))
  const desktopReads = []
  const sandbox = {
    Date: FixedDate,
    character: { get: id => cards.find(c => c.id === (id || active)) || cards.find(c => c.id === active), list: () => cards },
    dailyState, sleepPolicy, goalsMod: goals, userEvents, selfMod: self,
    dayflow: require('../src/main/companion/dayflow'),
    dpSpaceDir: ws => path.join(ws, 'synthetic-space'),
    curWsDir: workspaces[active],
    nudgeRec: { workspace: workspaces[active], sleepArmed: 1, sleepEvent: { at: now - 1000 } },
    inner: {
      recentVoices: () => [active + '-VOICE'],
      observesToday: n => (observations[active] || []).slice(-Math.max(0, Number(n) || 0))
    },
    memory: { projectText: (roleId, text) => text },
    cfg: () => awarenessConfig,
    styleMod: style,
    evoCorrections: ws => 'FIXTURE-CORRECTION-' + path.basename(ws),
    log: () => {},
    sleepQuietNow: () => sleeping,
    getRoleAway: () => ({ status: () => ({ active: away, roleId: active, kind: 'rest' }), resumeEvent: () => null, planNow: () => null }),
    getDesktopAwareness: () => ({
      onUserText: text => desktopReads.push({ active, text }),
      block: ({ roleId }) => roleId + '-DESKTOP'
    }),
    require: id => id === './activityReturn' ? require('../src/main/companion/activityReturn')
      : id === '../assistant' ? { workspaceDirFor: role => workspaces[role] || '' }
      : id === './continuityContext' ? continuity
        : id === './touchFacts' ? touchFacts
        : id === './materialFacts' ? require('../src/main/companion/materialFacts')
          : id === './lifeNarrative' ? require('../src/main/companion/lifeNarrative')
            : id === './crossDayCare' ? require('../src/main/companion/crossDayCare') : (() => { throw new Error('unexpected import: ' + id) })()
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
    gates: next => { sleeping = !!next.sleeping; away = !!next.away },
    setAwarenessConfig: next => { awarenessConfig = { ...awarenessConfig, ...next } },
    setObservations: next => { for (const [role, rows] of Object.entries(next)) observations[role] = rows },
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
    assert.ok(system.includes(require('../src/main/companion/dayflow').nowBlockOf(f.now)))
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

test('H1.8 S08 production life callback → Session: activity refusal settles the owner; other topics and owners survive', async () => {
  const f = fixture(), h = await sessionFixture(f)
  const activity = require('../src/main/companion/activity')
  const returns = require('../src/main/companion/activityReturn')
  const expression = require('../src/main/companion/expression')
  const dir = f.workspaces['role-a'], now = Date.now()
  const raise = (id, kind = 'activity-done', roleId = 'role-a', workspace = dir, activityId = 'unseen') => expression.raise({
    dir, id, kind, roleId, workspace, sourceAt: now, now,
    evidence: [{ label: 'synthetic', value: id, source: 'test', at: now }], data: { activityId }
  })
  try {
    raise('unseen')
    raise('other-role', 'activity-done', 'role-b')
    raise('other-workspace', 'activity-done', 'role-a', f.workspaces['role-b'])
    const session = h.create('role-a')
    const scope = { roleId: 'role-a', workspace: dir, generation: 's08' }
    const send = async text => {
      const r = await session.send(text, { turnScope: scope, focusChannel: 'desktop', isCurrent: () => true })
      session.conversationFocus.delivered(r.turnId, Date.now())
      return r
    }
    await send('午饭吃什么？')
    await send('算了，换个话题吧')
    assert.equal(expression.list({dir}).find(x => x.id === 'unseen').status, 'pending')
    await send('不想听朋友的稿子了')
    assert.equal(expression.list({dir}).find(x => x.id === 'unseen').status, 'pending')
    await send('不想听稿子了')
    assert.equal(expression.list({dir}).find(x => x.id === 'unseen').dropWhy, 'user-declined')
    assert.equal(expression.list({dir}).filter(x => x.status === 'pending').length, 2)

    const p = activity.begin({ dir, workspace: dir, roleId: 'role-a', kind: 'files', now: f.now - 1000,
      subject: '合成阅读材料', goal: {type: 'activity'}, reason: '核对合成材料', nextStep: '摘录' })
    activity.step(p.activityId, {dir, now: f.now, depth: 'skimmed', text: '核对了合成材料的章节顺序'})
    await send('你在做什么？')
    assert.match(h.captured.at(-1).messages[0].content, /自己的事·真实账本检查点/)
    raise('bound', 'activity-trouble', 'role-a', dir, p.activityId)
    raise('another-unseen')
    expression.claim({dir, id: 'bound', by: 'chatter', roleId: 'role-a', workspace: dir, now})
    assert.equal(returns.userDeclined({dir, roleId: 'role-a', text: '如果我说不想听稿子了呢', focus: {mode: 'drop', roleId: 'role-a', workspace: dir, previous: p.activityId}, now}), 0)
    assert.equal(expression.list({dir}).find(x => x.id === 'bound').status, 'claimed')
    await send('不聊这个了')
    assert.equal(expression.list({dir}).find(x => x.id === 'bound').dropWhy, 'user-declined')
    assert.equal(activity.current(dir).returnEvent.why, 'user-declined')
    assert.equal(expression.list({dir}).find(x => x.id === 'another-unseen').status, 'pending')
    assert.equal(returns.userDeclined({dir, roleId: 'role-a', text: '别提你写的东西了', now}), 1)
    assert.equal(returns.userDeclined({dir, roleId: 'role-a', text: '别提你写的东西了', now}), 0, 'owner settlement is idempotent')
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

test('N1 observedToday is workspace-scoped, refreshes A → B → A, and respects disabled observation gates', () => {
  const f = fixture()
  try {
    f.setAwarenessConfig({ desktopAwarenessOn: true, watchEnabled: true })
    f.setObservations({
      'role-a': [{ kind: 'observe', text: 'role-a observation', at: f.now - 1000 }],
      'role-b': [{ kind: 'observe', text: 'role-b observation', at: f.now - 1000 }]
    })

    f.activate('role-a')
    assert.match(f.life('role-a', '').observedToday, /role-a observation/)
    f.activate('role-b')
    assert.match(f.life('role-b', '').observedToday, /role-b observation/)
    assert.doesNotMatch(f.life('role-b', '').observedToday, /role-a observation/)
    f.activate('role-a')
    assert.match(f.life('role-a', '').observedToday, /role-a observation/)
    assert.doesNotMatch(f.life('role-a', '').observedToday, /role-b observation/)

    f.sandbox.curWsDir = f.workspaces['role-b']
    assert.equal(f.life('role-a', '').observedToday, undefined, 'stale current workspace fails closed')
    f.sandbox.curWsDir = f.workspaces['role-a']

    f.setAwarenessConfig({ desktopAwarenessOn: false })
    assert.equal(f.life('role-a', '').observedToday, undefined, 'turning desktop awareness off hides prior observations')
    f.setAwarenessConfig({ desktopAwarenessOn: true, desktopAwarenessPaused: true })
    assert.equal(f.life('role-a', '').observedToday, undefined, 'paused observation does not enter the prompt')
    f.setAwarenessConfig({ desktopAwarenessPaused: false, petPaused: true })
    assert.equal(f.life('role-a', '').observedToday, undefined, 'a paused companion does not leak old observation data')
    f.setAwarenessConfig({ petPaused: false })
    f.gates({ away: true })
    assert.equal(f.life('role-a', '').observedToday, undefined, 'role-away phase suppresses observations')
  } finally { f.close() }
})

test('N1 styleFewShot reloads the correct role workspace through A → B → A', () => {
  const f = fixture()
  try {
    f.setAwarenessConfig({ styleOn: true, replyLang: 'zh' })
    for (const role of ['role-a', 'role-b']) {
      style.save(f.workspaces[role], [{
        user: role + '-STYLE-USER', reply: role + '-STYLE-REPLY', lang: 'zh', at: f.now - 1000
      }])
    }
    for (const role of ['role-a', 'role-b', 'role-a']) {
      const blocks = f.life(role, '今天怎么样？')
      assert.match(blocks.styleFewShot, new RegExp(role + '-STYLE-REPLY'))
      assert.match(blocks.styleFewShot, new RegExp('FIXTURE-CORRECTION-' + role))
      const other = role === 'role-a' ? 'role-b' : 'role-a'
      assert.doesNotMatch(blocks.styleFewShot, new RegExp(other + '-STYLE-REPLY'))
    }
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

test('T3 production life → Session: 8h first turn uses one role-scoped event, next turn extinguishes without a care ledger', async () => {
  const f = fixture(), h = await sessionFixture(f)
  try {
    const sessions = { 'role-a': h.create('role-a'), 'role-b': h.create('role-b') }
    for (const role of ['role-a', 'role-b', 'role-a']) {
      f.activate(role)
      // Existing ledger contains a literal user report from the prior visit.
      userEvents.save(f.workspaces[role], { events: [{ id: role, kind: 'work', stage: 'doing',
        channel: 'desktop', raw: '我去参加考试了 ' + role + '-USER-REPORT', startedAt: f.now - 9 * 3600e3, stageAt: f.now - 9 * 3600e3,
        evidence: [{ text: '我去参加考试了 ' + role + '-USER-REPORT', at: f.now - 9 * 3600e3, channel: 'desktop' }] }] })
      sessions[role].history = [{ role: 'user', content: 'old real user message', at: f.now - 8 * 3600e3 }]
      await sessions[role].send('今天过得怎么样？')
      const system = h.captured.at(-1).messages[0].content
      const other = role === 'role-a' ? 'role-b' : 'role-a'
      assert.match(system, /跨天轻惦记/)
      assert.match(system, new RegExp(role + '-USER-REPORT'))
      assert.doesNotMatch(system, new RegExp(other + '-USER-REPORT'))
      await sessions[role].send('接着聊眼前的事。')
      assert.doesNotMatch(h.captured.at(-1).messages[0].content, /跨天轻惦记/)
    }
    assert.equal(fs.existsSync(path.join(f.workspaces['role-a'], 'cross-day-care.json')), false)
  } finally { h.mod.setLifeBlocks(null); f.close() }
})

test('T3 cross-day care cold start, user sleep, role away, missing role and inactive gates fail closed', () => {
  const f = fixture()
  try {
    userEvents.save(f.workspaces['role-a'], { events: [{ kind: 'work', stage: 'doing', channel: 'desktop', raw: '我去参加考试了 SOURCE-A', startedAt: f.now - 9 * 3600e3,
      evidence: [{ text: '我去参加考试了 SOURCE-A', at: f.now - 9 * 3600e3, channel: 'desktop' }] }] })
    const ctx = { prevUserAt: f.now - 8 * 3600e3 }
    assert.match(f.life('role-a', '', ctx).crossDayCare, /SOURCE-A/)
    assert.equal(f.life('role-a', '', { prevUserAt: 0 }).crossDayCare, undefined)
    f.gates({ sleeping: true })
    assert.equal(f.life('role-a', '', ctx).crossDayCare, undefined)
    f.gates({ away: true })
    assert.equal(f.life('role-a', '', ctx).crossDayCare, undefined)
    f.gates({})
    assert.equal(f.life('missing', '', ctx).crossDayCare, undefined)
    f.activate('role-b')
    assert.equal(f.life('role-a', '', ctx).crossDayCare, undefined, 'an inactive role cannot borrow active sleep/away gates')
  } finally { f.close() }
})

test('T3 mood/care stay dynamic in both layouts and ordinary empty mood has no prefix cost', async () => {
  const f = fixture(), h = await sessionFixture(f)
  try {
    const session = h.create('role-a')
    const base = { bodily: 'TURN-BODY' }
    const expected = session.buildSystem('ordinary', base, { layout: 'stable-prefix' })
    const expectedDigest = { ...session._lastPromptDigest }
    const normal = session.buildSystem('ordinary', { ...base, moodWarmth: '', crossDayCare: '' }, { layout: 'stable-prefix' })
    assert.equal(normal, expected)
    const dynamic = { ...base, moodWarmth: 'T3-MOOD-DYNAMIC', crossDayCare: 'T3-CARE-DYNAMIC' }
    const stable = session.buildSystem('ordinary', dynamic, { layout: 'stable-prefix' })
    assert.equal(session._lastPromptDigest.stablePrefixHash, expectedDigest.stablePrefixHash)
    assert.equal(session._lastPromptDigest.stablePolicyHash, expectedDigest.stablePolicyHash)
    assert.match(stable, /T3-MOOD-DYNAMIC/)
    assert.match(stable, /T3-CARE-DYNAMIC/)
    const legacy = session.buildSystem('ordinary', dynamic, { layout: 'legacy' })
    assert.deepEqual(stable.split('\n\n').sort(), legacy.split('\n\n').sort())
  } finally { h.mod.setLifeBlocks(null); f.close() }
})

test('T3 production host mood projection follows the exact workspace through A to B to A', async () => {
  const f = fixture(), h = await sessionFixture(f)
  try {
    self.patchState(f.workspaces['role-a'], { mood: 0.2, moodAt: Date.now(), annoyed: 0, cold: 0, quiet: 0 })
    self.patchState(f.workspaces['role-b'], { mood: 0.5, moodAt: Date.now(), annoyed: 0, cold: 0, quiet: 0 })
    for (const role of ['role-a', 'role-b', 'role-a']) {
      f.activate(role)
      await h.create(role).send('接着聊吧。')
      const system = h.captured.at(-1).messages[0].content
      if (role === 'role-a') assert.match(system, /此刻的情绪余温.*心情还有点低/)
      else assert.doesNotMatch(system, /此刻的情绪余温/)
    }
  } finally { h.mod.setLifeBlocks(null); f.close() }
})
