'use strict'
/**
 * 0.88.0（第三轮返工 R2）真实历史下的活动变化与环境约束
 *
 * 旧实现两处已证实缺陷：
 *   ① 「近期兴趣」分支提前 return → 它后面的探索与重复抑制都失效
 *      （测试全用空历史，日常运行里根本走不到那两支）；
 *   ② 恢复分支在环境判断之前 → 「全屏游戏时接着上次写了一半的字」会被选中。
 * 这里用**真 stageRunner 跑完一项作品**，再拿它真实的 ledger 驱动选择。
 */
const test = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const activity = require('../src/main/companion/activity')
const projects = require('../src/main/companion/projects')
const stageRunner = require('../src/main/companion/stageRunner')
const activityPick = require('../src/main/companion/activityPick')
const projectWrite = require('../src/main/companion/projectWrite')

const T = new Date(2026, 10, 17, 15, 0, 0).getTime()
const DAY = 86400 * 1000

function tmp () { return fs.mkdtempSync(path.join(os.tmpdir(), 'ryza-r2-')) }
function stubStage () {
  return { start () { }, done () { }, scene () { }, fileView () { }, appendText () { }, thinking () { }, line () { } }
}

/** 真 stageRunner + 真 projects + 真 activity，模型按剧本返回 */
function makeWorld (o) {
  const opt = o || {}
  const ws = tmp()
  const space = path.join(ws, 'her-space')
  fs.mkdirSync(space, { recursive: true })
  let clock = T
  const pj = projects.create({
    wsDir: () => ws,
    now: () => clock,
    log: () => { },
    verifyArtifact: (sp, rel) => {
      const abs = path.join(String(sp || ''), String(rel || ''))
      try { const s = fs.statSync(abs); return s.isFile() && s.size > 0 } catch { return false }
    }
  })
  if (opt.seed !== false) {
    const st = projects.load(ws)
    st.active = projects.newProject(opt.theme || '雨天', clock, 'writing')
    projects.save(ws, st)
  }
  let nextText = ''
  const logs = []
  const runner = stageRunner.create({
    cfgGet: () => ({ stageOn: true, stageVoiceOn: false }),
    log: (m) => logs.push(String(m)),
    stage: stubStage(),
    llm: {
      chatStreamWriting: async ({ onDelta }) => { try { onDelta && onDelta(nextText) } catch { } return { content: nextText } },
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
    pickScene: () => 'write',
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
    now: () => clock,
    hist () { try { return activity.recent({ dir: ws, since: clock - 3 * DAY, limit: 80 }) } catch { return [] } },
    cur () { try { return activity.current(ws) } catch { return null } },
    active () { return projects.load(ws).active }
  }
}

/** 真跑完一项作品（plan→draft→reread→revise→close），返回世界 */
async function runOneProject () {
  const w = makeWorld()
  w.setText('想写窗台上的灰，不写大道理，就写一道手指划过的痕迹。')
  await w.runner.runSession()               // plan

  w.advance(30 * 60 * 1000)
  w.setText('窗台上的灰落了一层，我伸手划了一道，痕很浅。'.repeat(6))
  await w.runner.runSession()               // draft（真的建了文件）

  w.advance(30 * 60 * 1000)
  w.setText('发现一处想改的：「落了一层」太顺手了，想改成更具体的样子。')
  await w.runner.runSession()               // reread

  w.advance(30 * 60 * 1000)
  w.setText('窗台上积着一层薄灰，我伸手划了一道，痕很浅，灰被推到两边。'.repeat(4))
  await w.runner.runSession()               // revise

  w.advance(30 * 60 * 1000)
  w.setText('这篇写到我想要的样子了。\n【状态】完成\n【心情】轻了一点')
  await w.runner.runSession()               // close
  return w
}

/* ---------------- 1. 真 ledger 驱动 ---------------- */

test('R2-1 真跑完一项作品：ledger 里是真事件，项目进历史，之后不再「接项目」', async () => {
  const w = await runOneProject()
  const led = w.hist()
  assert.ok(led.length >= 4, 'ledger 里有真实事件（不是空历史）：' + led.length)
  const kinds = new Set(led.map((r) => String(r.kind || '')))
  assert.ok(kinds.has('write'), 'ledger 里能看出她真写过')

  const st = projects.load(w.ws)
  assert.ok(st.active === null || !st.active, '项目已收尾：active 清空')
  assert.ok(Array.isArray(st.done) && st.done.length === 1, '进了历史 1 件')

  /* 用真实 ledger 驱动下一场选择：不能在「已经收尾」之后还说要接着弄它 */
  const plan = activityPick.pick({
    now: w.now() + 1000,
    project: projects.load(w.ws).active,
    current: w.cur(),
    history: led,
    lastKinds: ['write', 'write', 'write'],
    rand: () => 0.99
  })
  assert.notEqual(plan.why, 'project', '收尾之后不再锁在这一件上')
  assert.notEqual(plan.label.indexOf('接着弄'), 0)
})

/* ---------------- 2. 连续三场同类：重复抑制生效 ---------------- */

test('R2-2 连续三场同类之后：环境权重里同类的份额被压到几乎为零', () => {
  const seen = { write: 0, files: 0, bili: 0, daze: 0 }
  for (let i = 0; i < 400; i++) {
    const p = activityPick.pick({ now: T, lastKinds: ['write', 'write', 'write'], history: [], rand: () => i / 400 })
    seen[p.kind]++
  }
  /* 连击三场后写字的权重被压到 5%，400 次里应该明显少于其它任一项 */
  assert.ok(seen.write < seen.bili, '写字不再是常态：write=' + seen.write + ' bili=' + seen.bili)
  assert.ok(seen.bili + seen.files + seen.daze > 0, '别的类型真的会被选中')
})

/* ---------------- 3. 有近期真实写作记录时：别的活动可达（多种子） ---------------- */

test('R2-3 有近期真实写作记录：探索/其它类型确实可达，不只是概率常量存在', async () => {
  const w = await runOneProject()
  const led = w.hist()
  /* 构造「最近真写过」的历史 + 连续两场写字 */
  const seen = new Set()
  const whys = new Set()
  for (let i = 0; i < 200; i++) {
    const plan = activityPick.pick({
      now: w.now() + 60 * 1000,
      project: null,
      current: null,
      history: led,
      lastKinds: ['write', 'write'],
      rand: () => i / 200
    })
    seen.add(plan.kind)
    whys.add(plan.why)
  }
  assert.ok(seen.size >= 3, '至少三种选择出现：' + Array.from(seen).join('/'))
  assert.ok(seen.has('bili') || seen.has('files'), '别的活动真的可达')
  assert.ok(whys.has('explore') || whys.has('env'), '走的是探索/环境分支，而不是被兴趣提前 return 挡死')
})

/* ---------------- 4. 具体事项未完成：延续成立 ---------------- */

test('R2-4 手头的事还没做完：先接着它（哪怕有别的兴趣）', () => {
  const p = projects.newProject('雨天', T, 'writing')
  p.stageIdx = 1
  p.artifacts = [{ path: 'x.md', at: T }]
  const plan = activityPick.pick({
    now: T,
    project: p,
    history: [{ kind: 'bili', depth: 'watched', status: 'done', at: T - 1000 }],
    lastKinds: ['bili'],
    rand: () => 0.9
  })
  assert.equal(plan.why, 'project')
  assert.equal(plan.kind, 'write')
})

test('R2-4b 改完还没收尾：这一场确定地去收尾（不靠骰子）', () => {
  const p = projects.newProject('雨天', T, 'writing')
  p.stageIdx = 4                     // 改完了
  p.artifacts = [{ path: 'x.md', at: T }]
  for (const r of [0, 0.3, 0.7, 0.99]) {
    const plan = activityPick.pick({ now: T, project: p, history: [], lastKinds: ['write'], rand: () => r })
    assert.equal(plan.why, 'project-close', '种子 ' + r + ' 也要去收尾')
  }
})

/* ---------------- 5. 环境硬约束：任何组合都绕不过去 ---------------- */

test('R2-5 游戏/深夜 × 暂停写作/项目/兴趣/新材料：全部只做轻的', () => {
  const pausedWrite = { status: 'paused', kind: 'write', progress: { text: '写到一半' }, updatedAt: T - 60 * 1000 }
  const activeProject = Object.assign(projects.newProject('雨天', T, 'writing'), { stageIdx: 2 })
  const history = [{ kind: 'write', depth: 'written', status: 'done', at: T - 1000 }]
  const newMaterial = [{ name: '新稿.md', mtime: T - 1000 }]

  const cases = []
  for (const isNight of [true, false]) {
    for (const gaming of [true, false]) {
      if (!isNight && !gaming) continue
      for (const current of [pausedWrite, null]) {
        for (const project of [activeProject, null]) {
          for (const hist of [history, []]) {
            for (const mat of [newMaterial, []]) {
              cases.push({ isNight, gaming, current, project, history: hist, newMaterialFiles: mat })
            }
          }
        }
      }
    }
  }
  assert.ok(cases.length >= 16, '组合数足够：' + cases.length)
  for (const c of cases) {
    for (const r of [0, 0.5, 0.99]) {
      const plan = activityPick.pick(Object.assign({ now: T, lastKinds: [], rand: () => r }, c))
      assert.equal(plan.kind, 'daze', '受限环境只能发呆（' + JSON.stringify({ night: c.isNight, gaming: c.gaming }) + '）')
      assert.ok(['night', 'gaming'].includes(plan.why))
    }
  }
})

/* ---------------- 6. 环境恢复后：原检查点还能继续 ---------------- */

test('R2-6 环境恢复后，暂停的写作仍能接着做（检查点没被当成放弃）', () => {
  const pausedWrite = { status: 'paused', kind: 'write', progress: { text: '写到一半' }, nextStep: '接着写', updatedAt: T - 60 * 1000 }
  /* 游戏期间：只发呆，但也没被标成放弃 */
  const gamingPlan = activityPick.pick({ now: T, gaming: true, current: pausedWrite, lastKinds: [], rand: () => 0.5 })
  assert.equal(gamingPlan.kind, 'daze')
  const ab = activityPick.shouldAbandon(pausedWrite, { now: T, history: [] })
  assert.equal(ab.abandon, false, '游戏期间不算搁置太久')

  /* 游戏结束：立刻接回同一件事 */
  const back = activityPick.pick({ now: T + 5 * 60 * 1000, gaming: false, isNight: false, current: pausedWrite, lastKinds: [], rand: () => 0.5 })
  assert.equal(back.why, 'resume')
  assert.equal(back.kind, 'write')
  assert.ok(back.resumeFrom, '带着检查点回去')
})

/* ---------------- 7. 新材料进入选择依据；没有新材料也有正常路径 ---------------- */

test('R2-7 有新材料 → 翻文件有具体由头；没有 → 不会硬编理由', () => {
  const withNew = activityPick.pick({
    now: T,
    newMaterialFiles: [{ name: 'a.md', mtime: T - 3600 * 1000 }, { name: 'b.md', mtime: T - 7200 * 1000 }],
    lastKinds: [],
    rand: () => 0.99
  })
  assert.equal(withNew.why, 'new-material')
  assert.equal(withNew.kind, 'files')

  const stale = activityPick.pick({
    now: T,
    newMaterialFiles: [{ name: 'old.md', mtime: T - 10 * DAY }],
    lastKinds: [],
    rand: () => 0.99
  })
  assert.notEqual(stale.why, 'new-material', '十天前的文件不算新材料')

  const none = activityPick.pick({ now: T, lastKinds: [], rand: () => 0.99 })
  assert.equal(none.why, 'env', '没有新材料时也有正常的一天（不是死路）')
})

/* ---------------- 8. 选择顺序：不只是概率常量 ---------------- */

test('R2-8 顺序明确：恢复 > 项目 > 收尾 > 新材料 > 探索 > 兴趣 > 环境', () => {
  const paused = { status: 'paused', kind: 'bili', progress: { text: '看到一半' }, updatedAt: T - 1000 }
  const p = Object.assign(projects.newProject('雨天', T, 'writing'), { stageIdx: 2 })
  /* 有可恢复的暂停活动 + 有项目：恢复赢（先接手上停的那件） */
  assert.equal(activityPick.pick({ now: T, current: paused, project: p, lastKinds: [], rand: () => 0 }).why, 'resume')
  /* 恢复被阶段满足锁住时：项目赢 */
  const done = Object.assign(projects.newProject('雨天', T, 'writing'), { stageIdx: 5 })
  const r2 = activityPick.pick({ now: T, current: Object.assign({}, paused, { kind: 'write' }), project: done, lastKinds: [], rand: () => 0.99 })
  assert.notEqual(r2.why, 'resume', '阶段满足的项目不再无限续')
  /* 没有项目时：新材料先于兴趣 */
  const r3 = activityPick.pick({
    now: T,
    newMaterialFiles: [{ name: 'n.md', mtime: T - 1000 }],
    history: [{ kind: 'bili', depth: 'watched', status: 'done', at: T - 1000 }],
    lastKinds: [],
    rand: () => 0.99
  })
  assert.equal(r3.why, 'new-material')
})
