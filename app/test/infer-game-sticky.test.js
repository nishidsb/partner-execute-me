'use strict'
/** 0.78.3 游戏探针粘性 + 游戏守望清理：
 *  锁死的规矩——
 *  - 探针判真后粘住 gameHoldMs（NORMAL 抖动窗口内 localLlm/心跳不得漏放）
 *  - hold 到期自动回落；任何真值刷新计时
 *  - 判真翻转时立即 sweep（keep_alive:0 卸载已加载模型）；守望期内持续清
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

test('守望：判真翻转立即 sweep——已加载模型收到 keep_alive:0；空载不误发', async () => {
  const { bus, genCalls, setPS } = mkBus()
  bus.setLocal('http://127.0.0.1:11434/v1', 'qwen3:4b')
  // 场景 1：模型已驻留 → 判真即卸载
  setPS([{ name: 'qwen3:4b', size_vram: 3.4e9 }])
  let raw = false
  bus.setGameProbe(() => raw, { holdMs: 0 })
  raw = true
  assert.equal(bus.gameHold(), true)
  await sleep(30)
  assert.ok(genCalls.some((c) => c.model === 'qwen3:4b' && c.keep_alive === 0), '翻转即 sweep 卸载: ' + JSON.stringify(genCalls))
  // 场景 2：已清空 → 不重复发卸载
  const n = genCalls.length
  await sleep(30)
  assert.equal(genCalls.length, n, '空载不发')
  bus.stop()
})

test('未注入探针 = 恒 false（老行为不变）；探针抛错按粘性窗口处理', async () => {
  const { bus } = mkBus()
  assert.equal(bus.gameHold(), false)
  bus.setGameProbe(() => { throw new Error('probe boom') }, { holdMs: 0 })
  assert.equal(bus.gameHold(), false, '抛错且无粘性 → false')
  bus.stop()
})
