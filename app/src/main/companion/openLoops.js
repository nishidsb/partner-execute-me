'use strict'
/**
 * openLoops — 未闭环事项（0.62.4 P0-1，研究依据 docs/LIFELIKE_0630_RESEARCH.md）
 *
 * 研究里公认关系感最强的杠杆：不是随机想起旧事，而是「几天后追问上次提的那件小事」。
 * v1 载体 = 目标系统（goal_set/goal_progress 本来就是她在聊天里记下的「说好的事」）：
 * active 且 ≥STALE_MS 没动静的目标 → 主动回忆优先回访，替代纯随机抽日记。
 * 扩展点：之后可以把「他提过的担心/她说要查的事」也挂进来（同样走 hintOf）。
 */

/** 多久没动静算「搁着了」 */
const STALE_MS = 2 * 86400000

function lastTouchOf (g) {
  const prog = g && Array.isArray(g.progress) ? g.progress : []
  if (prog.length) return Number(prog[prog.length - 1].at) || 0
  return Number(g && (g.updatedAt || g.createdAt)) || 0
}

/** 挑出「搁着了」的进行中目标 */
function staleOf (goals, now) {
  const t = Number(now) || Date.now()
  return (Array.isArray(goals) ? goals : [])
    .filter((g) => g && g.status === 'active')
    .filter((g) => { const at = lastTouchOf(g); return at > 0 && t - at >= STALE_MS })
}

/** 回访提示词：随机挑一件搁着的事。空串=没有可回访的（调用方走原逻辑） */
function hintOf (goals, now, rand) {
  const r = typeof rand === 'function' ? rand : Math.random
  const t = Number(now) || Date.now()
  const stale = staleOf(goals, t)
  if (!stale.length) return ''
  const g = stale[Math.floor(r() * stale.length) % stale.length]
  const prog = Array.isArray(g.progress) ? g.progress : []
  const days = Math.max(1, Math.floor((t - lastTouchOf(g)) / 86400000))
  const lastNote = prog.length ? String(prog[prog.length - 1].note || '').slice(0, 60) : ''
  return '有件事你一直记着：之前说好的「' + String(g.title || '').slice(0, 40) + '」，已经 ' + days +
    ' 天没有新动静了' + (lastNote ? '，上次进展是「' + lastNote + '」' : '') +
    '。可以像忽然想起那样顺口问问他这件事怎么样了——是关心，不是查岗。'
}

module.exports = { STALE_MS, staleOf, hintOf }
