'use strict'

const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const test = require('node:test')
const { createDreamRunScope } = require('../src/main/companion/dreamRunScope')

function deferred () {
  let resolve
  const promise = new Promise((r) => { resolve = r })
  return { promise, resolve }
}

test('dream generation drops a late result after role/workspace changes', async () => {
  let current = { roleId: 'role-a', workspace: '/work/a' }
  const scope = createDreamRunScope({ currentScope: () => current })
  const lease = scope.begin(current)
  const gate = deferred()
  const started = deferred()
  const generated = scope.generate(lease.token, async (captured) => {
    started.resolve(captured)
    await gate.promise
    return 'dream result'
  })
  assert.deepEqual(await started.promise, { roleId: 'role-a', workspace: '/work/a' })

  current = { roleId: 'role-b', workspace: '/work/b' }
  gate.resolve()

  assert.deepEqual(await generated, { ok: false, error: 'stale-scope' })
  let writes = 0
  assert.deepEqual(scope.commit(lease.token, () => { writes++ }), { ok: false, error: 'stale-scope' })
  assert.equal(writes, 0)
  scope.end(lease.token)
})

test('dream lease is invalidated by stop and does not allow a new run while old generation is pending', async () => {
  let current = { roleId: 'role-a', workspace: '/work/a' }
  const scope = createDreamRunScope({ currentScope: () => current })
  const lease = scope.begin(current)
  assert.equal(lease.ok, true)
  assert.equal(scope.begin(current).error, 'busy')
  const gate = deferred()
  const started = deferred()
  const generated = scope.generate(lease.token, async () => { started.resolve(); await gate.promise; return 42 })
  await started.promise
  scope.invalidate()
  gate.resolve()
  assert.deepEqual(await generated, { ok: false, error: 'stale-scope' })
  assert.equal(scope.isCurrent(lease.token), false)
  scope.end(lease.token)
  assert.equal(scope.begin(current).ok, true)
})

test('dream host freezes scope and uses it for all post-generation writes', () => {
  const host = fs.readFileSync(path.join(__dirname, '../src/main/companion/index.js'), 'utf8')
  const runner = fs.readFileSync(path.join(__dirname, '../src/main/companion/dreamJobRunner.js'), 'utf8')
  const start = host.indexOf('async function dreamRun (reason) {')
  const end = host.indexOf('\n/** 做梦调度', start)
  assert.ok(start >= 0 && end > start, 'dreamRun source is located')
  const body = host.slice(start, end)
  assert.match(body, /const capturedScope = Object\.freeze\(\{ workspace: curWsDir, roleId: curRoleId\(\) \}\)/)
  assert.match(body, /dreamJobs\.findRecoverable\(capturedScope\)/, 'an unfinished job is discoverable across calendar days')
  assert.match(body, /dreamRunScope\.begin\(capturedScope\)/)
  assert.match(body, /dreamRunScope\.generate\(token/)
  assert.match(body, /dreamJobRunner\.runDreamJob/)
  assert.match(body, /commit:fn=>dreamRunScope\.commit\(token,fn\)/)
  assert.match(runner, /enqueueReview\(prepared\.entries, currentScope \|\| scope\)/)
  assert.match(runner, /habitAging\(workspace\)/)
  assert.match(runner, /self\.patchStateReceipt\(currentScope\?\.workspace \|\| workspace,/)
  assert.match(runner, /dream-state-save-failed/, 'only a confirmed source-scoped state save may finish the dream')
  const syncStart = host.indexOf('function syncInner (char) {')
  const syncEnd = host.indexOf('\n}', syncStart)
  assert.ok(syncStart >= 0 && syncEnd > syncStart, 'role synchronization remains in its production owner')
  const syncBody = host.slice(syncStart, syncEnd)
  assert.match(syncBody, /if \(!char\) return/)
  assert.ok(syncBody.indexOf('if (!char) return') < syncBody.indexOf('dreamRunScope.invalidate()'),
    'role switch invalidates late dream work only after confirming a real next role')
  const stopStart = host.indexOf('function stop () {')
  const stopEnd = host.indexOf('\n}', stopStart)
  assert.ok(stopStart >= 0 && stopEnd > stopStart, 'companion stop remains in its production owner')
  assert.match(host.slice(stopStart, stopEnd), /dreamRunScope\.invalidate\(\)/,
    'shutdown invalidates any pending dream generation')
})
