'use strict'
/**
 * 0.84.0 阶段 4「活动有延续，身体有原因」验收
 *
 * 任务书两条完成条件，这里各自有确定性的证据：
 *   ① 活动选择有优先级（恢复 > 兴趣 > 环境 > 探索），搁太久的要明确放弃并记理由
 *   ② 注意力只有一个裁决入口：听 > 想 > 忙 > 写 > 休息；动作不叠、不过期、打断后不复播
 * 另外用真 stageRunner 跑两场，验证「他开口 → 活动 paused(user-talking) → 聊完 resumeSoon」。
 */
const test = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const A = require('../src/main/companion/attention')
const P = require('../src/main/companion/activityPick')
const activity = require('../src/main/companion/activity')
const stageRunner = require('../src/main/companion/stageRunner')

const T = 1_700_000_000_000
const HOUR = 3600 * 1000
const DAY = 24 * HOUR

/* ---------------- 注意力：听 > 想 > 忙 > 写 > 休息 ---------------- */

test('注意力优先级：他在说话时，哪怕正在生成也先听', () => {
  const r = A.decide({ now: T, userSpeaking: true, generating: true, activity: { kind: 'write', status: 'running' } })
  assert.equal(r.state, 'listening')
  assert.equal(r.why, 'user-speaking')
  assert.deepEqual(r.acts, ['nod'], '听的时候只有一个可见小动作（点头）')
})

test('他刚说完、她开始想怎么回 → thinking（不再闪listening），等首字不僵着', () => {
  const r = A.decide({ now: T, userSpeaking: false, userTalkAgoMs: 300, generating: true })
  assert.equal(r.state, 'thinking')
  assert.deepEqual(r.acts, ['think'])
})

test('刚听完、还没开始回（尾巴 1.2 秒）→ listening；过了尾巴按手上活动判', () => {
  assert.equal(A.decide({ now: T, userTalkAgoMs: 900 }).state, 'listening')
  assert.equal(A.decide({ now: T, userTalkAgoMs: 5000, activity: { kind: 'browse', status: 'running' } }).state, 'tooling')
})

test('手上的活动：键鼠类 = 忙(tooling)，读写类 = 写(writing)，没有活动且在休息 = resting', () => {
  assert.equal(A.decide({ now: T, userTalkAgoMs: 60000, activity: { kind: 'free', status: 'running' } }).state, 'tooling')
  assert.equal(A.decide({ now: T, userTalkAgoMs: 60000, activity: { kind: 'write', status: 'running' } }).state, 'writing')
  assert.equal(A.decide({ now: T, userTalkAgoMs: 60000, activity: { kind: 'write', status: 'paused' } }).state, 'idle', '暂停的活动不是「正在写」')
  assert.equal(A.decide({ now: T, userTalkAgoMs: 60000, resting: true }).state, 'resting')
  assert.equal(A.decide({ now: T, userTalkAgoMs: 60000, sleepQuiet: true }).state, 'resting')
  assert.equal(A.decide({ now: T, userTalkAgoMs: 60000 }).state, 'idle')
})

test('动作闸：同状态不重复、冷却期内不加、低优先不许打断高优先', () => {
  const listening = A.decide({ now: T, userSpeaking: true })
  const thinking = A.decide({ now: T, generating: true })
  const writing = A.decide({ now: T, userTalkAgoMs: 60000, activity: { kind: 'write', status: 'running' } })
  assert.equal(A.canAct(thinking, { prevState: 'listening', lastActAt: 0, now: T }).why, 'lower-priority', '想不许盖过听')
  assert.equal(A.canAct(thinking, { prevState: 'thinking', lastActAt: 0, now: T }).why, 'same-state')
  assert.equal(A.canAct(thinking, { prevState: 'writing', lastActAt: T - 1000, now: T }).why, 'cooldown')
  assert.equal(A.canAct(thinking, { prevState: 'writing', lastActAt: T - 7000, now: T }).ok, true)
  assert.equal(A.canAct(writing, { prevState: 'idle', lastActAt: 0, now: T }).why, 'no-act', '写/忙/休息不加戏')
  assert.equal(A.canAct(listening, { prevState: 'thinking', lastActAt: 0, now: T }).ok, true, '听可以盖过想')
})

test('给对话的状态行：只讲有事实的（在写什么、在忙什么、在休息），不讲「你在听」这种废话', () => {
  const w = A.decide({ now: T, userTalkAgoMs: 60000, activity: { kind: 'write', status: 'running', progress: { text: '写到蝉声那段' }, nextStep: '把下午写完' } })
  const line = A.describe(w, { activity: { kind: 'write', progress: { text: '写到蝉声那段' }, nextStep: '把下午写完' } })
  assert.match(line, /小屏幕/)
  assert.match(line, /蝉声/)
  assert.match(line, /下午写完/)
  const rest = A.decide({ now: T, userTalkAgoMs: 60000, resting: true })
  assert.match(A.describe(rest, {}), /休息/)
  const idle = A.decide({ now: T, userTalkAgoMs: 60000 })
  assert.equal(A.describe(idle, {}), '')
})

test('让位判定：他在说/正在生成 → 活动该停；都不在 → 继续', () => {
  assert.equal(A.shouldYieldToUser({ userSpeaking: true }).yield, true)
  assert.equal(A.shouldYieldToUser({ generating: true }).yield, true)
  assert.equal(A.shouldYieldToUser({ userTalkAgoMs: 800 }).yield, true)
  assert.equal(A.shouldYieldToUser({ userTalkAgoMs: 60000 }).yield, false)
})

/* ---------------- 活动选择：恢复 > 兴趣 > 环境 > 探索 ---------------- */

function pausedWrite (o) {
  const x = o || {}
  return {
    activityId: 'act_x', kind: x.kind || 'write', status: 'paused',
    progress: { text: x.text == null ? '写到蝉声那段' : x.text, at: T },
    nextStep: x.nextStep == null ? '把下午写完' : x.nextStep,
    updatedAt: x.updatedAt == null ? T - HOUR : x.updatedAt,
    pauseWhy: x.pauseWhy || 'user-talking',
    offlineMs: Number(x.offlineMs) || 0
  }
}

test('恢复优先：有真实进展的暂停 → 接着做（不再掷骰子）', () => {
  const r = P.pick({ now: T, current: pausedWrite(), rand: () => 0.99 })
  assert.equal(r.kind, 'write')
  assert.equal(r.tier, 1)
  assert.equal(r.why, 'resume')
  assert.ok(r.resumeFrom)
})

test('没有进展的暂停不值得接（别反复开同一个头）；发呆也不接', () => {
  assert.equal(P.pick({ now: T, current: pausedWrite({ text: '', nextStep: '' }), rand: () => 0.99 }).tier, 3)
  assert.equal(P.pick({ now: T, current: pausedWrite({ kind: 'daze' }), rand: () => 0.99 }).tier, 3)
})

test('兴趣优先：最近真写过/看过（不是只翻标题）→ 接着那类', () => {
  const history = [
    { kind: 'write', depth: 'written', status: 'done', at: T - 2 * HOUR },
    { kind: 'bili', depth: 'listed', status: 'done', at: T - 1 * HOUR },
    { kind: 'files', depth: 'skimmed', status: 'done', at: T - 5 * DAY }
  ]
  const r = P.pick({ now: T, history, rand: () => 0.5 })
  assert.equal(r.kind, 'write', 'listed 的 bili 不算投入；5 天前的 files 出窗')
  assert.equal(r.tier, 2)
})

test('夜里/全屏游戏只做轻的（发呆），探索也不许在这时候乱来', () => {
  assert.equal(P.pick({ now: T, isNight: true, rand: () => 0.5 }).kind, 'daze')
  assert.equal(P.pick({ now: T, isNight: true, rand: () => 0.01 }).tier, 3)
  assert.equal(P.pick({ now: T, gaming: true, rand: () => 0.01 }).kind, 'daze')
})

test('少量探索：没有恢复/兴趣时低概率换个没做过的（tier 4）', () => {
  const r = P.pick({ now: T, history: [], lastKinds: ['write', 'files'], rand: () => 0.01 })
  assert.equal(r.tier, 4)
  assert.equal(r.why, 'explore')
  assert.equal(r.kind, 'bili', '最近没做过的里挑')
})

test('环境兜底按权重走，rand 注入可控', () => {
  assert.equal(P.pick({ now: T, rand: () => 0.2 }).kind, 'bili', '0.2 落在 bili 的 38% 区间')
  assert.equal(P.pick({ now: T, rand: () => 0.5 }).kind, 'write')
  assert.equal(P.pick({ now: T, rand: () => 0.99 }).kind, 'daze')
})

test('放弃策略：停超过 3 天要明确收尾并说明理由（不许永久挂着）', () => {
  const old = pausedWrite({ updatedAt: T - 4 * DAY })
  const v = P.shouldAbandon(old, { now: T })
  assert.equal(v.abandon, true)
  assert.equal(v.why, 'stale')
  assert.match(v.note, /先放下/)
  assert.equal(P.shouldAbandon(pausedWrite({ updatedAt: T - HOUR }), { now: T }).abandon, false)
  assert.equal(P.shouldAbandon(Object.assign(pausedWrite(), { status: 'done' }), { now: T }).abandon, false)
})

test('app-restart 离线跨度计入续接期限，但不伪造有效工作时间', () => {
  const offlineShort = pausedWrite({ updatedAt: T, pauseWhy: 'app-restart', offlineMs: 2 * DAY })
  const offlineLong = pausedWrite({ updatedAt: T, pauseWhy: 'app-restart', offlineMs: 4 * DAY })
  assert.ok(P.resumeCandidate(offlineShort, T + HOUR), '三天内关机后仍可续接')
  assert.equal(P.shouldAbandon(offlineShort, { now: T + HOUR }).abandon, false)
  assert.equal(P.resumeCandidate(offlineLong, T + HOUR), null, '离线超过续接窗不应伪装成刚暂停')
  const stale = P.shouldAbandon(offlineLong, { now: T + HOUR })
  assert.equal(stale.abandon, true)
  assert.equal(stale.why, 'stale')
})

test('兴趣变化：同一种事最近放弃过两次 → 这次明确放下（不被旧任务永久锁住）', () => {
  const history = [
    { kind: 'write', status: 'abandoned', at: T - 2 * DAY },
    { kind: 'write', status: 'abandoned', at: T - 1 * DAY }
  ]
  const v = P.shouldAbandon(pausedWrite({ updatedAt: T - HOUR }), { now: T, history })
  assert.equal(v.abandon, true)
  assert.equal(v.why, 'interest-changed')
  assert.match(v.note, /兴趣变了/)
  // 只放弃过一次：还愿意再试
  assert.equal(P.shouldAbandon(pausedWrite({ updatedAt: T - HOUR }), { now: T, history: history.slice(0, 1) }).abandon, false)
})

/* ---------------- 真 stageRunner：打断 → 暂停 → 聊完恢复 ---------------- */

function tmpWs () { return fs.mkdtempSync(path.join(os.tmpdir(), 'ryza-p4-')) }
function stubStage () {
  return { start () { }, done () { }, thinking () { }, scene () { }, fileView () { }, appendText () { }, line () { } }
}

function deps (ws, o) {
  const opt = o || {}
  return stageRunner.create({
    cfgGet: () => ({ stageOn: true, stageVoiceOn: false }),
    log: () => { },
    stage: stubStage(),
    llm: null,
    llmCfg: () => null,
    wsDir: () => ws,
    spaceDir: () => path.join(ws, 'her-space'),
    say: async () => null,
    waitVoiceDone: async () => true,
    wasInterrupted: () => false,
    now: () => opt.now || T,
    sleep: async () => { if (opt.onSleep) opt.onSleep() },
    pickScene: () => opt.scene || 'daze',
    userBusy: () => typeof opt.busy === 'function' ? !!opt.busy() : !!opt.busy,
    activity,
    spark: { claim: () => ({ ok: true }), release: () => { }, readGates: () => ({}) }
  })
}

test('他开口 → 这一场立刻停下记 paused(user-talking)；聊完 resumeSoon 把活动放回日程', async () => {
  const ws = tmpWs()
  let busy = false
  const d = deps(ws, { scene: 'daze', busy: () => busy, onSleep: () => { busy = true } })
  await d.runSession()
  const p = activity.current(ws)
  assert.ok(p, '要有投影')
  assert.equal(p.status, 'paused')
  assert.equal(p.pauseWhy, 'user-talking')
  busy = false
  assert.equal(d.resumeSoon('chat-done'), true, '被对话打断的暂停才提前')
  assert.ok(d.status().nextAt <= T + 1000, '下一场提前到现在')

  // 已经做完的活动不会被 resumeSoon 连夜加场
  const ws2 = tmpWs()
  fs.mkdirSync(path.join(ws2, 'her-space'), { recursive: true })
  const d2 = deps(ws2, { scene: 'daze', busy: false })
  await d2.runSession()
  assert.equal(activity.current(ws2).status, 'done')
  assert.equal(d2.resumeSoon('chat-done'), false)
})

test('搁了三天的暂停：下一场开始前先明确放弃（记录理由），然后做新的', async () => {
  const ws = tmpWs()
  const t0 = T - 4 * DAY
  const p = activity.begin({ kind: 'write', reason: 'x', dir: ws, now: () => t0 })
  activity.step(p.activityId, { text: '写到蝉声那段', nextStep: '把下午写完', dir: ws, now: () => t0 + 1000 })
  activity.finish(p.activityId, { status: 'paused', why: 'user-talking', dir: ws, now: () => t0 + 2000 })
  assert.equal(activity.current(ws).status, 'paused')

  const d = deps(ws, { scene: 'daze' })
  await d.runSession()
  const rows = activity.recent({ dir: ws })
  const ab = rows.find((r) => r.activityId === p.activityId && r.status === 'abandoned')
  assert.ok(ab, '旧活动要有 abandoned 记录: ' + JSON.stringify(rows.slice(-3)))
  assert.equal(ab.abandonWhy, 'stale')
  assert.equal(activity.current(ws).status, 'done', '新一场照常跑完')
})

test('重启后长离线活动先明确放弃；短离线仍以同一 activityId 续接', async () => {
  const wsLong = tmpWs()
  const oldLong = activity.begin({ kind: 'write', reason: '跨日写作', dir: wsLong, now: () => T - 4 * DAY })
  activity.step(oldLong.activityId, { text: '已经保存初稿', nextStep: '重读并修整', dir: wsLong, now: () => T - 4 * DAY + 1000 })
  const credited = activity.current(wsLong).workedMs
  const reconciledLong = activity.reconcile({ dir: wsLong, bootAt: T, now: () => T })
  assert.equal(reconciledLong.proj.pauseWhy, 'app-restart')
  assert.equal(reconciledLong.proj.workedMs, credited, '离线跨度没有计入投入')
  const longRunner = deps(wsLong, { scene: 'write', now: T })
  await longRunner.runSession()
  const longRows = activity.recent({ dir: wsLong, limit: 30 })
  const abandoned = longRows.find((row) => row.activityId === oldLong.activityId && row.status === 'abandoned')
  assert.ok(abandoned, '长离线活动应留明确放弃事件')
  assert.equal(abandoned.abandonWhy, 'stale')
  assert.notEqual(activity.current(wsLong).activityId, oldLong.activityId, '长离线活动不再续接')
  assert.equal(activity.current(wsLong).status, 'paused', '新写作尝试不应凭空完成')

  const wsShort = tmpWs()
  const oldShort = activity.begin({ kind: 'write', reason: '跨日写作', dir: wsShort, now: () => T - 2 * DAY })
  activity.step(oldShort.activityId, { text: '已经保存初稿', nextStep: '重读并修整', dir: wsShort, now: () => T - 2 * DAY + 1000 })
  const shortWorkedMs = activity.current(wsShort).workedMs
  const reconciledShort = activity.reconcile({ dir: wsShort, bootAt: T, now: () => T })
  assert.equal(reconciledShort.proj.workedMs, shortWorkedMs, '短离线也不补造劳动')
  const shortRunner = deps(wsShort, { scene: 'write', now: T })
  await shortRunner.runSession()
  assert.equal(activity.current(wsShort).activityId, oldShort.activityId, '短离线活动保留相同身份续接')
  assert.ok(!activity.recent({ dir: wsShort, limit: 30 }).some((row) => row.activityId === oldShort.activityId && row.status === 'abandoned'))
})

/* ---------------- 接线：动作收口在渲染层队列 ---------------- */

test('接线：动作有优先级/过期/打断取消；补演窗口 8 秒；字幕带 seq 才防迟到', () => {
  const root = path.join(__dirname, '..')
  const pet = fs.readFileSync(path.join(root, 'src/renderer/overlay/pet.js'), 'utf8')
  assert.ok(pet.includes('const ACT_PRIORITY = { interrupt: 4, say: 3, attention: 2, ambient: 1 }'), '动作优先级表')
  assert.ok(pet.includes('const ACT_TTL_MS = 6000'), '排队超 6 秒作废（旧动作不补演）')
  assert.ok(pet.includes('cancelActs(\'user-speaking\', ACT_PRIORITY.say)'), '他开口就作废要说的动作')
  assert.ok(pet.includes('suspendActs = null'), '让位期间攒的旧动作也作废')
  assert.ok(pet.includes('staleSubSeq = curSaySeq'), '记下旧字幕的界')
  // 0.86.0（第二轮 B2）：字幕改成按所属消息归属（共享纯函数），旧的全局阈值只作打断留痕
  assert.ok(pet.includes('window.__ryzaSubtitleRoute'), '字幕归属判定接的是共享纯函数')
  assert.ok(pet.includes('accept({ cmdSeq: cmd.seq, curSaySeq, bubbleHidden: !!bubble.hidden })'), '迟到译文按消息丢弃')
  assert.ok(pet.includes('Date.now() - suspendActsAt > 8000'), '补演窗口 8 秒（原 60 秒）')
  assert.ok(!pet.includes('Date.now() - suspendActsAt > 60000'), '60 秒补演已删')
  assert.ok(pet.includes('interrupted: !!interrupted'), '语音结束回传「是不是被打断」')

  const bridge = fs.readFileSync(path.join(root, 'src/main/petBridge.js'), 'utf8')
  assert.ok(bridge.includes('lastInterruptSeq'), '主进程记住被谁打断')
  assert.ok(bridge.includes('function wasInterrupted (seq)'), '提供查询')
  assert.ok(bridge.includes('seq: Number(seq) || 0 }'), '字幕带 seq')

  const idx = fs.readFileSync(path.join(root, 'src/main/companion/index.js'), 'utf8')
  assert.ok(!idx.includes("attentionPulse('user-spoke')"), '听姿只由渲染层在听到声音时做（两个入口各点一次=重复动作）')
  // 0.86.0（第二轮 A2）：这两个出口收进 chatWiring，跨入口（assistant/手机/QQ）共用
  assert.ok(idx.includes("require('./chatWiring').create("), '生成开始/结束的两个出口只有一处接线')
  const wiring = fs.readFileSync(path.join(root, 'src/main/companion/chatWiring.js'), 'utf8')
  assert.ok(wiring.includes("attentionPulse('generating')"), '开始生成 → 想的状态')
  /* 0.88.1 收尾返工：一轮结束从「硬清空 attentionReset」换成「清加戏账+按事实重算 attentionSettle」——
     语音还在播/别的轮在途时快照不许清成 idle（见 round4-r8b-chat-settle.test.js F01/F04/F05） */
  assert.ok(wiring.includes('attentionSettle'), '一轮结束清账 + 按事实重算（不许整份清空）')
  assert.ok(wiring.includes("resumeSoon('chat-' + ev.result)"), '聊完把活动放回日程（按结果语义）')
  assert.ok(idx.includes('stageInst.resumeSoon(why)'), '宿主把 resumeSoon 交给接线层')
  assert.ok(idx.includes('attentionLineNow'), '给对话注入当下注意力')

  const stage = fs.readFileSync(path.join(root, 'src/main/companion/stageRunner.js'), 'utf8')
  assert.ok(stage.includes('activityPick.pick('), '场景选择唯一入口')
  assert.ok(!stage.includes('r < 0.38'), '旧的四段随机已删')
  assert.ok(stage.includes('async function snooze'), '分段睡（能被打断）')
  assert.ok(stage.includes('function resumeSoon'), '聊天结束恢复入口')
  assert.ok(stage.includes('ctrl.abort()'), '写作流可中断')
})
