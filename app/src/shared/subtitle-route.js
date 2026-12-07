/**
 * 字幕归属判定 · 0.86.0（第二轮 B2）
 *
 * 症状（真机可复现，不靠猜）：她念 A 句 → 你打断 → 她换 B 句 →
 * A 的翻译这时才回来 → **A 的译文把 B 的气泡覆盖了**。
 *
 * 0.84.0 的做法是维护一个全局阈值 `staleSubSeq`（「他开口那一刻的 seq，比它旧的一律丢」），
 * 有两个洞：
 *   ① 新句一到就把阈值清零 —— 旧译文随后回来正好合上新气泡；
 *   ② 阈值只能表达「比它旧」，表达不了「这条到底是不是现在这句」。
 *
 * 现在按**所属消息**归属：带 seq 的字幕必须等于当前气泡的 seq 才接受。
 * 无 seq 的旧调用方（兼容）只在「当前没有明确气泡」时接受 —— 宁可不贴，也不贴错。
 *
 * 纯函数，渲染层（<script>）与 node 测试共用同一份判定：
 *   window.__ryzaSubtitleRoute / module.exports
 */
;(function (root) {
  'use strict'

  /**
   * @param {object} o
   * @param {number} o.cmdSeq    这条字幕所属消息的序号（0/缺失 = 旧调用方没带）
   * @param {number} o.curSaySeq 当前气泡的消息序号（0 = 还没有明确归属的气泡）
   * @param {boolean} o.bubbleHidden 气泡是否已关闭
   * @returns {{ok:boolean, why:string}}
   */
  function accept (o) {
    const opt = o || {}
    if (opt.bubbleHidden) return { ok: false, why: 'bubble-closed' }
    const cmdSeq = Number(opt.cmdSeq) || 0
    const cur = Number(opt.curSaySeq) || 0
    if (cmdSeq && cur && cmdSeq !== cur) return { ok: false, why: 'not-current:' + cmdSeq + '≠' + cur }
    if (!cmdSeq && cur) return { ok: false, why: 'no-owner' }
    return { ok: true, why: '' }
  }

  const api = { accept }
  root.__ryzaSubtitleRoute = api
  if (typeof module !== 'undefined' && module.exports) module.exports = api
})(typeof window !== 'undefined' ? window : globalThis)
