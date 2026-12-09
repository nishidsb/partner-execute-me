'use strict'
/* 触摸手势状态机（0.95.0 触摸专项返工 F2，UMD 双端）
 *
 * 现场失败（TOUCH-AWARENESS-LIVE-FAILURE-20261119）：
 *   旧 setupDrag 在 pointerdown 里立即 petDragStart → 主进程 leaveLedge/leaveCard/
 *   离座 + broadcast grab；pointerup 才判定 wasTap。于是一次轻点 = grab→tap→drop，
 *   真实事件流 grab/drop×18，角色首轮回复全在说「被反复拎起放下」。
 *
 * 修复：明确指针状态机 pending → tap | dragging → ended/cancelled。
 *   - down 只准备（pending），不提交 grab、不离座、不改坐姿锚点；
 *   - 越阈值才 drag-start（真实 grab 一次），此后 up = drag-end，绝不再 tap；
 *   - 未越阈值松手 = tap（长按未移动也是 tap——明示策略：长按不等于被甩出）；
 *   - cancel（pointercancel/切角色/窗口重载）→ 取消，残留 up 不作用。
 * 主进程 dragStart/dragEnd 的既有跨屏捕获、按键探针、落盘保护全部保留不动——
 * 只是「何时调用它们」由本状态机裁决。
 */
;(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory()
  else root.RyzaTouchGesture = factory()
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict'

  /** 默认拖拽阈值（CSS 像素）：6px 是旧版 moved 判定原值，向上取整留一点抗抖 */
  const DEFAULT_THRESHOLD = 8

  function create (opts) {
    const o = opts || {}
    const threshold = Number(o.threshold) > 0 ? Number(o.threshold) : DEFAULT_THRESHOLD
    let phase = 'idle' // idle | pending | dragging | ended
    let start = null // {x, y, t}
    let id = null // pointerId：多指/换指不串

    function down (e) {
      const p = e || {}
      // 已按住期间再按下（第二根手指）：不重置状态机，第一根手指的语义优先
      if (phase === 'pending' || phase === 'dragging') return null
      phase = 'pending'
      start = { x: Number(p.x) || 0, y: Number(p.y) || 0, t: Number(p.t) || (o.now ? o.now() : 0) }
      id = p.pointerId != null ? p.pointerId : null
      return 'pending'
    }

    function move (e) {
      if (phase !== 'pending' || !start) return null
      const p = e || {}
      if (id != null && p.pointerId != null && p.pointerId !== id) return null // 非发起指
      const dx = (Number(p.x) || 0) - start.x
      const dy = (Number(p.y) || 0) - start.y
      if (Math.hypot(dx, dy) > threshold) {
        phase = 'dragging'
        return 'drag-start' // 调用方在此提交真实 grab（主进程 dragStart，只此一次）
      }
      return null
    }

    function up (e) {
      const p = e || {}
      if (id != null && p.pointerId != null && p.pointerId !== id && phase !== 'idle') return null
      if (phase === 'dragging') {
        phase = 'ended'
        start = null
        return 'drag-end' // 真实 drop 一次；绝不再触发 tap
      }
      if (phase === 'pending') {
        // 长按未移动也是 tap（明示策略：长按 ≠ 被甩出 ≠ 反复点击）
        phase = 'ended'
        start = null
        return 'tap'
      }
      return null // ended/idle 的残留 up：不作用（旧角色事件/迟到的指针）
    }

    function cancel () {
      if (phase === 'idle' || phase === 'ended') return null
      const wasDragging = phase === 'dragging'
      phase = 'ended'
      start = null
      return wasDragging ? 'drag-cancel' : 'cancel'
    }

    /** 切角色/窗口重载：全部清零，旧手势绝不作用到新角色 */
    function reset () {
      const wasDragging = phase === 'dragging'
      phase = 'idle'
      start = null
      id = null
      return wasDragging ? 'drag-cancel' : null
    }

    return {
      get phase () { return phase },
      down, move, up, cancel, reset
    }
  }

  return { create, DEFAULT_THRESHOLD }
})
