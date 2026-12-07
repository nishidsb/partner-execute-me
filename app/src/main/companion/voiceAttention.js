'use strict'
/**
 * voiceAttention — 把语音生命周期接到注意力的唯一更新路径（0.88.1 R8-2）
 *
 * ── 修的是什么（已复现） ────────────────────────────────────────
 * 动作出口读的是 `attentionState.stateNow()`，而这份快照只有 attentionPulse /
 * attentionLineNow 会写；语音开始只更新了 `petBridge.speaking()` 的序号与时间。
 * 于是没有别的消息来刷新快照时：
 *
 *     petBridge.speaking() === true
 *     attentionState.stateNow() === 'idle'
 *     actionGate.allow(chatter-pose) === allowed     ← 她说着话，身体还在随机叠姿态
 *
 * 0.88.0 的单测「给 actionGate 一个 speaking 状态会拦随机姿态」只证明了裁决函数
 * 本身，没证明真实语音入口接上了——差别就在这里。
 *
 * ── 怎么接 ──────────────────────────────────────────────────────
 * petBridge 在语音真正开始 / 播完 / 被打断 / 失败 / 90 秒兜底时各发一个事件
 * （含 seq，旧的迟到事件由 petBridge 挡掉），这里统一转成一次**完整重算**：
 * 重算的输入是「此刻的事实」，所以语音结束后该是什么就是什么——
 * 正在生成 → thinking，他还在说 → listening，绝不一刀切成 idle。
 */

/**
 * @param {object} o
 *   petBridge  petBridge 模块（必须有 onVoiceLifecycle）
 *   pulse      (why) => 注意力重算（attentionRuntime.pulse）
 *   log        (msg) => void
 * @returns {boolean} 是否接上
 */
function wire (o) {
  const x = o || {}
  const petBridge = x.petBridge
  const pulse = x.pulse
  const log = typeof x.log === 'function' ? x.log : () => { }
  if (!petBridge || typeof petBridge.onVoiceLifecycle !== 'function') {
    log('[voiceAttention] petBridge 不支持语音生命周期事件，注意力不会跟着语音更新')
    return false
  }
  if (typeof pulse !== 'function') return false
  petBridge.onVoiceLifecycle((evt) => {
    const e = evt || {}
    const r = pulse('voice:' + String(e.type || '?'))
    if (r) log('[voiceAttention] 语音 ' + String(e.type || '?') + '（seq ' + String(e.seq || 0) + '）→ 注意力 ' + r.state)
    return r
  })
  return true
}

/** 语音事件类型（生产与测试共用的口径） */
const VOICE_EVENTS = ['start', 'done', 'interrupt', 'fail', 'timeout']

module.exports = { wire, VOICE_EVENTS }
