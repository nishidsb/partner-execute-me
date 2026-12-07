'use strict'
/** 0.78.2 生长层升格三招：A 提案升格为行为准则段 / B few-shot 反锚定 / C 提案效果检查闭环 */
const test = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const self = require('../src/main/companion/self')
const style = require('../src/main/companion/style')

function mkWs () {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ryza-evo-'))
  const selfDir = path.join(dir, 'self')
  fs.mkdirSync(selfDir, { recursive: true })
  return { dir, selfDir }
}

test('A：proposalDirective 只收 active 提案，措辞是行为准则级', () => {
  const { dir } = mkWs()
  self.savePersona(dir, [
    { aspect: '说话方式', current: '句子长', proposed: '说得短一点', since: '2026-11-15', active: true },
    { aspect: '旧话题', current: '旧的', proposed: '已被顶掉的提案', since: '2026-11-01', active: false },
    { aspect: '待生效', current: '', proposed: '还没批的', since: '2026-11-16' } // active 缺省视为生效（applyPersona 写 true）
  ])
  const out = self.proposalDirective(dir)
  assert.ok(out.includes('行为准则'), '升格措辞: ' + out.slice(0, 80))
  assert.ok(out.includes('说得短一点'))
  assert.ok(!out.includes('已被顶掉的提案'), '退位提案不得出现')
  assert.ok(out.includes('以这些修正为准'), '要压过人设/世界书旧写法')
  // 无生效提案 → 空串（不注空段）
  const dir2 = mkWs().dir
  self.savePersona(dir2, [{ aspect: 'a', proposed: 'x', since: '2026-11-01', active: false }])
  assert.equal(self.proposalDirective(dir2), '')
})

test('A：promptBlock excludeProposals=true 时提案从 self 段剥离（老调用不传参行为照旧）', () => {
  const { dir } = mkWs()
  self.savePersona(dir, [{ aspect: '说话方式', proposed: '多用短句', since: '2026-11-15', active: true }])
  const stripped = self.promptBlock(dir, { excludeProposals: true })
  const legacy = self.promptBlock(dir, {})
  if (legacy) assert.ok(legacy.includes('多用短句'), '老路径保留提案')
  assert.ok(!stripped.includes('多用短句'), '新路径提案已剥离')
})

test('B：style.buildSection 带修正清单时头部宣示「以修正为准」；不带时保持原样', () => {
  const samples = [{ user: '今天好累', reply: '那早点休息', at: 1, lang: 'zh' }]
  const withCorr = style.buildSection(samples, '多用短句；先问一句打到哪一步了')
  assert.ok(withCorr.includes('以修正为准'))
  assert.ok(withCorr.includes('多用短句'))
  assert.ok(withCorr.length <= 800, '预算封顶仍然生效')
  const plain = style.buildSection(samples)
  assert.ok(!plain.includes('以修正为准'))
})

test('C：效果检查——changed 转正留档、unchanged 退位、unclear 留待下次、未到期/已查过跳过', async () => {
  const { dir } = mkWs()
  self.savePersona(dir, [
    { aspect: 'A1', proposed: '该短句', since: '2026-11-01', active: true },             // 到期，判 changed
    { aspect: 'A2', proposed: '该退位', since: '2026-11-01', active: true },            // 到期，判 unchanged
    { aspect: 'A3', proposed: '样本不足', since: '2026-11-01', active: true },          // 到期，判 unclear
    { aspect: 'A4', proposed: '还没到期', since: '2026-11-16', active: true },           // 未满 3 天
    { aspect: 'A5', proposed: '查过了', since: '2026-11-01', active: true, reviewedAt: '2026-11-14' } // 已查
  ])
  const history = [
    { role: 'assistant', content: '修正前的一句话', ts: Date.parse('2026-10-30T12:00:00') },
    { role: 'user', content: '他说的不算她的样本', ts: Date.parse('2026-11-18T12:00:00') },
    { role: 'assistant', content: '修正后的一句话', ts: Date.parse('2026-11-18T13:00:00') }
  ]
  const calls = []
  const judge = (prompt) => {
    calls.push(prompt)
    if (prompt.includes('该短句')) return 'changed'
    if (prompt.includes('该退位')) return '我觉得 unchanged'
    return 'unclear'
  }
  const res = await self.checkProposals(dir, { history, judge, today: '2026-11-17', minDays: 3 })
  assert.equal(res.handled, 2, '只处理两个到期的')
  const list = self.getPersona(dir)
  const a1 = list.find((p) => p.aspect === 'A1')
  const a2 = list.find((p) => p.aspect === 'A2')
  assert.equal(a1.verdict, 'changed'); assert.equal(a1.active, true); assert.equal(a1.reviewedAt, '2026-11-17')
  assert.equal(a2.verdict, 'unchanged'); assert.equal(a2.active, false, '无效提案退位')
  // growth.md 有两条留档
  const growth = fs.readFileSync(path.join(dir, 'self', 'growth.md'), 'utf8')
  assert.ok(growth.includes('提案转正：该短句'))
  assert.ok(growth.includes('提案退位：该退位'))
  // 判官收到的样本只有她的台词且分好了前后
  assert.ok(calls.length >= 2)
  const p1 = calls[0]
  assert.ok(p1.includes('修正前的一句话') && !p1.includes('他说的不算她的样本'), 'user 台词不进样本')
  // A4 未到期 / A3 unclear / A5 已查：都不动
  assert.equal(list.find((p) => p.aspect === 'A4').reviewedAt, undefined)
  assert.equal(list.find((p) => p.aspect === 'A3').reviewedAt, undefined)
  assert.equal(list.find((p) => p.aspect === 'A5').reviewedAt, '2026-11-14')
})

test('C：无判官时不误伤（skip 而不退位）', async () => {
  const { dir } = mkWs()
  self.savePersona(dir, [{ aspect: 'X', proposed: '没有判官', since: '2026-11-01', active: true }])
  const res = await self.checkProposals(dir, { today: '2026-11-17', history: [] })
  assert.equal(res.handled, 0)
  assert.equal(self.getPersona(dir)[0].active, true)
})
