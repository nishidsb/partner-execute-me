'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const crypto = require('node:crypto')
const relation = require('../src/main/companion/relationMemory')
const source = require('../src/main/profile/impressionSource')
const sha = (v) => crypto.createHash('sha256').update(String(v)).digest('hex')

test('relationMemory: chronology wins over input order; equal timestamps cannot supersede', () => {
  const now = Date.now()
  const old = {id: 'old-current', text: '他现在喜欢喝咖啡了', observedAt: now - 1000, date: '2026-12-22'}
  const newer = {id: 'newer-negative', text: '他不喜欢喝咖啡', observedAt: now, date: '2026-12-22'}
  for (const pair of [[old, newer], [newer, old]]) {
    const theme = relation.clusterGroups(pair, now).find(x => x.conceptIds.includes('coffee'))
    assert.equal(theme.state, 'conflict')
    assert.equal(theme.rows.some(x => x.superseded), false)
  }
  for (const pair of [[old, {...newer, observedAt: old.observedAt}], [{...newer, observedAt: old.observedAt}, old]]) {
    const theme = relation.clusterGroups(pair, now).find(x => x.conceptIds.includes('coffee'))
    assert.equal(theme.state, 'conflict')
    assert.equal(theme.rows.some(x => x.superseded), false)
  }
})

test('relationMemory: negative-to-positive current correction is symmetric and supersedes only opposite evidence', () => {
  const now = Date.now()
  const out = relation.clusterGroups([
    { id: 'old', date: '2026-12-20', text: '他不喜欢喝咖啡', observedAt: now - 2 * 86400000 },
    { id: 'new', date: '2026-12-22', text: '他现在喜欢喝咖啡了', observedAt: now }
  ], now).find((x) => x.conceptIds.includes('coffee'))
  assert.ok(out)
  assert.equal(out.state, 'current')
  assert.equal(out.polarity, 1)
  assert.ok(out.rows.some((r) => r.polarity === -1 && r.superseded === true))
  assert.ok(out.rows.some((r) => r.polarity === 1 && r.superseded !== true))
})

test('relationMemory: dated current declaration can supersede an older source without observedAt in a direct projection fixture', () => {
  const now = Date.now()
  const out = relation.clusterGroups([
    { id: 'old', date: '2026-12-20', text: '他不喜欢喝咖啡' },
    { id: 'new', date: '2026-12-22', text: '他现在喜欢喝咖啡' }
  ], now).find((x) => x.conceptIds.includes('coffee'))
  assert.equal(out.state, 'current')
  assert.equal(out.polarity, 1)
})

test('relationMemory: a positive row without an explicit current transition remains a conflict', () => {
  const now = Date.now()
  const out = relation.clusterGroups([
    { id: 'old', date: '2026-12-20', text: '他不喜欢喝咖啡', observedAt: now - 86400000 },
    { id: 'new', date: '2026-12-22', text: '他喜欢喝咖啡', observedAt: now }
  ], now).find((x) => x.conceptIds.includes('coffee'))
  assert.ok(out)
  assert.equal(out.state, 'conflict')
  assert.deepEqual(new Set(out.rows.filter((r) => !r.superseded).map((r) => r.polarity)), new Set([-1, 1]))
})

test('relationMemory: verified relationship dimensions project continuity hints without a second store', () => {
  const now = Date.now()
  const rows = [
    { id: 'a', date: '2026-12-20', text: '他说交流时希望我先听完再给建议', observedAt: now },
    { id: 'b', date: '2026-12-21', text: '他说交流时希望我先听完再给建议', observedAt: now }
  ]
  const groups = relation.clusterGroups(rows, now)
  const communication = groups.find((x) => x.relationKinds.includes('communication'))
  assert.ok(communication)
  assert.equal(communication.state, 'formed')
  assert.ok(communication.rows.every((r) => r.relation === 'communication'))

  const boundary = relation.clusterGroups([
    { id: 'x', date: '2026-12-22', text: '我们的边界是不要催问', observedAt: now }
  ], now).find((x) => x.relationKinds.includes('boundary'))
  assert.ok(boundary)
  assert.equal(boundary.rows[0].relation, 'boundary')
})

test('relationMemory: sealed relationship source projects and revoked source disappears', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ryza-rel-sealed-'))
  try {
    const roleId = 'role-a'; const workspace = path.resolve(root); const text = '我们已经说好睡前互道晚安'
    const observedAt = Date.now(); const turnText = '我和你已经说好睡前互道晚安'
    const s = { schema: 2, id: 'sealed-relation-0001', version: 1, roleId, workspace, textSha256: sha(text), evidence: { kind: 'explicit', turnSha256: sha(turnText), quoteSha256: sha(text), observedAt } }
    const meta = { schema: 2, roleId, workspace, revision: 1, operationId: 'sealed-op-0001', sources: [s] }
    const raw = ['# 她记下的他（她自己的观察，不是数据）', '', source.MARK_V2 + Buffer.from(JSON.stringify(meta)).toString('base64url') + ' -->', '', '- [2026-12-22] ' + text, ''].join('\n')
    fs.mkdirSync(path.join(root, 'pc'), { recursive: true }); fs.writeFileSync(path.join(root, 'pc', 'impression.md'), raw)
    const memory = { profileState: () => ({ ok: true, operations: [] }) }
    const out = relation.build({ wsDir: workspace, roleId, userText: '睡前怎么相处？', memory, now: observedAt })
    assert.ok(out.themes.some((x) => x.relationKinds.includes('commitment')))
    const revoked = { profileState: () => ({ ok: true, operations: [{ state: 'applied', plan: { removedSources: [s] } }] }) }
    assert.equal(relation.build({ wsDir: workspace, roleId, userText: '睡前怎么相处？', memory: revoked, now: observedAt }).count, 0)
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})
