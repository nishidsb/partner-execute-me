'use strict'
/**
 * 0.89.0（活人感与陪伴感进化任务书）round5 验收
 *
 * A1 项目阶段表按类型分化（写作/研究/整理/收集各有五阶段，整理类项目能真实推进）
 * A2 用户对成果的明确反馈 → 选题偏置 + 回味/退位
 * C2 主动表达价值层级 + 每日上限
 * D2 相关门收紧（过宽词移除，宁可关闭）
 * E  身体能力表、表达落地、不可能动作声称闸（含 stageRunner speak 真接线）
 *
 * 集成部分一律真 stageRunner + 真 projects + 真 fs，只换模型/时钟/目录。
 */
const test = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const projects = require('../src/main/companion/projects')
const stageRunner = require('../src/main/companion/stageRunner')
const projectWrite = require('../src/main/companion/projectWrite')
const activityPick = require('../src/main/companion/activityPick')
const subject = require('../src/main/companion/subject')
const workFeedback = require('../src/main/companion/workFeedback')
const expression = require('../src/main/companion/expression')
const bodyCap = require('../src/main/companion/bodyCap')

const T = 1_700_000_000_000

function tmp () { return fs.mkdtempSync(path.join(os.tmpdir(), 'ryza-r5-')) }
function stubStage () {
  return { start () { }, done () { }, scene () { }, fileView () { }, appendText () { }, thinking () { }, line () { } }
}

/** 与 round3-a 同构的隔离世界（真 fs；say/台词可捕获） */
function makeWorld (o) {
  const opt = o || {}
  const ws = opt.ws || tmp()
  const space = opt.space || path.join(ws, 'her-space')
  fs.mkdirSync(space, { recursive: true })
  let clock = opt.now || T
  const pj = projects.create({
    wsDir: () => ws,
    now: () => clock,
    log: () => { },
    verifyArtifact: (sp, rel) => {
      const abs = path.join(String(sp || ''), String(rel || ''))
      if (!abs.startsWith(String(sp || ''))) return false
      try { const s = fs.statSync(abs); return s.isFile() && s.size > 0 } catch { return false }
    }
  })
  if (opt.seed !== false) {
    const st = projects.load(ws)
    st.active = projects.newProject(opt.theme || '雨天', clock, opt.type || 'writing')
    projects.save(ws, st)
  }
  const logs = []
  const said = []
  const requests = []
  let nextText = ''
  let nextQuick = ''
  const runner = stageRunner.create({
    cfgGet: () => ({ stageOn: true, stageVoiceOn: false }),
    log: (m) => logs.push(String(m)),
    stage: stubStage(),
    llm: {
      chatStreamWriting: async (args) => {
        requests.push(args)
        const text = typeof nextText === 'function' ? nextText(args) : nextText
        try { args.onDelta && args.onDelta(text) } catch { }
        return { content: text }
      },
      chatOnce: async () => nextQuick
    },
    llmCfg: () => ({ baseUrl: 'http://127.0.0.1:1/v1', apiKey: 'k', model: 'm' }),
    wsDir: () => ws,
    spaceDir: () => space,
    tastes: () => [],
    sharedBlock: () => '',
    say: async (t) => { said.push(String(t || '')); return { speech: false } },
    waitVoiceDone: async () => true,
    wasInterrupted: () => false,
    now: () => clock,
    sleep: async () => { },
    pickScene: () => opt.scene || 'write',
    userBusy: () => false,
    roleId: () => 'A',
    activity: require('../src/main/companion/activity'),
    projects: () => pj,
    spark: { claim: () => ({ ok: true }), release: () => { }, readGates: () => ({}) }
  })
  return {
    ws, space, pj, runner, logs, said, requests,
    setText (t) { nextText = t },
    setQuick (t) { nextQuick = t },
    advance (ms) { clock += ms }
  }
}

/* ---------------- A1 阶段表按类型分化 ---------------- */

test('A1｜四种类型各有任务书点名的五阶段名，同一阶段键在不同类型下叫法不同', () => {
  assert.equal(projectWrite.labelOf({ type: 'writing' }, 'draft'), '动笔写初稿')
  assert.equal(projectWrite.labelOf({ type: 'research' }, 'plan'), '提出问题')
  assert.equal(projectWrite.labelOf({ type: 'research' }, 'draft'), '收集材料')
  assert.equal(projectWrite.labelOf({ type: 'research' }, 'close'), '记录结论')
  assert.equal(projectWrite.labelOf({ type: 'organize' }, 'plan'), '收集')
  assert.equal(projectWrite.labelOf({ type: 'organize' }, 'close'), '归档')
  assert.equal(projectWrite.labelOf({ type: 'collection' }, 'plan'), '发现')
  assert.equal(projectWrite.labelOf({ type: 'collection' }, 'close'), '展示')
  /* 引擎五键对所有类型同构（提交管线不变） */
  for (const t of ['writing', 'research', 'organize', 'collection']) {
    for (const k of projectWrite.STAGES) {
      assert.ok(projectWrite.labelOf({ type: t }, k), t + '/' + k + ' 有名字')
      assert.ok(projectWrite.nextHintOf({ type: t }, k), t + '/' + k + ' 有下一步')
    }
  }
  /* 未知类型兜底到写作表，永远有名字 */
  assert.equal(projectWrite.labelOf({ type: '??' }, 'draft'), '动笔写初稿')
})

test('A1｜产物目录按类型分开；提示词按类型不同且只许用真实文件名', () => {
  assert.match(projectWrite.fileRelOf({ type: 'writing', title: '雨天' }), /莱莎的作品/)
  assert.match(projectWrite.fileRelOf({ type: 'research', title: '量子' }), /莱莎的笔记/)
  assert.match(projectWrite.fileRelOf({ type: 'organize', title: '理一理' }), /莱莎的整理/)
  assert.match(projectWrite.fileRelOf({ type: 'collection', title: '宝贝' }), /莱莎的收藏/)

  const p = projects.newProject('理一理地盘', T, 'organize')
  const prompt = projectWrite.buildPrompt({
    project: p, stage: 'draft', prevBody: '', extras: { files: ['a.md（1KB）', 'b.txt（3KB）'] }
  })
  assert.ok(/清单/.test(prompt), '整理类的这一步叫归类清单')
  assert.ok(prompt.includes('a.md（1KB）') && prompt.includes('b.txt（3KB）'), '真实文件名进提示词')
  assert.ok(/一个都不许编|不许出现在清单里/.test(prompt), '不许编造磁盘上没有的东西')

  const rp = projects.newProject('量子纠错', T, 'research')
  const rPrompt = projectWrite.buildPrompt({ project: rp, stage: 'plan', prevBody: '', extras: {} })
  assert.ok(/提出问题|到底想知道什么/.test(rPrompt), '研究类第一场是提出问题')
  assert.ok(/不许编一个来源|查不到/.test(rPrompt), '查证铁律注入')
})

test('A1｜真实stageRunner系统约束保留研究、清单和补丁协议，不强制全写成散文', async () => {
  for (const [type, topic, expected] of [
    ['research', '研究一个问题', /提出问题/],
    ['organize', '整理真实文件', /摸清现状/],
    ['collection', '收集真实文件', /发现/]
  ]) {
    const w = makeWorld({ type, theme: topic })
    if (type !== 'research') fs.writeFileSync(path.join(w.space, '真实来源.md'), '这里只是用于组织或收藏的实际文件。')
    w.setText('先看看现状，再决定这件事现在能不能推进。')
    await w.runner.runSession()
    const req = w.requests[0]
    assert.ok(req, type + ' must reach the production writing request')
    assert.match(req.messages[1].content, expected, type + ' stage-specific task reaches the request')
    assert.doesNotMatch(req.messages[0].content, /地の文のみ|标题一律禁止|【】<>括号.{0,8}禁止/u,
      type + ' must not inherit the prose-only writing system contract')
    assert.match(req.messages[0].content, /本阶段任务提示中的结构/u)
  }

  const w = makeWorld({ type: 'writing', theme: '长稿改写' })
  const state = projects.load(w.ws)
  state.active.stageIdx = 3
  projects.save(w.ws, state)
  const file = path.join(w.space, projectWrite.fileRelOf(state.active))
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, '# 长稿改写\n\n' + '前面的原稿内容。\n'.repeat(180) + '需要替换的原句。\n' + '后面的原稿内容。\n'.repeat(180))
  w.setText('【找】需要替换的原句。\n【换】更准确的新句子。')
  await w.runner.runSession()
  const revise = w.requests[0]
  assert.match(revise.messages[1].content, /【找】/)
  assert.match(revise.messages[1].content, /【换】/)
  assert.doesNotMatch(revise.messages[0].content, /【】<>括号.{0,8}禁止/u,
    'the system message must not forbid the exact patch markers required by workfile')
  assert.match(revise.messages[0].content, /【找】\/【换】补丁标记/)
  const revised = fs.readFileSync(file, 'utf8')
  assert.ok(revised.includes('更准确的新句子。'), 'the stage request reaches the real local-writing commit path')
  assert.ok(!revised.includes('需要替换的原句。'), 'the requested marker format produces a verified patch')
})

test('A1｜整理类项目五场真跑：每场有真实产物或笔记变化，最后一场真实收尾', async () => {
  const w = makeWorld({ type: 'organize', theme: '理一理地盘' })
  /* 地盘里先放着两个真实文件（filesBlock 的事实来源） */
  fs.writeFileSync(path.join(w.space, 'a.md'), '# 手记\n窗台上落了灰。')
  fs.writeFileSync(path.join(w.space, 'b.txt'), '素材：作者 X 的两篇文章。')

  const steps = [
    '地盘里现在有两个文件，a.md 和 b.txt，全堆在根上，乱。',
    '清单：手记类——a.md；素材类——b.txt。分法依据：一个是我写的，一个是攒的资料。',
    '发现一处想改的：「手记类——a.md」（a.md 里其实也存着资料，归手记类不对）',
    '清单：手记类——（暂无）；资料类——a.md、b.txt。依据：两份都是攒的资料。',
    '这回理清楚了：两份都是资料类，以后再攒也归这里。【状态】完成'
  ]
  for (let i = 0; i < 5; i++) {
    // Normal fixture now supplies source-bound choices; all original five-stage
    // progression, byte-level classification and completion assertions remain.
    w.setText(i === 0 ? steps[i] : args => {
      const input = JSON.parse(args.messages[1].content.split('\n').find(s => s.startsWith('{"inputSha256"')))
      const meta = JSON.parse(args.messages[1].content.split('\n').findLast(s => s.startsWith('{"version":1,"inputSha256"')))
      return JSON.stringify({ ...meta, items: input.sources.map(s => ({ sourceId:s.sourceId, quote:s.quotedText,
        action:'group', category:i === 1 && s.path === 'a.md' ? '手记类' : '资料类',
        reason:'依据本次实际摘录的资料性质归类。' })), comparisons:[], status:i === 4 ? 'finished' : 'continue' })
    })
    await w.runner.runSession()
    const a = w.pj.active()
    if (i < 4) {
      assert.ok(a, '第 ' + (i + 1) + ' 场后项目还在进行')
      assert.equal(a.stageIdx, i + 1, 'stageIdx 逐步推进（以前整理类永远停在 0）')
    }
  }
  const done = projects.load(w.ws).done
  assert.equal(done.length, 1, '第 5 场真实收尾')
  assert.equal(done[0].type, 'organize')
  /* 产物是真实文件，且最后一场的修改真的进了字节 */
  const rel = projectWrite.fileRelOf({ type: 'organize', title: done[0].title })
  const abs = path.join(w.space, rel)
  assert.ok(fs.existsSync(abs), '清单真实落盘')
  const body = fs.readFileSync(abs, 'utf8')
  assert.ok(body.includes('资料类'), '清单内容是真的')
  assert.ok(!body.includes('手记类——a.md'), '复核改掉的说法真的被替换')
  /* notes 里有整理口径的汇报，不是写作口径 */
  const notesText = (done[0].notes || []).join('|')
  assert.ok(!notesText.includes('写了') || notesText.includes('清单'), '汇报口径按类型（不全是「写了 X 字初稿」）')
})

test('A1｜活动选择：整理/收集项目会被项目场接住（不再掉进永不推进的 files 场）', () => {
  const p = projects.newProject('理一理地盘', T, 'organize')
  p.stageIdx = 1
  const picked = activityPick.pick({
    now: T, project: p, history: [], lastKinds: [], rand: () => 0.9
  })
  assert.equal(picked.kind, 'write', 'organize 项目走项目场（会推进 stageIdx）')
  assert.equal(picked.why, 'project')
})

/* ---------------- A2 成果反馈 ---------------- */

test('A2｜确定性提取：只认「她的成果 + 明确评价」；批评先于喜欢判', () => {
  const titles = ['弄清楚「量子纠错」', '围绕「雨天」写点自己想写的']
  const liked = workFeedback.extract('你写的那篇《围绕「雨天」写点自己想写的》真不错', titles)
  assert.ok(liked && liked.kind === 'liked' && liked.title.includes('雨天'), '点名标题的喜欢被记下')
  const crit = workFeedback.extract('这篇不太行，别写这种了', titles)
  assert.ok(crit && crit.kind === 'criticized', '没点名标题但明确指向她成果的批评也被记下')
  const notLiked = workFeedback.extract('我不喜欢这个，你看呢', titles)
  assert.ok(!notLiked || notLiked.kind === 'criticized', '「不喜欢」不会因为含「喜欢」被记成喜欢')
  assert.equal(workFeedback.extract('我今天过得挺不错', titles), null, '说他自己的一天不是评价她的成果')
  assert.equal(workFeedback.extract('那部电影不喜欢', titles), null, '评价别人的作品不落账')
  assert.equal(workFeedback.extract('你写的代码呢', []), null, '没有明确评价词不落账')
})

test('A2｜反馈落账 → 选题偏置（被批评的类型权重真的下降）', () => {
  /* 权重直测：criticized 让该类型在池子里的占比下降 */
  const base = { writing: 0, other: 0 }
  const biasCount = { writing: 0, other: 0 }
  for (let i = 0; i < 500; i++) {
    const r = () => i / 500
    if (projects.pickType(r, '') === 'writing') base.writing++
    else base.other++
    if (projects.pickType(r, '', { criticized: { writing: 1 } }) === 'writing') biasCount.writing++
    else biasCount.other++
  }
  assert.ok(biasCount.writing < base.writing, '被批评类型的权重下降（' + base.writing + '→' + biasCount.writing + '）')

  /* typeBiasOf：从 done 反馈算偏置，30 天 TTL */
  const st = { active: null, done: [{ title: 'X', type: 'research', outcome: 'finished', feedback: { kind: 'criticized', at: T } }] }
  const b = projects.typeBiasOf(st, T + 1000)
  assert.equal(b.criticized.research, 1)
  const expired = projects.typeBiasOf(st, T + projects.FEEDBACK_TTL_MS + 1000)
  assert.equal(expired.criticized.research, undefined, '过期反馈不再影响选题')
})

test('A2｜create 实例：feedback 落账 + echoHint 回味/退位', () => {
  const ws = tmp()
  let clock = T
  const pj = projects.create({
    wsDir: () => ws, now: () => clock, log: () => { },
    verifyArtifact: () => true
  })
  /* 先真收尾一个项目（done[0]） */
  const st0 = projects.load(ws)
  st0.active = projects.newProject('雨天', clock, 'writing')
  projects.save(ws, st0)
  const rel = projectWrite.fileRelOf({ type: 'writing', title: st0.active.title })
  fs.mkdirSync(path.join(ws, 'her-space', '莱莎的作品'), { recursive: true })
  fs.writeFileSync(path.join(ws, 'her-space', rel), '正文')
  /* record 需要 spaceDir 校验产物——直接走底层 recordLifecycle 更稳： */
  const st = projects.load(ws)
  /* writing 收尾硬闸要求真实成果文件：先落盘 + 登记 artifact */
  fs.writeFileSync(path.join(ws, 'her-space', rel), '正文')
  st.active.artifacts = [{ path: rel, at: clock }]
  projects.save(ws, st)
  const pc = projects.parseClose('写完了。【状态】完成')
  const r = projects.recordLifecycle(st, pc.clean, pc, clock, {
    io: null, log: () => { },
    spaceDir: path.join(ws, 'her-space'),
    verify: () => true
  })
  projects.save(ws, r.state)
  assert.ok(projects.load(ws).done.length >= 1, '项目真的收尾了')

  /* 批评 → 退位：echoHint 不再主动提 */
  const fb1 = pj.feedback(projects.load(ws).done[0].title, 'criticized', { evidence: '不太行', now: clock })
  assert.ok(fb1.ok, '批评落账')
  assert.equal(pj.echoHint(), '', '被批评的成果退位（不主动提）')

  /* 换个说法再评价（覆盖） → 喜欢 → 回味带反馈来源 */
  const fb2 = pj.feedback(projects.load(ws).done[0].title, 'liked', { evidence: '其实写得真好', now: clock + 1000 })
  assert.ok(fb2.ok && fb2.kind === 'liked', '再评价覆盖旧反馈')
  const echo = pj.echoHint()
  assert.ok(echo.includes('喜欢'), '被喜欢的成果自然回味，来源是真实反馈')
  assert.ok(pj.lastFeedback() && pj.lastFeedback().kind === 'liked', 'lastFeedback 只读面')

  /* 无主反馈落到最近交付的成果；坏 kind 拒绝 */
  assert.equal(pj.feedback('', 'haha', {}).ok, false, '坏 kind 拒绝')
})

test('A2｜主聊天反馈标题索引包含最近完成作品，旧项目换成 active 后仍可落账', () => {
  const ws = tmp()
  const pj = projects.create({ wsDir: () => ws, now: () => T, log: () => {} })
  const state = projects.load(ws)
  state.done = [
    { title: '旧作品', type: 'writing', outcome: 'finished', finishedAt: T - 1000 },
    { title: '更旧作品', type: 'research', outcome: 'finished', finishedAt: T - 2000 },
    { title: '已放弃', type: 'writing', outcome: 'abandoned', finishedAt: T - 500 }
  ]
  state.active = projects.newProject('新项目', T, 'collection')
  projects.save(ws, state)
  assert.deepEqual(pj.recentTitles(4), [state.active.title, '旧作品', '更旧作品'])
  const feedback = workFeedback.extract('你写的旧作品真不错', pj.recentTitles(4))
  assert.deepEqual(feedback && { title: feedback.title, kind: feedback.kind }, { title: '旧作品', kind: 'liked' })
  assert.equal(pj.feedback(feedback.title, feedback.kind, { now: T }).ok, true)
  assert.equal(projects.load(ws).done.find((x) => x.title === '旧作品').feedback.kind, 'liked')
  const host = fs.readFileSync(path.join(__dirname, '../src/main/assistant/index.js'), 'utf8')
  assert.match(host, /recentTitles\(4\)/, '主聊天宿主把最近完成作品标题传给反馈提取器')
})

/* ---------------- C2 价值层级与每日上限 ---------------- */

test('C2｜due 按价值层级排：功能性/他等着的话在前，问候不挤掉成果分享', () => {
  const dir = tmp()
  const now = Date.now()
  expression.raise({ dir, id: 'greet', kind: 'back', sourceAt: now - 1000 })        // priority 1
  expression.raise({ dir, id: 'share', kind: 'activity-done', sourceAt: now })      // priority 2
  expression.raise({ dir, id: 'ask', kind: 'unanswered', sourceAt: now - 500 })     // priority 2（比 share 旧）
  const ids = expression.due({ dir, now, limit: 5 }).map((x) => x.id)
  assert.deepEqual(ids, ['share', 'ask', 'greet'], '优先级在前，同级按时间倒序')
})

test('C2｜真实活动完成不再受旧每日次数cap限制，候选仍可自然选择', () => {
  const dir = tmp()
  const now = Date.now()
  for (let i = 0; i < 5; i++) {
    expression.raise({ dir, id: 's' + i, kind: 'activity-done', sourceAt: now - 60e3 + i, ttlMs: 3600e3 })
    const c = expression.claim({ dir, id: 's' + i, by: 'desktop', now })
    assert.ok(c.ok)
    expression.settle({ dir, id: 's' + i, status: 'said', by: 'desktop', text: 'x' + i, now })
  }
  expression.raise({ dir, id: 'fresh', kind: 'activity-done', sourceAt: now, ttlMs: 3600e3 })
  const list = expression.due({ dir, now, kinds: ['activity-done'] })
  assert.deepEqual(list.map((x) => x.id), ['fresh'], '旧累计次数不阻断新完成材料')
  /* 台账里它还在 pending，没有丢账 */
  const it = expression.list({ dir }).find((x) => x.id === 'fresh')
  assert.ok(it && it.status === 'pending', '超限候选留在 pending（到期由 sweep 咽回去）')
})

/* ---------------- D2 相关门收紧 ---------------- */

test('D2｜过宽词移除：无关话题不再误中；核心相关话题与动词表仍可达', () => {
  const p = projects.newProject('量子纠错', T, 'research')
  const snap = subject.snapshot({ project: p, now: T })
  assert.equal(subject.relates('我今天写的报告交了', snap), false, '「写的」不再是万能命中')
  assert.equal(subject.relates('转发一篇文章给你看看', snap), false, '「文章」不再是万能命中')
  assert.equal(subject.relates('你那篇稿子写到哪了', snap), true, '核心相关话题可达')
  assert.equal(subject.relates('量子纠错那个弄明白了吗', snap), true, '标题词命中（同义词表的一部分）')
  assert.equal(subject.relates('今天午饭吃什么好', snap), false, '完全无关不注入')
  /* 确定性门不足时宁可关闭：GENERIC_ASK 命中但确实无标题词时，问「在干嘛」仍可达
     （那是问她自己 activity 的问题），纯无关陈述不可达 */
  assert.equal(subject.relates('在干嘛', snap), true)
})

/* ---------------- E 身体能力与表达落地 ---------------- */

test('E1｜能力表自检：所有动作词都是真实存在的动作；高频表达 ≥10 条', () => {
  const a = bodyCap.audit()
  assert.deepEqual(a.bad, [], '能力表里的动作词全部真实（' + JSON.stringify(a.bad) + '）')
  assert.ok(bodyCap.GROUNDS.length >= 10, '高频表达落地表 ≥10 条（现 ' + bodyCap.GROUNDS.length + '）')
  assert.ok(bodyCap.CAPABILITY.unsupported.length >= 5, '不支持的现实动作有明确清单')
})

test('E1｜表达落地：意图 → 身体可执行表达；认不出就宁可不做', () => {
  const g = bodyCap.ground('我有点上头，想一个人静静')
  assert.ok(g.ok && g.intent.includes('冷静'), 'E2 原例：出去冷静 → 落地为桌前安静')
  assert.ok(!/走|离开/.test(g.how.replace(/不离开/, '')), '落地说法不声称离开')
  for (const intent of ['我回来了', '我先走了拜拜', '你真棒', '安静一点', '对不起', '谢谢你', '困了先睡了', '你先忙']) {
    assert.ok(bodyCap.ground(intent).ok, '高频意图可达：' + intent)
  }
  assert.equal(bodyCap.ground('今天天气不错').ok, false, '认不出的意图不硬演')
})

test('E2｜不可能动作声称闸：纯函数判定 + stageRunner.speak 真接线', async () => {
  assert.equal(bodyCap.claimsImpossible('我出去走走，透透气'), '离开桌前')
  assert.equal(bodyCap.claimsImpossible('我去给你倒杯水'), '做饭烧水')
  assert.equal(bodyCap.claimsImpossible('我走到你身边坐下'), '坐到他身边')
  assert.equal(bodyCap.claimsImpossible('我抱住你'), '触碰他')
  assert.equal(bodyCap.claimsImpossible('窗台上落了灰，我用手指划了一道'), '', '正常台词不误伤')
  assert.equal(bodyCap.claimsImpossible('这件事我说出去了，心里松了点'), '', '比喻/转述不误伤')

  /* 真接线：真 stageRunner 的旁白出口把这种台词整句咽回去 */
  const w = makeWorld({ seed: false, scene: 'files' })
  fs.writeFileSync(path.join(w.space, 'a.md'), '正文一段。')
  w.setQuick('我出去走走，透透气。')
  await w.runner.runSession()
  assert.ok(w.logs.some((m) => /咽回去/.test(m)), '出口闸留痕')
  assert.ok(!w.said.some((t) => /出去走走/.test(t)), '这句没有说出口')

  /* 正常台词不受影响 */
  const w2 = makeWorld({ seed: false, scene: 'files' })
  fs.writeFileSync(path.join(w2.space, 'b.md'), '素材两段。')
  w2.setQuick('重读了一遍，这段开头的字有点歪。')
  await w2.runner.runSession()
  assert.ok(w2.said.some((t) => /重读了一遍/.test(t)), '正常台词照常出口')
})
