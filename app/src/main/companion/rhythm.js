'use strict'
/**
 * AI 伴侣 · 开口节奏器（rhythm，0.42.0）
 *
 * 用户 2026-10-29 22:16 的原话：
 * 「这个屏幕陪伴只保留每小时主动问多少次是不是更好，随机频率是不是更好」
 *
 * 判断：方向对，但「随机」不能是均匀随机。原因见下。
 *
 * ── 之前的病灶 ──────────────────────────────────────────────
 * 三条主动通道各有一套自己的闸：
 *   看屏搭话  每 180 秒看一眼 + 冷却 10 分钟 + 每小时最多 4 次
 *   碎碎念    每天 5 次，间隔 50~110 分钟均匀随机
 *   她自己待着 每天 8 件，间隔 20~60 分钟均匀随机
 * 各自掷各自的骰子，结果是同一种病：
 *   · 只要你一直在电脑前，「看屏」这条就退化成**每 10 分钟一次**的打卡
 *     （冷却就是节拍器，条件满足一次就准点响一次）
 *   · 三路互相不知道对方刚说了话，于是会在同一个十分钟里撞成连珠炮，
 *     然后整小时鸦雀无声
 *   · 均匀随机（→ 泊松）听着仍然是「均匀的」，只是换了张脸
 *
 * ── 依据 ──────────────────────────────────────────────────
 * Barabási, Nature 435:207 (2005)：人类同类动作的间隔时间是**重尾**的，
 * 表现为「一阵子连着做几件，然后很长一段安静」，而不是泊松那种匀速。
 * 所以这里用**对数正态**：多数间隔落在目标值附近，但尾巴很长，
 * 偶尔会安静一小时；再叠一个「成簇」概率（连着补一句）。
 *
 * 唯一的旋钮是 perHour。看屏/碎碎念/她自己待着 全部改成向这里申请开口权，
 * 于是「每小时几次」第一次真的是她**整体**对你说话的次数。
 *
 * ── 优先级 ────────────────────────────────────────────────
 *   'time'    时间观念（该休息了 / 深夜劝睡 / 你回来了）—— 有信息量，允许突破预算，
 *             但仍守着最小间隔，不会跟上一句贴在一起
 *   'speech'  她看到什么、想跟你说话 —— 正常走预算
 *   'talk'    自言自语（不期待回应）—— 正常走预算，但预算紧张时最先被牺牲
 *
 * 纯函数（nextGapMs / budgetOf / gauss）+ 一个极小的状态壳，node:test 直接可测。
 */

const dailyState = require('./daily-state') // 0.46.28 她自己的作息：睡眠时段主动开口全停
const personaCadence = require('./personaCadence')

const DEFAULTS = {
  proactivePerHour: 3,     // 每小时大约主动开口几次（唯一的旋钮）
  minGapSec: 180,          // 两句之间至少隔多久（防连珠炮；成簇时也守这条）
  burstChance: 0.22,       // 「接着说一句」的概率
  sigma: 0.8,              // 对数正态的宽度：越大越容易出长静默
  maxGapMin: 210,          // 单次间隔上限（3.5 小时，再久就不像在陪着了）
  dailyMax: 24             // 每天硬上限（防翻车）
}

/** free 线的绝对下限：两句之间物理上至少隔多久（防连珠炮的兜底闸） */
function freeGapFloorMs (c) {
  return Math.max(20_000, (Number(c && c.talkFreeMinGapSec) || 30) * 1000)
}

/**
 * 0.98.2 free 线的自然间隔抽样（重尾，非均匀）。
 * 主人口径：可能 30 秒、3 分钟、5 分钟、30 分钟——不固定，但绝不连珠。
 * 分段加权：30% 快接（下限~2 分钟）、40% 常速（2~8 分钟）、
 * 20% 慢热（8~18 分钟）、10% 长静默（18 分钟~上限，默认 30 分钟）。
 */
function sampleFreeGap (c, r, cadence) {
  const timing = personaCadence.resolve(cadence)
  const f = Math.round(freeGapFloorMs(c) * timing.quietFloorScale)
  const maxMs = Math.max(f + 60_000, (Number(c && c.talkFreeMaxGapSec) || 1800) * 1000)
  const pick = (a, b) => a + Math.round(r() * (b - a))
  const u = r()
  let ms
  if (u < 0.30) ms = pick(f, Math.min(2 * 60_000, maxMs))                       // 快接：刚想到什么没说完
  else if (u < 0.70) ms = pick(2 * 60_000, Math.min(8 * 60_000, maxMs))         // 常速：大多数时候的呼吸感
  else if (u < 0.90) ms = pick(8 * 60_000, Math.min(18 * 60_000, maxMs))        // 慢热：忙自己的事去了
  else ms = pick(18 * 60_000, maxMs)                                            // 长静默：沉浸做事，忘了说话
  return Math.max(f, Math.min(Math.round(ms * timing.freeGapScale), maxMs))
}

/** Box-Muller：均匀随机 → 标准正态。单独提出来是为了测试能钉住分布 */
function gauss (rand) {
  const r = typeof rand === 'function' ? rand : Math.random
  let u = 0
  let v = 0
  // rand 可能返回 0（测试里注入定值），log(0) = -Infinity
  while (u === 0) u = r()
  while (v === 0) v = r()
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v)
}

/**
 * 下一次开口的间隔（毫秒）。
 * 对数正态按「均值 = 目标间隔」反解 —— exp(mu + sigma²/2) = mean，
 * 再扣掉成簇那一部分的贡献，保证长期实际频率接近 perHour。
 */
function nextGapMs (o) {
  const i = o || {}
  const perHour = Math.max(0.2, Number(i.perHour) || DEFAULTS.proactivePerHour)
  const minGap = Math.max(30_000, Number(i.minGapMs) || DEFAULTS.minGapSec * 1000)
  const maxGap = Math.max(minGap * 2, (Number(i.maxGapMin) || DEFAULTS.maxGapMin) * 60_000)
  const sigma = Number(i.sigma) > 0 ? Number(i.sigma) : DEFAULTS.sigma
  const burstChance = Math.min(0.6, Math.max(0, i.burstChance == null ? DEFAULTS.burstChance : Number(i.burstChance)))
  const rand = typeof i.rand === 'function' ? i.rand : Math.random
  const target = 3_600_000 / perHour

  // 成簇：多数情况是一句短的（最小间隔的 1~1.7 倍）
  if (rand() < burstChance) return Math.round(minGap * (1 + rand() * 0.7))

  // 扣掉成簇占掉的份额，剩下的才交给对数正态
  const burstAvg = minGap * 1.35
  const mean = Math.max(minGap * 1.2, (target - burstChance * burstAvg) / (1 - burstChance))
  const mu = Math.log(mean) - (sigma * sigma) / 2
  const g = Math.exp(mu + sigma * gauss(rand))
  return Math.round(Math.min(maxGap, Math.max(minGap, g)))
}

/** 预算：软上限 = 名义值 ×1.2（成簇允许偶尔超标），硬上限 = ×1.8（绝不允许） */
function budgetOf (perHour) {
  const n = Math.max(0.5, Number(perHour) || DEFAULTS.proactivePerHour)
  return { soft: Math.max(1, Math.round(n * 1.2)), hard: Math.max(2, Math.round(n * 1.8)) }
}

/** 每天上限：按清醒 12 小时估，但不低于 6 次 */
function dailyMaxOf (perHour) {
  const n = Math.max(0.5, Number(perHour) || DEFAULTS.proactivePerHour)
  return Math.max(6, Math.round(n * 8))
}

/**
 * 建一个节奏器。
 * @param {{cfgGet?:Function, now?:Function, rand?:Function, log?:Function}} deps
 */
function createRhythm (deps) {
  const d = deps || {}
  const cfgGet = d.cfgGet || (() => ({}))
  const now = d.now || (() => Date.now())
  const rand = d.rand || Math.random
  const log = d.log || (() => {})
  const awake = d.awake || (() => false)
  const getCadence = typeof d.getCadence === 'function' ? d.getCadence : null
  // 0.45.14 当日状态跨重启：dayCount/lastAt/nextAt/stamps 落盘（宿主给 persist 实现）
  const persist = d.persist || null

  /** 开口时间戳（只留最近 2 小时，用来算窗口内已用次数） */
  let stamps = []
  let nextAt = 0
  let dayKey = ''
  let dayCount = 0
  let lastAt = 0
  let paused = false
  let freeNextAt = 0 // 0.98.2 free 线下一次最早开口时刻（说完一句时抽定，跨重启保留）

  // 启动时恢复：dayKey 对得上才认（跨天的计数 rollDay 反正会清零）
  try {
    const saved = persist && persist.load && persist.load()
    if (saved && typeof saved === 'object') {
      const t = new Date(now())
      const k = t.getFullYear() + '-' + (t.getMonth() + 1) + '-' + t.getDate()
      if (saved.dayKey === k) {
        dayKey = saved.dayKey
        dayCount = Math.max(0, Number(saved.dayCount) || 0)
        lastAt = Number(saved.lastAt) || 0
        nextAt = Number(saved.nextAt) || 0
        freeNextAt = Number(saved.freeNextAt) || 0
        stamps = (Array.isArray(saved.stamps) ? saved.stamps : [])
          .map(Number).filter((x) => isFinite(x) && now() - x < 2 * 3_600_000)
        log('[rhythm] 恢复今日状态：已开口 ' + dayCount + ' 次，最近一次 ' +
          (lastAt ? Math.round((now() - lastAt) / 60000) + ' 分钟前' : '无'))
      }
    }
  } catch (e) { log('[rhythm] 恢复失败（忽略）: ' + (e && e.message)) }

  function saveState () {
    if (!persist || !persist.save) return
    try { persist.save({ dayKey, dayCount, lastAt, nextAt, freeNextAt, stamps: stamps.slice(-40) }) } catch { }
  }

  function cfg () {
    const c = cfgGet() || {}
    const perHour = Math.min(12, Math.max(1, Number(c.proactivePerHour) || DEFAULTS.proactivePerHour))
    const cadence = timing()
    return {
      perHour: Math.min(12, Math.max(0.5, perHour * cadence.proactiveScale)),
      minGapMs: Math.max(30, Number(c.proactiveMinGapSec) || DEFAULTS.minGapSec) * 1000 * cadence.quietFloorScale,
      burstChance: Math.min(0.6, Math.max(0, (c.proactiveBurst != null ? Number(c.proactiveBurst) : DEFAULTS.burstChance) * cadence.burstScale)),
      sigma: DEFAULTS.sigma,
      maxGapMin: DEFAULTS.maxGapMin,
      // Temperament never increases the established daily spending ceiling.
      dailyMax: Math.min(dailyMaxOf(perHour), dailyMaxOf(perHour * Math.min(1, cadence.proactiveScale)))
    }
  }

  function timing () {
    try { return personaCadence.resolve(getCadence ? getCadence() : null) } catch { return personaCadence.resolve(null) }
  }

  function presenceCheck () {
    if (typeof d.presenceGate !== 'function') return null
    try {
      const gate = d.presenceGate()
      return gate && gate.ok === true ? null : { ok: false, why: gate?.why || 'presence-unknown' }
    } catch { return { ok: false, why: 'presence-unknown' } }
  }

  function rollDay () {
    const t = new Date(now())
    const k = t.getFullYear() + '-' + (t.getMonth() + 1) + '-' + t.getDate()
    if (k !== dayKey) { dayKey = k; dayCount = 0 }
  }

  function prune () {
    const t = now()
    while (stamps.length && t - stamps[0] > 3_600_000) stamps.shift()
  }

  /** 窗口内已用几个（默认 1 小时，也可以看 20 分钟这种近端窗口） */
  function usedIn (ms) {
    const t = now()
    return stamps.filter((x) => t - x < ms).length
  }

  /**
   * 申请一次开口权。
   * @param {'time'|'speech'|'talk'} kind
   * @returns {{ok:boolean, why:string, waitMs?:number, leftMs?:number}}
   */
  function ask (kind) {
    const c = cfg()
    const t = now()
    rollDay()
    prune()
    if (paused) return { ok: false, why: 'paused' }
    const presence = presenceCheck()
    if (presence) return presence
    // 0.46.28 她自己的作息：睡眠时段（凌晨 1:30~早上，周末赖床）不主动开口——她在睡觉。
    // time 类放行：「夜深了该休息」这种时间事件本身就有信息量，且她睡前道晚安也靠它。
    if (kind !== 'time' && !awake() && dailyState.isAsleep(t)) return { ok: false, why: 'asleep', waitMs: 0 }
    const since = lastAt ? t - lastAt : Infinity

    // 最小间隔：所有类别都得守（连着说两句也要隔 3 分钟，不然是复读机）
    // 0.46.33 冷落感知：刚才被晾着的那阵子，她主动凑的间隔拉长——不是冷战，是「有点不想凑上去」
    let gap = c.minGapMs
    try {
      const snub = Math.min(3, Number(d.snubStreakOf && d.snubStreakOf()) || 0)
      if (snub > 0) gap = Math.round(gap * (1 + 0.4 * snub))
    } catch { }
    if (since < gap) return { ok: false, why: 'min-gap', waitMs: gap - since, leftMs: 0 }

    if (kind === 'time') {
      // 时间事件有真实信息量（该休息了/夜深了/你回来了）：不吃预算，但半小时内不重复
      if (usedIn(30 * 60_000) >= 3) return { ok: false, why: 'time-cap', waitMs: 60_000 }
      return { ok: true, why: 'time' }
    }

    if (dayCount >= c.dailyMax) return { ok: false, why: 'daily-cap' }
    if (t < nextAt) return { ok: false, why: 'not-yet', waitMs: nextAt - t }
    const b = budgetOf(c.perHour)
    const used = usedIn(3_600_000)
    if (used >= b.hard) return { ok: false, why: 'hourly-hard', waitMs: 60_000 }
    // 软上限：自言自语先让位给「有话要说」的那种
    if (used >= b.soft && kind === 'talk') return { ok: false, why: 'hourly-soft', waitMs: 120_000 }
    return { ok: true, why: kind }
  }

  /**
   * 0.58.2 免预算提问（主人 11-12 12:07「不设置每小时次数，也能更随意一点」）。
   *
   * 为什么可以没有配额：这条线改成本地模型自己判断「此刻有没有想说的」，
   * 开口的边际成本几乎是零，配额原本要防的两件事——
   *   ① 烧云端 token（本地不烧）② 变成准点播报（现在由「有没有话说」决定，不是到点）
   * 都不成立了。剩下唯一必须守的，是「别贴在一起说」：那是物理上的难听，不是预算问题。
   *
   * 0.98.11：这里只保留睡眠与显式暂停；既有chatter调度负责唤醒决策，
   * 生产出口负责忙碌、在场、资源和复读检查。不读取次数或历史排期作为资格。
   *
   * @param {'time'|'speech'|'talk'} kind
   */
  function askFree (kind) {
    const t = now()
    rollDay()
    prune()
    if (paused) return { ok: false, why: 'paused' }
    const presence = presenceCheck()
    if (presence) return presence
    // 她睡着就不出声（与 ask 同一条作息闸）
    if (kind !== 'time' && !awake() && dailyState.isAsleep(t)) return { ok: false, why: 'asleep', waitMs: 0 }
    if (getCadence) {
      // N4 adds only a physical quiet floor to the production integration.
      // Local eligibility still ignores cloud quotas and persisted schedules;
      // the existing chatter scheduler remains the single owner of wakeups.
      const floor = freeGapFloorMs(cfgGet()) * timing().quietFloorScale
      const since = lastAt ? t - lastAt : Infinity
      if (since < floor) return { ok: false, why: 'min-gap', waitMs: Math.ceil(floor - since) }
    }
    // Free decisions already have one bounded scheduler. Legacy nextAt,
    // freeNextAt, counters and stacked cooldowns must not deny eligibility.
    // Busy/speech, reliable presence, resources and repeat checks live in the
    // production expression lane; permission here never forces an utterance.
    return { ok: true, why: 'free' }
  }

  // ── 0.46.51 事件驱动：poke ─────────────────────────────────────────
  // 「到点可以说」是计时器，不是活人。活人是「看到什么忍不住要说」。
  // poke = 通道撞上了真实事件（她判读出值得说的画面/冒出一个念头），申请把
  // 下一次开口权提前。刹车全保留：最小间隔、预算硬顶、每日上限、睡眠闸一个
  // 都不少——只是不再傻等 nextAt。5 分钟一次的 poke 上限防「每 60 秒看一眼
  // 屏就每 60 秒拽一次表」。
  const POKE_COOLDOWN = 5 * 60_000
  const POKE_DELAY_MIN = 75_000    // 提前后等多久：1~2.5 分钟，像「憋了一下还是说了」
  const POKE_DELAY_VAR = 75_000
  let lastPokeAt = 0

  /**
   * 事件触发：把下一次开口权提前（不改预算记账）。
   * @param {string} reason 留痕用
   * @returns {{ok:boolean, why:string, delayMs?:number}}
   */
  function poke (reason) {
    const t = now()
    if (paused) return { ok: false, why: 'paused' }
    const presence = presenceCheck()
    if (presence) return presence
    if (!awake() && dailyState.isAsleep(new Date(t))) return { ok: false, why: 'asleep' }
    if (t - lastPokeAt < POKE_COOLDOWN) return { ok: false, why: 'poke-cooldown' }
    const c = cfg()
    const b = budgetOf(c.perHour)
    rollDay()
    prune()
    if (dayCount >= c.dailyMax) return { ok: false, why: 'daily-cap' }
    if (usedIn(3_600_000) >= b.hard) return { ok: false, why: 'hourly-hard' }
    const since = lastAt ? t - lastAt : Infinity
    if (since < c.minGapMs) return { ok: false, why: 'min-gap' }
    const delay = POKE_DELAY_MIN + Math.round(rand() * POKE_DELAY_VAR)
    const target = t + delay
    if (nextAt && nextAt <= target) return { ok: false, why: 'already-soon' }
    nextAt = target
    lastPokeAt = t
    saveState()
    log('[rhythm] 事件触发提前开口（' + String(reason || 'event').slice(0, 40) + '）：约 ' + Math.round(delay / 1000) + ' 秒后')
    return { ok: true, why: 'poked', delayMs: delay }
  }

  /** 记一次真的开口了（由宿主在 say 成功之后调） */
  function note (kind) {
    const c = cfg()
    const t = now()
    rollDay()
    lastAt = t
    stamps.push(t)
    prune()
    if (kind !== 'time') dayCount++
    nextAt = t + nextGapMs({ perHour: c.perHour, minGapMs: c.minGapMs, burstChance: c.burstChance, maxGapMin: c.maxGapMin, rand })
    // Retain the historical field for diagnostics only; askFree ignores it.
    freeNextAt = t + sampleFreeGap(cfgGet(), rand, timing())
    saveState()
  }

  /** 启动时先掷一次，别一开机就撞上一句 */
  function start () {
    const c = cfg()
    rollDay()
    const gap = nextGapMs({ perHour: c.perHour, minGapMs: c.minGapMs, burstChance: c.burstChance, maxGapMin: c.maxGapMin, rand })
    // 第一句封顶 10 分钟：重尾偶尔会掷出一个多小时的间隔，刚装好第一次打开的人会以为她坏了。
    // 之后的间隔不再封顶——该安静的时候就安静。
    const first = Math.min(gap, 10 * 60_000)
    nextAt = now() + first
    log('[rhythm] 启动：每小时约 ' + c.perHour + ' 次，下一句最早 ' + Math.round(first / 60000) + ' 分钟后')
  }

  function status () {
    const c = cfg()
    const t = now()
    return {
      perHour: c.perHour,
      usedLastHour: usedIn(3_600_000),
      usedLast20Min: usedIn(20 * 60_000),
      budget: budgetOf(c.perHour),
      todayCount: dayCount,
      dailyMax: c.dailyMax,
      nextInMs: Math.max(0, nextAt - t),
      sinceLastMs: lastAt ? t - lastAt : -1,
      paused
    }
  }

  return {
    ask, askFree, note, start, status, poke,
    /** 全部暂停（静音时段等场景由宿主决定） */
    setPaused (v) { paused = !!v },
    _stamps: () => stamps,
    _nextAt: () => nextAt
  }
}

module.exports = {
  DEFAULTS, gauss, nextGapMs, budgetOf, dailyMaxOf, createRhythm, sampleFreeGap
}
