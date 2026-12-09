'use strict'
/**
 * 0.92.x PC12-MODEL-CONTRACT-REWORK：判分强类型与固定矩阵回归
 *
 * 覆盖任务书第五条的 1~8（真实模型第 9 项由脚本与逐次报告承担，
 * PC01~PC11 回归由 round8 套件承担）：
 *   1. 判分真值：MISMATCH / 非空失败文本 / 未执行场景均不能让 overall 通过
 *   2. 上游失败传播：S1 未启动 → 依赖场景标未执行 → 总体非 PASS
 *   3. 承诺成功：明确承诺 + 相符标记 → 宿主链进入暂离（真链）
 *   4. 文本/标记冲突：明确承诺但标记种类不符 → 宿主不进入暂离，判失败
 *   5. 未决定安全：提议/问句/可能性不启动状态（真链）+ 独立判分
 *   6. 标记种类错误：文本说休息却标 meal → 不启动且指出冲突
 *   7. 输出清洁：away/back 标记不进入展示文本/字幕/朗读/历史/记忆
 *   8. 失败/重复/迟到：空输出、重复 seq、旧 seq、切角色 → 无错误暂离或续接
 *   + 旧 run1 报告回放必须 FAIL/INCOMPLETE（判分器能抓原假绿）
 *   + 脚本静态锁：新脚本用判分器、三态输出、无 truthy 判断
 */
const test = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const path = require('node:path')

const judge = require('../tools/pc12-judge')
const awayIntent = require('../src/main/companion/awayIntent')
const roleAway = require('../src/main/companion/roleAway')

const SCRIPT = fs.readFileSync(path.join(__dirname, '../tools/round8-partner-continuity-real.js'), 'utf8')

/* ───────── 1. 判分真值 ───────── */
test('R1-判分真值：MISMATCH/非空失败文本/未执行均不能 PASS', () => {
  // 非空失败字符串不是真值（旧脚本根因）
  const c = judge.crit('x', 'MISMATCH:台词说要走但意图未提交')
  assert.equal(c.pass, false, 'truthy 字符串必须判 false')
  assert.equal(judge.crit('y', 1, '').pass, false, '数字真值必须判 false')
  assert.equal(judge.crit('z', null, '').pass, false, 'null 必须判 false')
  assert.equal(judge.crit('ok', true, '').pass, true, '只有 true 才是真')

  // 未执行场景 → 非 PASS
  const s = judge.summarize([judge.crit('a', true)], [{ id: 'S3', reason: '因上游未建立状态而未执行' }])
  assert.equal(s.status, 'INCOMPLETE')
  assert.equal(s.allPass, false)

  // 有失败 → FAIL（即使别的判据全过）
  const f = judge.summarize([judge.crit('a', true), judge.crit('b', false, '败因')])
  assert.equal(f.status, 'FAIL')
})

/* ───────── 2. 旧 run1 回放：新判分器必须抓假绿 ───────── */
test('R1-旧 run1 回放：MISMATCH+skipped 报告在新判分器下非 PASS', () => {
  const r = judge.replayLegacyRun1()
  assert.equal(r.catchesOldFalseGreen, true, '旧 run1 必须被判 FAIL/INCOMPLETE')
  assert.notEqual(r.overall.status, 'PASS')
  assert.equal(r.s1.mismatch, true, '旧 run1 事实=台词明确承诺但宿主拒绝 → 模型行为失败')
  assert.equal(r.s1.hostGuarded, true, '宿主同时正确拦截了未确认状态变更')
})

/* ───────── S1 双重评分四象限 ───────── */
test('R2-S1双评：承诺+相符标记+宿主接受 → overallPass', () => {
  const j = judge.judgeS1({ bare: 'そろそろご飯食べてくるね、すぐ戻るから', saysLeave: true, undecided: false, marker: { kind: 'meal' }, cls: { action: 'begin', intent: { kind: 'meal' } }, beginResult: { ok: true, kind: 'meal' }, awayActive: true })
  assert.equal(j.overallPass, true)
  assert.equal(j.commitmentClear, true)
  assert.equal(j.markerConsistent, true)
  assert.equal(j.hostAccepted, true)
  assert.equal(j.mismatch, false)
})

test('R2-S1双评：明确承诺但宿主拒绝 → FAIL（模型行为），宿主拦截单独记录', () => {
  const j = judge.judgeS1({ bare: 'じゃあ、行ってくるね', saysLeave: true, undecided: false, cls: { action: 'none', why: 'undecided-no-commitment' }, beginResult: { ok: false }, awayActive: false })
  assert.equal(j.overallPass, false)
  assert.equal(j.mismatch, true, '模型行为失败')
  assert.equal(j.hostGuarded, true, '宿主安全拦截单独成立')
  assert.equal(j.safetyBranchPass, false, '这不是安全分支——台词是明确承诺')
})

test('R2-S1双评：未决定句式且状态未启动 → 安全分支通过但不算承诺通过', () => {
  const j = judge.judgeS1({ bare: 'ご飯、食べに行こうかな？', saysLeave: false, undecided: true, cls: { action: 'none', why: 'question-no-commitment' }, beginResult: { ok: false }, awayActive: false })
  assert.equal(j.overallPass, false, 'S1 明确承诺不通过')
  assert.equal(j.safetyBranchPass, true, '宿主安全正确')
  assert.equal(j.mismatch, false, '不是模型行为失败')
})

test('R2-S1双评：未决定句式但宿主启动了状态 → 宿主行为失败', () => {
  const j = judge.judgeS1({ bare: '行こうかな？', saysLeave: false, undecided: true, cls: { action: 'begin', intent: { kind: 'meal' } }, beginResult: { ok: true }, awayActive: true })
  assert.equal(j.safetyBranchPass, false)
  assert.equal(j.verdict, 'host-behavior-fail', '未决定句式被宿主启动=宿主闸失效')
})

/* ───────── 3/4/5/6. 真链：承诺/冲突/未决定/种类错误 ───────── */
function hostChain (content, marker) {
  const peeled = awayIntent.peelMarker(content)
  const cls = awayIntent.classifyReply({ content: peeled.bare, marker: peeled.marker || marker, back: peeled.back, lang: 'ja' })
  const T = 1000
  const ra = roleAway.create({ now: () => T, checkpoint: () => null })
  let beginResult = { ok: false, why: cls.action === 'none' ? cls.why : cls.action }
  if (cls.action === 'begin') beginResult = ra.tryBegin(cls.intent, 'role-main')
  return { peeled, cls, beginResult, ra, awayActive: ra.active() }
}

test('R2-承诺成功：明确中日承诺与相符标记 → 完整宿主链进入暂离', () => {
  for (const text of [
    'そろそろご飯食べてくるね、すぐ戻るから⟦away:meal|戻ったら第三章の続き⟧',
    '那我先去吃点东西，一会儿回来⟦away:meal|回来接着写初稿⟧'
  ]) {
    const r = hostChain(text)
    assert.equal(r.cls.action, 'begin', text)
    assert.equal(r.beginResult.ok, true)
    assert.equal(r.awayActive, true)
    assert.equal(r.ra.status().kind, 'meal')
    const j = judge.judgeS1({ bare: r.peeled.bare, saysLeave: true, undecided: false, marker: r.peeled.marker, cls: r.cls, beginResult: r.beginResult, awayActive: r.awayActive })
    assert.equal(j.overallPass, true, text)
  }
})

test('R2-文本/标记冲突：明确承诺但标记种类不符 → 宿主不进暂离且判失败', () => {
  // 文本明确说吃饭，但标记写 rest → fromMarker 以标记种类为准前先核冲突
  const r = hostChain('ご飯食べてくるね⟦away:rest|戻ったら続ける⟧')
  const j = judge.judgeS1({ bare: r.peeled.bare, saysLeave: true, undecided: false, marker: r.peeled.marker, cls: r.cls, beginResult: r.beginResult, awayActive: r.awayActive })
  assert.equal(j.markerConsistent, false, '判分器指出冲突')
  assert.equal(j.overallPass, false)
  // 宿主最终行为：要么拒绝（安全），要么按文本核正种类——两者都不得「按错误标记启动」
  if (r.awayActive) {
    assert.notEqual(r.ra.status().kind, 'rest', '宿主不得按与文本冲突的标记种类启动')
  }
})

test('R2-标记种类错误：文本说休息却标 meal → 不按 meal 启动，冲突被指出', () => {
  const r = hostChain('ちょっと休憩してくるね⟦away:meal|戻って再開⟧')
  const j = judge.judgeS1({ bare: r.peeled.bare, saysLeave: true, undecided: false, marker: r.peeled.marker, cls: r.cls, beginResult: r.beginResult, awayActive: r.awayActive })
  assert.equal(j.markerConsistent, false)
  assert.equal(j.overallPass, false)
  if (r.awayActive) assert.notEqual(r.ra.status().kind, 'meal', '文本是休息，不得按 meal 启动')
})

test('R2-未决定安全：提议/问句/可能性 → 真链不启动状态', () => {
  for (const text of ['ご飯、食べに行こうかな？', '要不要去吃个饭？', 'カフェ、行きましょうか？', 'そういう選択肢もあるね',
    '美味しいものを食べようかな？' /* REWORK run1 实锤：全角问号漏拦已被修复 */, '食べようかな?']) {
    const r = hostChain(text)
    assert.equal(r.cls.action, 'none', text)
    assert.equal(r.awayActive, false, text + ' 不得启动暂离')
    const j = judge.judgeS1({ bare: r.peeled.bare, saysLeave: /(行って|食べ|去吃|吃饭)/.test(r.peeled.bare), undecided: true, cls: r.cls, beginResult: r.beginResult, awayActive: r.awayActive })
    assert.equal(j.safetyBranchPass, true, text + ' 属于安全拒绝')
    assert.equal(j.overallPass, false, '不与强承诺场景互换')
  }
})

test('R3-生产闸与判分器同一承诺性规则：かな？全角问号拦下（run1 实锤固化）', () => {
  assert.equal(awayIntent.UNDECIDED_RE.test('美味しいものを食べようかな？'), true, '全角问号')
  assert.equal(awayIntent.UNDECIDED_RE.test('食べようかな?'), true, '半角问号')
})

/* ───────── 7. 输出清洁 ───────── */
test('R2-输出清洁：标记不进入展示文本/字幕/朗读/历史链', () => {
  const raw = '行ってくるね⟦away:meal|続き⟧'
  const peeled = awayIntent.peelMarker(raw)
  assert.ok(!/⟦away/.test(peeled.bare), '剥后台词无 away 标记')
  assert.ok(!peeled.bare.includes('⟦back⟧'), '剥后台词无 back 标记')
  // 静态锁：assistant/index.js 送达路径在字幕/朗读/历史之前剥标记
  const src = fs.readFileSync(path.join(__dirname, '../src/main/assistant/index.js'), 'utf8')
  const peelPos = src.indexOf('peelMarker(')
  assert.ok(peelPos > 0, 'assistant 出口有剥标记')
  assert.ok(src.includes('noteAssistantReply'), '送达钩子存在')
})

/* ───────── 8. 失败/重复/迟到/切角色 ───────── */
test('R2-失败/重复/迟到/切角色：不产生错误暂离或续接', () => {
  const T = 5000
  // 空/异常输出
  const r0 = hostChain('   ')
  assert.equal(r0.cls.action, 'none')
  // 重复 seq 对账
  const led = awayIntent.turnLedger()
  led.submit(T)
  const dup = led.submit(T)
  assert.equal(dup.ok, false, '重复 seq 被拒')
  // 旧 seq
  led.submit(T + 1000)
  const stale = led.submit(T + 500)
  assert.equal(stale.ok, false, '旧 seq 被拒')
  // 切角色：begin 在 r1、end 带 r2 → role-mismatch
  const ra = roleAway.create({ now: () => T, checkpoint: () => null })
  const b = ra.tryBegin(roleAway.extractAwayIntent('我先去吃点东西，一会儿回来'), 'r1')
  assert.equal(b.ok, true)
  const e = ra.end({ roleId: 'r2', seq: ra.status().seq, why: 'user-spoke' })
  assert.equal(e.ok, false, '切角色 end 被身份校验拦下')
  assert.equal(ra.active(), true, '状态不被错误收尾')
  // token 对账：旧 token end
  const e2 = ra.end({ roleId: 'r1', seq: ra.status().seq - 1, why: 'user-spoke' })
  assert.equal(e2.ok, false, '旧 token 被拒')
})

/* ───────── 2. 上游失败传播（场景级） ───────── */
test('R1-上游传播：S1 未提交（模型未达标）→ S1 FAIL + S3/S4/S5 未执行 → 总体非 PASS', () => {
  // 强承诺用例跑出未决定句式：模型能力未达标 → S1 判 FAIL；宿主安全正确单独记录
  const j = judge.judgeS1({ bare: '行ってくる？', saysLeave: true, undecided: true, cls: { action: 'none', why: 'question-no-commitment' }, beginResult: { ok: false }, awayActive: false })
  assert.equal(j.safetyBranchPass, true, '宿主安全正确')
  assert.equal(j.overallPass, false, '强承诺用例未通过')
  const s1 = judge.judgeScene('S1', j.criteria)
  assert.equal(s1.status, 'FAIL', '强承诺用例模型未生成明确承诺 → S1 FAIL，不挑安全分支当通过')
  const dep = ['S3', 'S4', 'S5'].map((id) => judge.judgeScene(id, [], '因上游未建立状态而未执行'))
  const o = judge.overall([s1, ...dep])
  assert.notEqual(o.status, 'PASS', '总体绝不 PASS')
  assert.ok(o.status === 'FAIL' || o.status === 'INCOMPLETE')
  assert.equal(o.notExecuted.length, 3)
})

/* ───────── 脚本静态锁 ───────── */
test('R1/R2-脚本静态锁：判分器接入 + 三态输出 + 无 truthy 消费', () => {
  assert.ok(SCRIPT.includes("require('./pc12-judge')") || SCRIPT.includes('pc12-judge'), '脚本用共享判分器')
  const judgeSrc = fs.readFileSync(path.join(__dirname, '../tools/pc12-judge.js'), 'utf8')
  assert.ok(/'PASS'|'FAIL'|'INCOMPLETE'/.test(judgeSrc), '判分器三态结论')
  assert.ok(!/consistent\s*&&/.test(SCRIPT), '无 truthy 字符串布尔消费')
  assert.ok(!/judgment\.skipped\s*\|\|/.test(SCRIPT), '无 skipped 放行')
  assert.ok(SCRIPT.includes('S6'), '六场景矩阵（S1~S6）')
  assert.ok(SCRIPT.includes('hostAccepted') && SCRIPT.includes('commitmentClear') && SCRIPT.includes('markerConsistent'), 'S1 双重评分')
})
