'use strict'

// Execute the actual host functions with synthetic fact providers. There is no
// Electron launch, user workspace, model, speech, or foreground-title access.
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const quietPresence = require('../src/main/companion/quietPresence')
const active = require('../src/main/companion/activeCompanionship')
const expression = require('../src/main/companion/expression')
const cadence = require('../src/main/companion/personaCadence')
const rhythm = require('../src/main/companion/rhythm')
const { createChatter } = require('../src/main/companion/chatter')
const indexSource = fs.readFileSync(path.join(__dirname, '../src/main/companion/index.js'), 'utf8')

function slice (source, start, end) {
  const a = source.indexOf(start), b = source.indexOf(end, a)
  assert.ok(a >= 0 && b > a, start + ' production slice remains present')
  return source.slice(a, b)
}

function host () {
  const flags = { role: 'role-a', config: {}, where: 'here', foreground: 'editor.exe', foregroundClass: 'EditorClass', state: 'idle',
    sleeping: false, locked: false, focused: false, busy: false, speaking: false, game: false, roleAway: false }
  let time = new Date(2026, 11, 12, 12).getTime()
  let seq = 100, keys = 100, capturedEmitter
  const commands = [], pokes = [], candidates = []
  let input = {}
  const context = {
    Date: class extends Date { static now () { return time } },
    curWsDir: path.join('synthetic-n4', 'role-a'),
    curRoleId: () => flags.role,
    cfg: () => flags.config,
    autonomyInst: null, stageInst: null, dreamRunScope: { invalidate () {} },
    cancelSpeech: () => {}, blankInst: null, roleAwayInst: null,
    inputSource: { singleton: { snapshot: () => input } },
    chatterPresenceState: () => flags.where,
    activeExpressionGate: () => active.expressionGate({ input, now: time,
      presence: flags.where === 'away' ? { declaredAway: true } : {},
      sleeping: flags.sleeping, locked: flags.locked, focused: flags.focused,
      busy: flags.busy || flags.speaking, game: flags.game, paused: flags.config.petPaused === true }),
    personaCadenceNow: () => cadence.derive({ persona: '安静克制' }),
    study: { active: () => flags.focused }, studySess: null,
    sleepQuietNow: () => flags.sleeping, chatBusy: () => flags.busy, isGameHeavyNow: () => flags.game,
    getRoleAway: () => ({ block: () => flags.roleAway ? 'role-away' : '' }),
    chatterInst: { poke: id => { pokes.push(id); return true } },
    expression: { turningPoint: expression.turningPoint, due: () => candidates },
    require: name => {
      if (name === './quietPresence') return { create: options => {
        capturedEmitter = options.emitCommand
        return quietPresence.create({ ...options, now: () => time })
      } }
      if (name === '../fullscreen') return { foreground: () => ({ name: flags.foreground, cls: flags.foregroundClass }), isFull: () => flags.game }
      if (name === '../assistant') return { workspaceDirFor: role => path.join('synthetic-n4', role) }
      if (name === 'electron') return { powerMonitor: { getSystemIdleState: () => flags.locked ? 'locked' : 'active' } }
      if (name === './attentionState') return { stateNow: () => flags.state }
      if (name === '../petBridge') return { speaking: () => flags.speaking, bcastCmd: command => commands.push(command) }
      throw Error('Unexpected production side effect: ' + name)
    }
  }
  vm.createContext(context)
  vm.runInContext(slice(indexSource, 'let quietPresenceInst = null', '\nfunction getRhythm ()') +
    '\nthis.hostApi = { tick: quietPresenceTick, point: turningPointNow }', context)
  // Execute the real synchronous role-lifecycle prefix through assignment of
  // the new workspace. Later self/ledger setup is outside this boundary test.
  const lifecycle = slice(indexSource, 'function syncInner (char)', '  try {\n    experienceDistillQueue.recover')
  vm.runInContext(lifecycle + '\n}\nthis.hostApi.sync = syncInner', context)
  function tick ({ advance = 30_000, idle = 0, keyInput = false, available = true } = {}) {
    time += advance
    if (keyInput) { seq += 20; keys += 20 }
    input = { available, humanSeq: seq, humanKeySeq: keys, instanceId: 'synthetic-monitor', workerId: 'synthetic-worker',
      humanIdleMs: idle, humanAt: time - idle }
    return context.hostApi.tick()
  }
  function focusPause (patch = {}) {
    tick({ advance: 0 })
    for (let n = 0; n < 4; n++) tick({ keyInput: true })
    Object.assign(flags, patch)
    return tick({ idle: 30_000 })
  }
  return { flags, context, commands, pokes, candidates, tick, focusPause,
    switchRole: role => { flags.role = role; context.hostApi.sync({ id: role }) },
    emit: (command, scope) => capturedEmitter(command, scope), point: () => context.hostApi.point(), now: () => time }
}

test('N4 production host turns real sustained input pause into one action and one scoped chatter wake', () => {
  const h = host(), r = h.focusPause()
  assert.equal(r.emitted, true)
  assert.equal(r.transition.kind, 'focus-pause')
  assert.equal(h.pokes.length, 1)
  assert.equal(h.pokes[0], r.transition.id)
  assert.equal(h.commands.length, 1)
  assert.equal(h.commands[0].kind, 'act')
  assert.deepEqual(Array.from(h.commands[0].actions), ['action:drv:neutral_l_1'])
  assert.equal(h.point().id, r.transition.id, 'same short-lived fact reaches the production turningPoint getter')
  assert.equal(h.tick({ idle: 60_000 }).transition, null)
  assert.equal(h.point(), null, 'no replay after the following ordinary pulse')
})

test('N4 production host blocks role away, switches, paused pet, sleep, focus, game, unknown input and busy/voice states', () => {
  for (const patch of [
    { roleAway: true }, { config: { petPaused: true } }, { config: { petOn: false } },
    { config: { quietPresenceOn: false } }, { sleeping: true }, { locked: true }, { focused: true },
    { game: true }, { busy: true }, { speaking: true }, { where: 'away' }, { where: 'unknown' },
    { state: 'listening' }, { state: 'speaking' }, { state: 'thinking' }, { state: 'resting' }
  ]) {
    const h = host()
    assert.equal(h.focusPause(patch).emitted, false, JSON.stringify(patch))
    assert.equal(h.commands.length, 0, JSON.stringify(patch))
  }
  const unknown = host()
  unknown.tick({ advance: 0 })
  for (let n = 0; n < 4; n++) unknown.tick({ keyInput: true })
  assert.equal(unknown.tick({ idle: 30_000, available: false }).emitted, false)
  assert.equal(unknown.pokes.length, 0)
  const switched = host()
  switched.tick({ advance: 0 })
  switched.flags.role = 'role-b'; switched.context.curWsDir = path.join('synthetic-n4', 'role-b')
  assert.equal(switched.tick({ keyInput: true }).why, 'baseline')
  assert.equal(switched.emit({ kind: 'act' }, { roleId: 'role-a', workspace: path.join('synthetic-n4', 'role-a') }), false)
  assert.equal(switched.commands.length, 0, 'captured dispatch cannot cross the current role/workspace')
})

test('N4 production desktop edge recognizes only Progman/WorkerW, never an Explorer folder or process name', () => {
  for (const cls of ['Progman', 'WorkerW']) {
    const h = host()
    h.tick({ advance: 0 })
    h.flags.foreground = 'explorer.exe'; h.flags.foregroundClass = cls
    const result = h.tick({ keyInput: true })
    assert.equal(result.transition?.kind, 'desktop-return', cls)
    assert.equal(result.emitted, true)
  }
  for (const cls of ['CabinetWClass', 'ExploreWClass', '', undefined]) {
    const h = host()
    h.tick({ advance: 0 })
    h.flags.foreground = 'explorer.exe'; h.flags.foregroundClass = cls
    assert.equal(h.tick({ keyInput: true }).transition, null, String(cls))
    assert.equal(h.commands.length, 0)
  }
})

test('N4 actual syncInner invalidates an A→B→A edge between pulses without resetting action cooldown', () => {
  const h = host()
  h.tick({ advance: 0 })
  h.flags.foregroundClass = 'Progman'
  assert.equal(h.tick({ keyInput: true }).emitted, true)
  assert.ok(h.point())
  h.switchRole('role-b'); h.switchRole('role-a')
  assert.equal(h.point(), null, 'the original A edge cannot survive a round trip before the next pulse')
  h.flags.foregroundClass = 'EditorClass'
  assert.equal(h.tick({ advance: 1000 }).why, 'baseline')
  h.flags.foregroundClass = 'WorkerW'
  const result = h.tick({ advance: 1000, keyInput: true })
  assert.equal(result.transition?.kind, 'desktop-return')
  assert.equal(result.why, 'cooldown')
  assert.equal(result.emitted, false)
  assert.equal(h.commands.length, 1)
})

test('N4 existing 30s nudge pulse runs silent presence even when textual idle nudges are disabled', async () => {
  let pulse, quietTicks = 0, intervals = 0
  const context = {
    Date, nudgeTimer: null, nudgeRec: { baseAt: 1 },
    cfg: () => ({ idleNudgeOn: false }),
    inner: { state: () => ({ lastUserAt: 0 }) },
    quietPresenceTick: () => { quietTicks++ }, sweepDuePlan: () => {}, getRoleAway: () => ({ status: () => ({}) }),
    stopNudge: () => {},
    setInterval: (fn, interval) => { assert.equal(interval, 30_000); intervals++; pulse = fn; return { unref () {} } },
    log: () => {},
    chatBusy: () => { throw Error('text nudge path must be disabled') }
  }
  vm.createContext(context)
  vm.runInContext(slice(indexSource, 'function startNudge ()', '\nfunction stopNudge ()') + '\nthis.start = startNudge', context)
  context.start()
  assert.equal(intervals, 1, 'reuse the existing pulse rather than install a new scheduler')
  await pulse()
  assert.equal(quietTicks, 1)
})

test('N4 production settings persist and reload the silent-action switch, defaulting on', () => {
  let config = {}
  const field = indexSource.match(/quietPresenceOn: ([^\r\n]+),/)
  assert.ok(field)
  const context = { cfg: () => config, patchCfg: patch => { config = { ...config, ...patch } }, screenText: { status: () => ({}) } }
  vm.createContext(context)
  vm.runInContext(slice(indexSource, 'function patchCompanionSettings (patch)', '\nfunction windowActionForIpc') +
    '\nthis.patchSettings = patchCompanionSettings; this.readSwitch = () => { const c = cfg(); return ' + field[1] + ' }', context)
  assert.equal(context.readSwitch(), true)
  assert.equal(context.patchSettings({ quietPresenceOn: false }), true)
  assert.equal(context.readSwitch(), false)
  context.patchSettings({ quietPresenceOn: true })
  assert.equal(context.readSwitch(), true)
  const renderer = fs.readFileSync(path.join(__dirname, '../src/renderer/companion/app.js'), 'utf8')
  const readLine = renderer.split(/\r?\n/).find(line => line.includes("$('cpQuietPresence').checked = cs.quietPresenceOn"))
  const write = renderer.match(/quietPresenceOn: ([^\r\n]+),/)
  const checkbox = { checked: true }
  const ui = { $: () => checkbox, cs: { quietPresenceOn: false } }
  vm.createContext(ui); vm.runInContext(readLine, ui)
  assert.equal(checkbox.checked, false)
  assert.equal(vm.runInContext(write[1], ui), false)
  assert.match(fs.readFileSync(path.join(__dirname, '../src/renderer/companion/index.html'), 'utf8'), /id="cpQuietPresence"/)
})

test('N4 expression turning points use only fresh pending evidence from this role/workspace', () => {
  const now = new Date(2026, 11, 12, 12).getTime(), workspace = path.resolve('synthetic-n4-a')
  const edge = { id: 'edge', kind: 'focus-pause', at: now - 10_000, expiresAt: now + 80_000, roleId: 'a', workspace }
  const options = { roleId: 'a', workspace, now }
  assert.equal(expression.turningPoint({ ...options, transition: edge }).id, 'edge')
  for (const patch of [ { roleId: 'b' }, { workspace: workspace + '-b' }, { at: now + 1 },
    { at: now - 90_001 }, { expiresAt: now }, { kind: 'unverified' } ]) {
    assert.equal(expression.turningPoint({ ...options, transition: { ...edge, ...patch } }), null)
  }
  const candidate = { id: 'finished-own-work', kind: 'activity-done', roleId: 'a', workspace, status: 'pending',
    sourceAt: now - 1000, expiresAt: now + 60_000, data: { kind: 'tidy' },
    evidence: [{ label: '活动结算', value: '整理完毕', source: 'activity', at: now - 1000 }] }
  assert.equal(expression.turningPoint({ ...options, candidates: [candidate] }).id, candidate.id)
  for (const patch of [ { roleId: 'b' }, { workspace: workspace + '-b' }, { status: 'said' },
    { sourceAt: now + 1 }, { sourceAt: now - 90_001 }, { expiresAt: now }, { evidence: [] } ]) {
    assert.equal(expression.turningPoint({ ...options, candidates: [{ ...candidate, ...patch }] }), null)
  }
})

function chatterHarness ({ persona = '外向开朗', preference = 'normal', free = true, point = true, blocked = false, rhythmBlocked = false } = {}) {
  let time = new Date(2026, 11, 12, 12).getTime()
  const projection = cadence.resolve(cadence.derive({ persona }), { level: preference })
  const timers = [], calls = { model: 0, say: 0, ask: 0, askFree: 0 }
  const beat = rhythm.createRhythm({ now: () => time, rand: () => 0.5, awake: () => true,
    getCadence: () => projection, cfgGet: () => ({ proactiveMinGapSec: 30 }) })
  beat.note('talk')
  const chatter = createChatter({ now: () => time, rand: () => 0.5, free: () => free,
    cfgGet: () => ({ chatterVoiceOn: false }), getCadence: () => projection,
    turningPoint: () => point ? { id: 'edge', at: time, expiresAt: time + 90_000 } : null,
    setTimeout: (fn, ms) => { const timer = { fn, ms, cancelled: false, unref () {} }; timers.push(timer); return timer },
    clearTimeout: timer => { if (timer) timer.cancelled = true },
    state: () => ({ lastTalkAt: 0, quiet: 0 }), presence: () => 'here', eligibility: () => ({ ok: !blocked, why: 'synthetic-hard-gate' }),
    rhythm: { status: beat.status,
      ask: kind => { calls.ask++; return rhythmBlocked ? { ok: false, why: 'synthetic-budget' } : beat.ask(kind) },
      askFree: kind => { calls.askFree++; return rhythmBlocked ? { ok: false, why: 'synthetic-budget' } : beat.askFree(kind) } },
    topicMaterial: () => ({ block: '一条真实来源的自己的笔记线索', category: 'own-work' }),
    chat: async () => { calls.model++; return { content: '[沉默]' } },
    say: async () => { calls.say++; return { displayed: true } }
  })
  return { chatter, timers, calls, advance: ms => { time += ms } }
}

test('N4 actual chatter scheduler consumes live cadence on local and cloud routes; quiet preference wins', () => {
  for (const free of [true, false]) {
    const outgoing = chatterHarness({ free }), reserved = chatterHarness({ free, persona: '安静克制' })
    assert.ok(outgoing.chatter._nextWait() < reserved.chatter._nextWait(), free ? 'local scheduler' : 'cloud scheduler')
    const lessOutgoing = chatterHarness({ free, preference: 'less' })
    const lessReserved = chatterHarness({ free, preference: 'less', persona: '安静克制' })
    assert.equal(lessOutgoing.chatter._nextWait(), lessReserved.chatter._nextWait(), 'card cannot dilute explicit less')
    assert.ok(lessOutgoing.chatter._nextWait() > outgoing.chatter._nextWait())
  }
  const edge = chatterHarness(), ordinary = chatterHarness({ point: false })
  assert.ok(edge.chatter._nextWait() < ordinary.chatter._nextWait(), 'fresh event receives priority over a random interruption')
})

test('N4 event poke only schedules another ordinary gated pass, on both routes', async () => {
  for (const free of [true, false]) {
    for (const blocked of [true, false]) {
      const h = chatterHarness({ free, blocked, rhythmBlocked: !blocked })
      h.chatter.start()
      try {
        assert.equal(h.chatter.poke('fresh-transition-' + free + '-' + blocked), true)
        h.advance(120_000)
        await h.chatter._tick()
        assert.equal(h.calls.model, 0, 'poke cannot bypass eligibility or rhythm')
        assert.equal(h.calls.say, 0)
        assert.equal(free ? h.calls.ask : h.calls.askFree, 0, 'only the selected route is consulted')
        assert.equal(h.calls.ask + h.calls.askFree, blocked ? 0 : 1)
      } finally { h.chatter.stop() }
    }
  }
})
