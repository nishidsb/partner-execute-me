'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const quietPresence = require('../src/main/companion/quietPresence')
const actionGate = require('../src/main/companion/actionGate')

function fixture (options = {}) {
  let time = new Date('2026-12-12T12:00:00+08:00').getTime()
  let seq = 10, keys = 10
  const commands = [], decisions = []
  const gate = { allow: decision => {
    decisions.push(decision)
    return actionGate.allow(decision)
  } }
  const controller = quietPresence.create({ now: () => time, actionGate: gate,
    emitCommand: (command, scope) => { commands.push({ command, scope }); return true }, ...options })
  function tick (patch = {}, advance = 30_000) {
    time += advance
    const idle = patch.input?.humanIdleMs ?? 0
    return controller.tick({ roleId: 'a', workspace: 'workspace-a', presence: 'here', gate: { ok: true }, state: 'idle',
      config: {}, ...patch, input: { available: true, instanceId: 'monitor', workerId: 'worker',
        humanSeq: seq, humanKeySeq: keys, humanIdleMs: idle, humanAt: time - idle, ...patch.input } })
  }
  function input (patch = {}, advance = 30_000) { seq += 20; keys += 20; return tick(patch, advance) }
  function pause (patch = {}) {
    tick({}, 0)
    for (let n = 0; n < 4; n++) input()
    return tick({ ...patch, input: { humanIdleMs: 30_000, ...patch.input } })
  }
  return { controller, tick, input, pause, commands, decisions, time: () => time }
}

test('N4 quiet presence emits one bounded driver action after sustained real key activity pauses', () => {
  const f = fixture()
  const result = f.pause()
  assert.equal(result.emitted, true)
  assert.equal(result.transition.kind, 'focus-pause')
  assert.equal(result.transition.expiresAt - result.transition.at, 90_000)
  assert.deepEqual(f.commands[0].command, { kind: 'act', actions: ['action:drv:neutral_l_1'], priority: 'ambient', source: 'quiet-presence' })
  assert.equal(f.decisions[0].outlet, 'quiet-presence')
  assert.equal(f.tick({ input: { humanIdleMs: 60_000 } }).transition, null, 'no periodic idle animation')
  assert.equal(f.commands.length, 1)
})

test('N4 initial, role switch and monitor recovery snapshots never manufacture a transition', () => {
  const f = fixture()
  assert.equal(f.tick({ desktop: { active: true } }).why, 'baseline')
  assert.equal(f.input({ roleId: 'b', workspace: 'workspace-b', desktop: { active: true } }).why, 'baseline')
  assert.equal(f.input({ input: { available: false } }).why, 'input-unavailable')
  assert.equal(f.input({ desktop: { active: true } }).why, 'baseline')
  assert.equal(f.input({ input: { workerId: 'new-worker' } }).why, 'baseline')
  assert.equal(f.commands.length, 0)
})

test('N4 desktop/presence edges require fresh real input and explicit host evidence', () => {
  const f = fixture()
  f.tick({ desktop: { active: false } })
  assert.equal(f.tick({ desktop: { active: true } }).transition, null)
  f.tick({ desktop: { active: false } })
  assert.equal(f.input({ desktop: { active: true } }).transition.kind, 'desktop-return')
  const other = fixture()
  other.tick({ presence: 'away' })
  assert.equal(other.input({ presence: 'here' }).transition.kind, 'presence-return')
})

test('N4 default follows pet activity; explicit opt-out and all hard safety facts win', () => {
  for (const patch of [
    { config: { quietPresenceOn: false } }, { config: { petOn: false } }, { config: { petPaused: true } },
    { petActive: false }, { sleeping: true }, { locked: true }, { focused: true }, { busy: true }, { game: true },
    { gate: { ok: false } }, { presence: 'away' }, { presence: 'unknown' }
  ]) {
    const f = fixture()
    assert.equal(f.pause(patch).emitted, false, JSON.stringify(patch))
    assert.equal(f.commands.length, 0)
    assert.equal(f.tick({ input: { humanIdleMs: 60_000 } }).transition, null, 'blocked edge is not replayed later')
  }
  const silent = fixture()
  assert.equal(silent.pause({ interactionPref: { proactive: 'less' } }).emitted, true, 'silent action adds no utterance under fewer-words preference')
})

test('N4 actionGate listening/speaking/thinking/resting state blocks driver output', () => {
  for (const state of ['listening', 'speaking', 'thinking', 'resting']) {
    const f = fixture()
    assert.equal(f.pause({ state }).emitted, false)
    assert.equal(f.commands.length, 0)
    assert.equal(f.decisions.length, 1)
  }
})

test('N4 cooldown is at least 120 seconds and cannot be reset by a role switch', () => {
  const f = fixture({ cooldownMs: 1 })
  f.tick({ desktop: { active: false } })
  assert.equal(f.input({ desktop: { active: true } }).emitted, true)
  f.tick({ roleId: 'b', workspace: 'workspace-b', desktop: { active: false } }, 1000)
  const blocked = f.input({ roleId: 'b', workspace: 'workspace-b', desktop: { active: true } }, 1000)
  assert.equal(blocked.why, 'cooldown')
  assert.equal(blocked.emitted, false)
  f.tick({ roleId: 'b', workspace: 'workspace-b', desktop: { active: false } }, 60_000)
  assert.equal(f.input({ roleId: 'b', workspace: 'workspace-b', desktop: { active: true } }, 60_000).emitted, true)
  assert.equal(f.commands.length, 2)
})

test('N4 unavailable/unreliable evidence and stale sample gaps never produce a silent edge', () => {
  for (const input of [
    { available: false }, { humanIdleMs: null }, { humanIdleMs: -1 }, { humanKeySeq: NaN },
    { humanSeq: -1 }, { workerId: '' }, { instanceId: '' }
  ]) {
    const f = fixture()
    assert.equal(f.pause({ input }).emitted, false)
    assert.equal(f.commands.length, 0)
  }
  const f = fixture()
  f.tick({ desktop: { active: false } })
  assert.equal(f.input({ desktop: { active: true } }, 100_000).why, 'baseline')
})

test('N4 slow occasional keys and input gathered behind a safety gate do not become focus-pause evidence', () => {
  const f = fixture()
  f.tick({}, 0)
  for (let n = 0; n < 40; n++) f.tick({ input: { humanSeq: 11 + n, humanKeySeq: 11 + n } })
  assert.equal(f.tick({ input: { humanSeq: 50, humanKeySeq: 50, humanIdleMs: 30_000 } }).transition, null)
  const blocked = fixture()
  blocked.tick({}, 0)
  for (let n = 0; n < 4; n++) blocked.input({ gate: { ok: false } })
  assert.equal(blocked.tick({ input: { humanIdleMs: 30_000 } }).transition, null)
  assert.equal(blocked.commands.length, 0)
})

test('N4 dispatch must be explicitly acknowledged; no model/TTS/text/timers are involved', () => {
  for (const reply of [undefined, false, { ok: false }, Promise.resolve(true)]) {
    const f = fixture({ emitCommand: () => reply })
    assert.equal(f.pause().emitted, false)
  }
  const f = fixture({ emitCommand: () => { throw Error('synthetic-dispatch-failure') } })
  assert.equal(f.pause().why, 'dispatch-failed')
  const source = require('node:fs').readFileSync(require.resolve('../src/main/companion/quietPresence'), 'utf8')
  assert.doesNotMatch(source, /setInterval\s*\(|setTimeout\s*\(|\.say\s*\(|\.speak\s*\(|\.chat\s*\(|bubble|writeFile/)
})
