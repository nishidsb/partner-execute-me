/**
 * 冷落感知（snub）的历史用例，0.81.0 按任务书阶段 1 改判。
 *
 * 现在的契约（改判原因见 no-silence-penalty.test.js 头注释）：
 *   · noteSnub 已删除——「她说话没人接」不再记账，「普通沉默不扣关系分」是硬约束
 *     （他开着游戏一小时没理她，不该攒出一笔债）；
 *   · snubStreak 字段只留作旧存档读取（迁移会清零并备份原值），没有任何写入方；
 *   · 提示词也不再因为沉默翻译出「小失落 / 把话收着」——那是沉默扣账的最后一道出口；
 *   · 剩下的价值在「等待怎么结束」：inner.sweepSays 只结束等待、只留事实。
 */
const test = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const self = require('../src/main/companion/self')

// A3 policy fixture: transport admission is covered by the dedicated real-bridge suite.
let confirmedFixtureSeq = 0
function confirmedAsk(text, opts = {}) {
  const actor = require('../src/main/companion/inner')
  const proof = require('../src/main/assistant/replyReceipt').petProof(text, { seq: ++confirmedFixtureSeq, displayed: true }, actor.waitingContext())
  return actor.noteSayTimeout(text, { ...opts, proof })
}

function tmpWs () {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ryza-snub-'))
  self.ensure(dir)
  return dir
}

test('0.81.0 沉默不再记账：产品里没有 noteSnub 这个入口了', () => {
  assert.equal(typeof self.noteSnub, 'undefined', '沉默扣账的记账函数必须删掉，防止后人再接回去')
})

test('0.81.0 snubStreakNow：旧存档的值仍能正确读出（读接口保留给 rhythm），但没人再写新值', () => {
  const ws = tmpWs()
  const t0 = Date.now()
  assert.equal(self.snubStreakNow(ws, t0), 0, '从没被晾过 = 0')
  // 旧存档残留（新代码不会写出这种值，这里手动构造）
  self.patchState(ws, { snubStreak: 1, lastSnubAt: t0 })
  assert.equal(self.snubStreakNow(ws, t0 + 30 * 60 * 1000), 1, '30 分钟内还记得')
  assert.equal(self.snubStreakNow(ws, t0 + 130 * 60 * 1000), 0, '2 小时没新增 = 翻篇')
})

test('0.81.0 stateWords：旧存档里存在 snub 残留时，也不翻译成失落/收着', () => {
  const ws = tmpWs()
  // 模拟旧版本留下的账（新代码不会再产生这种值）
  self.patchState(ws, {
    snubStreak: 4,
    lastSnubAt: Date.now(),
    ignoreStreak: 6,
    quiet: 0.5
  })
  const w = self.stateWords(self.getState(ws)).join('\n')
  assert.ok(!/小失落|泄气|没得到回应|把话收着/.test(w), '不该有沉默引发的情绪提示: ' + w)
})

test('0.98.6 inner.sweepSays：确认后被动等待，到期不催不留沉默事实，全程不记账', async () => {
  const inner = require('../src/main/companion/inner')
  const ws = tmpWs()
  const t0 = Date.now()
  const snubs = []
  const nudges = []
  let exempt = false
  let idle = 0   // 默认：人在电脑前
  self.patchState(ws, { mood: 0.5, moodAt: t0, quiet: 0, ignoreStreak: 0, snubStreak: 0 })
  inner.setContext({
    wsDir: ws, roleId: 'a3-policy-control',
    log: () => { },
    feedback: 'on',
    cfgGet: () => ({ coldShoulderOn: true, coldShoulderMin: 3 }),
    idleSec: () => idle,
    exempt: () => exempt,
    onSnubbed: (text, streak) => snubs.push({ text, streak }),
    onNudge: (p) => nudges.push(p)
  })
  // 一句普通分享（不需要回应）→ 根本不该进队
  confirmedAsk('今天风好大', { intent: 'tell', kind: 'watch' })
  inner.sweepSays(t0 + 4 * 60 * 1000)
  assert.equal(self.getState(ws).ignoreStreak, 0, '普通分享没人接不记账')
  // 一句真的在问他 → 登记等待；抽样钉在每段上限（第一催≈140s）
  const origRandom = Math.random
  Math.random = () => 0.9999
  try {
    confirmedAsk('你在写第二章吗？', { intent: 'ask', kind: 'nudge' })
  } finally { Math.random = origRandom }
  inner.sweepSays(t0 + 60 * 1000)
  assert.equal(self.readEvents(ws).filter((e) => e.kind === 'unanswered').length, 0, '还没到催促点')
  // 第一催、第二催：账全程不动
  inner.sweepSays(t0 + 150 * 1000)
  assert.equal(nudges.length, 0, '第一催 fired')
  inner.sweepSays(t0 + 400 * 1000)
  assert.equal(nudges.length, 0, '第二催 fired')
  const st = self.getState(ws)
  assert.equal(st.ignoreStreak, 0, '催促不记冷落扣账')
  assert.equal(st.snubStreak, 0)
  assert.equal(st.quiet, 0, '安静度不动')
  assert.ok(Math.abs(st.mood - 0.5) < 0.005, '心情不动: ' + st.mood)
  assert.equal(snubs.length, 0, '不再当场嘀咕')
  assert.equal(self.readEvents(ws).filter((e) => e.kind === 'unanswered').length, 0, '催促阶段不算没答')
  // 催够了还没答 → 放下：只留一条事实，不记账
  inner.sweepSays(t0 + 610 * 1000)
  const st2 = self.getState(ws)
  assert.equal(st2.ignoreStreak, 0, '放下不记冷落扣账')
  assert.equal(st2.snubStreak, 0)
  assert.equal(st2.quiet, 0, '安静度不动')
  assert.ok(Math.abs(st2.mood - 0.5) < 0.005, '心情不动: ' + st2.mood)
  assert.equal(snubs.length, 0, '不再当场嘀咕')
  assert.equal(self.readEvents(ws).filter((e) => e.kind === 'unanswered').length, 0, '放下时只留一条事实')
  // 人不在电脑前（idle 10 分钟）→ 连事实都不催不留（他根本没在，没人该答）
  idle = 600
  confirmedAsk('今晚吃什么好呢？', { intent: 'ask', kind: 'nudge' })
  inner.sweepSays(t0 + 12 * 60 * 1000)
  assert.equal(self.readEvents(ws).filter((e) => e.kind === 'unanswered').length, 0, '人不在不留痕')
  // 游戏/学习豁免 → 同样不催不留
  idle = 0
  exempt = true
  confirmedAsk('要不要一起整理？', { intent: 'ask', kind: 'nudge' })
  inner.sweepSays(t0 + 16 * 60 * 1000)
  assert.equal(self.readEvents(ws).filter((e) => e.kind === 'unanswered').length, 0, '豁免不留痕')
})

test('0.46.33 sweepSays：coldShoulderOn=false 或负反馈关闭 → 只清账不记情绪', async () => {
  const inner = require('../src/main/companion/inner')
  const ws = tmpWs()
  const t0 = Date.now()
  const snubs = []
  let on = false
  inner.setContext({
    wsDir: ws, roleId: 'a3-policy-control',
    log: () => { },
    feedback: 'on',
    cfgGet: () => ({ coldShoulderOn: on, coldShoulderMin: 3 }),
    idleSec: () => 0,
    exempt: () => false,
    onSnubbed: (t, s) => snubs.push(s)
  })
  confirmedAsk('一句话')
  inner.sweepSays(t0 + 5 * 60 * 1000)
  assert.equal(self.snubStreakNow(ws, t0 + 5 * 60 * 1000), 0, '开关关了不记')
  assert.equal(snubs.length, 0)
})

test('0.46.34 心情自然回血（0.62.4 两段式）：小缺口快回、满值封顶、真实心情写点带 moodAt', () => {
  const ws = tmpWs()
  // 小缺口 0.03（≤0.15）照旧 0.3/h：计时点拨回 1 小时前 → 回满
  self.patchState(ws, { mood: 0.97, moodAt: Date.now() - 3600e3 })
  let st = self.getState(ws)
  assert.ok(Math.abs(st.mood - 1) < 0.01, '小缺口 1 小时回满: ' + st.mood)
  // 深谷 0.2（缺口 0.8>0.15）：1 小时只按 K 慢回 ≈0.216，不再一夜回满（0.62.4 残值）
  self.patchState(ws, { mood: 0.2, moodAt: Date.now() - 3600e3 })
  st = self.getState(ws)
  assert.ok(st.mood > 0.20 && st.mood < 0.26, '深谷 1 小时只慢回一点: ' + st.mood)
  const onDisk = JSON.parse(fs.readFileSync(path.join(ws, 'self', 'state.json'), 'utf8'))
  assert.ok(onDisk.mood > 0.2, '回血已落盘: ' + onDisk.mood)
  assert.ok(onDisk.moodAt > Date.now() - 60000, '落盘时计时点已重置')
  // 满值不超封顶：mood=1、计时点拨回很久 → 仍是 1
  self.patchState(ws, { mood: 1, moodAt: Date.now() - 10 * 3600e3 })
  assert.equal(self.getState(ws).mood, 1, '满值不超 1')
  // 真实路径（0.81.0：沉默扣账已删，这里用「被扔出去」这条明确互动验证）：
  // 心情掉的同时 moodAt=now，回血不会凭空抵消这次扣减
  self.patchState(ws, { mood: 0.5, moodAt: Date.now() })
  const s = self.noteAttention(ws, 'throw')
  assert.ok(s.mood <= 0.3, '扔出去心情掉: ' + s.mood)
  assert.ok(Math.abs(s.moodAt - Date.now()) < 5000, 'noteAttention 重置回血计时')
})

test('0.46.34 老状态没有 moodAt：不凭空回血，从现在起算', () => {
  const ws = tmpWs()
  self.patchState(ws, { mood: 0.3 })
  self.patchState(ws, { moodAt: 0 }) // 模拟 0.46.33 及以前的老状态文件
  const st = self.getState(ws)
  assert.ok(Math.abs(st.mood - 0.3) < 0.01, '老状态读时不回血: ' + st.mood)
  assert.ok(st.moodAt > 0, '但已记下计时起点')
})

test('0.46.33 rhythm：被晾的那阵子主动开口最小间隔拉长', async () => {
  const rhythm = require('../src/main/companion/rhythm')
  let snub = 0
  const inst = rhythm.createRhythm({
    cfgGet: () => ({ proactiveMinGapSec: 600, proactivePerHour: 4, dailyMax: 10 }),
    log: () => { },
    snubStreakOf: () => snub,
    now: () => t
  })
  let t = 1_800_000_000_000
  // 不调 start()：它会给首次开口设 10 分钟缓冲（not-yet），这测试只关心 min-gap 拉长。
  // 注意 ask 只「问」不记，lastAt 由 note() 在开口成功后记——跟宿主的真实调用顺序一致。
  // 没被晾：minGap=10min
  let r = inst.ask('nudge')
  assert.ok(r.ok === true, '首次可开口: ' + JSON.stringify(r))
  inst.note('nudge')
  // 5 分钟后再想开口 → min-gap 10 分钟挡住
  t += 5 * 60 * 1000
  r = inst.ask('nudge')
  assert.equal(r.ok, false)
  assert.ok(Math.abs(r.waitMs - 5 * 60 * 1000) < 1000, '无冷落 waitMs=剩余 minGap: ' + r.waitMs)
  // 被晾 2 次：gap = 10min × 1.8 = 18min
  snub = 2
  t += 5 * 60 * 1000   // now距上次开口 10min，gap 18min → 仍挡
  r = inst.ask('nudge')
  assert.equal(r.ok, false, '被晾后间隔拉长应仍挡住: ' + JSON.stringify(r))
  assert.ok(r.waitMs > 7 * 60 * 1000, '拉长后的剩余等待应 > 7 分钟: ' + r.waitMs)
})

test('0.81.0 晚安静默期：等待直接作废，不记任何东西（道晚安后不接话天经地义）', async () => {
  const inner = require('../src/main/companion/inner')
  const ws = tmpWs()
  const t0 = Date.now()
  const snubs = []
  let sleepQuiet = false
  self.patchState(ws, { mood: 0.5, moodAt: t0, quiet: 0, ignoreStreak: 0 })
  inner.setContext({
    wsDir: ws, roleId: 'a3-policy-control',
    log: () => { },
    feedback: 'on',
    cfgGet: () => ({ coldShoulderOn: true, coldShoulderMin: 3 }),
    idleSec: () => 0,   // 人在电脑前（半夜用电脑工作很正常）
    exempt: () => sleepQuiet,   // 宿主把晚安静默并进豁免
    onSnubbed: (text, streak) => snubs.push({ text, streak })
  })
  // 她问了句、他正在晚安静默期 → 等待作废，连「没答」的事实都不留，也不催
  confirmedAsk('夜更深了，你还不睡吗？', { intent: 'ask', kind: 'nudge' })
  sleepQuiet = true
  inner.sweepSays(t0 + 4 * 60 * 1000)
  assert.equal(self.getState(ws).ignoreStreak, 0, '静默期不记账')
  assert.equal(snubs.length, 0, '静默期不嘀咕不 TTS')
  assert.equal(self.readEvents(ws).filter((e) => e.kind === 'unanswered').length, 0, '静默期不留痕')
  // 天亮静默解除 → 照常催两回再放下（仍然不记账）
  sleepQuiet = false
  confirmedAsk('早啊，睡得还好吗？', { intent: 'ask', kind: 'nudge' })
  inner.sweepSays(t0 + 8 * 60 * 1000)
  assert.equal(self.getState(ws).ignoreStreak, 0)
  assert.equal(snubs.length, 0)
  assert.equal(self.readEvents(ws).filter((e) => e.kind === 'unanswered').length, 0, '第一催阶段不算没答')
  inner.sweepSays(t0 + 8 * 60 * 1000 + 400 * 1000)
  inner.sweepSays(t0 + 8 * 60 * 1000 + 610 * 1000)
  assert.equal(self.readEvents(ws).filter((e) => e.kind === 'unanswered').length, 0, '催够放下后照常留事实')
})
