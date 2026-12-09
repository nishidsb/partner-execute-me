'use strict'
/**
 * 0.88.0（第三轮返工 R1）长作品与修改结果完整性
 *
 * 任务书点名的失败路径：改稿只给模型前 2400 字，却用它的输出整篇覆盖——
 * 超过窗口的后半部分会从文件里消失。这里每个用例都用**真 fs + 真 stageRunner
 * + 真 projects**，只在模型、目录和 IO 上做替换。
 */
const test = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const activity = require('../src/main/companion/activity')
const projects = require('../src/main/companion/projects')
const stageRunner = require('../src/main/companion/stageRunner')
const workfile = require('../src/main/companion/workfile')
const workCommit = require('../src/main/companion/workCommit')
const projectWrite = require('../src/main/companion/projectWrite')

const T = 1_700_000_000_000
function tmp () { return fs.mkdtempSync(path.join(os.tmpdir(), 'ryza-r1-')) }
function stubStage () {
  return { start () { }, done () { }, scene () { }, fileView () { }, appendText () { }, thinking () { }, line () { } }
}

/** 一篇 6000 字左右的真实长度作品：# 标题 + 30 段互不相同的段落 */
function longBody (marks) {
  const m = marks || {}
  const para = (i) => '第 ' + i + ' 段：' + '窗台上的灰落了一层又一层，手指划过去的时候能看见一条清楚的痕。'.repeat(8) + (m['p' + i] || '')
  const parts = []
  for (let i = 1; i <= 30; i++) parts.push(para(i))
  return '# 长稿\n\n' + parts.join('\n\n') + '\n'
}

function makeWorld (o) {
  const opt = o || {}
  const ws = tmp()
  const space = path.join(ws, 'her-space')
  fs.mkdirSync(space, { recursive: true })
  const clock = T
  const pj = projects.create({
    wsDir: () => ws,
    now: () => clock,
    log: () => { },
    verifyArtifact: (sp, rel) => {
      const abs = path.join(String(sp || ''), String(rel || ''))
      try { const s = fs.statSync(abs); return s.isFile() && s.size > 0 } catch { return false }
    }
  })
  const st = projects.load(ws)
  st.active = projects.newProject(opt.theme || '长稿', clock, 'writing')
  st.active.stageIdx = opt.stageIdx == null ? 3 : opt.stageIdx   // 默认停在 revise
  st.active.noteIdx = opt.noteIdx == null ? 3 : opt.noteIdx
  projects.save(ws, st)

  const logs = []
  let nextText = ''
  const runner = stageRunner.create({
    cfgGet: () => ({ stageOn: true, stageVoiceOn: false }),
    log: (m) => logs.push(String(m)),
    stage: stubStage(),
    llm: {
      chatStreamWriting: async ({ onDelta }) => {
        if (typeof opt.beforeReturn === 'function') await opt.beforeReturn()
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
    pickScene: () => 'write',
    userBusy: () => false,
    roleId: () => 'A',
    activity,
    projects: () => pj,
    workIo: opt.workIo,
    spark: { claim: () => ({ ok: true }), release: () => { }, readGates: () => ({}) }
  })
  const rel = projectWrite.fileRelOf(st.active)
  const abs = path.join(space, rel)
  return {
    ws, space, pj, runner, logs, rel, abs,
    setText (t) { nextText = t },
    write (body) { fs.mkdirSync(path.dirname(abs), { recursive: true }); fs.writeFileSync(abs, body, 'utf8') },
    read () { try { return fs.readFileSync(abs, 'utf8') } catch { return null } },
    cur () { try { return activity.current(ws) } catch { return null } },
    active () { return projects.load(ws).active }
  }
}

/** 真 fs 的读，但在某个环节注入故障（模拟磁盘满/备份失败），文件本身是真的 */
function faultyIo (failAt) {
  return {
    readFile: (p) => fs.readFileSync(p, 'utf8'),
    writeFile: (p, c) => { if (failAt === 'write') throw new Error('磁盘满'); fs.writeFileSync(p, c, 'utf8') },
    rename: (a, b) => { if (failAt === 'rename') throw new Error('改名失败'); fs.renameSync(a, b) },
    copyFile: (a, b) => { if (failAt === 'copy') throw new Error('备份失败'); fs.copyFileSync(a, b) },
    unlink: (p) => { try { fs.unlinkSync(p) } catch { } },
    mkdir: (p) => fs.mkdirSync(p, { recursive: true })
  }
}

/* ---------------- 1. 超长作品只改前段一句：后半逐字保留 ---------------- */

test('R1-1 6000 字作品只改前段一句：改动之外逐字不变，范围可核对', async () => {
  const w = makeWorld()
  const body = longBody({ p1: '这一句太顺手了。' })
  w.write(body)
  const tailBefore = body.slice(-3000)
  w.setText('【找】这一句太顺手了。\n【换】这一句写得太顺，换一个更具体的说法。')
  await w.runner.runSession()

  const after = w.read()
  assert.ok(after, '文件还在')
  assert.ok(!after.includes('这一句太顺手了。'), '被指出的那句确实改掉了')
  assert.ok(after.includes('这一句写得太顺'), '新句子进去了')
  assert.equal(after.slice(-3000), tailBefore, '后 3000 字逐字保留（旧版正是这一段会消失）')
  assert.equal(after.length - body.length,
    '这一句写得太顺，换一个更具体的说法。'.length - '这一句太顺手了。'.length,
    '长度差正好等于替换文本差')
  assert.equal(w.cur().status, 'paused', '局部改稿保存是项目进度，等待最终close')
})

/* ---------------- 2. 目标在末尾：能定位，不拿开头替代 ---------------- */

test('R1-2 要改的那句在作品末尾：定位正确，不是拿开头的内容顶替', async () => {
  const w = makeWorld()
  const body = longBody({ p30: '最后这一句我想换掉。' })
  w.write(body)
  w.setText('【找】最后这一句我想换掉。\n【换】最后这句我换了个说法。')
  await w.runner.runSession()

  const after = w.read()
  assert.ok(after.includes('最后这句我换了个说法。'), '末尾那句被改到了')
  assert.ok(!after.includes('最后这一句我想换掉。'))
  assert.equal(after.slice(0, 1500), body.slice(0, 1500), '前半段逐字保留')
})

/* ---------------- 3. 同一句出现多次：按位置改；歧义时停止 ---------------- */

test('R1-3 同一句出现两次：说了第几处就改那一处', async () => {
  const w = makeWorld()
  const body = longBody().replace('第 1 段：', '第 1 段：窗台上的灰落了一层。') + '\n窗台上的灰落了一层。\n'
  w.write(body)
  const before = w.read()
  w.setText('【找】窗台上的灰落了一层。\n【换】窗台上落着一层薄灰。\n【第】2')
  await w.runner.runSession()
  const after = w.read()
  assert.ok(after.includes('窗台上的灰落了一层。'), '第一处原样保留')
  assert.ok(after.includes('窗台上落着一层薄灰。'), '第二处被改')
  assert.equal(after.length - before.length, '窗台上落着一层薄灰。'.length - '窗台上的灰落了一层。'.length)
})

test('R1-3b 同一句出现两次却没说第几处：判歧义、不写盘、阶段不推进', async () => {
  const w = makeWorld()
  const body = longBody() + '\n窗台上的灰落了一层。\n窗台上的灰落了一层。\n'
  w.write(body)
  const before = w.read()
  const noteBefore = w.active().noteIdx
  w.setText('【找】窗台上的灰落了一层。\n【换】窗台上落着一层薄灰。')
  await w.runner.runSession()
  assert.equal(w.read(), before, '原稿一字未动')
  assert.equal(w.active().noteIdx, noteBefore, '阶段没有推进')
  assert.equal(w.cur().status, 'paused')
  assert.ok(w.logs.join('\n').includes('改稿定位失败'), '日志里有明确的失败原因')
})

/* ---------------- 4. 空输出 / 截断 / 格式错：原稿完整、阶段不推进 ---------------- */

test('R1-4 模型返回空：原稿完整，阶段不推进', async () => {
  const w = makeWorld()
  const body = longBody()
  w.write(body)
  w.setText('')
  await w.runner.runSession()
  assert.equal(w.read(), body)
  assert.equal(w.cur().status, 'paused')
})

test('R1-4b 短文整篇重写但输出被截断（不到原文一半）：拒绝落盘', async () => {
  const w = makeWorld({ stageIdx: 3, noteIdx: 3 })
  const body = '# 短稿\n\n' + '窗台上的灰落了一层又一层，手指划过去能看见清楚的痕。'.repeat(12) + '\n'
  w.write(body)
  assert.ok(body.length < workfile.FULL_REWRITE_MAX, '这篇确实在整篇重写范围内')
  w.setText('窗台上的灰落了一层。')
  await w.runner.runSession()
  assert.equal(w.read(), body, '被截断的输出不许覆盖全文')
  assert.ok(w.logs.join('\n').includes('改稿输出不合格（truncated）'))
})

test('R1-4c 长作品改稿输出成正文而非【找】/【换】：拒绝落盘', async () => {
  const w = makeWorld()
  const body = longBody()
  w.write(body)
  w.setText('改完了，我把全文重写了一遍：窗台上的灰……')
  await w.runner.runSession()
  assert.equal(w.read(), body)
  /* 0.88.1：日志从笼统的「不是【找】/【换】格式」改成精确原因（R8-1 要求可核对的拒绝理由） */
  assert.ok(w.logs.join('\n').includes('补丁不合格（patch-no-find）'))
})

/* ---------------- 5/6. 提交与备份故障：原稿完整、有可恢复的上一份 ---------------- */

test('R1-5 写临时文件就失败（磁盘满）：原稿完整、阶段不推进、无完成候选', async () => {
  const w = makeWorld({ workIo: faultyIo('write') })
  const body = longBody({ p5: '这一句要改掉。' })
  w.write(body)
  w.setText('【找】这一句要改掉。\n【换】这一句已经改过了。')
  await w.runner.runSession()
  assert.equal(w.read(), body, '真实文件没被碰过')
  const a = w.cur()
  assert.equal(a.status, 'paused')
  assert.equal(a.pauseWhy, 'save-failed')
  assert.equal(w.active().noteIdx, 3, '阶段没推进')
})

test('R1-5b 临时文件校验不通过：不提交、清理临时文件', () => {
  const body = '# 稿\n\n正文一。\n'
  const next = '# 稿\n\n正文二。\n'
  const io = workCommit.memoryIo({ '/w/a.md': body })
  /* 写进去的内容被「吞掉一个字符」——模拟写到一半 */
  io.writeFile = (p, c) => io.files.set(p, String(c).slice(0, -1))
  const r = workCommit.commit({ abs: '/w/a.md', before: body, next, io })
  assert.equal(r.ok, false)
  assert.equal(r.why, 'verify-failed')
  assert.equal(io.files.get('/w/a.md'), body, '主文件没动')
  assert.equal(io.files.has('/w/a.md.tmp-w'), false, '临时文件已清理')
})

test('R1-6 备份失败：明确失败，不静默覆盖', async () => {
  const w = makeWorld({ workIo: faultyIo('copy') })
  const body = longBody({ p5: '这一句要改掉。' })
  w.write(body)
  w.setText('【找】这一句要改掉。\n【换】这一句已经改过了。')
  await w.runner.runSession()
  assert.equal(w.read(), body, '备份没成功就绝不覆盖主文件')
  assert.equal(w.cur().pauseWhy, 'save-failed')
  assert.ok(w.logs.join('\n').includes('backup-failed'), '日志里有明确原因')
  assert.equal(fs.existsSync(w.abs + '.tmp-w'), false, '临时文件已清理')
})

test('R1-6b 生成期间他自己改了稿：检出冲突，他的改动不被覆盖', async () => {
  let w = null
  w = makeWorld({ beforeReturn: async () => { fs.appendFileSync(w.abs, '\n他刚补的一句。\n', 'utf8') } })
  const body = longBody({ p5: '这一句要改掉。' })
  w.write(body)
  w.setText('【找】这一句要改掉。\n【换】这一句已经改过了。')
  await w.runner.runSession()
  const after = w.read()
  assert.ok(after.includes('他刚补的一句。'), '他的新改动还在')
  assert.ok(!after.includes('窗台上积着一层灰'), '我的改稿没有盖上去')
  assert.ok(w.logs.join('\n').includes('conflict'), '日志写明冲突')
})

/* ---------------- 7. 重试幂等：不重复追加、不重复推进 ---------------- */

test('R1-7 同一段重试：文件里只有一份，不重复追加', async () => {
  const w = makeWorld({ stageIdx: 1, noteIdx: 1 })
  w.write('# 长稿\n\n第一段已经有了。\n')
  const text = '第二段是这次新写的。'
  w.setText(text)
  await w.runner.runSession()
  const once = w.read()
  assert.ok(once.includes(text))

  /* 模拟「文件写成功但记账没走完」：把阶段退回去，再跑同一段 */
  const st = projects.load(w.ws)
  st.active.noteIdx = 1
  st.active.stageIdx = 1
  projects.save(w.ws, st)
  await w.runner.runSession()
  const twice = w.read()
  assert.equal(twice.split(text).length - 1, 1, '同一段只有一个副本')
  assert.equal(twice, once, '文件内容与第一次完全一致')
})

/* ---------------- 8. 纯逻辑：计划与定位的边界 ---------------- */

test('R1-8 planOf：短稿整篇、长稿局部、追加只看尾部、收尾不动正文', () => {
  const short = 'a'.repeat(100)
  const long = 'b'.repeat(6000)
  assert.equal(workfile.planOf({ body: short, stage: 'revise' }).mode, 'full')
  assert.equal(workfile.planOf({ body: long, stage: 'revise' }).mode, 'patch')
  assert.ok(workfile.planOf({ body: long, stage: 'revise' }).visible.length <= workfile.WINDOW)
  assert.equal(workfile.planOf({ body: long, stage: 'draft' }).mode, 'append')
  assert.equal(workfile.planOf({ body: long, stage: 'draft' }).visible.length, 800)
  assert.equal(workfile.planOf({ body: long, stage: 'close' }).mode, 'afterword')
  assert.equal(workfile.planOf({ body: long, stage: 'revise' }).total, 6000)
})

test('R1-8b 定位失败的各种形态都返回明确原因', () => {
  const body = '一二三。一二三。'
  assert.equal(workfile.applyPatch(body, { find: '不存在', replace: 'x' }).why, 'patch-not-found')
  assert.equal(workfile.applyPatch(body, { find: '一二三。', replace: 'x' }).why, 'patch-ambiguous')
  assert.equal(workfile.applyPatch(body, { find: '一二三。', replace: 'x', nth: 5 }).why, 'patch-nth-invalid')
  const ok = workfile.applyPatch(body, { find: '一二三。', replace: '四五六。', nth: 2 })
  assert.equal(ok.ok, true)
  assert.equal(ok.next, '一二三。四五六。')
  assert.equal(workfile.applyPatch(body, { find: '', replace: 'x' }).why, 'patch-empty-find')
})

test('R1-8c 追加幂等与空输出', () => {
  const body = '# t\n\n已经写好的。\n'
  const dup = workfile.mergeAppend(body, '已经写好的。')
  assert.equal(dup.dup, true)
  assert.equal(dup.next, body)
  assert.equal(workfile.mergeAppend(body, '   ').empty, true)
  assert.equal(workfile.mergeAppend(body, '新的一段。').next, '# t\n\n已经写好的。\n\n新的一段。\n')
})

test('R1-8d 整篇重写的完整性校验：空/围栏/错格式/截断都拦', () => {
  const body = 'x'.repeat(1000)
  assert.equal(workfile.checkFull('', body).why, 'empty')
  assert.equal(workfile.checkFull('```\n正文\n```', body).why, 'code-fence')
  assert.equal(workfile.checkFull('【找】a\n【换】b', body).why, 'wrong-format')
  assert.equal(workfile.checkFull('只有一小段', body).why, 'truncated')
  assert.equal(workfile.checkFull('y'.repeat(900), body).ok, true)
})
