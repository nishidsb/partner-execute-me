'use strict'
/**
 * chatWiring — 聊天生命周期 ↔ 活动/注意力的接线（0.86.0 第二轮 A2）
 *
 * 为什么单独一个文件：这两条反应（等首字时「想一下」、聊完把被对话打断的活动放回日程）
 * 0.85.0 写在 companion 链的 finally 里，只有桌宠气泡那条链生效；assistant 聊天窗、
 * 手机、QQ 全都绕过它。抽出来之后宿主只调用一次 create()，测试也能用**同一份代码**
 * 接真 stageRunner 跑（不是另写一份仿制品）。
 *
 * 它不决定「说不说」「怎么让位」——只把生命周期事件翻译成既有的调用：
 *   begin → attentionPulse('generating'/'listening')（能不能加戏由 attention.canAct 判）
 *   end   → attentionSettle() + 可续接时 resumeSoon()
 * resumeSoon 只在 done / cancelled 时调（chatLife 已经把这层判定收在 allowsResume）。
 *
 * 0.88.1 收尾返工：end 从 attentionReset() 换成 attentionSettle()。
 * 已复现缺陷：end → attentionReset() → attentionRuntime.reset() → state.clear()
 * 把快照清成默认 idle——可语音还在播（speaking()===true）、别的轮可能还在途，
 * 随机姿态出口读到 idle 照样放行。**一轮聊天结束只能结束它自己的占用**：
 * 动作「加戏账」可以清，注意力快照必须由仍然有效的事实（语音/生成/倾听/活动）
 * 重新算出来。attentionSettle 做的就是这件事（见 attentionRuntime.settle）；
 * 角色/停机那种真正要清空的场景仍走 attentionReset，与普通收尾明确区分。
 */
function create (o) {
  const opt = o || {}
  const life = opt.life
  if (!life || typeof life.on !== 'function') return { detach () { } }
  const log = typeof opt.log === 'function' ? opt.log : () => { }
  /* 收尾入口：生产传 attentionSettle；attentionReset 只是旧测试桩的兜底（语义是硬清空） */
  const settle = opt.attentionSettle || opt.attentionReset || (() => { })

  const offBegin = life.on('begin', (turn) => {
    /* 短回应（一声「嗯」/一个身体反应）：只抬眼，不点「在想」、不占忙碌。
       她手上的活动继续——任务书 B2 要的就是这个区别。 */
    if (turn && turn.brief) {
      try { opt.attentionPulse && opt.attentionPulse('listening') } catch { }
      log('[chat] 短回应（' + turn.via + '）→ 不让位，只抬一下眼')
      return
    }
    try { opt.attentionPulse && opt.attentionPulse('generating') } catch { }
    log('[chat] 开始（' + (turn && turn.via) + '）→ 活动让位')
  })

  const offEnd = life.on('end', (ev) => {
    if (!ev) { try { settle() } catch { } return }
    if (ev.brief) {
      /* 短回应的「抬眼」到此结束。它从来没让位过，也**不能碰别人的占用**：
         长对话还在生成、语音还在播时，快照必须保持 thinking/speaking——
         所以这里同样只清「加戏账」+ 按事实重算，绝不整份清空。 */
      try { settle() } catch { }
      return
    }
    /* 0.88.0 R3：还有别的轮在途时，活动不能回来——
       他可能刚在聊天窗发完、手机上还有一条在生成（旧实现只存最新一轮，这里会提前放开）。
       注意力快照照旧按事实重算：这一轮结束了，剩余轮还在 → 仍是 thinking。 */
    if (Number(ev.pending) > 0) {
      log('[chat] 第 ' + ev.id + ' 轮结束，但还有 ' + ev.pending + ' 轮在途 → 保持让位')
      try { settle() } catch { }
      return
    }
    try { settle() } catch { }
    if (ev.resume) {
      try { opt.resumeSoon && opt.resumeSoon('chat-' + ev.result) } catch { }
    }
  })

  return {
    detach () { try { offBegin() } catch { } try { offEnd() } catch { } }
  }
}

module.exports = { create }
