/**
 * 0.81.0 阶段 1「解除普通沉默与关系惩罚的绑定」
 *
 * 任务书验收口径（原文）：
 *   · 普通沉默不扣关系分
 *   · 发言性质决定「是否等待回应」：自语/分享/普通关心/欢迎=无需回答；
 *     明确提问/请求选择=可等待；超时=结束等待或暂存事项，不循环追问
 *   · 区分「他没回答」和「他明确表达了什么」
 *   · 用户要求安静 → 主要改变打扰策略（与实际出口一致），情绪按语境决定
 *   · 旧版冷落状态要有迁移方案：保留原始记录和备份，不继续污染新体验
 *
 * 本文件覆盖：意图判定（单一权威）→ 等待队列 → 超时清算 → 日终结算 → 迁移 → 提示词
 */
const test = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const self = require('../src/main/companion/self')
const inner = require('../src/main/companion/inner')

// A3 policy fixture: transport admission is covered by the dedicated real-bridge suite.
let confirmedFixtureSeq = 0
function confirmedAsk(text, opts = {}) {
  const actor = require('../src/main/companion/inner')
  const proof = require('../src/main/assistant/replyReceipt').petProof(text, { seq: ++confirmedFixtureSeq, displayed: true }, actor.waitingContext())
  return actor.noteSayTimeout(text, { ...opts, proof })
}

function tmpWs () {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ryza-nosilence-'))
  self.ensure(dir)
  return dir
}

function ctxOf (ws, extra) {
  return Object.assign({
    wsDir: ws, roleId: 'a3-policy-control',
    log: () => {},
    feedback: 'on',
    cfgGet: () => ({ coldShoulderOn: true, coldShoulderMin: 3 }),
    idleSec: () => 0,
    exempt: () => false
  }, extra || {})
}

function pendingFile (ws) { return path.join(ws, 'self', 'pending-says.json') }
function readPending (ws) {
  try { return JSON.parse(fs.readFileSync(pendingFile(ws), 'utf8')) } catch { return [] }
}

test('0.81.0 意图判定：默认无需回应，只有真在问才等待（单一权威 speechIntent）', () => {
  // 明确的「不是问句」性质：欢迎/监督/做梦收场/闹钟 —— 句尾带问号也不算问
  assert.equal(inner.speechIntent('おかえりなさい！', 'welcome'), 'tell')
  assert.equal(inner.speechIntent('这个作业要写完了吗？', 'study'), 'tell')
  assert.equal(inner.speechIntent('今天几点睡？', 'alarm'), 'tell')
  assert.equal(inner.speechIntent('梦里的你也在写字吗？', 'dream'), 'tell')
  // 普通分享 / 关心 / 自语 —— 不需要回答
  assert.equal(inner.speechIntent('今天天气真好', 'watch'), 'tell')
  assert.equal(inner.speechIntent('你写了好久，喝口水吧', 'nudge'), 'tell')
  assert.equal(inner.speechIntent('这段代码看起来挺麻烦的', 'watch'), 'tell')
  // 真在问 —— 可等待
  assert.equal(inner.speechIntent('你在写第二章吗？', 'nudge'), 'ask')
  assert.equal(inner.speechIntent('要不要我陪你一起整理？', 'watch'), 'ask')
  assert.equal(inner.speechIntent('ねえ、何してるの？', 'watch'), 'ask')
  assert.equal(inner.speechIntent('今天想先做哪个', 'watch'), 'ask')
})

test('0.81.0 等待队列：只有「可等待」的发言才登记，普通分享不进队', () => {
  const ws = tmpWs()
  inner.setContext(ctxOf(ws))
  confirmedAsk('今天风好大', { intent: 'tell', kind: 'watch' })
  assert.equal(readPending(ws).length, 0, '普通分享不该登记等待')
  confirmedAsk('你在写第二章吗？', { intent: 'ask', kind: 'nudge' })
  const q = readPending(ws)
  assert.equal(q.length, 1, '明确的提问要登记')
  assert.equal(q[0].intent, 'passive-ask')
  assert.equal(q[0].kind, 'nudge')
})

test('0.81.0 核心验收：普通分享没人接 → 心情/安静度/连续被无视 全都不动，也不嘀咕', () => {
  const ws = tmpWs()
  const t0 = Date.now()
  const snubs = []
  self.patchState(ws, { mood: 0.5, moodAt: t0, quiet: 0, ignoreStreak: 0, snubStreak: 0 })
  inner.setContext(ctxOf(ws, { onSnubbed: (text, streak) => snubs.push({ text, streak }) }))

  // 她在电脑前陪了一个小时，说了三句分享，他没接
  for (const line of ['今天风好大', '你写了好久，喝口水吧', '这段代码看起来挺麻烦的']) {
    inner.noteSay(line, { intent: 'tell', kind: 'watch' })
    confirmedAsk(line, { intent: 'tell', kind: 'watch' })
  }
  inner.sweepSays(t0 + 10 * 60 * 1000)

  const st = self.getState(ws)
  assert.equal(st.ignoreStreak, 0, '普通未回应不新增冷落扣账: ' + st.ignoreStreak)
  assert.equal(st.snubStreak, 0, '不记这一阵被晾')
  assert.equal(st.quiet, 0, '安静度不该因为没人接话上升: ' + st.quiet)
  assert.ok(Math.abs(st.mood - 0.5) < 0.005, '心情不该因为没人接话下降: ' + st.mood)
  assert.equal(snubs.length, 0, '不该自动嘀咕（过期表达不补演）')
})

test('0.98.6 明确提问没人答 → 确认后被动等待再安静放下，全程不扣关系分', () => {
  const ws = tmpWs()
  const t0 = Date.now()
  const nudges = []
  inner.setContext(ctxOf(tmpWs()))   // 清掉上一条用例残留在模块级队列里的等待条目
  inner.setContext(ctxOf(ws, { onNudge: (p) => nudges.push(p) }))
  // 钉住抽样在每段上限：第一催≈140s、第二催≈+240s、放下≈+200s
  const origRandom = Math.random
  Math.random = () => 0.9999
  try {
    inner.noteSay('你今晚打算写第几章？', { intent: 'ask', kind: 'nudge' })
    confirmedAsk('你今晚打算写第几章？', { intent: 'ask', kind: 'nudge' })
  } finally { Math.random = origRandom }

  inner.sweepSays(t0 + 150 * 1000)
  assert.equal(nudges.length, 0, '第一催：顺口捡回话头')
  assert.equal(self.readEvents(ws).filter((e) => e.kind === 'unanswered').length, 0, '催促阶段不留事实')
  inner.sweepSays(t0 + 400 * 1000)
  assert.equal(nudges.length, 0, '第二催：带点小脾气')
  inner.sweepSays(t0 + 610 * 1000)

  const st = self.getState(ws)
  assert.equal(st.ignoreStreak, 0)
  assert.equal(st.quiet, 0)
  assert.equal(readPending(ws).length, 0, '等待结束，队列清空（放下之后不循环追问）')
  const unanswered = self.readEvents(ws).filter((e) => e.kind === 'unanswered')
  assert.equal(unanswered.length, 0, '沉默不生成未答事实')
  assert.deepEqual(unanswered, [])
})

test('0.81.0 他开口说了别的 → 等待结束（区分「没回答」与「明确表达了什么」）', () => {
  const ws = tmpWs()
  const t0 = Date.now()
  inner.setContext(ctxOf(ws))
  inner.noteSay('你在写第二章吗？', { intent: 'ask', kind: 'nudge' })
  confirmedAsk('你在写第二章吗？', { intent: 'ask', kind: 'nudge' })
  // 他回了一句别的话（不是回答，但确实开口了）
  inner.noteUser('先等下，我这有点事')
  inner.sweepSays(t0 + 6 * 60 * 1000)
  const st = self.getState(ws)
  assert.equal(st.ignoreStreak, 0)
  assert.equal(self.readEvents(ws).filter((e) => e.kind === 'unanswered').length, 0, '他开口了就不算没答')
})

test('0.81.0 请求安静：静默窗口让主动出口真的安静（打扰策略≠情绪），到点自动恢复', () => {
  const ws = tmpWs()
  inner.setContext(ctxOf(ws))
  assert.equal(inner.hushActive(), false, '平时不静默')
  // 他说了句「安静一点」——以前这句词表都没命中，打扰策略毫无变化
  inner.noteUser('安静一点，我在开会')
  const st = self.getState(ws)
  assert.ok(st.hushUntil > Date.now(), '要开出静默窗口: ' + st.hushUntil)
  assert.equal(inner.hushActive(), true)
  // 静默期只压「社交性打扰」，功能性的闹钟/监督照响
  assert.equal(inner.hushAllows('watch'), false)
  assert.equal(inner.hushAllows('nudge'), false)
  assert.equal(inner.hushAllows('welcome'), false)
  assert.equal(inner.hushAllows('alarm'), true)
  assert.equal(inner.hushAllows('study'), true)
  // 情绪：只算「他提醒了一下」，不是「他讨厌我」——不演委屈
  assert.ok(st.displeasure > 0 && st.displeasure < 0.5, '轻档 displeasure: ' + st.displeasure)
})

test('0.81.0 日终结算：一天全是没人接的分享 → quiet/ignoreStreak 不涨，统计仍可查', () => {
  const ws = tmpWs()
  const d = self.dateStr()
  // 造一天：20 句主动分享，一句都没人接
  for (let i = 0; i < 20; i++) {
    self.appendEvent(ws, { kind: self.SAY, text: '分享' + i, meta: { intent: 'tell', kind: 'watch' } })
  }
  self.patchState(ws, { quiet: 0, ignoreStreak: 0 })
  const s = self.dayStats(ws, d)
  assert.equal(s.says, 20, '账本还在（数据不丢）')
  assert.equal(s.asks, 0, '其中期待回应的 0 句')
  const st = self.settleDay(ws, d)
  assert.equal(st.ignoreStreak, 0, '不按回应率累加被无视: ' + st.ignoreStreak)
  assert.equal(st.quiet, 0, '安静度不涨: ' + st.quiet)
  assert.equal(st.lastDay, d, '日终标记照打（防重复结算）')
})

test('0.81.0 旧数据迁移：清零扣账、收敛安静度、原值进事件流+state.json 备份，且幂等', () => {
  const ws = tmpWs()
  // 模拟旧版本被沉默淹过的状态
  self.patchState(ws, { quiet: 0.75, ignoreStreak: 9, snubStreak: 4, lastSnubAt: Date.now(), mood: 0.2 })
  const before = self.getState(ws)
  const r = self.migrateSilencePenalty(ws)
  assert.equal(r.migrated, true)
  const st = self.getState(ws)
  assert.equal(st.ignoreStreak, 0, '跨天总账清零')
  assert.equal(st.snubStreak, 0, '鲜活冷落清零')
  assert.ok(st.quiet <= 0.3, '安静度收敛到可解释的范围: ' + st.quiet)
  assert.ok(st.mood < before.mood + 0.01, '心情不凭空拉满（不表演开心）')
  // 原始记录留底
  const files = fs.readdirSync(path.join(ws, 'self')).filter((f) => /^state\.json\.bak-/.test(f))
  assert.equal(files.length, 1, 'state.json 有备份: ' + files.join(','))
  const bak = JSON.parse(fs.readFileSync(path.join(ws, 'self', files[0]), 'utf8'))
  assert.equal(bak.ignoreStreak, 9, '备份里保留原始扣账')
  assert.equal(bak.quiet, 0.75)
  const ev = self.readEvents(ws).filter((e) => e.kind === 'migrate')
  assert.equal(ev.length, 1, '迁移留痕')
  assert.equal(ev[0].meta.ignoreStreak, 9, '事件里带原值')
  // 幂等：再跑一次什么都不动
  const r2 = self.migrateSilencePenalty(ws)
  assert.equal(r2.migrated, false)
  assert.equal(self.readEvents(ws).filter((e) => e.kind === 'migrate').length, 1)
})

test('0.81.0 提示词：沉默不再生成失落/收着的话（旧状态迁移后也一样）', () => {
  const ws = tmpWs()
  self.patchState(ws, { quiet: 0.75, ignoreStreak: 9, snubStreak: 4, lastSnubAt: Date.now() })
  self.migrateSilencePenalty(ws)
  const words = self.stateWords(self.getState(ws)).join('\n')
  assert.ok(!/没得到回应|收着点|小失落|泄气/.test(words), '不该有沉默引发的失落提示: ' + words)
})

test('0.81.0 出口一致：主动台词与嘀咕两个出口都按静默窗口直判（不是只拦一个）', () => {
  const src = fs.readFileSync(path.join(__dirname, '../src/main/companion/index.js'), 'utf8')
  // 两个出口各一处 + 0.83.0 候选裁决的注入一处（注入的是同一个函数，不是第二套规则）
  // + 0.92.x 表达候选台账（local-ready）一处 —— 共 4 处，全部走同一个 inner.hushAllows
  assert.equal((src.match(/inner\.hushAllows\(/g) || []).length, 4, 'sayProactive + sayNarration + 候选裁决注入 + 台账出口')
  assert.ok(src.includes('if (!inner.hushAllows(kind))'), 'sayProactive 直判')
  assert.ok(src.includes("if (!inner.hushAllows('narration'))"), 'sayNarration 直判')
  // 功能性的话照出：豁免名单里必须有闹钟与陪学
  const innerSrc = fs.readFileSync(path.join(__dirname, '../src/main/companion/inner.js'), 'utf8')
  assert.ok(/HUSH_EXEMPT_KINDS = new Set\(\['alarm', 'study'\]\)/.test(innerSrc), '闹钟/陪学豁免')
})
