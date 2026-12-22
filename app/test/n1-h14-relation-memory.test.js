'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const relation = require('../src/main/companion/relationMemory')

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
