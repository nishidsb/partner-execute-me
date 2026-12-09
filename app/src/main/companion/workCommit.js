'use strict'
/**
 * workCommit — 作品落盘的可验证提交协议（第三轮返工 R1，0.88.1 R8-1 加固）
 *
 * ── 修的是什么 ──────────────────────────────────────────────────
 * 0.87.0 的写法是：`try { writeFileSync(abs+'.prev', body0) } catch { }` 然后
 * `writeFileSync(abs, next)`。两个问题：
 *   ① 备份失败被静默吞掉，主文件照样被覆盖——上一份稿子没了，日志里看不出来；
 *   ② 直接写目标文件，磁盘满/进程被杀会留下半截文件，没有可恢复的中间态。
 *
 * 0.88.0 的第一版协议还有一个更危险的洞（R8-1 B，已复现）：
 *   `try { cur = readFile(abs) } catch { cur = null }` —— **任何**读取异常都被当成
 *   「文件不存在」。目标文件明明在、只是读取返回 EACCES 时，`existed` 被判成 false，
 *   于是跳过备份直接 rename 覆盖；最后读回也失败，函数返回 `confirm-failed`，
 *   但原稿已经被新稿替换，且没有备份。**报告说失败，数据已经没了。**
 *
 * ── 本版规则 ────────────────────────────────────────────────────
 *   · 只有**明确的 ENOENT** 才等于「文件不存在」；EACCES/EIO/EBUSY/共享冲突等
 *     一律就地停止（why=read-failed），不建临时文件、不碰目标。
 *   · 提交前做并发编辑检测（现在的内容必须等于生成前读到的那份）。
 *   · 每一步失败都保证主文件仍是提交前的内容，并把「临时文件有没有清掉」
 *     如实报出来（tmpLeft）。
 *   · 提交后确认失败要执行**可验证**的恢复：原文件→用 .prev 覆盖并读回比对；
 *     新建文件→删回「不存在」并读回确认。恢复本身失败 → critical=true，
 *     不声称已恢复，保留 .prev 作为可恢复副本，并把期望字节数留作证据。
 *
 * IO 全部可注入（readFile/writeFile/rename/copyFile/unlink/mkdir），
 * 测试用内存文件系统与真临时目录各打一遍。
 */

const fs = require('node:fs')
const path = require('node:path')

const detailOf = (e) => String((e && e.message) || e).slice(0, 160)
const codeOf = (e) => {
  const c = e && (e.code || e.errno)
  return c == null ? '' : String(c)
}
/** 只认明确的 ENOENT —— 不做「看着像不存在」的模糊判断 */
function isMissing (e) {
  const c = codeOf(e)
  if (c === 'ENOENT' || c === 'ENOTDIR') return true
  return /^ENOENT\b/.test(String((e && e.message) || ''))
}

function tryUnlink (unlink, p) {
  try { unlink(p); return { ok: true, why: '' } } catch (e) {
    if (isMissing(e)) return { ok: true, why: '', absent: true }
    return { ok: false, why: detailOf(e) }
  }
}

function commit (o) {
  const x = o || {}
  const abs = String(x.abs || '')
  if (!abs) return { ok: false, why: 'no-path', wrote: false }
  const before = String(x.before == null ? '' : x.before)
  const next = String(x.next == null ? '' : x.next)
  /* 空内容不许覆盖任何东西：那等于把作品清空（真正的删除要有独立确认，不在这里） */
  if (!next) return { ok: false, why: 'empty-next', wrote: false, state: 'unchanged' }
  const io = x.io || {}
  const readFile = io.readFile || ((p) => fs.readFileSync(p, 'utf8'))
  const writeFile = io.writeFile || ((p, c) => fs.writeFileSync(p, c, 'utf8'))
  const rename = io.rename || ((a, b) => fs.renameSync(a, b))
  const copyFile = io.copyFile || ((a, b) => fs.copyFileSync(a, b))
  const unlink = io.unlink || ((p) => fs.unlinkSync(p))
  const mkdir = io.mkdir || ((p) => fs.mkdirSync(p, { recursive: true }))

  const tmp = abs + '.tmp-w'
  const bak = abs + '.prev'
  /** 尽力清临时文件，返回「还留在盘上的路径」（清掉就是空串） */
  const cleanupTmp = () => {
    const r = tryUnlink(unlink, tmp)
    return r.ok ? '' : tmp
  }
  const fail = (why, extra) => Object.assign({
    ok: false, why, wrote: false, state: 'unchanged', backup: '', tmpLeft: ''
  }, extra || {})

  /* ① 读目标：只有 ENOENT 才算「不存在」 */
  let cur = null
  let existed = false
  try {
    cur = readFile(abs)
    existed = true
  } catch (e) {
    if (!isMissing(e)) {
      /* 读不了 ≠ 不存在。这里必须停：不看内容就写，等于闭着眼睛覆盖。 */
      return fail('read-failed', { code: codeOf(e), detail: detailOf(e) })
    }
    existed = false
  }

  /* ② 冲突检测（比较依据与「不存在」严格分开） */
  if (!existed && before) return fail('vanished')
  if (existed && cur !== before) return fail('conflict')
  /* 内容本来就一样：不重复写（重试幂等），也不算失败 */
  if (existed && cur === next) {
    return { ok: true, why: 'no-change', wrote: false, backup: '', bytes: Buffer.byteLength(next), state: 'unchanged', tmpLeft: '' }
  }

  /* ③ 准备：写同目录临时文件 */
  try {
    mkdir(path.dirname(abs))
    writeFile(tmp, next)
  } catch (e) {
    return fail('prepare-failed', { detail: detailOf(e), tmpLeft: cleanupTmp() })
  }

  /* ④ 校验临时文件（读回失败与内容不符分开报） */
  let back = null
  try { back = readFile(tmp) } catch (e) {
    return fail('verify-read-failed', { detail: detailOf(e), tmpLeft: cleanupTmp() })
  }
  if (back !== next) {
    return fail('verify-failed', { detail: 'tmp 读回与预期不一致', tmpLeft: cleanupTmp() })
  }

  /* ⑤ 备份（失败即停：备份没成功就绝不覆盖主文件） */
  let bakOk = false
  if (existed) {
    try {
      copyFile(abs, bak)
      const b = readFile(bak)
      if (b !== cur) throw new Error('备份读回与原稿不一致')
      bakOk = true
    } catch (e) {
      return fail('backup-failed', { detail: detailOf(e), tmpLeft: cleanupTmp() })
    }
  }

  /* ⑥ 提交：同目录 rename 原子替换 */
  try {
    rename(tmp, abs)
  } catch (e) {
    return fail('commit-failed', { detail: detailOf(e), backup: bakOk ? bak : '', tmpLeft: cleanupTmp() })
  }

  /* ⑦ 确认：读回目标并逐字比对 */
  let after = null
  let afterErr = null
  try { after = readFile(abs) } catch (e) { afterErr = e }
  if (after === next) {
    return {
      ok: true, why: '', wrote: true, backup: bakOk ? bak : '',
      bytes: Buffer.byteLength(next), state: 'written', tmpLeft: cleanupTmp()
    }
  }

  /* 恢复：原文件用 .prev 覆盖；新建文件删回「不存在」。两者都要读回验证。 */
  const restore = existed ? restoreFromBackup(restoreArgs()) : restoreToAbsent(restoreArgs())

  function restoreArgs () {
    return { readFile, copyFile, unlink, abs, bak, cur }
  }

  function restoreFromBackup (a) {
    try {
      a.copyFile(a.bak, a.abs)
      const back = a.readFile(a.abs)
      if (back === a.cur) return { ok: true, how: 'backup', verified: true, from: a.bak }
      return { ok: false, how: 'backup', verified: false, from: a.bak, detail: '恢复后读回与原稿不一致' }
    } catch (e) {
      return { ok: false, how: 'backup', verified: false, from: a.bak, detail: detailOf(e) }
    }
  }

  function restoreToAbsent (a) {
    try {
      a.unlink(a.abs)
    } catch (e) {
      if (!isMissing(e)) return { ok: false, how: 'absent', verified: false, detail: detailOf(e) }
    }
    try {
      a.readFile(a.abs)
      return { ok: false, how: 'absent', verified: false, detail: '删除后仍能读到内容' }
    } catch (e) {
      if (isMissing(e)) return { ok: true, how: 'absent', verified: true }
      return { ok: false, how: 'absent', verified: false, detail: detailOf(e) }
    }
  }

  const detail = afterErr ? '写入后读回异常：' + detailOf(afterErr) : '写入后读回与预期不一致'
  const left = cleanupTmp()
  if (restore.ok) {
    return {
      ok: false, why: 'confirm-failed', wrote: false, restored: true, restore,
      backup: bakOk ? bak : '', detail, state: 'restored', tmpLeft: left,
      /* 新建文件被删回「不存在」时，这场的正文只存在于调用方手里——如实标出来 */
      newContentDropped: !existed
    }
  }
  return {
    ok: false, why: 'confirm-failed', wrote: false, restored: false, restore,
    critical: true, backup: bakOk ? bak : '',
    /* 回滚失败：可恢复副本只可能是备份（原文件那条路）；新建文件那条本来就没有旧数据 */
    recoverFrom: bakOk ? bak : '',
    evidence: { beforeBytes: Buffer.byteLength(before), expectedBytes: Buffer.byteLength(next), readback: after == null ? null : 'mismatch' },
    detail, state: 'critical', tmpLeft: left
  }
}

/** 内存文件系统（测试用）：把每一步故障打一遍，不碰真磁盘 */
function memoryIo (init) {
  const files = new Map()
  for (const [k, v] of Object.entries(init || {})) files.set(k, String(v))
  const fail = { write: '', rename: '', copy: '', read: '', readPath: '' }
  const io = {
    files, fail,
    readFile (p) {
      if (fail.read || (fail.readPath && p === fail.readPath)) {
        const e = new Error('注入失败:read')
        e.code = 'EIO'
        throw e
      }
      if (!files.has(p)) { const e = new Error('ENOENT'); e.code = 'ENOENT'; throw e }
      return files.get(p)
    },
    writeFile (p, c) {
      if (fail.write) throw new Error('注入失败:write')
      files.set(p, String(c))
    },
    rename (a, b) {
      if (fail.rename) throw new Error('注入失败:rename')
      if (!files.has(a)) throw new Error('ENOENT:' + a)
      files.set(b, files.get(a))
      files.delete(a)
    },
    copyFile (a, b) {
      if (fail.copy) throw new Error('注入失败:copy')
      if (!files.has(a)) throw new Error('ENOENT:' + a)
      files.set(b, files.get(a))
    },
    unlink (p) { files.delete(p) },
    mkdir () { }
  }
  return io
}

module.exports = { commit, memoryIo, isMissing, codeOf }
