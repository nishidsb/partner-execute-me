'use strict'
/* 0.91.0 Spine 任务书 B/C（SPINE-BLINK-STABILITY-SOFA-REWORK）· 去抖与沙发持续坐
 *
 * B（SP03）：确定性抖动源修两处——
 *   ① 许愿驱动收尾残差瞬跳：ret 相位 0.8s 时残差 ~7%（e^-0.8/0.3），交还光标前
 *      resetGaze 是硬复位 → 收尾可见一抖。延到 1.4s（残差 <1%）。
 *   ② 打盹闭眼 6s 竞态：napShow 补贴循环与 playSpineAction 的 faceTimer 同周期
 *      （都 6000ms）→ 每个周期「清轨开眼」与「贴片闭眼」同拍抢轨 5，睡脸闪一下。
 *      打盹改为直管轨 5：补贴时清掉 faceTimer、不再让 faceTimer 自动掀开闭眼。
 * C（SP04~SP06）：沙发=持续状态——
 *   自主探访与点播一致不设自动起身闹钟；短休中再点播 → 旧计时作废升级持续坐；
 *   座位失效（家具关/换屏/布局没了）→ 结束占座回退可见落点；
 *   渲染层重载/新窗补发 nap 状态（否则睡着恢复后睁着眼）；
 *   standIdle 守卫补 furnRest（旧定时器/待机档无权把坐着的人广播成站着）。
 */
const test = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const path = require('node:path')

const ROOT = path.join(__dirname, '..')
const rpet = fs.readFileSync(path.join(ROOT, 'src/renderer/overlay/pet.js'), 'utf8')
const mpet = fs.readFileSync(path.join(ROOT, 'src/main/companion/pet.js'), 'utf8')

/* ───────────── B1：许愿驱动收尾不再硬跳 ───────────── */
test('B1 许愿驱动 ret 收尾 ≥1.3s（残差 <1% 才交还光标，收尾不瞬跳）', () => {
  assert.match(rpet, /w\.t >= 1\.3|w\.t >= 1\.4/,
    'stepGaze 的 ret 相位阈值还是 0.8s：残差 ~7%，resetGaze 硬复位=收尾可见一抖')
})

/* ───────────── B2：打盹闭眼 6s 竞态 ───────────── */
test('B2 打盹补贴直管轨5：补贴前清 faceTimer，闭眼期间不被自动掀开', () => {
  // setNapShow 的 applyEyes 不再借 playSemanticAction（那会挂 6s faceTimer，与补贴循环同拍竞态）
  assert.match(rpet, /napShow[\s\S]{0,900}faceTimer = null[\s\S]{0,600}setAnimation\(5/,
    'applyEyes 应清掉 faceTimer 并直接在轨 5 挂循环闭眼（防同拍清轨开眼）')
  assert.match(rpet, /setNapShow[\s\S]{0,1200}setEmptyAnimation\(5/,
    'setNapShow(false) 要主动清轨 5（不依赖骨架重载兜底）')
})

/* ───────────── C1：沙发=持续状态（自主+点播一致） ───────────── */
test('C1-a 自主探访沙发也是持续坐（0.90.0 的 60~150s 初始调参被任务书升格覆盖）', () => {
  assert.match(mpet, /const sofaSit = item\.kind === 'sofa' && !nap && !corner/,
    'visitFurniture 里要有沙发持续坐判定')
  assert.match(mpet, /!!\(opt && opt\.persistent\) \|\| sofaSit/,
    '自主沙发坐也必须 persistent（不设自动起身闹钟）')
  assert.ok(!/60000 \+ Math\.random\(\) \* 90000/.test(mpet.replace(/[^;\n]*0\.90\.0[^;\n]*/g, '')),
    '60~150s 短休计时应已移除（升格为持续坐）')
})

test('C1-b 点播 already 升级：短休计时还在 → 旧计时作废、原地保持姿态', () => {
  assert.match(mpet, /function upgradeFurnRest \(why\)/, '要有升级辅助函数')
  assert.match(mpet, /furnRest\.timer = null[\s\S]{0,200}furnRest\.plannedMs = 0/,
    '升级=清旧 timer + plannedMs 归零（持续坐）')
  assert.match(mpet, /upgradeFurnRest\('furniture-command'\)/,
    'furnitureCommand 的 already 分支要升级短休')
  assert.match(mpet, /upgradeFurnRest\('sit-command'\)/,
    'sitOnCommand 的 already 分支也要升级短休')
})

test('C1-c 睡着在沙发被点播「坐沙发」→ 原地醒来改持续坐（nap 翻转 + 广播闭眼贴片下线）', () => {
  assert.match(mpet, /furnRest\.nap = false[\s\S]{0,300}kind: 'nap', on: false/,
    '唤醒要翻 nap 标志并广播 nap off（渲染层 setNapShow(false) 收闭眼）')
})

/* ───────────── C3：起身/失效/恢复 幂等 ───────────── */
test('C3-a 座位失效：布局里没有这个座位 → 结束占座回退可见落点（seat-invalid）', () => {
  assert.match(mpet, /leaveFurnitureRest\(true, 'seat-invalid'\)/,
    'pushFurniture/布局变更时要检查当前座位还在不在')
})

test('C3-b 渲染层重载/新窗：补发 nap 状态（不然睡着的她恢复后睁着眼）', () => {
  assert.match(mpet, /kind: 'nap', on: !!\(furnRest && furnRest\.nap\)/,
    'pushTo 要补发 nap 开关')
})

test('C3-c standIdle 守卫补 furnRest：待机档无权把沙发坐着的人广播成站着', () => {
  assert.match(mpet, /if \(drag \|\| ledge \|\| rest \|\| groundRest \|\| furnRest \|\| !state\.visible\)/,
    'standIdle 的守卫少了 furnRest')
})

test('C3-d 落座代次落账：furnRest 带 gen，起身日志带实际时长（既有 0.90.0 账目保留）', () => {
  assert.match(mpet, /gen: \+\+furnGen|gen: furnGen/, '落座要带代次（过期定时器对不上号）')
  assert.match(mpet, /sitAt: Date\.now\(\)/, '坐下时间落账（0.90.0 既有）')
  assert.match(mpet, /'planned-up'|'user-command'|'replaced'|'seat-invalid'/, '起身原因枚举')
})
