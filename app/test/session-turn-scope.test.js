'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { createTurnScope } = require('../src/main/assistant/turnScope')
const { createDeferredReturnQueue } = require('../src/main/assistant/deferredReturnQueue')

const IMP = (p) => 'file:///' + path.join(__dirname, '..', 'src', 'assistant', 'core', p).replace(/\\/g, '/')

function deferred () {
  let resolve
  const promise = new Promise(r => { resolve = r })
  return { promise, resolve }
}

async function setup (tag) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ryza-session-scope-' + tag + '-'))
  const config = await import(IMP('config.js'))
  config.initDataDir(dir)
  config.loadConfig()
  const { Session } = await import(IMP('core/session.js'))
  const defer = await import(IMP('tools/defer.js'))
  return { Session, defer, dir, config }
}

test('wait_and_return keeps the originating role, scope, and user question through the real Session tool path', async () => {
  const { Session, defer } = await setup('forward')
  const scope = createTurnScope('role-a', id => '/workspace/' + id, 7)
  const seen = []
  defer.setDeferBridge(async payload => {
    seen.push(payload)
    return { ok: true, seconds: payload.seconds, task: payload.task }
  })
  try {
    const session = new Session({ id: 'role-a', name: 'A', persona: 'A', worldInfo: [] })
    let round = 0
    session.provider = {
      baseUrl: 'mock://session-scope',
      model: 'mock',
      chat: async () => {
        round++
        if (round === 1) return {
          content: '',
          toolCalls: [{ id: 'defer-1', name: 'wait_and_return', arguments: JSON.stringify({ say: '等我查一下', task: '那天的约定', seconds: 90 }) }]
        }
        return { content: '我去翻一下记录，等会儿告诉你。', toolCalls: [] }
      }
    }

    const result = await session.send('你还记得那天的约定吗？', {
      turnScope: scope,
      turnUserText: '你还记得那天的约定吗？',
      isCurrent: () => true
    })

    assert.equal(result.delivery.status, 'delivered')
    assert.equal(seen.length, 1)
    assert.equal(seen[0].roleId, 'role-a')
    assert.equal(seen[0].turnScope, scope)
    assert.equal(seen[0].turnUserText, '你还记得那天的约定吗？')
    assert.equal(seen[0].isCurrent(), true)
  } finally {
    defer.setDeferBridge(null)
  }
})

test('clearing history retires an in-flight tool before it can append a receipt to a newer turn', async () => {
  const { Session, defer, dir } = await setup('clear-tool')
  const entered = deferred(), wait = deferred()
  defer.setDeferBridge(payload => { entered.resolve(payload); return wait.promise })
  try {
    const session = new Session({ id: 'role-a', name: 'A', persona: 'A', tools: ['wait_and_return'] })
    let calls = 0
    session.provider.chat = async () => ++calls === 1
      ? { content: '', toolCalls: [{ id: 'old', name: 'wait_and_return', arguments: JSON.stringify({ say: '我看看', task: '旧稿' }) }] }
      : { content: '新消息收到了。', toolCalls: [] }
    const old = session.send('查一下旧稿')
    const payload = await entered.promise
    session.clearHistory()
    assert.equal(payload.isCurrent(), false)
    await session.send('今天阳光真好')
    wait.resolve({ ok: true, task: '旧稿', seconds: 90 })
    assert.equal((await old).reason, 'history-cleared')
    assert.equal(calls, 2)
    assert.deepEqual(session.history.map(m => m.content), ['今天阳光真好', '新消息收到了。'])
    assert.deepEqual(session.loadHistory(), session.history)
  } finally {
    wait.resolve({ ok: false })
    defer.setDeferBridge(null)
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('usage telemetry stores only the actual role-filtered tool payload size beside provider cache usage', async () => {
  const { Session, dir, config } = await setup('tool-payload-usage')
  try {
    const role = { id: 'schema-meter', name: 'Meter', persona: 'Synthetic test role', worldInfo: [], tools: ['pet_act'] }
    const session = new Session(role)
    let sentTools = null
    session.provider = {
      baseUrl: 'mock://tool-payload-usage',
      model: 'mock',
      chat: async (options) => {
        sentTools = options.tools
        return {
          content: '收到。',
          toolCalls: [],
          usage: { prompt_tokens: 100, completion_tokens: 3, prompt_cache_hit_tokens: 40 }
        }
      }
    }

    const result = await session.send('你好')
    assert.equal(result.content, '收到。')
    assert.deepEqual(sentTools.map((tool) => tool.function.name), ['pet_act'])

    const ledgerText = fs.readFileSync(path.join(dir, 'usage.json'), 'utf8')
    const day = Object.values(JSON.parse(ledgerText).days)[0]
    const activeLayout = config.getConfig().promptCacheLayout || 'legacy'
    assert.equal(day.calls, 1)
    assert.equal(day.cacheReportedHits, 40)
    assert.equal(day.toolPayloadTrackedCalls, 1)
    assert.equal(day.toolPayloadUntrackedCalls, 0)
    assert.equal(day.toolDefinitionCountTotal, sentTools.length)
    assert.equal(day.toolDefinitionBytesTotal, Buffer.byteLength(JSON.stringify(sentTools), 'utf8'))
    assert.equal(day.byLayout[activeLayout].calls, 1)
    assert.equal(day.byLayout[activeLayout].toolDefinitionCountTotal, sentTools.length)
    assert.equal(ledgerText.includes('pet_act'), false, 'the aggregate never stores the allowed tool name')
    assert.equal(ledgerText.includes('Synthetic test role'), false, 'no persona or prompt text enters usage telemetry')
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('usage telemetry records no-tool recovery requests separately from the initial tool-enabled request', async () => {
  const { Session, dir } = await setup('usage-coverage-completion')
  try {
    const session = new Session({ id: 'completion-meter', name: 'Meter', persona: 'Synthetic test role', worldInfo: [], tools: ['pet_act'] })
    const sentTools = []
    session.provider = {
      baseUrl: 'mock://usage-coverage-completion',
      model: 'actual-session-model',
      chat: async (options) => {
        sentTools.push(options.tools)
        if (sentTools.length === 1) {
          return { content: '', toolCalls: [], usage: { prompt_tokens: 120, completion_tokens: 2, prompt_cache_hit_tokens: 12 } }
        }
        return { content: '我收到啦。', toolCalls: [], usage: { prompt_tokens: 80, completion_tokens: 4, prompt_cache_hit_tokens: 24 } }
      }
    }

    const result = await session.send('你好')
    assert.equal(result.content, '我收到啦。')
    assert.equal(sentTools.length, 2, 'empty-response recovery sends its own provider request')
    assert.equal(sentTools[0].length, 1)
    assert.deepEqual(sentTools[1], [])

    const stored = JSON.parse(fs.readFileSync(path.join(dir, 'usage.json'), 'utf8'))
    const day = Object.values(stored.days)[0]
    assert.equal(day.calls, 2)
    assert.equal(day.prompt, 200)
    assert.equal(day.cacheReportedHits, 36)
    assert.equal(day.toolPayloadTrackedCalls, 2)
    assert.equal(day.toolPayloadUntrackedCalls, 0)
    assert.equal(day.toolDefinitionCountTotal, 1)
    assert.equal(day.toolDefinitionBytesTotal, Buffer.byteLength(JSON.stringify(sentTools[0]), 'utf8'))
    assert.equal(day.byModel['actual-session-model'].calls, 2, 'usage is attributed to the active provider model')
    assert.equal(day.byModel['actual-session-model'].toolDefinitionCountTotal, 1)
    assert.equal(JSON.stringify(stored).includes('pet_act'), false, 'the ledger stores sizes, never tool names')
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('usage telemetry includes subtitle translation requests with an explicit zero-tool payload', async () => {
  const { Session, dir } = await setup('usage-coverage-translation')
  try {
    const session = new Session({ id: 'translation-meter', name: 'Meter', persona: 'Synthetic test role', worldInfo: [] })
    session.provider = {
      baseUrl: 'mock://usage-coverage-translation',
      model: 'translation-model',
      chat: async (options) => {
        assert.equal(options.tools, undefined, 'translation sends no tool definitions')
        assert.equal(Object.hasOwn(options, 'usageKind'), false, 'usage classification stays inside Session')
        assert.equal(Object.hasOwn(options, 'promptLayout'), false, 'usage classification is not forwarded to provider adapters')
        return { content: 'translated', usage: { prompt_tokens: 50, completion_tokens: 6, cached_tokens: 0 } }
      }
    }

    assert.equal(await session.translate('synthetic line', '中文'), 'translated')
    const stored = JSON.parse(fs.readFileSync(path.join(dir, 'usage.json'), 'utf8'))
    const day = Object.values(stored.days)[0]
    assert.equal(day.calls, 1)
    assert.equal(day.cacheReportedCalls, 1)
    assert.equal(day.cacheReportedPrompt, 50)
    assert.equal(day.cacheReportedHits, 0, 'a provider-reported zero stays a measured zero')
    assert.equal(day.toolPayloadTrackedCalls, 1)
    assert.equal(day.toolPayloadUntrackedCalls, 0)
    assert.equal(day.toolDefinitionCountTotal, 0)
    assert.equal(day.toolDefinitionBytesTotal, 0)
    assert.equal(day.byLayout.translation.calls, 1)
    assert.equal(day.byLayout.translation.cacheReportedHits, 0)
    assert.equal(day.byLayout.translation.toolDefinitionBytesTotal, 0)
    assert.equal(day.byRole['translation-meter'].byModel['translation-model'].calls, 1)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('usage layout is pinned to the prompt layout built at turn start', async () => {
  const { Session, dir, config } = await setup('layout-snapshot')
  const cfg = config.getConfig()
  const original = cfg.promptCacheLayout
  try {
    cfg.promptCacheLayout = 'stable-prefix'
    config.saveConfig()
    const session = new Session({ id: 'layout-snapshot', name: 'Meter', persona: 'Synthetic role', worldInfo: [] })
    session.provider = {
      baseUrl: 'mock://layout-snapshot',
      model: 'layout-snapshot-model',
      chat: async (options) => {
        assert.equal(Object.hasOwn(options, 'promptLayout'), false, 'layout metadata is not sent upstream')
        cfg.promptCacheLayout = 'legacy'
        config.saveConfig()
        return { content: '完成。', toolCalls: [], usage: { prompt_tokens: 30, completion_tokens: 2, prompt_cache_hit_tokens: 9 } }
      }
    }

    await session.send('合成布局快照请求')
    const stored = JSON.parse(fs.readFileSync(path.join(dir, 'usage.json'), 'utf8'))
    const day = Object.values(stored.days)[0]
    assert.equal(day.byLayout['stable-prefix'].calls, 1)
    assert.equal(day.byLayout.legacy, undefined, 'a mid-flight config change does not relabel this request')
  } finally {
    cfg.promptCacheLayout = original
    config.saveConfig()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('usage telemetry records a successful 400 fallback exactly once', async () => {
  const { Session, dir } = await setup('usage-coverage-400')
  try {
    const session = new Session({ id: 'retry-meter', name: 'Meter', persona: 'Synthetic test role', worldInfo: [], tools: ['pet_act'] })
    const sentTools = []
    session.provider = {
      baseUrl: 'mock://usage-coverage-400',
      model: 'retry-model',
      chat: async (options) => {
        sentTools.push(options.tools)
        if (sentTools.length === 1) throw Object.assign(new Error('synthetic 400'), { status: 400 })
        return { content: '重试后收到。', toolCalls: [], usage: { prompt_tokens: 70, completion_tokens: 5, prompt_cache_hit_tokens: 14 } }
      }
    }

    const result = await session.send('合成请求')
    assert.equal(result.content, '重试后收到。')
    assert.equal(sentTools.length, 2)
    assert.equal(sentTools[0].length, 1)
    assert.equal(sentTools[1].length, 1)

    const stored = JSON.parse(fs.readFileSync(path.join(dir, 'usage.json'), 'utf8'))
    const day = Object.values(stored.days)[0]
    assert.equal(day.calls, 1, 'the thrown first attempt had no usage receipt')
    assert.equal(day.prompt, 70)
    assert.equal(day.cacheReportedHits, 14)
    assert.equal(day.toolPayloadTrackedCalls, 1, 'the successful fallback is recorded once')
    assert.equal(day.toolDefinitionCountTotal, 1)
    assert.equal(day.toolDefinitionBytesTotal, Buffer.byteLength(JSON.stringify(sentTools[1]), 'utf8'))
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('a response arriving after role switch cannot invoke wait_and_return', async () => {
  const { Session, defer } = await setup('stale')
  const started = deferred()
  const release = deferred()
  const scope = createTurnScope('role-a', id => '/workspace/' + id, 11)
  let current = true
  let scheduled = 0
  defer.setDeferBridge(async () => {
    scheduled++
    return { ok: true, seconds: 90, task: 'stale task' }
  })
  try {
    const session = new Session({ id: 'role-a', name: 'A', persona: 'A', worldInfo: [] })
    session.provider = {
      baseUrl: 'mock://session-scope',
      model: 'mock',
      chat: async () => {
        started.resolve()
        await release.promise
        return {
          content: '',
          toolCalls: [{ id: 'defer-stale', name: 'wait_and_return', arguments: JSON.stringify({ say: '等一下', task: '旧轮次任务', seconds: 90 }) }]
        }
      }
    }

    const pending = session.send('旧角色的问题', { turnScope: scope, turnUserText: '旧角色的问题', isCurrent: () => current })
    await started.promise
    current = false
    release.resolve()
    const result = await pending

    assert.equal(result.stale, true)
    assert.equal(result.reason, 'role-switched')
    assert.equal(scheduled, 0)
    assert.equal(session.history.some(row => row.toolCalls?.some(call => call.id === 'defer-stale')), false)
  } finally {
    defer.setDeferBridge(null)
  }
})

test('the deferred-return host is role-bound, cancels pending work on switch, and uses captured user text', () => {
  const source = fs.readFileSync(path.join(__dirname, '../src/main/assistant/index.js'), 'utf8')
  const start = source.indexOf('async function runDeferredReturn')
  const end = source.indexOf('function wireDeferBridge', start)
  const run = source.slice(start, end)
  const bridgeStart = end
  const bridgeEnd = source.indexOf('function langSettings', bridgeStart)
  const bridge = source.slice(bridgeStart, bridgeEnd)
  const switchStart = source.indexOf('function switchRole')
  const switchEnd = source.indexOf('function registerIpc', switchStart)
  const switchRole = source.slice(switchStart, switchEnd)

  assert.match(run, /getSession\(turnScope\.roleId\)/)
  assert.match(run, /memoryObserveUser\(turnScope\.roleId, p\.turnUserText/)
  assert.match(run, /isCurrent: turnIsCurrent/)
  assert.match(run, /if \(!turnIsCurrent\(\)\) return/)
  assert.match(bridge, /turnScope\.roleId !== roleId/)
  assert.match(bridge, /deferQueue\.schedule/)
  assert.match(switchRole, /cancelDefer\('角色切换'\)/)
  assert.match(switchRole, /roleGeneration\+\+/)
})

test('a cancelled or stale deferred-return timer cannot wake its captured role', () => {
  const timers = []
  const cleared = new Set()
  const ran = []
  const queue = createDeferredReturnQueue({
    setTimer: fn => { const timer = { fn, unref () {} }; timers.push(timer); return timer },
    clearTimer: timer => cleared.add(timer),
    onRun: payload => ran.push(payload.roleId)
  })
  let role = 'role-a'
  let generation = 2
  const scope = createTurnScope(role, id => '/workspace/' + id, generation)
  const isCurrent = () => scope.isCurrent(role, generation)

  assert.equal(queue.schedule({ roleId: role, turnScope: scope, isCurrent }, 90000).ok, true)
  const oldTimer = timers[0]
  assert.equal(queue.cancel().roleId, 'role-a')
  assert.equal(cleared.has(oldTimer), true)
  oldTimer.fn()
  assert.deepEqual(ran, [])

  assert.equal(queue.schedule({ roleId: role, turnScope: scope, isCurrent }, 90000).ok, true)
  const staleTimer = timers[1]
  role = 'role-b'
  generation++
  staleTimer.fn()
  assert.deepEqual(ran, [])
  assert.equal(queue.pending(), null)
})
