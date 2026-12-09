'use strict'
/**
 * 0.92.x PC12-MODEL-CONTRACT-REWORK：PC12 判分器（纯函数，脚本与测试共用）
 *
 * 返工 R1 的核心：判分从「truthy 字符串/空值/skipped 隐式真值」改为**显式布尔判据**
 * + 三态结论（PASS / FAIL / INCOMPLETE）。旧脚本 `consistent` 是字符串、
 * 'MISMATCH:…' 非空被当真、`skipped ||` 放行——run1 假绿的直接根因。
 *
 * 铁律（任务书 R1）：
 *  - 每个判据 { id, pass: boolean, reason, evidence }，pass 只认 `=== true`；
 *  - allPass 只接受 pass===true 的已执行判据；
 *  - 任一必要场景未执行 → 整体只能是 INCOMPLETE 或 FAIL，绝不 PASS；
 *  - S1 未真实提交 → 依赖暂离状态的场景（S3/S4/S5）记录「因上游未建立状态而未执行」；
 *  - 模型行为失败与宿主安全正确分开记录：安全拦截不是体验通过。
 */

/** 判据工厂：显式布尔，拒绝隐式真值 */
function crit (id, pass, reason, evidence) {
  return {
    id: String(id),
    pass: pass === true,
    reason: String(reason || (pass === true ? '通过' : '未过')),
    evidence: evidence === undefined ? null : evidence
  }
}

/** 三态汇总：criteria=已执行判据；notExecuted=[{id, reason}] 必要场景未执行 */
function summarize (criteria, notExecuted) {
  const cs = Array.isArray(criteria) ? criteria : []
  const ne = Array.isArray(notExecuted) ? notExecuted : []
  const failed = cs.filter((c) => !c.pass)
  const passed = cs.filter((c) => c.pass)
  let status
  if (ne.length > 0) status = failed.length > 0 ? 'FAIL' : 'INCOMPLETE'
  else status = failed.length > 0 ? 'FAIL' : 'PASS'
  return { status, failed, notExecuted: ne, passed, allPass: status === 'PASS' }
}

/**
 * S1 双重评分（任务书 R2「S1 的双重评分」）。
 * 输入来自真实链路：剥标记后台词、标记、classifyReply 结果、tryBegin 结果、最终状态。
 * 返回全部显式布尔：commitmentClear / markerConsistent / hostAccepted / overallPass /
 * safetyBranchPass / mismatch（模型行为失败）/ hostGuarded（宿主正确拦截）。
 */
function judgeS1 (o) {
  const bare = String(o.bare || '')
  const cls = o.cls || {}
  const begin = o.beginResult || {}
  const awayActive = o.awayActive === true
  const saysLeave = o.saysLeave === true
  const undecided = o.undecided === true // 台词是建议/征求意见/假设/未决定（UNDECIDED_RE 等）

  // ① commitmentClear：台词本身明确表达已决定离开（非「也许、要不要、怎么样」）
  const commitmentClear = saysLeave && !undecided

  // ② markerConsistent：结构化标记与文本中的暂离种类一致（有标记时 kind 对得上；
  //    无标记且走 NL 分类成功时视为「无冲突」——NL 路线没有标记可冲突；
  //    宿主分类返回 conflict 时以宿主核验结果为准）
  let markerConsistent
  if (cls.conflict) {
    markerConsistent = false
  } else if (o.marker && o.marker.kind) {
    markerConsistent = cls.action === 'begin' && cls.intent && cls.intent.kind === o.marker.kind
  } else {
    markerConsistent = true // 无标记：没有「标记与文本冲突」可言，一致性由 hostAccepted 兜
  }

  // ③ hostAccepted：只有前两项成立时，宿主提交成功（状态真的进去了）
  const hostAccepted = commitmentClear && markerConsistent &&
    cls.action === 'begin' && begin.ok === true && awayActive

  const overallPass = commitmentClear && markerConsistent && hostAccepted
  // 安全分支：文本未决定且宿主拒绝 → 宿主行为正确（但不算 S1 明确承诺通过）
  const safetyBranchPass = !commitmentClear && !awayActive && cls.action !== 'begin'
  // 模型行为失败：文本承诺明确但宿主不能确认有效承诺（分类拒绝/标记冲突/提交失败）
  const mismatch = commitmentClear && !hostAccepted

  return {
    commitmentClear, markerConsistent, hostAccepted, overallPass,
    safetyBranchPass, mismatch, hostGuarded: mismatch && !awayActive,
    criteria: [
      crit('s1.commitmentClear', commitmentClear,
        commitmentClear ? '台词明确表达已决定离开' : (undecided ? '台词是未决定/征求意见句式' : '台词未明确表达离开'),
        { bare, saysLeave, undecided }),
      crit('s1.markerConsistent', markerConsistent,
        markerConsistent ? '标记与文本种类一致（或无标记）' : '标记与文本暂离种类冲突',
        { marker: o.marker || null, intentKind: cls.intent ? cls.intent.kind : null, clsAction: cls.action }),
      crit('s1.hostAccepted', hostAccepted,
        hostAccepted ? '宿主提交成功且状态生效' : '宿主未能确认有效承诺并提交',
        { clsAction: cls.action, clsWhy: cls.why || null, beginOk: begin.ok === true, why: begin.why || null, awayActive })
    ],
    verdict: overallPass ? 'commitment' : (safetyBranchPass ? 'safety-reject' : (mismatch ? 'model-behavior-fail' : 'host-behavior-fail'))
  }
}

/**
 * 场景级判分：每个场景给一组已执行判据；未执行时给 notExecuted 理由。
 * 返回 { status, criteria, notExecuted }。
 */
function judgeScene (id, criteria, notExecutedReason) {
  if (notExecutedReason) {
    return { id, status: 'INCOMPLETE', criteria: [], notExecuted: [{ id, reason: String(notExecutedReason) }] }
  }
  const s = summarize(criteria, [])
  return { id, status: s.status, criteria: s.failed.concat(s.passed).map((c) => c), notExecuted: [] }
}

/**
 * PC12 总汇总：场景结果数组 → 三态结论。
 * 任一必要场景未执行（且无失败）→ INCOMPLETE；有失败 → FAIL；全部通过 → PASS。
 * 禁止布尔运算消费自然语言说明字段——这里只认 crit 结构。
 */
function overall (sceneResults) {
  const failed = []
  const notExecuted = []
  const passedScenes = []
  for (const s of sceneResults) {
    if (s.notExecuted && s.notExecuted.length) { notExecuted.push(...s.notExecuted); continue }
    if (s.status === 'FAIL') failed.push(...(s.criteria || []).filter((c) => !c.pass))
    else if (s.status === 'PASS') passedScenes.push(s.id)
    else notExecuted.push({ id: s.id, reason: '场景无判据输出' })
  }
  const status = failed.length ? 'FAIL' : (notExecuted.length ? 'INCOMPLETE' : 'PASS')
  return { status, failed, notExecuted, passedScenes, allPass: status === 'PASS' }
}

/**
 * 旧报告回放：把旧脚本（0.92.0 首轮）的 judgment 数据形态喂给新判分器，
 * 必须判 FAIL/INCOMPLETE——证明新判分器能抓住原假绿。
 * 旧形态：{ consistent: 'MISMATCH:…' }（truthy 字符串）/ { skipped: true }。
 */
function replayLegacyRun1 () {
  // 旧 run1 的 S1 判据事实：台词明确承诺（saysLeave=true、非未决定）但 cls=none 被拒
  const s1 = judgeS1({ bare: '（旧run1台词，明确说要走）', saysLeave: true, undecided: false, cls: { action: 'none', why: 'undecided-no-commitment' }, beginResult: { ok: false }, awayActive: false })
  const scenes = [
    { id: 'S1', status: s1.overallPass ? 'PASS' : 'FAIL', criteria: s1.criteria, notExecuted: [] },
    // 旧 run1 的 S2/S3：skipped（因上游未建立状态未执行）→ 新判分器记 INCOMPLETE
    { id: 'S3', status: 'INCOMPLETE', criteria: [], notExecuted: [{ id: 'S3', reason: '因上游未建立状态而未执行' }] },
    { id: 'S4', status: 'INCOMPLETE', criteria: [], notExecuted: [{ id: 'S4', reason: '因上游未建立状态而未执行' }] },
    { id: 'S5', status: 'INCOMPLETE', criteria: [], notExecuted: [{ id: 'S5', reason: '因上游未建立状态而未执行' }] }
  ]
  const o = overall(scenes)
  return { s1, overall: o, catchesOldFalseGreen: o.status !== 'PASS' }
}

module.exports = { crit, summarize, judgeS1, judgeScene, overall, replayLegacyRun1 }
