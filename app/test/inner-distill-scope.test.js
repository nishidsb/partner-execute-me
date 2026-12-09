'use strict'

const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const test = require('node:test')
const inner = require('../src/main/companion/inner')
const self = require('../src/main/companion/self')
const llm = require('../src/main/companion/llm')

test('weekly diary distillation commits results to the role/workspace captured before model wait', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ryza-inner-distill-scope-'))
  const workspaceA = path.join(root, 'role-a')
  const workspaceB = path.join(root, 'role-b')
  const today = self.dateStr()
  for (let daysAgo = 0; daysAgo < 3; daysAgo++) {
    const date = self.dateStr(new Date(Date.now() - daysAgo * 86400000))
    self.writeDay(workspaceA, date, 'A diary ' + daysAgo)
  }
  const previousProvider = llm.chatStreamAuto
  const seen = []
  try {
    const writer=async request => {
      assert.equal(request.jsonMode,true)
      inner.setContext({ wsDir: workspaceB, roleId: 'role-b', llmCfg: { baseUrl: 'other-test', model: 'other' }, enqueueReview: () => { throw new Error('wrong live context') } })
      return { content: JSON.stringify({proposals:[{kind:'habit',text:'在开始新项目之前先写下想法',sourceRefs:[{source:'s1',quote:'A diary 0'}]}]}),localTask:{stopConfirmed:true,finishReason:'stop'} }
    }
    inner.setContext({ wsDir: workspaceA, roleId: 'role-a',memoryWriter:writer, llmCfg: { baseUrl: 'local-test', model: 'fixture' }, enqueueReview: (entries, scope) => { seen.push({ entries, scope }); return { added: entries.length, dup: 0 } } })
    llm.chatStreamAuto=async()=>{throw Error('cloud-memory-forbidden')}
    const result = await inner.distill()
    assert.equal(result.ok, true)
    assert.deepEqual(seen[0].scope, { workspace: workspaceA, roleId: 'role-a' })
    assert.equal(seen[0].entries[0].what, '在开始新项目之前先写下想法')
    assert.equal(seen[0].entries[0].kind,'memory')
    assert.equal(seen[0].entries[0].proposedKind,'habit')
    assert.equal(self.getState(workspaceA).lastDistill, today)
    assert.equal(self.getState(workspaceB).lastDistill, undefined)
  } finally {
    if (previousProvider === undefined) delete llm.chatStreamAuto
    else llm.chatStreamAuto = previousProvider
    inner.setContext({ wsDir: '', roleId: '', llmCfg: null,memoryWriter:null, enqueueReview: undefined })
    fs.rmSync(root, { recursive: true, force: true })
  }
})
