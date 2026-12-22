'use strict'
/**
 * AI 伴侣 · 内心生活（inner）
 *
 * 三件事：
 *   1. 采集：把「她说了什么 / 主人怎么反应 / 被做了什么 / 她自己做了什么」写进事件流
 *   2. 自述：日终把当天的事件用**她的第一人称**写成一篇日记
 *   3. 注入：把最近日记 + 当前状态交回 systemPrompt
 *
 * 命名注意：本文件在渲染层之外，但仍遵守「不引用未定义常量」的规矩。
 */
const fs = require('node:fs')
const path = require('node:path')
const self = require('./self')
const rebuke = require('./rebuke')
const understand = require('./understand')
const llm = require('./llm')
const replyReceipts = require('../assistant/replyReceipt')

/** 当前角色上下文；switchChar 时会更新 */
let ctx = { wsDir: '', log: () => { }, llmCfg: null, persona: '', feedback: 'on' }
let writeTimer = null
let snubTimer = null   // 0.46.33 冷落感知心跳（45s）
let writing = false
let distilling = false
const distillFlights = new Map()
let contextGen=0,judgeSeq=0
// A failed durable write must not make an explicit current-session hush vanish.
// Scope the fallback by workspace so role switches cannot silence another role.
const transientHush = new Map()
// Only a successfully observed active boundary may survive a later read
// failure. A healthy read still replaces this value, including explicit zero.
const observedHush = new Map()

/** 注入上下文。wsDir 来自 partner.workspaceDir(roleId)
 *  feedback: 'on' | 'off' —— 测试期随时能关掉负反馈（关了之后 quiet/cold 不再累加，
 *  已记录的值保留不动，想彻底归零用 resetFeedback / rollbackFeedback）。 */
function setContext (next) {
  const prev = ctx.wsDir
  const prevRole = ctx.roleId
  ctx = Object.assign({}, ctx, next || {})
  if(ctx.wsDir!==prev||ctx.roleId!==prevRole){contextGen++;judgeSeq++}
  pruneTransientHush()
  if (ctx.wsDir && (ctx.wsDir !== prev || ctx.roleId !== prevRole)) {
    try { self.ensure(ctx.wsDir) } catch { }
    // 0.81.0 阶段 1：旧版沉默扣账一次性还清（幂等，备份+留痕在 self 里做）
    try {
      const m = self.migrateSilencePenalty(ctx.wsDir)
      if (m && m.migrated) {
        log(m.dirty
          ? '旧版沉默扣账已迁移：ignoreStreak ' + m.before.ignoreStreak + '→0，quiet ' + m.before.quiet + '→' + Number(m.after.quiet).toFixed(2) + '（原值已备份）'
          : '沉默扣账迁移标记已打（状态本来干净）')
      }
    } catch (e) { log('沉默扣账迁移失败: ' + (e && e.message)) }
    // A3：切角色/重启只保留旧文件审计，不恢复可执行的等待债。
    loadPending()
  }
  return ctx
}

/* ------------------------------------------------------------ 静默窗口（0.81.0 打扰策略） */

/**
 * 「他要我安静」的静默窗口。
 * 任务书阶段 1：「用户说『安静一点』主要改变打扰策略……确保减少打扰与实际出口一致。」
 * 拆开看两件事：
 *   打扰策略 = 这段时间不主动找他 → 这里开窗口，出口（sayProactive）按 kind 直判，规则确定不掷骰子；
 *   情绪     = 按完整语境 → 还是 rebuke 那条链（hush 档权重低，只算「他提醒了一下」）。
 * 以前「安静一点」连词表都没进 → 说了等于没说；只靠 displeasure 又是概率性收着，
 * 而且会让她在提示词里演委屈。两个毛病都不该用一个参数去凑。
 */
const HUSH_EXEMPT_KINDS = new Set(['alarm', 'study'])   // 功能性的话照出（跟 displeasure 闸同一口径）
const hushKey = () => {
  const resolved = path.resolve(ctx.wsDir || '.')
  return JSON.stringify([String(ctx.roleId || ''), process.platform === 'win32' ? resolved.toLowerCase() : resolved])
}
function pruneTransientHush (now = Date.now()) {
  for (const [key, value] of transientHush) if (value.expiresAt <= now) transientHush.delete(key)
  for (const [key, until] of observedHush) if (until <= now) observedHush.delete(key)
}

function rememberHush (until, now = Date.now()) {
  const key = hushKey()
  if (until > now) observedHush.set(key, until)
  else observedHush.delete(key)
}

function readHushUntil (now = Date.now()) {
  const receipt = self.getStateReceipt(ctx.wsDir)
  if (receipt.ok) {
    const until = Number(receipt.state.hushUntil) || 0
    rememberHush(until, now)
    return until
  }
  return observedHush.get(hushKey()) || 0
}

function hushMinutes () {
  let c = {}
  try { c = (typeof ctx.cfgGet === 'function' && ctx.cfgGet()) || {} } catch { }
  const m = Number(c.hushMin)
  return Number.isFinite(m) && m > 0 ? Math.min(180, Math.max(5, m)) : 20
}

function requestHushReceipt (minutes, options = {}) {
  if (options.cancel === true) return cancelHush()
  if (!ctx.wsDir) return { ok: false, committed: false, error: 'no-workspace', until: 0 }
  const m = Number(minutes) > 0 ? Math.min(180, Math.max(5, Number(minutes))) : hushMinutes()
  const until = Date.now() + m * 60 * 1000
  const priorUntil = readHushUntil()
  const receipt = self.patchStateReceipt(ctx.wsDir, { hushUntil: until })
  // This transient gate is authoritative for the current role/workspace even
  // when the disk is unavailable. It expires normally and is discarded on a
  // restart; the receipt tells the host whether it survived persistence.
  if (receipt.ok && receipt.committed) { rememberHush(until); transientHush.delete(hushKey()) }
  else transientHush.set(hushKey(), { until, expiresAt: Math.max(until, priorUntil) })
  pruneTransientHush()
  if (receipt.ok && receipt.committed) log('静默窗口 ' + m + ' 分钟：他要安静，主动打扰先收起来（闹钟/陪学照常）')
  else log('静默窗口 ' + m + ' 分钟已在当前会话生效，但尚未可靠保存：' + (receipt.error || 'state-write-failed'))
  return { ...receipt, until, minutes: m, transient: !receipt.ok }
}

function cancelHush () {
  if (!ctx.wsDir) return { ok: false, committed: false, error: 'no-workspace' }
  const pending = transientHush.get(hushKey())
  const priorUntil = Math.max(readHushUntil(), pending?.expiresAt || 0)
  const receipt = self.patchStateReceipt(ctx.wsDir, { hushUntil: 0 })
  if (receipt.ok && receipt.committed) { rememberHush(0); transientHush.delete(hushKey()) }
  else if (priorUntil > Date.now()) transientHush.set(hushKey(), { until: 0, expiresAt: priorUntil })
  else transientHush.delete(hushKey())
  return { ...receipt, until: 0, transient: !receipt.ok }
}

function requestHush (minutes) {
  return requestHushReceipt(minutes).until || 0
}

function hushActive (nowMs) {
  if (!ctx.wsDir) return false
  const t = Number(nowMs) || Date.now()
  pruneTransientHush(t)
  try {
    const transient = transientHush.get(hushKey())
    if (transient) {
      if (transient.expiresAt > t) return transient.until > t
      transientHush.delete(hushKey())
    }
    return readHushUntil(t) > t
  } catch { return false }
}

/** 这类发言此刻能不能出（静默窗口的唯一判定入口，出口照它执行） */
function hushAllows (kind) {
  if (HUSH_EXEMPT_KINDS.has(String(kind || ''))) return true
  return !hushActive()
}

/** 负反馈是否生效 */
function feedbackOn () { return ctx.feedback !== 'off' }

function ready () { return !!(ctx.wsDir && ctx.llmCfg) }
function log (msg) { try { ctx.log('[inner] ' + msg) } catch { } }

/* ------------------------------------------------------------ 采集 */

/** 最近一次收到的主人发言 + 本次快判结果（幂等去重 + 精判比对都用它） */
let lastNote = { text: '', at: 0, rb: { hit: false, kind: '', weight: 0, why: '' } }

function ev (kind, text, meta) {
  if (!ctx.wsDir) return false
  return self.appendEvent(ctx.wsDir, { kind, text, meta })
}

/** 她说给你听（期待回应，被无视会计入负反馈） */
function noteSay (text, meta) {
  ev(self.SAY, text, meta)
  if (ctx.wsDir) self.patchState(ctx.wsDir, { lastSpoke: Date.now() })
}

/* ------------------------------------------------------------ 发言意图（0.81.0 单一权威） */

/**
 * 这句话的性质：是不是「在等他回答」。
 *
 * 任务书阶段 1：「给等待事项增加明确的发言意图；缺少意图的普通主动表达默认无需回应。」
 * 判定顺序：
 *   1. 先看性质——欢迎/陪学/闹钟/做梦收场/自言自语都是礼节或功能，句尾带问号也不必等；
 *   2. 再看内容——真的在问才登记等待。
 * 不确定一律算 tell（不需要回应）：宁可少等她一次，也不要因为「今天风好大」没人接就记账。
 * 这是「是否等待」的唯一判定入口，调用方只提供台词和 kind，不允许各自另写一套。
 * @param {string} text 台词原文
 * @param {string} [kind] 发言来源（watch/nudge/welcome/study/dream/alarm…）
 * @returns {'ask'|'tell'}
 */
const NO_WAIT_KINDS = new Set(['welcome', 'study', 'alarm', 'dream', 'narration'])
const ASK_RE = /([?？]|[吗呢嘛]\s*[。．.!！~～]?|(?:か|かな|の)\s*[。．.!！~～]?|(?:什么|啥|怎么|怎样|如何|为什么|哪儿|哪里|哪个|多少|几点|要不要|是不是|好不好|行不行|可不可以))\s*$/

function speechIntent (text, kind) {
  if (NO_WAIT_KINDS.has(String(kind || ''))) return 'tell'
  const t = String(text || '').trim()
  if (!t) return 'tell'
  return ASK_RE.test(t) ? 'ask' : 'tell'
}

/** 废话：不期待回应，被无视不受伤，所以单独一个类型 */
function noteNarration (text, meta) {
  return ev(self.NARRATION,text,{...(meta||{}),sourceKind:'character-utterance',world:meta?.world==='fiction'?'fiction':'utterance',policy:'utterance-only'})
}

/** 0.45.44 最近她主动说过的话（say + narration，最新的在最后），防复读用。
 *  用户 10-31 实锤：nudge 一晚上每句都提「配合ノート」——没有这面镜子，
 *  模型每次都往同一个道具上凑，主动搭话听起来像另一台机器。
 *  0.46.75 reply 也入镜：11-08 实锤他连发两条消息，她对第二条的回复把第一条的
 *  开头和内容几乎原样又讲了一遍——回复链的镜子里从来没有她自己的回复
 *  （say/narration 60 字截断，回复给 160 字，开头+正文判断都够用）。 */
const VOICE_SLICE = { default: 60, reply: 160 }
/* 事件按本地日落盘，但防复读窗口是跨越零点的真实时长。只回看窗口需要覆盖的
   最近两个本地日（现有调用最大 24h；无窗口取昨天+今天），不扫描全部历史。 */
const MAX_VOICE_DAYS = 2
function voiceDays (now, since) {
  const out = []
  const cursor = new Date(now)
  let floor = ''
  if (since) floor = self.dateStr(since)
  else {
    cursor.setDate(cursor.getDate() - 1)
    floor = self.dateStr(cursor.getTime())
    cursor.setTime(now)
  }
  while (out.length < MAX_VOICE_DAYS) {
    const key = self.dateStr(cursor.getTime())
    out.unshift(key)
    if (key === floor) break
    const before = key
    cursor.setDate(cursor.getDate() - 1)
    if (self.dateStr(cursor.getTime()) === before) break
  }
  return out
}
function recentVoices (n, sinceMs) {
  if (!ctx.wsDir) return []
  try {
    // 0.46.42 可选时间窗（毫秒）：复读闸/提示词镜子只要最近一段时间的，
    // 事件文件跨天留存，无界取「最近 8 句」在话说得少的下午能横跨几小时
    const now = Date.now()
    const since = Number(sinceMs) > 0 ? now - Number(sinceMs) : 0
    const events = []
    for (const day of voiceDays(now, since)) {
      try {
        for (const row of self.readEvents(ctx.wsDir, day)) events.push(row)
      } catch { }
    }
    events.sort((a, b) => (Number(a && a.t) || 0) - (Number(b && b.t) || 0))
    const list = events
      .filter((e) => e && (e.kind === self.SAY || e.kind === self.NARRATION || e.kind === 'reply') && e.text)
      .filter((e) => (Number(e.t) || 0) <= now && (!since || (Number(e.t) || 0) >= since))
    const k = Number(n)
    return (k > 0 ? list.slice(-k) : list)
      .map((e) => String(e.text).replace(/\s+/g, ' ').slice(0, VOICE_SLICE[e.kind] || VOICE_SLICE.default))
  } catch { return [] }
}

/** 0.74.0 缝②：她自己的旁白事件（带时间戳）——preoccupation「此刻心里惦记什么」
 * 的第一手素材。活动收尾她说出口的那句（「把笔记理完了」）比 journal 的样板话
 * （「正常结束」）有价值得多。o.src 传来源过滤（如 'autonomy'=自主活动收尾），
 * 不传=全部 NARRATION（自语嘀咕也混在里面，惦记层别用全量）。 */
function narrationRecent (n, sinceMs, o) {
  if (!ctx.wsDir) return []
  try {
    const since = Number(sinceMs) > 0 ? Date.now() - Number(sinceMs) : 0
    const src = o && o.src
    const list = self.readEvents(ctx.wsDir)
      .filter((e) => e && e.kind === self.NARRATION && e.text)
      .filter((e) => (src ? (e.meta && e.meta.src === src) : true))
      .filter((e) => !since || (Number(e.t) || 0) >= since)
    const k = Number(n)
    return (k > 0 ? list.slice(-k) : list)
      .map((e) => ({ t: Number(e.t) || 0, text: String(e.text).replace(/\s+/g, ' ').slice(0, 80) }))
  } catch { return [] }
}

/** 0.45.85 她最后一次开口（say/narration/reply）的时刻，没开过口返回 0。
 *  给「观察翻篇」用：上次开口之前瞥见的东西就算念过/翻篇了，
 *  不能在主动通道里被反复翻出来当新话题（trackid 嘀咕 6 遍的教训）。 */
function lastVoiceAt () {
  if (!ctx.wsDir) return 0
  try {
    let last = 0
    for (const e of self.readEvents(ctx.wsDir)) {
      if (e && (e.kind === self.SAY || e.kind === self.NARRATION || e.kind === 'reply') && (Number(e.t) || 0) > last) last = Number(e.t)
    }
    return last
  } catch { return 0 }
}

/** 0.45.0 悄悄观察：她瞥见的关于主人的一行白描——不说话，只记。
 *  跟 narration（她自己做的事）分开，日记里「我对他的观察」有真材实料可写。 */
function noteObserve (text) {
  const t = String(text || '').trim().slice(0, 80)
  if (!t) return false
  return ev('observe', t)
}

/** 今天的悄悄观察（最新的在最后），给聊天注入用：她能接上「刚才看到你在…」 */
function observesToday (n, now) {
  if (!ctx.wsDir) return []
  try {
    const start = new Date(Number(now) || Date.now())
    start.setHours(0, 0, 0, 0)
    const list = self.readEvents(ctx.wsDir)
      .filter((e) => e && e.kind === 'observe' && e.text && (Number(e.t) || 0) >= start.getTime())
    const k = Number(n)
    return (k > 0 ? list.slice(-k) : list)
  } catch { return [] }
}

/** 她回复了主人的消息（不是主动开口，不算期待回应） */
function noteReply (text) { ev('reply', text) }

/** 主人说话。
 *  0.36.0：这里只做**快判**（词表，同步、零延迟）。判不准的交给 judgeUser 异步补，
 *  因为「等一下再判」和「等判完再行动」是两件事——后者会让对话卡住。
 *  @returns {{hit:boolean, kind:string, weight:number, why:string}} 本次词表判定（给 judgeUser 比对用） */
function noteUser (text) {
  const raw = String(text || '')
  waitingUserEpoch++
  cancelWaiting('user-spoke')
  // 幂等：主对话壳（assistant.handleSend → onUserSpoke）和伴侣面板（handleMessage）
  // 是两个入口，同一句话可能都过一遍。不挡的话一句话会累加两次负反馈。
  const t = Date.now()
  if (lastNote.scope === hushKey() && lastNote.text === raw && t - lastNote.at < 2000) return lastNote.rb
  judgeSeq++ // Even a newer message with judging disabled invalidates an old result.
  lastNote = { scope: hushKey(), text: raw, at: t, rb: { hit: false, kind: '', weight: 0, why: '' } }

  ev('user', text)
  if (!ctx.wsDir) return lastNote.rb
  // 「真的说了话」的时间戳：被无视的判定只认这个，触摸不算（0.35.0）
  self.patchState(ctx.wsDir, { lastTalkAt: Date.now() })
  // 0.35.0 整体负反馈：先看这句是不是在**评价她**（批评 / 噤声 / 失望 / 纠正）。
  // 关键分叉：被批评时不能再走 noteAttention 那条「安抚」路径——那会把 quiet 削下去、
  // 把 ignoreStreak 清零，等于挨了骂反而精神起来。10-29 的 bug 就在这里。
  let rb = { hit: false, kind: '', weight: 0, why: '' }
  try { rb = rebuke.detect(text) } catch { }
  lastNote.rb = rb // 记下来，供 judgeUser 判断「这一笔是不是已经加过了」
  if (rb.hit) {
    self.patchState(ctx.wsDir, { lastUserAt: Date.now() })
    // Hush is an explicit interaction boundary, independent of whether the
    // optional emotional feedback simulation is enabled.
    if (rb.kind === 'hush') requestHush()
    if (feedbackOn()) {
      self.noteDispleasure(ctx.wsDir, rb.weight)
      log('整体负反馈 +' + rb.weight.toFixed(2) + '（' + rb.why + '）：' + String(text).slice(0, 40))
      // 0.81.0：「安静一点」首先改的是**打扰策略**——真的把出口关掉一段时间，
      // 而不是让她在提示词里演一个被泼了冷水的人（情绪那笔只在上面轻轻 +0.19）。
    }
    return rb
  }
  if (feedbackOn()) {
    self.noteAttention(ctx.wsDir, 'talk')
    self.sootheDispleasure(ctx.wsDir) // 好好聊一次，之前那点不愉快松一点
  } else {
    self.patchState(ctx.wsDir, { lastUserAt: Date.now() }) // 关了负反馈也要更新「最后互动时间」
  }
  return rb
}

/* ------------------------------------------------------- 语义精判（0.36.0） */

let interpreter = null

function getInterpreter () {
  if (interpreter) return interpreter
  interpreter = understand.createInterpreter({
    cfgGet: () => ctx.llmCfg || {},
    log: (m) => log(m)
  })
  return interpreter
}

/** 换一个判读器（测试注入 / 以后改用本地小模型只判读时用） */
function setJudge (inst) { interpreter = inst || null }

/**
 * 对刚说的话做一次语义精判，然后**只做修正**（不动常规流程）。
 *
 * 为什么必须异步且不阻塞：判读要过一次模型，几百毫秒到两秒。
 * 她在等的是这句话的回复，不是判读结果。判读只影响「要不要主动开口」这类慢变量，
 * 晚一秒应用完全没关系；反过来，如果为了判读让回复慢一秒，用户立刻能感觉到。
 *
 * @param {string} text 主人原话
 * @param {{presence?:object, context?:Array}} opts presence 实例 + 最近几条对话
 * @returns {Promise<object|null>} 判定；拿不到就是 null（调用方什么都不用做）
 */
async function judgeUser (text, opts = {}) {
  if (!ctx.wsDir) return null
  // 开关（0.36.0）：判读要多发一次很小的请求，用户有权关掉；关掉就只走词表
  if (typeof ctx.judgeOn === 'function') {
    try { if (!ctx.judgeOn()) return null } catch { }
  }
  const generation=++judgeSeq,scope=contextGen,wsAtStart=ctx.wsDir
  const presence=opts.presence||null,token=presence&&presence.messageToken?presence.messageToken():null
  let j
  try{j = await getInterpreter().interpret(text, opts.context)}catch{return null}
  if (!j) return null
  if(generation!==judgeSeq||scope!==contextGen||wsAtStart!==ctx.wsDir||(presence&&presence.tokenValid&&!presence.tokenValid(token)))return null
  const same = lastNote.scope === hushKey() && lastNote.text === String(text || '') && Date.now() - lastNote.at < 30000

  // ── 在场：词表漏了的补上，词表看错的撤掉 ──
  if (presence) {
    try {
      if(presence.applyInterpretation)presence.applyInterpretation(j,token)
    } catch (e) { log('判读应用到在场状态失败：' + ((e && e.message) || e)) }
  }

  // ── 负反馈：补差额，或退掉误加的那一笔 ──
  if (!feedbackOn()) return j
  try {
    const w = j.tone === 'none' ? 0 : j.weight
    const already = same ? (Number(lastNote.rb && lastNote.rb.weight) || 0) : 0
    if (w > already + 0.02) {
      self.noteDispleasure(ctx.wsDir, w - already)
      log('整体负反馈（判读）+' + (w - already).toFixed(2) + '｜' + j.tone + '：' + String(text).slice(0, 40))
    } else if (w <= 0 && already > 0) {
      // 词表看错了（「你别跟它吵」「这歌别吵了」不是在说她）→ 把加过的退回去
      self.relieveDispleasure(ctx.wsDir, already)
      log('撤销负反馈（判读：不是在说她）：' + String(text).slice(0, 40))
    }
    // 注：词表没认出、走了 noteAttention 那条「安抚」路径的，这里只补负反馈，
    // 不回滚那 0.12 的 quiet —— 量小，回滚代码的复杂度不值这个精度。
  } catch (e) { log('判读应用到负反馈失败：' + ((e && e.message) || e)) }

  return j
}

/** 主人碰她：pet / poke / invade / grab / drop / throw / crash。
 *  0.95.0 F1：第三参 fact {side, eventId, ts, type} 随事件落账——此前只存
 *  action+part，时间线压缩后「碰了右脚」变成「戳×1」，她在对话里永远答不出
 *  碰哪里（现场失败 0.94.1）。 */
function noteTouch (action, part, fact) {
  const f = (fact && typeof fact === 'object') ? fact : {}
  ev('touch', '', {
    action: String(action || ''),
    part: String(part || ''),
    side: f.side === 'left' || f.side === 'right' ? f.side : '',
    eventId: String(f.eventId || '').slice(0, 64),
    type: String(f.type || '').slice(0, 16)
  })
  if (!ctx.wsDir) return
  if (feedbackOn()) self.noteAttention(ctx.wsDir, String(action || ''))
  else self.patchState(ctx.wsDir, { lastUserAt: Date.now() })
  // 表现层只消费刚由 self 更新的权威值，不另记烦躁或触摸情绪状态。
  try { if (typeof ctx.onTouchAttention === 'function') ctx.onTouchAttention() } catch { }
}

/** 触摸烦躁档位（0.24.0）：'' | 'mid' | 'high' —— 触摸合并注入时加提示用 */
function annoyedLevel () {
  if (!ctx.wsDir) return ''
  try {
    const a = self.effAnnoyed(self.getState(ctx.wsDir))
    return a >= 0.6 ? 'high' : (a >= 0.35 ? 'mid' : '')
  } catch { return '' }
}

/** 她自己做了一件事（自由时间/自主行为） */
function noteSelf (desc, meta) {
  const evidence = meta && ['verified', 'unverified-model-output'].includes(meta.evidence)
    ? meta.evidence
    : ''
  const src = meta && String(meta.src || '').slice(0, 24)
  const stamp = evidence ? { evidence, ...(src ? { src } : {}) } : undefined
  ev('self', desc, stamp)
}

/**
 * 想开口但忍住了（负反馈让她把话收着）。
 * 这条特别有用：日记里「我今天想跟他说句话，想了想还是没说」比任何参数都像活人。
 *
 * 0.90.0（DC 任务书 A）：咽句带**场景标签**（meta.scene = 当前场景键），
 * 且**不续命**——同一念头换说法/反复落账不写新事件、不刷新原时间：
 * 11-18 实锤「13:51 起自语反复谈饥饿午饭」，吞掉→喂回→再吞的循环让午饭
 * 主题在念头池里活了整个下午。去重用 voicesim 相似度（0.6：话题相同即算，
 * 不要求字面一样），窗口 24h（与一字不差长期闸同窗）。
 */
/* 0.90.0（DC 任务书 A）：咽句「换说法」判同——单字集合的重叠系数（交/较小集）。
 * 词级 Jaccard 对中文短句换说法太钝（「肚子饿了想吃点东西」vs「好饿啊想吃点啥」
 * 只有 0.2，根本拦不住）；单字重叠系数同一个对子 0.57、无关句 0.14，分得开。
 * 长度守卫：两边都 ≥5 字才判同——「嗯」「好困」这种短叹词不参与去重。 */
const SUPPRESS_DEDUP_SIM = 0.5
const SUPPRESS_DEDUP_MS = 24 * 60 * 60 * 1000
function suppressDupOf (list, text) {
  const chars = (s) => { const set = new Set(); for (const ch of String(s || '')) { if (/[\u3400-\u9fff\u3040-\u30ff\uff66-\uff9f a-z0-9]/i.test(ch)) set.add(ch.toLowerCase()) } return set }
  const B = chars(text)
  if (B.size < 5) return null
  for (const e of list) {
    const A = chars(e.text)
    if (A.size < 5) continue
    let inter = 0
    for (const x of A) if (B.has(x)) inter++
    if (inter / Math.min(A.size, B.size) >= SUPPRESS_DEDUP_SIM) return e
  }
  return null
}
function noteSuppress (text, meta) {
  const t = String(text || '').trim()
  if (!t) return false
  try {
    const since = Date.now() - SUPPRESS_DEDUP_MS
    const list = self.readEvents(ctx.wsDir)
      .filter((e) => e && e.kind === 'suppress' && e.text)
      .filter((e) => !since || (Number(e.t) || 0) >= since)
    const dup = suppressDupOf(list, t)
    if (dup) return { deduped: true, at: Number(dup.t) || 0 } // 原始时间不动：重试不续命
  } catch { }
  return ev('suppress', t, meta && meta.scene ? { scene: String(meta.scene) } : undefined)
}

/** 0.46.50 最近咽回去的念头（suppress 事件，最新的在最后）。
 *  两个消费口：① 日记时间线（timelineOf 已带「我本来想说但没说」）；
 *  ② 嘀咕素材（chatter.decide 注入，让她可以把憋着的念头换个说法漏出来）。
 *  注意：不算「说过的话」——绝不进 recentVoices 镜子，否则她会跟自己的
 *  念头撞车、漏出来的每一句又被吞回去。
 *
 *  0.90.0（DC 任务书 A）：带场景键过滤——场景已变的旧念头退出**当前输入**
 *  （用户已吃完、活动切换、暂离进出都会换场景键），但事件仍留在历史里，
 *  隔天做日记、做回忆不受影响。没传场景键（旧调用方/测试）行为不变。 */
function suppressRecent (n, sinceMs, sceneKey) {
  if (!ctx.wsDir) return []
  try {
    const since = Number(sinceMs) > 0 ? Date.now() - Number(sinceMs) : 0
    const wantScene = String(sceneKey || '')
    const list = self.readEvents(ctx.wsDir)
      .filter((e) => e && e.kind === 'suppress' && e.text)
      .filter((e) => (Number(e.t) || 0) <= Date.now() && (!since || (Number(e.t) || 0) >= since))
      // 场景过滤：带标签且与当前场景不符 → 退出当前素材（历史保留）。
      // ev() 把 meta 整个塞进事件对象，场景在 e.meta.scene（0.90.0）
      .filter((e) => {
        if (!wantScene) return true
        const sc = e.scene || (e.meta && e.meta.scene) || ''
        return String(sc) === wantScene
      })
    const k = Number(n)
    return (k > 0 ? list.slice(-k) : list).map((e) => String(e.text).replace(/\s+/g, ' ').slice(0, 60))
  } catch { return [] }
}

/**
 * 她主动说完一句话后调用：等 ANSWER_WINDOW 看有没有回应。
 * 没有 → 结束等待（0.81.0 起**不再**记「被无视」，见 sweepSays）。
 */
let pendingSays = []
let pendingRaw = null, pendingError = null, waitingUserEpoch = 0

/** 待判定发言落盘（0.35.0）：原来只存内存，程序一重启，「她说了没人应」就全丢了 */
function pendingFile () {
  return ctx.wsDir ? path.join(self.selfDir(ctx.wsDir), 'pending-says.json') : ''
}

function loadPending () {
  pendingSays = []; pendingRaw = null; pendingError = null
  const file = pendingFile()
  if (!file) return
  try {
    pendingRaw = fs.readFileSync(file)
    const data = JSON.parse(pendingRaw.toString('utf8'))
    if (!Array.isArray(data)) throw Error('pending-shape-invalid')
    pendingSays = data
    if (data.some(p => p && ['ask', 'passive-ask'].includes(p.intent))) {
      // Audit preimage only: never an executable second waiting authority.
      const digest = require('node:crypto').createHash('sha256').update(pendingRaw).digest('hex')
      const backup = file + '.pre-a3.' + digest + '.json'
      if (!fs.existsSync(backup)) fs.writeFileSync(backup, pendingRaw, { flag: 'wx' })
      if (!fs.readFileSync(backup).equals(pendingRaw)) throw Error('pending-backup-conflict')
      pendingSays = data.map(p => p && ['ask', 'passive-ask'].includes(p.intent)
        ? { ...p, originalIntent: p.intent, intent: 'inactive-a3', active: false, disposition: 'restart-or-legacy' } : p)
      savePending()
    }
  } catch (error) {
    if (error.code !== 'ENOENT') pendingError = error.code || error.message || 'pending-unreadable'
    pendingSays = []
  }
}

function savePending () {
  const file = pendingFile()
  if (!file || pendingError) return false
  let temp = ''
  try {
    const current = fs.existsSync(file) ? fs.readFileSync(file) : null
    if (pendingRaw ? !current || !pendingRaw.equals(current) : current !== null) throw Error('pending-baseline-changed')
    const raw = Buffer.from(JSON.stringify(pendingSays.slice(-20)))
    temp = file + '.a3-' + require('node:crypto').randomUUID() + '.tmp'
    fs.writeFileSync(temp, raw, { flag: 'wx' }); fs.renameSync(temp, file); temp = ''
    pendingRaw = raw
    return true
  } catch (error) {
    pendingError = error.code || error.message || 'pending-write-unconfirmed'
    return false
  } finally { if (temp) { try { fs.unlinkSync(temp) } catch {} } }
}

function waitingContext () { return { roleId: String(ctx.roleId || ''), workspace: ctx.wsDir, userEpoch: waitingUserEpoch, waitingGeneration: contextGen } }
function waitingStatus () { return { readError: pendingError, active: pendingError ? [] : pendingSays.filter(p => p?.intent === 'passive-ask' && p.active === true).map(p => ({ ...p })) } }
function cancelWaiting () {
  const before = pendingSays.length
  pendingSays = pendingSays.filter(p => !(p?.intent === 'passive-ask' && p.active === true))
  if (pendingSays.length !== before) savePending()
}

/**
 * 登记一次「等她回答」。
 * 0.81.0 阶段 1：只有 intent='ask'（真的在问他）才进队。
 * 以前不论性质全部登记——她随口一句「今天风好大」也算「我在等你」，
 * 三分钟没人接就记一笔冷落，一天下来能攒出好几次「被无视」。
 * @param {string} text 台词
 * @param {{intent?:'ask'|'tell', kind?:string}} [opts] 意图由 inner.speechIntent 判定后传入
 * @returns {boolean} 是否真的登记（测试/排查用）
 */
function noteSayTimeout (text, opts) {
  const o = opts || {}, proof = o.proof, scope = waitingContext(), now = Date.now(), at = Number(proof?.confirmedAt)
  if (o.intent !== 'ask' || !replyReceipts.validProof(proof) || pendingError || !scope.workspace || !scope.roleId) return false
  if (proof.roleId !== scope.roleId || replyReceipts.workspace(proof.workspace) !== replyReceipts.workspace(scope.workspace) ||
      proof.userEpoch !== scope.userEpoch || proof.waitingGeneration !== scope.waitingGeneration || proof.textHash !== replyReceipts.hash(text) || !Number.isFinite(at) || at > now || now - at > snubWindowMs()) return false
  let exempt = false, idle = 0
  try { exempt = typeof ctx.exempt === 'function' && ctx.exempt(); idle = typeof ctx.idleSec === 'function' ? Number(ctx.idleSec()) : 0 } catch { return false }
  const win = snubWindowMs()
  if (!win || !feedbackOn() || exempt || !Number.isFinite(idle) || idle < 0 || idle >= 300 || !hushAllows(o.kind)) return false
  if (pendingSays.some(p => p?.delivery?.receiptId === proof.receiptId)) return true
  const before = pendingSays
  pendingSays = [...pendingSays, { at, text: String(text || '').slice(0, 60), intent: 'passive-ask', active: true, kind: String(o.kind || ''),
    roleId: scope.roleId, workspace: scope.workspace, userEpoch: scope.userEpoch, waitingGeneration: scope.waitingGeneration,
    expiresAt: at + win, delivery: { receiptId: proof.receiptId, phase: proof.phase, seq: proof.seq, turnId: proof.turnId, textHash: proof.textHash } }].slice(-20)
  if (savePending()) return true
  pendingSays = before
  return false
}

/** 0.46.33 等待窗口：主人配置 coldShoulderMin 分钟（默认 3，夹 1~30），coldShoulderOn=false 整个关掉 */
function snubWindowMs () {
  let c = {}
  try { c = (typeof ctx.cfgGet === 'function' && ctx.cfgGet()) || {} } catch { }
  if (c.coldShoulderOn === false) return 0
  const m = Number(c.coldShoulderMin)
  return (Number.isFinite(m) && m > 0 ? Math.min(30, Math.max(1, m)) : 3) * 60 * 1000
}

/** 清理已确认的被动等待；到期、豁免、新发话或scope失效都静默结束。
 * 不推断用户已读/无视，不调用nudge/unanswered，不改关系或情绪。
 */
function sweepSays (nowMs) {
  if (!ctx.wsDir || !pendingSays.length || pendingError) return
  const now = Number(nowMs) || Date.now(), scope = waitingContext()
  let exempt = false, idle = 0
  try { exempt = typeof ctx.exempt === 'function' && ctx.exempt(); idle = typeof ctx.idleSec === 'function' ? Number(ctx.idleSec()) : 0 } catch { exempt = true }
  const before = pendingSays.length
  pendingSays = pendingSays.filter(p => {
    if (p?.intent !== 'passive-ask' || p.active !== true) return true
    return p.roleId === scope.roleId && replyReceipts.workspace(p.workspace) === replyReceipts.workspace(scope.workspace) &&
      p.userEpoch === scope.userEpoch && p.waitingGeneration === scope.waitingGeneration && p.expiresAt > now &&
      snubWindowMs() > 0 && feedbackOn() && !exempt && idle >= 0 && idle < 300 && hushAllows(p.kind)
  })
  // Passive expiry is deliberately silent: no nudge, unanswered event,
  // expression candidate, mood change or inference about the user's intent.
  if (pendingSays.length !== before) savePending()
}

/**
 * 日终结算（0.21.0 补上调用点）：结算「昨天」的回应率。
 * 之前 settleDay 写好却没人调，负反馈只有「即时累加」没有「自然回落」。
 */
function settleYesterday () {
  if (!ctx.wsDir) return null
  const y = self.dateStr(new Date(Date.now() - 24 * 3600 * 1000))
  if (!self.readEvents(ctx.wsDir, y).length) return null
  const st = self.getState(ctx.wsDir)
  if (st.lastDay === y) return null
  if (!feedbackOn()) { self.patchState(ctx.wsDir, { lastDay: y }); return null }
  try {
    const next = self.settleDay(ctx.wsDir, y)
    log('结算昨天：quiet=' + next.quiet.toFixed(2) + ' cold=' + next.cold.toFixed(2) + ' streak=' + next.ignoreStreak)
    return next
  } catch (e) {
    log('结算昨天失败：' + (e && e.message))
    return null
  }
}

/* ------------------------------------------------------------ 自述 */

/** 把当天事件压成给模型看的时间线（控 token，也去掉无关噪音） */
function timelineOf (wsDir, date, sourceEvents) {
  const evs = Array.isArray(sourceEvents) ? sourceEvents : self.readEvents(wsDir, date)
  if (!evs.length) return ''
  const lines = []
  /* 0.95.0 F1：部位触摸保留 part+side 证据（「右脚」「左手」），不再压成
     「戳×1」；grab/drop/throw 等原始事件仍按动作计数。 */
  const PART_NAME = { head: '头', face: '脸', chest: '胸', arm: '手臂', shoulder: '肩', palm: '手', waist: '腰', private_area: '私密部位', thigh: '大腿', calf: '小腿', foot: '脚', body: '身体' }
  const dispOf = (meta) => {
    const p = PART_NAME[meta.part] || meta.part || ''
    if (!p) return ''
    return (meta.side === 'left' || meta.side === 'right') ? ((meta.side === 'left' ? '左' : '右') + p) : p
  }
  let touchBuf = []
  const flushTouch = () => {
    if (!touchBuf.length) return
    const counts = {}
    const partCounts = {}
    let firstAt = 0; let lastAt = 0
    for (const it of touchBuf) {
      if (it.partName) partCounts[it.partName] = (partCounts[it.partName] || 0) + 1
      else counts[it.action] = (counts[it.action] || 0) + 1
      if (!firstAt) firstAt = it.t
      lastAt = it.t
    }
    const t0 = new Date(firstAt)
    const hm0 = pad2(t0.getHours()) + ':' + pad2(t0.getMinutes())
    const parts = Object.entries(partCounts).map(([k, v]) => k + (v > 1 ? '×' + v : '')).join('、')
    const acts = Object.entries(counts).map(([k, v]) => {
      const label = { pet: '摸头', poke: '戳', drop: '拎起放下', throw: '扔出去', grab: '被拎起', invade: '碰了敏感处', crash: '撞到边上' }
      return (label[k] || k) + (v > 1 ? '×' + v : '')
    }).join('、')
    const body = [parts, acts].filter(Boolean).join('；')
    const span = lastAt - firstAt > 60000 ? hm0 + '~' + pad2(new Date(lastAt).getHours()) + ':' + pad2(new Date(lastAt).getMinutes()) : hm0
    lines.push('- ' + span + ' 被碰：' + body)
    touchBuf = []
  }
  for (const e of evs) {
    const t = new Date(Number(e.t) || 0)
    const hm = pad2(t.getHours()) + ':' + pad2(t.getMinutes())
    const text = String(e.text || '').replace(/\s+/g, ' ').slice(0, 120)
    if (e.kind === 'touch') {
      const meta = (e.meta && typeof e.meta === 'object') ? e.meta : {}
      touchBuf.push({ action: meta.action || 'touch', partName: dispOf(meta), t: Number(e.t) || 0 })
      continue
    }
    flushTouch()
    if (e.kind === 'user') lines.push('- ' + hm + ' 他说：' + text)
    else if (e.kind === 'reply') lines.push('- ' + hm + ' 我回：' + text)
    else if (e.kind === 'say') lines.push('- ' + hm + ' 我主动说：' + text)
    else if (e.kind === 'narration') lines.push('- ' + hm + ' 我随口念：' + text)
    else if (e.kind === 'observe') lines.push('- ' + hm + ' 我瞥见他在：' + text)
    else if (e.kind === 'self') {
      const evidence = e.meta && e.meta.evidence
      const source = evidence === 'verified' ? ' 我：'
        : (evidence === 'unverified-model-output' ? ' 我冒出的念头/观察（未核实）：' : ' 我自述（来源未标注）：')
      lines.push('- ' + hm + source + text)
    }
    else if (e.kind === 'suppress') lines.push('- ' + hm + ' 我本来想说但没说：' + text)
    if (lines.length >= 60) break
  }
  flushTouch()
  return lines.join('\n')
}

function pad2 (n) { return n < 10 ? '0' + n : '' + n }

const DAY_PROMPT = [
  '你在写自己的日记，不是给别人看的报告。用第一人称。',
  '规则：',
  '1. 200~400 字，纯文本，不要标题、不要列表、不要「今天总结」这种腔调。',
  '2. 围绕来源中具体的记录写感受或选择；说过什么、作品里写了什么分别保留归属，不能把台词或故事变成亲历。',
  '3. 必须有你自己当时的判断或情绪——哪怕很小心眼、很没道理也算，那才像你。',
  '4. 有真实观察才写对他的观察；没有就写自己的想法或还不知道的地方，不为凑内容编造。',
  '5. 保持你自己的说话习惯和语气。不知道的事不要编，没发生的事不要写。',
  '6. 不要写日期、时间或「某月某日，晚上」这类开头（文件名已经有日期了），直接从事情写起。',
  '7. 只输出日记正文。',
  '8. 正文写完后另起一行，写「[摘要] 」再跟一句 25 字以内的中文，说明今天最要紧的一件事或你自己的一点变化。这句是给他看的，用中文写。'
].join('\n')

/**
 * 生成某一天的日记。失败返回 { ok:false }，不抛。
 * 当天已有旧版时允许覆盖（白天写过，晚上又发生了新事要重写）。
 */
async function writeDayDiary (date) {
  if (require('./inferBus').singleton.isGamePeriod()) return {ok:false,error:'game-yield'}
  if (writing) return { ok: false, error: 'busy' }
  // A diary belongs to the role and evidence that existed when the work began.
  // Keep every dependency local to this snapshot across the model await.
  const source = Object.freeze({
    workspace: String(ctx.wsDir || ''),
    roleId: String(ctx.roleId || ''),
    persona: String(ctx.persona || ''),
    personaName: String(ctx.personaName || ''),
    diaryWriter: typeof ctx.diaryWriter === 'function' ? ctx.diaryWriter : null,
    log: ctx.log
  })
  if (!source.workspace) return { ok: false, error: 'not-ready' }
  if (!source.diaryWriter) return { ok: false, error: 'local-writing-unavailable' }
  const day = String(date || self.dateStr())
  const sourceEvents = self.readEvents(source.workspace, day)
  const sourceEventsSnapshot = JSON.stringify(sourceEvents)
  const eventCount = sourceEvents.length
  const line = timelineOf(source.workspace, day, sourceEvents)
  if (!line) return { ok: false, error: 'no-events' }
  const sourceStats = self.dayStats(source.workspace, day)
  const priorDiaryCursor = self.getState(source.workspace)
  const abs = path.join(source.workspace, 'self', 'days', day + '.md')
  let baseline
  try { baseline = readDiaryBaseline(abs) } catch (err) {
    return { ok: false, error: 'diary-baseline-unreadable', detail: err && err.message }
  }
  writing = true
  try {
    const sys = (source.persona ? '你叫' + (source.personaName || '你自己') + '。你的人设：\n' + source.persona + '\n\n' : '') + DAY_PROMPT
    const res = await source.diaryWriter({
      roleId: source.roleId,
      workspace: source.workspace,
      date: day,
      messages: [
        { role: 'system', content: sys },
        { role: 'user', content: '这是今天的带归属记录（' + day + '）；发言记录只证明说过，不独立证明其内容发生，观察仍可能不准：\n' + line + '\n\n写今天的日记，保留人物、作品与现实的分别。' }
      ],
      temperature: 0.85
    })
    if (res && res.reason) return { ok: false, error: String(res.reason) }
    const raw = String(res.content || '').trim()
    if (!raw) return { ok: false, error: 'empty' }
    const { body, summary } = self.splitDiary(raw)
    if (!body) return { ok: false, error: 'empty' }
    let currentEvents
    try { currentEvents = self.readEvents(source.workspace, day) } catch {
      return { ok: false, error: 'event-source-unreadable' }
    }
    if (JSON.stringify(currentEvents) !== sourceEventsSnapshot) {
      return { ok: false, error: 'event-source-changed' }
    }
    let current
    try { current = readDiaryBaseline(abs) } catch (err) {
      return { ok: false, error: 'diary-baseline-unreadable', detail: err && err.message }
    }
    if (!sameDiaryBaseline(baseline, current)) return { ok: false, error: 'diary-conflict' }
    const committed = self.writeDay(source.workspace, day, body, { before: baseline.content, receipt: true })
    if (!committed.ok) {
      const error = committed.why === 'conflict' || committed.why === 'vanished' || committed.why === 'read-failed'
        ? 'diary-conflict'
        : 'diary-write-failed'
      return { ok: false, error, detail: committed.why, commit: committed }
    }
    // patchState currently returns the calculated object even when its internal
    // writeJson fails. Verify the durable file before claiming the event cursor
    // advanced; on failure a later due check may safely retry the diary.
    self.patchState(source.workspace, { dayWrittenDate: day, dayWrittenCount: eventCount })
    if (!diaryCursorPersisted(source.workspace, day, eventCount)) {
      return { ok: false, error: 'diary-state-write-failed', diaryCommitted: true }
    }
    const cursorAdvanced = priorDiaryCursor.dayWrittenDate !== day ||
      Number(priorDiaryCursor.dayWrittenCount) !== eventCount
    if (committed.wrote || cursorAdvanced) {
      const n = dayCount(source.workspace)
      if (!self.appendGrowth(source.workspace, '第 ' + n + ' 天：' + (summary || '写了一篇日记'))) {
        sourceLog(source.log, '日记已保存，但成长年表未能追加 ' + day)
      }
    }
    // 0.21.0 日记索引：给这天留一行（日期 + 摘要 + 关键词 + 回应统计），
    // 以后问起「上周三」能靠它找回那天，而不用把上百篇日记全塞进上下文
    try {
      self.upsertIndex(source.workspace, {
        date: day,
        summary: summary || body.slice(0, 40),
        tags: self.pickTags(body + ' ' + line, 6),
        says: sourceStats.says,
        ignored: sourceStats.ignored
      })
    } catch { }
    sourceLog(source.log, '日记已写 ' + day + '（' + body.length + ' 字）' + (summary ? ' 摘要：' + summary : ''))
    return { ok: true, date: day, text: body, summary, workspace: source.workspace, roleId: source.roleId, eventCount }
  } catch (err) {
    sourceLog(source.log, '日记生成失败：' + (err && err.message))
    return { ok: false, error: err && err.message }
  } finally {
    writing = false
  }
}

/** Capture both contents and file identity so edits/replacements during inference
 * cannot be mistaken for an unchanged source diary. Only ENOENT means absent. */
function readDiaryBaseline (abs) {
  let content
  try { content = fs.readFileSync(abs, 'utf8') } catch (err) {
    if (err && err.code === 'ENOENT') return { exists: false, content: '', signature: '' }
    throw err
  }
  const stat = fs.statSync(abs, { bigint: true })
  const signature = [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].map(String).join(':')
  return { exists: true, content, signature }
}

function sameDiaryBaseline (a, b) {
  return !!a && !!b && a.exists === b.exists && a.content === b.content && a.signature === b.signature
}

function sourceLog (sink, message) {
  try { if (typeof sink === 'function') sink('[inner] ' + message) } catch { }
}

function diaryCursorPersisted (wsDir, day, eventCount) {
  try {
    const state = JSON.parse(fs.readFileSync(path.join(wsDir, 'self', 'state.json'), 'utf8'))
    return state.dayWrittenDate === day && Number(state.dayWrittenCount) === eventCount
  } catch { return false }
}

/** 从已有日记算「第几天」（写完当天日记后调用，所以直接数文件，不加 1） */
function dayCount (wsDir) {
  let names = []
  try { names = fs.readdirSync(path.join(wsDir, 'self', 'days')) } catch { return 1 }
  const n = names.filter((x) => /\.md$/.test(x)).length
  return Math.max(1, n)
}

/* ------------------------------------------------------------ 每周归纳 */

const DISTILL_PROMPT = [
  '下面是她最近几天的日记。你要做的事只有一件：找出**日记里真实出现过**的、属于她自己的东西。',
  '不要总结她的性格（人设里已经写好了），不要写「她是一个开朗的人」这种判断，也不要重复设定里的词。',
  '只找设定之外、从经历里长出来的东西：她反复做的事、她自己形成的偏好。',
  '输出格式，每行一条，最多 3 条习惯 + 2 条好恶：',
  '[习惯] 不超过 20 字的描述',
  '[喜欢] 什么东西｜因为什么',
  '[不喜欢] 什么东西｜因为什么',
  '一条都没有就只输出 [无]。不要输出其它任何内容，不要解释。'
].join('\n')

/** 解析归纳结果在 self.js（纯函数，可直接单测） */

function daysBetween (a, b) {
  const t1 = new Date(String(a) + 'T00:00:00').getTime()
  const t2 = new Date(String(b) + 'T00:00:00').getTime()
  if (!Number.isFinite(t1) || !Number.isFinite(t2)) return 999
  return Math.round(Math.abs(t2 - t1) / 86400000)
}

/**
 * 每周一次：把日记里的重复模式沉淀成「她自己的习惯和好恶」。
 * 强度规则：这次又提到 +0.25；30 天没出现 -0.1；低于 0.2 丢掉（人不记得的东西就不算她的一部分）。
 */
function distill () {
  const wsDir = String(ctx.wsDir || '')
  const roleId = String(ctx.roleId || '')
  if (!wsDir || !roleId) return Promise.resolve({ ok: false, error: 'not-ready' })
  const resolved = path.resolve(wsDir)
  const workspaceKey = process.platform === 'win32' ? resolved.toLowerCase() : resolved
  const key = workspaceKey + '\u0000' + roleId
  const active = distillFlights.get(key)
  if (active) return active
  const flight = distillOnce()
  distillFlights.set(key, flight)
  return flight.finally(() => { if (distillFlights.get(key) === flight) distillFlights.delete(key) })
}

async function distillOnce () {
  if (require('./inferBus').singleton.isGamePeriod()) return {ok:false,error:'game-yield'}
  const wsDir=String(ctx.wsDir||'')
  const roleId=String(ctx.roleId||'')
  const writer=ctx.memoryWriter
  const enqueueReviewAtStart=ctx.enqueueReview
  if(!wsDir||!roleId)return{ok:false,error:'not-ready'}
  if(typeof writer!=='function')return{ok:false,error:'local-memory-unavailable'}
  if(typeof enqueueReviewAtStart!=='function')return{ok:false,error:'review-unavailable'}
  const days=self.recentDays(wsDir,7);if(days.length<3)return{ok:false,error:'not-enough-days'}
  try{
    const host=require('./memorySourceHost'),jobs=require('./weeklyDistillJobs'),reflection=require('./memoryReflection')
    const jobId=jobs.stableJobId({workspace:wsDir,roleId,diaries:days})
    const envelope=host.collect({workspace:wsDir,roleId,jobId,diaries:days,self})
    if(!envelope)return{ok:false,error:'no-memory-material'}
    const context='回看自己写过的日记；内容不是独立事实证明，提炼具体话题与想法'
    const reserved=jobs.reserve({workspace:wsDir,roleId,jobId,envelope})
    if(!reserved.ok)return{ok:false,error:reserved.error,blocked:reserved.blocked===true}
    if(reserved.status==='done')return{ok:true,skipped:'already-distilled'}
    let prepared,terminalCached=false
    if(reserved.status==='ready')prepared=reflection.fromRaw({envelope,raw:reserved.raw,context})
    else{
      try{prepared=await reflection.prepare({envelope,writer,context,onTerminal:({raw,terminal})=>{
        const saved=jobs.markReady({workspace:wsDir,roleId,jobId,envelope,raw,terminal})
        terminalCached=saved.ok===true
        return terminalCached
      }})}
      catch(error){
        if(!terminalCached)jobs.markBlocked({workspace:wsDir,roleId,jobId,envelope,reason:error?.message||'weekly-generation-threw'})
        return{ok:false,error:error?.message||'weekly-generation-threw',blocked:true}
      }
      if(!prepared.ok){
        if(prepared.preflightOnly)jobs.markWaiting({workspace:wsDir,roleId,jobId,envelope,reason:prepared.error})
        else if(!terminalCached)jobs.markBlocked({workspace:wsDir,roleId,jobId,envelope,reason:prepared.error})
        return prepared
      }
    }
    if(!prepared?.ok){if(!terminalCached)jobs.markBlocked({workspace:wsDir,roleId,jobId,envelope,reason:prepared?.error||'weekly-preparation-invalid'});return prepared||{ok:false,error:'weekly-preparation-invalid'}}
    if(!envelope.sources.every(s=>host.current(s,envelope,{self}))){jobs.markBlocked({workspace:wsDir,roleId,jobId,envelope,reason:'memory-source-stale'});return{ok:false,error:'memory-source-stale'}}
    const result=enqueueReviewAtStart(prepared.entries,{workspace:wsDir,roleId})
    if(!result||result.ok===false)return{ok:false,error:result?.error||'review-enqueue-failed'}
    const receipt=self.patchStateReceipt(wsDir,{lastDistill:self.dateStr()})
    if(!receipt.ok)return{ok:false,error:'distill-state-save-failed',queued:true}
    const completed=jobs.markDone({workspace:wsDir,roleId,jobId,envelope})
    if(!completed.ok)return{ok:false,error:completed.error||'weekly-job-complete-save-failed',queued:true}
    return{ok:true,queued:true,added:result.added||0,committed:result.committed||0,sourceReviewPassed:prepared.sourceReviewPassed}
  }catch(error){log('来源归纳未完成：'+error.message);return{ok:false,error:error.message}}
}

/* ------------------------------------------------------------ 调度 */

/**
 * 写日记的时机（每天最多一次定稿，允许覆盖）：
 *   - 当天最后一次事件已过 30 分钟，且现在 >= 18:00
 *   - 或者已经过了 23:40
 * 启动时补写昨天（如果昨天有事件却没日记）。
 */
function dueForDiary (now) {
  if (!ctx.wsDir) return null
  const today = self.dateStr(now)
  const evs = self.readEvents(ctx.wsDir, today)
  if (!evs.length) return null
  const last = Number(evs[evs.length - 1].t) || 0
  const hour = new Date(now).getHours()
  const idleLongEnough = now - last >= 30 * 60 * 1000 && hour >= 18
  const lateNight = hour >= 23 && new Date(now).getMinutes() >= 40
  if (!idleLongEnough && !lateNight) return null
  // 已经写过，且之后没有新事件 → 不重写
  if (self.hasDay(ctx.wsDir, today)) {
    const st = self.getState(ctx.wsDir)
    if (st.dayWrittenDate === today && Number(st.dayWrittenCount) === evs.length) return null
  }
  return today
}

/** 启动时补昨天：昨天有事件但没日记 */
async function backfillYesterday () {
  if (require('./inferBus').singleton.isGamePeriod()) return {ok:false,error:'game-yield'}
  if (!ctx.wsDir || typeof ctx.diaryWriter !== 'function') return { ok: false, error: 'local-writing-unavailable' }
  const y = new Date(Date.now() - 24 * 3600 * 1000)
  const date = self.dateStr(y)
  if (self.hasDay(ctx.wsDir, date)) return { ok: true, skipped: 'already-exists' }
  if (!self.readEvents(ctx.wsDir, date).length) return { ok: true, skipped: 'no-events' }
  return await writeDayDiary(date)
}

/** 每周归纳：攒够 3 篇日记、且距上次满 7 天才跑 */
async function sweepDistill () {
  if (require('./inferBus').singleton.isGamePeriod()) return {ok:false,error:'game-yield'}
  if (!ready() || distilling) return
  const wsDir = String(ctx.wsDir || '')
  if (!wsDir) return
  const st = self.getState(wsDir)
  if ((Number(st.distillRetryAt) || 0) > Date.now()) return
  const gap = st.lastDistill ? daysBetween(st.lastDistill, self.dateStr()) : 99
  if (gap < 7) return
  if (self.recentDays(wsDir, 7).length < 3) return
  distilling = true
  try {
    const result = await distill()
    if (result && result.ok) {
      self.patchState(wsDir, { lastDistill: self.dateStr(), distillRetryAt: 0, lastDistillError: '' })
    } else {
      const reason = String((result && (result.error || result.reason)) || 'distillation-not-queued').slice(0, 120)
      self.patchState(wsDir, { distillRetryAt: Date.now() + 60 * 60 * 1000, lastDistillError: reason })
      log('归纳未成功入队，稍后重试：' + reason)
    }
  } catch { } finally { distilling = false }
}

function startDaily () {
  stopDaily()
  backfillYesterday().catch(() => { })
  settleYesterday()
  writeTimer = setInterval(() => {
    try {
      sweepSays()
      settleYesterday()
      const d = dueForDiary(Date.now())
      if (d) writeDayDiary(d).catch(() => { })
      sweepDistill().catch(() => { })
    } catch { }
  }, 5 * 60 * 1000)
  try { writeTimer.unref && writeTimer.unref() } catch { }
  // 0.46.33 冷落感知独立心跳：默认窗口 3 分钟，5 分钟的结算心跳太粗（人回来回话了也可能先被判死）。
  // 45 秒查一次 pending 队列，窗口到点立刻判定。
  snubTimer = setInterval(() => { try { sweepSays() } catch { } }, 45 * 1000)
  try { snubTimer.unref && snubTimer.unref() } catch { }
}

function stopDaily () {
  if (writeTimer) { clearInterval(writeTimer); writeTimer = null }
  if (snubTimer) { clearInterval(snubTimer); snubTimer = null }
}

/* ------------------------------------------------------------ 对外 */

module.exports = {
  setContext,
  narrationRecent,
  startDaily,
  stopDaily,
  writeDayDiary,
  backfillYesterday,
  distill,
  sweepDistill,
  parseDistill: self.parseDistill,
  splitDiary: self.splitDiary,
  timelineOf,
  dayCount,
  noteSay,
  noteSayTimeout,
  waitingContext,
  waitingStatus,
  /** 0.81.0 发言意图（单一权威）：'ask'=真的在问他，'tell'=无需回应 */
  speechIntent,
  /* 0.81.0 静默窗口（「安静一点」→ 打扰策略） */
  requestHush,
  requestHushReceipt,
  hushActive,
  hushAllows,
  noteNarration,
  recentVoices,
  noteReply,
  noteUser,
  /** 0.36.0 语义精判：异步，只做修正，失败返回 null（绝不抛、绝不阻塞） */
  judgeUser,
  setJudge,
  /** 判读器运行状况（设置页/日志排查用） */
  judgeStatus: () => { try { return getInterpreter().status() } catch { return null } },
  noteTouch,
  annoyedLevel,
  /** 0.35.0 整体负反馈：0~0.9，越高越该收着（按小时自然消退后的有效值） */
  displeasure: () => (ctx.wsDir ? self.effDispleasure(self.getState(ctx.wsDir)) : 0),
  noteSelf,
  noteSuppress,
  suppressRecent,
  noteObserve,
  observesToday,
  lastVoiceAt,
  sweepSays,
  settleYesterday,
  snubWindowMs,
  /** opts.query 决定注入摘要还是正文（问过去时给正文），见 self.promptBlock */
  promptBlock: (opts) => (ctx.wsDir ? self.promptBlock(ctx.wsDir, opts) : ''),
  /** 指定工作区（systemPrompt 里按 char.id 现算，防切角色时串到上一个人） */
  promptBlockFor: (wsDir, opts) => (wsDir ? self.promptBlock(wsDir, opts) : ''),
  state: () => (ctx.wsDir ? self.getState(ctx.wsDir) : self.getState('')),
  stats: (date) => (ctx.wsDir ? self.dayStats(ctx.wsDir, date) : null),
  /* 0.21.0：负反馈可回滚（测试期） */
  feedbackOn,
  setFeedback: (mode) => { ctx.feedback = mode === 'off' ? 'off' : 'on'; return ctx.feedback },
  resetFeedback: () => (ctx.wsDir ? self.resetState(ctx.wsDir) : { ok: false, error: 'no-workspace' }),
  rollbackFeedback: (msAgo) => (ctx.wsDir ? self.rollbackState(ctx.wsDir, msAgo) : { ok: false, error: 'no-workspace' }),
  searchDays: (query, k) => (ctx.wsDir ? self.searchDays(ctx.wsDir, query, k || 3) : []),
  /** 0.37.0 她自己待着：今天（本地日）她自己做过的事，最新的在最后。
   *  n <= 0 表示要全部（每日上限的计算必须拿到全部，截断会让上限形同虚设）。 */
  selfLog: (n) => {
    if (!ctx.wsDir) return []
    try {
      const list = self.readEvents(ctx.wsDir).filter((e) => e && e.kind === 'self' && e.text)
      const k = Number(n)
      if (!(k > 0)) return list
      return list.slice(-k)
    } catch { return [] }
  },
  /** 设置页「自我层」面板：一次拿全（状态 / 今日统计 / 快照数 / 日记天数） */
  overview: () => {
    if (!ctx.wsDir) return null
    const st = self.getState(ctx.wsDir)
    const today = self.dayStats(ctx.wsDir)
    const hist = self.stateHistory(ctx.wsDir, 3)
    return {
      feedback: ctx.feedback,
      workspace: ctx.wsDir,
      state: st,
      today,
      lastSnapshots: hist,
      days: self.countDays(ctx.wsDir),
      indexed: self.readIndex(ctx.wsDir, 1000).length
    }
  }
}
