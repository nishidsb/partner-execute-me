'use strict'
/**
 * 0.82.0 阶段 2 整合验收：输入 → 状态 → 输出 → 落账。
 *
 * 这里不打桩 activity（用真实现），只打桩「小屏幕窗口/模型/时间」，
 * 跑完一场真场景后去读投影和磁盘：进度回答宿主数字工作事实，
 * 原文保存在作品文件里，不升级成作者亲历。
 */
const test = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const stageRunner = require('../src/main/companion/stageRunner')
const activity = require('../src/main/companion/activity')

function tmpWs () { return fs.mkdtempSync(path.join(os.tmpdir(), 'ryza-stage-act-')) }

function stubStage () {
  const lines = []
  return {
    lines,
    start () { }, done () { }, thinking () { }, scene () { }, fileView () { },
    appendText () { }, line (t) { lines.push(t) }
  }
}

/** 一场 write 的写入内容由 llm 桩决定；这里固定一段可断言的正文 */
const WRITE_BODY = '今天忽然想起小时候那个下午，蝉声大得像要把屋顶掀开。'

function deps (ws, opts) {
  const o = opts || {}
  const st = stubStage()
  const calls = []
  const r = stageRunner.create({
    cfgGet: () => ({ stageOn: true, stageVoiceOn: false }),
    log: () => { },
    stage: st,
    llm: {
      chatStreamWriting: async (a) => { calls.push(a); return { content: WRITE_BODY } },
      chatOnce: async (a) => { calls.push(a); return '自言自语一句' }
    },
    llmCfg: () => ({ baseUrl: 'http://stub', apiKey: 'k', model: 'm', replyLang: 'zh' }),
    wsDir: () => ws,
    roleId: () => 'r',
    spaceDir: () => path.join(ws, 'her-space'),
    sharedBlock: () => '',
    tastes: () => [],
    say: async () => null,
    waitVoiceDone: async () => true,
    now: () => o.now || 1_700_000_000_000,
    sleep: async () => { },
    pickScene: () => o.scene || 'write',
    activity,
    spark: { claim: () => ({ ok: true }), release: () => { } },
    fetchImpl: o.fetchImpl
  })
  return { runner: r, calls, stage: st }
}

test('小屏写作落投影：进度给数字工作事实，正文保留于真实文件', async () => {
  const ws = tmpWs()
  fs.mkdirSync(path.join(ws, 'her-space'), { recursive: true })
  const d = deps(ws, { scene: 'write' })
  const before = activity.current(ws)
  assert.equal(before, null, '开跑前没有投影')
  await d.runner.runSession()
  const p = activity.current(ws)
  assert.ok(p, '跑完必须有投影')
  assert.equal(p.kind, 'write')
  assert.equal(p.status, 'paused'); assert.equal(p.pauseWhy,'work-unit-pending'); assert.equal(p.workPlan.targetChars,1000)
  assert.match(p.progress.text, /小屏幕手记/, '进度要落到具体文件: ' + p.progress.text)
  assert.match(p.progress.text, /保存|写入|写了/, '进度说明已发生的数字工作')
  assert.ok(p.artifactRef && p.artifactRef.path.endsWith('小屏幕手记.md'), '产物引用指向真文件')
  assert.ok(p.artifactRef.bytes > 0, '字节数来自真实 statSync: ' + JSON.stringify(p.artifactRef))
  // 文件真的在
  const onDisk = fs.readFileSync(p.artifactRef.path, 'utf8')
  assert.ok(onDisk.includes(WRITE_BODY))
  // 心事块能回答「刚写到哪」
  const block = activity.blockOf(p, { now: 1_700_000_000_000 })
  assert.match(block, /活动已暂停/)
  assert.match(block, /小屏幕手记/)
  assert.doesNotMatch(block.split('【作品话题材料')[0], /小时候|蝉声大得像/)
  assert.match(block, /document世界，不是作者现实经历/)
  assert.ok(block.includes(WRITE_BODY), '正文作为文档材料保留具体话题，而不是当前亲历')
})

test('刷 B 站只记「看过标题和简介」：不许在投影里冒充看完视频', async () => {
  const ws = tmpWs()
  // 桩掉网络：直接给一个热门列表
  const list = []
  for (let i = 0; i < 24; i++) list.push({ bvid: 'BV' + i, title: '视频标题' + i, owner: 'UP' + i, play: 1000 + i, desc: '简介' + i })
  // Runner captures fetch during construction. Inject before creating it: zero live network.
  const d = deps(ws, { scene: 'bili', fetchImpl: async () => ({ json: async () => ({ code: 0, data: { list } }) }) })
  await d.runner.runSession()
  const p = activity.current(ws)
  assert.equal(p.depth, 'listed', '只翻列表+看简介 = listed')
  const block = activity.blockOf(p, { now: 1_700_000_000_000 })
  assert.match(block, /标题和简介/)
  assert.ok(!/完整看过/.test(block), '不能标成完整看过')
})

test('续接：关机前的写作检查点仍进入提示，不冒充作者经历', async () => {
  const ws = tmpWs()
  fs.mkdirSync(path.join(ws, 'her-space'), { recursive: true })
  // 造一份「上次被关机打断」的投影
  const t0 = 1_700_000_000_000
  const p = activity.begin({ kind: 'write', reason: 'x', dir: ws, now: () => t0 })
  activity.step(p.activityId, { text: '写到「蝉声大得像要把屋顶掀开」', nextStep: '把那个下午写完', dir: ws, now: () => t0 + 1000 })
  activity.reconcile({ dir: ws, bootAt: t0 + 9000, now: () => t0 + 9000 })
  assert.equal(activity.current(ws).status, 'paused')

  const d = deps(ws, { scene: 'write', now: t0 + 10_000 })
  await d.runner.runSession()
  const prompt = String((d.calls.find((c) => c.messages) || {}).messages.map((m) => m.content).join('\n') || '')
  assert.match(prompt, /已保存的写作检查点，不是经历来源/, '续接检查点必须标明它不是作者经历')
  assert.match(prompt, /蝉声大得像要把屋顶掀开/, '要把上次停的地方带进去: ' + prompt.slice(0, 400))
  const current = activity.current(ws)
  assert.equal(current.activityId, p.activityId, '同一未完成活动继续，关机间隔不生成新活动')
  assert.equal(current.workedMs, 0, '离线时间不补记劳动')
})

test('场景异常 → 投影记 paused（不是 done）：没做完的事不许记成做完了', async () => {
  const ws = tmpWs()
  const st = stubStage()
  const r = stageRunner.create({
    cfgGet: () => ({ stageOn: true }),
    log: () => { },
    stage: Object.assign({}, st, { scene: () => { throw new Error('窗口炸了') } }),
    llm: null,
    llmCfg: () => null,
    wsDir: () => ws,
    spaceDir: () => path.join(ws, 'her-space'),
    say: async () => null,
    now: () => 1_700_000_000_000,
    sleep: async () => { },
    pickScene: () => 'write',
    activity,
    spark: { claim: () => ({ ok: true }), release: () => { } }
  })
  await r.runSession()
  const p = activity.current(ws)
  assert.equal(p.status, 'paused', '异常收场必须留成 paused: ' + JSON.stringify(p && p.status))
  assert.equal(p.pauseWhy, 'interrupted')
})
