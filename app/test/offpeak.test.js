// autonomy.js 峰谷错峰纯逻辑防回归（0.77.0）
//  - isPeakNow：DeepSeek 工作日峰时段 = 北京时间 9:00–12:00 / 14:00–18:00，峰价=谷价 2 倍
//  - 周末全天谷价；午休 12:00–14:00 谷价；18:00 后谷价
//  - 注：本测试按本机时区构造时间（真机 GMT+8 = 北京时间）；节假日 v1 不判（按峰处理=宁可少跑）
'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const autonomy = require('../src/main/companion/autonomy')
const { isPeakNow } = autonomy

test('isPeakNow: 工作日 9:00–12:00 是峰', () => {
  // 2026-11-16 是周一
  assert.equal(isPeakNow(new Date(2026, 10, 16, 9, 0, 0)), true, '9:00 整进峰')
  assert.equal(isPeakNow(new Date(2026, 10, 16, 10, 30, 0)), true)
  assert.equal(isPeakNow(new Date(2026, 10, 16, 11, 59, 59)), true, '11:59 仍在峰')
  assert.equal(isPeakNow(new Date(2026, 10, 16, 12, 0, 0)), false, '12:00 整出峰')
})

test('isPeakNow: 午休 12:00–14:00 是谷价', () => {
  assert.equal(isPeakNow(new Date(2026, 10, 16, 12, 30, 0)), false)
  assert.equal(isPeakNow(new Date(2026, 10, 16, 13, 59, 59)), false)
})

test('isPeakNow: 工作日 14:00–18:00 是峰，18:00 后谷价', () => {
  assert.equal(isPeakNow(new Date(2026, 10, 16, 14, 0, 0)), true, '14:00 整进峰')
  assert.equal(isPeakNow(new Date(2026, 10, 16, 17, 59, 59)), true)
  assert.equal(isPeakNow(new Date(2026, 10, 16, 18, 0, 0)), false, '18:00 整出峰（她黄金时间开始）')
})

test('isPeakNow: 周末全天谷价', () => {
  // 2026-11-21 周六、2026-11-22 周日
  assert.equal(isPeakNow(new Date(2026, 10, 21, 10, 30, 0)), false, '周六上午')
  assert.equal(isPeakNow(new Date(2026, 10, 21, 15, 0, 0)), false, '周六下午')
  assert.equal(isPeakNow(new Date(2026, 10, 22, 10, 30, 0)), false, '周日上午')
})

test('isPeakNow: 清晨与深夜是谷价', () => {
  assert.equal(isPeakNow(new Date(2026, 10, 17, 2, 0, 0)), false, '周二凌晨')
  assert.equal(isPeakNow(new Date(2026, 10, 17, 7, 0, 0)), false, '周二早上 7 点')
  assert.equal(isPeakNow(new Date(2026, 10, 17, 8, 59, 59)), false, '8:59 仍谷价')
  assert.equal(isPeakNow(new Date(2026, 10, 17, 23, 0, 0)), false, '周二深夜')
})

test('isPeakNow: 导出完整性（gate 挂进 tick 前的静态契约）', () => {
  assert.equal(typeof isPeakNow, 'function')
  // 非法输入不炸
  assert.equal(isPeakNow('not-a-date'), false)
})
