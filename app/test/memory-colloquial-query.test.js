'use strict'
const test = require('node:test'), assert = require('node:assert/strict')
const fs = require('node:fs'), os = require('node:os'), path = require('node:path')
const character = require('../src/main/companion/character')
const memory = require('../src/main/companion/memory')

for (const [query, text, expected] of [
  ['鞋子', '故事里有一双不合脚的鞋。', true],
  ['那双鞋子', '故事里有一双不合脚的鞋。', true],
  ['帽子', '故事里有一双不合脚的鞋。', false],
  ['帽子', '她带了一顶宽檐帽。', true],
  ['电子', '今天已经交了电费。', false],
  ['分子', '明天讨论分工安排。', false],
  ['原子', '先按原计划整理材料。', false],
  ['量子', '这份材料的数量已经核对。', false],
  ['电子', '今天整理了电子元件。', true],
  ['分子', '明天讨论分子结构。', true]
]) test(`bounded colloquial query ${query} / ${text}`, t => {
  const parent = process.env.NPC_P2_RUN || os.tmpdir()
  fs.mkdirSync(parent, { recursive: true })
  const root = fs.mkdtempSync(path.join(parent, 'lexical-'))
  const beforeBase = character.base
  character.base = () => path.join(root, 'characters')
  t.after(() => { character.base = beforeBase })
  const added = memory.addEventResult('lexical-role', { cat: 'fact', text, importance: 2, keywords: [], source: 'synthetic-user' })
  assert.equal(added.ok, true)
  const before = structuredClone(memory.get('lexical-role').events[0])
  const recall = memory.recall('lexical-role', query)
  const summary = memory.summaryText('lexical-role', query)
  const tool = memory.execTool('lexical-role', 'recall_memory', { query })
  const after = memory.get('lexical-role').events[0]
  fs.writeFileSync(path.join(root, 'observations.json'), JSON.stringify({ query, text, expected, before, after, recall, summary, tool }, null, 2))
  assert.equal(recall.length > 0, expected)
  assert.equal(Boolean(summary), expected)
  assert.equal(tool !== '没有相关记忆', expected)
  if (!expected) {
    assert.equal(after.hits || 0, before.hits || 0)
    assert.equal(after.strength, before.strength)
    assert.equal(after.lastAt, before.lastAt)
  }
})
