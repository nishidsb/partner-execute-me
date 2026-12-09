'use strict'
/**
 * 0.78.1 游戏期看屏节拍 ×10 测试：本地视觉推理跟游戏抢 GPU 是卡顿元凶
 * （11-16 StarRail 期 8/8「看屏→游戏丢前台」配对实锤），全屏时看屏节拍拉长 10 倍。
 */
const test = require('node:test')
const assert = require('node:assert')

const { createWatch, DEFAULTS } = require('../src/main/companion/watch')

function makeDeps (over = {}) {
  const cfgStore = { ...DEFAULTS, apiBaseUrl: 'http://x', watchEnabled: true, watchCooldownMin: 0, watchIntervalSec: 60 }
  const deps = {
    cfgGet: () => cfgStore,
    cfgPatch: (p) => Object.assign(cfgStore, p),
    shoot: async () => ({ image: 'data:image/png;base64,xxx' }),
    chat: async () => ({ content: '{"interesting":false,"comment":""}' }),
    getContext: () => ({ persona: '测试人设' }),
    say: async () => { },
    isFullscreen: over.isFullscreen || (() => false),
    log: () => { },
    ...over.deps
  }
  deps.store = cfgStore
  return { deps }
}

test('0.78.1 游戏期看屏节拍 ×10：全屏时下一次看屏 ≥ 6 分钟，非全屏 ≤ 2 分钟', async () => {
  // 游戏期（watchIntervalSec=60 → base=60s，×10=600s，抖动 0.65~1.35 → 390~810s）
  {
    const { deps } = makeDeps({ isFullscreen: () => true })
    const w = createWatch(deps)
    await w.tickOnce()
    const s = w.status()
    assert.ok(s.nextLookInMs >= 390000, '游戏期下一次看屏要 ≥ 390s，实际 ' + Math.round(s.nextLookInMs / 1000) + 's')
    assert.ok(s.nextLookInMs <= 810000, '游戏期下一次看屏要 ≤ 810s')
  }
  // 非游戏期（60s × 抖动 0.65~1.35 → 39~81s）
  {
    const { deps } = makeDeps({ isFullscreen: () => false })
    const w = createWatch(deps)
    await w.tickOnce()
    const s = w.status()
    assert.ok(s.nextLookInMs <= 81000, '非游戏期下一次看屏要 ≤ 81s，实际 ' + Math.round(s.nextLookInMs / 1000) + 's')
  }
})
