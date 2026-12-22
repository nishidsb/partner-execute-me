/* Multi-track Spine facial expression mixer (0008_01).
 * Channels are layered onto independent tracks so eyebrow / eye / mouth /
 * facial effects can coexist and never overwrite one another:
 *   track 5  facial effects (blush / sweat / tear / pale)
 *   track 9  eyebrow idle
 *   track 10 eye active
 *   track 11 mouth idle/active (yields while real TTS lip-sync is active)
 * Each channel clears back softly with setEmptyAnimation(..., 0.3).
 * Browsing the animation list works in both real Spine 4.3 and tests. */
;(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory()
  else root.SpineExpressions = factory()
})(typeof window !== 'undefined' ? window : globalThis, function () {
  'use strict'

  const TRACKS = Object.freeze({
    fx: 5,
    brow: 9,
    eye: 10,
    mouth: 11
  })

  const EFFECT_FAMILIES = [
    { re: /^facial_add_blush_.*_on$/i, off: /^facial_add_blush_\d+_off$/ },
    { re: /^facial_add_sweat.*_on$/i, off: /^facial_add_sweat_off$/ },
    { re: /^facial_add_tear_.*_on$/i, off: /^facial_add_tear_\d+_off$/ },
    { re: /^facial_add_pale.*_on$/i, off: /^facial_add_pale_off$/ }
  ]

  function classify (name) {
    const n = String(name || '')
    if (/^facial_add_/i.test(n)) return 'fx'
    if (/^facial_eyebrow_/i.test(n)) return 'brow'
    if (/^facial_eye_/i.test(n)) return 'eye'
    if (/^facial_mouth_/i.test(n)) return 'mouth'
    return null
  }

  function familyOf (name) {
    for (const fam of EFFECT_FAMILIES) if (fam.re.test(name)) return fam
    return null
  }

  function create ({ hasAnim, setAnimation, clearTemplate, later = setTimeout, cancel = clearTimeout } = {}) {
    const held = { fx: null, brow: null, eye: null, mouth: null }
    const timers = {}
    const versions = { fx: 0, brow: 0, eye: 0, mouth: 0 }
    let talkActive = false

    const has = (n) => {
      try { return typeof hasAnim === 'function' ? !!hasAnim(n) : true } catch { return false }
    }

    function arm (ch, ms) {
      if (timers[ch]) { cancel(timers[ch]); timers[ch] = null }
      if (!Number.isFinite(ms) || ms <= 0) return
      const ver = ++versions[ch]
      timers[ch] = later(() => {
        timers[ch] = null
        if (versions[ch] !== ver) return
        clear(ch, 0.3)
      }, Math.max(400, ms))
    }

    function apply (ch, anim, ms) {
      if (!ch || !anim || !has(anim)) return false
      if (ch === 'mouth' && talkActive) { held.mouth = null; return false }
      const tr = TRACKS[ch]
      try { setAnimation(tr, anim, true) } catch { return false }
      held[ch] = anim
      arm(ch, ms)
      return true
    }

    function clear (ch, fade = 0.3) {
      if (!ch) return false
      const tr = TRACKS[ch]
      if (timers[ch]) { cancel(timers[ch]); timers[ch] = null }
      versions[ch]++
      held[ch] = null
      try { setAnimation(tr, clearTemplate || null, fade) } catch { return false }
      return true
    }

    /**
     * Apply expression channel names. Each input may be prefixed with its
     * channel or inferred from the animation name. Returns { applied, tracks }.
     */
    function set ({ fx = null, brow = null, eye = null, mouth = null, holdMs = 6000 } = {}) {
      const applied = []
      const inputs = [['fx', fx], ['brow', brow], ['eye', eye], ['mouth', mouth]]
      for (const [ch, raw] of inputs) {
        if (!raw) continue
        const name = String(raw).trim()
        if (!name) continue
        if (ch === 'fx') {
          const fam = familyOf(name)
          // clear the same effect family's _on sibling via the _off animation if present (visual clean up)
          if (fam && typeof hasAnim === 'function') {
            const samples = ['facial_add_blush_000_off', 'facial_add_sweat_off', 'facial_add_tear_000_off', 'facial_add_pale_off']
            for (const s of samples) {
              if (fam.off.test(s) && has(s)) { try { setAnimation(TRACKS.fx, s, true) } catch {} }
            }
          }
        }
        if (apply(ch, name, holdMs)) {
          applied.push({ channel: ch, track: TRACKS[ch], animation: name })
        }
      }
      return { applied, tracks: { ...TRACKS } }
    }

    /** Apply a preset (from RyzaExpressionPresets) — body gestures are handled by
     * the caller through playSpineAction; this handles facial layers only. */
    function applyPreset (preset, holdMs = 6000) {
      if (!preset) return { applied: [] }
      return set({ fx: preset.fx, brow: preset.brow, eye: preset.eye, mouth: preset.mouth, holdMs })
    }

    function setTalkActive (on) {
      const next = !!on
      if (talkActive === next) return
      talkActive = next
      if (next) {
        // TTS lip-sync owns the mouth; yield mouth track without a permanent hold.
        clear('mouth', 0.2)
      }
    }

    function eyeHeld () {
      return !!held.eye
    }

    function snapshot () {
      return {
        tracks: { ...TRACKS },
        held: { ...held },
        talkActive,
        eyeHeld: !!held.eye
      }
    }

    function reset () {
      for (const ch of Object.keys(held)) clear(ch, 0.3)
    }

    return {
      TRACKS,
      classify,
      familyOf,
      set,
      applyPreset,
      clear,
      setTalkActive,
      eyeHeld,
      snapshot,
      reset
    }
  }

  return { TRACKS, classify, familyOf, create }
})
