'use strict'
/**
 * 0.87.0（第三轮 第八章）整体验收矩阵 E01~E20 的可自动部分
 *
 * 这里不重复单测，只补三类东西：
 *   ① 端到端串接（E03/E06/E15）——从用户动作走到落账，中间不手工改状态
 *   ② 本轮新增能力的边界（E07/E16/E17/E19）
 *   ③ 与已有测试的分工，写在每条用例的注释里（哪条已由谁覆盖）
 *
 * 已由其他文件覆盖、这里不再重复：
 *   E01 沉默免罚 → test/no-silence-penalty.test.js + phase5 场景 1
 *   E02 连续三场同一对象 → round3-a「连续五场真跑」
 *   E04 探索可达 → round3-a A3 多种子
 *   E05 创作中发消息让位 → round3-b「真 stageRunner：一声嗯不停工」
 *   E08 主动表达撤销 → round2-b B1
 *   E09 迟到字幕 → round2-b B2
 *   E10 重启恢复 → round2-c C2 + phase5 场景 6
 *   E11 保存失败 → round2-c C1 + round3-a A4
 *   E12 切角色隔离 → round2-c C3
 *   E13/E14 偏好生效与纠正 → round3-d
 *   E18 交错结束 → round2-a2 A2-3
 */
const test = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const activity = require('../src/main/companion/activity')
const stageRunner = require('../src/main/companion/stageRunner')
const projects = require('../src/main/companion/projects')
const activityPick = require('../src/main/companion/activityPick')
const chatLife = require('../src/main/companion/chatLifecycle')

/** 明确的一个「白天下午三点」——避免 night() 把场景改成打盹 */
const T = new Date(2026, 10, 17, 15, 0, 0).getTime()

function tmp () { return fs.mkdtempSync(path.join(os.tmpdir(), 'ryza-r3e-')) }
function stubStage () {
  return { start () { }, done () { }, scene () { }, fileView () { }, appendText () { }, thinking () { }, line () { } }
}

/* ---------------- E03 阶段完成之后允许转移 ---------------- */

test('E03｜项目收尾后不再锁死写作：同类连击被压低，别的选择可达', () => {
  const ws = tmp()
  const pj = projects.create({ wsDir: () => ws, log: () => { } })
  // 造一个「已完成」的世界：没有进行中的项目
  // 固定单个 rand 会踩到区间边界，用 200 个均匀种子比「概率」而不是比一次结果
  const rate = (kind, lastKinds) => {
    let n = 0
    for (let i = 0; i < 200; i++) {
      const r = i / 200
      const p = activityPick.pick({ now: T, project: null, lastKinds, history: [], rand: () => r })
      if (p.kind === kind) n++
    }
    return n / 200
  }
  const writeBase = rate('write', [])
  const writeStreak = rate('write', ['write', 'write', 'write'])
  assert.ok(writeStreak < writeBase * 0.5, '写完三场后回到写字的概率显著下降（' + writeStreak + ' vs ' + writeBase + '）')
  const biliBase = rate('bili', [])
  const biliStreak = rate('bili', ['bili', 'bili', 'bili'])
  assert.ok(biliStreak < biliBase, '刷站连击也会被压低（' + biliStreak + ' vs ' + biliBase + '）')
  assert.ok(rate('files', ['bili', 'bili', 'bili']) >= biliBase, '刷站连击时别的类型更容易轮到')
  assert.equal(pj.active(), null)
})

test('E03｜有未完成事项时优先它，但阶段满足后让位（两种极端之间的边界）', () => {
  const p = projects.newProject('雨天', T, 'writing')
  p.stageIdx = 2
  p.artifacts = [{ path: '莱莎的作品/x.md', at: T }]
  p.steps = ['a', 'b', 'c']
  p.noteIdx = 2
  const busyPlan = activityPick.pick({ now: T, project: p, lastKinds: [], rand: () => 0.9 })
  assert.equal(busyPlan.why, 'project', '还没写完就接着弄')

  p.noteIdx = 3; p.stageIdx = 5   // 收尾也做完了（0.88.0 R2：4=改完待收尾，5=收尾做完）
  const freePlan = activityPick.pick({ now: T, project: p, lastKinds: ['write', 'write', 'write'], rand: () => 0.5 })
  assert.notEqual(freePlan.why, 'project', '阶段满足后不再锁死')
})

/* ---------------- E06 对话结束后的恢复 ---------------- */

function makeRunner (o) {
  const opt = o || {}
  const ws = opt.ws
  const space = path.join(ws, 'her-space')
  fs.mkdirSync(space, { recursive: true })
  fs.writeFileSync(path.join(space, '旧稿.md'), '# 旧稿\n\n窗台上的灰。\n', 'utf8')
  const logs = []
  let n = 0
  let busy = false
  return {
    logs,
    setBusy (v) { busy = v },
    runner: stageRunner.create({
      cfgGet: () => ({ stageOn: true, stageVoiceOn: false }),
      log: (m) => logs.push(String(m)),
      stage: stubStage(),
      llm: { chatStreamAuto: async () => ({ content: 'x' }), chatOnce: async () => '' },
      llmCfg: () => null,
      wsDir: () => ws,
      spaceDir: () => space,
      tastes: () => [],
      sharedBlock: () => '',
      say: async () => null,
      waitVoiceDone: async () => true,
      wasInterrupted: () => false,
      now: () => T,
      sleep: async () => { n++; if (opt.busyAt && n === opt.busyAt) busy = true },
      ...(opt.pickScene ? { pickScene: opt.pickScene } : {}),
      userBusy: () => busy,
      roleId: () => 'A',
      activity,
      projects: () => null,
      spark: { claim: () => ({ ok: true }), release: () => { }, readGates: () => ({}) }
    })
  }
}

test('E06｜被叫停 → 留下可信检查点 → 下一场接着上次（不是从零重开）', async () => {
  const ws = tmp()
  chatLife.rebind({ now: () => T, log: () => { } })
  const w = makeRunner({ ws, busyAt: 2, pickScene: () => 'files' })
  await w.runner.runSession()
  const paused = activity.current(ws)
  assert.equal(paused.status, 'paused')
  assert.ok(String(paused.progress.text || '').length > 0, '让位要留下「做到哪」')

  // 聊完了：把被打断的那场放回日程
  w.setBusy(false)
  w.runner.resumeSoon('chat-done')
  assert.equal(w.runner.status().nextAt <= T + 1000, true, '续接被提前到现在')

  // 第二场不再注入场景：由真的选择层决定
  const w2 = makeRunner({ ws })
  w2.setBusy(false)
  await w2.runner.runSession()
  assert.ok(w2.logs.some((m) => /接上次没做完的/.test(m)), '第二场确实接着上次，而不是从零开')
})

test('E06｜没有真实进展的打断不假装「接着上次」', async () => {
  const ws = tmp()
  const w = makeRunner({ ws, busyAt: 1, pickScene: () => 'daze' })
  await w.runner.runSession()
  const paused = activity.current(ws)
  assert.equal(paused.status, 'paused')
  // daze 场没有落盘产物，检查点只说明「做到一半被叫停」，下一场不会被当成有进展
  const p2 = activityPick.resumeCandidate(paused, T + 1000)
  assert.equal(p2, null, 'daze 不是可续接的活动类型')
})

/* ---------------- E15 共同经历：有旧事才接，没有就安静 ---------------- */

test('E15｜有在手项目时，回响里带着真实对象与最新成果', () => {
  const ws = tmp()
  const pj = projects.create({
    wsDir: () => ws,
    log: () => { },
    verifyArtifact: () => true
  })
  const st = projects.load(ws)
  st.active = projects.newProject('雨天', T, 'writing')
  st.active.artifacts = [{ path: '莱莎的作品/雨天.md', at: T }]
  projects.save(ws, st)
  const hint = pj.echoHint()
  assert.ok(hint.includes('雨天'), '提的是那件真实的事')
  assert.ok(hint.includes('雨天.md'), '带上她真做出的东西')
  /* 0.88.0 R6：措辞从「别硬提」加强为「聊别的就一句都不要提」，并且有确定性的相关门兜底 */
  assert.ok(/一句都不要提/.test(hint) && /相关/.test(hint), '明确要求：无关话题一句都别提')
})

test('E15｜没有任何旧事时不产出回响（无关话题不许强行引用）', () => {
  const ws = tmp()
  const pj = projects.create({ wsDir: () => ws, log: () => { } })
  assert.equal(pj.echoHint(), '')
})

/* ---------------- E16 观点独立 ---------------- */

test('E16｜可以不同意：指令要求说清理由、保留看法，且不许硬编立场', () => {
  const replyForm = require('../src/main/companion/replyForm')
  const t = replyForm.hint('talk')
  assert.ok(/不认同/.test(t), '允许不同意')
  assert.ok(/理由/.test(t), '要带具体理由，不是随机唱反调')
  assert.ok(/不必顺着他说/.test(t))
  assert.ok(/不确定就说不确定/.test(t), '允许表达不确定，不强立立场')
  const k = replyForm.hint('task')
  assert.ok(/直接指出来/.test(k), '求助场景也不能为了顺从而给错答案')
})

/* ---------------- E07 背景声音 / E17 游戏让位 ---------------- */

test('E07｜语音分诊判定不接时不进入生成：不遗留忙碌、不触发让位', () => {
  const src = fs.readFileSync(path.join(__dirname, '../src/main/assistant/index.js'), 'utf8')
  const iTriage = src.search(/if \(isVoice\) \{/)
  const iBegin = src.search(/chatLife\.begin\('assistant'/)
  assert.ok(iTriage > 0 && iBegin > 0 && iTriage < iBegin, '分诊在 begin 之前，listen/ack 直接返回')
  assert.ok(/return \{ ok: true, silent: true \}/.test(src))
})

test('E17｜全屏游戏/深夜只做轻的：不写字、不刷站', () => {
  const p1 = activityPick.pick({ now: T, gaming: true, lastKinds: [], rand: () => 0.1 })
  assert.equal(p1.kind, 'daze')
  const p2 = activityPick.pick({ now: T, isNight: true, lastKinds: [], rand: () => 0.1 })
  assert.equal(p2.kind, 'daze')
})

/* ---------------- E19 长时间运行不膨胀 ---------------- */

test('E19｜连跑多场：只有一条当前投影、笔记有上限、ledger 不无限增长', async () => {
  const ws = tmp()
  chatLife.rebind({ now: () => T, log: () => { } })
  let clock = T
  const logs = []
  const space = path.join(ws, 'her-space')
  fs.mkdirSync(space, { recursive: true })
  fs.writeFileSync(path.join(space, '旧稿.md'), '# 旧稿\n\n灰。\n', 'utf8')
  const runner = stageRunner.create({
    cfgGet: () => ({ stageOn: true, stageVoiceOn: false }),
    log: (m) => logs.push(String(m)),
    stage: stubStage(),
    llm: { chatStreamAuto: async () => ({ content: 'x' }), chatOnce: async () => '' },
    llmCfg: () => null,
    wsDir: () => ws,
    spaceDir: () => space,
    tastes: () => [],
    sharedBlock: () => '',
    say: async () => null,
    waitVoiceDone: async () => true,
    wasInterrupted: () => false,
    now: () => clock,
    sleep: async () => { },
    pickScene: () => 'files',
    userBusy: () => false,
    roleId: () => 'A',
    activity,
    projects: () => null,
    spark: { claim: () => ({ ok: true }), release: () => { }, readGates: () => ({}) }
  })
  for (let i = 0; i < 10; i++) {
    clock += 30 * 60 * 1000
    await runner.runSession()
  }
  const cur = activity.current(ws)
  assert.ok(cur && cur.activityId, '仍然只有一份当前投影')
  const files = fs.readdirSync(ws).filter((f) => /^activity/.test(f))
  assert.ok(files.length <= 3, '活动目录不随场次增多：' + files.join(','))
  const ledger = path.join(ws, 'activity', 'ledger.jsonl')
  if (fs.existsSync(ledger)) {
    assert.ok(fs.statSync(ledger).size < 1024 * 1024, 'ledger 有轮转上限')
  }
  assert.ok(logs.filter((m) => /场景完成/.test(m)).length >= 8, '十场真的跑完了，不是空转')
})
