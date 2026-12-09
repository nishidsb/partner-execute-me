;(function (root) {
  function resetSetupPoseSlots(skeleton) {
    if (!skeleton) throw new TypeError('Spine skeleton is required')
    const reset = typeof skeleton.setupPoseSlots === 'function'
      ? skeleton.setupPoseSlots
      : skeleton.setSlotsToSetupPose
    if (typeof reset !== 'function') {
      throw new TypeError('Spine runtime does not expose a setup-pose slot reset')
    }
    return reset.call(skeleton)
  }

  function slotAttachment(slot) {
    if (!slot) return null
    if (slot.appliedPose) return slot.appliedPose.attachment
    if (slot.pose) return slot.pose.attachment
    return typeof slot.getAttachment === 'function' ? slot.getAttachment() : slot.attachment
  }

  function boneWorldPose(bone) {
    return bone && (bone.appliedPose || bone.pose || bone)
  }

  function drawSkeleton(renderer, skeleton) {
    // 4.3 always uses PMA; its second argument is now the first slot index.
    if (typeof skeleton.setupPoseSlots === 'function') return renderer.drawSkeleton(skeleton)
    return renderer.drawSkeleton(skeleton, true)
  }

  function currentTrack(state, index) {
    if (!state) return null
    if (typeof state.getTrack === 'function') return state.getTrack(index)
    if (typeof state.getCurrent === 'function') return state.getCurrent(index)
    return state.tracks && state.tracks[index] || null
  }

  const api = { resetSetupPoseSlots, slotAttachment, boneWorldPose, drawSkeleton, currentTrack }
  root.SPINE_RUNTIME_COMPAT = api
  if (typeof module !== 'undefined' && module.exports) module.exports = api
})(typeof window !== 'undefined' ? window : globalThis)
