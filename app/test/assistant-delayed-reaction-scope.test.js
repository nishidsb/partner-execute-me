'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')

function deferred () {
  let resolve
  const promise = new Promise(r => { resolve = r })
  return { promise, resolve }
}

function host () {
  // Execute the production handler, holding its first async dependency so the
  // captured reaction timer can cross a role switch without loading Electron.
  const source = fs.readFileSync(path.join(__dirname, '../src/main/assistant/index.js'), 'utf8')
  const start = source.indexOf('async function handleSend (')
  const end = source.indexOf('/** 切换激活角色', start)
  assert.ok(start >= 0 && end > start)
  let currentRole = 'role-a'
  const draft = deferred()
  const timers = []
  const actions = []
  const companion = {
    onUserSpoke () {},
    moodNow: () => 0.6,
    draftResolve: () => draft.promise
  }
  const petBridge = {
    wishWordsIn: () => [],
    moodActsIn: () => ['害羞'],
    invoke: (name, args) => {
      actions.push({ roleId: currentRole, name, actions: [...args.actions] })
      return Promise.resolve({ played: args.actions })
    }
  }
  const context = vm.createContext({
    ready: true,
    cfgMod: { getConfig: () => ({ currentRole }) },
    workspaceDirFor: id => '/workspace/' + id,
    roleGeneration: 0,
    replySendGeneration: 0,
    cancelDefer () {}, touchBuf: [], log () {},
    getSession: () => ({ session: {} }),
    setTimeout: (fn, ms) => { timers.push({ fn, ms }); return { unref () {} } },
    require: name => {
      if (name === '../companion/inferBus') return { singleton: { cancelBackground () {}, isGameActiveNow: () => false } }
      if (name === './turnScope') return require('../src/main/assistant/turnScope')
      if (name === '../companion') return companion
      if (name === '../petBridge') return petBridge
      throw new Error('unexpected dependency: ' + name)
    }
  })
  vm.runInContext(source.slice(start, end) + '\nglobalThis.send = handleSend', context)
  return {
    actions,
    timers,
    send: () => context.send(null, '你写的文章真好，我很喜欢'),
    switchRole: id => { currentRole = id; context.roleGeneration++ },
    release: () => draft.resolve({ ok: false, why: 'no-choice' })
  }
}

test('production delayed emotional action still runs for its current role turn', async () => {
  const h = host()
  const pending = h.send()
  assert.equal(h.timers.length, 1)
  assert.equal(h.timers[0].ms, 1200)
  assert.equal(h.actions.length, 0)
  h.timers[0].fn()
  assert.deepEqual(h.actions, [{ roleId: 'role-a', name: 'pet_act', actions: ['害羞'] }])
  h.switchRole('role-b')
  h.release()
  assert.equal((await pending).stale, true)
})

test('production delayed emotional action is discarded after switching roles', async () => {
  const h = host()
  const pending = h.send()
  h.switchRole('role-b')
  h.release()
  assert.equal((await pending).stale, true)
  h.timers[0].fn()
  assert.deepEqual(h.actions, [])
})

test('switching away and back cannot revive the old production emotional action', async () => {
  const h = host()
  const pending = h.send()
  h.switchRole('role-b')
  h.switchRole('role-a')
  h.release()
  assert.equal((await pending).stale, true)
  h.timers[0].fn()
  assert.deepEqual(h.actions, [])
})

test('a newer same-role request retires the prior delayed reaction without retiring its own', async () => {
  const h = host()
  const first = h.send()
  const second = h.send()
  assert.equal(h.timers.length, 2)
  h.timers[0].fn()
  assert.deepEqual(h.actions, [], 'the old request epoch cannot act in a newer same-role conversation')
  h.timers[1].fn()
  assert.deepEqual(h.actions, [{ roleId: 'role-a', name: 'pet_act', actions: ['害羞'] }])
  h.switchRole('role-b')
  h.release()
  assert.equal((await first).stale, true)
  assert.equal((await second).stale, true)
})
