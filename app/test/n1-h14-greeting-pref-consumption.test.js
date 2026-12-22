'use strict'
/**
 * H1.4 relation understanding -> real behavior consumer (greeting scope).
 * The nudge tick's welcome-back candidate lane, not only the watch time gate,
 * must honor the stored, scene-scoped greeting preference:
 *   less -> retire this welcome candidate (reason pref-less, no catch-up)
 *   more -> shorten only the existing welcome gap by allows().mult
 * Other scopes and higher-priority presence/quiet/mutual-exclusion gates stay
 * unchanged. Runs the real interactionPref store/allows + expression.decide
 * and the production greetingPreferenceNow helper extracted verbatim.
 */
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const vm = require('node:vm')
const pref = require('../src/main/companion/interactionPref')
const expression = require('../src/main/companion/expression')

const APP = path.resolve(__dirname, '..')
const indexSource = fs.readFileSync(path.join(APP, 'src/main/companion/index.js'), 'utf8')
const HOUR = 60 * 60 * 1000

function tmp (t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ryza-h14-greeting-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}
function say (ws, text, now) {
  const items = pref.load(ws).items
  const got = pref.extract(text, { items, now })
  for (const it of got) assert.equal(pref.apply(ws, it, { source: 'chat', now }).ok, true)
  return got
}
function back (now, data = {}) {
  return { id: 'back:test:' + now, kind: 'back', status: 'pending', sourceAt: now, expiresAt: now + 3 * 60e3,
    evidence: [{ label: '他离开了', value: '90 分钟', at: now - 90 * 60e3, source: '在场信号' }],
    data: { awayMs: 90 * 60e3, awayAt: now - 90 * 60e3, ...data } }
}
function effective (ws, now, scene = 'any') { return pref.allows(ws, 'greeting', now, { scene }) }
function decide (ws, now, ctx = {}, scene = 'any') {
  return expression.decide(back(now, ctx.data || {}), { now, lastUserAt: 0, lastSaidAt: 0, lastGreetAt: 0, ...ctx, greetingPref: effective(ws, now, scene) })
}

test('baseline unchanged: no preference keeps the existing 2h welcome gap and all gates', (t) => {
  const ws = tmp(t), T = Date.now()
  assert.equal(effective(ws, T).level, 'normal')
  assert.equal(expression.decide(back(T), { now: T }).ok, true, 'missing greetingPref stays compatible')
  assert.equal(expression.decide(back(T), { now: T, lastSaidAt: T - 2 * HOUR }).ok, true)
  const near = expression.decide(back(T), { now: T, lastSaidAt: T - (2 * HOUR - 1) })
  assert.equal(near.ok, false); assert.equal(near.why, 'welcome-gap')
  const baselineNear = decide(ws, T, { lastSaidAt: T - 30 * 60e3 })
  assert.equal(baselineNear.ok, false); assert.equal(baselineNear.why, 'welcome-gap', 'normal keeps the existing 2h gap')
  assert.equal(decide(ws, T, { lastSaidAt: T - 3 * HOUR }).ok, true)
})

test('greeting less from real extraction/store reaches back decision: pref-less even for first welcome, no catch-up state mutation', (t) => {
  const ws = tmp(t), T = Date.now()
  const got = say(ws, '以后不用每次都跟我打招呼', T)
  assert.equal(got.length, 1); assert.equal(got[0].scope, 'greeting'); assert.equal(got[0].action, 'less')
  const gate = effective(ws, T)
  assert.equal(gate.level, 'less'); assert.equal(gate.item.scope, 'greeting')
  assert.equal(decide(ws, T).ok, false)
  assert.equal(decide(ws, T).why, 'pref-less')
  assert.equal(decide(ws, T, { lastSaidAt: T - 10 * HOUR }).why, 'pref-less', 'also stops a later welcome, not only first')
  // The decision is pure: it neither speaks nor schedules a retry/catch-up.
  const rawBefore = fs.readFileSync(path.join(ws, pref.FILE), 'utf8')
  const again = decide(ws, T + 60e3)
  assert.equal(again.ok, false); assert.equal(again.why, 'pref-less')
  assert.equal(fs.readFileSync(path.join(ws, pref.FILE), 'utf8'), rawBefore)
  // Unrelated kinds and other time events are not silenced by the greeting decision.
  for (const kind of ['leave', 'due', 'activity-done']) {
    const other = { ...back(T), id: 'other:' + kind, kind }
    const r = expression.decide(other, { now: T, greetingPref: gate })
    assert.notEqual(r.why, 'pref-less', kind + ' is outside greeting scope')
  }
})

test('greeting more shortens only the existing welcome gap by allows().mult: 1.2h ok, just below still welcome-gap; normal 1.2h still gap', (t) => {
  const ws = tmp(t), T = Date.now()
  const got = say(ws, '以后多打招呼', T)
  assert.equal(got.length, 1); assert.equal(got[0].scope, 'greeting'); assert.equal(got[0].action, 'more')
  const gate = effective(ws, T)
  assert.equal(gate.level, 'more'); assert.equal(gate.mult, 0.6)
  const shortened = expression.GAP_MS.back * gate.mult
  assert.equal(expression.GAP_MS.back, 2 * HOUR)
  assert.equal(shortened, 1.2 * HOUR)
  assert.equal(decide(ws, T, { lastSaidAt: T - shortened }).ok, true, 'at 1.2h the more gap is already satisfied')
  const edge = decide(ws, T, { lastSaidAt: T - (shortened - 1) })
  assert.equal(edge.ok, false); assert.equal(edge.why, 'welcome-gap')
  assert.equal(decide(ws, T, { lastSaidAt: T - 90 * 60e3 }).ok, true, '90m is now allowed under more (shorter than the 2h baseline)')
  assert.equal(decide(ws, T, { lastSaidAt: T - 2 * HOUR }).ok, true)
  // Paired normal control on another workspace: same 1.2h age remains blocked.
  const wsNormal = tmp(t)
  const normal = decide(wsNormal, T, { lastSaidAt: T - shortened })
  assert.equal(normal.ok, false); assert.equal(normal.why, 'welcome-gap')
  assert.equal(decide(wsNormal, T, { lastSaidAt: T - 90 * 60e3 }).why, 'welcome-gap')
  // More does not relax the first-welcome baseline or make a too-short absence eligible.
  assert.equal(decide(ws, T, { data: { awayMs: 5 * 60e3, actAgeMs: 0 } }).why, 'too-short')
})

test('paired counterexamples: nudge/proactive/question preferences never affect welcome; scope and scene stay isolated', (t) => {
  const T = Date.now()
  const cases = [
    ['nudge', '以后工作时这类提醒少一点', 'less'],
    ['proactive', '以后安静一点', 'less'],
    ['proactive', '以后多说一点', 'more'],
    ['question', '以后别老追问我', 'less'],
    ['question', '以后多问问我', 'more']
  ]
  for (const [scope, text, action] of cases) {
    const ws = tmp(t)
    const got = say(ws, text, T)
    assert.ok(got.some(x => x.scope === scope && x.action === action), text + ' => ' + JSON.stringify(got))
    assert.equal(effective(ws, T).level, 'normal', scope + '/' + action + ' must not leak into greeting scope')
    assert.equal(decide(ws, T, { lastSaidAt: T - 3 * HOUR }).ok, true)
    assert.equal(decide(ws, T, { lastSaidAt: T - 90 * 60e3 }).why, 'welcome-gap')
  }
  // Greeting less scoped to work only suppresses work-scene welcomes; leisure remains normal.
  const wsWork = tmp(t)
  const got = say(wsWork, '以后工作时不用跟我打招呼', T)
  assert.equal(got.length, 1); assert.equal(got[0].scope, 'greeting'); assert.equal(got[0].scene, 'work')
  assert.equal(decide(wsWork, T, {}, 'work').why, 'pref-less')
  assert.equal(decide(wsWork, T, { lastSaidAt: T - 3 * HOUR }, 'leisure').ok, true)
  assert.equal(decide(wsWork, T, { lastSaidAt: T - 3 * HOUR }, 'other').ok, true)
  // Greeting less in workspace A does not alter workspace B.
  const wsA = tmp(t), wsB = tmp(t)
  assert.equal(say(wsA, '以后不用每次都跟我打招呼', T)[0].action, 'less')
  assert.equal(effective(wsA, T).level, 'less')
  assert.equal(effective(wsB, T).level, 'normal')
  assert.equal(decide(wsB, T, { lastSaidAt: T - 3 * HOUR }).ok, true)
})

test('greeting more never bypasses higher-priority gates: greet-exclusive, just-talked, too-short, hush, sleep, displeasure', (t) => {
  const ws = tmp(t), T = Date.now()
  assert.equal(say(ws, '以后多打招呼', T)[0].action, 'more')
  const gapOk = { lastSaidAt: T - 3 * HOUR }
  assert.equal(decide(ws, T, { ...gapOk, lastGreetAt: T - 60e3 }).why, 'greet-exclusive')
  assert.equal(decide(ws, T, { ...gapOk, lastUserAt: T - 60e3 }).why, 'just-talked')
  assert.equal(decide(ws, T, { ...gapOk, data: { awayMs: 5 * 60e3, actAgeMs: 0 } }).why, 'too-short')
  assert.equal(decide(ws, T, { ...gapOk, hushAllows: () => false }).why, 'hush')
  assert.equal(decide(ws, T, { ...gapOk, sleepQuiet: true }).why, 'sleep')
  assert.equal(decide(ws, T, { ...gapOk, displeasure: 0.8 }).why, 'displeasure')
  assert.equal(decide(ws, T, gapOk).ok, true, 'control: same more preference passes when higher gates are clear')
  // Malformed multiplier is conservative, and more never lengthens the baseline gap.
  assert.equal(expression.decide(back(T), { now: T, lastSaidAt: T - 1.2 * HOUR, greetingPref: { level: 'more', mult: 'bad' } }).ok, true)
  assert.equal(expression.decide(back(T), { now: T, lastSaidAt: T - 1.9 * HOUR, greetingPref: { level: 'more', mult: 3 } }).why, 'welcome-gap')
})

test('lifecycle: temporary greeting request expires, reset restores normal, correction/durable history remains auditable', (t) => {
  const ws = tmp(t), T = Date.now()
  const tempGot = say(ws, '最近不用跟我打招呼', T)
  assert.equal(tempGot.length, 1); assert.equal(tempGot[0].scope, 'greeting'); assert.equal(tempGot[0].action, 'less')
  assert.equal(pref.allows(ws, 'greeting', T + HOUR, { scene: 'any' }).level, 'less')
  assert.equal(pref.allows(ws, 'greeting', T + pref.TTL_MS + 1, { scene: 'any' }).level, 'normal', 'temporary request expires after existing TTL')
  const wsReset = tmp(t)
  assert.equal(say(wsReset, '以后不用每次都跟我打招呼', T)[0].action, 'less')
  assert.equal(pref.allows(wsReset, 'greeting', T + 2 * HOUR, { scene: 'any' }).level, 'less', 'explicit 以后 is durable until superseded')
  const reset = pref.apply(wsReset, { scope: 'greeting', action: 'reset', label: '问候：恢复默认', evidence: '算了，恢复以前那样' }, { now: T + 3 * HOUR })
  assert.equal(reset.ok, true); assert.equal(reset.added.action, 'reset')
  assert.equal(pref.allows(wsReset, 'greeting', T + 4 * HOUR, { scene: 'any' }).level, 'normal')
  assert.equal(decide(wsReset, T + 4 * HOUR, { lastSaidAt: T + 4 * HOUR - 3 * HOUR }).ok, true)
  assert.equal(pref.load(wsReset).items.filter(x => x.scope === 'greeting').length, 2, 'history is retained with supersededBy')
})

test('production greetingPreferenceNow helper reads real stored prefs with conservative fallback and matches decide outcomes', (t) => {
  const start = indexSource.indexOf('function greetingPreferenceNow () {')
  const end = indexSource.indexOf('\nfunction personaCadenceNow ()', start)
  assert.ok(start >= 0 && end > start, 'production helper slice present')
  const helperSource = indexSource.slice(start, end)
  const ws = tmp(t)
  const context = {
    curWsDir: ws,
    spark: { readGates: () => ({ gameOn: false }) },
    require: (id) => id === './interactionPref' ? pref : (() => { throw new Error('unexpected require ' + id) })()
  }
  vm.createContext(context)
  vm.runInContext(helperSource + '\nthis.readGreeting = greetingPreferenceNow', context)
  const now = Date.now()
  assert.equal(context.readGreeting().level, 'normal')
  assert.equal(say(ws, '以后不用每次都跟我打招呼', now)[0].action, 'less')
  const less = context.readGreeting()
  assert.equal(less.level, 'less'); assert.equal(less.scene, pref.sceneNow({ gaming: false }))
  assert.equal(expression.decide(back(now), { now, lastUserAt: 0, lastSaidAt: 0, lastGreetAt: 0, greetingPref: less }).why, 'pref-less')

  const wsMore = tmp(t)
  context.curWsDir = wsMore
  assert.equal(say(wsMore, '以后多打招呼', now)[0].action, 'more')
  const more = context.readGreeting()
  assert.equal(more.level, 'more'); assert.equal(more.mult, 0.6)
  assert.equal(expression.decide(back(now), { now, lastSaidAt: now - 90 * 60e3, greetingPref: more }).ok, true)
  assert.equal(expression.decide(back(now), { now, lastSaidAt: now - 90 * 60e3, greetingPref: { level: 'normal', mult: 1 } }).why, 'welcome-gap')

  // Unavailable workspace and dependency failure fall back to normal, never to less/more.
  context.curWsDir = ''
  assert.equal(context.readGreeting().level, 'normal')
  context.require = () => { throw new Error('read unavailable') }
  const broken = context.readGreeting()
  assert.equal(broken.level, 'normal'); assert.equal(broken.mult, 1)
})

test('production wiring: nudge tick back lane passes greetingPreferenceNow into the single expression.decide and drops through existing path', () => {
  assert.match(indexSource.slice(indexSource.indexOf('const decideNow = () => expression.decide(cand, {'),
    indexSource.indexOf('const gate = decideNow()')), /lastGreetAt:\s*welcomeGreetAt,\s*greetingPref:\s*greetingPreferenceNow\(\)/)
  const nudge = indexSource.slice(indexSource.indexOf('const decideNow = () => expression.decide(cand, {'), indexSource.indexOf('const gate2 = again.ok'))
  assert.ok(nudge.includes('if (!gate.ok) drop(gate.why)'), 'not-ok retires the existing candidate without catch-up')
  assert.ok(indexSource.includes("sayProactive(text, { kind: 'welcome', returnEventId: cand.id })"), 'real welcome producer remains the consumer')
  assert.ok(indexSource.includes('function greetingPreferenceNow ()'), 'helper lives in production host')
  assert.equal((indexSource.match(/greetingPref:\s*greetingPreferenceNow\(\)/g) || []).length, 1, 'single hook in nudge tick, not a parallel engine')
  assert.ok(!indexSource.includes("'pref-less'"), 'drop reason comes from expression.decide, not duplicated at caller')
})
