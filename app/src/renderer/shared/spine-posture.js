/* Persistent seated leg layer. C010/C011 are alternative whole-leg variants,
 * not independent left/right animations: both also reset waist and attachments.
 * Keep only leg transforms + their clothing attachments/deform; no torso, arms,
 * mouth, face, gaze, draw-order or global constraint timelines enter this layer.
 * Non-looping Spine entries retain their last frame without re-entering. */
;(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory()
  else root.SpinePosture = factory()
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict'
  const TRACK = 8 // blink owns 7; body gestures 1..3 and face 5 stay independent
  const STORAGE_KEY = 'ryza.seated-leg-intent'
  const CROSS = /^motion_add_C_01[01]_active$/
  function remember (storage, identity, active) {
    if (!storage || !identity) return
    try { storage.setItem(STORAGE_KEY, JSON.stringify({ identity: String(identity).slice(0,96), active: !!active })) } catch {}
  }
  function recall (storage, identity) {
    try { const r=JSON.parse(storage.getItem(STORAGE_KEY));return !!r && r.identity===String(identity) && r.active===true } catch { return false }
  }
  function legTimeline (t, data) {
    if (t.boneIndex !== undefined) return /^leg_[LR](?:_|$)/.test(data.bones[t.boneIndex]?.name || '')
    if (t.slotIndex !== undefined) return /(?:^\d+_leg_[LR]_|^060_weast$|^BB_weast$|^add_belt_ribbon0[3-6]$|^013_ex_body_weast$|^01[67]_ex_body$|^504_costume_waist_01_[23]$|^ex_body_cardigan_bottom_[LR]$)/.test(data.slots[t.slotIndex]?.name || '')
    return false
  }
  function create (state, data, { later = setTimeout, cancel = clearTimeout } = {}) {
    let active = false, suspended = false, timer = null, generation = 0, entry = null
    const variants = data.animations.filter(a => CROSS.test(a.name))
    const source = variants.find(a => /010_/.test(a.name)) || variants[0]
    let masked = null
    if (source) {
      const name = '__posture_crossed_legs'
      masked = data.animations.find(a => a.name === name)
      if (!masked) {
        masked = new source.constructor(name, source.timelines.filter(t => legTimeline(t, data)), source.duration)
        data.animations.push(masked)
      }
    }
    function enter (mode, held = false) {
      if (mode !== 'sit' || !masked || !masked.timelines.length) return false
      if (active) return true // repeat requests do not replay the entrance
      active = true; suspended = false; generation++
      entry = state.setAnimation(TRACK, masked.name, false)
      if (held) entry.trackTime = masked.duration
      return true
    }
    function exit () {
      cancel(timer); timer = null; generation++
      if (active) state.setEmptyAnimation(TRACK, 0.35)
      active = false; suspended = false; entry = null
      return true
    }
    function suspend (ms) {
      if (!active) return
      cancel(timer); const gen = ++generation
      suspended = true; state.setEmptyAnimation(TRACK, 0.2)
      timer = later(() => {
        if (!active || generation !== gen) return
        entry = state.setAnimation(TRACK, masked.name, false)
        entry.trackTime = masked.duration // restore held pose, never re-enter
        suspended = false; timer = null
      }, Math.max(0, Number(ms) || 0))
    }
    function dispose () { cancel(timer); generation++; timer = null }
    function snapshot () { return { active, suspended, track: TRACK, variant: source?.name || null, timelineCount: masked?.timelines.length || 0 } }
    return { enter, exit, suspend, dispose, snapshot }
  }
  return { create, legTimeline, CROSS, TRACK, STORAGE_KEY, remember, recall }
})
