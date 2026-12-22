'use strict'
/**
 * H1.6 attemptFeedback — 没写成之后的下一步（只读既有活动账本，不新建状态）。
 *
 * ── 为什么要有这个 ────────────────────────────────────────────────
 * 小屏写字/项目写作出真产物后，下一场照常接着做；但「模型失败/空输出/保存失败」
 * 这类真实失败此前只落成一次 paused + pauseWhy，下一场 20~60 分钟又会原样重发
 * 同一份请求。vitality.stall 特意不把网络/磁盘失败当创作卡住，于是没有别的东西
 * 拦住这种重复重撞。H1.6 的这一个包只做一件事：失败记录改变下一次自动重试的
 * 时机（等待/放缓/暂放），连续越多等得越久，写出真实进展或被打断后立刻回到原节奏。
 *
 * 数据只来自 activity 既有的 current 投影与 ledger.jsonl（含有限轮转）里的
 * `finish` 行；不写文件、不调模型、不设 timer、不新增持久字段或队列。
 *
 * 规则（只看当前 paused 的写作项，按时间倒数的连续 finish 行）：
 *   连续 1 次真实失败  → 先等 30 分钟再试（避免冷却一过就原样重发）
 *   连续 2 次         → 先放 2 小时再试（减负/缓一口气，稿子保持暂停不动）
 *   连续 3 次及以上   → 先放 24 小时，之后只给一次试笔；再失败仍按 24 小时放
 * 中断（用户说话/回来、游戏、角色切换、进程重启对账等）不是失败，会打断这条链；
 * 任何非失败收尾（真实进展、完成、放下）也清零。账本缺失/损坏/时钟回拨时一律
 * 按「无失败证据」保守处理，不猜测、不把稿子永久锁死。
 */
const fs = require('node:fs')
const path = require('node:path')
const activity = require('./activity')

const RETRY_WAIT_MS = 30 * 60 * 1000          // streak 1：等 30 分钟
const LIGHT_BACKOFF_MS = 2 * 60 * 60 * 1000   // streak 2：放 2 小时
const SHELVE_MS = 24 * 60 * 60 * 1000         // streak ≥3：放 24 小时
const ABANDON_STREAK = 5                      // 同一份普通手记连续失败第 5 次：明确先放下（项目稿不自动放弃）
const ABANDON_LABEL = '连着几场都没写成，这份稿子先放下；写下的还在原处，今天不硬写了'
const PUTDOWN_TTL_MS = 12 * 60 * 60 * 1000    // H1.6-putdown：放下后 12 小时内被问起仍如实记得（与活动投影同一时效）
const MAX_FILES = 4
const MAX_BYTES = 2 * 1024 * 1024
const MAX_ROWS = 400

/** 明确是「这一场没写成」的收尾原因（网络/模型、空输出、落盘/阶段保存、重复输出）。 */
// Keep the two historical local labels readable for old ledgers and explicit
// genuine failures. The current stage runner classifies presence/game/resource
// denials before they reach this projection (human-return/game/resource-busy/
// writing-unavailable), so courtesy yields never enter this set. This preserves
// legacy rows without turning a new environmental pause into a retry streak.
const RETRYABLE_FAILURES = new Set([
  'gen-failed', 'empty-output', 'save-failed', 'duplicate-output',
  'phase-save-failed', 'local-writing-paused', 'local-4b-writing-unavailable'
])

const LABELS = {
  wait: '刚才那场没写成，这份稿子先搁一小会儿，过会儿再试',
  light: '连着两场没写成，先放慢一点歇口气，过些时候再回来试；稿子还在原处',
  shelve: '连着几场都没写成，这份稿子先放一放；写下的还在，等有新想法再接着来'
}
const WHY = { wait: 'write-retry-wait', light: 'write-backoff-light', shelve: 'write-shelved' }
const RESTED_LABEL = '两场没写成后已经歇过一口气，现在先安心等到点再回去试；稿子还在原处'

function neutral (extra) {
  return Object.assign({ hold: false, streak: 0, mode: '', retryAt: 0, activityId: '', why: '', label: '', due: false, dueNote: '', abandon: false }, extra || {})
}

const DUE_NOTES = {
  wait: '刚才说好的那一小会儿已经过去了，现在可以再试一次；稿子还在原处',
  light: '缓了这一阵，现在可以再回去试一次了；稿子还在原处',
  shelve: '放了一天，现在可以再试一次；写下的还在原处'
}

/**
 * 只读现有活动账本里的 finish 行（按时间升序）；activityId 为空时取全部 finish 行。
 * 缺失/读不到返回 []（无证据）；遇到损坏行返回 null（保守按无证据，不猜）。
 */
function collectFinishRows (wsDir, activityId) {
  if (!wsDir) return []
  let folder = ''
  try { folder = activity.dirOf(wsDir) } catch { return [] }
  if (!folder) return []
  let names = []
  try { names = fs.readdirSync(folder).filter((n) => n === 'ledger.jsonl' || /^ledger\.old-.*\.jsonl$/.test(n)) } catch { return [] }
  if (!names.length) return []
  const files = []
  for (const name of names) {
    try {
      const abs = path.join(folder, name)
      const st = fs.lstatSync(abs)
      if (!st.isFile() || st.isSymbolicLink()) continue
      files.push({ abs, mtime: st.mtimeMs, size: st.size })
    } catch { /* a file that vanished is simply unavailable evidence */ }
  }
  files.sort((a, b) => b.mtime - a.mtime || b.size - a.size)
  let bytes = 0, read = 0
  const rows = []
  for (const file of files) {
    if (read >= MAX_FILES) break
    if (bytes + file.size > MAX_BYTES) break
    let text = ''
    try { text = fs.readFileSync(file.abs, 'utf8') } catch { continue }
    bytes += Buffer.byteLength(text)
    read++
    for (const line of text.split('\n')) {
      if (!line.trim()) continue
      let row = null
      try { row = JSON.parse(line) } catch { return null }
      if (!row || typeof row !== 'object' || row.op !== 'finish') continue
      if (activityId && row.activityId !== activityId) continue
      rows.push(row)
    }
  }
  rows.sort((a, b) => (Number(a.at) || 0) - (Number(b.at) || 0))
  return rows.slice(-MAX_ROWS)
}

function finishRows (wsDir, activityId) {
  if (!activityId) return []
  return collectFinishRows(wsDir, activityId)
}

/**
 * H1.6-putdown：她最近一次写作收尾若正是「连续失败后先放下」（H1.6-giveup 落账的
 * abandoned/repeated-failures 普通稿），在 12 小时内返回只读投影供相关话题回忆；
 * 之后任何新的写作收尾都会让位。损坏/回拨/身份不符/项目稿一律 null，不猜。
 */
function putDownOf ({ wsDir, roleId, now } = {}) {
  const dir = String(wsDir || '')
  const t = Number.isFinite(Number(now)) ? Number(now) : Date.now()
  if (!dir) return null
  const rows = collectFinishRows(dir, '')
  if (!rows) return null
  let lastWrite = null
  for (let i = rows.length - 1; i >= 0; i--) {
    if (String(rows[i].kind || '') === 'write') { lastWrite = rows[i]; break }
  }
  if (!lastWrite || lastWrite.status !== 'abandoned' || lastWrite.abandonWhy !== 'repeated-failures') return null
  if (lastWrite.goal?.type === 'project') return null
  if (roleId && lastWrite.roleId !== roleId) return null
  if (String(lastWrite.workspace || '') !== dir) return null
  const at = Number(lastWrite.at) || 0
  if (!at || at > t || t - at > PUTDOWN_TTL_MS) return null
  const id = String(lastWrite.activityId || '')
  if (!id) return null
  return { activityId: id, kind: 'write', status: 'abandoned', abandonWhy: 'repeated-failures',
    roleId: lastWrite.roleId, workspace: lastWrite.workspace, updatedAt: at, at }
}

/**
 * 当前 paused 写作项从账本尾部数起的连续真实失败次数。
 * @returns {{ok:boolean, streak:number, lastFailAt:number, activityId:string}}
 */
function streakOf ({ wsDir, current } = {}) {
  const cur = current || (() => { try { return activity.current(wsDir) } catch { return null } })()
  if (!cur || cur.status !== 'paused' || cur.kind !== 'write' || !cur.activityId) return { ok: true, streak: 0, lastFailAt: 0, activityId: '' }
  const rows = finishRows(wsDir, cur.activityId)
  if (rows == null) return { ok: false, streak: 0, lastFailAt: 0, activityId: cur.activityId }
  let streak = 0, lastFailAt = 0
  for (let i = rows.length - 1; i >= 0; i--) {
    const r = rows[i]
    // 完成/放下，或任何不属明确失败的收尾（中断、重启对账、其它完整性收尾）→ 链在此断开。
    if (!RETRYABLE_FAILURES.has(String(r.pauseWhy || ''))) break
    streak++
    if (!lastFailAt) lastFailAt = Number(r.at) || 0
    if (streak >= MAX_ROWS) break
  }
  return { ok: true, streak, lastFailAt, activityId: cur.activityId }
}

/**
 * H1.6-light-once：这次两连败之后，同一份稿子是否已经真正完成过一次轻歇。
 * 只认既有 finish 行：kind=daze、status=done、deferredWriteId 指回原稿，且完成时间
 * 落在最近一次失败与当前挂钟之间。未完成/被打断/异常/别稿的 daze 都不算。
 */
function restedAfterFailure ({ wsDir, activityId, lastFailAt, now }) {
  const rows = collectFinishRows(wsDir, '')
  if (!Array.isArray(rows)) return false
  return rows.some((r) => {
    if (!r || r.kind !== 'daze' || r.status !== 'done' || r.deferredWriteId !== activityId) return false
    const at = Number(r.at) || 0
    return at >= lastFailAt && at <= now
  })
}

/**
 * @param {{wsDir?:string, now?:number, current?:object}} opts
 *   current 可传宿主已解析的 paused 写作业（例如经 activity.deferredWrite 取回的；
 *   attemptFeedback 只读它，不改它）。
 * @returns {{hold:boolean, streak:number, mode:''|'wait'|'light'|'shelve', retryAt:number,
 *            activityId:string, why:string, label:string}}
 */
function build (opts = {}) {
  const wsDir = String(opts.wsDir || '')
  const t = Number.isFinite(Number(opts.now)) ? Number(opts.now) : Date.now()
  if (!wsDir) return neutral()
  let cur = opts.current && typeof opts.current === 'object' ? opts.current : null
  if (!cur) { try { cur = activity.current(wsDir) } catch { cur = null } }
  if (!cur || cur.status !== 'paused' || cur.kind !== 'write') return neutral()
  const s = streakOf({ wsDir, current: cur })
  if (!s.ok || s.streak < 1 || !s.lastFailAt) return neutral({ activityId: s.activityId || cur.activityId })
  // 时钟回拨不制造超长禁写：按无证据处理，等下一次正常尝试自己重新积累记录。
  if (t < s.lastFailAt) return neutral({ activityId: cur.activityId, streak: s.streak })
  const elapsed = t - s.lastFailAt
  let mode = 'shelve', span = SHELVE_MS
  if (s.streak === 1) { mode = 'wait'; span = RETRY_WAIT_MS }
  else if (s.streak === 2) { mode = 'light'; span = LIGHT_BACKOFF_MS }
  const retryAt = s.lastFailAt + span
  /* H1.6-giveup：同一份普通手记连着碰到第 5 次真实失败，不再日复一日只给试笔；
     明确记为「先放下」（由调用方按既有 activity.finish(abandoned) 落账），已写下的仍在原处。
     项目稿不走自动放弃，继续按 24 小时暂放等待，交给项目自己的生命周期。 */
  if (s.streak >= ABANDON_STREAK && cur.goal?.type !== 'project') {
    return neutral({ activityId: cur.activityId, streak: s.streak, abandon: true, why: 'write-repeated-failures', label: ABANDON_LABEL })
  }
  if (t >= retryAt) return neutral({ activityId: cur.activityId, streak: s.streak, retryAt, due: true, dueNote: DUE_NOTES[mode] })
  const rested = mode === 'light' && restedAfterFailure({ wsDir, activityId: cur.activityId, lastFailAt: s.lastFailAt, now: t })
  if (rested) {
    return {
      hold: true,
      streak: s.streak,
      mode: 'wait',
      retryAt,
      activityId: cur.activityId,
      why: 'write-backoff-wait',
      label: RESTED_LABEL,
      due: false,
      dueNote: '',
      abandon: false
    }
  }
  return {
    hold: true,
    streak: s.streak,
    mode,
    retryAt,
    activityId: cur.activityId,
    why: WHY[mode],
    label: LABELS[mode],
    due: false,
    dueNote: '',
    abandon: false
  }
}

module.exports = {
  RETRY_WAIT_MS, LIGHT_BACKOFF_MS, SHELVE_MS, ABANDON_STREAK, ABANDON_LABEL, PUTDOWN_TTL_MS, MAX_FILES, MAX_BYTES, MAX_ROWS, RETRYABLE_FAILURES,
  DUE_NOTES, finishRows, streakOf, build, putDownOf
}
