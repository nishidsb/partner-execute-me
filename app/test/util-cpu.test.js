'use strict'
/* 0.80.5 cpuBusy 采样探测单测 */
const test = require('node:test')
const assert = require('node:assert')
const { cpuBusy } = require('../src/main/util')

test('cpuBusy：阈值 0 必然忙（采样通、返回布尔）', async () => {
  const r = await cpuBusy({ threshold: 0, sampleMs: 60, cacheMs: 1 })
  assert.equal(typeof r, 'boolean')
  assert.equal(r, true, '任何机器空闲率也不会低于 0 占用')
})

test('cpuBusy：缓存生效（同窗口内第二次调用立即返回）', async () => {
  const t0 = Date.now()
  await cpuBusy({ threshold: 0, sampleMs: 60, cacheMs: 60000 })
  await cpuBusy({ threshold: 0, sampleMs: 60, cacheMs: 60000 })
  assert.ok(Date.now() - t0 < 300, '第二次命中缓存不该再等采样窗')
})
