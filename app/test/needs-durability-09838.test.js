'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), crypto = require('node:crypto')
const { execFileSync } = require('node:child_process')
const modulePath = process.env.NEEDS_DURABILITY_BEFORE || require.resolve('../src/main/companion/needs')
const needs = require(modulePath)
const autonomy = require('../src/main/companion/autonomy')
const evidence = []
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'needs-09838-'))
const file = ws => path.join(ws, 'needs-state.json')
const read = ws => JSON.parse(fs.readFileSync(file(ws), 'utf8'))
const digest = value => crypto.createHash('sha256').update(value).digest('hex')
const seed = (ws, state = {}) => {
  const value = { t: 1000000, curiosity: 10, share: 95, boredom: 50, deflated: 0, ...state }
  assert.equal(needs.saveState(ws, value), true)
  return value
}
function fault (ws, kind, run, { always = false, onWrite } = {}) {
  const original = { write: fs.writeFileSync, rename: fs.renameSync, read: fs.readFileSync }
  let count = 0
  const canonical = p => { const value = path.resolve(String(p)); return process.platform === 'win32' ? value.toLowerCase() : value }
  const target = p => canonical(p).startsWith(canonical(file(ws)))
  const denied = () => Object.assign(new Error('fixture EACCES ' + kind), { code: 'EACCES' })
  fs.writeFileSync = function (p, data, options) {
    if (target(p) && (kind === 'write' || kind === 'partial') && (!count || always)) {
      count++
      if (kind === 'partial') original.write.call(fs, p, String(data).slice(0, 9), options)
      throw denied()
    }
    const result = original.write.call(fs, p, data, options)
    if (target(p) && onWrite) onWrite(p, original)
    return result
  }
  fs.renameSync = function (a, b) {
    if (target(b) && kind === 'rename' && (!count || always)) { count++; throw denied() }
    return original.rename.call(fs, a, b)
  }
  fs.readFileSync = function (p, ...args) {
    if (canonical(p) === canonical(file(ws)) && kind === 'read' && (!count || always)) { count++; throw denied() }
    return original.read.call(fs, p, ...args)
  }
  try { return { value: run(), failures: count } } finally {
    fs.writeFileSync = original.write; fs.renameSync = original.rename; fs.readFileSync = original.read
  }
}
function instance (ws, options = {}) { return needs.create({ wsDir: () => ws, now: () => 1000000, ...options }) }
function cleanup (ws) { fs.rmSync(ws, { recursive: true, force: true }) }

for (const kind of ['write', 'partial', 'rename']) {
  test(kind + ' failure preserves bytes, returns explicit receipt and retains one candidate across reset', () => {
    const ws = tmp(), logs = []
    try {
      seed(ws); const before = fs.readFileSync(file(ws), 'utf8')
      const n = instance(ws, { log: line => logs.push(line) })
      const got = fault(ws, kind, () => n.discharge('chat'))
      assert.equal(got.failures, 1); assert.equal(got.value.share, 10); assert.equal(got.value.boredom, 35)
      assert.equal(got.value.ok, false); assert.equal(got.value.committed, false); assert.equal(got.value.pending, true)
      assert.equal(got.value.operationApplied, true)
      assert.equal(got.value.commitReceipt.durableState.share, 95)
      assert.equal(fs.readFileSync(file(ws), 'utf8'), before)
      assert.ok(logs.every(line => !line.startsWith('[needs] 泄压(')), 'no ordinary persistence-success log')
      assert.match(logs.at(-1), /未持久化/)
      assert.deepEqual(fs.readdirSync(ws), ['needs-state.json'], 'partial temporary files cleaned')
      n.reset()
      const goal = fault(ws, kind, () => n.goalBlock(), { always: true })
      assert.doesNotMatch(goal.value, /攒了几件/, 'same-process reset keeps actual chat discharge')
      assert.equal(n.commitReceipt().committed, false)
      const retried = n.retry()
      assert.equal(retried.committed, true); assert.equal(retried.pending, false)
      assert.equal(retried.boredom, 35, 'retry writes candidate; it does not discharge again to20')
      assert.equal(read(ws).share, 10); assert.equal(read(ws).boredom, 35)
      assert.equal(instance(ws).status().share, 10, 'new instance reloads actual durable result')
      evidence.push({ scenario: kind, failedReceipt: got.value.commitReceipt, retriedReceipt: retried.commitReceipt, finalState: read(ws) })
    } finally { cleanup(ws) }
  })
}

test('pending candidates stay in their workspace across role switches without requiring reset', () => {
  const parent = tmp(), a = path.join(parent, 'a'), b = path.join(parent, 'b')
  fs.mkdirSync(a); fs.mkdirSync(b)
  try {
    seed(a); seed(b, { curiosity: 80, share: 10 }); const beforeB = fs.readFileSync(file(b), 'utf8')
    let current = a; const n = needs.create({ wsDir: () => current, now: () => 1000000 })
    assert.equal(fault(a, 'rename', () => n.discharge('chat')).value.pending, true)
    current = b
    assert.equal(n.status().curiosity, 80)
    assert.equal(fs.readFileSync(file(b), 'utf8'), beforeB)
    current = a; n.reset()
    assert.equal(n.retry().boredom, 35)
    assert.equal(read(a).share, 10); assert.equal(read(b).curiosity, 80)
  } finally { cleanup(parent) }
})

test('pending map is bounded and cannot silently evict an earlier uncommitted workspace', () => {
  const parent = tmp(); let current = ''
  try {
    const n = needs.create({ wsDir: () => current, now: () => 1000000 })
    for (let i = 0; i < 33; i++) {
      current = path.join(parent, String(i)); fs.mkdirSync(current); seed(current)
      const result = fault(current, 'rename', () => n.discharge('chat')).value
      assert.equal(result.pending, i < 32)
      assert.equal(result.operationApplied, i < 32)
      if (i === 32) assert.equal(result.commitReceipt.reason, 'pending-capacity')
    }
    current = path.join(parent, '0'); n.reset()
    assert.equal(n.retry().boredom, 35, 'first candidate retained rather than evicted')
  } finally { cleanup(parent) }
})

for (const body of ['{broken', 'null', '[]', '{}', '{"t":1,"curiosity":"bad","share":2,"boredom":3}']) {
  test('invalid existing ledger is never overwritten: ' + body, () => {
    const ws = tmp()
    try {
      fs.writeFileSync(file(ws), body)
      const n = instance(ws)
      const tick = n.state({ hasTopics: true })
      assert.equal(tick.committed, false); assert.equal(tick.commitReceipt.reason, 'invalid-ledger')
      assert.equal(n.discharge('chat').operationApplied, false)
      assert.equal(needs.saveState(ws, needs.newState(1000000)), false)
      assert.equal(fs.readFileSync(file(ws), 'utf8'), body)
    } finally { cleanup(ws) }
  })
}

test('unreadable ledger reports failure and never overwrites last valid file', () => {
  const ws = tmp()
  try {
    seed(ws); const before = fs.readFileSync(file(ws), 'utf8'), n = instance(ws)
    const result = fault(ws, 'read', () => n.discharge('chat'), { always: true })
    assert.equal(result.value.committed, false); assert.equal(result.value.operationApplied, false)
    assert.equal(result.value.commitReceipt.reason, 'read-failed')
    assert.equal(fs.readFileSync(file(ws), 'utf8'), before)
    n.reset(); assert.equal(n.state().share, 95)
  } finally { cleanup(ws) }
})

test('stale loaded and in-write revisions cannot overwrite another writer', () => {
  const ws = tmp()
  try {
    seed(ws); const n = instance(ws); n.state()
    const other = { ...read(ws), share: 65 }
    assert.equal(needs.saveState(ws, other), true)
    const result = n.discharge('chat')
    assert.equal(result.committed, false); assert.equal(result.commitReceipt.reason, 'ledger-changed')
    assert.equal(read(ws).share, 65)
    assert.equal(n.retry().committed, false, 'retry cannot overwrite newer revision')
    const fresh = instance(ws); let changed = false
    const raced = fault(ws, 'none', () => fresh.discharge('chat'), { onWrite: (_p, original) => {
      if (!changed) { changed = true; original.write.call(fs, file(ws), JSON.stringify({ ...other, share: 45 })) }
    } }).value
    assert.equal(raced.commitReceipt.reason, 'ledger-changed'); assert.equal(read(ws).share, 45)
    assert.deepEqual(fs.readdirSync(ws), ['needs-state.json'])
  } finally { cleanup(ws) }
})

test('missing files initialize, legacy deflated-free files load, invalid updates fail and throwing logs cannot reapply discharge', () => {
  const ws = tmp()
  try {
    const absent = needs.loadState(ws, 0, { receipt: true })
    assert.equal(absent.ok, true); assert.equal(absent.exists, false)
    assert.equal(needs.saveState(ws, { t: 0, curiosity: 10, share: 20, boredom: 30 }), true)
    assert.equal(needs.loadState(ws, 0).deflated, 0)
    assert.equal(needs.saveStateReceipt(ws, null).reason, 'invalid-state')
    assert.equal(needs.saveStateReceipt('', needs.newState(0)).reason, 'workspace-unavailable')
    const n = needs.create({ wsDir: () => ws, now: () => 0, log: () => { throw Error('fixture log failed') } })
    const result = n.discharge('chat')
    assert.equal(result.committed, true); assert.equal(result.boredom, 15)
    assert.equal(n.retry().boredom, 15)
    assert.deepEqual(Object.keys(result).sort(), ['boredom', 'curiosity', 'deflated', 'share', 't'])
  } finally { cleanup(ws) }
})

test('same-process reset and real runFree prompt use pending interaction; independent processes see only committed state', async () => {
  const ws = tmp(); const systems = []
  try {
    seed(ws, { boredom: 20 }); const n = instance(ws)
    assert.equal(fault(ws, 'write', () => n.discharge('chat')).value.share, 10)
    assert.equal(read(ws).share, 95)
    n.reset()
    const sameProcessGoal = fault(ws, 'rename', () => n.goalBlock(), { always: true }).value
    // A separate Node process cannot see this instance's pending snapshot.
    const probe = `const n=require(process.argv[1]);const state=n.loadState(process.argv[2],1000000);process.stdout.write(JSON.stringify({state,goal:n.goalBlockOf(state)}))`
    const restarted = JSON.parse(execFileSync(process.execPath, ['-e', probe, modulePath, ws], { encoding: 'utf8' }))
    const restartedGoal = restarted.goal
    const run = async goalBlock => autonomy.runFree({
      llm: { chatStream: async input => { systems.push(input.messages[0].content); return { content: 'この資料は次に読むところから確かめたい。', toolResults: [] } } },
      llmCfg: { baseUrl: 'fixture://no-network', model: 'controlled-no-model' },
      cua: { invoke: async () => { throw Error('no desktop actions') } },
      userBack: () => false, journal: () => {}, openUrl: async () => { throw Error('no URL opens') }, log: () => {}, tastes: [], goalBlock
    })
    assert.equal((await run(sameProcessGoal)).ok, true)
    const firstCount = systems.length
    assert.ok(firstCount > 0); assert.ok(systems.every(system => !system.includes('你攒了几件有意思的事还没讲给他听')))
    assert.equal((await run(restartedGoal)).ok, true)
    assert.ok(systems.slice(firstCount).every(system => system.includes('你攒了几件有意思的事还没讲给他听')))
    assert.equal(n.retry().committed, true)
    const afterRetry = JSON.parse(execFileSync(process.execPath, ['-e', probe, modulePath, ws], { encoding: 'utf8' }))
    assert.equal(afterRetry.state.share, 10)
    assert.doesNotMatch(afterRetry.goal, /攒了几件/)
    evidence.push({ scenario: 'real-autonomy-provider', sameProcessGoal, restartedGoal, controlledProviderCalls: systems.length,
      sameProcessSystemsSha256: systems.slice(0, firstCount).map(digest), restartedSystemsSha256: systems.slice(firstCount).map(digest),
      childProcessBeforeRetry: restarted, childProcessAfterRetry: afterRetry,
      limitation: 'Independent Node reload proves only durable state survives. Controlled adapter, zero model/network requests.' })
  } finally { cleanup(ws) }
})

test.after(() => {
  if (process.env.NEEDS_DURABILITY_EVIDENCE) fs.writeFileSync(process.env.NEEDS_DURABILITY_EVIDENCE, JSON.stringify({ evidence, modelRequests: 0, networkRequests: 0, desktopActions: 0 }, null, 2))
})
