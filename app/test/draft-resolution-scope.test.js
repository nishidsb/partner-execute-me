'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const dpt = require('../src/main/companion/draftPoint')
const { createDraftResolver } = require('../src/main/companion/draftResolution')

function deferred () {
  let resolve
  const promise = new Promise(r => { resolve = r })
  return { promise, resolve }
}

test('a role switch during draft adoption keeps disk writes and completion events in the originating workspace', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ryza-draft-scope-'))
  const wsA = path.join(root, 'role-a')
  const wsB = path.join(root, 'role-b')
  const fileA = path.join(wsA, 'her-space', 'draft.md')
  const fileB = path.join(wsB, 'her-space', 'draft.md')
  fs.mkdirSync(path.dirname(fileA), { recursive: true })
  fs.mkdirSync(path.dirname(fileB), { recursive: true })
  fs.writeFileSync(fileA, 'A 新版')
  fs.writeFileSync(fileB, 'B 新版')

  const stateA = dpt.newState()
  const stateB = dpt.newState()
  assert.equal(dpt.openChoice(stateA, {
    ws: wsA,
    roleId: 'role-a',
    docId: 'draft.md',
    baseRev: dpt.hash8('A 新版'),
    aBody: 'A 原稿',
    bBody: 'A 新版',
    prefer: 'b',
    now: 1000
  }).ok, true)

  let current = { roleId: 'role-a', workspace: wsA, generation: 4 }
  const events = []
  const readStarted = deferred()
  const allowRead = deferred()
  const currentScope = () => current
  const resolver = createDraftResolver({
    dpt,
    now: () => 1001,
    captureScope: (requested, isCurrent) => {
      const active = currentScope()
      if (typeof isCurrent === 'function' && !isCurrent()) return null
      if (requested && (requested.roleId !== active.roleId || requested.workspace !== active.workspace)) return null
      return { ...active, state: active.roleId === 'role-a' ? stateA : stateB }
    },
    isCurrent: scope => scope.roleId === current.roleId && scope.workspace === current.workspace && scope.generation === current.generation,
    persist: (state, scope) => dpt.save(state, {
      dir: scope.workspace,
      writeFile: (file, contents) => {
        fs.mkdirSync(path.dirname(file), { recursive: true })
        fs.writeFileSync(file, contents)
      }
    }),
    broadcast: (scope, payload) => events.push({ roleId: scope.roleId, payload }),
    adopt: async (choice, state, scope) => {
      const abs = path.join(scope.workspace, 'her-space', choice.docId)
      return dpt.adoptChoice(state, {
        choice,
        abs,
        now: 1002,
        io: {
          readAbs: async () => {
            readStarted.resolve()
            await allowRead.promise
            return fs.readFileSync(abs, 'utf8')
          },
          commit: async ({ before, next }) => {
            const actual = fs.readFileSync(abs, 'utf8')
            if (actual !== before) return { ok: false, why: 'conflict' }
            fs.writeFileSync(abs, next)
            return { ok: true, wrote: actual !== next }
          }
        }
      })
    }
  })
  const turnScope = { roleId: 'role-a', workspace: wsA, generation: 4 }
  const isCurrent = () => turnScope.roleId === current.roleId && turnScope.workspace === current.workspace && turnScope.generation === current.generation
  const pending = resolver({ by: 'button-a', scope: turnScope, isCurrent })

  await readStarted.promise
  current = { roleId: 'role-b', workspace: wsB, generation: 5 }
  allowRead.resolve()
  const result = await pending

  assert.equal(result.stale, true)
  assert.equal(result.adoption.ok, true)
  assert.equal(fs.readFileSync(fileA, 'utf8'), 'A 原稿')
  assert.equal(fs.readFileSync(fileB, 'utf8'), 'B 新版')
  assert.deepEqual(events.map(e => e.roleId), ['role-a'])
  assert.equal(stateA.choices[0].adopted.state, 'done')
  assert.equal(stateB.choices.length, 0)
})

