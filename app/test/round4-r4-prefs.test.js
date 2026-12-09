'use strict'
/**
 * 0.88.0（第三轮返工 R4）互动偏好的范围、纠正与真实行为闭环
 *
 * 已证实的四个缺口：
 *   · 「工作时少提醒」被扩大成全局少提醒；
 *   · 体验指南里的「其实你可以多说一点」提取不到；
 *   · 「以后不要少提醒我」被反向提取成少提醒；
 *   · question / greeting 有存储定义，没有行为消费者。
 * 这里按任务书那张表逐条打，并验证三类偏好真的走到了行为出口。
 */
const test = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const pref = require('../src/main/companion/interactionPref')
const watch = require('../src/main/companion/watch')
const activity = require('../src/main/companion/activity')
const projects = require('../src/main/companion/projects')
const stageRunner = require('../src/main/companion/stageRunner')

const T = new Date(2026, 10, 17, 15, 0, 0).getTime()
const DAY = 86400 * 1000
function tmp () { return fs.mkdtempSync(path.join(os.tmpdir(), 'ryza-r4-')) }

/** 一条完整的「他说的 → 提取 → 落盘」 */
function say (ws, text, now) {
  const items = pref.load(ws).items
  const got = pref.extract(text, { items, now: now || Date.now() })
  for (const it of got) pref.apply(ws, it, { source: 'chat', now: now || Date.now() })
  return got
}

/* ---------------- 1. 适用范围：工作场景不扩散到休闲 ---------------- */

test('R4-1 「以后工作时这类提醒少一点」：工作时段生效，休闲时段照旧', () => {
  const ws = tmp()
  const got = say(ws, '以后我工作的时候，这类提醒少一点')
  assert.equal(got.length, 1)
  assert.equal(got[0].scope, 'nudge')
  assert.equal(got[0].action, 'less')
  assert.equal(got[0].scene, 'work', '场景跟着原话走')

  const work = pref.allows(ws, 'nudge', Date.now(), { scene: 'work' })
  const leisure = pref.allows(ws, 'nudge', Date.now(), { scene: 'leisure' })
  const other = pref.allows(ws, 'nudge', Date.now(), { scene: 'other' })
  assert.equal(work.level, 'less')
  assert.equal(work.mult, 2.5)
  assert.equal(leisure.level, 'normal', '下班不该跟着收着')
  assert.equal(leisure.mult, 1)
  assert.equal(other.level, 'normal', '场景说不好时保守：不当成工作要求')
})

test('R4-1b sceneOf：工作日白天=work、全屏=leisure、其余=other（规则可解释）', () => {
  assert.equal(pref.sceneOf({ hour: 10, weekday: 3 }), 'work')
  assert.equal(pref.sceneOf({ hour: 10, weekday: 6 }), 'leisure', '周末不算工作场景')
  assert.equal(pref.sceneOf({ hour: 22, weekday: 3 }), 'leisure')
  assert.equal(pref.sceneOf({ hour: 10, weekday: 3, gaming: true }), 'leisure', '全屏游戏优先判休闲')
  assert.equal(pref.sceneOf({ hour: 3, weekday: 0 }), 'leisure')
})

/* ---------------- 2. 纠正：结合前文，不只靠句子长度 ---------------- */

test('R4-2 「其实你可以多说一点」：纠正刚才那条「安静一点」', () => {
  const ws = tmp()
  say(ws, '以后你安静一点，我在工作')
  /* 原话带「在工作」→ 场景是 work，所以只在工作场景生效 */
  assert.equal(pref.allows(ws, 'proactive', Date.now(), { scene: 'work' }).level, 'less')
  assert.equal(pref.allows(ws, 'proactive', Date.now(), { scene: 'leisure' }).level, 'normal')

  const got = say(ws, '其实你可以多说一点')
  assert.equal(got.length, 1, '短句也要能提取（靠「刚才那条」而不是长度）')
  assert.equal(got[0].scope, 'proactive')
  assert.equal(got[0].action, 'more')
  const now = pref.allows(ws, 'proactive', Date.now(), { scene: 'work' })
  assert.equal(now.level, 'more')
  assert.equal(now.mult, 0.6)

  /* 旧条目退位但留着来源（谁改了谁） */
  const items = pref.load(ws).items
  const old = items.find((x) => x.action === 'less')
  assert.ok(old && old.supersededBy, '旧条目退位且保留下落')
  assert.equal(old.supersededBy, items[items.length - 1].id)
})

test('R4-2b 没有前文的「其实你可以多说一点」：不落成偏好（不猜）', () => {
  const ws = tmp()
  assert.deepEqual(say(ws, '其实你可以多说一点'), [])
  assert.equal(pref.load(ws).items.length, 0)
})

/* ---------------- 3. 否定 / 引述 / 假设 ---------------- */

test('R4-3 「以后不要少提醒我」：不提取成少提醒（方向要反）', () => {
  const ws = tmp()
  const got = say(ws, '以后不要少提醒我')
  assert.equal(got.length, 1)
  assert.equal(got[0].action, 'more', '「别再减」= 多提醒，不能反向理解')
  assert.equal(pref.allows(ws, 'nudge', Date.now(), { scene: 'any' }).level, 'more')
})

test('R4-4 「他说让我以后少说话」：引述别人的话，不当成他的要求', () => {
  const ws = tmp()
  assert.deepEqual(say(ws, '他说让我以后少说话'), [])
  assert.equal(pref.load(ws).items.length, 0)
})

test('R4-5 「如果我说少提醒，你会怎样」：假设/反问，不落长期偏好', () => {
  const ws = tmp()
  assert.deepEqual(say(ws, '如果我说少提醒，你会怎样'), [])
  assert.deepEqual(say(ws, '要是我让你以后少说话呢'), [])
  assert.equal(pref.load(ws).items.length, 0)
})

test('R4-5b 「别吵」这种当下的抱怨不落盘（没有持续语境）', () => {
  const ws = tmp()
  assert.deepEqual(say(ws, '别吵'), [])
})

/* ---------------- 4. 三类行为消费者 ---------------- */

test('R4-6 少追问：question 作用面的策略真的变（对话侧）', () => {
  const ws = tmp()
  const got = say(ws, '以后别老追问我')
  assert.equal(got.length, 1)
  assert.equal(got[0].scope, 'question')
  const less = pref.allows(ws, 'question', Date.now(), { scene: 'any' })
  assert.equal(less.level, 'less')
  /* 作用面隔离：追问的偏好不许把提醒也关掉 */
  assert.equal(pref.allows(ws, 'nudge', Date.now(), { scene: 'any' }).level, 'normal')
  /* 真实消费者在 assistant 入口：读 question 作用面并注入「这一轮别追问」 */
  const as = fs.readFileSync(path.join(__dirname, '../src/main/assistant/index.js'), 'utf8')
  assert.ok(as.includes("allows(ws, 'question'"), '聊天入口真的读 question')
  assert.ok(as.includes('不要在结尾再问一句'), '读到的结果进了这一轮的行为要求')
})

test('R4-7 少打招呼：问候闸真的挡住「欢迎回来 / 早安」', () => {
  const ws = tmp()
  assert.equal(watch.greetingGate(() => pref.allows(ws, 'greeting', Date.now(), { scene: 'any' })).skip, false)

  say(ws, '以后不用每次都跟我打招呼')
  const gate = watch.greetingGate(() => pref.allows(ws, 'greeting', Date.now(), { scene: 'any' }))
  assert.equal(gate.skip, true, '问候这条作用面真的收着')
  assert.equal(gate.level, 'less')

  /* 不影响其它作用面 */
  assert.equal(pref.allows(ws, 'nudge', Date.now(), { scene: 'any' }).level, 'normal')
})

test('R4-7b 招呼闸读不到偏好时不误伤（默认照常）', () => {
  assert.equal(watch.greetingGate(null).skip, false)
  assert.equal(watch.greetingGate(() => { throw new Error('x') }).skip, false)
})

test('R4-8 少提醒：真 stageRunner 的小屏自语真的收着，且活照做', async () => {
  const ws = tmp()
  const space = path.join(ws, 'her-space')
  fs.mkdirSync(space, { recursive: true })
  fs.writeFileSync(path.join(space, '旧稿.md'), '# 旧稿\n\n窗台上的灰。\n', 'utf8')
  const pj = projects.create({ wsDir: () => ws, now: () => T, log: () => { }, verifyArtifact: () => true })
  const said = []
  const logs = []
  let rnd = 0.1   /* 0.1 ≤ 0.3：基线不压制；偏好落盘后改 0.9：必压制（不靠概率赌测试） */
  const runner = stageRunner.create({
    cfgGet: () => ({ stageOn: true, stageVoiceOn: false }),
    rand: () => rnd,
    log: (m) => logs.push(String(m)),
    stage: { start () { }, done () { }, scene () { }, fileView () { }, appendText () { }, thinking () { }, line (t) { said.push(t) } },
    llm: { chatStreamAuto: async () => ({ content: '看了一下这份旧稿。' }), chatOnce: async () => '翻到以前写的一段。' },
    llmCfg: () => ({ baseUrl: 'x', apiKey: 'k', model: 'm' }),
    wsDir: () => ws,
    spaceDir: () => space,
    tastes: () => [],
    sharedBlock: () => '',
    say: async (t) => { said.push(t); return { speech: false, seq: 1 } },
    waitVoiceDone: async () => true,
    wasInterrupted: () => false,
    now: () => T,
    sleep: async () => { },
    pickScene: () => 'files',
    userBusy: () => false,
    roleId: () => 'A',
    activity,
    projects: () => pj,
    spark: { claim: () => ({ ok: true }), release: () => { }, readGates: () => ({}) }
  })

  /* 基线：没有偏好时，这一场会说至少一句 */
  await runner.runSession()
  assert.ok(said.length >= 1, '基线：她会自言自语')
  assert.equal(activity.current(ws).status, 'done')

  /* 说「安静一点」（工作场景，用真实时钟判定的场景由 sceneNow 决定；
     这里用 any 场景的写法，避免依赖跑测试的钟点） */
  say(ws, '以后一直安静一点')
  rnd = 0.9   /* 压制阈值为 0.3 —— 这一场必须被收住 */
  const s0 = said.length
  await runner.runSession()
  assert.ok(said.length - s0 <= 0, '要求安静之后，自语真的收着了：新增 ' + (said.length - s0) + ' 句')
  const a = activity.current(ws)
  assert.equal(a.status, 'done', '活还是照做（不是停工）')
})

/* ---------------- 5. 撤销与角色隔离 ---------------- */

test('R4-9 撤销：默认行为恢复，历史留着可追溯', () => {
  const ws = tmp()
  say(ws, '以后少提醒我一点')
  assert.equal(pref.allows(ws, 'nudge', Date.now(), { scene: 'any' }).level, 'less')
  const rev = say(ws, '算了，当我没说过')
  assert.equal(rev.length, 1)
  assert.equal(rev[0].action, 'reset')
  const now = pref.allows(ws, 'nudge', Date.now(), { scene: 'any' })
  assert.equal(now.level, 'normal', '恢复默认')
  assert.equal(now.mult, 1)
  /* 历史不删：仍能看出他改过又收回 */
  const items = pref.load(ws).items
  assert.equal(items.filter((x) => x.scope === 'nudge').length, 2)
  assert.ok(items[0].supersededBy, '被撤销的那条退位但留着')
})

test('R4-10 切角色：偏好与行为影响互相隔离', () => {
  const a = tmp()
  const b = tmp()
  say(a, '以后一直少提醒我')
  assert.equal(pref.allows(a, 'nudge', Date.now(), { scene: 'any' }).level, 'less')
  assert.equal(pref.allows(b, 'nudge', Date.now(), { scene: 'any' }).level, 'normal', '另一个角色不受影响')
  assert.equal(pref.load(b).items.length, 0)
})

test('R4-11 临时偏好过期：最近/这阵子的要求 60 天后自动失效', () => {
  const ws = tmp()
  const t0 = Date.now() - 61 * DAY
  say(ws, '最近少提醒我一点', t0)
  assert.equal(pref.allows(ws, 'nudge', t0 + 1000, { scene: 'any' }).level, 'less')
  assert.equal(pref.allows(ws, 'nudge', Date.now(), { scene: 'any' }).level, 'normal')
})

test('R4-11b 明确长期偏好不随 60 天静默过期，直到被明确替代', () => {
  const ws = tmp()
  const t0 = Date.now() - 61 * DAY
  say(ws, '以后一直少提醒我', t0)
  assert.equal(pref.allows(ws, 'nudge', t0 + 1000, { scene: 'any' }).level, 'less')
  assert.equal(pref.allows(ws, 'nudge', Date.now(), { scene: 'any' }).level, 'less')
  assert.equal(pref.load(ws).items[0].retention, 'until-superseded')
})

/* ---------------- 6. 接线：三个作用面各有真实消费者 ---------------- */

test('R4-12 消费者清点：nudge/proactive/question/greeting 各有落点', () => {
  const idx = fs.readFileSync(path.join(__dirname, '../src/main/companion/index.js'), 'utf8')
  const st = fs.readFileSync(path.join(__dirname, '../src/main/companion/stageRunner.js'), 'utf8')
  const as = fs.readFileSync(path.join(__dirname, '../src/main/assistant/index.js'), 'utf8')
  const wt = fs.readFileSync(path.join(__dirname, '../src/main/companion/watch.js'), 'utf8')
  assert.ok(idx.includes("allows(curWsDir, 'nudge'"), 'nudge → 闲聊/提醒间隔')
  assert.ok(idx.includes("prefGate") && idx.includes('pf.allows(curWsDir, scope'), 'greeting → watch 时间事件闸')
  assert.ok(st.includes("'proactive'"), 'proactive → 小屏自语')
  assert.ok(as.includes("allows(ws, 'question'"), 'question → 这一轮的追问策略')
  assert.ok(wt.includes('greetingGate(prefGate)'), 'watch 真的用了招呼闸')
})
