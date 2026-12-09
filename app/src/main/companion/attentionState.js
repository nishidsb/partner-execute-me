'use strict'
/**
 * attentionState — 「此刻的注意力」这一份缓存（0.88.0 R5）
 *
 * 只做一件事：把 `attention.decide()` 的**最近一次结果**存下来，给动作出口读。
 * 它**不自己判定**——判定永远在 attention.decide（纯函数），这里只是那次判定
 * 的落点。谁写：companion/index 的 attentionPulse / attentionLineNow；
 * 谁读：petBridge 的 act 出口、chatterBody 的随机姿态。
 *
 * 为什么需要它：以前动作出口各自为政——自语随机叠姿态那股 45% 的骰子根本不看
 * 她此刻是在听、在说还是在想，于是「正在听他说话」时身体还在演上一条的余兴。
 */
const DEFAULT = { state: 'idle', rank: 1, why: 'unknown', acts: [], at: 0 }

let last = Object.assign({}, DEFAULT)

function set (r) {
  if (!r || !r.state) return last
  last = { state: String(r.state), rank: Number(r.rank) || 0, why: String(r.why || ''), acts: Array.isArray(r.acts) ? r.acts.slice() : [], at: Date.now() }
  return last
}

/** 读快照；超过 10 分钟没有更新就按 idle 算（防「停在 thinking 上永远不加戏」） */
function get (now) {
  const t = Number(now) || Date.now()
  if (!last.at || t - last.at > 10 * 60 * 1000) return Object.assign({}, DEFAULT, { at: last.at })
  return Object.assign({}, last)
}

/** 只取状态字符串（出口最常用） */
function stateNow (now) { return get(now).state }

function clear () { last = Object.assign({}, DEFAULT); return last }

module.exports = { set, get, stateNow, clear, DEFAULT }
