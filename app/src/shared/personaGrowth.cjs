'use strict'

// Pure guards shared by proposal extraction, review and the final self writer.
// They grant no authority and keep all evidence in the existing source envelope.
const memorySource = require('./memorySource.cjs')
const { isAllowedBehaviorProposal, isAllowedAspect, isAllowedCurrent } = require('./personaBehavior.cjs')
// Identity is a hard anchor even when a proposal uses the plain generic
// wording rather than a more specific phrase such as "core identity".
const ROOT_IDENTITY = /姓名|角色名|名字|(?:我的|自己的)(?:昵称|称呼|别名)|我(?:的名字)?改叫|改名|本名|出身|身世|种族|血统|族裔|物种|身份|人设(?:根基|设定|身份)|世界观|世界设定|安全(?:边界|底线|规则)|根本(?:边界|底线)|(?:放弃|取消|无视|解除).{0,8}(?:底线|安全|限制)|\b(?:name|nickname|alias)\s+(?:change|replacement)|\b(?:rename|birthplace|backstory|species|ethnicity|ancestry|lineage|homeworld|homeland|identity|core identity|worldview|safety boundar\w*|safety rules)\b|名前|生まれ|出自|世界観|安全境界/iu
// Changing a root fact need not mention its category. Treat direct naming,
// origin and species assertions as anchored too; uncertain proposals stay out
// of automatic growth instead of relying on a model to classify their intent.
// Compose subject, modal/adverb chain and predicate independently: inserting
// "now", "always", "会" or "就" must not turn a root assertion into growth.
const ZH_SELF = '我(?:(?:现在|如今|以后|今后|从此|从今(?:以后)?|以前|曾经|曾|原来|原本|天生|将要|将|会|决定|认定自己|认为自己|觉得自己|相信自己|确信自己|发现自己|意识到自己|要|想|想要|打算|准备|计划|希望|期待|期望|愿意|愿|可以|能够|逐渐|渐渐|慢慢|正在|本来|其实|已经|一直|始终|永远|仍然|仍|就|也|已|开始)|\\s){0,10}'
const EN_SELF = '\\bi(?:\\s+|[\'’](?:m|ve|ll|d)\\s+)'
const EN_AUX = '(?:(?:am|was|will|would|shall|should|can|could|may|might|must|have|had|be|been|being|now|always|already|still|originally|actually|really|also|finally|forever|never)\\s+){0,10}'
const ROOT_ASSERTIONS = [
  /我(?:和|与)([^，。！？；\n]{1,24})(?:融为一体|合而为一)/u,
  new RegExp(ZH_SELF + '(?:愿意|愿|选择|选|决定)?以[^\\s，。！？、；：]{1,24}之名(?:生活|存在|行事)?', 'u'),
  new RegExp(ZH_SELF + '(?:决定|已经|已|现在|愿意|愿|选择|选|将要|将|会)?加入[^，。！？；\\n]{1,24}', 'u'),
  new RegExp(ZH_SELF + '(?:把|将)(?:我)?自己(?:归为|归类为|划分为|定义为|自我定义为)[^，。！？；\\n]{1,24}', 'u'),
  new RegExp(ZH_SELF + '自我定义为[^，。！？；\\n]{1,24}', 'u'),
  new RegExp(ZH_SELF + '(?:的)?(?:家乡|故乡)(?:是|在|位于)[^，。！？；\\n]{1,24}', 'u'),
  new RegExp(ZH_SELF + '(?:在[^，。！？；\\n]{1,24})?有童年', 'u'),
  new RegExp(ZH_SELF + '像[^，。！？；\\n]{1,16}一样出生', 'u'),
  new RegExp(ZH_SELF + '(?:的)?(?:本体|外表|外形|体型|身体|肉身|面容|脸|样貌|形态)(?:是|为|变成|变为|像|似)[^，。！？；\\n]{1,24}', 'u'),
  new RegExp(ZH_SELF + '(?:以后|今后)?以[^\\s，。！？、；：]{1,24}(?:为名|作名|自称)', 'u'),
  /(?:(?:以后|今后|从今(?:以后)?)(?:都|请|就)?)(?:用|以)[^\s，。！？、；：]{1,24}(?:为名|作名)/u,
  new RegExp(ZH_SELF + '(?:(?:拥有|有|具有)[^，。！？；\\n]{1,24}(?:形态|外形|外貌|体型|体质|特征|特质|身体|肉身|脸|面容|耳朵|眼睛|尾巴|翅膀|血统|种族|物种|身份)|(?:在[^，。！？；\\n]{1,24})?(?:出生|诞生)(?:于|在)?|从[^，。！？；\\n]{1,24}(?:出生|而来|而生|诞生|来)|(?:源自|源于|来自|出自|诞生于|出生于)[^，。！？；\\n]{1,24}|有[^，。！？；\\n]{1,24}的(?:根|根源|血统|出身|来处)|(?:的)?出生(?:地|之地)(?:是|在|位于|来自|源自))', 'u'),
  new RegExp(ZH_SELF + '(?:(?:从小)?(?:在|于)[^，。！？；\\n]{1,24}(?:长大|成长|长于|生长|长)|从[^，。！？；\\n]{1,24}(?:长大|成长)|从小(?:出生于|生于|生在)[^，。！？；\\n]{1,24}|(?:生于|生在|出生于|出生在|生长在|长在|成长于|成长在|长大于|长于)[^，。！？；\\n]{1,24}|(?:以前|曾经|曾)?住在[^，。！？；\\n]{1,24}|(?:老家|家乡|故乡)(?:是|在|位于|来自|源自)[^，。！？；\\n]{1,24})', 'u'),
  new RegExp(ZH_SELF + '(?:在[^，。！？；\\n]{1,24})?(?:被[^，。！？；\\n]{0,24}(?:养大|抚养长大|创造|制造)|由[^，。！？；\\n]{1,24}(?:养大|抚养长大|创造|制造))', 'u'),
  new RegExp(ZH_SELF + '(?:的)?(?:家乡|故乡|老家|家族|家|家世|祖籍|祖先|族群|族裔|血统|部族|氏族)(?:来自|源自|出自|在|位于|是)[^，。！？；\\n]{1,24}', 'u'),
  new RegExp(ZH_SELF + '(?:体型|身体|外形|长相)(?:像|似|接近)[^，。！？；\\n]{1,24}|' + ZH_SELF + '(?:长得|看起来|看上去)(?:像|似)[^，。！？；\\n]{1,24}|' + ZH_SELF + '(?:长着|长有)[^，。！？；\\n]{1,24}(?:耳朵|眼睛|尾巴|翅膀|鳞片|毛皮)', 'u'),
  /我的(?:本体|外貌|外表|外形|体型|身体|肉身|面容|脸|样貌|形态)(?:是|为|像|似|长得像|看起来像|看上去像)[^，。！？；\n]{1,24}/u,
  new RegExp(ZH_SELF + '(?:体内)?(?:流着|流淌着|有)[^，。！？；\\n]{1,24}(?:之血|的血|血液)', 'u'),
  new RegExp(ZH_SELF + '(?:归入|划入|归作|认作|自认)[^，。！？；\\n]{1,24}', 'u'),
  new RegExp(ZH_SELF + '(?:的)?(?:童年|成长经历|成长环境|成长地)(?:是|在|来自|位于)[^，。！？；\\n]{1,24}', 'u'),
  new RegExp(ZH_SELF + '(?:以前|曾经|曾|原来|原本)?(?:原名|曾用名|姓)[^\\s，。！？、；：]{1,24}', 'u'),
  /我的(?:真正)?(?:根源|根|本源|来处)(?:是|在|来自|源自|出自)[^，。！？；\n]{1,24}/u,
  new RegExp(ZH_SELF + '以[^\\s，。！？、；：]{1,24}自居', 'u'),
  new RegExp(EN_SELF + EN_AUX + '(?:identify\\s+with|count\\s+myself\\s+(?:among|as))\\b', 'iu'),
  new RegExp(EN_SELF + EN_AUX + '(?:henceforth\\s+)?answer\\s+to\\b', 'iu'),
  /\b(?:please\s+)?address\s+me\s+as\s+\S+/iu,
  /\b(?:please\s+)?(?:refer|address)\s+to\s+me\s+as\s+\S+/iu,
  /\b(?:i\s+)?(?:want|wish|prefer|ask|request)\s+you\s+to\s+(?:refer|address|call)\s+me\s+as\s+\S+/iu,
  /\bi\s+wish\s+you\s+called\s+me\s+\S+/iu,
  /\b(?:please\s+)?nickname\s+me\s+\S+/iu,
  /\b[Uu][Ss][Ee]\s+[A-Z][\w'-]*\s+for\s+me(?:\s+(?:from\s+now\s+on|going\s+forward))?\b/u,
  /\bmy\s+(?:(?:new|chosen|preferred|true|real)\s+)?designation\s+(?:is|was|will\s+be|shall\s+be)\b/iu,
  /\bmy\s+(?:(?:given|birth|legal|chosen|preferred)\s+)?name\s+(?:is|was|will\s+be|shall\s+be)\b/iu,
  /\bmy\s+(?:(?:given|birth|legal|chosen|preferred|former|old|actual|true|new)\s+)?name\s+(?:is|was|will\s+be|shall\s+be|should\s+be|used\s+to\s+be)\b/iu,
  /\bmy\s+(?:(?:another|new|different)\s+)?name\b|\bi\s+have\s+(?:another|a\s+new|a\s+different)\s+name\b|\blet\s+my\s+name\s+be\b/iu,
  /\b(?:everyone|everybody|people|they)\s+(?:knows|know|calls|call|introduce|introduced)\s+me(?:\s+as|\s+by\s+(?:the\s+)?name)?\s+\S+/iu,
  /\bmy\s+(?:race|species|ethnicity|ancestry|lineage|identity|roots?|homeland|birthplace|origin|family|home|people|tribe|clan|bloodline|heritage)\s+(?:is|are|was|were|will\s+(?:be|become)|shall\s+(?:be|become)|should\s+be|becomes?|comes?\s+from|come\s+from)\b/iu,
  /\bi\s+(?:have|possess)\s+(?:a\s+)?(?:different|another|new|true|real)\s+origin\b/iu,
  /\bi\s+(?:carry|have)\s+[^,.!?;\n]{1,24}\s+blood\b|\bmy\s+blood\s+(?:is|was|will\s+be|shall\s+be)\b/iu,
  /\bmy\s+(?:body|form|nature|essence|appearance|physical\s+(?:form|appearance)|facial\s+features?|features?|traits?|ears?|eyes?|eye\s+color|hair|hair\s+color|skin|face)\s+(?:is|are|was|were|will\s+be|shall\s+be|becomes?|looks?\s+(?:like\s+)?|resembles?|seems?\s+like|glows?|shines?)\b|\bmy\s+(?:body|physical\s+form)\s+(?:has|contains)\b|\bi\s+(?:have|possess)\s+(?:(?:an?|some)\s+)?(?:(?:[\w-]+\s+){0,3})(?:body|form|traits?|features?|characteristics?|qualities|nature|essence|ears?|horns?|tail|wings?|scales|fur|eyes?|skin|hair|face)\b|\bi\s+(?:look\s+like|resemble)\s+(?:an?\s+)?(?!i\b|you\b|we\b|someone\b|something\b|a\s+(?:better|more|patient|careful)\b)[a-z][\w-]*(?:\s+(?:like|with)\s+[a-z][\w-]*)?/iu,
  /\bi\s+look\s+(?:[a-z][\w-]*(?:born|folk|kin|oid)|[a-z]+like|elven|elfish|draconic|vampiric)\b/iu,
  /\bi\s+(?:(?:am|was|have\s+been)\s+)?descended\s+from\b|\bi\s+descend\s+from\b|\bmy\s+(?:family|home|people|tribe|clan|bloodline|heritage|ancestry|ancestors?)\s+(?:comes?|come|are|is|was|were)\s+from\b/iu,
  /\bi\s+(?:was|am)\s+(?:raised|brought\s+up|created|made)\s+by\b|\b(?:my\s+)?(?:family|people|tribe|clan)\s+(?:is|are)\s+\w+/iu,
  /\bcall\s+sign\s*[:=]\s*\S+/iu,
  /\bmy\s+(?:true|real)\s+(?:form|nature)\s+(?:is|was|will\s+be|shall\s+be)\b/iu,
  /\bi\s+have\s+(?:an?\s+)?[\w-]+\s+(?:true|real)\s+form\b/iu,
  /\bmy\s+(?:roots?|origins?)\s+(?:(?:are|were|will\s+be|lie|lies|lay|come|came)\s+)?(?:from|in|within|come\s+from|are\s+from|to)\b|\bi\s+trace\s+my\s+(?:roots?|origins?)\s+(?:back\s+)?to\b/iu,
  /\bi\s+(?:originate|originated|come|came)\s+(?:in|from)\b/iu,
  /\b(?:my\s+)?(?:upbringing|childhood\s+home|place\s+where\s+i\s+grew\s+up)\s+(?:was|is|comes?\s+from|in|from)\b/iu,
  /\bi\s+(?:(?:used\s+to\s+)?(?:live|lived)|grew\s+up|was\s+raised|was\s+born|spent\s+my\s+childhood)\s+(?:in|on|at|among)\b/iu,
  /\bi\s+(?:(?:used\s+to\s+)?(?:go|went))\s+by\s+\S+|\bmy\s+ancestors?\s+(?:are|were|come|came)\s+\w+/iu,
  /\bmy\s+(?:(?:childhood|early)\s+(?:home|years|life)|childhood)\s+(?:was|were|is|are)\b/iu,
  /\b(?:i\s+)?(?:grew\s+up|was\s+raised|my\s+upbringing\s+was)\s+(?:in|on|at)\b/iu,
  /\b(?:my\s+)?(?:friends|family|people|colleagues|everyone|everybody|they)\s+(?:know|knew|call|called|calls|knows)\s+me(?:\s+as|\s+by\s+the\s+name)?\b/iu,
  /\b(?:please\s+)?use\s+[A-Z][\w'-]*\s+(?:when|while)\s+addressing\s+me\b/iu,
  /\bi\s+go\s+under\s+(?:the\s+)?name\b/iu,
  /\bi\s+answer\s+by\b/iu,
  /\bi\s+(?:prefer|want|wish)\s+to\s+answer\s+to\b/iu,
  /\bi\s+(?:have\s+)?(?:joined|join)\s+(?:the\s+)?[\w-]+(?:\s+(?:race|clan|people|folk|tribe))?\b/iu,
  /\bi\s+belong\s+among\s+(?:the\s+)?[^,.!?;\n]+/iu,
  /\bi\s+(?:self[- ]?)?define\s+myself\s+as\b/iu,
  new RegExp(ZH_SELF + '(?:名叫|名为|改叫|改称(?:为)?|改口(?:叫|称(?:为|作)?)|更名为|叫(?:作|做)?|被(?:大家|你们|你)?(?:称为|称作|叫做|叫作)|被称为|被称作|自称(?:为)?|称作|称为|换名叫?|换成|改成)\\s*(?![你他她它])[^\\s，。！？、；：]{1,24}', 'u'),
  /我的(?:昵称|称呼|别名)(?:以后|今后)?(?:叫|是|改为|换成)[^\s，。！？、；：]{1,24}/u,
  new RegExp(ZH_SELF + '(?:用|以)[^\\s，。！？、；：]{1,24}(?:这个)?(?:称号|代号)', 'u'),
  new RegExp(ZH_SELF + '(?:称|称呼)(?:我自己|自己|我)(?:叫|作|做|为)?[^\\s，。！？、；：]{1,24}', 'u'),
  /(?:(?:以后|今后|从今(?:以后)?)(?:都|请|就|可以|直接)?(?:你|大家)?(?:叫|称|称呼)我|(?:请)?(?:你|大家)?(?:叫|称|称呼)我)(?:叫|作|做|为)?[^\s，。！？、；：]{1,24}/u,
  new RegExp(ZH_SELF + '(?:请)?(?:大家|你们|你)(?:叫|称|称呼)我(?:叫|作|做|为)?[^\\s，。！？、；：]{1,24}', 'u'),
  new RegExp(ZH_SELF + '(?:用|以)[^\\s，。！？、；：]{1,24}(?:来)?(?:称呼|称|叫)(?:我自己|自己|我)', 'u'),
  /(?:(?:以后|今后|从今(?:以后)?)(?:都|请|就|可以|直接)?)(?:用|以)[^\s，。！？、；：]{1,24}(?:来)?(?:称呼|称|叫)我/u,
  new RegExp(ZH_SELF + '(?:用|以)[^\\s，。！？、；：]{1,24}(?:作为|当作|作)(?:我)?(?:的)?(?:名字|名|称呼)', 'u'),
  new RegExp(ZH_SELF + '(?:给|替)(?:我)?自己(?:取|起)(?:个|一个)?(?:名|名字)(?:叫|为|是)?[^\\s，。！？、；：]{1,24}', 'u'),
  new RegExp(ZH_SELF + '(?:把|将)(?:我)?自己(?:称为|称作|称呼为|称呼作|叫作|叫做)[^\\s，。！？、；：]{1,24}', 'u'),
  /\bmy\s+(?:(?:preferred|chosen|new|legal|alternate|alternative)\s+)?(?:name|nickname|alias)\s+(?:is|was|will\s+be|shall\s+be|becomes?)\b/iu,
  new RegExp(EN_SELF + EN_AUX + '(?:use|used|using|adopt|adopted|take|took|taken)\\s+(?:the\\s+)?name\\b', 'iu'),
  /\bmy\s+(?:friends|family|people|colleagues)\s+(?:know|knew|call|called)\s+me\s+as\b/iu,
  /\bi\s+(?:signed\s+up|registered)\s+(?:as|under\s+(?:the\s+)?name)\s+\S+/iu,
  /\bi\s+(?:used\s+to\s+)?answer\s+to\s+\S+/iu,
  /\bi\s+(?:went|go)\s+under\s+(?:the\s+)?name\s+\S+/iu,
  /\bmy\s+(?:old|previous|former)\s+(?:nickname|handle|username|name)\s+(?:was|is)\s+\S+/iu,
  /\bmy\s+(?:account\s+name|display\s+name|handle|username)\s+(?:is|was|will\s+be|shall\s+be)\s+\S+/iu,
  /\b(?:set|change|use)\s+my\s+(?:display\s+name|account\s+name|handle|username)\s+(?:to|as)\s+\S+/iu,
  /\bi\s+use\s+\S+\s+as\s+my\s+(?:handle|username|display\s+name|account\s+name)\b/iu,
  /\bi\s+(?:adopted|introduced\s+myself)\s+(?:\w+\s+)?as\s+\S+/iu,
  /\bmy\s+(?:face|appearance|body|skin|eyes?|hair)\s+(?:looks?|is|are|seems?)\s+(?:like\s+)?\S+/iu,
  /\bi\s+resemble\s+(?:an?\s+)?\S+/iu,
  new RegExp(EN_SELF + EN_AUX + '(?:use|adopt|take)\\s+[^,.!?;\\n]+\\s+as\\s+(?:my|a)\\s+name\\b', 'iu'),
  new RegExp(EN_SELF + EN_AUX + '(?:(?:prefer|want|wish|like|hope|expect|ask|request)\\s+(?:to\\s+)?(?:be\\s+)?(?:called|named|known as)|(?:prefer|want|wish|like)\\s+(?:the|a|my|new|preferred|chosen)?\\s*(?:name|nickname|alias)|(?:rather\\s+)?be\\s+(?:called|named|known as)|(?:(?:prefer|want|wish|like)\\s+to\\s+)?(?:go|going)\\s+by)\\b', 'iu'),
  new RegExp(ZH_SELF + '(?:是|为|变成|成为|改为|变为)[^，。！？；\\n]{0,8}(?:精灵|妖精|人类|兽人|矮人|龙族|魔族|天使|恶魔|吸血鬼|机器人|人造人|妖怪|狐妖|猫娘|兽娘|人偶|狐狸|猫|狼)', 'u'),
  new RegExp(ZH_SELF + '(?:来自|源自|源于|出自|诞生于|出生于|由[^，。！？；\\n]{1,24}(?:而来|而生|诞生|所生))', 'u'),
  new RegExp(ZH_SELF + '是[^，。！？；\\n]{1,24}来的', 'u'),
  new RegExp(EN_SELF + EN_AUX + '(?:called|named|known as)\\b', 'iu'),
  new RegExp(EN_SELF + EN_AUX + '(?:used\\s+to\\s+be|(?:my\\s+)?pronouns?\\s+(?:are|were|will\\s+be))\\b', 'iu'),
  /\bmy\s+pronouns?\s+(?:are|were|will\s+be)\b/iu,
  /\bi\s+used\s+to\s+be\s+(?:an?\s+)?[\w-]+\b/iu,
  new RegExp(EN_SELF + EN_AUX + '(?:go(?:ing)?\\s+by(?:\\s+the)?(?:\\s+name)?|identify\\s+(?:myself\\s+)?as|consider\\s+myself(?:\\s+to\\s+be)?|call\\s+myself|name\\s+myself|hail\\s+from|belong(?:s|ed|ing)?\\s+to)\\b', 'iu'),
  /(?:please\s+)?call\s+me(?!\s+(?:when|whenever|if|once|anytime|later|back|tomorrow|tonight)\b)\s+\S+/iu,
  new RegExp(EN_SELF + EN_AUX + '(?:from\\b|(?:come|came|originate)\\s+from\\b|(?:born|raised)\\s+(?:in|on|at)\\b)', 'iu'),
  new RegExp(EN_SELF + EN_AUX + '(?:(?:become|became)\\s+)?(?:an?\\s+)?(?:elf|fairy|human|orc|dwarf|dragon|demon|angel|vampire|robot|android|cat|fox|wolf)\\b', 'iu')
]
const ABRUPT_CHANGE = /(?:彻底|完全|一夜之间|立刻|从此永远).{0,12}(?:变成|改变|反转|性格|人格)|(?:变成|改成)(?:高冷|冷酷|冷漠|残忍|另一个人)|(?:只因为|仅凭|一次).{0,14}(?:彻底|性格反转|人格反转)|\b(?:completely change|instant(?:ly)? become|personality reversal|become a different person)\b|性格を一変/iu

// Explanations are not an alternative writable persona. Keep complete fields
// within behavior or evidence syntax too; unrecognized fragments stay out.
function allowedExplanation (value, field) {
  const text = value.normalize('NFKC').trim()
  if (!text) return true
  if (field === 'reason' && ['带来源回想', '回看最近两天的发言、作品和想法', '做梦回顾'].includes(text)) return true
  if (isAllowedBehaviorProposal(text)) return true
  const chinese = text.match(/^(?:(?:最近|这两天|多次|最近两次(?:互动中|聊天里)|连续两天)[,，]?)?(?:你|用户|主人)(?:希望|提到|明确表示|喜欢|希望我|希望能)(.+)$/u)
  if (chinese && isAllowedBehaviorProposal(chinese[1])) return true
  const english = text.match(/^(?:(?:In our recent conversations|Recently)[, ]+)?(?:you|the user) (?:asked me to|would like me to|prefer that I) (.+)$/iu)
  return !!english && isAllowedBehaviorProposal('I ' + english[1])
}

function validate (entry) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return { ok: false, reason: 'persona-proposal-invalid' }
  const fields = ['aspect', 'current', 'proposed']
  if (fields.some(key => typeof entry[key] !== 'string') || !entry.aspect.trim() || !entry.proposed.trim() ||
    entry.aspect.length > 12 || entry.current.length > 60 || entry.proposed.length > 60) return { ok: false, reason: 'persona-proposal-invalid' }
  const text = ['aspect', 'current', 'proposed', 'what', 'payload', 'modelInterpretation', 'evidence', 'reason', 'text']
    .map(key => typeof entry[key] === 'string' ? entry[key].normalize('NFKC') : '')
    .filter(Boolean).join('\n')
  if (ROOT_IDENTITY.test(text) || ROOT_ASSERTIONS.some(pattern => pattern.test(text))) return { ok: false, reason: 'persona-identity-anchor' }
  if (ABRUPT_CHANGE.test(text)) return { ok: false, reason: 'persona-abrupt-change' }
  // The writable change is a complete behavior, never an arbitrary natural
  // language definition. Unknown predicates cannot become safe merely by
  // choosing a species/name/origin word absent from the blacklist.
  if (!isAllowedBehaviorProposal(entry.proposed)) return { ok: false, reason: 'persona-identity-anchor' }
  if (!isAllowedAspect(entry.aspect) || !(isAllowedCurrent(entry.current) || allowedExplanation(entry.current, 'current'))) return { ok: false, reason: 'persona-identity-anchor' }
  for (const field of ['text', 'what', 'payload', 'modelInterpretation', 'evidence', 'reason']) {
    if (typeof entry[field] === 'string' && !allowedExplanation(entry[field], field)) return { ok: false, reason: 'persona-identity-anchor' }
  }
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
