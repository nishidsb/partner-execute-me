'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'ryza-memory-summary-'))
const electronPath = require.resolve('electron')
require.cache[electronPath] = {
  id: electronPath,
  filename: electronPath,
  loaded: true,
  exports: { app: { getPath: () => userData } }
}

const memory = require('../src/main/companion/memory')
const revision = require('../src/shared/memoryRevision.cjs')
const DAY = 86400000

function writeLedger (roleId, events) {
  const dir = path.join(userData, 'companion', roleId)
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'memory.json'), JSON.stringify({
    seq: Math.max(0, ...events.map(e => Number(e.seq) || 0)),
    events
  }))
}

test('empty-query companion context retains an old important memory and only its effective revision', () => {
  const roleId = 'summary-retention-role'
  const now = Date.now()
  const oldAt = now - 180 * DAY
  const events = [{
    id: memory.uuidv7(oldAt, 1), seq: 1, cat: 'preference', importance: 5,
    text: '用户曾约定夸奖之前必须先通知。', keywords: ['夸奖', '通知'],
    source: 'user:chat', at: oldAt, date: '2026-05-31'
  }]
  revision.apply(events, {
    key: 'rule:praise-notice', references: ['夸奖前先通知', events[0].text],
    text: '用户已经取消夸奖前通知的要求，可以直接夸奖。',
    scope: 'global', operation: 'replace'
  }, r => ({
    id: memory.uuidv7(oldAt + 1, 2), seq: 2, cat: 'preference', importance: 5,
    text: r.text, keywords: ['夸奖', '直接'], source: 'user:task',
    at: oldAt + 1, date: '2026-05-31', scope: r.scope, revision: r, status: 'active'
  }))
  events.push({
    id: memory.uuidv7(oldAt + 2, 3), seq: 3, cat: 'relation', importance: 5,
    text: '用户希望莱莎有自己的生活，也能自然地与他分享和相处。',
    keywords: ['自己的生活', '自然相处'], source: 'user:chat',
    at: oldAt + 2, date: '2026-05-31'
  })
  for (let i = 0; i < 12; i++) {
    const at = now - (11 - i) * DAY
    events.push({
      id: memory.uuidv7(at, i + 4), seq: i + 4, cat: 'fact', importance: 2,
      text: `最近的普通桌面事实编号${i + 1}。`, keywords: ['桌面'],
      source: 'ledger:user', at, date: '2026-11-27'
    })
  }
  writeLedger(roleId, events)

  const summary = memory.summaryText(roleId, '')
  assert.ok(summary.includes('用户已经取消夸奖前通知的要求，可以直接夸奖。'), summary)
  assert.ok(!summary.includes('用户曾约定夸奖之前必须先通知。'), summary)
  assert.ok(summary.includes('用户希望莱莎有自己的生活，也能自然地与他分享和相处。'), summary)
  assert.ok(summary.includes('[重要长期记忆]'), summary)
  assert.ok(summary.includes('最近的普通桌面事实编号12。'), summary)
  assert.ok(summary.split('\n').filter(line => line.startsWith('- ')).length <= 8, summary)

  const related = memory.summaryText(roleId, '夸奖')
  assert.ok(related.includes('用户已经取消夸奖前通知的要求，可以直接夸奖。'), related)
  assert.ok(!related.includes('用户曾约定夸奖之前必须先通知。'), related)
})
