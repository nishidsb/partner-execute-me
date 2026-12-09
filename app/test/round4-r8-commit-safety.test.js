'use strict'
/**
 * 0.88.1（第三轮返工复审 R8-1）作品补丁与提交的数据安全
 *
 * 任务书点名的两条已复现缺陷：
 *   A. `parsePatch('【找】必须保留的正文')` 曾返回 `replace:''`，applyPatch 把那段正文删掉
 *      ——「漏字段」被解释成「有意删除」。
 *   B. `commit` 曾把**任何**读取异常当成「文件不存在」，目标读成 EACCES 时跳过备份直接
 *      rename 覆盖；最后报 `confirm-failed`，但原稿已被替换且没有备份。
 *
 * 测试环境与表达限制（如实记录，不用断言把这个说小）：
 *   · 真实临时目录（Windows 10/NTFS，node v22）可表达：ENOENT、EISDIR（读目录/写目录）、
 *     rename 的真实原子替换、真实并发编辑。
 *   · 本机普通权限下**不可**稳定表达：EACCES（Windows 无 POSIX 权限位）、EIO、rename 跨设备。
 *     这三类用可注入 IO 打故障，注入点与真实 IO 的签名完全一致。
 *   · 所有用例都断言**目标文件的真实字节**，而不是只看 `wrote:false`。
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
const BODY = '开头必须保留的正文结尾'
const ORIGINAL = '这是他的原稿，唯一可信数据。\n第二行也必须在。\n'

function tmp () { return fs.mkdtempSync(path.join(os.tmpdir(), 'ryza-r8-')) }
function stubStage () {
  return { start () { }, done () { }, scene () { }, fileView () { }, appendText () { }, thinking () { }, line () { } }
}

/** 一篇 6000 字左右的真实长度作品（保证走 patch 模式，不是整篇重写） */
function longBody (mark) {
  const para = (i) => '第 ' + i + ' 段：' + '窗台上的灰落了一层又一层，手指划过去的时候能看见一条清楚的痕。'.repeat(8) + (i === 5 ? (mark || '') : '')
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
  st.active = projects.newProject('长稿', clock, 'writing')
  st.active.stageIdx = 3      // revise
  st.active.noteIdx = 3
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
    bytes () { try { return fs.readFileSync(abs) } catch { return null } },
    cur () { try { return activity.current(ws) } catch { return null } },
    active () { return projects.load(ws).active }
  }
}

/** 真 fs 的 IO，但能在指定环节注入故障（文件本身留在真实磁盘上） */
function faultyIo (failAt) {
  return {
    readFile: (p) => { if (failAt === 'read') { const e = new Error('EACCES: permission denied'); e.code = 'EACCES'; throw e } return fs.readFileSync(p, 'utf8') },
    writeFile: (p, c) => { if (failAt === 'write') throw new Error('磁盘满'); fs.writeFileSync(p, c, 'utf8') },
    rename: (a, b) => { if (failAt === 'rename') throw new Error('改名失败'); fs.renameSync(a, b) },
    copyFile: (a, b) => { if (failAt === 'copy') throw new Error('备份失败'); fs.copyFileSync(a, b) },
    unlink: (p) => { try { fs.unlinkSync(p) } catch { } },
    mkdir: (p) => fs.mkdirSync(p, { recursive: true })
  }
}

/* ══════════════════════ 1. 只有【找】、没有【换】 ══════════════════════ */

test('R8-1-1 只有【找】没有【换】：不产生补丁、不写盘、不推进阶段', async () => {
  /* 纯逻辑层：缺陷 A 的原始形态 */
  const r = workfile.readPatch('【找】必须保留的正文')
  assert.equal(r.ok, false)
  assert.equal(r.why, 'patch-no-replace')
  assert.equal(r.patch, null, '不返回任何可用于写盘的补丁')
  assert.equal(workfile.parsePatch('【找】必须保留的正文'), null)
  /* 纵深防御：就算有人手搓一个 replace:'' 的 patch，也不许删原文 */
  const ap = workfile.applyPatch(BODY, { find: '必须保留的正文', replace: '' })
  assert.equal(ap.ok, false)
  assert.equal(ap.why, 'patch-empty-replace')
  assert.equal(ap.next, BODY, '正文逐字不变')
  assert.equal(ap.changed, false)

  /* 真实链路：整场跑完，文件与阶段都不许动 */
  const w = makeWorld()
  const body = longBody('这一句太顺手了。')
  w.write(body)
  const beforeBytes = w.bytes()
  const noteBefore = w.active().noteIdx
  w.setText('【找】这一句太顺手了。')
  await w.runner.runSession()
  assert.deepEqual(w.bytes(), beforeBytes, '作品文件逐字节不变')
  assert.equal(w.active().noteIdx, noteBefore, '项目阶段没有推进')
  assert.equal(w.cur().pauseWhy, 'save-failed')
  assert.ok(w.logs.join('\n').includes('patch-no-replace'), '日志写明拒绝原因')
  assert.equal(fs.existsSync(w.abs + '.tmp-w'), false, '没有留下临时文件')
})

/* ══════════════════════ 2. 【换】为空 / 输出被截断 ══════════════════════ */

test('R8-1-2a 【换】为空：默认拒绝，不把原文删掉', async () => {
  assert.equal(workfile.readPatch('【找】abc【换】').why, 'patch-empty-replace')
  assert.equal(workfile.readPatch('【找】abc【换】   \n  ').why, 'patch-empty-replace')
  assert.equal(workfile.readPatch('【找】abc【换】\n【第】2').why, 'patch-empty-replace')

  const w = makeWorld()
  const body = longBody('这一句太顺手了。')
  w.write(body)
  const beforeBytes = w.bytes()
  const noteBefore = w.active().noteIdx
  w.setText('【找】这一句太顺手了。\n【换】')
  await w.runner.runSession()
  assert.deepEqual(w.bytes(), beforeBytes, '原文没有被删掉')
  assert.equal(w.active().noteIdx, noteBefore)
  assert.ok(w.logs.join('\n').includes('patch-empty-replace'))
})

test('R8-1-2b 输出被截断（括号/标记没闭合）：拒绝，不误删原文', async () => {
  assert.equal(workfile.readPatch('【找】abc【换】这句话断在中间（').why, 'patch-truncated')
  assert.equal(workfile.readPatch('【找】abc【换】他说「还没说完').why, 'patch-truncated')
  assert.equal(workfile.readPatch('【找】abc【换').why, 'patch-truncated')
  assert.equal(workfile.readPatch('【找】abc【换】完整的替换句。').ok, true, '完整输出照常通过')

  const w = makeWorld()
  const body = longBody('这一句太顺手了。')
  w.write(body)
  const beforeBytes = w.bytes()
  w.setText('【找】这一句太顺手了。\n【换】这一句写得太顺，换成「更具体的说法')
  await w.runner.runSession()
  assert.deepEqual(w.bytes(), beforeBytes, '被截断的补丁不落盘')
  assert.ok(w.logs.join('\n').includes('patch-truncated'))
})

/* ══════════════════════ 3. 目标读取 EACCES / EIO ══════════════════════ */

test('R8-1-3a 目标读取返回 EACCES：文件内容完全不变，不建临时文件、不替换目标', () => {
  const io = workCommit.memoryIo({ '/w/a.md': ORIGINAL })
  io.fail.readPath = '/w/a.md'
  const r = workCommit.commit({ abs: '/w/a.md', before: '', next: '我要覆盖上去的新稿。', io })
  assert.equal(r.ok, false)
  assert.equal(r.why, 'read-failed')
  assert.equal(r.code, 'EIO')
  assert.equal(io.files.get('/w/a.md'), ORIGINAL, '目标字节完全不变')
  assert.equal(io.files.has('/w/a.md.tmp-w'), false, '没有尝试建临时文件')
  assert.equal(io.files.has('/w/a.md.prev'), false, '没有产生备份')
})

test('R8-1-3b 目标读取为真实 EISDIR（目录当文件）：停止，不写任何东西', () => {
  const d = tmp()
  const target = path.join(d, 'a.md')
  fs.mkdirSync(target)                  // 目标路径是个目录 → 真实非 ENOENT 读错误
  const r = workCommit.commit({ abs: target, before: '', next: '新稿', io: {} })
  assert.equal(r.ok, false)
  assert.equal(r.why, 'read-failed')
  assert.equal(r.code, 'EISDIR')
  assert.ok(fs.statSync(target).isDirectory(), '目录仍在')
  assert.equal(fs.existsSync(target + '.tmp-w'), false)
  assert.equal(fs.existsSync(target + '.prev'), false)
})

test('R8-1-3c 真 fs + 注入 EACCES：原稿字节一律不变', async () => {
  const w = makeWorld({ workIo: faultyIo('read') })
  const body = longBody('这一句太顺手了。')
  w.write(body)
  const beforeBytes = w.bytes()
  w.setText('【找】这一句太顺手了。\n【换】这一句已经改过了。')
  await w.runner.runSession()
  assert.deepEqual(w.bytes(), beforeBytes, '读不了就不写：原稿逐字节不变')
  assert.equal(w.cur().pauseWhy, 'save-failed')
  assert.ok(w.logs.join('\n').includes('read-failed'), '日志写明读取失败而不是「不存在」')
  assert.equal(fs.existsSync(w.abs + '.prev'), false, '没有备份残留（说明根本没走到覆盖）')
})

/* ══════════════════════ 4. 只有 ENOENT 才按新建处理 ══════════════════════ */

test('R8-1-4 只有 ENOENT：新建文件路径可写；既有目标绝不覆盖', () => {
  const io = workCommit.memoryIo({})
  const r1 = workCommit.commit({ abs: '/w/new.md', before: '', next: '第一篇正文。', io })
  assert.equal(r1.ok, true)
  assert.equal(r1.wrote, true)
  assert.equal(io.files.get('/w/new.md'), '第一篇正文。')

  /* 目标已存在、但调用方以为不存在（before 为空）→ 冲突，绝不覆盖 */
  const r2 = workCommit.commit({ abs: '/w/new.md', before: '', next: '另一篇正文。', io })
  assert.equal(r2.ok, false)
  assert.equal(r2.why, 'conflict')
  assert.equal(io.files.get('/w/new.md'), '第一篇正文。', '既有目标原样保留')

  /* 目标已存在且 before 一致 → 正常更新并留备份 */
  const r3 = workCommit.commit({ abs: '/w/new.md', before: '第一篇正文。', next: '第二篇正文。', io })
  assert.equal(r3.ok, true)
  assert.equal(io.files.get('/w/new.md'), '第二篇正文。')
  assert.equal(io.files.get('/w/new.md.prev'), '第一篇正文。', '上一份正文可回滚')
})

test('R8-1-4b 目标不存在但调用方说「原来有内容」：判 vanished，不新建也不覆盖', () => {
  const io = workCommit.memoryIo({})
  const r = workCommit.commit({ abs: '/w/gone.md', before: ORIGINAL, next: '新稿', io })
  assert.equal(r.ok, false)
  assert.equal(r.why, 'vanished')
  assert.equal(io.files.has('/w/gone.md'), false, '不会顺手造一个文件出来')
})

/* ══════════════════════ 5. 临时文件写入失败 / 读回不一致 ══════════════════════ */

test('R8-1-5a 临时文件写入失败：主文件字节不变，临时文件尽力清理', () => {
  const io = workCommit.memoryIo({ '/w/a.md': ORIGINAL })
  io.fail.write = 'write'
  const r = workCommit.commit({ abs: '/w/a.md', before: ORIGINAL, next: '新稿', io })
  assert.equal(r.why, 'prepare-failed')
  assert.equal(io.files.get('/w/a.md'), ORIGINAL)
  assert.equal(io.files.has('/w/a.md.tmp-w'), false, '临时文件已清理')
  assert.equal(r.tmpLeft, '', '如实报告没留下残留')
})

test('R8-1-5b 临时文件读回不一致：不提交、清理临时文件', () => {
  const io = workCommit.memoryIo({ '/w/a.md': ORIGINAL })
  io.writeFile = (p, c) => io.files.set(p, String(c).slice(0, -1))   // 写到一半
  const r = workCommit.commit({ abs: '/w/a.md', before: ORIGINAL, next: '新稿内容', io })
  assert.equal(r.why, 'verify-failed')
  assert.equal(io.files.get('/w/a.md'), ORIGINAL)
  assert.equal(io.files.has('/w/a.md.tmp-w'), false)
})

test('R8-1-5c 临时文件读回时抛错（不是内容不符）：同样不提交', () => {
  const io = workCommit.memoryIo({ '/w/a.md': ORIGINAL })
  io.fail.readPath = '/w/a.md.tmp-w'
  const r = workCommit.commit({ abs: '/w/a.md', before: ORIGINAL, next: '新稿', io })
  assert.equal(r.why, 'verify-read-failed')
  assert.equal(io.files.get('/w/a.md'), ORIGINAL)
})

/* ══════════════════════ 6. 备份失败 ══════════════════════ */

test('R8-1-6a 备份复制失败：主文件字节不变', () => {
  const io = workCommit.memoryIo({ '/w/a.md': ORIGINAL })
  io.fail.copy = 'copy'
  const r = workCommit.commit({ abs: '/w/a.md', before: ORIGINAL, next: '新稿', io })
  assert.equal(r.why, 'backup-failed')
  assert.equal(io.files.get('/w/a.md'), ORIGINAL, '备份没成功就绝不覆盖主文件')
  assert.equal(io.files.has('/w/a.md.tmp-w'), false)
})

test('R8-1-6b 备份读回不一致：主文件字节不变', () => {
  const io = workCommit.memoryIo({ '/w/a.md': ORIGINAL })
  /* 备份写进去了，但内容不对（模拟静默写坏） */
  io.copyFile = (a, b) => { io.files.set(b, '坏掉的备份') }
  const r = workCommit.commit({ abs: '/w/a.md', before: ORIGINAL, next: '新稿', io })
  assert.equal(r.why, 'backup-failed')
  assert.equal(io.files.get('/w/a.md'), ORIGINAL)
})

test('R8-1-6c 真 fs + 注入备份失败：原稿字节不变、无临时残留', async () => {
  const w = makeWorld({ workIo: faultyIo('copy') })
  const body = longBody('这一句太顺手了。')
  w.write(body)
  const beforeBytes = w.bytes()
  w.setText('【找】这一句太顺手了。\n【换】这一句已经改过了。')
  await w.runner.runSession()
  assert.deepEqual(w.bytes(), beforeBytes)
  assert.ok(w.logs.join('\n').includes('backup-failed'))
  assert.equal(fs.existsSync(w.abs + '.tmp-w'), false)
})

/* ══════════════════════ 7. rename 失败 ══════════════════════ */

test('R8-1-7 rename 失败：主文件字节不变，备份可用', () => {
  const io = workCommit.memoryIo({ '/w/a.md': ORIGINAL })
  io.fail.rename = 'rename'
  const r = workCommit.commit({ abs: '/w/a.md', before: ORIGINAL, next: '新稿', io })
  assert.equal(r.why, 'commit-failed')
  assert.equal(io.files.get('/w/a.md'), ORIGINAL, '主文件没被替换')
  assert.equal(io.files.get('/w/a.md.prev'), ORIGINAL, '备份完整可用')
  assert.equal(io.files.has('/w/a.md.tmp-w'), false, '临时文件已清理')
})

test('R8-1-7b 真 fs + 注入 rename 失败：原稿字节不变、备份就是上一份', async () => {
  const w = makeWorld({ workIo: faultyIo('rename') })
  const body = longBody('这一句太顺手了。')
  w.write(body)
  w.setText('【找】这一句太顺手了。\n【换】这一句已经改过了。')
  await w.runner.runSession()
  assert.deepEqual(w.bytes(), Buffer.from(body, 'utf8'), '原稿逐字节不变')
  assert.deepEqual(fs.readFileSync(w.abs + '.prev'), Buffer.from(body, 'utf8'), '备份完整')
  assert.equal(fs.existsSync(w.abs + '.tmp-w'), false)
})

/* ══════════════════════ 8. 提交后确认失败 → 可验证恢复 ══════════════════════ */

/** 提交成功后**第一次**读目标返回坏内容（模拟写坏/瞬时读坏），其后正常 */
function corruptAfterCommit (init, absKey) {
  const io = workCommit.memoryIo(init)
  let committed = false
  let corrupted = 0
  const realRename = io.rename
  io.rename = (a, b) => { realRename(a, b); committed = true }
  const realRead = io.readFile
  io.readFile = (p) => {
    if (committed && p === absKey && corrupted < 1) { corrupted++; return '被写坏的内容' }
    return realRead(p)
  }
  return io
}

test('R8-1-8a 提交后读回内容不符：用备份恢复，字节与原稿完全一致', () => {
  const io = corruptAfterCommit({ '/w/a.md': ORIGINAL }, '/w/a.md')
  const r = workCommit.commit({ abs: '/w/a.md', before: ORIGINAL, next: '新稿内容', io })
  assert.equal(r.ok, false)
  assert.equal(r.why, 'confirm-failed')
  assert.equal(r.restored, true, '如实报告已恢复')
  assert.equal(r.restore.verified, true, '恢复经过读回验证')
  assert.equal(r.critical, undefined)
  /* 恢复动作本身要把备份写回去——这里用真实字节判断，而不是只看 restored 标志 */
  assert.equal(io.files.get('/w/a.md'), ORIGINAL, '目标恢复成原稿')
  assert.equal(io.files.get('/w/a.md.prev'), ORIGINAL, '备份仍在')
})

test('R8-1-8b 提交后读回抛错：同样恢复，且报告读回是异常而不是「内容不符」', () => {
  const io = workCommit.memoryIo({ '/w/a.md': ORIGINAL })
  let committed = false
  const realRename = io.rename
  io.rename = (a, b) => { realRename(a, b); committed = true }
  const realRead = io.readFile
  io.readFile = (p) => {
    if (committed && p === '/w/a.md') { const e = new Error('EIO: i/o error'); e.code = 'EIO'; throw e }
    return realRead(p)
  }
  /* 恢复时的读回也会抛错 → 这次恢复无法验证，必须进 critical 而不是谎报成功 */
  const r = workCommit.commit({ abs: '/w/a.md', before: ORIGINAL, next: '新稿内容', io })
  assert.equal(r.why, 'confirm-failed')
  assert.equal(r.restored, false, '验证不了就不许说「已恢复」')
  assert.equal(r.critical, true)
  assert.equal(r.restore.verified, false)
  assert.equal(r.recoverFrom, '/w/a.md.prev', '保留可恢复副本的路径')
})

test('R8-1-8c 新建文件提交后确认失败：删回「不存在」并读回验证', () => {
  const io = corruptAfterCommit({}, '/w/new.md')
  const r = workCommit.commit({ abs: '/w/new.md', before: '', next: '第一篇正文。', io })
  assert.equal(r.why, 'confirm-failed')
  assert.equal(r.restored, true)
  assert.equal(r.restore.how, 'absent')
  assert.equal(r.restore.verified, true)
  assert.equal(r.newContentDropped, true, '如实说明这场的正文没留住')
})

/* ══════════════════════ 9. 回滚失败 ══════════════════════ */

test('R8-1-9 回滚失败：不声称已恢复，保留可恢复副本与严重证据', () => {
  const io = workCommit.memoryIo({ '/w/a.md': ORIGINAL })
  let committed = false
  const realRename = io.rename
  io.rename = (a, b) => { realRename(a, b); committed = true; io.fail.copy = 'copy' }  // 提交后备份写回也坏
  const realRead = io.readFile
  io.readFile = (p) => (committed && p === '/w/a.md') ? '被写坏的内容' : realRead(p)
  const r = workCommit.commit({ abs: '/w/a.md', before: ORIGINAL, next: '新稿内容', io })

  assert.equal(r.why, 'confirm-failed')
  assert.equal(r.restored, false, '没有恢复成功就不许说 restored')
  assert.equal(r.critical, true, '标记为严重状态')
  assert.equal(r.recoverFrom, '/w/a.md.prev')
  assert.equal(io.files.get('/w/a.md.prev'), ORIGINAL, '可恢复副本（完整原稿）必须留着')
  assert.ok(r.evidence && r.evidence.expectedBytes > 0 && r.evidence.beforeBytes > 0, '留下可核对的字节证据')
  assert.ok(String(r.detail).length > 0, '有具体失败描述')
})

/* ══════════════════════ 10. 用户在生成期间编辑文件 ══════════════════════ */

test('R8-1-10 生成期间他改了稿：他的新内容不被覆盖，阶段不推进', async () => {
  let w = null
  const extra = '\n他刚补的一句，绝不能被盖掉。\n'
  w = makeWorld({ beforeReturn: async () => { fs.appendFileSync(w.abs, extra, 'utf8') } })
  const body = longBody('这一句太顺手了。')
  w.write(body)
  const noteBefore = w.active().noteIdx
  w.setText('【找】这一句太顺手了。\n【换】这一句已经改过了。')
  await w.runner.runSession()

  const after = w.read()
  assert.ok(after.endsWith(extra), '他的新内容还在末尾')
  assert.equal(after, body + extra, '文件就是他改完的那份，一个字没被替换')
  assert.ok(!after.includes('这一句已经改过了。'), '我的改稿没有盖上去')
  assert.equal(w.active().noteIdx, noteBefore, '阶段不推进')
  assert.ok(w.logs.join('\n').includes('conflict'))
  assert.equal(fs.existsSync(w.abs + '.prev'), false, '没走到备份那一步')
})

/* ══════════════════════ 11. 失败后重试：幂等 ══════════════════════ */

test('R8-1-11a 写入失败后重试：不重复追加、不重复推进、不静默覆盖', async () => {
  let attempts = 0
  const io = {
    readFile: (p) => fs.readFileSync(p, 'utf8'),
    /* 第一次写临时文件失败，之后放行 */
    writeFile: (p, c) => { attempts++; if (attempts === 1) throw new Error('首次磁盘满'); fs.writeFileSync(p, c, 'utf8') },
    rename: (a, b) => fs.renameSync(a, b),
    copyFile: (a, b) => fs.copyFileSync(a, b),
    unlink: (p) => { try { fs.unlinkSync(p) } catch { } },
    mkdir: (p) => fs.mkdirSync(p, { recursive: true })
  }
  const w = makeWorld({ workIo: io })
  const body = longBody('这一句太顺手了。')
  w.write(body)
  const noteBefore = w.active().noteIdx
  w.setText('【找】这一句太顺手了。\n【换】这一句已经改过了。')
  await w.runner.runSession()
  assert.deepEqual(w.bytes(), Buffer.from(body, 'utf8'), '第一次失败后原稿不变')
  assert.equal(w.active().noteIdx, noteBefore)

  /* 同一场重试 */
  await w.runner.runSession()
  const after = w.read()
  assert.equal(after.split('这一句已经改过了。').length - 1, 1, '替换句只出现一次')
  assert.equal(after.split('这一句太顺手了。').length - 1, 0, '旧句已消失，没有重复残留')
})

test('R8-1-11b 提交成功后重试同一份内容：no-change，不重复写、不多出一份', () => {
  const io = workCommit.memoryIo({ '/w/a.md': ORIGINAL })
  const r1 = workCommit.commit({ abs: '/w/a.md', before: ORIGINAL, next: '新稿内容', io })
  assert.equal(r1.ok, true)
  const r2 = workCommit.commit({ abs: '/w/a.md', before: '新稿内容', next: '新稿内容', io })
  assert.equal(r2.ok, true)
  assert.equal(r2.why, 'no-change')
  assert.equal(r2.wrote, false)
  assert.equal(io.files.get('/w/a.md'), '新稿内容')
  assert.equal(io.files.get('/w/a.md.prev'), ORIGINAL, '备份仍是最初那一份，没被覆盖两遍')
})

/* ══════════════════════ 12. 兜底：空内容 ══════════════════════ */

test('R8-1-12 空内容不许覆盖作品', () => {
  const io = workCommit.memoryIo({ '/w/a.md': ORIGINAL })
  const r = workCommit.commit({ abs: '/w/a.md', before: ORIGINAL, next: '', io })
  assert.equal(r.ok, false)
  assert.equal(r.why, 'empty-next')
  assert.equal(io.files.get('/w/a.md'), ORIGINAL)
})
