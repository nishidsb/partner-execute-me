'use strict'
/**
 * 0.87.0（第三轮 主线 A）持续的个人生活
 *
 * A1 具体事项：subject.snapshot 是「她在做哪一件具体的事」的唯一描述层
 * A2 可解释变化：projectWrite 的五步（plan→draft→reread→revise→close）每步都有真实产物
 * A3 延续与变化：activityPick 在有未满足事项时接它，满足后允许转移（探索可达）
 * A4 时间/失败：写盘失败不登记成果、不推进阶段
 *
 * 这里的「集成」一律用**真 stageRunner + 真 projects + 真 fs**，
 * 只在模型、时钟、目录上做替换（任务书「测试质量要求」）。
 */
const test = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const activity = require('../src/main/companion/activity')
const projects = require('../src/main/companion/projects')
const stageRunner = require('../src/main/companion/stageRunner')
const subject = require('../src/main/companion/subject')
const projectWrite = require('../src/main/companion/projectWrite')
const activityPick = require('../src/main/companion/activityPick')

const T = 1_700_000_000_000
const DAY = 86400 * 1000

function tmp () { return fs.mkdtempSync(path.join(os.tmpdir(), 'ryza-r3a-')) }
function stubStage () {
  return { start () { }, done () { }, scene () { }, fileView () { }, appendText () { }, thinking () { }, line () { } }
}

/** 建一个隔离工作区 + 一个进行中的写作项目 */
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
  let nextText = ''
  const runner = stageRunner.create({
    cfgGet: () => ({ stageOn: true, stageVoiceOn: false }),
    log: (m) => logs.push(String(m)),
    stage: stubStage(),
    llm: {
      chatStreamWriting: async ({ onDelta }) => {
        try { onDelta && onDelta(nextText) } catch { }
        return { content: nextText }
      },
      chatOnce: async () => ''
    },
    llmCfg: () => ({ baseUrl: 'http://127.0.0.1:1/v1', apiKey: 'k', model: 'm' }),
    wsDir: () => ws,
    spaceDir: () => space,
    tastes: () => [],
    sharedBlock: () => '',
    say: async () => null,
    waitVoiceDone: async () => true,
    wasInterrupted: () => false,
    now: () => clock,
    sleep: async () => { },
    pickScene: () => opt.scene || 'write',
    userBusy: () => false,
    roleId: () => 'A',
    activity,
    projects: () => pj,
    spark: { claim: () => ({ ok: true }), release: () => { }, readGates: () => ({}) }
  })
  return {
    ws, space, pj, runner, logs,
    setText (t) { nextText = t },
    advance (ms) { clock += ms },
    cur () { try { return activity.current(ws) } catch { return null } }
  }
}

/* ---------------- A1 描述层：具体对象，而不是「在写字」 ---------------- */

test('A1｜有项目时 subject 说得出对象/阶段/产物，没项目退回活动且不编', () => {
  const p = projects.newProject('雨天', T, 'writing')
  const snap = subject.snapshot({ project: p, now: T })
  assert.equal(snap.empty, false)
  assert.ok(snap.title.includes('雨天'), '对象是那个具体主题，不是「写字」')
  assert.equal(snap.kind, 'write')
  assert.equal(snap.step.total, 3)
  assert.equal(snap.step.index, 0)
  assert.equal(snap.stageSatisfied, false)
  assert.ok(subject.lineOf(snap).includes('«'.replace('«', '《')) || subject.lineOf(snap).includes('《'), '描述里带书名号的对象')

  const none = subject.snapshot({ project: null, activity: null, now: T })
  assert.equal(none.empty, true)
  assert.equal(none.title, '')
  assert.equal(subject.lineOf(none), '', '没有事实就不硬说一句「我在忙」')
})

test('A1｜同一对象跨场：noteIdx 推进后阶段跟着走', () => {
  const p = projects.newProject('雨天', T, 'writing')
  p.noteIdx = 2
  p.stageIdx = 5            // 0.88.0 R2：5 个写作动作走完才算阶段满足
  p.artifacts = [{ path: '莱莎的作品/雨天.md', at: T }]
  const snap = subject.snapshot({ project: p, now: T + 1000 })
  assert.equal(snap.step.index, 2)
  assert.equal(snap.stageSatisfied, true)
  assert.ok(snap.artifact && snap.artifact.path.includes('雨天'))
  assert.ok(subject.stageTitleOf(snap).includes('3/3'), '小屏标题带阶段进度')
})

test('A1｜文件名从标题来：标点被清掉、不合法字符不落盘', () => {
  const rel = projectWrite.fileRelOf({ title: '围绕「雨天/窗台:灰尘」写点东西' })
  assert.ok(rel.startsWith('莱莎的作品/'))
  assert.ok(!/[\\/:*?"<>|]/.test(path.basename(rel)), '文件名里没有 Windows 非法字符')
  assert.ok(rel.endsWith('.md'))
})

/* ---------------- A2 每一步都有真实变化 ---------------- */

test('A2｜五步定序是确定性的：plan→draft→reread→revise→close', () => {
  const p = projects.newProject('雨天', T, 'writing')
  const seq = []
  p.stageIdx = 0; p.artifacts = []
  seq.push(projectWrite.stageOf(p))
  p.stageIdx = 1
  seq.push(projectWrite.stageOf(p))
  p.stageIdx = 2; p.artifacts = [{ path: '莱莎的作品/雨天.md', at: T }]
  seq.push(projectWrite.stageOf(p))
  p.stageIdx = 3
  seq.push(projectWrite.stageOf(p))
  p.stageIdx = 4
  seq.push(projectWrite.stageOf(p))
  assert.deepEqual(seq, ['plan', 'draft', 'reread', 'revise', 'close'])
})

test('A2｜提示词因阶段而不同：重读要找一处并引用原文，改稿要输出完整正文', () => {
  const p = projects.newProject('雨天', T, 'writing')
  const draft = projectWrite.buildPrompt({ project: p, stage: 'draft', prevBody: '', extras: {} })
  assert.ok(/动笔写真东西/.test(draft))
  assert.ok(/第一次动笔/.test(draft))
  const reread = projectWrite.buildPrompt({ project: p, stage: 'reread', prevBody: '窗台上落了灰。', extras: {} })
  assert.ok(/重读/.test(reread))
  assert.ok(/引用原文/.test(reread))
  assert.ok(/不要整篇重写/.test(reread))
  const revise = projectWrite.buildPrompt({ project: p, stage: 'revise', prevBody: '窗台上落了灰。', extras: {}, found: '「落了灰」太顺手' })
  assert.ok(/完整正文/.test(revise), '改稿必须输出完整正文，否则无法覆盖成「修改」')
  assert.ok(/太顺手/.test(revise), '把上一次的发现带进这一场')
})

test('A2｜连续五场真跑：同一对象 plan→draft→reread→revise→close，文件真的被改写', async () => {
  const w = makeWorld()
  const rel = projectWrite.fileRelOf(w.pj.active())
  const abs = path.join(w.space, rel)

  // ① plan：不给文件，只给方向
  w.setText('我想写窗台上的灰，不写大道理，就写一道手指划过的痕迹。')
  await w.runner.runSession()
  assert.equal(fs.existsSync(abs), false, '定方向那场不该凭空造出文件')
  assert.equal(w.pj.active().stageIdx, 1)
  assert.ok(w.pj.active().notes.length === 1, '方向落进了项目 notes')
  assert.ok(w.cur() && w.cur().status === 'paused', '项目方向场只是进度，不是整个项目完成')
  assert.ok(String(w.cur().subject || '').includes('雨天'), '活动投影带具体对象')

  // ② draft：文件出现，含正文
  w.advance(30 * 60 * 1000)
  const draftText = '窗台上落了一层灰，我用手指划了一道，露出一道干净的线。'
  w.setText(draftText)
  await w.runner.runSession()
  assert.ok(fs.existsSync(abs), '初稿真的落盘了')
  assert.ok(fs.readFileSync(abs, 'utf8').includes('划了一道'))
  assert.equal(w.pj.active().artifacts.length, 1, '真实产物记进项目')
  assert.equal(w.pj.active().stageIdx, 2)

  // ③ reread：只读，不改文件；发现记进 notes
  w.advance(30 * 60 * 1000)
  const before = fs.readFileSync(abs, 'utf8')
  w.setText('「落了一层灰」太顺手了，想改成更具体的样子。')
  await w.runner.runSession()
  assert.equal(fs.readFileSync(abs, 'utf8'), before, '重读那场不许改稿')
  assert.ok(w.pj.active().notes.some((n) => /发现一处想改的/.test(n)), '发现要留痕，下一场才接得上')

  // ④ revise：文件真的被改写（旧句不在、新句在），旧版留 .prev
  w.advance(30 * 60 * 1000)
  w.setText('窗台上积了薄薄一层灰，像谁忘了擦的黑板。我用手指划了一道，露出底下的木色。')
  await w.runner.runSession()
  const after = fs.readFileSync(abs, 'utf8')
  assert.notEqual(after, before, '改稿必须产生真实差异')
  assert.ok(after.includes('像谁忘了擦的黑板'), '新内容在文件里')
  assert.ok(!after.includes('落了一层灰，我用手指划了一道，露出一道干净的线'), '旧的那句已经被替换掉')
  assert.ok(fs.existsSync(abs + '.prev'), '旧版留了一份备份')

  // ⑤ close：她自己声明完成，硬闸校验过才收
  w.advance(30 * 60 * 1000)
  w.setText('这篇就到这，够了。\n【状态】完成')
  await w.runner.runSession()
  assert.equal(w.pj.active(), null, '项目被收进 done')
  const done = w.pj.status().doneCount
  assert.equal(done, 1)
  assert.ok(w.cur() && w.cur().status === 'done')
  assert.equal(w.pj.status().active, null)
})

/* ---------------- A4 失败与恢复 ---------------- */

test('A4｜作品文件写不进去：不登记成果、不推进阶段、活动记 paused(save-failed)', async () => {
  const w = makeWorld()
  const rel = projectWrite.fileRelOf(w.pj.active())
  const abs = path.join(w.space, rel)
  fs.mkdirSync(path.dirname(abs), { recursive: true })
  // 用同名目录挡住写入（Windows 上 writeFileSync 到目录 = EISDIR/EACCES）
  fs.mkdirSync(abs, { recursive: true })
  w.setText('窗台上落了一层灰。')
  // 先推到 draft 阶段
  w.pj.reset()
  const st = projects.load(w.ws)
  st.active.stageIdx = 1
  projects.save(w.ws, st)
  await w.runner.runSession()
  const cur = w.cur()
  assert.ok(cur, '活动投影还在')
  assert.equal(cur.status, 'paused', '写不进去就不算做完')
  assert.equal(cur.pauseWhy, 'save-failed')
  assert.equal(w.pj.active().artifacts.length, 0, '没有真实文件就不许登记成果')
  assert.equal(w.pj.active().stageIdx, 1, '阶段不推进——她下次还从「动笔」开始')
})

test('A4｜作品文件被删：不当成在重读，退回动笔', async () => {
  const w = makeWorld()
  const st = projects.load(w.ws)
  st.active.stageIdx = 3
  st.active.artifacts = [{ path: projectWrite.fileRelOf(st.active), at: T }]
  projects.save(w.ws, st)
  w.setText('重新写一遍。')
  await w.runner.runSession()
  const abs = path.join(w.space, projectWrite.fileRelOf(w.pj.active() || st.active))
  assert.ok(fs.existsSync(abs), '文件不在时应重新写出来，而不是假装在读')
  assert.ok(w.logs.some((m) => /作品文件不在/.test(m)), '降级要留诊断')
})

/* ---------------- A3 选择：延续与变化都要可达 ---------------- */

test('A3｜手头有未写完的事：优先级压过泛泛的兴趣（不掷骰子）', () => {
  const p = projects.newProject('雨天', T, 'writing')
  p.noteIdx = 1
  const plan = activityPick.pick({
    now: T, project: p, history: [{ kind: 'bili', depth: 'watched', status: 'done', at: T - 60000 }],
    lastKinds: ['bili', 'bili'], rand: () => 0.9
  })
  assert.equal(plan.kind, 'write')
  assert.equal(plan.tier, 1)
  assert.equal(plan.why, 'project')
})

test('A3｜阶段满足后不再锁死：连击的同类被压低，探索路径真的可达（多种子）', () => {
  const p = projects.newProject('雨天', T, 'writing')
  p.noteIdx = 3            // 末步已过
  p.stageIdx = 5           // 收尾也做完了 → 阶段满足（0.88.0 R2 口径）
  p.steps = ['a', 'b', 'c']
  p.artifacts = [{ path: 'x.md', at: T }]
  // 用 200 个均匀种子扫一遍：单个固定值会正好落在某个区间里，样本不足会误判
  const kinds = new Set()
  for (let i = 0; i < 200; i++) {
    const r = activityPick.pick({
      now: T, project: p, history: [],
      lastKinds: ['write', 'write', 'write'],
      rand: () => i / 200
    })
    kinds.add(r.kind)
  }
  assert.ok(kinds.size >= 2, '至少出现两种选择（不是永远写同一类）')
  assert.ok(kinds.has('bili') || kinds.has('files'), '探索/其他类型确实可达')
  assert.ok(!kinds.has('write') || (kinds.size >= 3), '连击三场后写字不该还是常态')
})

/* ---------------- 接线：宿主真的把 projects 给了小屏 ---------------- */

test('A3｜接线：宿主把 projects 注入 stageRunner（否则又退回随笔模式）', () => {
  const src = fs.readFileSync(path.join(__dirname, '../src/main/companion/index.js'), 'utf8')
  assert.ok(/projects: \(\) => \{ try \{ return getProjects\(\) \} catch \{ return null \} \}/.test(src),
    'startStage 必须注入 projects')
  const runner = fs.readFileSync(path.join(__dirname, '../src/main/companion/stageRunner.js'), 'utf8')
  assert.ok(/sceneProjectWrite\(ctx, ap0\)/.test(runner), '写场按「有项目就推进项目」分派')
  assert.ok(/subject: ap0 \?/.test(runner), '活动投影带具体对象')
})
