'use strict'
/**
 * AI 伴侣 · 自我层（self）
 *
 * 和 memory.js 的分工：
 *   memory.json / PARTNER.md = 关于**主人**的记忆（第三人称档案）
 *   self/                   = 关于**她自己**的东西（第一人称经历）
 *
 * 目录（放在角色工作区下，跟 PARTNER.md 平级）：
 *   self/events/YYYY-MM-DD.jsonl   只追加的事件流——唯一真相源
 *   self/days/YYYY-MM-DD.md        日终自述（消费 events，第一人称）
 *   self/state.json                瞬时状态（安静程度/心情/冷淡/连续被无视）
 *   self/habits.json               长出来的习惯
 *   self/tastes.json               自己的好恶（必须带成因）
 *   self/growth.md                 变化年表，只增不改
 *
 * 本模块只做「<wsDir>/self/」下的文件读写，不自己解析数据根目录——
 * 调用方传 partner.workspaceDir(roleId) 进来。这样可测试、也不依赖 ESM 模块。
 */
const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')
const rebuke = require('./rebuke')

/** 事件类型：只有 say 期待回应；narration 是废话，被无视不算受伤 */
const SAY = 'say'
const NARRATION = 'narration'

/** 注入预算：独立于 PARTNER.md 的 12000，不挤占它 */
const PROMPT_BUDGET = 2000
/** 平时只用摘要（省上下文），被问到过去时才放正文 */
const PROMPT_BUDGET_TERSE = 620
/** 注入多少天的日记 */
const DAYS_IN_PROMPT = 3
/** 状态快照（测试期可回滚）：每次状态真的变了追加一行 */
const STATE_LOG = 'state.log.jsonl'
const STATE_LOG_MAX = 1500

function pad (n) { return n < 10 ? '0' + n : '' + n }

/** 本地日期 YYYY-MM-DD（不能用 toISOString，那是 UTC，跨时区会错一天） */
function dateStr (d) {
  const t = d instanceof Date ? d : new Date(d || Date.now())
  return t.getFullYear() + '-' + pad(t.getMonth() + 1) + '-' + pad(t.getDate())
}

function selfDir (wsDir) { return path.join(wsDir, 'self') }
function eventsDir (wsDir) { return path.join(selfDir(wsDir), 'events') }
function daysDir (wsDir) { return path.join(selfDir(wsDir), 'days') }

function ensure (wsDir) {
  for (const d of [selfDir(wsDir), eventsDir(wsDir), daysDir(wsDir)]) {
    try { fs.mkdirSync(d, { recursive: true }) } catch { }
  }
  return selfDir(wsDir)
}

function readJson (file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch { return fallback }
}

function writeJson (file, obj) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, JSON.stringify(obj, null, 2), 'utf8')
    return true
  } catch { return false }
}

function writeJsonAtomic (file, obj) {
  let temp = ''
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    temp = file + '.' + process.pid + '.' + crypto.randomUUID() + '.tmp'
    fs.writeFileSync(temp, JSON.stringify(obj, null, 2), { encoding: 'utf8', flag: 'wx' })
    fs.renameSync(temp, file)
    return true
  } catch {
    if (temp) { try { fs.unlinkSync(temp) } catch {} }
    return false
  }
}

// State writes are the boundary for user-visible promises. Keep the old
// best-effort helper for low-risk ledgers, but make state updates atomic and
// report whether the durable file actually changed.
function readStateFile (wsDir) {
  if (!wsDir) return { ok: false, error: 'no-workspace' }
  const file = path.join(selfDir(wsDir), 'state.json')
  try {
    const raw = fs.readFileSync(file, 'utf8')
    const value = JSON.parse(raw)
    if (!value || typeof value !== 'object' || Array.isArray(value)) return { ok: false, error: 'invalid-state' }
    // Legacy files may omit keys, but present state fields must retain their
    // established JSON types. Unknown extension keys remain preserved.
    for (const [key, fallback] of Object.entries(DEFAULT_STATE)) {
      if (!Object.hasOwn(value, key)) continue
      if (Array.isArray(fallback) ? !Array.isArray(value[key])
        : typeof fallback === 'number' ? typeof value[key] !== 'number' || !Number.isFinite(value[key])
          : typeof value[key] !== typeof fallback) return { ok: false, error: 'invalid-state' }
    }
    return { ok: true, exists: true, value, revision: crypto.createHash('sha256').update(raw).digest('hex') }
  } catch (err) {
    if (err && err.code === 'ENOENT') return { ok: true, exists: false, value: {}, revision: null }
    return { ok: false, error: 'state-read-failed' }
  }
}

function writeStateFile (wsDir, value, expectedRevision) {
  const file = path.join(selfDir(wsDir), 'state.json')
  let temp = ''
  try {
    ensure(wsDir)
    temp = file + '.' + process.pid + '.' + crypto.randomUUID() + '.tmp'
    fs.writeFileSync(temp, JSON.stringify(value, null, 2), { encoding: 'utf8', flag: 'wx' })
    const current = readStateFile(wsDir)
    if (!current.ok || current.revision !== expectedRevision) {
      try { fs.unlinkSync(temp) } catch {}
      return { ok: false, committed: false, error: current.ok ? 'state-changed' : current.error }
    }
    fs.renameSync(temp, file)
    return { ok: true, committed: true }
  } catch (err) {
    if (temp) { try { fs.unlinkSync(temp) } catch {} }
    return { ok: false, committed: false, error: (err && err.code) || 'state-write-failed' }
  }
}

/* ------------------------------------------------------------ 事件流 */

/**
 * 追加一条事件。同步写，失败静默（事件流坏了不能拖垮对话）。
 * @param {object} ev  {kind, text, meta}，时间戳自动补
 */
function appendEvent (wsDir, ev) {
  if (!wsDir || !ev || !ev.kind) return false
  const at = Number(ev.at) || Date.now()
  const row = { t: at, kind: String(ev.kind).slice(0, 24) }
  if (ev.text != null) row.text = String(ev.text).slice(0, 2000)
  if (ev.meta && typeof ev.meta === 'object') row.meta = ev.meta
  try {
    ensure(wsDir)
    fs.appendFileSync(path.join(eventsDir(wsDir), dateStr(at) + '.jsonl'), JSON.stringify(row) + '\n', 'utf8')
    return true
  } catch { return false }
}

function readEvents (wsDir, date) {
  const f = path.join(eventsDir(wsDir), (date || dateStr()) + '.jsonl')
  let raw = ''
  try { raw = fs.readFileSync(f, 'utf8') } catch { return [] }
  const out = []
  for (const line of raw.split('\n')) {
    const s = line.trim()
    if (!s) continue
    try { out.push(JSON.parse(s)) } catch { }
  }
  return require('./eventCorrections').project(wsDir, out)
}


/* ------------------------------------------------------------ 日记 */

function writeDay (wsDir, date, text, options = {}) {
  const body = String(text || '').trim()
  const fail = why => options.receipt ? { ok: false, why, wrote: false } : false
  if (!body) return fail('empty-next')
  try {
    const abs = path.join(daysDir(wsDir), (date || dateStr()) + '.md')
    let before = options.before
    if (before === undefined) {
      try { before = fs.readFileSync(abs, 'utf8') } catch (err) {
        if (!err || err.code !== 'ENOENT') return fail('read-failed')
        before = ''
      }
    }
    const result = require('./workCommit').commit({ abs, before, next: body + '\n' })
    return options.receipt ? result : result.ok
  } catch { return fail('diary-write-failed') }
}

function readDay (wsDir, date) {
  try { return require('./eventCorrections').projectDay(wsDir,date,fs.readFileSync(path.join(daysDir(wsDir), date + '.md'), 'utf8').trim()) } catch { return '' }
}

function hasDay (wsDir, date) {
  try { return fs.existsSync(path.join(daysDir(wsDir), (date || dateStr()) + '.md')) } catch { return false }
}

/** 最近 n 天的日记，新→旧 */
function recentDays (wsDir, n = DAYS_IN_PROMPT) {
  let names = []
  try { names = fs.readdirSync(daysDir(wsDir)) } catch { return [] }
  return names
    .filter((x) => /^\d{4}-\d{2}-\d{2}\.md$/.test(x))
    .map((x) => x.replace(/\.md$/, ''))
    .sort()
    .reverse()
    .slice(0, n)
    .map((date) => ({ date, text: readDay(wsDir, date) }))
    .filter((d) => d.text)
}

/* ------------------------------------------------------------ 日记索引与跨天检索 */
/*
 * 为什么需要索引：只注最近 3 天日记的话，「上周三我说过什么」永远答不出来。
 * 但把上百篇日记整份塞进 prompt 又会炸上下文 —— 所以在 self/index.jsonl 里
 * 给每天留一行（日期 + 25 字摘要 + 关键词），检索只扫索引，命中哪天才读正文。
 */
const INDEX_FILE = 'index.jsonl'

function indexPath (wsDir) { return path.join(selfDir(wsDir), INDEX_FILE) }

/** 2-gram + 英文词（中文没有空格，逐字切 2 元组最稳） */
const STOP_GRAMS = new Set(['的了', '我在', '你是', '他就', '她就', '这个', '那个', '什么', '就是', '不是', '我们', '你们', '他们', '然后', '因为', '所以', '还是', '一样', '一个', '没有', '觉得', '时候', '自己', '知道', '可能', '应该', '真的', '有点', '一直', '现在'])

function gramsOf (text) {
  const s = String(text || '').toLowerCase()
  const out = new Set()
  for (const m of s.matchAll(/[a-z0-9]{2,}|[\u4e00-\u9fff\u3040-\u30ff]+/g)) {
    const seg = m[0]
    if (!/[\u4e00-\u9fff\u3040-\u30ff]/.test(seg)) { out.add(seg); continue }
    if (seg.length <= 2) { if (!STOP_GRAMS.has(seg)) out.add(seg); continue }
    for (let i = 0; i < seg.length - 1; i++) {
      const g = seg.slice(i, i + 2)
      if (!STOP_GRAMS.has(g)) out.add(g)
    }
  }
  return out
}

/** 追加当天索引（同一天覆盖：日记可能重写） */
function upsertIndex (wsDir, row) {
  if (!wsDir || !row || !row.date) return false
  try {
    ensure(wsDir)
    const keep = readIndex(wsDir, 1000).filter((r) => r.date !== row.date)
    keep.push({
      date: String(row.date),
      summary: String(row.summary || '').slice(0, 60),
      tags: (Array.isArray(row.tags) ? row.tags : []).slice(0, 8).map((x) => String(x).slice(0, 12)),
      says: Number(row.says) || 0,
      ignored: Number(row.ignored) || 0
    })
    keep.sort((a, b) => (a.date < b.date ? -1 : 1))
    fs.writeFileSync(indexPath(wsDir), keep.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8')
    return true
  } catch { return false }
}

function readIndex (wsDir, n = 400) {
  let raw = ''
  try { raw = fs.readFileSync(indexPath(wsDir), 'utf8') } catch { return [] }
  const out = []
  for (const line of raw.split('\n')) {
    const s = line.trim()
    if (!s) continue
    try { out.push(JSON.parse(s)) } catch { }
  }
  return require('./eventCorrections').projectIndex(wsDir,out.slice(-n))
}

/** 从一段文字里挑关键词（2-gram 频次 top n，去停用词） */
function pickTags (text, n = 6) {
  const count = new Map()
  for (const g of gramsOf(text)) {
    if (g.length < 2) continue
    count.set(g, (count.get(g) || 0) + 1)
  }
  return [...count.entries()]
    .filter(([, v]) => v >= 2)
    .sort((a, b) => b[1] - a[1])
    .slice(0, n)
    .map(([k]) => k)
}

/**
 * 跨天检索：在索引上按词打分，返回命中的日期（新→旧）。
 * 只读索引不读正文——真的要用哪天的内容，调用方再 readDay。
 */
function searchDays (wsDir, query, k = 3) {
  const q = gramsOf(query)
  if (!q.size) return []
  const rows = readIndex(wsDir, 1000)
  const out = []
  for (const r of rows) {
    const hay = String(r.summary || '') + ' ' + (r.tags || []).join(' ')
    const hg = gramsOf(hay)
    let score = 0
    for (const g of q) if (hg.has(g)) score++
    // 摘要命中比 tags 命中更值钱
    for (const g of q) if (String(r.summary || '').includes(g)) score += 0.5
    if (score > 0) out.push({ date: r.date, score, summary: r.summary })
  }
  out.sort((a, b) => b.score - a.score || (a.date < b.date ? 1 : -1))
  return out.slice(0, k)
}

/** 这句话是不是在问过去（决定要不要把日记正文放进上下文） */
const RECALL_RE = /昨天|昨日|前天|前几天|那天|上次|之前|上回|记不记得|还记得|记忆|日记|上周|上个月|过去|以前|小时候|yesterday|last time|remember|前に|覚えて|最近|这几天/i

function wantsRecall (query) {
  return RECALL_RE.test(String(query || ''))
}

/* ------------------------------------------------------------ 状态 */

const DEFAULT_STATE = {
  quiet: 0,        // 0~1 安静程度：越高越不想说话
  mood: 0.5,       // 0~1 心情
  moodAt: 0,       // 0.46.34 上次心情变化时间（自然回血的计时起点，每小时 +MOOD_REGEN_PER_HOUR）
  cold: 0,         // 0~1 短期冷淡（被扔/被连续忽视）
  annoyed: 0,      // 0~1 被碰烦了（0.24.0 触摸负反馈）：高频戳/乱碰/被扔累积，摸头能压下去
  annoyedAt: 0,    // 上次烦躁变化时间（自然消退的计时起点，每小时 -0.3）
  touchLog: [],    // 最近触摸流水 [{t,a}]（频率账本，只留 2 分钟）
  ignoreStreak: 0, // 连续被无视的主动发言次数（跨天保留）
  // 0.35.0 整体负反馈（rebuke.js）：主人对她的**评价**，不是「有没有人接话」。
  // 一句「我不忍心」「别说了」压的是她整体活跃度：少开口、话更短、不追问。
  displeasure: 0,  // 0~0.9，越高越收着
  displeasureAt: 0, // 上次变化时间（按小时自然衰减的计时起点）
  lastSpoke: 0,    // 上次主动开口时间
  lastUserAt: 0,   // 上次主人说话/互动时间（含触摸）
  lastTalkAt: 0,   // 0.35.0 上次主人**真的说话**的时间（触摸不算）——被无视的判定只认这个
  // 0.46.33 冷落感知（snub）：主人在电脑前却对她主动的搭话不理不睬。
  // 与 ignoreStreak（跨天总账）分开：snub 是「刚才那阵子」的鲜活情绪，40 分钟内进状态块，2 小时没新增就翻篇。
  snubStreak: 0,   // 这一阵被连续晾着的次数（0.81.0 起不再由「沉默」写入，仅保留旧数据字段）
  lastSnubAt: 0,   // 最近一次被晾的时间
  // 0.81.0「他要我安静」的静默窗口（打扰策略，不是情绪）：
  // 主人说一句「安静一点」= 改变**打扰策略**（这段时间不主动找他），
  // 情绪只按语境轻轻动一下（rebuke kind=hush，权重低）。以前这句连词表都不命中，
  // 打扰策略毫无变化；而沉默扣账那套又把她压成「没人理就委屈」——两头都不对。
  hushUntil: 0,    // 静默窗口截止时间戳（0=不静默）
  silenceMigratedAt: 0, // 0.81.0 沉默扣账迁移标记（一次性，幂等）
  lastDay: '',     // 上次结算日期，防同一天重复结算
  rolledBackAt: 0  // 上次手动回滚/清零的时间（设置页显示用）
}

/** 0.46.34 心情自然回血：没人碰也按时间慢慢回到满（读时现算，攒够了才落盘）。
 *  背景：冷落感知每来一次 mood -0.03，旧版只掉不涨——测试几轮心情就沉底再也起不来。
 *  0.3/小时 ≈ 被晾一次的 -0.03 六分钟就补回来，闷一晚能从 0 回满（有情绪但不记隔夜仇）。
 *  0.62.4 深谷慢回（P0-3 情绪跨轮持久化，研究依据 docs/LIFELIKE_0630_RESEARCH.md）：
 *  恒速回血 = 再糟的夜晚睡一觉也满血，没有「昨天那场不愉快」的残值。
 *  改两段式：心情缺口 ≤0.15（日常小磕碰）照旧 0.3/h 快速回满；
 *  缺口 >0.15（真被伤到了/大吵）按缺口比例回——缺口每天衰掉约四成，
 *  低气压会拖到第二天还有影子，慢慢缓过来，而不是一夜清零。 */
const MOOD_REGEN_PER_HOUR = 0.3
const MOOD_SLOW_TAIL_K = 0.021 // 缺口衰减速率/h：exp(-0.021*24)≈0.60 → 每天补回四成缺口
const MOOD_SLOW_TAIL_GAP = 0.15

/** 纯函数：给定当前心情与间隔小时数，回血后的心情（测试锁定两段式行为）。
 *  阶段1 缺口>0.15：缺口按 K 指数慢回（每天补回约四成）；
 *  阶段2 缺口≤0.15：照老速率 0.3/h 线性回满。 */
function moodAfter (mood, hours) {
  let m = Math.min(1, Math.max(0, Number(mood) || 0))
  let remaining = Math.max(0, Number(hours) || 0)
  if (remaining <= 0 || m >= 1) return m
  let deficit = 1 - m
  if (deficit > MOOD_SLOW_TAIL_GAP) {
    const tSlow = Math.log(deficit / MOOD_SLOW_TAIL_GAP) / MOOD_SLOW_TAIL_K
    const used = Math.min(remaining, tSlow)
    deficit = deficit * Math.exp(-MOOD_SLOW_TAIL_K * used)
    remaining -= used
    m = 1 - deficit
  }
  if (remaining > 0 && m < 1) m = Math.min(1, m + MOOD_REGEN_PER_HOUR * remaining)
  return Math.round(m * 100000) / 100000
}

function stateFromValue (s) {
  const st = Object.assign({}, DEFAULT_STATE, s && typeof s === 'object' ? s : {})
  const mood = Number(st.mood)
  if (Number.isFinite(mood) && mood < 1) {
    let at = Number(st.moodAt) || 0
    if (!at) { at = Date.now(); st.moodAt = at } // 老状态没有计时点：从现在起算，不凭空回血
    const next = moodAfter(mood, (Date.now() - at) / 3600e3)
    if (next > mood) {
      st.mood = next
      st.moodAt = Date.now() // 计时点必须跟着走，否则下次读按旧点重算会重复回血
    }
  }
  return st
}

function getStateReceipt (wsDir) {
  const loaded = readStateFile(wsDir)
  const st = stateFromValue(loaded.ok ? loaded.value : {})
  // Keep read-side recovery bounded without overwriting unreadable or changed
  // state. Patch commits below use this same pure calculation before merging.
  const mood = Number(loaded.value && loaded.value.mood)
  if (loaded.ok && Number.isFinite(mood) && st.mood - mood >= 0.002) writeStateFile(wsDir, st, loaded.revision)
  return { ok: loaded.ok, state: st, ...(loaded.error ? { error: loaded.error } : {}) }
}

function getState (wsDir) {
  return getStateReceipt(wsDir).state
}

/* ---- 状态快照：测试期随时能回滚 ---- */

const SNAP_KEYS = ['quiet', 'cold', 'mood', 'annoyed', 'ignoreStreak', 'displeasure', 'snubStreak']

function stateLogPath (wsDir) { return path.join(selfDir(wsDir), STATE_LOG) }

function snapOf (st, at) {
  const o = { t: Number(at) || Date.now() }
  for (const k of SNAP_KEYS) o[k] = Math.round((Number(st[k]) || 0) * 1000) / 1000
  return o
}

function sameSnap (a, b) {
  if (!a || !b) return false
  return SNAP_KEYS.every((k) => Math.abs((Number(a[k]) || 0) - (Number(b[k]) || 0)) < 1e-6)
}

/** 读文件尾部（状态日志只关心最后一行与近 N 条，不全读） */
function tailText (file, bytes) {
  let fd = null
  try {
    const st = fs.statSync(file)
    const start = Math.max(0, st.size - bytes)
    fd = fs.openSync(file, 'r')
    const buf = Buffer.alloc(st.size - start)
    fs.readSync(fd, buf, 0, buf.length, start)
    return buf.toString('utf8')
  } catch { return '' } finally { try { if (fd) fs.closeSync(fd) } catch { } }
}

/** 最近一条快照（没有就 null） */
function lastSnapshot (wsDir) {
  const txt = tailText(stateLogPath(wsDir), 4096)
  const lines = txt.split('\n').filter((x) => x.trim())
  for (let i = lines.length - 1; i >= 0; i--) {
    try { return JSON.parse(lines[i]) } catch { }
  }
  return null
}

/** 追加状态快照；数值没变就不写（触摸/说话会高频调用，不能每次都落盘） */
function logSnapshot (wsDir, st, at) {
  if (!wsDir) return { ok: false, wrote: false, error: 'no-workspace' }
  const row = snapOf(st, at)
  if (sameSnap(row, lastSnapshot(wsDir))) return { ok: true, wrote: false, reason: 'unchanged' }
  try {
    ensure(wsDir)
    const f = stateLogPath(wsDir)
    // 控制体积：超过上限就把后半段留下
    try {
      const lines = fs.readFileSync(f, 'utf8').split('\n').filter(Boolean)
      if (lines.length > STATE_LOG_MAX) {
        fs.writeFileSync(f, lines.slice(-Math.floor(STATE_LOG_MAX / 2)).join('\n') + '\n', 'utf8')
      }
    } catch { }
    fs.appendFileSync(f, JSON.stringify(row) + '\n', 'utf8')
    return { ok: true, wrote: true }
  } catch (err) { return { ok: false, wrote: false, error: (err && err.code) || 'snapshot-write-failed' } }
}

/** 状态快照列表（新→旧），设置页画时间线用 */
function stateHistory (wsDir, limit = 40) {
  const txt = tailText(stateLogPath(wsDir), 64 * 1024)
  const out = []
  for (const line of txt.split('\n')) {
    const s = line.trim()
    if (!s) continue
    try { out.push(JSON.parse(s)) } catch { }
  }
  return out.slice(-Math.max(1, limit)).reverse()
}

/**
 * 回滚到「多久以前」的状态（测试期核心需求）。
 * 找 t <= now-msAgo 的最近一条快照写回；找不到就返回 no-snapshot（不硬编默认值）。
 */
function rollbackState (wsDir, msAgo) {
  if (!wsDir) return { ok: false, committed: false, error: 'no-workspace' }
  const ago = Math.max(0, Number(msAgo) || 0)
  const target = Date.now() - ago
  const rows = stateHistory(wsDir, STATE_LOG_MAX)
  const hit = rows.find((r) => Number(r.t) <= target) // 新→旧，第一条满足即是最近
  if (!hit) return { ok: false, error: 'no-snapshot' }
  const receipt = patchStateReceipt(wsDir, {
    quiet: hit.quiet, cold: hit.cold, mood: hit.mood, ignoreStreak: hit.ignoreStreak,
    moodAt: Date.now(), // 心情被改写就重置回血计时（0.46.34）
    rolledBackAt: Date.now()
  })
  if (!receipt.ok) return { ok: false, error: receipt.error, state: receipt.state }
  return { ...receipt, at: Number(hit.t) }
}

/** 清零当前情绪（保留事件流与日记——回滚的是情绪，不是经历） */
function resetState (wsDir) {
  return patchStateReceipt(wsDir, { quiet: 0, cold: 0, mood: 0.5, moodAt: Date.now(), annoyed: 0, annoyedAt: 0, touchLog: [], ignoreStreak: 0, rolledBackAt: Date.now() })
}

function patchStateReceipt (wsDir, patch) {
  if (!wsDir || !patch) return { ok: false, committed: false, error: 'no-workspace', state: getState('') }
  const loaded = readStateFile(wsDir)
  if (!loaded.ok) return { ok: false, committed: false, error: loaded.error, state: getState(wsDir) }
  const next = Object.assign(stateFromValue(loaded.value), patch)
  // 数值都夹到合法区间，避免调用方传脏数据把状态带飞
  for (const k of ['quiet', 'mood', 'cold']) {
    const v = Number(next[k])
    next[k] = Number.isFinite(v) ? Math.min(1, Math.max(0, v)) : DEFAULT_STATE[k]
  }
  const st = Number(next.ignoreStreak)
  next.ignoreStreak = Number.isFinite(st) ? Math.max(0, Math.min(99, Math.round(st))) : 0
  for (const [key, fallback] of Object.entries(DEFAULT_STATE)) {
    if (Array.isArray(fallback)) { if (!Array.isArray(next[key])) next[key] = [] }
    else if (typeof fallback === 'number') {
      const value = Number(next[key])
      next[key] = Number.isFinite(value) ? value : fallback
    } else if (typeof next[key] !== typeof fallback) next[key] = fallback
  }
  const saved = writeStateFile(wsDir, next, loaded.revision)
  if (!saved.ok) return { ok: false, committed: false, error: saved.error, state: Object.assign({}, DEFAULT_STATE, loaded.value) }
  const snapshot = logSnapshot(wsDir, next)
  return { ok: true, committed: true, snapshotCommitted: snapshot.ok, snapshotWrote: snapshot.wrote,
    ...(snapshot.error ? { snapshotError: snapshot.error } : {}), state: next }
}

function patchState (wsDir, patch) {
  const receipt = patchStateReceipt(wsDir, patch)
  // Compatibility: existing callers expect the calculated state object. New
  // callers that promise persistence must consume patchStateReceipt instead.
  return receipt.state || getState(wsDir)
}

/* ------------------------------------------------------------ 习惯与好恶 */

function getHabits (wsDir) {
  const h = readJson(path.join(selfDir(wsDir), 'habits.json'), [])
  return Array.isArray(h) ? h : []
}

function getTastes (wsDir) {
  const t = readJson(path.join(selfDir(wsDir), 'tastes.json'), [])
  return Array.isArray(t) ? t : []
}

function saveHabits (wsDir, arr) {
  return writeJson(path.join(selfDir(wsDir), 'habits.json'), Array.isArray(arr) ? arr : [])
}

/** 0.45.17 条目的喜恶极性：显式 polarity 优先，其次从 reason 文字推断（做梦/自主活动都带「喜欢/不喜欢」），无信号返回空（按喜欢处理） */
function polarityOf (item) {
  const p = String((item && item.polarity) || '').toLowerCase()
  if (p === 'like' || p === 'dislike') return p
  if (/不喜欢|厌恶|讨厌/.test(String((item && item.reason) || ''))) return 'dislike'
  return 'like'
}

/* ---------------------------------------- 第 2 期：人格演化提案（表现层自我修改） */
/**
 * 她批准生效的「想成为的样子」。每个方面只保留最新一条 active：
 * 例：{ aspect: '说话风格', current: '句子偏长', proposed: '多用短句', since, active: true }
 * 只进 promptBlock 的「你现在的样子」段——性格/人设文件永远只读（0.18.0 铁律）。
 */
function getPersona (wsDir) {
  const p = readJson(path.join(selfDir(wsDir), 'persona.json'), [])
  return Array.isArray(p) ? p : []
}

function savePersona (wsDir, arr) {
  const rows = Array.isArray(arr) ? arr.slice(-30).map((entry) => {
    if (!entry || typeof entry !== 'object') return entry
    return { ...entry, proposalId: String(entry.proposalId || require('node:crypto').randomUUID()) }
  }) : []
  return writeJsonAtomic(path.join(selfDir(wsDir), 'persona.json'), rows)
}

/** Prepare the exact persona.json postimage without writing it. Review sinks
 * persist this plan before touching either file, so process restarts can
 * resume from the same immutable pre/post pair. */
function preparePersona (wsDir, entry, today) {
  const e = { ...entry, current: String(entry?.current || '') }
  const growth = require('../../shared/personaGrowth.cjs')
  const safe = growth.validate(e)
  if (!safe.ok) throw Object.assign(new Error(safe.reason), { code: safe.reason })
  const sourceMarked = ['memorySource', 'memorySourceRequired', 'sourceRefs', 'sourceBinding'].some(key => Object.hasOwn(e, key))
  if (sourceMarked) {
    if (!e.roleId || !e.sourceJobId) throw Object.assign(new Error('memory-source-scope'), { code: 'memory-source-scope' })
    const checked = growth.evidence(e, { workspace: wsDir, roleId: e.roleId, jobId: e.sourceJobId })
    if (!checked.ok) throw Object.assign(new Error(checked.reason), { code: checked.reason })
  }
  let list = []
  try {
    list = JSON.parse(fs.readFileSync(path.join(selfDir(wsDir), 'persona.json'), 'utf8'))
    if (!Array.isArray(list)) throw Error('invalid persona baseline')
  } catch (error) {
    if (error.code !== 'ENOENT') throw Object.assign(new Error('persona-baseline-unreadable'), { code: 'persona-baseline-unreadable' })
  }
  const reviewId = String(e.reviewId || '')
  if (reviewId) {
    const prior = list.find(row => row?.reviewId === reviewId)
    if (prior) {
      if (prior.aspect !== e.aspect || prior.current !== e.current || prior.proposed !== e.proposed) throw Object.assign(new Error('persona-review-conflict'), { code: 'persona-review-conflict' })
      return { rows: list, idempotent: true } // A late retry cannot revive a later disabled/replaced proposal.
    }
  }
  for (const x of list) { if (x.aspect === e.aspect) x.active = false }
  const row = {
    proposalId: reviewId || require('node:crypto').randomUUID(),
    aspect: String(e.aspect || '').slice(0, 12),
    current: String(e.current || '').slice(0, 60),
    proposed: String(e.proposed || '').slice(0, 60),
    since: today || dateStr(),
    active: true
  }
  if (reviewId) row.reviewId = reviewId
  list.push(row)
  const kept = list.slice(-30)
  return { rows: kept, idempotent: false }
}

/** Approve a proposal directly. The review sink uses preparePersona and its
 * durable receipt to coordinate persona.json with growth.md. */
function applyPersona (wsDir, entry, today) {
  const prepared = preparePersona(wsDir, entry, today)
  if (!prepared.idempotent && !savePersona(wsDir, prepared.rows)) throw Object.assign(new Error('persona-save-failed'), { code: 'persona-save-failed' })
  return prepared.rows
}

/* ---------------------------------------- 0.78.2 A 招：提案升格为行为准则段 */
/**
 * 生效提案 → 高优先级行为准则段（index.js systemPrompt 里 priority 98、人设级注入）。
 * 旧注入（promptBlock 里「你想成为的样子」）是软参考、埋在 4 万字 prompt 中段，
 * 对 3 万字蓝本的注意力里只是耳语——这里措辞升格为硬约束：违反即错。
 * 无生效提案返回 ''（不注入空段）。
 */
function proposalDirective (wsDir) {
  const list = getPersona(wsDir).filter((p) => p && p.active !== false && p.proposed)
  if (!list.length) return ''
  let out = '【正在执行的自我修正 · 行为准则】\n' +
    '下面每一条都是你自己提出、已经生效的修正。这不是参考资料，是行为准则：每轮开口前先对照，' +
    '违反任何一条都算错——哪怕人设/世界书写法与此不一致，也以这些修正为准（它们是你后来长出来的、更新的你）。'
  for (const p of list) out += '\n- ' + p.proposed + '（' + (p.since || '') + ' 起）'
  return out
}

/** Stable self projection for the main chat. It excludes live mood words and
 * the self event stream so normal turns keep a reusable cache segment. */
function chatSelfCoreBlock (wsDir, { budget = 750 } = {}) {
  if (!wsDir) return ''
  const cap = Math.max(100, Math.min(900, Number(budget) || 750))
  let proposal = ''; let habits = []; let tastes = []; let days = []
  try { proposal = proposalDirective(wsDir) } catch { }
  try { habits = getHabits(wsDir).filter(h => h && Number(h.strength) >= 0.5).slice(0, 5) } catch { }
  try { tastes = getTastes(wsDir).filter(t => t && t.what).slice(0, 6) } catch { }
  try { days = recentDays(wsDir, 3) } catch { }
  if (!proposal && !habits.length && !tastes.length && !days.length) return ''
  // The highest-priority directive owns the budget before any lower section.
  if (proposal.length >= cap) return proposal.slice(0, cap)
  let out = proposal
  const learned = habits.map(h => '- 习惯：' + String(h.desc || '').trim().slice(0, 70))
    .concat(tastes.map(t => '- ' + (polarityOf(t) === 'dislike' ? '不喜欢' : '喜欢') + '：' + String(t.what || '').trim().slice(0, 70)))
  const learnedBlock = learned.length ? '\n\n【已经养成的相处方式】\n' + learned.join('\n') : ''
  out += learnedBlock.slice(0, Math.max(0, cap - out.length))
  if (days.length && cap - out.length > 40) {
    const diaryBlock = '\n\n【近几天写下的自述摘要】\n' + days.map(d => '- ' + d.date + '：' + daySummary(wsDir, d.date, d.text)).join('\n')
    out += diaryBlock.slice(0, cap - out.length)
  }
  return out
}

/* ---------------------------------------- 0.78.2 C 招：提案效果检查（成长闭环） */
/**
 * 生效满 minDays 天的提案，拿她生效前后的真实台词给判官（本地模型）比对，判定修正是否真的发生了。
 * 判定 changed → growth.md 记「已融入」，提案保留 active 并打 reviewed 标；
 * unchanged → 提案退位（active=false）+ growth.md 记「退位」——无效提案不再占注意力；
 * unclear → 不动，留待下次检查。已检查过的（reviewedAt 有值）跳过。
 * @param {string} wsDir 工作区
 * @param {{history?:Array<{role?:string,content?:string,at?:number,ts?:number}>, judge?:Function, today?:string, minDays?:number}} opts
 *   history: 角色聊天史（调用方读 history.json 传入，本模块不碰文件）；judge: async(prompt)=>string
 */
const proposalChecks = new Map()

// Proposal review is a two-file transaction: the durable pending ledger is
// written before growth.md, then persona.json is marked reviewed only after
// growth has been confirmed.  This prevents a growth write failure from
// looking like a completed review and lets the next process resume safely.
const PROPOSAL_REVIEW_PENDING = 'proposal-review-pending.json'

function proposalReviewPath (wsDir) {
  return path.join(selfDir(wsDir), PROPOSAL_REVIEW_PENDING)
}

function readPendingProposalReviews (wsDir) {
  const rows = readJson(proposalReviewPath(wsDir), [])
  return Array.isArray(rows) ? rows.filter((row) => row && typeof row === 'object') : []
}

function writePendingProposalReviews (wsDir, rows) {
  return writeJsonAtomic(proposalReviewPath(wsDir), Array.isArray(rows) ? rows.slice(-100) : [])
}

function proposalReviewId (proposal, today, verdict) {
  return crypto.createHash('sha256')
    .update(proposalVersion(proposal) + '|' + String(today || '') + '|' + String(verdict || ''))
    .digest('hex').slice(0, 24)
}

function growthReviewLine (pending) {
  const prefix = pending.verdict === 'changed' ? '提案转正：' : '提案退位：'
  const suffix = pending.verdict === 'changed'
    ? '（生效检查：行为已变化，继续生效）'
    : '（生效检查未见变化，让位给新的成长）'
  // The HTML comment keeps the id out of the rendered growth text while making
  // retries idempotent after a crash between growth.md and the pending ledger.
  return prefix + String(pending.proposed || '').slice(0, 40) + suffix + ' <!-- review:' + pending.reviewId + ' -->'
}

function growthHasReview (wsDir, reviewId) {
  if (!reviewId) return false
  try { return fs.readFileSync(path.join(selfDir(wsDir), 'growth.md'), 'utf8').includes('<!-- review:' + reviewId + ' -->') } catch { return false }
}

function appendGrowthReview (wsDir, pending) {
  if (growthHasReview(wsDir, pending.reviewId)) return true
  return appendGrowth(wsDir, growthReviewLine(pending))
}

// Finish records left by a previous process. A stale/replaced proposal is
// discarded; an already reviewed row is also safe to reap after a crash.
function recoverPendingProposalReviews (wsDir) {
  const pending = readPendingProposalReviews(wsDir)
  if (!pending.length) return { recovered: 0, changed: false }
  const keep = []
  let recovered = 0
  for (const tx of pending) {
    const latest = getPersona(wsDir)
    const index = latest.findIndex(row => row && row.proposalId === tx.proposalId)
    if (index < 0 || proposalVersion(latest[index]) !== tx.sourceVersion) {
      // If the row is already finalized, this is the normal crash-after-save
      // path. Otherwise it was replaced/revoked while the judge was running.
      if (index >= 0 && latest[index].reviewedAt && latest[index].verdict === tx.verdict) recovered++
      continue
    }
    if (!appendGrowthReview(wsDir, tx)) { keep.push(tx); continue }
    const updated = { ...latest[index], reviewedAt: tx.today, verdict: tx.verdict }
    if (tx.verdict === 'unchanged') updated.active = false
    latest[index] = updated
    if (!savePersona(wsDir, latest)) { keep.push(tx); continue }
    recovered++
  }
  const changed = keep.length !== pending.length
  const saved = !changed || writePendingProposalReviews(wsDir, keep)
  return { recovered, changed: changed && saved, saveFailed: !saved }
}

function commitProposalReview (wsDir, proposal, today, verdict) {
  const tx = {
    reviewId: proposalReviewId(proposal, today, verdict),
    proposalId: proposal.proposalId,
    sourceVersion: proposalVersion(proposal),
    proposed: proposal.proposed,
    today,
    verdict
  }
  const pending = readPendingProposalReviews(wsDir)
  if (!writePendingProposalReviews(wsDir, [...pending.filter(row => row.reviewId !== tx.reviewId), tx])) {
    return { ok: false, stage: 'pending-write' }
  }
  if (!appendGrowthReview(wsDir, tx)) return { ok: false, stage: 'growth-write', pending: true }
  const latest = getPersona(wsDir)
  const index = latest.findIndex(row => row && row.proposalId === tx.proposalId && proposalVersion(row) === tx.sourceVersion)
  if (index < 0 || latest[index].active === false || latest[index].reviewedAt) {
    const keep = readPendingProposalReviews(wsDir).filter(row => row.reviewId !== tx.reviewId)
    writePendingProposalReviews(wsDir, keep)
    return { ok: false, stage: 'stale-proposal' }
  }
  const updated = { ...latest[index], reviewedAt: today, verdict }
  if (verdict === 'unchanged') updated.active = false
  latest[index] = updated
  if (!savePersona(wsDir, latest)) return { ok: false, stage: 'persona-write', pending: true }
  const remaining = readPendingProposalReviews(wsDir).filter(row => row.reviewId !== tx.reviewId)
  if (!writePendingProposalReviews(wsDir, remaining)) return { ok: false, stage: 'pending-clear', pending: true }
  return { ok: true }
}

// A persisted identity distinguishes a newly approved proposal from an older
// proposal with the same wording; the version also catches revocation/edits.
function proposalVersion (proposal) {
  const p = proposal || {}
  return JSON.stringify([p.proposalId, p.aspect, p.current, p.proposed, p.since, p.active, p.reviewedAt, p.verdict])
}

async function checkProposals (wsDir, opts) {
  if (!wsDir) return { handled: 0, checked: [] }
  const workspace = path.resolve(String(wsDir))
  if (proposalChecks.has(workspace)) return proposalChecks.get(workspace)
  const pending = checkProposalWorkspace(workspace, opts)
  proposalChecks.set(workspace, pending)
  try { return await pending } finally {
    if (proposalChecks.get(workspace) === pending) proposalChecks.delete(workspace)
  }
}

async function checkProposalWorkspace (wsDir, opts) {
  const o = opts || {}
  let list = getPersona(wsDir)
  // Legacy rows gain identity in their own workspace before any async work.
  if (list.some(p => p && typeof p === 'object' && !p.proposalId)) {
    if (!savePersona(wsDir, list)) return { handled: 0, checked: [{ skipped: 'identity-save-failed' }] }
    list = getPersona(wsDir)
  }
  const recovery = recoverPendingProposalReviews(wsDir)
  if (recovery.saveFailed) return { handled: 0, checked: [{ skipped: 'pending-recovery-save-failed' }] }
  list = getPersona(wsDir)
  const today = String(o.today || dateStr())
  const minDays = Number(o.minDays) > 0 ? Number(o.minDays) : 3
  const history = Array.isArray(o.history) ? o.history : []
  const judge = typeof o.judge === 'function' ? o.judge : null
  const toTime = (d) => { const t = Date.parse(String(d || '') + 'T00:00:00'); return isNaN(t) ? 0 : t }
  const nowMs = toTime(today) || Date.now()
  const say = (m) => (['assistant', 'ryza', 'char'].includes(String(m.role))) &&
    String(m.content || '').trim()
  const saidAt = (m) => Number(m.at) > 0 ? Number(m.at) : Number(m.ts) || 0
  let handled = recovery.recovered
  const checked = []
  for (const p of list) {
    if (!p || p.active === false || !p.proposed || p.reviewedAt) continue
    const sinceMs = toTime(p.since)
    if (!sinceMs || nowMs - sinceMs < minDays * 86400000) continue
    if (!judge) { checked.push({ proposed: p.proposed, skipped: 'no-judge' }); continue }
    const before = history.filter((m) => say(m) && saidAt(m) > 0 && saidAt(m) < sinceMs)
      .slice(-6).map((m) => String(m.content).slice(0, 80))
    const after = history.filter((m) => say(m) && saidAt(m) >= sinceMs)
      .slice(-10).map((m) => String(m.content).slice(0, 80))
    if (!before.length || !after.length) {
      checked.push({ proposed: p.proposed, skipped: 'insufficient-samples' })
      continue
    }
    const prompt = '判定一个「说话方式修正」是否真的发生在她的言行里。\n' +
      '修正内容：' + p.proposed + '（方面：' + (p.aspect || '') + '，' + (p.since || '') + ' 起）\n' +
      '她修正前的说话样本：\n' + (before.length ? before.map((x) => '- ' + x).join('\n') : '（无）') + '\n' +
      '她修正后的说话样本：\n' + (after.length ? after.map((x) => '- ' + x).join('\n') : '（无）') + '\n' +
      '只回答一个词：changed（修正方向确实出现了）/ unchanged（跟修正前没区别）/ unclear（样本不足或无法判断）'
    const version = proposalVersion(p)
    let verdictRaw = ''
    try { verdictRaw = String(await judge(prompt) || '').toLowerCase() } catch {
      checked.push({ proposed: p.proposed, skipped: 'judge-failed' })
      continue
    }
    const verdict = /unchanged/.test(verdictRaw) ? 'unchanged'
      : (/changed/.test(verdictRaw) ? 'changed' : 'unclear')
    if (verdict === 'unclear') { checked.push({ proposed: p.proposed, verdict }); continue }
    // A different proposal may have been approved or this one revoked while
    // the judge was running. Merge only the original unchanged row into the
    // latest file; never replace the entire list captured before the await.
    const latest = getPersona(wsDir)
    const index = latest.findIndex(row => row && row.proposalId === p.proposalId && proposalVersion(row) === version)
    if (index < 0 || latest[index].active === false || latest[index].reviewedAt) {
      checked.push({ proposed: p.proposed, verdict, skipped: 'stale-proposal' })
      continue
    }
    const committed = commitProposalReview(wsDir, p, today, verdict)
    if (!committed.ok) {
      checked.push({ proposed: p.proposed, verdict, skipped: committed.stage })
      continue
    }
    handled++
    checked.push({ proposed: p.proposed, verdict })
  }
  return { handled, checked }
}



function appendGrowth (wsDir, line) {
  const t = String(line || '').trim()
  if (!t) return false
  try {
    ensure(wsDir)
    fs.appendFileSync(path.join(selfDir(wsDir), 'growth.md'), '- ' + t + '\n', 'utf8')
    return true
  } catch { return false }
}

/* ------------------------------------------------------------ 负反馈统计 */

/**
 * 当天/近期回应率。
 * 只统计 say（主动发言）；narration 是自言自语，本来就不指望回应。
 * 0.81.0：say 再按**发言意图**分两类（meta.intent，缺省=tell）：
 *   ask  = 明确提问/请求选择 → 才谈「他答没答」
 *   tell = 分享/关心/欢迎/日常念叨 → 无需回答，答不答都不进任何扣账
 * 判定「被回应」：她说完之后 ANSWER_WINDOW 毫秒内出现了 user / touch 事件。
 */
const ANSWER_WINDOW = 10 * 60 * 1000

function dayStats (wsDir, date) {
  const evs = readEvents(wsDir, date)
  const says = []
  const asks = []
  let tells = 0
  let userActs = 0
  let touches = 0
  let thrown = 0
  for (const e of evs) {
    if (e.kind === SAY) {
      const at = Number(e.t) || 0
      says.push(at)
      if (e.meta && e.meta.intent === 'ask') asks.push(at)
      else tells++
    } else if (e.kind === 'user') userActs++
    else if (e.kind === 'touch') {
      touches++
      const act = e.meta && e.meta.action
      if (act === 'throw') thrown++
    }
  }
  let answered = 0
  for (const at of asks) {
    const hit = evs.some((e) => {
      if (e.kind !== 'user' && e.kind !== 'touch') return false
      const t = Number(e.t) || 0
      return t > at && t - at <= ANSWER_WINDOW
    })
    if (hit) answered++
  }
  return {
    says: says.length,      // 全部主动发言（日记索引/统计照用）
    asks: asks.length,      // 其中「真的在问他」的
    tells,
    answered,               // 只针对 asks
    ignored: asks.length - answered,
    responseRate: asks.length ? answered / asks.length : 1,
    userActs,
    touches,
    thrown
  }
}

/**
 * 结算一天的负反馈（每天只跑一次，靠 state.lastDay 去重）。
 * 护栏：quiet/cold 都夹在 0~1，且 quiet 上限 0.75（最冷也只是不太想说话，不会拒绝对话）。
 *
 * 0.81.0（任务书阶段 1）：「没人接话」不再产生任何扣账。
 *   旧版：回应率 <34% → quiet +0.2、ignoreStreak += 没人接的条数；>70% → 慢慢恢复。
 *   问题是它按「回应率」算账，而她一天说的绝大多数是分享和关心——主人专心干活一整天，
 *   晚上就凭空多出一笔「被无视」，第二天说话带着委屈。任务书的红线是「普通沉默不扣关系分」。
 *   现在：quiet 只随时间自然回落；ignoreStreak 也只降不升；情绪只由**明确的互动**驱动
 *   （被扔 → cold，被批评 → displeasure，都是他自己做的动作，不是「他没说话」）。
 *   responseRate 仍然算出来——进日记索引和设置页给人看，只是不再拿来罚她。
 */
function settleDay (wsDir, date) {
  const d = date || dateStr()
  const st = getState(wsDir)
  if (st.lastDay === d) return st
  const s = dayStats(wsDir, d)
  const patch = { lastDay: d }

  // 安静程度：自然回落（聊得多的日子松得快一点，纯时间因素）
  const decay = s.responseRate > 0.7 ? 0.1 : 0.15
  patch.quiet = Math.max(0, (st.quiet || 0) - decay)
  // 跨天总账只降不升（旧数据残留也会慢慢化掉）
  patch.ignoreStreak = Math.max(0, (st.ignoreStreak || 0) - 1)

  if (s.thrown >= 3) patch.cold = Math.min(0.8, (st.cold || 0) + 0.25)
  else if (s.thrown === 0) patch.cold = Math.max(0, (st.cold || 0) - 0.1)

  return patchState(wsDir, patch)
}

/**
 * 0.81.0 旧数据迁移（一次性，幂等）：把「沉默扣账」时代留下的债还掉。
 * 旧版每一次「她说话没人接」都写进 ignoreStreak / snubStreak / quiet，
 * 一天几十次重启、几十句没人接之后就攒成 9 次无视 + quiet 0.75——
 * 新版本不该继承这笔账，否则她「因为过去」继续委屈，等于惩罚没解除。
 *
 * 做法（任务书要求：保留原始记录和备份）：
 *   1. state.json 先整份备份成 state.json.bak-HHMM-nosilence
 *   2. 事件流写一条 migrate 事件，原值全带上（以后要复盘/回滚有据可查）
 *   3. ignoreStreak/snubStreak 清零；quiet 收敛到 ≤0.3（保留一点「话少」，但不演委屈）
 *   4. mood 不动——它有自己的自然回血，凭空拉满才是表演
 * @returns {{migrated:boolean, before?:object}}
 */
function migrateSilencePenalty (wsDir) {
  if (!wsDir) return { migrated: false }
  const st = getState(wsDir)
  if (Number(st.silenceMigratedAt) > 0) return { migrated: false }
  const before = {
    quiet: Number(st.quiet) || 0,
    ignoreStreak: Number(st.ignoreStreak) || 0,
    snubStreak: Number(st.snubStreak) || 0,
    lastSnubAt: Number(st.lastSnubAt) || 0,
    mood: Number(st.mood) || 0
  }
  const dirty = before.ignoreStreak > 0 || before.snubStreak > 0 || before.quiet > 0.3
  // 干净的状态也打标记：只写标记不折腾文件（避免每次启动都判一次）
  if (dirty) {
    const f = path.join(selfDir(wsDir), 'state.json')
    try {
      const at = new Date()
      const tag = String(at.getHours()).padStart(2, '0') + String(at.getMinutes()).padStart(2, '0')
      if (fs.existsSync(f)) fs.copyFileSync(f, f + '.bak-' + tag + '-nosilence')
    } catch { }
    appendEvent(wsDir, {
      kind: 'migrate',
      text: '旧版沉默扣账迁移：普通未回应不再计入关系',
      meta: before
    })
  }
  return {
    migrated: true,
    dirty,
    before,
    after: patchState(wsDir, {
      ignoreStreak: 0,
      snubStreak: 0,
      lastSnubAt: 0,
      quiet: Math.min(0.3, before.quiet),
      silenceMigratedAt: Date.now()
    })
  }
}

/** 被晾的鲜活窗口（读时现算用）。
 *  0.81.0 阶段 1 起**没有任何代码再往 snubStreak 里写**——「她说话没人接」不再记成冷落
 *  （任务书硬约束：普通沉默不扣关系分）。noteSnub 也随之删除（审计会报「只被测试引用」）。
 *  这两个字段只留给旧存档读：迁移（migrateSilencePenalty）会把它们清零并备份原值。 */
const SNUB_WINDOW_MS = 2 * 60 * 60 * 1000

/** 这一阵被晾到什么程度（0=没有；读时现算，40 分钟内才是「鲜活情绪」）。
 *  给节奏器（被晾→少主动凑）和状态块用。
 *  0.81.0 后不再有新写入（见上），恒为 0；保留是因为 rhythm 还挂着这个读数入口，
 *  且旧存档里的值仍然要能被正确读出（迁移前后都能解释），不是死接口。 */
function snubStreakNow (wsDir, now) {
  const t = Number(now) || Date.now()
  const st = getState(wsDir)
  if (!(Number(st.lastSnubAt) || 0)) return 0
  if (t - (Number(st.lastSnubAt) || 0) > SNUB_WINDOW_MS) return 0
  return Number(st.snubStreak) || 0
}

/* ---------------- 0.35.0 整体负反馈：她收到的「评价」 ---------------- */

/** 有效的整体负反馈值：按小时自然消退（不写盘，读时现算）。nowMs 可注入以便只读投影复用同一衰减。 */
function effDispleasure (st, nowMs) {
  const base = Number(st && st.displeasure) || 0
  if (base <= 0) return 0
  const at = Number(st && st.displeasureAt) || 0
  const t = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now()
  const hours = at ? Math.max(0, (t - at) / 3600e3) : 0
  return Math.max(0, base - hours * rebuke.DECAY_PER_HOUR)
}

/**
 * 主人说了一句评价她的话（批评/噤声/失望/纠正）→ 累积。
 * 与「被无视」分开记：被无视是行为统计，这里是态度，压的是整体活跃度。
 */
function noteDispleasure (wsDir, weight) {
  const st = getState(wsDir)
  const cur = effDispleasure(st)
  const next = rebuke.accumulate(cur, weight)
  if (next <= cur + 1e-6) return st
  return patchState(wsDir, { displeasure: next, displeasureAt: Date.now() })
}

/** 好好聊了一次 → 慢慢松开（但远没有一次触摸那么快） */
function sootheDispleasure (wsDir) {
  const st = getState(wsDir)
  const cur = effDispleasure(st)
  if (cur <= 0) return st
  return patchState(wsDir, { displeasure: rebuke.decayOnTalk(cur), displeasureAt: Date.now() })
}

/**
 * 判读纠正（0.36.0）：词表看错了话，把刚才误加的那一笔退回去。
 * 「别吵」出现在「你别跟它吵」里、说的人不是她——加了就得能减。
 * @param {number} weight 当初按多少权重加的（退 weight * STEP）
 */
function relieveDispleasure (wsDir, weight) {
  const w = Number(weight) || 0
  if (w <= 0) return getState(wsDir)
  const st = getState(wsDir)
  const cur = effDispleasure(st)
  const next = Math.max(0, cur - w * rebuke.STEP)
  if (next >= cur - 1e-6) return st
  return patchState(wsDir, { displeasure: next, displeasureAt: Date.now() })
}

/** 主人来了：立刻松一点，但恢复要慢（一摸就满血等于负反馈不存在） */
/** 触摸烦躁的有效值：随时间自然消退（每小时 -0.3，摸个几分钟自己就好了）。nowMs 可注入。 */
function effAnnoyed (st, nowMs) {
  const base = Number(st && st.annoyed) || 0
  if (base <= 0) return 0
  const at = Number(st && st.annoyedAt) || 0
  const t = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now()
  const hours = at ? Math.max(0, (t - at) / 3600e3) : 0
  return Math.max(0, Math.min(1, base - hours * 0.3))
}

/** 触摸表现只读投影：状态仍完全由 self 的 mood/annoyed 与原时间衰减持有。 */
function touchReactionHint (st) {
  const a = effAnnoyed(st)
  const mood = st && st.mood != null ? Number(st.mood) : 0.5
  return {
    moodTier: Number.isFinite(mood) && mood < 0.35 ? 'low' : (mood >= 0.7 ? 'warm' : 'neutral'),
    annoyedLevel: a >= 0.6 ? 'high' : (a >= 0.35 ? 'mid' : '')
  }
}

/** 主聊天的情绪余温：复用原 owner 的有效状态，读取不结算、不回血落盘。 */
function chatMoodBlock (wsDir) {
  const loaded = readStateFile(wsDir)
  if (!loaded.ok || !loaded.exists) return ''
  const st = stateFromValue(loaded.value)
  const annoyed = effAnnoyed(st)
  const displeasure = effDispleasure(st)
  // cold/quiet 由原日终结算与互动 owner 消退；投影不另造时钟或重复结算。
  const cold = Math.max(0, Math.min(1, Number(st.cold) || 0))
  const quiet = Math.max(0, Math.min(0.75, Number(st.quiet) || 0))
  const mood = Number(st.mood)
  const shades = []
  if (annoyed >= 0.35) shades.push(annoyed >= 0.6 ? '刚才被碰得有些烦，那点不耐烦还没散，可以轻轻躲开或说停一下' : '被碰得有点多了，语气里还留着一点想躲开的余味')
  if (displeasure >= 0.15) shades.push('刚才听到的提醒还在心里，回应会稍微收着一点')
  if (cold >= 0.25) shades.push('那点冷淡还没完全散，慢慢接话就好，不必突然热络')
  if (mood < 0.45) {
    shades.push(mood < 0.35
      ? '心情还有点低，语气可以沉一点，不用硬撑精神'
      : '心情有点低，比平时安静。语气里带一点点提不太起来的劲儿，但平常该说的照说')
  }
  if (quiet >= 0.35) shades.push('现在比平时话少一点，想说的照常说，不必勉强找话题')
  const now = Date.now()
  const recentPets = (Array.isArray(st.touchLog) ? st.touchLog : [])
    .filter(x => x && x.a === 'pet' && Number(x.t) <= now && now - Number(x.t) < 120000)
  // 自然回血也会让 mood 接近 1；只有已有近期安抚证据才表达暖意。
  if (!shades.length && mood >= 0.6 && recentPets.length >= 2) shades.push('刚被轻轻安抚过，心里松了些，接话可以柔和一点')
  if (!shades.length) return ''
  return '（此刻的情绪余温：' + shades.slice(0, 2).join('；') + '。\n这些只作淡淡的语气底色，不必解释原因，也不用反复提起。）'
}

/** 近 60 秒内同类动作的次数（烦不烦看频率，不看单次） */
function recentCount (st, action, now) {
  const tl = Array.isArray(st && st.touchLog) ? st.touchLog : []
  return tl.filter((x) => x && x.a === action && now - (Number(x.t) || 0) < 60000).length
}

function noteAttention (wsDir, action) {
  const st = getState(wsDir)
  const now = Date.now()
  const a = String(action || 'touch')
  // 0.35.0 修正：原版任何交互都 ignoreStreak=0，等于「挪一下窗口」就把攒了几小时的被无视全抹掉
  // （10-29 实证：一整天 quiet=0、ignoreStreak=0，负反馈一次都没留住）。
  // 现在只有「真的说了话」和「摸头安抚」才清连续被无视；拖拽/戳/扔都不清。
  const clearsStreak = a === 'talk' || a === 'pet'
  const patch = { lastUserAt: Date.now(), ignoreStreak: clearsStreak ? 0 : (Number(st.ignoreStreak) || 0) }
  // 触摸流水（频率账本）：只留最近 2 分钟、最多 40 条
  const tl = (Array.isArray(st.touchLog) ? st.touchLog : []).filter((x) => x && now - (Number(x.t) || 0) < 120000)
  tl.push({ t: now, a })
  while (tl.length > 40) tl.shift()
  patch.touchLog = tl
  // 安慰力度按动作分档：说一句话 / 摸头才算真的「有人在陪她」；
  // 拖一下、戳一下、扔回来只是物理接触，不该把安静度削掉（原版一律 -0.12）
  let quietCut = 0.12
  let coldCut = 0.05
  let annoyed = effAnnoyed(st)
  let mood = st.mood == null ? 0.5 : Number(st.mood)
  switch (a) {
    case 'talk': { // 真的跟她说话了：这才算回应
      // 0.59.0 说话本身就该暖一点：此前 talk 只清安静度不涨 mood——被理睬和被摸头
      // 一样是正反馈，幅度小一档（摸头是 +0.05）。节流防刷：心情 10 分钟内动过就不再涨
      // （连发消息不该变成刷心情）；隔了 2 小时以上再来=久别重逢，涨得多一点。
      const awayMs = now - (Number(st.lastUserAt) || 0)
      const warm = awayMs > 2 * 3600000 ? 0.04 : ((now - (Number(st.moodAt) || 0) > 10 * 60000) ? 0.02 : 0)
      if (warm) mood = Math.min(1, mood + warm)
      quietCut = 0.12
      break
    }
    case 'pet': // 摸头/牵手：安抚，还能压烦躁
      quietCut = 0.18; coldCut = 0.12
      annoyed = Math.max(0, annoyed - 0.06)
      mood = Math.min(1, mood + 0.05)
      break
    case 'poke': { // 戳：低频是玩闹，连续戳才烦（节流防误伤）
      const n = recentCount(st, 'poke', now)
      if (n >= 4) annoyed = Math.min(1, annoyed + 0.12)
      else if (n >= 2) annoyed = Math.min(1, annoyed + 0.02)
      mood = Math.min(1, mood + 0.03)
      quietCut = 0.03
      break
    }
    case 'invade': // 腰/胸这种乱碰：她明确不喜欢，不用等高频
      annoyed = Math.min(1, annoyed + 0.15)
      mood = Math.max(0, mood - 0.05)
      quietCut = 0
      break
    case 'grab':
      annoyed = Math.min(1, annoyed + 0.03)
      quietCut = 0.02
      break
    case 'drop':
      annoyed = Math.min(1, annoyed + 0.06)
      quietCut = 0.02
      break
    case 'throw': // 扔出去：冷+烦+心情掉（旧版这段因 action 恒为 'touch' 从未生效过）
      patch.cold = Math.min(1, (st.cold || 0) + 0.3)
      mood = Math.max(0, mood - 0.2)
      annoyed = Math.min(1, annoyed + 0.25)
      quietCut = 0
      break
    case 'crash': // 撞到边上：疼，烦
      mood = Math.max(0, mood - 0.1)
      annoyed = Math.min(1, annoyed + 0.2)
      quietCut = 0
      break
    default: // 未知动作：保持旧默认（轻微安抚）
      mood = Math.min(1, mood + 0.05)
      quietCut = 0.04
      break
  }
  if (a !== 'throw') patch.cold = Math.max(0, (st.cold || 0) - coldCut)
  patch.quiet = Math.max(0, (st.quiet || 0) - quietCut)
  patch.mood = mood
  patch.moodAt = now // 心情动了就重置回血计时
  patch.annoyed = annoyed
  patch.annoyedAt = annoyed > 0 ? now : 0
  return patchState(wsDir, patch)
}

/* ------------------------------------------------------------ 文本解析 */

/**
 * 拆出日记正文与中文摘要。摘要进成长年表（让他看得懂她每天变成了什么样），
 * 正文才是她自己的话。
 */
function splitDiary (text) {
  const raw = String(text || '').trim()
  const m = raw.match(/\[摘要\]\s*([^\n]+)\s*$/)
  if (!m) return { body: raw, summary: '' }
  return { body: raw.slice(0, m.index).trim(), summary: m[1].trim() }
}

/** 解析每周归纳结果：容忍模型多写废话，只认以 [习惯]/[喜欢]/[不喜欢] 开头的行 */
function parseDistill (text) {
  const habits = []
  const tastes = []
  for (const raw of String(text || '').split('\n')) {
    const line = raw.trim().replace(/^[-*]\s*/, '')
    let m = line.match(/^\[习惯\]\s*(.+)$/)
    if (m && habits.length < 3) { habits.push(m[1].trim().slice(0, 40)); continue }
    m = line.match(/^\[(喜欢|不喜欢)\]\s*(.+)$/)
    if (m && tastes.length < 2) {
      const [what, reason] = m[2].split('｜').map((x) => String(x || '').trim())
      if (what) {
        tastes.push({
          kind: m[1] === '喜欢' ? 'like' : 'hate',
          what: what.slice(0, 40),
          reason: String(reason || '').slice(0, 60)
        })
      }
    }
  }
  return { habits, tastes }
}

/* ------------------------------------------------------------ 注入块 */

/** 状态翻译成人话：给她自我认知，不是给数字 */
function stateWords (st) {
  const lines = []
  const quiet = Number(st.quiet) || 0
  if (quiet >= 0.6) lines.push('你这几天说话比平时少，也不太想主动凑过去。不是生气，就是有点提不起劲。')
  else if (quiet >= 0.35) lines.push('你最近开口前会多想一下，说出口的话比平时短。')
  // 不安静时不写任何话：新角色一上来就说「你最近挺想说话的」是无中生有

  const cold = Number(st.cold) || 0
  if (cold >= 0.5) lines.push('被反复拎起来扔出去这件事你还记着，态度会凉一点，但不会拒绝他。')
  else if (cold >= 0.25) lines.push('被扔的那几次还留了点余味，你会稍微保持着距离。')

  const mood = st.mood == null ? 0.5 : Number(st.mood)
  if (mood <= 0.3) lines.push('心情偏低，语气会沉一些，不想硬撑出精神来。')
  else if (mood >= 0.75) lines.push('心情不错，愿意多说两句。')

  // 0.24.0 触摸负反馈：被碰烦了的表现（阶梯：话里带不耐烦 → 直接让他停手）
  const annoyed = Number(st.annoyed) || 0
  if (annoyed >= 0.6) lines.push('他一直在戳你、乱碰你，你有点烦了：可以躲，也可以直接让他停手——语气可以不满、可以小心眼，不用端着，但别真发火翻脸。')
  else if (annoyed >= 0.35) lines.push('被碰得有点多了，你会有点想躲开他的手，话里可以带一点点不耐烦。')

  /* 0.81.0 阶段 1「普通沉默不扣关系分」：原来这里有两段把「她说话没人接」翻译成情绪的提示词
     ——「你有好几次对他说话没得到回应，把话收着点」和 snub 段的「小失落/泄气」。
     它们是沉默扣账的最后一道出口：代码里记完账，提示词再让她演出来，两头都成了惩罚。
     现在沉默不再记账，这两段也一并撤掉；情绪只由**明确的互动**驱动（往下 displeasure 段，
     和触摸的 annoyed 段都是他自己做的动作）。旧数据由 self.migrateSilencePenalty 一次性还清。 */

  // 0.35.0 整体负反馈：他明确对你不满意过（不是没人接话，是他说话了）
  const disp = Number(st.displeasure) || 0
  if (disp >= 0.7) lines.push('他刚才说过让你收着点的话，你心里明白。现在不主动开口，不撒娇，不追问，他说话你就短着应，不解释一长串。')
  else if (disp >= 0.4) lines.push('他刚才那句话让你有点被泼了冷水。少说一点，别主动找话题，回答短一些，语气平，不要演委屈。')
  else if (disp >= 0.15) lines.push('他刚提醒过你一下，下一句注意点，别顶嘴，也别刻意讨好。')
  return lines
}

/** 日记天数（只数文件名，不读内容） */
function countDays (wsDir) {
  try { return fs.readdirSync(daysDir(wsDir)).filter((x) => /^\d{4}-\d{2}-\d{2}\.md$/.test(x)).length } catch { return 0 }
}

/** 某天的摘要：优先索引，其次日记里的 [摘要]，最后取正文首句 */
function daySummary (wsDir, date, text) {
  const hit = readIndex(wsDir, 1000).find((r) => r.date === date)
  if (hit && hit.summary) return hit.summary
  const sp = splitDiary(text)
  if (sp.summary) return sp.summary
  const first = String(sp.body || text || '').split(/[。！？!?\n]/).map((s) => s.trim()).filter(Boolean)[0] || ''
  return first.slice(0, 40)
}

/**
 * 生成注入块。没有任何日记和状态时返回 ''（完全不影响老行为）。
 *
 * 分级注入（0.21.0，省上下文的关键）：
 *   平时   → 状态 + 习惯好恶 + 近三天**摘要**（约 620 字符）
 *   问过去 → 状态 + 最近几篇**正文**（≤2000 字符）；且只在这时放正文
 * opts.query 用于判断是否在聊过去，也用来检索更早的日记索引。
 */
/** HH:MM（本地时区），日记与提示词里的时间戳统一用它 */
function hhmm (ms) {
  const d = new Date(Number(ms) || Date.now())
  return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0')
}

function promptBlock (wsDir, opts) {
  if (!wsDir) return ''
  const o = opts || {}
  const query = String(o.query || '')
  const deep = o.deep === true || wantsRecall(query)
  const budget = Number(o.budget) > 0 ? Number(o.budget) : (deep ? PROMPT_BUDGET : PROMPT_BUDGET_TERSE)

  const days = recentDays(wsDir, DAYS_IN_PROMPT)
  const st = getState(wsDir)
  st.displeasure = effDispleasure(st) // 注入用有效值（按小时自然消退后的），不写盘
  const habits = getHabits(wsDir).filter((h) => (Number(h.strength) || 0) >= 0.5).slice(0, 5)
  const tastes = getTastes(wsDir)
  const words = stateWords(st)
  const persona = getPersona(wsDir).filter((p) => p && p.active !== false && p.proposed)

  if (!days.length && !words.length && !habits.length && !tastes.length && !persona.length) return ''

  let body = ''
  if (days.length) {
    if (deep) {
      for (const d of days) body += '\n\n' + d.date + '\n' + d.text
    } else {
      // 摘要模式：够她知道「这几天发生过什么」，细节留在需要时再翻
      body = '\n\n' + days.map((d) => '- ' + d.date + '：' + daySummary(wsDir, d.date, d.text)).join('\n')
      // 问句里提到了更早的事 → 把命中的那几天摘要也带上（仍不放正文）
      const extra = query ? searchDays(wsDir, query, 3).filter((h) => !days.some((d) => d.date === h.date)) : []
      if (extra.length) {
        body += '\n（更早的这些天也可能相关：' + extra.map((h) => h.date + ' ' + (h.summary || '')).join('；') + '）'
      }
    }
  }

  const head = deep
    ? '【你写过的日记 · 带日期的自述作品】\n可以自然回想其中的写作、感受和取舍；日记正文不是事件的独立证明，台词、故事与现实保持原来归属，用户现行约定以修订记录为准。无需每句话解释来源。'
    : '【你写过的日记 · 派生摘要】\n这是你写过内容的提要，可作回想和话题线索；不是新增现实事实，别把故事或台词当亲历，现行约定以用户更正为准。'

  let tail = ''
  if (habits.length || tastes.length) {
    tail += '\n\n【你现在的样子 · 这些是你自己长出来的，不是设定】'
    for (const h of habits) tail += '\n- 习惯：' + (h.desc || '')
    let likeN = 0; let disN = 0
    for (const t of tastes) {
      if (!t || !t.what) continue
      const dis = polarityOf(t) === 'dislike'
      if (dis ? disN >= 3 : likeN >= 5) continue
      if (dis) disN++; else likeN++
      tail += '\n- ' + (dis ? '不喜欢' : '喜欢') + '：' + (t.what || '')
    }
  }
  // 第 2 期：她自己提出、主人批准生效的演化提案——是她主动想成为的样子。
  // 0.78.2 A 招：提案升格为独立的行为准则段（index.js 优先级 98、人设级），这里默认剥离，
  // 避免同一内容两处注入（opts.excludeProposals=true）；老调用不传参时行为照旧（测试兼容）。
  if (persona.length && o.excludeProposals !== true) {
    tail += '\n\n【你想成为的样子 · 这些是你自己提的提案、他点头的，照着做】'
    for (const p of persona) tail += '\n- ' + p.proposed + '（' + p.since + ' 起）'
  }
  // 0.37.0：今天她自己做过的事（自由时间里自己找的，见 curiosity.js）。
  // 不注入的话她会「做过就忘」——上一轮自己凑过去看了什么，下一轮完全接不上。
  if (o.withSelfLog !== false) {
    let mine = []
    try {
      mine = readEvents(wsDir).filter((e) => e && e.kind === 'self' && e.text).slice(-3)
    } catch { }
    if (mine.length) {
      tail += '\n\n【你今天的自有生活记录 · 按每条来源标记理解】'
      for (const e of mine) {
        const evidence = e.meta && e.meta.evidence
        const mark = evidence === 'verified' ? ''
          : (evidence === 'unverified-model-output' ? '（未核实自述）' : '（旧记录，来源未标注）')
        tail += '\n- ' + hhmm(e.t) + mark + ' ' + String(e.text).slice(0, 70)
      }
      if (mine.some((e) => !e.meta || e.meta.evidence !== 'verified')) {
        tail += '\n未核实自述和来源未标注的旧记录只供连续性参考，不证明对应行动已经完成。'
      }
      tail += '\n这是你的自有生活记录，按每条标记理解来源；未核实自述不代表行动已完成。想提时自然带一句，别当成汇报。'
    }
  }
  if (words.length) {
    tail += '\n\n【你最近的状态】' + words.map((w) => '\n- ' + w).join('')
    tail += '\n这些状态只影响你说话的方式和长度，不需要说出来，也不要拿它当借口。'
  }

  let out = head + body + tail
  if (out.length <= budget) return out
  // 超预算：先砍日记（保留状态与习惯，那才是行为依据）
  const room = Math.max(0, budget - head.length - tail.length - 2)
  if (room > 40) out = head + '\n' + body.trim().slice(0, room) + tail
  else out = head + tail
  return out.slice(0, budget + 200)
}

module.exports = {
  SAY,
  NARRATION,
  PROMPT_BUDGET,
  PROMPT_BUDGET_TERSE,
  DEFAULT_STATE,
  effAnnoyed,
  touchReactionHint,
  chatMoodBlock,
  moodAfter,
  MOOD_SLOW_TAIL_K,
  MOOD_SLOW_TAIL_GAP,
  dateStr,
  selfDir,
  ensure,
  appendEvent,
  readEvents,
  writeDay,
  readDay,
  hasDay,
  recentDays,
  getState,
  getStateReceipt,
  patchState,
  patchStateReceipt,
  getHabits,
  getTastes,
  polarityOf,
  saveHabits,
  getPersona,
  savePersona,
  preparePersona,
  applyPersona,
  proposalDirective,
  chatSelfCoreBlock,
  checkProposals,
  appendGrowth,
  dayStats,
  settleDay,
  migrateSilencePenalty,

  snubStreakNow,
  noteAttention,
  /* 0.35.0 整体负反馈 */
  effDispleasure,
  noteDispleasure,
  sootheDispleasure,
  relieveDispleasure,
  promptBlock,
  stateWords,
  splitDiary,
  parseDistill,
  /* 0.21.0：回滚 / 索引 / 检索 / 分级注入 */
  stateHistory,
  lastSnapshot,
  rollbackState,
  resetState,
  gramsOf,
  pickTags,
  upsertIndex,
  readIndex,
  searchDays,
  wantsRecall,
  daySummary,
  countDays
}
