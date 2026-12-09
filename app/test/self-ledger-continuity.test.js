'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'ryza-self-ledger-'))
const electronPath = require.resolve('electron')
const oldElectron = require.cache[electronPath]
require.cache[electronPath] = {
  id: electronPath,
  filename: electronPath,
  loaded: true,
  exports: { app: { getPath: () => userData } }
}

const modulePath = require.resolve('../src/main/companion/selfLedger')
let ledger = require(modulePath)

test('selfLedger persists local date and role across reload, and isolates unscoped legacy events', () => {
  ledger._reset()
  const at = new Date(2026, 10, 26, 23, 55).getTime()
  assert.equal(ledger.record('我把角色甲的草稿整理好了', { roleId: 'ryza', at }), true)

  const file = path.join(userData, 'self-ledger.jsonl')
  const persisted = JSON.parse(fs.readFileSync(file, 'utf8').trim())
  assert.equal(persisted.roleId, 'ryza')
  assert.equal(persisted.at, at)
  fs.appendFileSync(file, JSON.stringify({ at: at - 86400000, text: '以前的未归属事件' }) + '\n')

  delete require.cache[modulePath]
  ledger = require(modulePath)
  const nextAt = at + 6 * 60000
  ledger.record('我看了角色乙的收藏', { roleId: 'other-role', at: nextAt })

  assert.deepEqual(ledger.recentForContext(10, { roleId: 'ryza' }), [
    '[2026-11-26 23:55] 我把角色甲的草稿整理好了'
  ])
  assert.deepEqual(ledger.recentForContext(10, { roleId: 'other-role' }), [
    '[2026-11-27 00:01] 我看了角色乙的收藏'
  ])
  assert.equal(ledger.recentForContext(10, { roleId: 'third-role' }).length, 0)
  assert.ok(ledger.recentForContext(10).some(line => line.endsWith('以前的未归属事件')))
})

test.after(() => {
  delete require.cache[modulePath]
  if (oldElectron) require.cache[electronPath] = oldElectron
  else delete require.cache[electronPath]
  fs.rmSync(userData, { recursive: true, force: true })
})
