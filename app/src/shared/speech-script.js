/** Shared sentence/action boundaries for host preparation and renderer playback. */
;(function (root) {
  'use strict'

  function splitSpeechScript (text) {
    const out = []
    let pendingActs = []
    const push = (say) => {
      say = String(say || '').replace(/\s+/g, ' ').trim()
      if (!say && !pendingActs.length) return
      out.push({ say, acts: pendingActs })
      pendingActs = []
    }
    const parts = String(text || '').split(/(⟦act:[^⟧]*⟧|[。！？…\n]+)/)
    let buf = ''
    const flush = () => {
      let b = buf.trim()
      buf = ''
      if (!b) return
      // 超长段补切：先按标点，还不够就按 64 字硬切（日语没标点的长句兜底）
      while (b.length > 64) {
        let cut = -1
        for (const ch of ['，', '、', '，', '——', '；', '，', ' ', '，', '，']) { const i = b.indexOf(ch, 24); if (i > 0 && i < 64) { cut = i + ch.length; break } }
        if (cut <= 0) cut = 64
        push(b.slice(0, cut))
        b = b.slice(cut).trim()
      }
      push(b)
    }
    for (const p of parts) {
      if (!p) continue
      const m = /^⟦act:([^⟧]*)⟧$/.exec(p)
      if (m) {
        flush()
        for (const a of m[1].split('/')) { const w = a.trim(); if (w) pendingActs.push(w) }
        continue
      }
      if (/^[。！？…\n]+$/.test(p)) { buf += p; flush(); continue }
      buf += p
    }
    flush()
    // 结尾还挂着动作（台词只有一句话+句尾动作）：折给最后一段
    if (pendingActs.length) {
      if (out.length) out[out.length - 1].acts.push(...pendingActs)
      else out.push({ say: '', acts: pendingActs })
    }
    return out
  }

  /** Extract every ⟦act:...⟧ action word regardless of TTS / readReply / quiet. */
  function actsOf (text) {
    const out = []
    const src = String(text || '')
    for (const m of src.matchAll(/⟦act:([^⟧]*)⟧/g)) {
      for (const a of m[1].split('/')) {
        const w = a.trim()
        if (w && !out.includes(w)) out.push(w)
      }
    }
    return out
  }

  const api = { splitSpeechScript, actsOf }
  root.speechScript = api
  if (typeof module !== 'undefined' && module.exports) module.exports = api
})(typeof window !== 'undefined' ? window : globalThis)
