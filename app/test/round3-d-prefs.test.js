'use strict'
/**
 * 0.87.0（第三轮 主线 D）共同经历与相处方式的积累
 *
 * D1 三类信息分开：用户事实（memory.cat=fact）/ 互动偏好（interactionPref）/
 *    共同经历（projects + echoHint + dayflow），各有来源、时间、适用范围
 * D2 明确反馈真的改行为：偏好 → 提取 → 有限范围的倍率 → 后续场景生效 → 可纠正
 * D3 旧事由情境唤起：沿用 echoHint/dayflow（本轮不改，避免两套检索）
 * D4 她保留自己的兴趣：由 projects 保证（她的事不围着用户转）
 */
const test = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const pref = require('../src/main/companion/interactionPref')
const activity = require('../src/main/companion/activity')
const stageRunner = require('../src/main/companion/stageRunner')

const T = 1_700_000_000_000
const DAY = 86400 * 1000

function tmp () { return fs.mkdtempSync(path.join(os.tmpdir(), 'ryza-r3d-')) }

/* ---------------- D1 提取：只认明确的祈使 + 持续语境 ---------------- */

test('D1｜明确的相处要求能被提取，当场的抱怨不会被当成长期偏好', () => {
  const a = pref.extract('以后我工作的时候，这类提醒少一点')
  assert.equal(a.length, 1)
  assert.equal(a[0].scope, 'nudge')
  assert.equal(a[0].action, 'less')

  const b = pref.extract('最近别老追问我了')
  assert.equal(b.length, 1)
  assert.equal(b[0].scope, 'question')

  assert.equal(pref.extract('别吵').length, 0, '短促的当场话不是偏好')
  assert.equal(pref.extract('这个视频挺好笑的').length, 0, '没有祈使就不猜')
  assert.equal(pref.extract('').length, 0)
})

test('D1｜三类信息不混：偏好只落在 interaction-prefs.json，不写进用户事实', () => {
  const ws = tmp()
  pref.apply(ws, { scope: 'nudge', action: 'less', label: '提醒：少提醒', evidence: 'x' }, { now: T })
  const f = path.join(ws, pref.FILE)
  assert.ok(fs.existsSync(f), '偏好有自己的文件')
  const j = JSON.parse(fs.readFileSync(f, 'utf8'))
  assert.equal(j.items.length, 1)
  assert.equal(j.items[0].scope, 'nudge')
  assert.ok(j.items[0].at === T, '带时间')
  assert.ok(j.items[0].evidence, '带原话（来源可追溯）')
})

/* ---------------- D2 生效与纠正 ---------------- */

test('D2｜less 真的拉长间隔、more 缩短；过期自动失效', () => {
  const ws = tmp()
  pref.apply(ws, { scope: 'nudge', action: 'less', label: '少提醒' }, { now: T })
  let r = pref.allows(ws, 'nudge', T + 1000)
  assert.equal(r.level, 'less')
  assert.ok(r.mult > 1, '间隔被拉长')

  pref.apply(ws, { scope: 'nudge', action: 'more', label: '多提醒' }, { now: T + 2000 })
  r = pref.allows(ws, 'nudge', T + 3000)
  assert.equal(r.level, 'more')
  assert.ok(r.mult < 1, '间隔被缩短')

  // 60 天后失效——偏好不是永久判决
  const st = pref.load(ws)
  for (const x of st.items) x.at = T - 61 * DAY
  pref.save(ws, st)
  r = pref.allows(ws, 'nudge', T)
  assert.equal(r.level, 'normal')
})

test('D2｜纠正旧偏好：旧的退位但保留变更来源（谁改了谁）', () => {
  const ws = tmp()
  const a = pref.apply(ws, { scope: 'proactive', action: 'less', label: '安静一点' }, { now: T })
  const b = pref.apply(ws, { scope: 'proactive', action: 'more', label: '多说一点' }, { now: T + 1000 })
  assert.ok(b.superseded && b.superseded.id === a.added.id, '旧条目被标为退位')
  const st = pref.load(ws)
  const old = st.items.find((x) => x.id === a.added.id)
  assert.equal(old.supersededBy, b.added.id)
  assert.ok(old.supersededAt > 0)
  assert.equal(pref.allows(ws, 'proactive', T + 2000).level, 'more', '新偏好生效')
  assert.equal(pref.summary(ws, T + 2000).length, 1, '生效的只有一条')
})

test('D2｜作用面隔离：要求「少追问」不会连带把提醒也关掉', () => {
  const ws = tmp()
  pref.apply(ws, { scope: 'question', action: 'less', label: '少追问' }, { now: T })
  assert.equal(pref.allows(ws, 'question', T).level, 'less')
  assert.equal(pref.allows(ws, 'nudge', T).level, 'normal', '别的面不受影响')
  assert.equal(pref.allows(ws, 'proactive', T).level, 'normal')
})

/* ---------------- D2 行为证据：她真的少说了 ---------------- */

function stubStage () {
  return { start () { }, done () { }, scene () { }, fileView () { }, appendText () { }, thinking () { }, line () { } }
}

function runWorld (o) {
  const opt = o || {}
  const ws = opt.ws || tmp()
  const space = path.join(ws, 'her-space')
  fs.mkdirSync(space, { recursive: true })
  // files 场才有自语（write 场是闷头写，不说话）
  fs.writeFileSync(path.join(space, '旧稿.md'), '# 旧稿\n\n窗台上的灰。\n', 'utf8')
  const said = []
  const logs = []
  const runner = stageRunner.create({
    cfgGet: () => ({ stageOn: true, stageVoiceOn: false }),
    log: (m) => logs.push(String(m)),
    stage: stubStage(),
    llm: {
      chatStreamAuto: async () => ({ content: '今天桌上有一层薄灰。' }),
      chatOnce: async () => '嗯，有点意思。'
    },
    llmCfg: () => ({ baseUrl: 'http://127.0.0.1:1/v1', apiKey: 'k', model: 'm' }),
    wsDir: () => ws,
    spaceDir: () => space,
    tastes: () => [],
    sharedBlock: () => '',
    say: async (t) => { said.push(String(t)); return { speech: false } },
    waitVoiceDone: async () => true,
    wasInterrupted: () => false,
    now: () => T,
    sleep: async () => { },
    pickScene: () => 'files',
    userBusy: () => false,
    roleId: () => 'A',
    activity,
    projects: () => null,
    spark: { claim: () => ({ ok: true }), release: () => { }, readGates: () => ({}) }
  })
  return { ws, space, runner, said, logs }
}

test('D2｜真 stageRunner：他说「安静一点」之后，她的小屏自语真的收着（活照做）', async () => {
  const oldRandom = Math.random
  try {
    // 让「收着」这条分支确定命中（0.99 > 0.3）
    Math.random = () => 0.99
    const base = runWorld()
    await base.runner.runSession()
    assert.equal(base.said.length, 1, '没有偏好时她会照常自语（对照组）')

    const ws = tmp()
    // 用真实现在：allows() 默认按当前时刻判过期，传 T（2023）会被 60 天 TTL 判失效
    pref.apply(ws, { scope: 'proactive', action: 'less', label: '安静一点' }, { source: 'test' })
    const quiet = runWorld({ ws })
    await quiet.runner.runSession()
    assert.equal(quiet.said.length, 0, '要求安静后不再自语')
    assert.ok(quiet.logs.some((m) => /他要求安静一点/.test(m)), '收着要有留痕，不是静默丢失')
    const cur = activity.current(ws)
    assert.ok(cur && cur.status === 'done', '活照做完了——少说话不等于停工')
  } finally { Math.random = oldRandom }
})

test('D2｜接线：assistant 提取 → 落盘；chatter 读倍率', () => {
  const as = fs.readFileSync(path.join(__dirname, '../src/main/assistant/index.js'), 'utf8')
  assert.ok(/const storedPrefs = pref\.load\(ws\)/.test(as) && /pref\.extract\(t, \{ items: storedPrefs\.items/.test(as), '聊天入口读取带回执的现有条目后提取偏好，纠正不能丢前文')
  assert.ok(/pref\.apply\(ws, it, \{ source: 'chat'/.test(as))
  const ch = fs.readFileSync(path.join(__dirname, '../src/main/companion/chatter.js'), 'utf8')
  assert.ok(/prefMult/.test(ch) && /const factor = moodFactor \* pref/.test(ch), '闲聊间隔乘上偏好倍率')
  const idx = fs.readFileSync(path.join(__dirname, '../src/main/companion/index.js'), 'utf8')
  assert.ok(idx.includes("allows(curWsDir, 'nudge', Date.now(), { scene }).mult"), '宿主把 nudge 倍率接进 chatter（带场景）')
  assert.ok(/wsNow: \(\) => curWsDir/.test(idx), '宿主导出当前工作区给其他链写偏好')
})
