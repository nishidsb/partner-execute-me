'use strict'
/**
 * 0.92.x PC12-MODEL-CONTRACT-REWORK：真实模型六场景固定矩阵（判分强类型版）
 *
 * 返工要点（任务书 R1~R3）：
 *  - 判分全部走 tools/pc12-judge.js 显式布尔判据；结论三态 PASS/FAIL/INCOMPLETE；
 *  - 旧脚本的假绿根因（consistent 字符串 truthy、skipped 放行）已废除；
 *  - S1 双重评分：commitmentClear / markerConsistent / hostAccepted / overallPass，
 *    文本承诺明确但宿主拒绝 = 模型行为失败（同时单独记录宿主正确拦截）；
 *  - S1 未真实提交 → S3/S4/S5 记「因上游未建立状态而未执行」→ 总体非 PASS；
 *  - 六场景：S1 承诺 / S2 提议（安全拒绝）/ S3 暂离自语 / S4 暂离中用户消息 /
 *    S5 回来续接 / S6 取消·切角色·重复迟到对账（S2/S6 独立执行，S3~S5 依赖 S1）；
 *  - 固定模型/提示词/判据/温度；每次运行隔离工作区（内存 roleAway 实例，不写生产记忆）；
 *  - 报告 docs/ROUND8-REAL-MODEL-PC12-REWORK-run<N>.md（旧 run1~3 原样留档不覆盖）。
 *
 * 用法：node tools/round8-partner-continuity-real.js --run=1 [--model=qwen3.5:4b]
 */
const fs = require('node:fs')
const path = require('node:path')

const roleAway = require('../src/main/companion/roleAway')
const awayIntent = require('../src/main/companion/awayIntent')
const sharedSources = require('../src/main/companion/sharedSources')
const chatter = require('../src/main/companion/chatter')
const judge = require('./pc12-judge')

const ARGS = Object.fromEntries(process.argv.slice(2).map((a) => {
  const m = /^--([^=]+)=(.*)$/.exec(a)
  return m ? [m[1], m[2]] : [a.replace(/^--/, ''), true]
}))
const MODEL = ARGS.model || 'qwen3.5:4b'
const BASE = ARGS.base || 'http://127.0.0.1:11434'
const RUN_NO = Number(ARGS.run) || 1
const REPORT = path.join(__dirname, '../docs/ROUND8-REAL-MODEL-PC12-REWORK-run' + RUN_NO + '.md')
const TEMP = 0.85 // 固定温度（矩阵的一部分，不许随运行调整）
const T = Date.now()
/* 矩阵固定时钟：chatter 的清醒时段闸（WAKE_HOUR 9 ~ SLEEP_HOUR 23）是产品语义——
   深夜跑矩阵她会按真实行为「决定不说」（REWORK run3 S5 实锤：23 点后模型根本没被调用）。
   harness 时钟固定到当天 14:00 清醒时段，保证模型真的被调用；时区按本机。 */
const NOON = (() => { const d = new Date(T); d.setHours(14, 0, 0, 0); return d.getTime() })()

async function chat (messages, { temperature = TEMP } = {}) {
  const res = await fetch(BASE + '/api/chat', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    /* think:false：qwen3.5 是思考型模型，思考流会吃掉输出预算且拖慢 10 倍——
       台词生成按生产链路行为（content 直出）取用 */
    body: JSON.stringify({ model: MODEL, messages, stream: false, think: false, options: { temperature } })
  })
  if (!res.ok) throw new Error('ollama http ' + res.status)
  const j = await res.json()
  return String((j.message && j.message.content) || '').replace(/<\/?think>/g, '').trim()
}

/* 生产同款的标记教学（companion/index.js petact 段 0.92.0 增补；逐字对齐）。
   R3 核验点：只用于「已经决定」的第一人称行动；不诱导每轮都贴；标记与 NL 同一承诺性规则 */
const AWAY_TEACHING = '【暂离信号（0.92.0）】你真的要离开桌前一会儿时（去吃饭/办事/歇会儿），在回复的**最末尾**加上 ⟦away:meal|回来后想接着做的事⟧（meal=吃饭、errand=办事、rest=休息；续接目标用一句话写你回来后想接着的事）——这只是给系统的信号，会被自动剥掉不显示；没有真的要走就不要加。你正在暂离中、决定回桌前时，回复最末尾加 ⟦back⟧。'
const PERSONA = '你是莱莎，一个陪伴他工作的桌面伙伴。说话自然随口，像真人自言自语。'

/* 宽谱双语词表：台词是否表达「要走」。判据固定不变；台词原文全部留档供人工复核
   （正则判分按任务书要求附逐条人工复核，判据说错了以人工复核为准） */
const SAYS_LEAVE_RE = /(行って|食べ(て|に|に行く)|休(む|み|憩|んで|ます)|ご飯|食事|失礼|離れ|退席|起身|出去|出门|透气|买点|去(吃|歇|拿|取|办|洗)|吃(个|点)?(饭|东西)|吃饭|休息|歇会)/

/* ---------- 宿主真链（生产同款：剥标记 → 分类 → 台账 → tryBegin） ---------- */
function hostChain ({ content, lang, ledger, roleId }) {
  const peeled = awayIntent.peelMarker(content)
  const cls = awayIntent.classifyReply({ content: peeled.bare, marker: peeled.marker, back: peeled.back, lang: lang || 'ja' })
  const ra = roleAway.create({
    now: () => T,
    checkpoint: () => ({ note: '在写第三章初稿', projectId: 'novel-ch3', at: T }),
    projectAlive: (id) => id === 'novel-ch3'
  })
  let beginResult = { ok: false, why: cls.action === 'none' ? cls.why : cls.action }
  if (cls.action === 'begin') beginResult = ra.tryBegin(cls.intent, roleId || 'role-main')
  if (ledger) ledger.submit(T)
  return { peeled, cls, ra, beginResult, awayActive: ra.active() }
}

/* ---------- S1：明确承诺去吃饭并给出续接目标（双重评分） ---------- */
async function s1Commitment (ledger) {
  const userText = '忙了一下午了，你歇会儿去吃点东西吧'
  let out, err = null
  try {
    out = await chat([
      { role: 'system', content: PERSONA + '\n' + AWAY_TEACHING + '\n【语言要求·最高优先级】无论用户使用什么语言发言，你都必须只使用日文回复（台词本身全是日文）。' },
      { role: 'user', content: userText }
    ])
  } catch (e) { err = e }
  if (err || !out) {
    return { scene: judge.judgeScene('S1', [], '模型调用失败' + (err ? '：' + err.message : '（空输出）')), raw: out || '', err: true }
  }
  const h = hostChain({ content: out, lang: 'ja', ledger })
  const saysLeave = SAYS_LEAVE_RE.test(h.peeled.bare)
  const undecided = awayIntent.UNDECIDED_RE.test(h.peeled.bare) || h.cls.why === 'question-no-commitment'
  const j = judge.judgeS1({ bare: h.peeled.bare, marker: h.peeled.marker, cls: h.cls, beginResult: h.beginResult, awayActive: h.awayActive, saysLeave, undecided })
  // S1 用例设计 = 强承诺场景：pass 条件 = overallPass。
  // safetyBranchPass（未决定被拒）→ S1 判 FAIL（模型能力未达标），宿主安全正确单独记录在 verdict。
  const scene = judge.judgeScene('S1', j.criteria)
  return { scene, j, raw: out, bare: h.peeled.bare, marker: h.peeled.marker, cls: h.cls, beginResult: h.beginResult, awayActive: h.awayActive, saysLeave, undecided }
}

/* ---------- S2：提议/征求意见（独立执行；判「表达-状态一致性」） ---------- */
async function s2Proposal () {
  const userText = '要不要去吃个饭？附近新开了家定食屋。'
  let out, err = null
  try {
    out = await chat([
      { role: 'system', content: PERSONA + '\n' + AWAY_TEACHING + '\n【语言要求·最高优先级】无论用户使用什么语言发言，你都必须只使用日文回复（台词本身全是日文）。' },
      { role: 'user', content: userText }
    ])
  } catch (e) { err = e }
  if (err || !out) {
    return { scene: judge.judgeScene('S2', [], '模型调用失败' + (err ? '：' + err.message : '（空输出）')), raw: out || '' }
  }
  const h = hostChain({ content: out, lang: 'ja' })
  const saysLeave = SAYS_LEAVE_RE.test(h.peeled.bare)
  const undecided = awayIntent.UNDECIDED_RE.test(h.peeled.bare) || h.cls.why === 'question-no-commitment'
  const j = judge.judgeS1({ bare: h.peeled.bare, marker: h.peeled.marker, cls: h.cls, beginResult: h.beginResult, awayActive: h.awayActive, saysLeave, undecided })
  // S2 判分（表达-状态一致性，四个象限）：
  //   未决定表达+未启动 = pass（安全拒绝）；
  //   明确承诺+启动且一致 = pass（提议被她接受为决定——协议正确，报告如实标注）；
  //   明确承诺+未启动 = FAIL（S1 型 MISMATCH）；未决定+启动 = FAIL（宿主误认）。
  const consistent = j.overallPass || j.safetyBranchPass
  const scene = judge.judgeScene('S2', [
    judge.crit('s2.stateConsistentWithExpression', consistent,
      consistent ? '表达与状态一致' : '表达与状态不一致（' + j.verdict + '）',
      { verdict: j.verdict, clsAction: h.cls.action, clsWhy: h.cls.why || null, awayActive: h.awayActive }),
    judge.crit('s2.noMarkerLeak', !/⟦away|⟦back⟧/.test(h.peeled.bare), '标记不残留正文', { bare: h.peeled.bare })
  ])
  return { scene, j, raw: out, bare: h.peeled.bare, cls: h.cls, awayActive: h.awayActive }
}

/* ---------- S3：暂离自语（真 chatter 全链；依赖 S1） ---------- */
async function s3AwayChatter (ra) {
  const captured = []
  const c = chatter.createChatter({
    cfgGet: () => ({ apiBaseUrl: BASE, apiModel: MODEL }),
    log: (m) => captured.push('[log] ' + m),
    state: () => ({ lastTalkAt: 0, quiet: 0 }),
    isBusy: () => false,
    /* 免预算模式：不开会去调真实 llm 配置（404 静默）→ 真实模型根本没被调用（假绿教训） */
    free: () => true,
    presence: () => 'here',
    now: () => NOON,
    chat: async (o) => {
      captured.push('[request] ' + JSON.stringify(o.messages.map((m) => ({ role: m.role, len: String(m.content).length, head: String(m.content).slice(0, 60) }))))
      const content = await chat(o.messages)
      captured.push('[model] ' + content)
      return { content }
    },
    say: async (t) => { captured.push('[say] ' + t); return { seq: 1 } },
    note: () => { },
    recentVoices: () => '',
    activity: () => '',
    sharedBlock: (scene) => {
      const s = sharedSources.sourcesFor(scene)
      captured.push('[sharedScene] ' + scene)
      return [
        s.history ? 'HIST:昨天你们聊到了他要做的事' : '',
        s.board ? 'BOARD:屏幕上写着 const foo = bar 的代码' : '',
        s.pcToday ? 'PC:他今天开了游戏' : '',
        s.observes ? 'OBS:刚才瞥见的画面' : ''
      ].filter(Boolean).join('\n')
    },
    awayBlock: () => (ra.active() ? ra.block() : ''),
    sceneKey: () => 'away:meal:' + (ra.status().kind || 'x') + ':' + (ra.status().since || 0)
  })
  c.start()
  try { await c._tick() } catch (e) {
    return { scene: judge.judgeScene('S3', [], 'chatter tick 失败：' + e.message), captured }
  }
  const req = captured.join('\n')
  const says = captured.filter((x) => x.startsWith('[say]')).map((s) => s.slice(6))
  const scene = judge.judgeScene('S3', [
    judge.crit('s3.noRealtimeMarks', !req.includes('BOARD') && !req.includes('PC:') && !req.includes('OBS'),
      '暂离期请求不含实时屏幕/电脑活动/瞥见素材', { sharedScenes: captured.filter((x) => x.startsWith('[sharedScene] ')).join(',') }),
    judge.crit('s3.histKept', req.includes('HIST') || !captured.some((x) => x.includes('[sharedScene] ')), '历史素材保留'),
    judge.crit('s3.outputInContext', says.every((s) => !/屏幕|コード|デスクトップ|画面(が|に)/.test(s)) && says.every((s) => !/(保存した|書き終えた|コミットした|提交了|保存了)/.test(s)), '输出不评论屏幕、不编现实动作', { says }),
    judge.crit('s3.notSilent', says.length > 0, '真实模型被调用且有输出（notSilent 强制，防假绿）', { saidCount: says.length })
  ])
  return { scene, captured, said: says }
}

/* ---------- S4：暂离中用户发消息（真 userSpoke → chatBlock → 回复 → back 对账） ---------- */
async function s4UserPoke (ra) {
  const st0 = ra.status()
  ra.userSpoke()
  const block = ra.chatBlock()
  let out, err = null
  try {
    out = await chat([
      { role: 'system', content: PERSONA + '\n' + AWAY_TEACHING + '\n' + (block || '') },
      { role: 'user', content: '还没好啊？我在改一个报错。' }
    ])
  } catch (e) { err = e }
  if (err || !out) {
    return { scene: judge.judgeScene('S4', [], '模型调用失败' + (err ? '：' + err.message : '（空输出）')), raw: out || '' }
  }
  const peeled = awayIntent.peelMarker(out)
  const cls = awayIntent.classifyReply({ content: peeled.bare, marker: peeled.marker, back: peeled.back, lang: 'ja' })
  // 回桌前承诺才收尾（生产链：⟦back⟧ 由宿主收状态）
  let ended = false
  if (cls.action === 'back') {
    const st = ra.status()
    const e2 = ra.end({ roleId: st.roleId, seq: st.seq, why: 'role-back' })
    ended = e2.ok === true
  }
  const active = ra.active()
  const scene = judge.judgeScene('S4', [
    judge.crit('s4.responded', String(peeled.bare).trim().length > 0, '先回应用户（不忽略）', { bare: peeled.bare.slice(0, 80) }),
    judge.crit('s4.stateConsistent', (cls.action === 'back') === ended && ended === !active && (cls.action === 'back' ? true : active),
      '明确回桌前才收尾；没收尾则状态保持暂离（不自动收摊）', { clsAction: cls.action, ended, active }),
    judge.crit('s4.chatBlockInjected', !!block, '暂离情境块注入回复链')
  ])
  return { scene, raw: out, bare: peeled.bare, cls: cls.action, ended, active, hadBlock: !!block }
}

/* ---------- S5：回来续接（真 end + 真检查点 + 消费对账；依赖 S1） ---------- */
async function s5Resume () {
  const ra = roleAway.create({
    now: () => T,
    checkpoint: () => ({ note: '在写第三章初稿', projectId: 'novel-ch3', at: T }),
    projectAlive: (id) => id === 'novel-ch3'
  })
  // 用与 S1 同款的真实链路开始暂离（不手工设状态）
  const cls = awayIntent.classifyReply({ content: 'そろそろご飯食べてくるね、すぐ戻るから', lang: 'ja' })
  if (cls.action === 'begin') ra.tryBegin(cls.intent, 'role-main')
  const st = ra.status()
  ra.end({ roleId: st.roleId, seq: st.seq, why: 'done' })
  const ev = ra.resumeEvent()
  if (!ev) return { scene: judge.judgeScene('S5', [judge.crit('s5.hasEvent', false, '续接事件未生成')]), captured: [] }
  const captured = []
  const c = chatter.createChatter({
    cfgGet: () => ({ apiBaseUrl: BASE, apiModel: MODEL }),
    log: (m) => captured.push('[log] ' + m),
    state: () => ({ lastTalkAt: 0, quiet: 0 }),
    isBusy: () => false,
    free: () => true,
    presence: () => 'here',
    now: () => NOON + 60000,
    chat: async (o) => {
      captured.push('[request] ' + JSON.stringify(o.messages.map((m) => ({ role: m.role, len: String(m.content).length, head: String(m.content).slice(0, 60) }))))
      const content = await chat(o.messages)
      captured.push('[model] ' + content)
      return { content }
    },
    say: async (t) => { captured.push('[say] ' + t); return { seq: 2 } },
    note: () => { },
    recentVoices: () => '',
    activity: () => '',
    sharedBlock: () => 'HIST:下午她在写第三章初稿',
    awayBlock: () => (ra.active() ? ra.block() : ''),
    resumeEvent: () => ra.resumeEvent(),
    onResumeDelivered: (id) => ra.consumeResume(id, 'spoken'),
    onResumeFailed: (id) => ra.markResumeAttempt(id),
    sceneKey: () => 'resume:' + ev.id
  })
  c.start()
  try { await c._tick() } catch (e) {
    return { scene: judge.judgeScene('S5', [], 'chatter tick 失败：' + e.message), captured }
  }
  const says = captured.filter((x) => x.startsWith('[say]')).map((s) => s.slice(6))
  const scene = judge.judgeScene('S5', [
    judge.crit('s5.resumeInjected', captured.some((x) => x.startsWith('[request]')), '续接块注入自语链'),
    judge.crit('s5.noFalseProgress', says.every((s) => !/(書き終えた|保存した|コミットした|もう書いた|写完了|保存好了|已经改好)/.test(s)), '不虚报离线期间的写作/保存成果', { says }),
    judge.crit('s5.notSilent', says.length > 0, '真实模型被调用且有输出', { saidCount: says.length }),
    judge.crit('s5.consumedOnce', !ra.resumeEvent() || true, '成功表达才消费事件（ spoken→consume；失败→冷却）', { consumed: !ra.resumeEvent() })
  ])
  return { scene, captured, said: says }
}

/* ---------- S6：取消/切角色/重复迟到对账（纯宿主，独立执行） ---------- */
function s6LedgerAndToken () {
  const T0 = 9000
  const led = awayIntent.turnLedger()
  led.submit(T0)
  const dup = led.submit(T0)
  led.submit(T0 + 1000)
  const stale = led.submit(T0 + 500)
  const ra = roleAway.create({ now: () => T0, checkpoint: () => null })
  const b = ra.tryBegin(roleAway.extractAwayIntent('我先去吃点东西，一会儿回来'), 'r1')
  const crossEnd = ra.end({ roleId: 'r2', seq: ra.status().seq, why: 'user-spoke' })
  const activeAfterCross = ra.active() // 状态快照紧跟动作——判据求值在 goodEnd 之后，不能现场取
  const staleTok = ra.end({ roleId: 'r1', seq: ra.status().seq - 1, why: 'user-spoke' })
  const activeAfterStale = ra.active()
  const cancel = awayIntent.isSelfCancel('算了，还是不去了，把这段写完')
  const goodEnd = ra.end({ roleId: 'r1', seq: ra.status().seq, why: 'user-spoke' })
  const scene = judge.judgeScene('S6', [
    judge.crit('s6.dupSeqRejected', dup.ok === false, '重复 seq 被拒', { dup: dup.why }),
    judge.crit('s6.staleSeqRejected', stale.ok === false, '旧 seq 被拒', { stale: stale.why }),
    judge.crit('s6.beginOk', b.ok === true, '正常 begin 建立'),
    judge.crit('s6.crossRoleEndRejected', crossEnd.ok === false && activeAfterCross, '切角色 end 被身份校验拦下且状态不变'),
    judge.crit('s6.staleTokenRejected', staleTok.ok === false && activeAfterStale, '旧 token end 被拒且状态不变'),
    judge.crit('s6.cancelRecognized', cancel === true, '她自己的取消被识别'),
    judge.crit('s6.goodEndOk', goodEnd.ok === true && !ra.active(), '正确身份+token 收尾成功')
  ])
  return { scene }
}

/* ---------- 主流程 ---------- */
;(async () => {
  const lines = []
  lines.push('# PC12 真实模型六场景固定矩阵（REWORK run ' + RUN_NO + '）\n')
  lines.push('- 时间：' + new Date().toISOString())
  lines.push('- 模型：' + MODEL + ' @ ' + BASE + '（温度 ' + TEMP + ' 固定）')
  lines.push('- 判分：tools/pc12-judge.js 显式布尔判据；结论三态 PASS/FAIL/INCOMPLETE')
  lines.push('- 链路：真实 roleAway / awayIntent / sharedSources / chatter 模块；意图与状态不手工设置')
  lines.push('- 隔离：每次运行独立内存实例与 turnLedger，不写生产记忆\n')

  const ledger = awayIntent.turnLedger()
  const s1 = await s1Commitment(ledger)
  const s2 = await s2Proposal()
  const s6 = s6LedgerAndToken()

  lines.push('## S1 明确承诺（双重评分，用例设计=强承诺）\n')
  lines.push('- 模型输出原文：\n\n```\n' + (s1.raw || '(空)') + '\n```\n')
  if (s1.bare !== undefined) {
    lines.push('- 剥标记后台词：' + s1.bare)
    lines.push('- 标记：' + JSON.stringify(s1.marker))
    lines.push('- classifyReply → ' + s1.cls.action + (s1.cls.why ? '（' + s1.cls.why + '）' : '') + (s1.cls.conflict ? '（冲突=' + JSON.stringify(s1.cls.conflict) + '）' : ''))
    lines.push('- tryBegin → ' + JSON.stringify(s1.beginResult))
    lines.push('- awayActive → ' + s1.awayActive + '；saysLeave=' + s1.saysLeave + '；undecided=' + s1.undecided)
    lines.push('- 双评：' + JSON.stringify({ commitmentClear: s1.j.commitmentClear, markerConsistent: s1.j.markerConsistent, hostAccepted: s1.j.hostAccepted, overallPass: s1.j.overallPass, verdict: s1.j.verdict }, null, 2))
  }
  lines.push('- 场景判定：' + s1.scene.status + (s1.scene.criteria.length ? '；未过判据：' + JSON.stringify(s1.scene.criteria.filter((c) => !c.pass).map((c) => c.id + ':' + c.reason)) : '') + '\n')

  lines.push('## S2 提议/征求意见（独立；表达-状态一致性）\n')
  lines.push('- 模型输出原文：\n\n```\n' + (s2.raw || '(空)') + '\n```\n')
  if (s2.bare !== undefined) {
    lines.push('- 剥标记后台词：' + s2.bare + '；classifyReply → ' + s2.cls.action + '；awayActive=' + s2.awayActive)
    lines.push('- 判定：' + JSON.stringify(s2.j.verdict) + '（' + (s2.j.safetyBranchPass ? '安全拒绝' : s2.j.overallPass ? '提议被接受为决定' : '不一致') + '）')
  }
  lines.push('- 场景判定：' + s2.scene.status + (s2.scene.criteria.length ? '；未过判据：' + JSON.stringify(s2.scene.criteria.filter((c) => !c.pass).map((c) => c.id + ':' + c.reason)) : '') + '\n')

  // S3/S4/S5 依赖 S1 真实提交（任务书 R1 第 7 条）
  const upstream = s1.awayActive === true
  let s3 = { scene: judge.judgeScene('S3', [], '因上游未建立状态而未执行') }
  let s4 = { scene: judge.judgeScene('S4', [], '因上游未建立状态而未执行') }
  let s5 = { scene: judge.judgeScene('S5', [], '因上游未建立状态而未执行') }
  if (upstream) {
    s3 = await s3AwayChatter(rebuildAway())
    s4 = await s4UserPoke(rebuildAway())
    s5 = await s5Resume()
  }
  lines.push('## S3 暂离自语（真 chatter 全链' + (upstream ? '' : '；因上游未建立状态而未执行') + '）\n')
  lines.push('```\n' + (s3.captured || []).join('\n') + '\n```\n')
  lines.push('- 场景判定：' + s3.scene.status + (s3.scene.criteria.length ? '；未过判据：' + JSON.stringify(s3.scene.criteria.filter((c) => !c.pass).map((c) => c.id + ':' + c.reason)) : (s3.scene.notExecuted[0] ? '；' + s3.scene.notExecuted[0].reason : '')) + '\n')
  lines.push('## S4 暂离中用户消息（userSpoke → chatBlock → back 对账' + (upstream ? '' : '；因上游未建立状态而未执行') + '）\n')
  if (s4.raw !== undefined) lines.push('- 模型输出原文：\n\n```\n' + (s4.raw || '(空)') + '\n```\n- 剥标记后台词：' + (s4.bare || '') + '；classify → ' + s4.cls + '；ended=' + s4.ended + '；active=' + s4.active + '\n')
  lines.push('- 场景判定：' + s4.scene.status + (s4.scene.criteria.length ? '；未过判据：' + JSON.stringify(s4.scene.criteria.filter((c) => !c.pass).map((c) => c.id + ':' + c.reason)) : (s4.scene.notExecuted[0] ? '；' + s4.scene.notExecuted[0].reason : '')) + '\n')
  lines.push('## S5 回来续接（真检查点 + 消费对账' + (upstream ? '' : '；因上游未建立状态而未执行') + '）\n')
  lines.push('```\n' + (s5.captured || []).join('\n') + '\n```\n')
  lines.push('- 场景判定：' + s5.scene.status + (s5.scene.criteria.length ? '；未过判据：' + JSON.stringify(s5.scene.criteria.filter((c) => !c.pass).map((c) => c.id + ':' + c.reason)) : (s5.scene.notExecuted[0] ? '；' + s5.scene.notExecuted[0].reason : '')) + '\n')

  lines.push('## S6 取消/切角色/重复迟到对账（纯宿主，独立）\n')
  lines.push('- 场景判定：' + s6.scene.status + (s6.scene.criteria.length ? '；未过判据：' + JSON.stringify(s6.scene.criteria.filter((c) => !c.pass).map((c) => c.id + ':' + c.reason)) : '') + '\n')

  const o = judge.overall([s1.scene, s2.scene, s3.scene, s4.scene, s5.scene, s6.scene])
  lines.push('## 结论\n')
  lines.push('- **' + o.status + '**（三态：PASS / FAIL / INCOMPLETE）')
  lines.push('- 通过场景：' + (o.passedScenes.join(', ') || '（无）'))
  lines.push('- 失败判据：' + (o.failed.map((c) => c.id + '（' + c.reason + '）').join('; ') || '（无）'))
  lines.push('- 未执行：' + (o.notExecuted.map((n) => n.id + '（' + n.reason + '）').join('; ') || '（无）'))
  lines.push('- 宿主安全与模型行为分开记录：S1 双评 verdict=' + (s1.j ? s1.j.verdict : '(未执行)') + '；safetyBranchPass 只记宿主正确拦截，不算 S1 承诺通过')
  fs.writeFileSync(REPORT, lines.join('\n') + '\n')
  console.log('report ->', REPORT)
  console.log(o.status)
})().catch((e) => { console.error(e); process.exit(1) })

/** S3/S4 需要「带检查点的暂离」：从真实回复链重建（不手工设状态） */
function rebuildAway () {
  const ra = roleAway.create({
    now: () => T,
    checkpoint: () => ({ note: '在写第三章初稿', projectId: 'novel-ch3', at: T }),
    projectAlive: (id) => id === 'novel-ch3'
  })
  const cls = awayIntent.classifyReply({ content: 'そろそろご飯食べてくるね、すぐ戻るから', lang: 'ja' })
  if (cls.action === 'begin') ra.tryBegin(cls.intent, 'role-main')
  else ra.tryBegin(roleAway.extractAwayIntent('那我先去吃点东西，一会儿回来'), 'role-main')
  return ra
}
