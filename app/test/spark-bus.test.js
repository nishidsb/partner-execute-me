'use strict'
/**
 * 0.53.0 sparkBus 测试（第三批⑦：她的「想说话/想行动」统一调度）
 *
 * 锁死的规矩：
 *   - 仲裁规则（纯函数）：critical 越过一切；全局闸一票否决；占用按优先级让位
 *   - 全局闸收口一处：stageRunner 不再自带 sleepQuiet/autonomyBusy/isBusy 拼闸
 *   - claim/release 配对：stage 与 autonomy 起场登记、收场归还
 */
const test = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const path = require('node:path')

const { createSparkBus, arbitrate, normalizeEnvelope, PRIORITY_RANK } = require('../src/main/companion/sparkBus.js')
const R = (rel) => fs.readFileSync(path.join(__dirname, rel), 'utf8')

/* ---------------- 纯函数：normalizeEnvelope ---------------- */

test('0.53.0 信封归一：非法字段回默认值，永不 throw', () => {
  const e = normalizeEnvelope({ source: 'stage', priority: '超高', interrupt: '随便', kind: 'other' })
  assert.strictEqual(e.priority, 'normal', '未知优先级回 normal')
  assert.strictEqual(e.interrupt, false, '未知 interrupt 回 false')
  assert.strictEqual(e.kind, 'speak', '未知 kind 回 speak')
  assert.strictEqual(normalizeEnvelope(null).source, 'unknown', 'null 也不炸')
  assert.ok(normalizeEnvelope({ note: 'x'.repeat(999) }).note.length <= 300, 'note 截断')
})

/* ---------------- 纯函数：arbitrate 仲裁规则 ---------------- */

test('0.53.0 仲裁：critical 越过一切（闸与占用全让路）', () => {
  const r = arbitrate(
    normalizeEnvelope({ source: 'alarm', priority: 'critical' }),
    { gates: { sleepQuiet: true, busy: true, gameOn: true }, claims: [{ source: 'autonomy', priority: 'high', at: Date.now() }] }
  )
  assert.ok(r.ok, 'critical 必须通过: ' + r.why)
})

test('0.53.0 仲裁：全局闸一票否决（she said goodnight / 主人忙碌 / 全屏游戏）', () => {
  const env = normalizeEnvelope({ source: 'stage', priority: 'normal' })
  for (const gate of ['sleepQuiet', 'busy', 'gameOn']) {
    const r = arbitrate(env, { gates: { [gate]: true }, claims: [] })
    assert.strictEqual(r.ok, false, gate + ' 挡住')
    assert.strictEqual(r.why, 'gate:' + gate)
  }
})

test('0.53.0 仲裁：占用让位规则（高抢低、同级不让、soft 语义）', () => {
  const now = Date.now()
  const claims = [{ source: 'autonomy', priority: 'normal', at: now }]
  // 同级不让
  let r = arbitrate(normalizeEnvelope({ source: 'stage', priority: 'normal' }), { gates: {}, claims })
  assert.strictEqual(r.ok, false, '同级不让')
  // 高级 normal>low 可过
  r = arbitrate(normalizeEnvelope({ source: 'stage', priority: 'normal' }), { gates: {}, claims: [{ source: 'x', priority: 'low', at: now }] })
  assert.ok(r.ok, 'normal 可越过 low: ' + r.why)
  // soft 中断：只要比占用高一级就能过
  r = arbitrate(normalizeEnvelope({ source: 'stage', priority: 'high', interrupt: 'soft' }), { gates: {}, claims })
  assert.ok(r.ok, 'soft+high 越过 normal')
  // soft 但同级：不过
  r = arbitrate(normalizeEnvelope({ source: 'stage', priority: 'normal', interrupt: 'soft' }), { gates: {}, claims })
  assert.strictEqual(r.ok, false, 'soft 同级不让')
  // force 抢占
  r = arbitrate(normalizeEnvelope({ source: 'alarm', priority: 'high', interrupt: 'force' }), { gates: {}, claims })
  assert.ok(r.ok, 'force 抢占')
  // 过期 claim 不算占用（防泄漏自愈）
  r = arbitrate(normalizeEnvelope({ source: 'stage', priority: 'low' }), { gates: {}, claims: [{ source: 'ghost', priority: 'critical', at: now - 99 * 60 * 1000 }] })
  assert.ok(r.ok, '过期占用自动失效: ' + r.why)
})

/* ---------------- 集成：createSparkBus claim/release 流 ---------------- */

test('0.53.0 总线：claim 占用→他源让位→release 归还；闸异常按不挡处理', async () => {
  const bus = createSparkBus()
  bus.registerGate('sleepQuiet', () => false)
  bus.registerGate('busy', () => { throw new Error('boom') })   // 闸故障不能拦死她

  let g = bus.claim('stage', 'normal', { intent: 'stage-scene' })
  assert.ok(g.ok, '空闲可占')
  assert.strictEqual(bus.current().source, 'stage', '占用可见')

  g = bus.claim('autonomy', 'normal', {})
  assert.strictEqual(g.ok, false, '同级第二者被拒: ' + g.why)
  assert.ok(bus.claim('alarm', 'critical', {}).ok, 'critical 可抢')
  bus.release('alarm')

  bus.release('stage')
  assert.strictEqual(bus.current(), null, '归还后空闲')

  // TTL 防泄漏：忘 release 也会过期
  bus.claim('leak', 'normal', { ttlMs: 30 })
  await new Promise((r) => setTimeout(r, 60))
  assert.strictEqual(bus.current(), null, 'TTL 到期占用自愈')
})

/* ---------------- 静态护栏：接线锁死 ---------------- */

test('0.53.0 接线：全局闸只在 index.js 注册一次；stage/autonomy 走 claim/release', () => {
  const idx = R('../src/main/companion/index.js')
  assert.ok(idx.includes("require('./sparkBus')"), 'index.js 引总线')
  for (const gate of ['sleepQuiet', 'busy', 'gameOn']) {
    assert.ok(idx.includes("registerGate('" + gate + "'"), '全局闸 ' + gate + ' 收口注册')
  }
  // stage 创建块：旧三闭包拼闸退役，改传 spark（chatter/autonomy 自己的 busy 依赖合法保留）
  const stageStart = idx.indexOf("require('./stageRunner').create")
  // 0.82.0 起 create 块末尾多了 activity 注入，用「两空格缩进的收尾括号」定位整块，
  // 不再依赖 spark 恰好是最后一个字段（旧写法会退化成固定 1500 字窗口，扫到下一个块）
  const stageEnd = idx.indexOf('\n  })', stageStart)
  const stageBlock = idx.slice(stageStart, stageEnd > stageStart ? stageEnd : stageStart + 1500)
  assert.ok(stageBlock.includes('spark'), 'stage 创建块注入 spark')
  assert.ok(!stageBlock.includes('isBusy:'), 'stage 创建块不再注入 isBusy（改走 spark claim）')
  assert.ok(!stageBlock.includes('sleepQuiet:'), 'stage 创建块不再注入 sleepQuiet')
  assert.ok(!stageBlock.includes('autonomyBusy:'), 'stage 创建块不再注入 autonomyBusy')
  // 0.54 修正本意：禁的是「内联 nudgeRec 闭包各抄一份」（可预测性土壤）；
  // autonomy 与 blankRound（FEATURE_054）两处共享委托 sleepQuietNow() 是合法的
  assert.ok(!/sleepQuiet: \(\) => !!\(nudgeRec/.test(idx), 'sleepQuiet 内联闭包退役（统一共享 sleepQuietNow）')
  assert.ok((idx.match(/sleepQuiet: \(\) =>/g) || []).length >= 1, 'sleepQuiet 闸经共享闭包注入')

  const stage = R('../src/main/companion/stageRunner.js')
  assert.ok(stage.includes("spark.claim('stage'"), 'stage 起场先 claim')
  assert.ok(stage.includes("spark.release('stage')"), 'stage 收场 release')
  assert.ok(!stage.includes('sleepQuiet() || autonomyBusy()'), '旧拼闸表达式退役')

  const auto = R('../src/main/companion/autonomy.js')
  assert.ok(auto.includes("d.spark.claim('autonomy'"), 'autonomy 起场 claim')
  assert.ok(auto.includes("d.spark.release('autonomy')"), 'autonomy 收场 release')

  // 信封骨架出自 AIRI（MIT 署名义务注释在）
  const bus = R('../src/main/companion/sparkBus.js')
  assert.ok(bus.includes('AIRI'), 'sparkBus.js 保留 AIRI 出处注释')
  for (const k of ['priority', 'interrupt', 'intent']) assert.ok(bus.includes(k), '信封字段 ' + k + ' 在')
})

test('0.53.0 优先级表完整（critical>high>normal>low）', () => {
  assert.ok(PRIORITY_RANK.critical > PRIORITY_RANK.high)
  assert.ok(PRIORITY_RANK.high > PRIORITY_RANK.normal)
  assert.ok(PRIORITY_RANK.normal > PRIORITY_RANK.low)
})
