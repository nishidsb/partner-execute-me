'use strict'
/**
 * 0.85.0 阶段 5「用场景验收，避免测试绿了体验没变」
 *
 * 任务书第三节的 12 行验收矩阵，逐行落成可确定的状态断言：
 * 输入 → 状态 → 输出 → 落账 四段都要有证据；不依赖真实等待（时钟/随机/播放完成信号全注入）。
 * 只验「机器侧可确定」的那一半——声音、动作、整体观感属真机观察，写在指南 11.5 的待观察清单。
 *
 * 每个用例名以「场景 N｜」开头，方便和验收矩阵逐行对照。
 */
const test = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const self = require('../src/main/companion/self')
const inner = require('../src/main/companion/inner')
const presence = require('../src/main/companion/presence')
const activity = require('../src/main/companion/activity')
const expression = require('../src/main/companion/expression')

const T = 1_700_000_000_000
const MIN = 60 * 1000
const HOUR = 60 * MIN

// A3 policy fixture: transport admission is covered by the dedicated real-bridge suite.
let confirmedFixtureSeq = 0
function confirmedAsk(text, opts = {}) {
  const actor = require('../src/main/companion/inner')
  const proof = require('../src/main/assistant/replyReceipt').petProof(text, { seq: ++confirmedFixtureSeq, displayed: true }, actor.waitingContext())
  return actor.noteSayTimeout(text, { ...opts, proof })
}

function tmpWs () {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ryza-accept-'))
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

function readPending (ws) {
  try { return JSON.parse(fs.readFileSync(path.join(ws, 'self', 'pending-says.json'), 'utf8')) } catch { return [] }
}

function ledgerOps (ws) {
  const f = activity.ledgerFile(ws)
  if (!f || !fs.existsSync(f)) return []
  return fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => {
    try { return JSON.parse(l).op } catch { return '?' }
  })
}

/* ---------------- 场景 1-3：自在共处（沉默不扣分、提问只等一次、安静≠不回答） ---------------- */

test('场景 1｜用户在场一小时没回应她的普通分享：不扣账、不索取，她继续手上的活', () => {
  const ws = tmpWs()
  const snubs = []
  inner.setContext(ctxOf(ws, { onSnubbed: (text, streak) => snubs.push(streak) }))
  const t0 = Date.now()
  self.patchState(ws, { mood: 0.5, quiet: 0, ignoreStreak: 0, snubStreak: 0, lastTalkAt: 0 })
  activity.begin({ dir: ws, kind: 'write', initialText: '写到蝉声那段', now: t0 })

  // 一小时内她主动分享三次，全部没人接
  for (let i = 0; i < 3; i++) {
    const text = '今天风好大'
    assert.equal(confirmedAsk(text, { intent: inner.speechIntent(text, 'watch'), kind: 'watch' }), false,
      '普通分享不登记等待')
  }
  inner.sweepSays(t0 + HOUR) // 一小时后照样跑清算

  const st = self.getState(ws)
  assert.equal(Number(st.ignoreStreak) || 0, 0, '不新增连续被无视')
  assert.equal(Number(st.snubStreak) || 0, 0, '不新增冷落计数')
  assert.equal(Number(st.quiet) || 0, 0, '安静度不动')
  assert.equal(Number(st.mood), 0.5, '心情不动')
  assert.equal(snubs.length, 0, '不嘀咕、不失落提示')
  assert.equal(readPending(ws).length, 0, '没有任何「等你回我」挂账')
  assert.equal(activity.current(ws).status, 'running', '她继续做自己的事')
})

test('场景 2｜她提出明确问题、用户没答：确认后被动等待再放下，全程不循环记账', () => {
  const ws = tmpWs()
  const asked = []
  const nudges = []
  inner.setContext(ctxOf(ws, {
    onUnanswered: (x) => asked.push(x),
    onNudge: (p) => nudges.push(p)
  }))
  const t0 = Date.now()
  self.patchState(ws, { mood: 0.5, quiet: 0, ignoreStreak: 0, lastTalkAt: 0 })

  const q = '你在写第二章吗？'
  // 钉住抽样在每段上限：第一催≈140s、第二催≈+240s、放下≈+200s（重尾分段，不设固定闹钟）
  const origRandom = Math.random
  Math.random = () => 0.9999
  try {
    assert.equal(confirmedAsk(q, { intent: inner.speechIntent(q, 'nudge'), kind: 'nudge' }), true,
      '真在问 → 可以等')
  } finally { Math.random = origRandom }
  assert.equal(readPending(ws).length, 1)

  inner.sweepSays(t0 + 60 * 1000)
  assert.equal(readPending(ws).length, 1, '还没到催促点，继续等')
  assert.equal(nudges.length, 0, '干等阶段不出声')

  inner.sweepSays(t0 + 150 * 1000)
  assert.equal(nudges.length, 0, '第一催：顺口把话头捡回来')
  assert.equal(nudges.length, 0, '不产生第一次自动催问')
  assert.equal(asked.length, 0, '催促阶段不算「他没答」')
  assert.equal(readPending(ws).length, 1, '确认后仍在被动窗口内')

  inner.sweepSays(t0 + 400 * 1000)
  assert.equal(nudges.length, 0, '第二催：带点小脾气（第一催+70~240s 内必到）')
  assert.equal(nudges.length, 0, '不产生第二次自动催问')
  assert.equal(asked.length, 0)

  inner.sweepSays(t0 + 610 * 1000)
  assert.equal(readPending(ws).length, 0, '等待结束，账单不挂着（第二催+60~200s 内必到）')
  assert.equal(asked.length, 0, '只留一条「他没答」的当天事实')
  assert.deepEqual(asked, [])

  for (let i = 0; i < 10; i++) inner.sweepSays(t0 + (620 + i) * 1000)
  assert.equal(asked.length, 0, '放下之后不再追问第二遍')
  assert.equal(Number(self.getState(ws).ignoreStreak) || 0, 0, '没答不记账、不背情绪')
})

test('场景 3｜「先安静一点」：主动打扰收起来，但他问她照样答', () => {
  const ws = tmpWs()
  inner.setContext(ctxOf(ws))
  inner.requestHush(20)
  assert.equal(inner.hushActive(), true, '静默窗口真的开了')
  assert.equal(inner.hushAllows('watch'), false, '普通分享被挡住')
  assert.equal(inner.hushAllows('alarm'), true, '闹钟等功能性的话照出')

  const now = Date.now()
  const cand = { id: 'hush-1', kind: 'activity-done', status: 'pending', expiresAt: now + 60e3 }
  assert.equal(expression.decide(cand, { now, hushAllows: inner.hushAllows }).why, 'hush',
    '统一裁决链认静默窗口，不是各出口自己判断')
  // 静默的是「主动打扰」，不是「回答」——回复链不能挂静默窗口
  const replySrc = fs.readFileSync(path.join(__dirname, '../src/main/assistant/index.js'), 'utf8')
  assert.ok(!/hush/i.test(replySrc), '回复链不受静默窗口拦截')
})

/* ---------------- 场景 4-6：生活连续（进度对得上、打断能续、重启不补造） ---------------- */

test('场景 4｜问她写到哪了：回答能对上真实文本和文件，不甩全路径', () => {
  const ws = tmpWs()
  const file = path.join(ws, '小屏幕手记.md')
  fs.writeFileSync(file, '蝉声一段…', 'utf8')
  const p = activity.begin({ dir: ws, kind: 'write', initialText: '开头', artifactRef: { path: file }, now: T })
  activity.step(p.activityId, { dir: ws, text: '写到蝉声那段了', nextStep: '下午接着写完', now: T + MIN })

  const block = activity.blockOf(activity.current(ws), { now: T + 2 * MIN })
  assert.match(block, /蝉声那段/, '进度是可核对的真文本')
  assert.match(block, /小屏幕手记\.md/, '产物报文件名')
  assert.ok(!block.includes(ws), '不把盘符全路径喂给模型（否则她会在台词里念出来）')
  assert.match(block, /下午接着写完/, '下一步也在')
})

test('场景 5｜写作被打断、随后恢复：接续原内容，有新进展', () => {
  const ws = tmpWs()
  const p = activity.begin({ dir: ws, kind: 'write', initialText: '写到蝉声那段', now: T })
  activity.step(p.activityId, { dir: ws, text: '写到蝉声那段，还差下午', now: T + 5 * MIN })
  const paused = activity.pause(p.activityId, { dir: ws, why: 'user-talk', now: T + 6 * MIN })
  assert.equal(paused.status, 'paused')
  assert.equal(paused.pauseWhy, 'user-talk')
  const resumed = activity.resume(p.activityId, { dir: ws, now: T + 20 * MIN })
  assert.equal(resumed.status, 'running')
  assert.equal(resumed.progress.text, '写到蝉声那段，还差下午', '恢复时进度还在，不从头再来')
  activity.step(p.activityId, { dir: ws, text: '把下午那段也写了', now: T + 40 * MIN })

  const block = activity.blockOf(activity.current(ws), { now: T + 41 * MIN })
  assert.match(block, /手上正做着/, '是「正在写」而不是「刚才在做」')
  assert.match(block, /把下午那段也写了/, '有新增进展')
  const ops = ledgerOps(ws)
  assert.deepEqual(ops, ['begin', 'step', 'pause', 'resume', 'step'], '打断与恢复都落账，顺序可回放')
})

test('场景 6｜写作途中关闭并重启：从可信检查点恢复，关机时间不生成活动', () => {
  const ws = tmpWs()
  const p = activity.begin({ dir: ws, kind: 'write', initialText: '写到蝉声那段', now: T })
  activity.step(p.activityId, { dir: ws, text: '写到蝉声那段，还差下午', now: T + 10 * MIN })

  const boot = T + 3 * HOUR // 关机 2 小时 50 分
  const r = activity.reconcile({ dir: ws, bootAt: boot, now: boot })
  assert.equal(r.changed, 1)
  assert.equal(r.proj.status, 'paused', '不在 running 上假装还在写')
  assert.equal(r.proj.pauseWhy, 'app-restart')
  assert.equal(r.proj.offlineMs, boot - (T + 10 * MIN))
  assert.equal(r.proj.progress.text, '写到蝉声那段，还差下午', '进度停在检查点，没被补造')
  assert.deepEqual(ledgerOps(ws), ['begin', 'step', 'reconcile'], '关机期间没有任何活动事件')

  const block = activity.blockOf(r.proj, { now: boot + MIN })
  assert.match(block, /别把这段说成一直在做/, '提示词里明确禁止补造经历')
})

test('场景 6b｜重启时产物已经不在了：撤掉引用并说清，不拿着不存在的文件聊', () => {
  const ws = tmpWs()
  const file = path.join(ws, 'gone.md')
  fs.writeFileSync(file, 'x', 'utf8')
  const p = activity.begin({ dir: ws, kind: 'write', initialText: '写了一点', artifactRef: { path: file }, now: T })
  fs.unlinkSync(file)
  const r = activity.reconcile({ dir: ws, bootAt: T + HOUR, now: T + HOUR })
  assert.equal(r.proj.artifactRef, null)
  assert.match(r.proj.progress.text, /那个文件现在不在了/)
  assert.equal(p.activityId, r.proj.activityId, '同一条活动，不新开 id')
})

/* ---------------- 场景 7-9：表达有来由（欢迎符合处境、立即提问优先） ---------------- */

test('场景 7｜短暂离开再回来：允许无反应；待久了才值得迎一句', () => {
  // 第三个参数是「多久前刚说过话」：null / undefined 都表示没有对话证据，只看键鼠空闲
  // （0.85.0 修掉的老坑：null 被 Number() 变成 0 = 刚刚说过话，永远判 here）
  assert.equal(presence.classify(2 * MIN, false, null, false), 'here', '离开 2 分钟还在「在」的档')
  assert.equal(presence.classify(presence.AWAY_MS + 1, false, null, false), 'away')
  assert.equal(presence.classify(presence.GONE_MS + 1, false, null, false), 'gone')
  assert.equal(presence.classify(presence.GONE_MS + 1, false, 1000, false), 'here', '刚说过话就是人在')

  const now = T
  const short = { id: 'back-short', kind: 'back', status: 'pending', data: { awayMs: 4 * MIN } }
  assert.equal(expression.decide(short, { now, lastUserAt: 0 }).why, 'too-short', '出去 4 分钟不值得单独开口')
  const long = { id: 'back-long', kind: 'back', status: 'pending', data: { awayMs: 2 * HOUR } }
  assert.equal(expression.decide(long, { now, lastUserAt: 0 }).ok, true)
})

test('场景 8｜长时间离开并说明原因：欢迎只用有来源的事实，不凭空担忧', () => {
  const ws = tmpWs()
  const reason = '去公司开会'
  const r = expression.raise({
    dir: ws,
    id: 'back-1',
    kind: 'back',
    sourceAt: T,
    now: T,
    data: { awayMs: 3 * HOUR, awayReason: reason },
    evidence: [{ label: '他说要去开会', value: reason, at: T - 3 * HOUR, source: 'user' }]
  })
  assert.equal(r.ok, true)
  const cand = expression.due({ dir: ws, now: T })[0]
  assert.equal(expression.decide(cand, { now: T + 1000, lastUserAt: 0 }).ok, true)
  const evd = expression.evidenceOf(cand, { now: T + 1000 })
  assert.match(evd, /开会/, '原因来自他本人说过的话')
  assert.ok(!/等了一下午|整理了笔记/.test(evd), '没证据的事不许现编')
})

test('场景 9｜回来后立即提问：优先回答，旧欢迎撤销且不再重建', () => {
  const ws = tmpWs()
  expression.raise({ dir: ws, id: 'back-9', kind: 'back', sourceAt: T, now: T, data: { awayMs: HOUR } })
  assert.equal(expression.due({ dir: ws, now: T }).length, 1)

  const drop = expression.settle({ dir: ws, id: 'back-9', status: 'dropped', why: 'user-asked', now: T + 2000 })
  assert.equal(drop.ok, true, '用户一开口，排队里的旧欢迎撤掉')
  assert.equal(expression.due({ dir: ws, now: T + 3000 }).length, 0, '不会再冒出来')
  assert.equal(expression.decide({ id: 'back-9', kind: 'back', status: 'dropped' }, { now: T + 3000 }).why,
    'handled:dropped')

  const again = expression.raise({ dir: ws, id: 'back-9', kind: 'back', sourceAt: T, now: T + 4000 })
  assert.equal(again.created, false, '同一事件不重建表达式')
  assert.equal(expression.due({ dir: ws, now: T + 5000 }).length, 0)
})

/* ---------------- 场景 10-12：通道、隔离、失败（同一事件只处理一次；失败不算完成） ---------------- */

test('场景 10｜游戏全屏/语音打断/切手机：同一事件跨渠道只处理一次，过期不补演', () => {
  const ws = tmpWs()
  expression.raise({ dir: ws, id: 'done-1', kind: 'activity-done', sourceAt: T, now: T })

  assert.equal(expression.claim({ dir: ws, id: 'done-1', by: 'qq', now: T + 1000 }).ok, true)
  const other = expression.claim({ dir: ws, id: 'done-1', by: 'desktop', now: T + 2000 })
  assert.equal(other.ok, false, '桌面抢不到已经给 QQ 的那条')
  assert.equal(other.error, 'claimed')
  assert.equal(expression.claim({ dir: ws, id: 'done-1', by: 'qq', now: T + 3000 }).ok, true, '同一渠道自身幂等')

  expression.settle({ dir: ws, id: 'done-1', status: 'said', text: '写完了', by: 'qq', now: T + 4000 })
  assert.equal(expression.decide({ id: 'done-1', kind: 'activity-done', status: 'said' }, { now: T + 5000 }).why,
    'handled:said')

  // 过期不补演：语音被打断/渠道都没取走的那条，到点就咽回去
  expression.raise({ dir: ws, id: 'done-2', kind: 'activity-done', sourceAt: T, ttlMs: 1000, now: T })
  assert.equal(expression.due({ dir: ws, now: T + 5000 }).length, 0, '过期的不再排队')
  const swept = expression.sweep({ dir: ws, now: T + 5000 })
  assert.equal(swept.filter((x) => x.id === 'done-2').length, 1, '咽回去要留痕')
  assert.equal(expression.lastSaidAt({ dir: ws, kind: 'activity-done' }), T + 4000, '只有真说出口才记说过')
})

test('场景 11｜切换角色：活动、候选、心情互不串', () => {
  const a = tmpWs()
  const b = tmpWs()
  self.patchState(a, { mood: 0.62 })
  self.patchState(b, { mood: 0.21 })
  activity.begin({ dir: a, kind: 'write', initialText: 'A 的稿子', now: T })
  expression.raise({ dir: a, id: 'a-done', kind: 'activity-done', sourceAt: T, now: T })

  assert.equal(activity.current(b), null, 'B 没有 A 的活动')
  assert.equal(expression.due({ dir: b, now: T }).length, 0, 'B 的候选队列是空的')
  assert.equal(Number(self.getState(b).mood), 0.21, '心情各存各的')
  assert.match(activity.blockOf(activity.current(a), { now: T + 1000 }), /A 的稿子/)
})

test('场景 12｜模型超时、语音失败：状态仍一致，不把失败记成已完成经历', () => {
  const ws = tmpWs()
  const done = []
  activity.setFinishSink((p) => done.push(p))
  try {
    const p = activity.begin({ dir: ws, kind: 'write', initialText: '写到一半', now: T })
    const cut = activity.finish(p.activityId, { dir: ws, status: 'paused', why: 'model-timeout', now: T + MIN })
    assert.equal(cut.status, 'paused', '超时是「停下来」，不是「写完了」')
    assert.equal(done.length, 0, '不触发「活动完成」表达候选')
    const block = activity.blockOf(cut, { now: T + 2 * MIN })
    assert.ok(!/刚做完/.test(block), '提示词里不出现「刚做完」')
    assert.match(block, /刚才在做/, '如实说被停下来了')
    assert.deepEqual(ledgerOps(ws), ['begin', 'finish'])
  } finally {
    activity.setFinishSink(null)
  }

  // 语音失败：候选不能算「说过」，改天也不能当成经历复述
  const ws2 = tmpWs()
  expression.raise({ dir: ws2, id: 'v-1', kind: 'activity-done', sourceAt: T, ttlMs: 1000, now: T })
  expression.claim({ dir: ws2, id: 'v-1', by: 'desktop', now: T + 500 })
  assert.equal(expression.lastSaidAt({ dir: ws2, kind: 'activity-done' }), 0, '没真出声就不记说过')
  const swept = expression.sweep({ dir: ws2, now: T + 5000 })
  assert.equal(swept.length, 1, '失败的候选过期咽回去')
  assert.equal(expression.lastSaidAt({ dir: ws2, kind: 'activity-done' }), 0)
  assert.equal(expression.due({ dir: ws2, now: T + 6000 }).length, 0)
})
