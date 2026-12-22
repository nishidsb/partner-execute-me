'use strict'
/**
 * H1.5 afterglow — 情绪/压力/负荷的「余温」只读投影与下一场偏向。
 *
 * ── 为什么要有这个 ────────────────────────────────────────────────
 * 既有 owner 早就各管一段：self 记 mood/annoyed/displeasure 与触摸流水，
 * needs 记三股压力与被打断的扫兴残量 deflated，vitality 记负荷/恢复/作息裁决。
 * 但它们此前只被「表达层」读到（语气、表情、状态块）；她下一场**选什么、做多长**
 * 并不看这口余温。H1.5 不新建账本、不写文件、不调模型、不设定时器：只把各
 * owner 按 elapsed 现算的有效值汇成一股有界偏向，交给 activityPick / stageRunner。
 *
 *   settle  连戳烦了 / 听到的重话还在心里 / 被打断的扫兴还挂着
 *           → 下一场先一小段轻歇（比平常短的打盹）；真歇完一场后由
 *             needs.rest() 退掉扫兴残量（结果反过来改变状态）
 *   open    刚被安抚过（近 2 分钟内有效摸头 ≥2 次且心情不低）
 *           → 不临时起意去换新花样，踏实做自己原本喜欢的/最近投入的事
 *   steady  其余，一律沿用原选择顺序，不装模作样
 *
 * 余温只来自**已发生的事件**与随后自然衰减：单纯时间流逝/默认高心情/沉默/
 * 离线/游戏都不会制造余温；旧状态过了时限自然回到 steady，重启不重放。
 * 全部读取失败（缺文件、损坏、非法值）按无余温处理，不猜。
 */
const fs = require('node:fs')
const path = require('node:path')
const self = require('./self')
const needs = require('./needs')
const vitality = require('./vitality')

/* 阈值与既有投影同口径：annoyed 0.35 = chatMoodBlock「被碰得有点多了」；
   displeasure 0.15 = chatMoodBlock「提醒还在心里」；deflated 20 = moodBlockOf 起效线。 */
const SETTLE_ANNOYED = 0.35
const SETTLE_DISPLESSURE = 0.15
const SETTLE_DEFLATED = 20
const OPEN_MOOD = 0.6
const OPEN_PETS = 2
const SOOTHE_WINDOW_MS = 120000

/* 轻歇时长（秒）：平常发呆 90~150s；余温未散时只歇一小会儿，别一头睡过去。 */
const DAZE_SECONDS = { settle: [60, 90], steady: [90, 150], open: [90, 150] }

const SETTLE_LABELS = {
  deflated: '刚才被打断的那点扫兴还没散，先安静歇一小会儿',
  annoyed: '被碰得有点烦，那点不耐烦还没散，先自己待一会儿',
  displeasure: '刚才听到的话还在心里，先安静缓一缓'
}

const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0)
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v))

function readSelfRaw (wsDir) {
  try {
    const file = path.join(self.selfDir(wsDir), 'state.json')
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null
  } catch { return null }
}

/** self 的有效值：mood 沿用 owner 的两段回血纯函数，annoyed/displeasure 沿用 owner 衰减。 */
function readSelf (wsDir, now) {
  const st = readSelfRaw(wsDir)
  if (!st) return { present: false, mood: 0.5, annoyed: 0, displeasure: 0, pets: 0 }
  let mood = Number(st.mood)
  mood = Number.isFinite(mood) ? clamp(mood, 0, 1) : 0.5
  const at = num(st.moodAt)
  if (mood < 1 && at > 0 && now > at) mood = Math.min(1, Math.max(mood, self.moodAfter(mood, (now - at) / 3600e3)))
  const annoyed = clamp(num(self.effAnnoyed(st, now)), 0, 1)
  const displeasure = Math.max(0, num(self.effDispleasure(st, now)))
  const pets = (Array.isArray(st.touchLog) ? st.touchLog : [])
    .filter((x) => x && x.a === 'pet' && num(x.t) <= now && now - num(x.t) < SOOTHE_WINDOW_MS).length
  return { present: true, mood, annoyed, displeasure, pets }
}

/** needs 的有效 deflated：loadState 纯读，再用 owner 的 gainOf 只做时间衰减。 */
function readNeeds (wsDir, now) {
  try {
    const st = needs.loadState(wsDir, now)
    return clamp(num(needs.gainOf(st, now, {}).deflated), 0, 100)
  } catch { return 0 }
}

/** vitality 的有效负荷/恢复：在副本上 settle，绝不回写。 */
function readVitality (wsDir, now) {
  try {
    const st = vitality.load(wsDir)
    vitality.settle(st, now)
    return { load: Math.round(num(st.load)), recovery: Math.round(num(st.recovery)), vMode: String(st.mode || '') }
  } catch { return { load: 0, recovery: 0, vMode: '' } }
}

/**
 * @param {{wsDir?:string, now?:number}} opts
 * @returns {{mode:'settle'|'open'|'steady', why:string, label:string, annoyed:number, displeasure:number,
 *            deflated:number, mood:number, pets:number, load:number, recovery:number, vMode:string}}
 */
function build (opts = {}) {
  const now = Number.isFinite(Number(opts.now)) ? Number(opts.now) : Date.now()
  const ws = String(opts.wsDir || '')
  const base = { mode: 'steady', why: '', label: '', annoyed: 0, displeasure: 0, deflated: 0, mood: 0.5, pets: 0, load: 0, recovery: 0, vMode: '' }
  if (!ws) return base
  const s = readSelf(ws, now)
  const deflated = readNeeds(ws, now)
  const v = readVitality(ws, now)
  const out = { ...base, annoyed: s.annoyed, displeasure: s.displeasure, deflated, mood: s.mood, pets: s.pets, ...v }
  // 负向余温优先于正向；同一时刻只给一个明确偏向，强度同口径比较。
  const stress = [
    ['deflated', deflated / SETTLE_DEFLATED],
    ['annoyed', s.annoyed / SETTLE_ANNOYED],
    ['displeasure', s.displeasure / SETTLE_DISPLESSURE]
  ].filter(([, ratio]) => ratio >= 1).sort((a, b) => b[1] - a[1])
  if (stress.length) {
    out.mode = 'settle'
    out.why = stress[0][0]
    out.label = SETTLE_LABELS[out.why]
    return out
  }
  if (s.mood >= OPEN_MOOD && s.pets >= OPEN_PETS) {
    out.mode = 'open'
    out.why = 'soothed'
  }
  return out
}

/** 这一场打盹该睡多久（秒）：只由余温偏向决定区间，未知/空按平常。 */
function dazeRange (mode) {
  const r = DAZE_SECONDS[String(mode || '')] || DAZE_SECONDS.steady
  return [r[0], r[1]]
}

module.exports = {
  SETTLE_ANNOYED, SETTLE_DISPLESSURE, SETTLE_DEFLATED, OPEN_MOOD, OPEN_PETS, SOOTHE_WINDOW_MS, DAZE_SECONDS,
  build, readSelf, readNeeds, readVitality, dazeRange
}
