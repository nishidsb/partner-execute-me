'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')

const source = fs.readFileSync(path.join(__dirname, '../src/main/assistant/index.js'), 'utf8')

test('N2 deferred return broadcasts full speech scope and finalized turn identity', async () => {
  const start = source.indexOf('async function runDeferredReturn')
  const end = source.indexOf('\nfunction wireDeferBridge', start)
  assert.ok(start >= 0 && end > start, 'production deferred-return host slice remains available')

  const events = []
  const turnScope = {
    roleId: 'ryza',
    workspace: '/synthetic/ryza',
    generation: 8,
    isCurrent: (roleId, generation) => roleId === 'ryza' && generation === 8
  }
  const session = {
    history: [],
    pushNotice () {},
    async send (_text, options) {
      options.onDelta('正文片段')
      return {
        stale: false,
        turnId: 'deferred-turn-42',
        content: '延迟回来的完整答复',
        toolResults: [],
        delivery: { status: 'delivered', reason: 'text' },
        ms: 12
      }
    }
  }
  const stubs = {
    '../companion': { lifeNarrativeNow: () => ({ stage: 'away', subjects: { user: 'awake' }, dailyPhase: 'awake' }) },
    '../companion/presenceClaims': {
      stream: sink => ({ push: sink, flush () {} }),
      clean: text => text
    },
    './turnScope': { createTurnSink: () => () => {} },
    '../petBridge': { extractInlineAct: text => ({ actions: [], text }) },
    '../../shared/reply-delivery': { subtitle: (_content, display) => display }
  }
  const context = vm.createContext({
    cfgMod: { getConfig: () => ({ currentRole: 'ryza' }) },
    roleGeneration: 8,
    getSession: () => ({ session }),
    memoryObserveUser () {},
    langSettings: () => ({ reply: 'zh', sub: 'off' }),
    permSettings: () => ({ mode: 'safe', allowTools: [], grantUntil: null, allowTerminal: false }),
    bcastAll: (name, payload) => events.push({ name, payload }),
    log () {},
    require: id => {
      if (!(id in stubs)) throw new Error(`unexpected module ${id}`)
      return stubs[id]
    }
  })

  vm.runInContext(`${source.slice(start, end)}\nglobalThis.runDeferred = runDeferredReturn`, context)
  await context.runDeferred({ turnScope, turnUserText: '回头告诉我', task: '查询任务', say: '稍等', isCurrent: () => true })

  const deltaEvents = events.filter(event => event.name === 'assistant:delta')
  assert.equal(deltaEvents.length, 2)
  for (const event of deltaEvents) {
    assert.equal(event.payload.roleId, 'ryza')
    assert.equal(event.payload.workspace, '/synthetic/ryza')
    assert.equal(event.payload.generation, 8)
    assert.equal(event.payload.canThink, false)
    assert.ok(Number.isFinite(event.payload.seq))
  }
  assert.equal(deltaEvents[0].payload.reset, true)
  const done = events.find(event => event.name === 'assistant:done')?.payload
  assert.ok(done)
  assert.equal(done.seq, deltaEvents[0].payload.seq)
  assert.equal(done.roleId, 'ryza')
  assert.equal(done.workspace, '/synthetic/ryza')
  assert.equal(done.generation, 8)
  assert.equal(done.turnId, 'deferred-turn-42')
  assert.equal(done.canThink, false)
  assert.equal(done.content, '延迟回来的完整答复')
})
