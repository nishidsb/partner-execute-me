'use strict'
/**
 * round13 — T 线二（理解用户事件的阶段与耗时）验收回放（0.94.0）
 *
 * 任务书 §4/§6：
 *   T05 煮饭后 3 分钟回来 / 吃饭后 3 分钟回来 / 启动电饭煲后回来
 *       → 保留不同事件阶段，经过时间自然理解/轻确认，不一律认定已吃完
 *   T06 隔 40 分钟回来 / 明确已吃完 / 取消做饭 / 短时热饭
 *       → 经过时间不自行证明完成，明确事实优先且后续不反复盘问
 *   T07 中文输入/日语输出、多事件、手机重新互动
 *       → 主体/渠道/时态不串，回来不自动等于回电脑或完成任务
 *
 * 全部用真实临时文件走宿主同款 fs io。
 */
const test = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const ue = require('../src/main/companion/userEvents')

function tmpWs () {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'ryza-userevents-'))
}
const MIN = 60 * 1000

/* ---------------- 解析边界 ---------------- */
test('解析：煮饭/吃饭/回来/取消/明确陈述，未来时「等下回来」不算回来，问句不当结论', () => {
  assert.deepStrictEqual(ue.extract('我去煮饭，等下回来').map((a) => a.act), ['start'])
  assert.strictEqual(ue.extract('我去煮饭，等下回来')[0].kind, 'cook')
  assert.strictEqual(ue.extract('我去煮饭，等下回来')[0].stage, 'prepare')
  assert.deepStrictEqual(ue.extract('我回来了').map((a) => a.act), ['return'])
  assert.deepStrictEqual(ue.extract('ただいま〜').map((a) => a.act), ['return'])
  assert.strictEqual(ue.extract('吃了吗？').length, 0, '问句不是陈述')
  assert.deepStrictEqual(ue.extract('吃完了').map((a) => a.act), ['done'])
  assert.deepStrictEqual(ue.extract('电饭煲按上了').map((a) => [a.act, a.kind, a.stage]), [['stage', 'cook', 'doing']])
  assert.deepStrictEqual(ue.extract('热个剩饭').map((a) => [a.act, a.kind, a.short]), [['start', 'cook', true]])
  assert.deepStrictEqual(ue.extract('不做了').map((a) => [a.act, a.kind]), [['cancel', 'cook']])
  assert.deepStrictEqual(ue.extract('先不吃了').map((a) => [a.act, a.kind]), [['cancel', 'meal']])
  assert.deepStrictEqual(ue.extract('去拿个快递').map((a) => a.kind), ['errand'])
  assert.deepStrictEqual(ue.extract('シャワー浴びてくる').map((a) => a.kind), ['shower'])
})

/* ---------------- T05：回来≠完成，保留不同阶段 ---------------- */
test('T05-a 煮饭后 3 分钟回来：保持「准备/烹饪中」可能性，不一律认定吃完', () => {
  const ws = tmpWs()
  const t0 = 1000 * MIN
  ue.noteUserWords(ws, '我去煮饭，等下回来', { channel: 'desktop', now: t0 })
  ue.noteUserWords(ws, '我回来了', { channel: 'desktop', now: t0 + 3 * MIN })
  const b = ue.block(ws, t0 + 3 * MIN)
  assert.ok(b.includes('煮饭'), '事件在案：' + b.slice(0, 80))
  assert.ok(b.includes('不等于这件事完成') || b.includes('不代表'), '回来≠完成要写明')
  assert.ok(b.includes('3 分钟'), '经过时间如实给出')
  assert.ok(!/吃完了/.test(b.split('硬规则')[0]), '绝不自动认成「刚吃完」')
  assert.ok(b.includes('轻确认'), '指导轻确认一次')
})

test('T05-b 吃饭后 3 分钟回来 vs 煮饭后 3 分钟回来：事件阶段不同', () => {
  const ws = tmpWs()
  const t0 = 1000 * MIN
  ue.noteUserWords(ws, '去吃个饭', { channel: 'desktop', now: t0 })
  ue.noteUserWords(ws, '回来了', { channel: 'desktop', now: t0 + 3 * MIN })
  const b = ue.block(ws, t0 + 3 * MIN)
  assert.ok(b.includes('吃饭'), '吃饭事件在案')
  assert.ok(b.includes('具体到哪一步他没细说') || b.includes('吃没吃'), '吃没吃未知（去吃饭≠在吃≠吃完）')
})

test('T05-c 启动电饭煲后回来：明确陈述推进阶段（doing），不回退不冒进', () => {
  const ws = tmpWs()
  const t0 = 1000 * MIN
  ue.noteUserWords(ws, '我去煮饭，等下回来', { channel: 'desktop', now: t0 })
  ue.noteUserWords(ws, '电饭煲按上了', { channel: 'desktop', now: t0 + 2 * MIN })
  ue.noteUserWords(ws, '回来了', { channel: 'desktop', now: t0 + 5 * MIN })
  const st = ue.load(ws)
  const ev = st.events[0]
  assert.strictEqual(ev.stage, 'doing', '明确陈述优先：阶段推进到烹饪中')
  assert.strictEqual(ev.stageRaw, '电饭煲按上了', '推进证据是原话')
})

/* ---------------- T06：经过时间不当完成证据；明确事实优先且不反复盘问 ---------------- */
test('T06-a 隔 40 分钟回来：仍不自行宣布「应该吃完了」', () => {
  const ws = tmpWs()
  const t0 = 1000 * MIN
  ue.noteUserWords(ws, '我去煮饭，等下回来', { channel: 'desktop', now: t0 })
  ue.noteUserWords(ws, '回来了', { channel: 'desktop', now: t0 + 40 * MIN })
  const b = ue.block(ws, t0 + 40 * MIN)
  assert.ok(b.includes('40 分钟'), '经过时间如实给出')
  assert.ok(b.includes('目前阶段：'), '事件只陈述已知阶段，不下结论')
  assert.ok(!/已经吃完|吃好了|大概吃完了/.test(b), '时间不自行证明完成（不出现完成断言）')
  assert.ok(b.includes('时间长短只是参考，不是完成证据'), '硬规则在案')
})

test('T06-b 明确说「吃完了」：结论入案，后续不再引导盘问', () => {
  const ws = tmpWs()
  const t0 = 1000 * MIN
  ue.noteUserWords(ws, '我去煮饭，等下回来', { channel: 'desktop', now: t0 })
  ue.noteUserWords(ws, '吃完了', { channel: 'desktop', now: t0 + 30 * MIN })
  const st = ue.load(ws)
  assert.strictEqual(st.events[0].stage, 'done', '明确事实优先 → 完成')
  const b = ue.block(ws, t0 + 35 * MIN)
  assert.ok(b.includes('确认的事实'), '已确认事实要被采用')
  assert.ok(b.includes('别再问他做没做/吃没吃'), '不反复盘问')
})

test('T06-c 取消做饭：cancelled，不再当作他惦记的事', () => {
  const ws = tmpWs()
  const t0 = 1000 * MIN
  ue.noteUserWords(ws, '我去煮饭，等下回来', { channel: 'desktop', now: t0 })
  ue.noteUserWords(ws, '算了不做了', { channel: 'desktop', now: t0 + 10 * MIN })
  const st = ue.load(ws)
  assert.strictEqual(st.events[0].stage, 'cancelled')
  const b = ue.block(ws, t0 + 12 * MIN)
  assert.ok(b.includes('取消了'), '取消也要有明确收尾')
})

test('T06-d 短时热饭：短预期 + 时间不当完成证据（短时完成可以是真实的，不强行质疑）', () => {
  const ws = tmpWs()
  const t0 = 1000 * MIN
  ue.noteUserWords(ws, '热个剩饭', { channel: 'desktop', now: t0 })
  ue.noteUserWords(ws, '回来了', { channel: 'desktop', now: t0 + 3 * MIN })
  const b = ue.block(ws, t0 + 3 * MIN)
  assert.ok(b.includes('很快——热个剩饭确实用不了多久'), '合理性按事件类型调整，不质疑短时完成')
  assert.ok(!b.includes('这么快？'), '热剩饭 3 分钟不奇怪，不需要惊讶式确认')
})

/* ---------------- T07：多事件、渠道、时态不串 ---------------- */
test('T07-a 多事件并存：煮饭与拿快递互不串、不互相覆盖', () => {
  const ws = tmpWs()
  const t0 = 1000 * MIN
  ue.noteUserWords(ws, '我去煮饭，等下回来', { channel: 'desktop', now: t0 })
  ue.noteUserWords(ws, '顺便下楼拿个快递', { channel: 'desktop', now: t0 + 5 * MIN })
  const st = ue.load(ws)
  const flying = ue.flyingOf(st)
  assert.strictEqual(flying.length, 2, '两个事件并存')
  assert.deepStrictEqual(flying.map((e) => e.kind).sort(), ['cook', 'errand'])
  const b = ue.block(ws, t0 + 6 * MIN)
  assert.ok(b.includes('煮饭') && b.includes('快递'), '两个事件都在上下文里')
})

test('T07-b 手机（im）渠道重新互动：不证明回到电脑前，渠道如实记录', () => {
  const ws = tmpWs()
  const t0 = 1000 * MIN
  ue.noteUserWords(ws, '我去洗澡', { channel: 'desktop', now: t0 })
  ue.noteUserWords(ws, '我回来了', { channel: 'im', now: t0 + 15 * MIN })
  const b = ue.block(ws, t0 + 16 * MIN)
  assert.ok(b.includes('手机/外部消息'), '渠道如实入账')
  assert.ok(b.includes('不代表他回到了电脑前'), '手机消息不能独自证明回到电脑前')
})

test('T07-c 重复提及不重复开始、不续命；日语输入照常解析', () => {
  const ws = tmpWs()
  const t0 = 1000 * MIN
  ue.noteUserWords(ws, '我去煮饭', { channel: 'desktop', now: t0 })
  ue.noteUserWords(ws, 'ご飯を作ってくるね', { channel: 'desktop', now: t0 + 2 * MIN })
  const st = ue.load(ws)
  assert.strictEqual(ue.flyingOf(st).length, 1, '改口/重复提及：不重复开始')
  assert.strictEqual(st.events[0].startedAt, t0, '不续命：开始时间保留第一次的')
  assert.strictEqual(st.events[0].evidence.length, 2, '证据补记')
})

test('T07-d 记忆回放保留当时日期与时态（原话+时间戳在案）', () => {
  const ws = tmpWs()
  const t0 = 1000 * MIN
  ue.noteUserWords(ws, '我去煮饭，等下回来', { channel: 'desktop', now: t0 })
  const st = ue.load(ws)
  const ev = st.events[0]
  assert.strictEqual(ev.raw, '我去煮饭，等下回来', '原话保留')
  assert.strictEqual(ev.startedAt, t0, '开始时间保留（绝对时间戳，回放时换算当时日期与时态）')
  assert.strictEqual(ev.channel, 'desktop')
})
