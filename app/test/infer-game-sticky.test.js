'use strict'
/** 0.78.3 游戏探针粘性 + 游戏守望清理：
 *  锁死的规矩——
 *  - 探针判真后粘住 gameHoldMs（NORMAL 抖动窗口内 localLlm/心跳不得漏放）
 *  - hold 到期自动回落；任何真值刷新计时
 *  - 判真翻转时不允许后台扫模型或发驻留请求
 *  - 探针未注入 = 恒 false（老行为不变）
 */
const test = require('node:test')
const assert = require('node:assert')
const { createInferBus } = require('../src/main/companion/inferBus.js')

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function mkBus () {
  const bus = createInferBus()
  const genCalls = []
  let psBody = { models: [] }
  bus._setFetch(async (url, opts) => {
    const u = String(url)
    if (u.includes('/api/ps')) {
      return { ok: true, json: async () => psBody }
    }
    if (u.includes('/api/generate')) {
      const body = JSON.parse(opts.body)
      genCalls.push({ model: body.model, keep_alive: body.keep_alive })
      return { ok: true, json: async () => ({}) }
    }
    return { ok: true, json: async () => ({}) }
  })
  return { bus, genCalls, setPS: (models) => { psBody = { models } } }
}

test('粘性：探针闪真一次 → NORMAL 窗口内 gameHold 保持 true（10 分钟 hold）', async () => {
  const { bus } = mkBus()
  bus.setLocal('http://127.0.0.1:11434/v1', 'qwen3:4b')
  let raw = false
  bus.setGameProbe(() => raw)
  assert.equal(bus.gameHold(), false, '初始未判真')
  raw = true
  assert.equal(bus.gameHold(), true, '判真')
  raw = false
  assert.equal(bus.gameHold(), true, '探针已抖回 false，粘性仍为 true（这就是 15:49 漏放堵上的点）')
  raw = true
  await sleep(5)
  raw = false
  assert.equal(bus.gameHold(), true, '真值刷新计时后继续粘住')
  bus.stop()
})

test('粘性：hold 到期自动回落；holdMs=0 时立即回落（测试钩子）', async () => {
  const { bus } = mkBus()
  bus.setLocal('http://127.0.0.1:11434/v1', 'qwen3:4b')
  let raw = false
  bus.setGameProbe(() => raw)
  raw = true
  bus.gameHold()
  raw = false
  assert.equal(bus.gameHold(), true)
  // 10 分钟默认 hold：被动等不现实，用 holdMs=0 重注入验证回落路径
  bus.setGameProbe(() => raw, { holdMs: 0 })
  assert.equal(bus.gameHold(), false, 'holdMs=0：探针 false 立即回落')
  bus.stop()
})

test('S1 探针翻转与粘性保护期均不发驻留查询、卸载和加载', async () => {
  const bus = createInferBus(), calls = []
  bus._setFetch(async url => { calls.push(url); return {ok:false} })
  bus.setLocal('http://127.0.0.1:11434/v1','qwen3:4b')
  let raw = true
  bus.setGameProbe(() => raw)
  assert.equal(bus.gameHold(),true)
  raw = false
  await bus._sweepMemory(); await bus._heartbeatOnce()
  assert.deepEqual(calls,[])
  bus.stop()
})

test('未注入探针 = 恒 false（老行为不变）；探针抛错按粘性窗口处理', async () => {
  const { bus } = mkBus()
  assert.equal(bus.gameHold(), false)
  bus.setGameProbe(() => { throw new Error('probe boom') }, { holdMs: 0 })
  assert.equal(bus.gameHold(), false, '抛错且无粘性 → false')
  bus.stop()
})

test('S1 manual game lasting past the last sample gets a full exit hold', async t => {
  const bus = createInferBus()
  t.after(() => bus.stop())
  let clock = 123456789
  t.mock.method(Date, 'now', () => clock)
  bus.setGameProbe(() => false)
  await bus.setGameMode(true)
  clock += 2 * 60 * 60 * 1000
  await bus.setGameMode(false)
  const calls = []
  const request = () => bus.guard(() => calls.push(clock))
  await assert.rejects(request, /game-yield/)
  clock += 600000 - 1
  await assert.rejects(request, /game-yield/)
  assert.deepEqual(calls, [])
  clock++
  await request()
  assert.deepEqual(calls, [clock])
})
