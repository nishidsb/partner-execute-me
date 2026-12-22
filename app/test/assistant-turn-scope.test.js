'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { createTurnScope, createTurnSink } = require('../src/main/assistant/turnScope')

test('a turn keeps its original role workspace and becomes stale after a role switch', () => {
  let currentRole = 'role-a'
  let generation = 3
  const workspaces = { 'role-a': '/workspace/a', 'role-b': '/workspace/b' }
  const scope = createTurnScope(currentRole, id => workspaces[id], generation)

  currentRole = 'role-b'
  generation++
  assert.equal(scope.roleId, 'role-a')
  assert.equal(scope.workspace, '/workspace/a')
  assert.equal(scope.isCurrent(currentRole, generation), false)
  assert.equal(Object.isFrozen(scope), true)
})

test('switching away and back does not revive an older asynchronous turn', () => {
  let currentRole = 'role-a'
  let generation = 0
  const scope = createTurnScope(currentRole, id => '/workspace/' + id, generation)
  currentRole = 'role-b'; generation++
  currentRole = 'role-a'; generation++
  assert.equal(scope.isCurrent(currentRole, generation), false)
})

test('a pending turn cannot publish late tool events after switching roles', () => {
  let currentRole = 'role-a'
  let generation = 8
  const scope = createTurnScope(currentRole, id => '/workspace/' + id, generation)
  const sent = []
  const publish = createTurnSink(scope, () => ({ roleId: currentRole, generation }), name => sent.push(name))

  assert.equal(publish('read_file'), true)
  currentRole = 'role-b'
  generation++
  assert.equal(publish('write_file'), false)
  assert.deepEqual(sent, ['read_file'])
})

test('main chat gates async output and memory writes by the captured turn identity', () => {
  const source = fs.readFileSync(path.join(__dirname, '../src/main/assistant/index.js'), 'utf8')
  assert.match(source, /const turnScope = require\('\.\/turnScope'\)\.createTurnScope\(cfgMod\.getConfig\(\)\.currentRole, workspaceDirFor, roleGeneration\)/)
  assert.match(source, /let roleGeneration = 0/)
  assert.match(source, /roleGeneration\+\+/)
  assert.match(source, /getSession\(turnScope\.roleId\)/)
  assert.match(source, /if \(!turnIsCurrent\(\)\) return staleTurn\(\)/)
  assert.match(source, /if \(turnIsCurrent\(\)\) bcastAll\('assistant:delta'/)
  assert.match(source, /const toolEvent = require\('\.\/turnScope'\)\.createTurnSink\(/)
  assert.match(source, /onTool: toolEvent/)
  assert.match(source, /memoryExtract\(turnScope\.roleId, t, r\.content, r\.sourceUserAt\)/)
  assert.match(source, /const ws = turnScope\.workspace/)
  assert.match(source, /if \(!turnIsCurrent\(\)\) \{\s*chatResult = 'cancelled'/)
})
