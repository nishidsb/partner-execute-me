'use strict'
/**
 * preoccupation — 「此刻心里正惦记什么」实时层（0.74.0 缝②）
 *
 * 之前「惦记」只有事后形态：活动收尾进日记（要等下一场才回看）、goals 是
 * 聊天里记下的约定（openLoops 只管搁了 2 天以上的）、carry 是「上次看到哪」。
 * 她「刚理完笔记、正惦记下一步」的这个当下，聊天提示词里拼不出一句
 * 「我现在心里想着什么」——所以她回话永远像一台只对输入做反应的机器。
 *
 * 三路数据源拼一段第一人称实时心事块（全部纯函数，可单测）：
 * ① 进行中的活动（autonomy running / 最近 2h 她自己说出口的旁白）
 * ② 牵挂 carry（TTL 内的「上次看到哪」）
 * ③ 近 14 天有动静的 active goals
 * 空串 = 此刻没有惦记（调用方不进 prompt，不硬编）。
 */

const RECENT_ACT_MS = 2 * 3600 * 1000   // 刚做完/正做着：2 小时内的旁白算数
const GOAL_FRESH_MS = 14 * 86400000     // 目标近两周有动静算还惦记着

/** goals 里最近有动静的进行中事项（最多 1 件，挑最近动的那件） */
function goalPartOf (goals, now) {
  const t = Number(now) || Date.now()
  let best = null
  let bestTouch = 0
  for (const g of (Array.isArray(goals) ? goals : [])) {
    if (!g || g.status !== 'active') continue
    const prog = Array.isArray(g.progress) ? g.progress : []
    const touch = prog.length
      ? (Number(prog[prog.length - 1].at) || 0)
      : (Number(g.updatedAt || g.createdAt) || 0)
    if (touch > bestTouch) { bestTouch = touch; best = g }
  }
  if (!best || !bestTouch || t < bestTouch || t - bestTouch > GOAL_FRESH_MS) return ''
  const prog = Array.isArray(best.progress) ? best.progress : []
  const lastNote = prog.length ? String(prog[prog.length - 1].note || '').slice(0, 50) : ''
  return '说好的「' + String(best.title || '').slice(0, 40) + '」' +
    (lastNote ? '，进展到了「' + lastNote + '」' : '') + '，这件事还记着'
}

/** carry：TTL 内的「上次看到哪」（时间词口气，跟 autonomy.carryLineOf 同一族） */
function carryPartOf (carry, now) {
  if (!carry || !carry.topic) return ''
  const t = Number(now) || Date.now()
  const gap = t - (Number(carry.t) || 0)
  if (!Number(carry.t) || gap < 0 || gap > 3 * 86400000) return ''
  const when = gap < 6 * 3600e3 ? '刚才' : (gap < 36 * 3600e3 ? '昨天' : '前几天')
  return when + '的「' + String(carry.topic).slice(0, 40) + '」还没看完，惦记着接着看'
}

/** 她自己的旁白（2h 内 = 刚做完的事）。entries = [{t, text}]，
 * 只喂自主活动收尾句（inner.narrationRecent 的 src:'autonomy' 过滤），
 * 不吃混在 NARRATION 里的自语嘀咕——「说不定他忙活…」这种感想不是「手头的事」。 */
function narrationPartOf (entries, now) {
  const t = Number(now) || Date.now()
  const fresh = (Array.isArray(entries) ? entries : [])
    .filter((e) => {
      if (!e) return false
      const at = Number(e.t) || 0
      return at > 0 && at <= t && t - at <= RECENT_ACT_MS && String(e.text || '').trim().length >= 4
    })
    .sort((a, b) => (Number(b.t) || 0) - (Number(a.t) || 0))
  const top = fresh[0]
  if (!top) return ''
  return '你刚做完一件事：「' + String(top.text).trim().slice(0, 50) + '」'
}

/**
 * 拼实时心事块。o = { running, narration, carry, goals, now }
 * @returns {string} 空串 = 此刻没有惦记
 */
function blockOf (o) {
  const x = o || {}
  const bits = []
  if (x.running) bits.push('手上正做着事（自主活动进行中，别把它晾在半空）')
  const j = narrationPartOf(x.narration, x.now)
  if (j) bits.push(j)
  const c = carryPartOf(x.carry, x.now)
  if (c) bits.push(c)
  const g = goalPartOf(x.goals, x.now)
  if (g) bits.push(g)
  if (!bits.length) return ''
  return '【你此刻心里正惦记的事——是他问起来或聊到相关时可以自然带出来的，随口一提，不是汇报，没聊到就不用提】\n' +
    bits.map((b) => '· ' + b).join('\n')
}

module.exports = { blockOf, goalPartOf, carryPartOf, narrationPartOf, RECENT_ACT_MS, GOAL_FRESH_MS }
