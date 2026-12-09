'use strict'
/**
 * backchannel — 打字中的微反应（0.62.4 P0-2，研究依据 docs/LIFELIKE_0630_RESEARCH.md）
 *
 * OverlapBot 结论：用户还在输入框打字时听者给出微小回应，显著提升临场感；
 * CHI 2025：双向打断+backchannel 比严格轮流制更自然。她的形态（v1）：
 * 他在「她的输入框」里持续打字 ≥TYPING_MS 还没发 → 低概率做一个听者反应——
 * 大多是动作（托腮/前倾/思考，复用 petBridge 动作闸），小概率补一声极短的「嗯」。
 *
 * 铁律（研究红线）：每轮 compose 至多一次（renderer 保证）；全局 MIN_GAP_MS 硬限流；
 * 全屏游戏/正在生成/睡眠安静期一律不出；没掷中概率也占掉间隔（lastMiss），别连着骚扰。
 */

const TYPING_MS = 6000            // 连续打字多久才算「正跟她说着话」
const MIN_GAP_MS = 8 * 60 * 1000  // 两次微反应最小间隔（8 分钟，宁缺毋滥）
const CHANCE = 0.35               // 限流过了还要掷概率，别每回必应

function create ({ log = () => { }, rand = Math.random } = {}) {
  let lastFireAt = 0
  let lastMissAt = 0
  /** 纯判定：现在该不该出微反应。when 传入便于测试 */
  function shouldFire ({ typingMs, busy, fullscreen, asleep, when } = {}) {
    const t = Number(when) || Date.now()
    if (!Number.isFinite(Number(typingMs)) || Number(typingMs) < TYPING_MS) return false
    if (busy || fullscreen || asleep) return false
    const last = Math.max(lastFireAt, lastMissAt)
    if (last && t - last < MIN_GAP_MS) return false
    if (Number(rand()) > CHANCE) { lastMissAt = t; return false }
    lastFireAt = t
    return true
  }
  return { shouldFire, TYPING_MS, MIN_GAP_MS, CHANCE }
}

module.exports = { create, TYPING_MS, MIN_GAP_MS, CHANCE }
