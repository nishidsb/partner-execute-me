;(function (root, factory) {
  const api = factory()
  if (typeof module === 'object' && module.exports) module.exports = api
  else root.SpineVideoProfile = api
})(typeof window !== 'undefined' ? window : globalThis, function () {
  'use strict'
  const FPS = 24
  const RISE_SECONDS = 10
  const LABELS = {
    flow_left: '完整流程：正面→左转→行走→右转→站姿→坐下',
    flow_right: '完整流程：正面→右转→行走→左转→站姿→坐下',
    sit_to_stand: '视频动作：坐姿起身', stand_to_sit: '视频动作：站姿坐下',
    walk_left_turn: '视频动作：左转行走', walk_right_turn: '视频动作：右转行走',
    video_restore_official: '恢复官方 Spine 原动作'
  }
  function isTarget (visual) {
    return !!visual && visual.mode === 'spine' && /(?:^|[\\/])crf_skn_002_0008_01\.(?:skel|json)$/i.test(String(visual.spine && visual.spine.skel || ''))
  }
  function flow (dir, seated = false) {
    const left = dir < 0
    const rise = seated ? RISE_SECONDS : 0
    return {
      name: left ? 'flow_left' : 'flow_right', rise,
      duration: (left ? 451 : 446) / FPS,
      walkStart: (left ? 55 : 39) / FPS,
      walkEnd: (left ? 235 : 244) / FPS,
      total: rise + (left ? 451 : 446) / FPS
    }
  }
  function progress (plan, elapsed) {
    if (elapsed <= plan.rise + plan.walkStart) return 0
    if (elapsed >= plan.rise + plan.walkEnd) return 1
    return Math.max(0, Math.min(1, (elapsed - plan.rise - plan.walkStart) / (plan.walkEnd - plan.walkStart)))
  }
  return { FPS, RISE_SECONDS, LABELS, isTarget, flow, progress }
})
