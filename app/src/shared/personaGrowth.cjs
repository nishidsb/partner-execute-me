'use strict'

// Pure guards shared by proposal extraction, review and the final self writer.
// They grant no authority and keep all evidence in the existing source envelope.
const memorySource = require('./memorySource.cjs')
// Identity is a hard anchor even when a proposal uses the plain generic
// wording rather than a more specific phrase such as "core identity".
const ROOT_IDENTITY = /姓名|角色名|我的名字|我(?:的名字)?改叫|改名|本名|出身|身世|种族|身份|人设(?:根基|设定|身份)|世界观|世界设定|安全(?:边界|底线|规则)|根本(?:边界|底线)|(?:放弃|取消|无视|解除).{0,8}(?:底线|安全|限制)|\b(?:my name|rename|birthplace|backstory|species|identity|core identity|worldview|safety boundar\w*|safety rules)\b|名前|生まれ|出自|世界観|安全境界/iu
const ABRUPT_CHANGE = /(?:彻底|完全|一夜之间|立刻|从此永远).{0,12}(?:变成|改变|反转|性格|人格)|(?:变成|改成)(?:高冷|冷酷|冷漠|残忍|另一个人)|(?:只因为|仅凭|一次).{0,14}(?:彻底|性格反转|人格反转)|\b(?:completely change|instant(?:ly)? become|personality reversal|become a different person)\b|性格を一変/iu

function validate (entry) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return { ok: false, reason: 'persona-proposal-invalid' }
  const fields = ['aspect', 'current', 'proposed']
  if (fields.some(key => typeof entry[key] !== 'string') || !entry.aspect.trim() || !entry.proposed.trim() ||
    entry.aspect.length > 12 || entry.current.length > 60 || entry.proposed.length > 60) return { ok: false, reason: 'persona-proposal-invalid' }
  const text = [entry.aspect, entry.current, entry.proposed, entry.what, entry.payload, entry.modelInterpretation].filter(Boolean).join('\n')
  if (ROOT_IDENTITY.test(text)) return { ok: false, reason: 'persona-identity-anchor' }
  if (ABRUPT_CHANGE.test(text)) return { ok: false, reason: 'persona-abrupt-change' }
  return { ok: true }
}

function evidence (entry, scope = {}, { revalidate, now = Date.now() } = {}) {
  const safe = validate(entry)
  if (!safe.ok) return { ...safe, days: [] }
  const checked = memorySource.projectProposal(entry, scope, { revalidate })
  if (!checked.ok) return { ...checked, days: [] }
  const selected = new Set(checked.projection.sourceRefs.map(ref => ref.source))
  const sources = checked.projection.memorySource.sources.filter(source => selected.has(source.id))
  // Only actual user interaction dates establish repeated experience. Diaries,
  // fiction, observations and generated monologues cannot manufacture days.
  const interactions = sources.filter(source => source.origin === 'user-utterance' && source.world === 'user-report' && source.subject === 'user' && source.at > 0 && source.at <= now)
  const days = [...new Set(interactions.map(source => {
    const date = new Date(source.at)
    return date.getFullYear() + '-' + String(date.getMonth() + 1).padStart(2, '0') + '-' + String(date.getDate()).padStart(2, '0')
  }))].sort()
  if (!days.length) return { ok: false, reason: 'persona-interaction-source-required', days }
  return { ok: true, days, crossDay: days.length >= 2, projection: checked.projection, key: checked.key }
}

module.exports = { validate, evidence }
