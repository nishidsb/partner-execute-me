'use strict'
/* Spine 说话口型 —— 桌面 overlay 与聊天窗共用
 *
 * 她的模型（crf_skn_002_*）的嘴只有两张图：
 *   face_mouth_060_02  一条细的闭嘴线（只绑上唇 face_mouth_top，不绑下巴）
 *   face_mouth_010_02  张开的嘴（绑 body / 上唇 / 下巴 face_mouth_btm，是可以被骨骼撑开的 mesh）
 * 作者给的 facial_mouth_002_idle / _active 就是这两张图配「下巴下移 6.31、上唇上移 1.6」的小幅开合。
 *
 * 为什么不再用 facial_mouth_*_scrub_* 拖播放头（0.57.0~0.57.1 的做法，真机反馈：
 * 「嘴型很奇怪，像是把所有张嘴的动作一起放了」）：
 *   1. scrub 里除了嘴，还带 039_face 的换脸（→ face_01）、舌头/口水槽清空，
 *      以及 head_joe / face_mouth3/4/tang 一堆全 0 全 1 的时间线，
 *      放上轨就等于把这些部位从底层动画手里抢过来按死；
 *   2. 更致命的是它的嘴形切换只有 0s（闭）→0.02s（张）两个关键帧，
 *      而开合曲线是「0.02s 张到最大 → 1.0s 收回一半」。按开口度反查时间时，
 *      中等音量会落到片尾那一帧，于是每 33ms 在「闭嘴线／半张嘴」之间横跳，
 *      看起来就是所有嘴形一起闪。
 * 现在改成参数化驱动：开口度直接当参数用，不再有播放头这回事——
 *   附件在两张嘴图之间二选一（带迟滞，只在真的没声了才闭），
 *   张开的幅度由下巴/上唇骨骼连续给，动画里不会出现任何一帧突跳。
 */

;(function () {
  const MOUTH_SLOT = '034_face_mouth'
  const TOP_BONE = 'face_mouth_top'
  const BTM_BONE = 'face_mouth_btm'
  /* 作者在 active 里给的下巴行程是 6.31（相对脸高 394 只有 1.6%，肉眼几乎看不出），
     放大到 2.6 倍 ≈ 16.4，和 scrub 收回时那一帧的 16.23 一致——
     也就是「能看出在说话，但不到撕裂」。 */
  const GAIN = 2.6
  const OPEN_AT = 0.085   // 开口度超过这个才切张嘴图
  const CLOSE_AT = 0.045  // 低于这个才切回闭嘴线（迟滞，避免阈值上抖）
  const HOLD_MS = 46      // 两张图的最短驻留

  /** 4.x 的 Slot / Bone 实例把名字放在 .data.name 上，实例本身没有 name */
  function nameOf (obj) {
    if (!obj) return ''
    if (obj.name) return String(obj.name)
    return obj.data && obj.data.name ? String(obj.data.name) : ''
  }

  /** 4.3 起姿势挂在 bone.pose 上；4.0~4.2 直接挂在 bone 上 */
  function poseOf (bone) {
    return bone.pose && typeof bone.pose.y === 'number' ? bone.pose : bone
  }

  function slotIndexOf (skeleton) {
    const slots = (skeleton && skeleton.data && skeleton.data.slots) || []
    return slots.findIndex((s) => nameOf(s) === MOUTH_SLOT)
  }

  /** 某条动画在嘴槽上切的第一张附件名 */
  function firstMouthAttachment (clip, slotIndex) {
    try {
      const tl = (clip.timelines || []).find((x) => x.slotIndex === slotIndex && x.attachmentNames)
      return tl && tl.attachmentNames && tl.attachmentNames[0] ? String(tl.attachmentNames[0]) : ''
    } catch { return '' }
  }

  /** 某条动画里某根骨骼的最大 |y 位移| */
  function maxTranslateY (clip, bones, boneName) {
    const bi = bones.findIndex((b) => nameOf(b) === boneName)
    if (bi < 0) return 0
    let max = 0
    for (const tl of clip.timelines || []) {
      if (tl.boneIndex !== bi) continue
      if (!/Translate/i.test(tl.constructor.name || '')) continue
      const stride = /TranslateTimeline$/.test(tl.constructor.name) ? 3 : 2
      const frames = tl.frames || []
      for (let i = stride - 1; i < frames.length; i += stride) {
        const v = Math.abs(frames[i])
        if (v > max) max = v
      }
    }
    return max
  }

  /**
   * 从骨架上读出这套模型的口型参数。读不到就返回 null（调用方跳过，不硬塞）。
   * @returns {{slotIndex:number, closed:string, open:string, dropY:number, topY:number,
   *            btm:object, top:object, open01:number, target:number, shown:string, shownAt:number}|null}
   */
  function buildPack (skeleton, anims) {
    if (!skeleton) return null
    const si = slotIndexOf(skeleton)
    if (si < 0) return null
    const bones = (skeleton.data && skeleton.data.bones) || []
    const btm = skeleton.bones ? skeleton.bones.find((b) => nameOf(b) === BTM_BONE) : null
    const top = skeleton.bones ? skeleton.bones.find((b) => nameOf(b) === TOP_BONE) : null
    if (!btm) return null

    const list = anims || (skeleton.data && skeleton.data.animations) || []
    const slots = (skeleton.data && skeleton.data.slots) || []
    const setup = slots[si] && slots[si].attachmentName ? String(slots[si].attachmentName) : ''
    const current = (() => {
      try {
        const s = skeleton.slots.find((x) => nameOf(x) === MOUTH_SLOT)
        const pose = s && (s.appliedPose || s.pose || s)
        return pose && pose.attachment ? String(pose.attachment.name || '') : ''
      } catch { return '' }
    })()

    /* 张嘴图从 _active 里读（作者就是拿它当说话嘴形的），闭嘴图从同名 _idle 里读；
       两者必须真的不同，否则只是张不动的小图，别当口型用。
       配对必须跟「当前这张脸」走：模型里 001_idle 的闭嘴图是 060_01（52x17），
       而 setup 是 060_02（65x25）——配错就是换嘴形，说话时嘴角宽度都会变。 */
    const pairOf = (a) => a.name.replace(/_(idle|active)$/i, '')
    const idles = list.filter((a) => /^facial_mouth_\d+_idle$/i.test(a.name))
    const actives = list.filter((a) => /^facial_mouth_\d+_active$/i.test(a.name))
    const idleClip = idles.find((a) => firstMouthAttachment(a, si) === current) ||
      idles.find((a) => firstMouthAttachment(a, si) === setup) ||
      idles[0] || null
    const activeClip = (idleClip && actives.find((a) => pairOf(a) === pairOf(idleClip))) || actives[0] || null
    const active = activeClip
    const idle = idleClip
    const hasAtt = (n) => {
      try { return !!skeleton.getAttachment(si, n) } catch { return false }
    }
    const openAtt = active ? firstMouthAttachment(active, si) : ''
    const closedAtt = (idle ? firstMouthAttachment(idle, si) : '') || setup || current
    if (!openAtt || !closedAtt || openAtt === closedAtt) return null
    if (!hasAtt(openAtt) || !hasAtt(closedAtt)) return null

    const dropY = (active && maxTranslateY(active, bones, BTM_BONE)) || 6.31
    const topY = (active && maxTranslateY(active, bones, TOP_BONE)) || 1.6

    return {
      slotIndex: si,
      closed: closedAtt,
      open: openAtt,
      dropY,
      topY,
      btm,
      top,
      btmBaseY: Number(poseOf(btm).y) || 0,
      topBaseY: top ? Number(poseOf(top).y) || 0 : 0,
      open01: 0,
      target: 0,
      shown: closedAtt,
      shownAt: 0
    }
  }

  /** 包络 / 音节节奏算出来的目标开口度（0..1），每 30~55ms 推一次就够了 */
  function setTarget (pack, open01) {
    if (!pack) return
    const v = Number(open01)
    pack.target = !isFinite(v) ? 0 : Math.max(0, Math.min(1, v))
  }

  /**
   * 每帧在 AnimationState.apply() 之后、updateWorldTransform() 之前调用：
   * 先把开口度平滑到目标，再写下巴/上唇位移与嘴形附件。
   * 在这之后应用动画就不会把我们覆盖回去——所以顺序必须由调用方保证。
   */
  function apply (skeleton, pack, dtMs, nowMs) {
    if (!skeleton || !pack) return 0
    const dt = Math.max(0, Math.min(120, Number(dtMs) || 16))
    const tau = pack.target > pack.open01 ? 26 : 62   // 张得快、收得慢一点，才像话
    pack.open01 += (pack.target - pack.open01) * (1 - Math.exp(-dt / tau))
    if (pack.target === 0 && pack.open01 < 0.004) pack.open01 = 0
    const o = pack.open01

    // 下巴往下、上唇往上：整条开合曲线都连续，没有任何一帧是「切过去的」
    const btmPose = poseOf(pack.btm)
    btmPose.y = pack.btmBaseY + o * pack.dropY * GAIN
    if (pack.top) {
      const topPose = poseOf(pack.top)
      topPose.y = pack.topBaseY - o * pack.topY * GAIN
    }

    // 附件二选一：真的没声才闭，且两张图各有最短驻留，不会在阈值上嗡嗡抖
    const t = Number(nowMs) || 0
    let want = pack.shown
    if (o >= OPEN_AT) want = pack.open
    else if (o <= CLOSE_AT) want = pack.closed
    if (want !== pack.shown) {
      if (t - pack.shownAt >= HOLD_MS || want === pack.closed) {
        try { skeleton.setAttachment(MOUTH_SLOT, want) } catch { }
        pack.shown = want
        pack.shownAt = t
      }
    } else if (pack.shownAt === 0) {
      pack.shownAt = t
    }
    return o
  }

  /** 说话结束：松手，把嘴还给动画（骨骼归位＋回到闭嘴图，下一帧底层动画会再写自己的值） */
  function release (pack, skeleton) {
    if (!pack) return
    pack.target = 0
    pack.open01 = 0
    try {
      poseOf(pack.btm).y = pack.btmBaseY
      if (pack.top) poseOf(pack.top).y = pack.topBaseY
      if (skeleton) skeleton.setAttachment(MOUTH_SLOT, pack.closed)
      pack.shown = pack.closed
      pack.shownAt = 0
    } catch { }
  }

  window.SpineLipSync = { MOUTH_SLOT, buildPack, setTarget, apply, release, nameOf }
})()
