'use strict'
/**
 * attentionRuntime — 注意力裁决的**唯一写入者**（0.88.1 R8-2 抽出）
 *
 * 以前这段代码长在 companion/index.js 里，于是它只能跟着 Electron 一起跑：
 * 单测没法验证「语音开始 → 注意力真的变成 speaking」这条真实链路，
 * 只能手工 `attentionState.set({state:'speaking'})` 造状态——那就等于没测接线
 * （R8-2 已复现：`petBridge.speaking()` 为 true 时 `attentionState` 还是 idle）。
 *
 * 抽出来之后：真 attention.decide + 真 attentionState + 真调用方，只有「事实来源」
 * 是注入的（生产读 chatBusy/pet 状态，测试给固定事实），判定逻辑一行都没变。
 *
 * 规则不变：
 *   · 状态只能由 attention.decide 算出来，这里只负责落快照 + 决定要不要给动作；
 *   · 每次落快照都是一次完整重算，**不存在**「语音结束就无条件 set idle」这种写法。
 */

const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0)

/**
 * @param {object} o
 *   attention  attention 模块（decide / canAct）
 *   state      attentionState 模块（set / clear）
 *   facts      () => 事实对象（见 attention.decide 的入参说明）
 *   bcastCmd   (data) => void，给渲染层发动作（可缺省）
 *   log        (msg) => void
 */
function create (o) {
  const x = o || {}
  const attention = x.attention
  const state = x.state
  const facts = typeof x.facts === 'function' ? x.facts : () => ({})
  const bcastCmd = typeof x.bcastCmd === 'function' ? x.bcastCmd : null
  const log = typeof x.log === 'function' ? x.log : () => { }

  let lastActed = ''
  let lastActAt = 0

  /** 重算一次注意力并落快照。why 只用于日志，不参与判定。 */
  function pulse (why) {
    try {
      const f = facts() || {}
      const r = attention.decide(f)
      /* 唯一写入口：任何时候写 attentionState 都必须经过这里 */
      state.set(r)
      const gate = attention.canAct(r, {
        prevState: lastActed,
        lastActAt: lastActAt,
        now: num(f.now) || Date.now()
      })
      if (!gate.ok) return r
      lastActed = r.state
      lastActAt = num(f.now) || Date.now()
      if (bcastCmd) bcastCmd({ kind: 'act', actions: r.acts, priority: 'attention', source: 'attention:' + r.state })
      log('[attention] ' + r.state + '（' + r.why + '）→ ' + (r.acts || []).join(',') + (why ? '｜' + why : ''))
      return r
    } catch (e) {
      return null
    }
  }

  /** 只重算 + 落快照，**不**给动作（对话上下文行用：它只想知道此刻是什么，不想顺手加戏） */
  function refresh (fOverride) {
    try {
      const f = fOverride || facts() || {}
      const r = attention.decide(f)
      state.set(r)
      return r
    } catch { return null }
  }

  /** 一轮结束：清掉「上次加过什么戏」的账，下一轮重新判断 */
  function reset () {
    lastActed = ''
    lastActAt = 0
    try { state.clear() } catch { }
  }

  /**
   * 一轮**普通收尾**（聊天结束/短回应结束）：只清「加戏账」，快照按当前事实重算（不加戏）。
   *
   * 与 reset() 的区别（0.88.1 收尾返工，已复现缺陷）：
   *   reset() 连快照一起清成默认值——聊天结束时语音可能还在播、别的轮可能还在途，
   *   一刀切成 idle 就把「她正在说话/在想」这个**事实**也丢了，
   *   随机姿态出口读到 idle 照样放行。收尾必须走这里：
   *   清 lastActed/lastActAt（上一轮加过的戏不再挡下一轮），然后 refresh() 从统一
   *   事实入口重算——idle 只能是算出来的结果，不许是收尾默认值。
   *   角色切换、停机那种「整份状态作废」的场景仍用 reset()。
   */
  function settle (why) {
    lastActed = ''
    lastActAt = 0
    return refresh()
  }

  /** 只读当前账面（测试与诊断用，不改状态） */
  function peek () { return { lastActed, lastActAt } }

  return { pulse, refresh, reset, settle, peek }
}

module.exports = { create }
