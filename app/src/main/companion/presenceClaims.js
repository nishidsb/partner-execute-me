'use strict'
// A last outlet guard against unlicensed user-return assertions, shared by all text channels.
const RETURN_CLAIM = /おかえり|お帰り|久しぶり|しばらくぶり|(?:你|您|他)(?:终于|又|刚刚?|总算)?回(?:来|到电脑前)|(?:你|他)(?:还没|仍没|尚未|没有)回来|(?:你|他)(?:刚才|之前)不在|欢迎(?:你)?回来|好久不见|(?:戻|帰)って(?:きた|来た)|戻ったんだ|welcome back|long time no see|you (?:were away|have been gone)/i
function claimsReturn (text) { return RETURN_CLAIM.test(String(text || '')) }
function clean (text, authorized = false) {
  if (authorized || !claimsReturn(text)) return String(text || '')
  // Drop the whole affected sentence, not just synonyms of welcome. No invented replacement.
  return String(text || '').split(/(?<=[。！？!?\n])/).filter(s => !claimsReturn(s)).join('').trim()
}
// Never publish an unfinished clause: a later token may complete an unsupported claim.
function stream (emit) {
  let pending = ''
  return {
    push (chunk) {
      pending += String(chunk || '')
      let end
      while ((end = pending.search(/[。！？!?\n]/)) >= 0) {
        const sentence = pending.slice(0,end+1); pending = pending.slice(end+1)
        const safe = clean(sentence); if (safe) emit(safe)
      }
    },
    flush () { const safe = clean(pending); pending = ''; if (safe) emit(safe) }
  }
}
module.exports = { claimsReturn, clean, stream }
