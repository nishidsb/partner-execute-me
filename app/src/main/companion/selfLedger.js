/**
 * 0.98.1 她的「亲手做过的事」账本（selfLedger）
 *
 * 修复主人反馈的「角色本人没意识到自己做了什么」：系统代做的行为（napcat-guard
 * 自动重拉 QQ 后台、TTS 回退切换、自主活动开始/结束……）过去完全静默，她隔轮被问
 * 「你刚才干了啥」时只能装傻。本模块把这些行为以第一人称短语入账：
 *   - 内存 ring（60 条）；jsonl 追加确认后才报告已保存，失败保留本次实际行动
 *   - 每条带角色归属与本地日期；session.js 只把当前角色的事件放进其上下文
 *   - 未署角色的旧事件保留在账本中，但不注入任何角色的会话
 *
 * 设计约束：
 *   - 记录的都是**她视角的第一人称短语**（「我把 QQ 后台重新拉起来了」），不是日志腔；
 *   - 低频显著事件才入账（重拉/切换/活动边界），别把每次心跳都记成流水账；
 *   - electron 不可用（测试环境）自动降级为纯内存，绝不抛错。
 */

const MAX_ITEMS = 60
const FILE = 'self-ledger.jsonl'
const { randomUUID } = require('node:crypto')

const _ring = [] // 新 → 老
let _loaded = false

function normalizeRoleId (id) {
  const value=String(id == null ? '' : id).trim()
  return value ? value.slice(0,120) : ''
}

function filePath () {
  try {
    const electron = require('electron')
    const app = electron && electron.app
    if (!app || !app.getPath) return ''
    return require('node:path').join(app.getPath('userData'), FILE)
  } catch { return '' } // 非 Electron 环境（测试/纯 Node）：纯内存
}

function load () {
  if (_loaded) return
  const f = filePath()
  if (!f) return
  try {
    const fs = require('node:fs')
    const raw = fs.readFileSync(f, 'utf8')
    const lines = raw.split('\n').filter(Boolean)
    const history = []
    for (const line of lines.slice(-MAX_ITEMS)) {
      try {
        const o = JSON.parse(line)
        if (o && o.text) history.unshift({ at: Number(o.at) || 0, text: String(o.text).slice(0, 200),
          roleId: normalizeRoleId(o.roleId), ...(typeof o.id === 'string' && o.id ? { id: o.id } : {}) })
      } catch { }
    }
    // A prior failed read may have been followed by an append. Merge that
    // same event once by its host id; identical legacy occurrences stay intact.
    const currentIds = new Set(_ring.map(item => item.id).filter(Boolean))
    _ring.push(...history.filter(item => !item.id || !currentIds.has(item.id)))
    if (_ring.length > MAX_ITEMS) _ring.length = MAX_ITEMS
    _loaded = true
  } catch (error) {
    // Missing history is a new ledger; other I/O failures can recover on the
    // next consumer read. Never discard actual actions already in the ring.
    if (error && error.code === 'ENOENT') _loaded = true
  }
}

function persist (item) {
  const f = filePath()
  if (!f) return { ok: true, persisted: false, mode: 'memory' }
  try {
    const fs = require('node:fs')
    // A preceding delimiter isolates any partial row left by an earlier
    // failed append. Existing bytes are never rewritten or truncated.
    fs.appendFileSync(f, '\n' + JSON.stringify(item) + '\n', 'utf8')
    return { ok: true, persisted: true, mode: 'file' }
  } catch (error) {
    return { ok: false, persisted: false, mode: 'file', reason: 'append-unconfirmed',
      errorCode: String(error && error.code || 'UNKNOWN') }
  }
}

/**
 * 入账一条「她亲手做的事」。
 * @param {string} text 第一人称短语，如「我把 QQ 的后台窗口重新拉起来了」
 * @param {{roleId?:string,at?:number}} opts 事件所属角色及事件时间；未提供角色时保守留在未归属账目
 */
function record (text, opts = {}) {
  return recordResult(text, opts).ok
}

/** Explicit recording receipt; a failed save does not undo the actual action.
 * No-Electron callers retain the legacy successful memory-only behavior. */
function recordResult (text, opts = {}) {
  const t = String(text == null ? '' : text).trim()
  if (!t) return { ok: false, recorded: false, persisted: false, reason: 'empty' }
  load()
  const at=typeof opts.at==='number'&&Number.isFinite(opts.at)?opts.at:Date.now()
  const roleId=normalizeRoleId(opts.roleId)
  const item = { id: randomUUID(), at, text: t.slice(0, 200), roleId }
  _ring.unshift(item)
  if (_ring.length > MAX_ITEMS) _ring.length = MAX_ITEMS
  return { ...persist(item), recorded: true, id: item.id }
}

/** 上下文注入用：最近 n 条（新→老），按角色过滤并保留当地年月日时分 */
function recentForContext (n = 10, opts = {}) {
  load()
  const roleId=normalizeRoleId(opts&&opts.roleId)
  const rows=roleId?_ring.filter(it=>it.roleId===roleId):_ring
  return rows.slice(0, Math.max(1, Number(n) || 10)).map((it) => {
    const d = new Date(it.at || Date.now())
    const yyyy=String(d.getFullYear()).padStart(4,'0')
    const mo=String(d.getMonth()+1).padStart(2,'0')
    const dd=String(d.getDate()).padStart(2,'0')
    const hh = String(d.getHours()).padStart(2, '0')
    const mm = String(d.getMinutes()).padStart(2, '0')
    return `[${yyyy}-${mo}-${dd} ${hh}:${mm}] ${it.text}`
  })
}

/** 测试用：清空内存账本（不动磁盘） */
function _reset () { _ring.length = 0; _loaded = true }

module.exports = { record, recordResult, recentForContext, _reset, MAX_ITEMS, FILE }
