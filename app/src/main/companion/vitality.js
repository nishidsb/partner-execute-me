'use strict'
/**
 * vitality — 时间推动她自己的生活（0.94.0 T 线一）
 *
 * ── 为什么要有这个 ──────────────────────────────────────────────
 * 之前她的「生活」是调度驱动的：每 20~60 分钟掷一场，做什么只看随机+兴趣，
 * 连写三场和写一场没有区别，休息只是「没有在写字」。任务书 T 线一要求
 * 时间真的推动她：持续认知负荷会累、同一件事反复无推进她会停笔、
 * 休息要有过程才恢复、恢复有效才回去继续——表达是结果，不是定时台词。
 *
 * 连续状态（少而可解释，不造独立记忆/养成系统）：
 *   load      0~100 认知负荷：写/研究涨，轻浏览缓降，发呆/安坐明显回落
 *   recovery  0~100 恢复程度：休息蓄水，投入消耗；看视频恢复低效且有上限
 *   engagedMs 当前活动连续有效投入时长（只算真实运行且有效的时间；
 *             加载/模型等待/网络失败/后台暂停不计，重启清零不补账）
 *   stall     同一事项连续「有效尝试但无产物变化」次数（网络/磁盘失败不算创作卡住）
 *   mode      work / light：检查点转轻后的保持状态（滞回防写作/视频来回跳）
 *
 * 时间语义（任务书 §3.1 硬规则）：
 *   · 状态按 elapsed 结算——空档按「安坐休息」低档恢复，不是每 tick 加固定疲劳；
 *   · 单进程有效投入时长由场景上报实测值（snooze 真实等待），不反推挂钟；
 *   · 跨重启/休眠用绝对时间，空档恢复有界封顶（30 分钟）——不补造离线看过的
 *     视频、写作、做饭或文件成果；时钟回拨按 0 elapsed 处理，不倒扣；
 *   · 用户聊天不清空疲劳，静默期间生活照常结算。
 *
 * 纯函数核心 + io 注入（测试用真实临时文件走宿主同款 fs io）。
 * 语义红线：负荷/恢复只影响她自己的活动节奏，绝不反向改主人的任何体验。
 */

const fs = require('node:fs')
const path = require('node:path')

/* ── 阈值（全部可解释，改一个数都要能说出为什么） ───────────────── */
const MIN_ENGAGE_MS = 8 * 60 * 1000      // 检查点判定的最低有效投入（一场 1.5~2.5min，跨场累计）
const STALL_LIMIT = 2                    // 连续两次有效尝试无产物变化 → 检查点转轻（T02）
const LOAD_TIRED = 85                    // 负荷到这条线：必须歇（转轻的「过载线」）
const LOAD_RESUME = 70                   // 负荷降回这条线以下才允许回工（滞回下边——与过载线之间是防抖带）
const RECOVERY_RESUME = 45               // 恢复蓄水到这条线才算「休息有效」（T03）
const MIN_STAY_MS = 10 * 60 * 1000       // 转轻后的最短保持（防止写作/视频来回跳）
const GAP_CAP_MS = 30 * 60 * 1000        // 单次空档结算上限（休眠/重启有界结算，不补长账）
const STALE_GAP_MS = 30 * 60 * 1000      // 空档超过它：当前活动的连续投入清零（重启后从检查点重新计）

/* ── 每分钟速率（正=涨负荷；恢复为 recovery 速率） ──────────────── */
const RATE = {
  write: { load: 2.2, recovery: -3.0 },  // 写作/研究：有效投入涨负荷
  files: { load: 0.5, recovery: -1.0 },  // 翻文件：轻投入
  bili: { load: -0.8, recovery: 0.8, cap: 60 }, // 看视频：缓降不是瞬间回满，恢复上限 60（不是无限有效）
  daze: { load: -2.5, recovery: 2.5 },   // 发呆/安坐：最有效的休息
  idle: { load: -0.5, recovery: 0.6 }    // 空档（挂机没活动）：安坐低档，静默期间生活不冻结
}

const FILE_NAME = 'vitality.json'
const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0)
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v))

function blank (now) {
  return {
    load: 20, recovery: 60,
    engagedMs: 0, stall: 0,
    mode: 'work', lightSince: 0, lightWhy: '',
    lastKind: '', lastSubject: '',
    updatedAt: (Number.isFinite(Number(now)) && now !== undefined && now !== null)
      ? Number(now)
      : Date.now()
  }
}

/* ── 落盘（按工作区隔离 → 切角色身份天然隔离，T04） ─────────────── */
const fileOf = (wsDir) => (wsDir ? path.join(wsDir, FILE_NAME) : '')

function stOf (raw) {
  const b = blank(0)
  const r = (raw && typeof raw === 'object') ? raw : {}
  /* 0.94.1 F03：合法 0 是合法状态——「0 被默认值吞」（load=0 读回 20）会让
     零负荷/零恢复永远不存在。只在缺字段/非法时用默认值。 */
  const fin = (v, d) => (Number.isFinite(Number(v)) ? Number(v) : d)
  const st = {
    load: clamp(fin(r.load, b.load), 0, 100),
    recovery: clamp(fin(r.recovery, b.recovery), 0, 100),
    engagedMs: Math.max(0, num(r.engagedMs)),
    stall: Math.max(0, Math.floor(num(r.stall))),
    mode: r.mode === 'light' ? 'light' : 'work',
    lightSince: Math.max(0, num(r.lightSince)),
    lightWhy: String(r.lightWhy || ''),
    lastKind: String(r.lastKind || ''),
    lastSubject: String(r.lastSubject || ''),
    updatedAt: num(r.updatedAt) || 0
  }
  return st
}

function readIo (io) {
  const f = (io && typeof io.readFile === 'function') ? io : fs
  return f
}

function load (wsDir, io) {
  const f = readIo(io)
  let raw = null
  try { raw = JSON.parse(f.readFileSync(fileOf(wsDir), 'utf8')) } catch { raw = null }
  return stOf(raw)
}

function save (wsDir, st, io) {
  if (!wsDir || !st) return false
  const f = readIo(io)
  try {
    fs.mkdirSync(wsDir, { recursive: true })
    f.writeFileSync(fileOf(wsDir), JSON.stringify(st), 'utf8')
    return true
  } catch { return false }
}

/* ── elapsed 结算 ─────────────────────────────────────────────── */

/**
 * 把 st 结算到 now：上一笔之后的空档按「安坐休息」低档恢复。
 * 回拨（now < updatedAt）按 0 处理；空档封顶 GAP_CAP_MS（休眠/重启有界），
 * 空档超过 STALE_GAP_MS 时当前活动的连续投入清零（重启不补造连续投入）。
 * 只动 load/recovery/engagedMs/updatedAt；mode/stall 由事件与裁决推进。
 */
function settle (st, now) {
  if (!st) return st
  const t = num(now) || Date.now()
  let gap = t - num(st.updatedAt)
  if (!Number.isFinite(gap) || gap < 0) gap = 0 // 时钟回拨：不倒扣、不补账
  const eff = Math.min(gap, GAP_CAP_MS)
  const r = RATE.idle
  st.load = clamp(st.load + r.load * (eff / 60000), 0, 100)
  st.recovery = clamp(st.recovery + r.recovery * (eff / 60000), 0, 100)
  if (gap > STALE_GAP_MS && st.mode === 'work') st.engagedMs = 0 // 长空档：连续投入不作数（重启/休眠）
  st.updatedAt = t
  return st
}

/* 休息类活动：不产生「有效投入」（休息是休息，不是投入） */
const REST_KINDS = ['daze', 'bili', 'idle']

/**
 * 场景结束上报一笔活动（stageRunner.runSession 收尾调用）。
 * @param {object} o {kind, ms, activeMs, waitMs, modelWaitMs, intervalMs,
 *                   simulationMs, offlineMs, progressed, outcome, subject, now}
 *   ms          场景真实运行时长（实测，不反推挂钟）
 *   activeMs    显式实测投入；提供时优先（0 也是显式值），不能回退为整场时长
 *   modelWaitMs 其中模型/网络/IO 等待时长；waitMs 是兼容别名，两者取大不重复扣
 *   intervalMs  其中用于展示阶段/间隔的等待；simulationMs 是模拟时长，offlineMs 是离线
 *               以上等待/模拟/离线都不算劳动，且投入不能超过实际 elapsed 扣除它们后的预算
 *   progressed  产物真实变化（wrote/fileChanged）才为 true；重述/自称成功不算
 *   outcome     ''|'gen-failed'|'save-failed'|'empty-output'——网络/磁盘失败
 *               不是创作卡住：不动 stall，也不冒充进展
 *   subject     具体事项标识（0.94.1 F02：多个 write 项目各自的停滞分开计）
 *
 * 0.94.1 F03 时间账不重叠：0.94.0 先 settle(now) 把 updatedAt→now 整段按 idle
 * 结算、再把同一区间的 ms 按活动速率加一遍——同一分钟既领了休息又领了投入。
 * 现在：gap = now-updatedAt 先算清，活动只领 min(有效时长, gap) 这段尚未结算的
 * 时间，其余按中性等待处理（不领负荷也不领恢复）；idle 低档结算只属于
 * settle()/gateOf() 的空档路径（真的没人报活动的挂机时间）。
 */
function noteActivity (st, o) {
  if (!st) return st
  const x = o || {}
  const now = x.now !== undefined && x.now !== null && Number.isFinite(Number(x.now)) ? Number(x.now) : Date.now()
  const kind = String(x.kind || '')
  const failed = ['gen-failed', 'save-failed', 'empty-output'].includes(String(x.outcome || ''))
  const gap = Math.max(0, now - num(st.updatedAt)) // 时钟回拨 → 0：不倒扣不补账
  const maxMs = 60 * 60 * 1000
  const has = (key) => Object.prototype.hasOwnProperty.call(x, key)
  const explicitAccounting = ['activeMs', 'intervalMs', 'simulationMs', 'offlineMs', 'modelWaitMs'].some(has)
  const rawMs = clamp(num(x.ms), 0, maxMs)
  const waitMs = clamp(num(x.waitMs), 0, rawMs)
  /* 有效投入只领「尚未结算的 gap」这一段：不与 idle 结算重叠、不重复领账 */
  let effMs = clamp(rawMs - waitMs, 0, gap)
  if (explicitAccounting) {
    const validDuration = (key) => !has(key) || (Number.isFinite(Number(x[key])) && Number(x[key]) >= 0)
    const duration = (key) => clamp(num(x[key]), 0, maxMs)
    const excludedKeys = ['waitMs', 'modelWaitMs', 'intervalMs', 'simulationMs', 'offlineMs']
    // 非法的排除项不能被忽略后凭空领到劳动；合法别名取大，避免同一笔模型等待扣两次。
    const excludedMs = Math.max(duration('waitMs'), duration('modelWaitMs')) +
      duration('intervalMs') + duration('simulationMs') + duration('offlineMs')
    const elapsedMs = Math.min(gap, has('ms') ? rawMs : maxMs, maxMs)
    const budgetMs = excludedKeys.every(validDuration) ? Math.max(0, elapsedMs - excludedMs) : 0
    // 显式 0 / NaN / Infinity / 负数都不回退到 ms；排除项从 elapsed 预算扣，不能用大 ms 越过它。
    const activeMs = has('activeMs') ? duration('activeMs') : rawMs
    effMs = Math.min(activeMs, budgetMs)
  }
  /* 长空档（休眠/重启）：当前活动的连续投入不作数（不补造离线投入） */
  if (gap > STALE_GAP_MS && st.mode === 'work') st.engagedMs = 0
  const r = RATE[kind] || RATE.idle
  const min = effMs / 60000
  /* 失败/空转的时间按低效计：脑子和时间花了，但不是有效投入（不冒充、也不白算） */
  const k = failed ? 0.5 : 1
  st.load = clamp(st.load + r.load * min * k, 0, 100)
  if (r.recovery > 0) {
    const cap = RATE[kind] && RATE[kind].cap ? RATE[kind].cap : 100
    st.recovery = clamp(st.recovery + r.recovery * min, 0, Math.max(cap, st.recovery))
  } else {
    st.recovery = clamp(st.recovery + r.recovery * min * k, 0, 100)
  }
  /* 连续投入（0.94.1 F02/F03）：
     · 休息类不计投入——休息的时长不是有效投入，且会打断工作连续性；
     · 同类活动延续累计，换活动从零计；失败不动（不冒充）；
     · 换了具体事项（subject）→ 投入跟着事项走（A 的连续投入不算到 B 头上）。 */
  const subj = String(x.subject || '').slice(0, 80)
  if (REST_KINDS.includes(kind)) st.engagedMs = 0
  else if (!failed && st.lastKind === kind && (!subj || !st.lastSubject || subj === st.lastSubject)) st.engagedMs += effMs
  else st.engagedMs = failed ? st.engagedMs : effMs
  /* 停滞只对写作/研究类判定（「同一事项」的停滞）；失败不动 stall（不是创作卡住）；
     换事项重新计——0.94.0 缺事项维度，多个 write 项目共用一个 stall（F02）。 */
  if (kind === 'write' && !failed && (!explicitAccounting || effMs > 0 || x.progressed)) {
    if (subj && st.lastSubject && subj !== st.lastSubject) st.stall = 0
    st.stall = x.progressed ? 0 : st.stall + 1
  }
  st.lastKind = kind
  if (subj) st.lastSubject = subj
  st.updatedAt = now
  return st
}

/* ── 从状态到行为（裁决；activityPick 是唯一入口，这里只产出 gate） ── */

/**
 * 当前该工作还是先歇（滞回双边：过载线 85 上、回工线 70 下，中间带保持现状）。
 * work → light：检查点条件（投入够久 + 连续无进展）或负荷过载。
 * light → work：最短保持已过 + 恢复有效 + 负荷降回回工线以下。
 * 纯函数（只改传入的内存对象并返回 gate）；持久化由调用方 save。
 * @returns {{mode:'work'|'light', kind:string, why:string, label:string}}
 */
function gateOf (st, now) {
  if (!st) return { mode: 'work', kind: '', why: '', label: '' }
  const t = num(now) || Date.now()
  settle(st, t)
  if (st.mode === 'work') {
    const checkpoint = st.engagedMs >= MIN_ENGAGE_MS && st.stall >= STALL_LIMIT
    const overloaded = st.load >= LOAD_TIRED
    if (checkpoint || overloaded) {
      st.mode = 'light'
      st.lightSince = t
      st.lightWhy = overloaded ? 'overloaded' : 'fatigue-checkpoint'
    }
  } else {
    const stayed = t - num(st.lightSince) >= MIN_STAY_MS
    if (stayed && st.recovery >= RECOVERY_RESUME && st.load <= LOAD_RESUME) {
      st.mode = 'work'
      st.lightWhy = ''
      /* 0.94.1 F02：回工 = 休息已生效，旧的停滞触发用掉了——stall/engagedMs
         从零开始。0.94.0 只改 mode 不清账：旧 stall=4 + 休息被误记的
         engagedMs=10min 立刻再次满足检查点，回工 1ms 就被推回休息。 */
      st.stall = 0
      st.engagedMs = 0
    }
  }
  if (st.mode === 'work') return { mode: 'work', kind: '', why: '', label: '' }
  const why = st.lightWhy || 'fatigue-checkpoint'
  return why === 'overloaded'
    ? { mode: 'light', kind: 'daze', why, label: '脑子有点转不动了，趴着歇一会儿' }
    : { mode: 'light', kind: 'daze', why, label: '连着几次都没推进，先放下歇会儿' }
}

/** 给 activityPick.pick 的入参（负荷/进展快照；表达是结果——消费端自己取舍） */
function pickBias (st) {
  if (!st) return null
  return { load: Math.round(st.load), recovery: Math.round(st.recovery), engagedMs: st.engagedMs, stall: st.stall, mode: st.mode }
}

/** 调试/面板快照（时段倾向透出 dayflow 的 phase，不另造一套时段表） */
function statusOf (st, now) {
  const s = settle(stOf(st), num(now) || Date.now())
  let phase = ''
  try { phase = require('./dayflow').phaseOf(num(now) || Date.now()).key } catch { }
  return { load: Math.round(s.load), recovery: Math.round(s.recovery), engagedMs: s.engagedMs, stall: s.stall, mode: s.mode, lightWhy: s.lightWhy, phase }
}

module.exports = {
  MIN_ENGAGE_MS, STALL_LIMIT, LOAD_TIRED, LOAD_RESUME, RECOVERY_RESUME, MIN_STAY_MS, GAP_CAP_MS, STALE_GAP_MS, RATE,
  blank, load, save, settle, noteActivity, gateOf, pickBias, statusOf
}
