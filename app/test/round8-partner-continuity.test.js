'use strict'
/**
 * 0.92.0 PARTNER-CONTINUITY-EVOLUTION-NEXT（P1~P5 + 阶段 A~C + PC01~PC11 自动层）
 *
 * 任务书：暂离可生效（日语生产语言完整支持）、回来能收尾（续接有身份有界时效）、
 * 共同事项可续接（检查点/纠正退位/切角色隔离）。
 * 红基线：awayIntent.js / sharedSources.js 尚不存在、roleAway 无 resume 事件、
 * noteAssistantReply 只认中文、resumeBlock 全项目零消费、onUserSpoke 一句就收摊。
 */
const test = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const path = require('node:path')

const roleAway = require('../src/main/companion/roleAway')
const awayIntent = require('../src/main/companion/awayIntent')
const sharedSources = require('../src/main/companion/sharedSources')
const chatterMod = require('../src/main/companion/chatter')
const APP = path.join(__dirname, '..')
const readSrc = (p) => fs.readFileSync(path.join(APP, p), 'utf8')

function makeChatter (over) {
  const o = Object.assign({
    cfgGet: () => ({ apiBaseUrl: 'http://x', apiModel: 'm' }),
    log: () => { },
    state: () => ({ lastTalkAt: 0, quiet: 0 }),
    isBusy: () => false,
    presence: () => 'here',
    sharedBlock: () => '',
    displeasure: () => 0,
    recentVoices: () => '',
    activity: () => '屏幕前正在发生的事',
    free: () => true,
    chat: async () => ({ content: (over && over.modelReply) || '一句随口的嘀咕' }),
    say: over && over.say,
    noteSwallowed: over && over.noteSwallowed,
    swallowedRecent: over && over.swallowedRecent,
    sceneKey: over && over.sceneKey,
    awayBlock: over && over.awayBlock,
    now: () => 12 * 3600 * 1000,
    note: () => { }
  }, over || {})
  return chatterMod.createChatter(o)
}

/* ───────── PC01：日语生产语言与宿主入口正确触发（标记协议 + NL 兼容层） ───────── */

test('PC01-a ⟦away:kind|续接⟧ 标记可剥、可结构化（正文不含标记残留）', () => {
  const r = awayIntent.peelMarker('そろそろご飯行ってくるね⟦away:meal|第三章の執筆に戻る⟧')
  assert.ok(r.changed && r.marker, '标记被识别')
  assert.equal(r.marker.kind, 'meal')
  assert.equal(r.marker.resume, '第三章の執筆に戻る', '续接目标来自角色自己的话')
  assert.ok(!r.bare.includes('away'), '剥后正文无标记残留（不进字幕/朗读/历史）')
  assert.ok(!/⟦away/.test(r.bare))
  // 无续接目标的短标记也合法
  const r2 = awayIntent.peelMarker('ちょっと失礼⟦away:errand⟧')
  assert.equal(r2.marker.kind, 'errand')
  assert.ok(!r2.marker.resume)
  // 中文回复同样支持
  const r3 = awayIntent.peelMarker('我先去吃点东西⟦away:meal|吃完接着写稿⟧')
  assert.equal(r3.marker.kind, 'meal')
})

test('PC01-b 结构化意图由宿主定身份：fromMarker 只信任宿主给的 roleId/seq', () => {
  const mk = { kind: 'meal', resume: '回来接着改结尾' }
  const it = awayIntent.fromMarker(mk, { roleId: 'r9', seq: 123, workspace: 'ws-a' })
  assert.ok(it.ok)
  assert.equal(it.kind, 'meal')
  assert.equal(it.resume, '回来接着改结尾')
  assert.equal(it.source, 'marker')
  assert.equal(it.host.roleId, 'r9')
  assert.equal(it.host.seq, 123, '轮次由宿主固定，不来自模型文本')
})

test('PC01-c 日语明确暂离 NL 层可识别（翻译失败也不影响——只看生产语言原文）', () => {
  for (const [t, kind] of [
    ['そろそろご飯食べてくるね、すぐ戻るから', 'meal'],
    ['行ってきます！', 'errand'],
    ['ちょっと水を取ってくるね', 'errand'],
    ['ひと休みしてくる', 'rest'],
    ['先食べてくるね', 'meal']
  ]) {
    const i = roleAway.extractAwayIntent(t)
    assert.ok(i.ok, '日语暂离应识别：' + t)
    assert.equal(i.kind, kind, 'kind 映射：' + t)
  }
})

test('PC01-d 宿主全链：日语回复 + 标记 → tryBegin 真开始暂离（真实入口，不直调 resolve）', () => {
  const ra = roleAway.create({ now: () => 1000 })
  const reply = 'そろそろご飯行ってくるね⟦away:meal|第三章に戻る⟧'
  const peeled = awayIntent.peelMarker(reply)
  const cls = awayIntent.classifyReply({ content: peeled.bare, marker: peeled.marker, back: peeled.back, lang: 'ja' })
  assert.equal(cls.action, 'begin')
  const b = ra.tryBegin(cls.intent, 'r1')
  assert.ok(b.ok, '宿主入口提交成功')
  assert.ok(ra.active(), '状态真的开始')
  assert.ok(ra.block().includes('吃东西'), '暂离块就位')
  assert.equal(ra.status().roleId, 'r1')
})

test('PC01-d2 协议规则（A4）：未决定句式不构成承诺——台词在征求意见时标记也不提交', () => {
  // PC12 run2/3 真实模型实锤：台词还是「カフェ行こうかな？」「しましょうか」就贴了标记
  for (const [text, mk] of [
    ['えー、今日はどこかカフェ行こうかな？', { kind: 'meal', resume: '' }],
    ['少しだけ食事をしながら休めましょうか。', { kind: 'meal', resume: '' }],
    ['先去吃个饭怎么样', { kind: 'meal', resume: '' }],
    ['去不去吃面好不好', { kind: 'meal', resume: '' }]
  ]) {
    const cls = awayIntent.classifyReply({ content: text, marker: mk, back: false, lang: 'ja' })
    assert.equal(cls.action, 'none', '未决定句式不提交：' + text)
    assert.equal(cls.why, 'question-no-commitment')
  }
  // 陈述性承诺不受影响
  const ok = awayIntent.classifyReply({ content: 'そろそろご飯行ってくるね', marker: { kind: 'meal', resume: '戻ったら書く' }, back: false, lang: 'ja' })
  assert.equal(ok.action, 'begin', '陈述句+标记照常提交')
})

/* ───────── PC02：回忆/设想/引用/否定/正文/问句不误触发；取消正确收尾 ───────── */

test('PC02-a 中日回忆/设想/引用/否定/正文/问句全部拒绝', () => {
  for (const t of [
    '昨天我先去吃饭，一会儿就回来了',            // 回忆（任务书 P4 原例）
    '如果我先去吃饭，一会儿回来',                // 设想（任务书 P4 原例）
    '「我先去吃点东西」——昨天她这么说过',        // 引用
    '我先去吃点东西？',                          // 问句
    '我不是要去吃饭',                            // 否定
    '先不去了，继续写',                          // 否定改口（不该开始）
    '她要去吃个饭，让我等着',                    // 第三人称
    '小说正文：我先去吃点东西，一会儿就回来',     // 正文
    '昨日は先にご飯食べてた',                    // 日语回忆
    'もし行ってくるなら言ってね',                // 日语设想
    ['行かなかった', '行ってきた'],              // 日语否定/过去（数组内逐条）
    '彼女は行ってくると言った'                   // 日语第三人称/引用
  ].flat()) {
    const i = roleAway.extractAwayIntent(t)
    assert.equal(i.ok, false, '不应触发暂离：' + t + ' → ' + (i && i.why))
  }
})

test('PC02-b 中文真实暂离样例仍全部通过（P4 修复不伤原判例）', () => {
  for (const t of ['那我先去吃点东西，一会儿回来', '我去洗个澡，马上回来', '我先去趟便利店，去去就回']) {
    assert.ok(roleAway.extractAwayIntent(t).ok, '仍应识别：' + t)
  }
})

test('PC02-c 取消/改口：classifyReply → cancel，宿主收尾（不再暂离）', () => {
  const ra = roleAway.create({ now: () => 1000 })
  const i = roleAway.extractAwayIntent('那我先去吃点东西，一会儿回来')
  ra.tryBegin(i, 'r1')
  assert.ok(ra.active())
  const cls = awayIntent.classifyReply({ content: '算了，还是不去了，接着写吧', lang: 'zh' })
  assert.equal(cls.action, 'cancel', '改口被识别')
  const st = ra.status()
  const r = ra.end({ roleId: 'r1', seq: st.seq, why: 'self-cancel' })
  assert.ok(r.ok)
  assert.ok(!ra.active())
  // 日语取消
  assert.ok(awayIntent.isSelfCancel('やっぱり行かないでおく'))
  assert.ok(!awayIntent.isSelfCancel('これから行ってくるね'), '肯定句不是取消')
})

/* ───────── PC03：送达对账——静默/失败/迟到/重复/切角色不产生错误暂离 ───────── */

test('PC03-a 轮次台账：重复与迟到轮拒绝，同一回复不重复开始', () => {
  const L = awayIntent.turnLedger()
  assert.ok(L.submit(1000).ok)
  assert.equal(L.submit(1000).ok, false, '同一 seq 重复提交拒绝')
  assert.equal(L.submit(999).why, 'stale-turn', '旧轮迟到拒绝')
  assert.ok(L.submit(1001).ok)
  // 无 seq（兼容旧调用方）不挡
  assert.ok(L.submit(undefined).ok)
})

test('PC03-b 静默轮不提交意图（宿主静态锁）', () => {
  const src = readSrc('src/main/assistant/index.js')
  assert.match(src, /!silentReply[\s\S]{0,80}noteAssistantReply/, 'noteAssistantReply 被 !silentReply 闸住')
})

test('PC03-c 切角色：旧角色暂离按身份收尾，新角色干净开始；旧 seq token 无权收尾新状态', () => {
  const ra = roleAway.create({ now: () => 1000 })
  ra.tryBegin(roleAway.extractAwayIntent('我先去吃点东西，一会儿回来'), 'r1')
  // onRoleSwitched 语义
  const st = ra.status()
  assert.ok(ra.end({ roleId: st.roleId, seq: st.seq, why: 'role-switch' }).ok)
  assert.ok(!ra.active())
  // 新角色开始
  const b2 = ra.tryBegin(roleAway.extractAwayIntent('ちょっと休憩してくる'), 'r2')
  assert.ok(b2.ok)
  assert.equal(ra.status().roleId, 'r2')
  // 旧角色的旧 token 想收尾新状态 → 拒绝
  assert.equal(ra.end({ roleId: 'r1', seq: b2.seq, why: 'late-callback' }).ok, false)
  assert.ok(ra.active(), '新角色的暂离还活着')
})

/* ───────── PC04：暂离期所有素材入口——实时桌面退出，历史与叙事保留 ───────── */

test('PC04-a sourcesFor：away 场景退出实时桌面/电脑画像/瞥见/共处，保留记忆/历史/风格/自身事项', () => {
  const away = sharedSources.sourcesFor('away')
  assert.equal(away.board, false, '陪看白板（实时字幕）退出')
  assert.equal(away.pcToday, false, '电脑画像（今日实时）退出')
  assert.equal(away.observes, false, '刚瞥见的画面（实时）退出')
  assert.equal(away.together, false, '「她一直在旁边」（暂离期是假话）退出')
  assert.equal(away.memory, true, '长期记忆保留')
  assert.equal(away.history, true, '带时间的最近对话保留')
  assert.equal(away.style, true, '风格样本保留')
  assert.equal(away.self, true, '自身事项/检查点保留')
  const chat = sharedSources.sourcesFor('chat')
  for (const k of ['board', 'pcToday', 'observes', 'together', 'memory', 'history', 'style', 'self']) {
    assert.equal(chat[k], true, 'chat 场景全量：' + k)
  }
})

test('PC04-b chatter 全链：暂离期模型请求不含实时桌面标记，含历史素材（真实请求断言）', async () => {
  const ra = roleAway.create({ now: () => 1000 })
  ra.tryBegin(roleAway.extractAwayIntent('那我先去吃点东西，一会儿回来'), 'r1')
  let usedScene = null
  const captured = []
  const c = makeChatter({
    awayBlock: () => ra.block(),
    sceneKey: () => 'away:meal:1000',
    // 宿主真实现：watchSharedBlock(scene) 按场景选源——标记区分来源
    sharedBlock: (scene) => {
      usedScene = scene
      const s = sharedSources.sourcesFor(scene)
      return [
        s.history ? 'HISTMARK:午饭吃过了' : '',
        s.board ? 'BOARDMARK:屏幕上写着代码' : '',
        s.pcToday ? 'PCMARK:他今天开了游戏' : '',
        s.observes ? 'OBSMARK:刚才瞥见的画面' : ''
      ].filter(Boolean).join('\n')
    },
    chat: async (o2) => { captured.push(o2); return { content: '[沉默]' } }
  })
  c.start()
  await c._tick()
  assert.equal(usedScene, 'away', 'chatter 把暂离场景传给了素材组装')
  const sys = captured[0].messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n')
  assert.ok(sys.includes('HISTMARK'), '有时间标记的历史素材保留')
  assert.ok(!sys.includes('BOARDMARK'), '实时白板不进请求')
  assert.ok(!sys.includes('PCMARK'), '电脑画像不进请求')
  assert.ok(!sys.includes('OBSMARK'), '瞥见画面不进请求')
  assert.ok(sys.includes('看不到') || sys.includes('不在'), '暂离情境块在场')
})

test('PC04-c watchSharedBlock 守卫接线（静态锁：每个实时源被场景开关管住）', () => {
  const src = readSrc('src/main/companion/index.js')
  assert.match(src, /require\('\.\/sharedSources'\)\.sourcesFor/, 'watchSharedBlock 用 sourcesFor 按场景选源')
  assert.match(src, /srcs\.board/, '白板受管')
  assert.match(src, /srcs\.pcToday/, '电脑画像受管')
  assert.match(src, /srcs\.observes/, '瞥见受管')
  assert.match(src, /srcs\.together/, '共处时长受管')
  // watch 定时链：她暂离时不看屏搭话
  assert.match(src, /watchTick [\s\S]{0,1200}getRoleAway\(\)\.active\(\)/, 'watchTick 有暂离闸')
})

/* ───────── PC05：真实情境版本——纠正退位、旧输出失效 ───────── */

test('PC05-a 用户纠正让旧暂离退位（真实状态变化，不是改提示词）', () => {
  const ra = roleAway.create({ now: () => 1000 })
  ra.tryBegin(roleAway.extractAwayIntent('我先去吃点东西，一会儿回来'), 'r1')
  assert.ok(awayIntent.isUserCorrection('你不是要去吃饭吗？怎么还在'))
  assert.ok(awayIntent.isUserCorrection('怎么还在写呢？'))
  // 「我回来了」是用户报自己回来，不是纠正她
  assert.equal(awayIntent.isUserCorrection('我回来了'), false)
  // 纠正事件 → 状态退位（宿主 onUserSpoke 语义）
  const st = ra.status()
  ra.end({ roleId: st.roleId, seq: st.seq, why: 'user-corrected' })
  assert.ok(!ra.active())
  assert.ok(ra.keyNow().includes('resume:'), '退位后进入续接键（生活继续，不是消失）')
})

test('PC05-b 用户「快回来」是召回——也让旧状态退位；用户报自己回来不误伤', () => {
  assert.ok(awayIntent.isUserRecall('快回来吧'))
  assert.ok(awayIntent.isUserRecall('别弄了，先回来'))
  assert.equal(awayIntent.isUserRecall('我回来了'), false)
  assert.equal(awayIntent.isUserRecall('欢迎回来'), false)
})

test('PC05-c onUserSpoke：一句回应不再自动收摊（旧自动收尾模式已移除，静态锁）', () => {
  const src = readSrc('src/main/companion/index.js')
  assert.doesNotMatch(src, /seq: st\.seq, why: 'user-spoke'/, '旧的「一句就收摊」语义已删（expression.dropKind 的 user-spoke 无关）')
  assert.match(src, /ra\.userSpoke\(\)/, 'userSpoke 旗标仍在（回复链自然回应）')
  assert.match(src, /isUserCorrection|isUserRecall/, '纠正/召回走显式退位')
})

/* ───────── PC06：一次暂离一次可追溯收尾；有界时效；读取一致性 ───────── */

test('PC06-a 收尾产生有身份的续接事件；多次读取稳定不突变', () => {
  let t = 1000
  const ra = roleAway.create({ now: () => t })
  ra.tryBegin(roleAway.extractAwayIntent('我先去吃点东西，一会儿回来'), 'r1')
  t += 20 * 60000
  const e = ra.end({ roleId: 'r1', why: 'done' })
  assert.ok(e.ok)
  const ev1 = ra.resumeEvent()
  assert.ok(ev1 && ev1.id && ev1.block, '续接事件有身份有内容')
  assert.match(ev1.id, /^ra\d+/, '事件 ID 带代次')
  const k1 = ra.keyNow()
  const ev2 = ra.resumeEvent()
  const k2 = ra.keyNow()
  assert.equal(ev2.id, ev1.id, '多次读取同一事件（读不改状态）')
  assert.equal(k1, k2, '场景键在首次读取前后一致')
  assert.ok(ev1.block.includes('刚回来') || ev1.block.includes('回来'), '续接块内容在')
})

test('PC06-b 实际完成续接 → 消费；消费后不再出现（一次收尾）', () => {
  let t = 1000
  const ra = roleAway.create({ now: () => t })
  ra.tryBegin(roleAway.extractAwayIntent('我去洗个澡，马上回来'), 'r1')
  ra.end({ roleId: 'r1', why: 'done' })
  const ev = ra.resumeEvent()
  assert.ok(ra.consumeResume(ev.id, 'spoken').ok)
  assert.equal(ra.resumeEvent(), null, '消费后无续接')
  assert.equal(ra.consumeResume(ev.id, 'again').ok, false, '重复消费拒绝')
  assert.ok(!ra.keyNow().includes('resume:'), '场景键同步收掉')
})

test('PC06-c 五小时后不得仍注入「你刚回来」——到期安静丢弃（惰性结算一致）', () => {
  let t = 1000
  const ra = roleAway.create({ now: () => t })
  ra.tryBegin(roleAway.extractAwayIntent('我先去吃点东西，一会儿回来'), 'r1')
  t += 60000
  ra.end({ roleId: 'r1', why: 'done' })
  t += 5 * 3600000
  assert.equal(ra.resumeEvent(), null, '过期续接不注入')
  const raw = ra._raw()
  assert.equal(raw.ended, null, '续接表到期安静丢弃')
  assert.ok(!ra.keyNow().includes('resume:'), '场景键不再带续接位')
})

test('PC06-d 表达失败不伪称说过：尝试记账 + 冷却退避，不反复补发也不永久消失', () => {
  let t = 1000
  const ra = roleAway.create({ now: () => t })
  ra.tryBegin(roleAway.extractAwayIntent('我先去吃点东西，一会儿回来'), 'r1')
  ra.end({ roleId: 'r1', why: 'done' })
  const ev = ra.resumeEvent()
  ra.markResumeAttempt(ev.id)
  assert.equal(ra.resumeEvent(), null, '失败后冷却期内不反复注入')
  t += 6 * 60000
  const ev2 = ra.resumeEvent()
  assert.ok(ev2 && ev2.id === ev.id, '冷却过后同一事件还在（没丢）')
})

/* ───────── PC07：暂离中用户开口——先回应，不自断也不无视 ───────── */

test('PC07-a 他开口只记旗标不改状态；chatBlock 告诉她先回应', () => {
  let t = 1000
  const ra = roleAway.create({ now: () => t })
  ra.tryBegin(roleAway.extractAwayIntent('我先去吃点东西，一会儿回来'), 'r1')
  const before = ra.status()
  ra.userSpoke()
  const after = ra.status()
  assert.ok(after.active, '一句消息不收摊')
  assert.equal(after.since, before.since, '不刷新起始时间')
  assert.ok(after.userSpokeAt, '旗标落账')
  const cb = ra.chatBlock()
  assert.ok(cb.includes('开口') && cb.includes('回应'), '回复链情境块告知「他刚开口，先回应」')
  assert.ok(cb.includes('⟦back⟧'), '给了她提前回来的出口')
  // 未说 back → 状态不动
  const cls = awayIntent.classifyReply({ content: '（在吃饭呢）嗯？怎么了', lang: 'zh' })
  assert.equal(cls.action, 'none', '普通回应不误改状态')
})

test('PC07-b 她决定提前回来：⟦back⟧ 标记 → 状态收尾，产生续接事件', () => {
  const ra = roleAway.create({ now: () => 1000 })
  ra.tryBegin(roleAway.extractAwayIntent('我先去吃点东西，一会儿回来'), 'r1')
  const peeledBack = awayIntent.peelMarker('はいはい、今戻るね⟦back⟧')
  const cls = awayIntent.classifyReply({ content: peeledBack.bare, marker: peeledBack.marker, back: peeledBack.back, lang: 'ja' })
  assert.equal(cls.action, 'back', 'back 标记跨语言生效')
  const st = ra.status()
  const r = ra.end({ roleId: st.roleId, seq: st.seq, why: 'self-resume' })
  assert.ok(r.ok)
  assert.ok(ra.resumeEvent(), '收尾后生活可续接')
})

test('PC07-c assistant 回复链注入暂离情境（静态锁：pushNotice 接 roleAwayChatBlock）', () => {
  const src = readSrc('src/main/assistant/index.js')
  assert.match(src, /roleAwayChatBlock/, '回复链取她的暂离状态')
  assert.match(src, /pushNotice/, '经 session.pushNotice 注入')
})

/* ───────── PC08：收尾时检查点核实——无项目/已完成/产物消失不造进度 ───────── */

test('PC08-a 检查点在 begin 落账，续接块带「离开前在做什么」+ 不虚构硬规则', () => {
  let t = 1000
  const ra = roleAway.create({
    now: () => t,
    checkpoint: () => ({ note: '在写第三章初稿', projectId: 'p1', at: t }),
    projectAlive: () => true
  })
  ra.tryBegin(roleAway.extractAwayIntent('我先去吃点东西，一会儿回来'), 'r1')
  t += 30 * 60000
  ra.end({ roleId: 'r1', why: 'done' })
  const ev = ra.resumeEvent()
  assert.ok(ev.block.includes('第三章'), '检查点进续接块')
  assert.ok(ev.block.includes('没动过') || ev.block.includes('别虚构'), '不虚构进展的硬规则在场')
})

test('PC08-b 项目已收掉/产物消失 → 续接块明说「别假装它还在推进」，引导另选或休息', () => {
  let t = 1000
  const ra = roleAway.create({
    now: () => t,
    checkpoint: () => ({ note: '在写第三章初稿', projectId: 'p1', at: t }),
    projectAlive: (id) => id !== 'p1'   // p1 已不在
  })
  ra.tryBegin(roleAway.extractAwayIntent('我先去吃点东西，一会儿回来'), 'r1')
  ra.end({ roleId: 'r1', why: 'done' })
  const ev = ra.resumeEvent()
  assert.ok(ev.block.includes('不在') || ev.block.includes('收掉'), '事项没了要点破')
  assert.ok(!ev.block.includes('接着把第三章写完'), '不给已死事项背书')
})

test('PC08-c 无检查点（没在推进事项）→ 续接中性，不编事项', () => {
  const ra = roleAway.create({ now: () => 1000, checkpoint: () => null })
  ra.tryBegin(roleAway.extractAwayIntent('我出去走一下，马上回'), 'r1')
  ra.end({ roleId: 'r1', why: 'done' })
  const ev = ra.resumeEvent()
  assert.ok(ev.block, '中性续接块仍在')
  assert.ok(!ev.block.includes('初稿') && !ev.block.includes('文件'), '不虚构具体事项')
})

/* ───────── PC09：续接交付对账——全链（chatter 真实 speak 流） ───────── */

test('PC09-a 全链：续接句真说了 → 消费（一次收尾）；场景变/全咽回 → 不消费不补发', async () => {
  let t = 1000
  const ra = roleAway.create({ now: () => t })
  ra.tryBegin(roleAway.extractAwayIntent('我先去吃点东西，一会儿回来'), 'r1')
  ra.end({ roleId: 'r1', why: 'done' })
  const said = []
  const c = makeChatter({
    resumeEvent: () => ra.resumeEvent(),
    onResumeDelivered: (id) => ra.consumeResume(id, 'spoken'),
    onResumeFailed: (id) => ra.markResumeAttempt(id),
    sceneKey: () => 'k',
    modelReply: '回来啦，歇够了——刚才那碗面不错，接着弄刚才的事吧',
    say: async (x) => { said.push(x); return { seq: 1 } }
  })
  c.start()
  await c._tick()
  assert.ok(said.length > 0, '说了话')
  assert.equal(ra.resumeEvent(), null, '续接已消费——第二次不再出现（PC06 一次收尾）')
})

test('PC09-b 全链：生成全被复读闸咽回 → 记失败，冷却内不重注（真实 speak 流）', async () => {
  const ra = roleAway.create({ now: () => 1000 })
  ra.tryBegin(roleAway.extractAwayIntent('我先去吃点东西，一会儿回来'), 'r1')
  ra.end({ roleId: 'r1', why: 'done' })
  const line = '吃完回来接着弄刚才的事'
  let calls = 0
  const c = makeChatter({
    resumeEvent: () => ra.resumeEvent(),
    onResumeDelivered: (id) => ra.consumeResume(id, 'spoken'),
    onResumeFailed: (id) => ra.markResumeAttempt(id),
    recentVoices: (n) => (n ? line : [line]),   // 镜子全是同一句 → 全咽回
    modelReply: line,
    say: async () => { calls++; return { seq: 1 } }
  })
  c.start()
  await c._tick()
  assert.equal(calls, 0, '一句没说出去')
  assert.equal(ra.resumeEvent(), null, '冷却期内不再注入（不反复补发）')
  const raw = ra._raw()
  assert.ok(raw.ended && raw.ended.attempts >= 1, '失败落账（没伪称说过）')
})

test('PC09-c 模型失败/静默轮：续接事件不动，下一轮还有机会（真实 speak 流）', async () => {
  const ra = roleAway.create({ now: () => 1000 })
  ra.tryBegin(roleAway.extractAwayIntent('我先去吃点东西，一会儿回来'), 'r1')
  ra.end({ roleId: 'r1', why: 'done' })
  const c = makeChatter({
    resumeEvent: () => ra.resumeEvent(),
    onResumeDelivered: (id) => ra.consumeResume(id, 'spoken'),
    onResumeFailed: (id) => ra.markResumeAttempt(id),
    chat: async () => { throw new Error('boom') },
    say: async () => { throw new Error('no') }
  })
  c.start()
  await c._tick()
  const ev = ra.resumeEvent()
  assert.ok(ev, '模型失败 → 事件原样保留（生活不阻塞）')
})

/* ───────── PC10：重启/切角色/旧回调——数据隔离，离线不补造 ───────── */

test('PC10-a 重启 = 状态中断（内存态清零），不补造离线经历', () => {
  // 「重启」的宿主语义：进程退出 → 新 create()。断言新实例干净、不复活旧暂离。
  const ra = roleAway.create({ now: () => 1000 })
  assert.equal(ra.active(), false)
  assert.equal(ra.resumeEvent(), null)
  assert.equal(ra._raw().ended, null, '不补造任何「刚才」')
})

test('PC10-b 系统提示词教了标记协议（一次注入，全通道同语义）', () => {
  const src = readSrc('src/main/companion/index.js')
  assert.match(src, /⟦away:meal\|/, 'systemPrompt 教了暂离标记')
  assert.match(src, /⟦back⟧/, 'systemPrompt 教了回来标记')
  const asrc = readSrc('src/main/assistant/index.js')
  assert.match(asrc, /peelMarker/, 'assistant 出口在下游处理前剥标记')
  assert.match(asrc, /noteAssistantReply\([\s\S]{0,120}seq/, '提交带轮次身份（对账依据）')
})

/* ───────── PC11：连续两段暂离 + 两个事项——身份与时效不串 ───────── */

test('PC11 连续两段暂离：事件 ID 不同、旧续接不复活、各自收尾可追溯', () => {
  let t = 1000
  const ra = roleAway.create({
    now: () => t,
    checkpoint: () => ({ note: '', projectId: 'p' + (t < 5000 ? 1 : 2), at: t }),
    projectAlive: () => true
  })
  ra.tryBegin(roleAway.extractAwayIntent('我先去吃点东西，一会儿回来'), 'r1')
  t += 10 * 60000
  ra.end({ roleId: 'r1', why: 'done' })
  const ev1 = ra.resumeEvent()
  assert.ok(ev1)
  // 没消费就再次暂离（生活继续）：旧续接被替换，不复活
  t += 5 * 60000
  ra.tryBegin(roleAway.extractAwayIntent('我去趟便利店，去去就回'), 'r1')
  assert.equal(ra.resumeEvent(), null, '新暂离期间旧续接不出现')
  t += 8 * 60000
  ra.end({ roleId: 'r1', why: 'done' })
  const ev2 = ra.resumeEvent()
  assert.ok(ev2 && ev2.id !== ev1.id, '新事件新身份')
  assert.ok(!ra.consumeResume(ev1.id, 'late').ok, '旧事件 ID 已无权消费')
  assert.ok(ra.consumeResume(ev2.id, 'spoken').ok, '新事件正常消费')
})

/* ───────── chatter 防泄漏：自语行里的标记不出口播 ───────── */

test('防泄漏：chatter speak 前剥意图标记（静态锁）', () => {
  const src = readSrc('src/main/companion/chatter.js')
  assert.match(src, /peelMarker/, '自语行送出口前剥标记')
})

/* ───────── 既有回归不回退：Spine/长坐/在场分级静态锁抽查 ───────── */

test('既有成果不回退（抽查静态锁）', () => {
  const pet = readSrc('src/renderer/overlay/pet.js')
  assert.match(pet, /spine-blink/, '眨眼调度仍在')
  const mpet = readSrc('src/main/companion/pet.js')
  assert.match(mpet, /sofaSit/, '沙发持续坐仍在')
  const away = readSrc('src/main/companion/roleAway.js')
  assert.match(away, /DEFAULT_TTL_MS/, '暂离 TTL 语义仍在')
})
