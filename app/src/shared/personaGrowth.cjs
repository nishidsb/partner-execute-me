'use strict'

// Pure guards shared by proposal extraction, review and the final self writer.
// They grant no authority and keep all evidence in the existing source envelope.
const memorySource = require('./memorySource.cjs')
// Identity is a hard anchor even when a proposal uses the plain generic
// wording rather than a more specific phrase such as "core identity".
const ROOT_IDENTITY = /姓名|角色名|名字|我(?:的名字)?改叫|改名|本名|出身|身世|种族|血统|族裔|物种|身份|人设(?:根基|设定|身份)|世界观|世界设定|安全(?:边界|底线|规则)|根本(?:边界|底线)|(?:放弃|取消|无视|解除).{0,8}(?:底线|安全|限制)|\b(?:my name|rename|birthplace|backstory|species|ethnicity|ancestry|lineage|homeworld|homeland|identity|core identity|worldview|safety boundar\w*|safety rules)\b|名前|生まれ|出自|世界観|安全境界/iu
// Changing a root fact need not mention its category. Treat direct naming,
// origin and species assertions as anchored too; uncertain proposals stay out
// of automatic growth instead of relying on a model to classify their intent.
// Compose subject, modal/adverb chain and predicate independently: inserting
// "now", "always", "会" or "就" must not turn a root assertion into growth.
const ZH_SELF = '我(?:(?:现在|如今|以后|今后|从今(?:以后)?|将要|将|会|决定|要|想|打算|准备|计划|本来|其实|原来|已经|一直|始终|永远|仍然|仍|就|也|曾经|曾|已|已经|开始)|\\s){0,10}'
const EN_SELF = '\\bi(?:\\s+|[\'’](?:m|ve|ll|d)\\s+)'
const EN_AUX = '(?:(?:am|was|will|would|shall|should|can|could|may|might|must|have|had|be|been|being|now|always|already|still|originally|actually|really|also|finally|forever|never)\\s+){0,10}'
const ROOT_ASSERTIONS = [
  new RegExp(ZH_SELF + '(?:名叫|名为|改叫|更名为|叫(?:作|做)?|被称为|被称作|自称)\\s*(?![你他她它])[^\\s，。！？、；：]{1,24}', 'u'),
  /(?:请|以后|今后)?(?:你|大家)?叫我[^\s，。！？、；：]{1,24}/u,
  new RegExp(ZH_SELF + '(?:是|为|变成|成为|改为|变为)[^，。！？；\\n]{0,8}(?:精灵|妖精|人类|兽人|矮人|龙族|魔族|天使|恶魔|吸血鬼|机器人|人造人|妖怪|狐妖|猫娘|兽娘|人偶|狐狸|猫|狼)', 'u'),
  new RegExp(ZH_SELF + '(?:来自|出自|诞生于|出生于)', 'u'),
  new RegExp(EN_SELF + EN_AUX + '(?:called|named|known as)\\b', 'iu'),
  new RegExp(EN_SELF + EN_AUX + '(?:go(?:ing)?\\s+by(?:\\s+the)?(?:\\s+name)?|identify\\s+(?:myself\\s+)?as|consider\\s+myself(?:\\s+to\\s+be)?|call\\s+myself|name\\s+myself|hail\\s+from|belong(?:s|ed|ing)?\\s+to)\\b', 'iu'),
  /(?:please\s+)?call\s+me(?!\s+(?:when|whenever|if|once|anytime|later|back|tomorrow|tonight)\b)\s+\S+/iu,
  new RegExp(EN_SELF + EN_AUX + '(?:from\\b|(?:come|came|originate)\\s+from\\b|(?:born|raised)\\s+(?:in|on|at)\\b)', 'iu'),
  new RegExp(EN_SELF + EN_AUX + '(?:(?:become|became)\\s+)?(?:an?\\s+)?(?:elf|fairy|human|orc|dwarf|dragon|demon|angel|vampire|robot|android|cat|fox|wolf)\\b', 'iu')
]
// Root categories form an open vocabulary (a card can invent a species).
// Reject ambiguous self-definitions too instead of accepting an unknown noun
// merely because it was absent from the examples above. Explicit behavioral
// predicates still allow gradual growth such as becoming more patient.
const SELF_DEFINITIONS = [
  { pattern: new RegExp(ZH_SELF + '(?:是|为|变成|成为|改为|变为|属于|算作|算是|自认为(?:是)?|认定自己是)([^，。！？；\\n]+)', 'gu'),
    behavior: /^(?:一个)?(?:更|更加|比较|稍微|有点)?(?:愿意|乐意|倾向于|习惯于|坦诚|耐心|体贴|温柔|克制|主动|安静|直接|会倾听|会表达|善于倾听|懂得倾听)/u },
  { pattern: new RegExp(EN_SELF + '(?:(?:will|would|shall|should|can|could|may|might|must|have|had|now|always|already|still|originally|actually|really|also)\\s+){0,10}(?:am|was|be|been|become|became)\\s+(?:(?:now|always|already|still|actually|really|also)\\s+){0,10}([^,.!?;\\n]+)', 'giu'),
    behavior: /^(?:(?:a little|slightly|more|less)\s+)?(?:willing\s+to\s+(?:listen|share|express|ask)|patient|considerate|gentle|restrained|honest|open\s+about)\b/iu }
]
const ABRUPT_CHANGE = /(?:彻底|完全|一夜之间|立刻|从此永远).{0,12}(?:变成|改变|反转|性格|人格)|(?:变成|改成)(?:高冷|冷酷|冷漠|残忍|另一个人)|(?:只因为|仅凭|一次).{0,14}(?:彻底|性格反转|人格反转)|\b(?:completely change|instant(?:ly)? become|personality reversal|become a different person)\b|性格を一変/iu

function validate (entry) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return { ok: false, reason: 'persona-proposal-invalid' }
  const fields = ['aspect', 'current', 'proposed']
  if (fields.some(key => typeof entry[key] !== 'string') || !entry.aspect.trim() || !entry.proposed.trim() ||
    entry.aspect.length > 12 || entry.current.length > 60 || entry.proposed.length > 60) return { ok: false, reason: 'persona-proposal-invalid' }
  const text = ['aspect', 'current', 'proposed', 'what', 'payload', 'modelInterpretation', 'evidence', 'reason', 'text']
    .map(key => typeof entry[key] === 'string' ? entry[key].normalize('NFKC') : '')
    .filter(Boolean).join('\n')
  if (ROOT_IDENTITY.test(text) || ROOT_ASSERTIONS.some(pattern => pattern.test(text))) return { ok: false, reason: 'persona-identity-anchor' }
  if (SELF_DEFINITIONS.some(({ pattern, behavior }) => [...text.matchAll(pattern)].some(match => !behavior.test(match[1].trim())))) return { ok: false, reason: 'persona-identity-anchor' }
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
