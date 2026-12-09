'use strict'
/**
 * 0.54 presenceState 三态汇聚测试（FEATURE_054 ①）
 *
 * 锁死的规矩：
 *   - 优先级 gaming > away > present（游戏态优先于 idle）
 *   - 锁屏 = away
 *   - idle ≥ 阈值（默认 15min）= away
 *   - idle 未知（-1）不能凭空判 away → present（拿不到证据不当不在）
 */
const test = require('node:test')
const assert = require('node:assert')
const { resolveState, AWAY_DEFAULT_SEC } = require('../src/main/companion/presenceState.js')

test('0.54 三态：在场/游戏/不在的基本判定', () => {
  assert.strictEqual(resolveState({ idleSec: 5 }), 'present', '键鼠刚动过=在场')
  assert.strictEqual(resolveState({ idleSec: 14 * 60 }), 'present', '14 分钟还不到 away 线')
  assert.strictEqual(resolveState({ idleSec: 15 * 60 }), 'away', '默认 15min=不在')
  assert.strictEqual(resolveState({ idleSec: 7200 }), 'away', '挂机两小时=不在')
  assert.strictEqual(resolveState({ locked: true, idleSec: 0 }), 'away', '锁屏=不在（哪怕 idle=0）')
  assert.strictEqual(resolveState({ idleSec: 90, awaySec: 60 }), 'away', '阈值可调（90s ≥ 60s 线）')
})

test('0.54 优先级：gaming 压过 away/锁屏；idle 未知不当不在', () => {
  assert.strictEqual(resolveState({ idleSec: 7200, gameOn: true }), 'gaming', '挂机挂久了进游戏=在玩，不是不在')
  assert.strictEqual(resolveState({ locked: true, gameOn: true }), 'gaming', '游戏态压过锁屏')
  assert.strictEqual(resolveState({ idleSec: -1 }), 'unknown', 'idle 失败保留未知，不默认在场')
  assert.ok(AWAY_DEFAULT_SEC === 900, '默认 away 线 15 分钟')
})
