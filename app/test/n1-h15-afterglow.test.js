'use strict'
/**
 * H1.5 afterglow regression.
 * 余温来自真实事件（连续被戳、被打断、被安抚）并按既有 owner 的衰减随时间退去；
 * 它改变下一场的选择（settle → 先短歇；open → 不临时换新花样）与打盹时长；
 * 真歇完一场后由 needs.rest() 退掉扫兴残量；环境/负荷硬约束与事实/权限不被推翻。
 * 全部使用合成临时工作区与注入时钟，不访问真实用户资料。
 */
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const APP = path.resolve(__dirname, '..')
const self = require('../src/main/companion/self')
const needs = require('../src/main/companion/needs')
const afterglow = require('../src/main/companion/afterglow')
const activityPick = require('../src/main/companion/activityPick')

function workspace (t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ryza-h15-afterglow-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  return root
}
function writeState (ws, value) {
  const file = path.join(ws, 'self', 'state.json')
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, JSON.stringify(value))
  return file
}
function listFiles (dir, base = dir) {
  if (!fs.existsSync(dir)) return []
  const out = []
  for (const name of fs.readdirSync(dir)) {
    const abs = path.join(dir, name)
    if (fs.statSync(abs).isDirectory()) out.push(...listFiles(abs, base))
    else out.push(path.relative(base, abs))
  }
  return out.sort()
}
function pickBase (extra = {}) {
  return {
    now: Date.now(), isNight: false, gaming: false, writeAvailable: true,
    current: null, lastKinds: [], tastes: [],
    // 最近真的写过（3 天内、已完成有深度）→ 既有 interest 候选；探索骰 rand()=0.05 < 0.18 会命中
    history: [{ kind: 'write', depth: 'written', status: 'done', at: Date.now() - 3600000 }],
    rand: () => 0.05, ...extra
  }
}
const pausedWrite = (now) => ({
  activityId: 'a1', kind: 'write', status: 'paused', updatedAt: now - 60000,
  progress: { text: '写到第二段，还没收尾' }, nextStep: '接着把第二段写完', goal: { type: 'work-unit' }
})

test('H1.5 afterglow: 空/损坏/纯时间流逝与单纯高心情都不制造余温', (t) => {
  const ws = workspace(t)
  assert.equal(afterglow.build({ wsDir: '', now: Date.now() }).mode, 'steady')
  assert.equal(afterglow.build({ wsDir: ws, now: Date.now() }).mode, 'steady')
  // 默认心情按两段回血自动到满，但没有真实安抚事件 → 不是 open
  writeState(ws, { mood: 1, moodAt: Date.now(), touchLog: [] })
  assert.equal(afterglow.build({ wsDir: ws, now: Date.now() }).mode, 'steady')
  // 只有一次普通摸头（不足 2 次）→ 还不到「被安抚过」的余温
  self.noteAttention(ws, 'pet')
  assert.equal(afterglow.build({ wsDir: ws, now: Date.now() }).mode, 'steady')
  // 损坏的 self 状态按无余温处理，不猜
  fs.writeFileSync(path.join(ws, 'self', 'state.json'), '{broken', 'utf8')
  assert.equal(afterglow.build({ wsDir: ws, now: Date.now() }).mode, 'steady')
})

test('H1.5 afterglow: 近 2 分钟内两次有效摸头 → open（被安抚的余温）', (t) => {
  const ws = workspace(t)
  self.noteAttention(ws, 'pet')
  self.noteAttention(ws, 'pet')
  const now = Date.now()
  const out = afterglow.build({ wsDir: ws, now })
  assert.equal(out.mode, 'open')
  assert.equal(out.why, 'soothed')
  assert.ok(out.pets >= 2 && out.mood >= afterglow.OPEN_MOOD)
  // 过期的摸头不制造余温
  writeState(ws, { mood: 0.9, moodAt: now, touchLog: [{ a: 'pet', t: now - 130000 }, { a: 'pet', t: now - 125000 }] })
  assert.equal(afterglow.build({ wsDir: ws, now }).mode, 'steady')
  // 未来时间戳的触摸也不算已发生
  writeState(ws, { mood: 0.9, moodAt: now, touchLog: [{ a: 'pet', t: now + 60000 }, { a: 'pet', t: now + 61000 }] })
  assert.equal(afterglow.build({ wsDir: ws, now }).mode, 'steady')
})

test('H1.5 afterglow: 连续戳到边界 → settle；每次触摸只结算一笔；摸头能压回去；久置恢复', (t) => {
  const ws = workspace(t)
  for (let i = 0; i < 7; i++) self.noteAttention(ws, 'poke')
  const st = self.getState(ws)
  assert.ok(Math.abs(st.annoyed - 0.4) < 0.001, '7 次戳只按既有阶梯各记一次，不叠加成多倍烦躁：' + st.annoyed)
  assert.equal((JSON.parse(fs.readFileSync(path.join(ws, 'self', 'state.json'), 'utf8')).touchLog || []).length, 7, '一次触摸只落一条流水')
  let out = afterglow.build({ wsDir: ws, now: Date.now() })
  assert.equal(out.mode, 'settle')
  assert.equal(out.why, 'annoyed')
  assert.match(out.label, /烦|待一会儿/)
  // 一次有效摸头把烦躁压到阈值之下 → 回到 steady（不赚「被安抚余温」：mood 仍不足且只 1 次）
  self.noteAttention(ws, 'pet')
  out = afterglow.build({ wsDir: ws, now: Date.now() })
  assert.equal(out.mode, 'steady')
  // 同一个 0.4 烦躁放了 2 小时：按既有 0.3/h 衰减已归零 → 不再左右选择
  const now = Date.now()
  writeState(ws, { mood: 0.5, moodAt: now, annoyed: 0.4, annoyedAt: now - 2 * 3600000, touchLog: [] })
  assert.equal(afterglow.build({ wsDir: ws, now }).mode, 'steady')
})

test('H1.5 afterglow: 被打断的扫兴按既有衰减退去；真歇完一场 needs.rest() 才立即清掉且不动其他压力', (t) => {
  const ws = workspace(t)
  // 未衰减够时仍是余温：55 - 180*(10/60) = 25 ≥ 20
  fs.writeFileSync(path.join(ws, 'needs-state.json'), JSON.stringify({ t: 1000, curiosity: 20, share: 10, boredom: 15, deflated: 55 }))
  const T = 1000 + 10 * 60000
  let out = afterglow.build({ wsDir: ws, now: T })
  assert.equal(out.mode, 'settle')
  assert.equal(out.why, 'deflated')
  assert.ok(Math.abs(out.deflated - 25) < 1e-9)
  // 放够 20 分钟自然退完：55 - 60 → 0
  assert.equal(afterglow.build({ wsDir: ws, now: 1000 + 20 * 60000 }).mode, 'steady')

  // 真实 owner：同一时钟下打断 → 余温；歇完 → 退掉残量且只动 deflated
  let clock = 5000000
  const nd = needs.create({ wsDir: () => ws, now: () => clock, log: () => { } })
  fs.rmSync(path.join(ws, 'needs-state.json'))
  const after = nd.discharge('interrupt')
  assert.equal(after.deflated, 55)
  assert.equal(nd.commitReceipt().committed, true)
  out = afterglow.build({ wsDir: ws, now: clock })
  assert.equal(out.mode, 'settle')
  assert.equal(out.why, 'deflated')
  const before = JSON.parse(fs.readFileSync(path.join(ws, 'needs-state.json'), 'utf8'))
  const rested = nd.rest()
  const afterRest = JSON.parse(fs.readFileSync(path.join(ws, 'needs-state.json'), 'utf8'))
  assert.equal(rested.deflated, 0)
  assert.equal(afterRest.deflated, 0)
  assert.deepEqual({ curiosity: afterRest.curiosity, share: afterRest.share, boredom: afterRest.boredom },
    { curiosity: before.curiosity, share: before.share, boredom: before.boredom }, '歇一场不假装压力被消耗')
  assert.equal(rested.ok, true)
  assert.equal(nd.commitReceipt().committed, true)
  assert.equal(afterglow.build({ wsDir: ws, now: clock }).mode, 'steady', '歇完一场，扫兴的余温退掉')
  // 幂等：再歇一次不改动已退掉的状态，也不重复累计
  const raw = fs.readFileSync(path.join(ws, 'needs-state.json'), 'utf8')
  nd.rest()
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(ws, 'needs-state.json'), 'utf8')), JSON.parse(raw))
})

test('H1.5 afterglow: 只读投影不写任何文件（含 needs/vitality/self 原文件保持原样）', (t) => {
  const ws = workspace(t)
  const now = Date.now()
  const selfFile = writeState(ws, { mood: 0.2, moodAt: now, annoyed: 0.5, annoyedAt: now, displeasure: 0.3, displeasureAt: now, touchLog: [{ a: 'pet', t: now - 1000 }] })
  const needsFile = path.join(ws, 'needs-state.json')
  fs.writeFileSync(needsFile, JSON.stringify({ t: now - 1000, curiosity: 70, share: 40, boredom: 55, deflated: 55 }))
  const vitFile = path.join(ws, 'vitality.json')
  fs.writeFileSync(vitFile, JSON.stringify({ load: 30, recovery: 50, engagedMs: 0, stall: 0, mode: 'work', lightSince: 0, lightWhy: '', lastKind: '', lastSubject: '', updatedAt: now - 1000 }))
  const before = { files: listFiles(ws), self: fs.readFileSync(selfFile, 'utf8'), needs: fs.readFileSync(needsFile, 'utf8'), vit: fs.readFileSync(vitFile, 'utf8') }
  const a = afterglow.build({ wsDir: ws, now })
  const b = afterglow.build({ wsDir: ws, now })
  assert.equal(a.mode, 'settle')
  assert.deepEqual(a, b)
  assert.deepEqual(listFiles(ws), before.files)
  assert.equal(fs.readFileSync(selfFile, 'utf8'), before.self)
  assert.equal(fs.readFileSync(needsFile, 'utf8'), before.needs)
  assert.equal(fs.readFileSync(vitFile, 'utf8'), before.vit)
})

test('H1.5 选择耦合：同一处境下 steady 去探索、open 踏实做原本喜欢的；settle 先短歇而不是硬接项目', () => {
  // steady + 探索骰命中 → 临时换点新鲜的（既有行为：不挑最近投入的 write，而去 files）
  const steady = activityPick.pick(pickBase({ rand: () => 0.05 }))
  assert.equal(steady.why, 'explore')
  assert.equal(steady.kind, 'files')
  // open（刚被安抚过的余温）跳过探索，回到最近真的在投入的事
  const open = activityPick.pick(pickBase({ rand: () => 0.05, afterglow: { mode: 'open', why: 'soothed', label: '' } }))
  assert.equal(open.why, 'interest')
  assert.equal(open.kind, 'write')
  // 无余温时同一份暂停的稿子会被接着做
  const now = Date.now()
  const neutral = activityPick.pick(pickBase({ current: pausedWrite(now), tastes: [], rand: () => 0.99 }))
  assert.equal(neutral.why, 'resume')
  assert.equal(neutral.kind, 'write')
  // settle（被打断/被戳烦）→ 这一场先短歇，理由写进 why/label
  const settle = activityPick.pick(pickBase({
    current: pausedWrite(now), tastes: [], rand: () => 0.99,
    afterglow: { mode: 'settle', why: 'deflated', label: '刚才被打断的那点扫兴还没散，先安静歇一小会儿' }
  }))
  assert.equal(settle.kind, 'daze')
  assert.equal(settle.why, 'afterglow-settle')
  assert.equal(settle.afterglow, 'settle')
  assert.match(settle.label, /歇一小会儿/)
  assert.equal(activityPick.pick(pickBase({ current: pausedWrite(now), tastes: [] })).kind, 'write', '选择是纯函数，不改动原活动')
  assert.equal(settle.tier, 1)
})

test('H1.5 反例边界：夜里/全屏/负荷检查点仍先行，余温推翻不了硬约束；无余温入参保持原行为', () => {
  const ag = { mode: 'settle', why: 'annoyed', label: '烦着呢' }
  const night = activityPick.pick(pickBase({ isNight: true, afterglow: ag }))
  assert.equal(night.why, 'night')
  assert.equal(night.kind, 'daze')
  const gaming = activityPick.pick(pickBase({ gaming: true, afterglow: ag }))
  assert.equal(gaming.why, 'gaming')
  const gate = activityPick.pick(pickBase({ afterglow: ag, vitalityGate: { mode: 'light', kind: 'daze', why: 'overloaded', label: '脑子转不动了' } }))
  assert.equal(gate.why, 'overloaded')
  assert.equal(gate.label, '脑子转不动了')
  // 没有余温入参（旧调用）时与原先一致：探索照旧
  const legacy = activityPick.pick(pickBase({ rand: () => 0.05 }))
  assert.equal(legacy.why, 'explore')
  assert.equal(legacy.kind, 'files')
})

test('H1.5 时长与接线：settle 的短歇区间更短；stageRunner 用余温选场/定时/结算；index 注入既有 needs', () => {
  assert.deepEqual(afterglow.dazeRange('settle'), [60, 90])
  assert.deepEqual(afterglow.dazeRange('steady'), [90, 150])
  assert.deepEqual(afterglow.dazeRange('open'), [90, 150])
  assert.deepEqual(afterglow.dazeRange(''), [90, 150])
  assert.deepEqual(afterglow.dazeRange('bogus'), [90, 150])

  const runner = fs.readFileSync(path.join(APP, 'src/main/companion/stageRunner.js'), 'utf8')
  assert.match(runner, /const afterglow = require\('\.\/afterglow'\)/)
  const pickPlan = runner.slice(runner.indexOf('function pickPlan'), runner.indexOf('function pickScene'))
  assert.match(pickPlan, /afterglow\.build\(\{ wsDir: dir \|\| actDir\(\), now: now\(\) \}\)/)
  assert.match(pickPlan, /afterglow: trace/)
  const daze = runner.slice(runner.indexOf('async function sceneDaze'), runner.indexOf('/* ---------------- 调度'))
  assert.match(daze, /afterglow\.dazeRange\(ctx\.afterglow\)/)
  assert.match(daze, /rnd\(span\[0\], span\[1\]\) \* 1000/)
  const success = runner.slice(runner.indexOf("if(finished?.status==='done')"), runner.indexOf("}else{ctx.failed='activity-save-failed'"))
  assert.match(success, /if \(scene === 'daze' && ctx\.dir === actDir\(\)\)/)
  assert.match(success, /deps\.needs\?\.rest\?\.\(\)/)
  assert.ok(!runner.includes("discharge('session')"), '轻歇完成只退扫兴，不再走整场泄压造成重复/越界结算')
  assert.match(runner, /afterglow: String\(plan\.afterglow \|\| ''\)/)

  const host = fs.readFileSync(path.join(APP, 'src/main/companion/index.js'), 'utf8')
  const startStage = host.slice(host.indexOf('function startStage'), host.indexOf('function startStage') + 9000)
  assert.match(startStage, /needs: getNeeds\(\)/)

  const pickSrc = fs.readFileSync(path.join(APP, 'src/main/companion/activityPick.js'), 'utf8')
  assert.match(pickSrc, /why: 'afterglow-settle'/)
  assert.match(pickSrc, /!\(ag && ag\.mode === 'open'\) && rand\(\) < exploreRate/)
})
