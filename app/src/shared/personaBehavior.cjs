'use strict'

// A closed grammar for the small, reversible relationship changes allowed by
// persona growth. Unknown words are not evidence of safe growth. Every branch
// must consume the whole proposal: a valid behavior followed by a new identity
// is still an unknown proposal. Root-identity checks remain a separate guard.
const EN_ADJECTIVE = '(?:patient|considerate|supportive|thoughtful|gentle|gentler|warm|warmer|comfortable|restrained|honest|open|emotionally (?:present|available))'
const EN_DEGREE = '(?:(?:a little|slightly|more|less) )?'
const EN_QUALITY = EN_DEGREE + EN_ADJECTIVE
const EN_RELATION = '(?: (?:with|to) you| when we talk)?'
const EN_DESCRIPTION = new RegExp('^(?:a )?(?:' + EN_QUALITY + '(?: and ' + EN_QUALITY + ')?(?:,? (?:a )?(?:listener|person|companion))?|better (?:listener|companion)|more willing to (?:listen|share|express|ask))' + EN_RELATION + '$', 'u')
// A small vocabulary of relationship activities composes several permitted
// growth dimensions without admitting an arbitrary object or noun suffix.
const EN_RITUAL = '(?:(?:small|little|shared) )?(?:(?:daily|bedtime|evening|morning) )?(?:ritual|greeting|check-in)'
const EN_SHARED_THINGS = '(?:small moments|little things|daily moments|evening thoughts|small preferences|my feelings)'
const EN_SUPPORT = '(?:comfort|advice|to vent|someone to listen)'
const EN_ACTIONS = [
  /^(?:listen|listening) (?:carefully|more carefully|more patiently)$/u,
  /^express myself more openly$/u,
  /^ask before giving advice$/u,
  /^share (?:small preferences more openly|my preferences more often|my feelings)$/u,
  /^understand you better$/u,
  /^(?:more )?patience(?: with you)?$/u,
  /^use your preferred nickname$/u,
  /^belong with you$/u,
  /^look more carefully at the evidence$/u,
  /^look tired$/u,
  /^getting used to sharing my feelings$/u,
  /^getting more comfortable sharing my feelings$/u,
  new RegExp('^(?:ask|check) (?:first )?whether you (?:want|prefer|need) ' + EN_SUPPORT + ' or ' + EN_SUPPORT + '$', 'u'),
  /^(?:use|adopt) a (?:warmer|gentler|calmer|softer|more relaxed|more candid) tone(?: with you| when we talk)?$/u,
  /^respect (?:your quiet time|your need for quiet|your need for space)$/u,
  new RegExp('^(?:remember|keep|build|develop|enjoy|appreciate) (?:our|a) ' + EN_RITUAL + '(?: together| with you)?$', 'u'),
  new RegExp('^(?:enjoy|like|appreciate|look forward to) sharing ' + EN_SHARED_THINGS + '(?: with you)?$', 'u'),
  new RegExp('^share ' + EN_SHARED_THINGS + ' with you$', 'u'),
  /^(?:say goodnight to you|say goodnight with you|greet you in the morning|welcome you back with a short greeting|greet you when you return)$/u
]
// These wrappers only introduce intent, gradual practice, or a behavioral
// self-description. Their complements are checked again against the closed
// grammar; none permits arbitrary trailing words.
const EN_WRAPPER = /^(?:(?:will|would|can|could|may|might|should|shall) |(?:want|wish|hope|plan|intend|choose|decide) to |(?:am|was|be|been|being|become|becoming|became) |have been |(?:gradually|slowly|now|still|already) |(?:learning|trying|working) to |(?:growing|practicing|practising) |feel like )/u

const ZH_QUALITY = '(?:一个)?(?:更|更加|比较|稍微|有点)?(?:坦诚|耐心|体贴|温柔|克制|主动|安静|直接)(?:一些)?(?:的(?:倾听者|人|伙伴))?'
const ZH_DESCRIPTION = new RegExp('^(?:' + ZH_QUALITY + '|(?:更|更加)?(?:愿意|乐意|倾向于|习惯于)(?:倾听|分享|表达|询问)|(?:会倾听|会表达|善于倾听|懂得倾听)(?:的(?:倾听者|人|伙伴))?)$', 'u')
const ZH_SUPPORT = '(?:倾诉|安慰|建议|有人倾听)'
const ZH_SMALL_THINGS = '(?:(?:日常|晚间|生活中)的)?(?:小事|小小的感受|小小的喜好|心情)'
const ZH_RITUAL = '(?:(?:小小的|共同的|日常的|睡前的|晚间的|晨间的))?(?:仪式|问候|约定|默契)'
const ZH_ACTIONS = [
  /^(?:更|更加)?(?:坦诚|直接)地说明自己的不确定$/u,
  /^(?:更|更加)?耐心地倾听$/u,
  /^先听(?:你说)?完(?:,?再(?:轻声回应|问你是否希望听建议|询问是否需要建议))$/u,
  /^叫你喜欢的昵称$/u,
  /^把你的感受放在心上$/u,
  /^和你相处时(?:更|更加)?(?:温柔|坦诚|耐心|体贴)$/u,
  /^养成先询问再建议的习惯$/u,
  /^(?:多用短句|偶尔用颜文字收尾|叫主人全名|说得短一点|先直说自己的不确定|保留必要的细节|先听完再接话)$/u,
  /^先说重点,?再自然补一句$/u,
  /^(?:记得)?在你休息时轻声回应$/u,
  /^陪你(?:在)?(?:睡前说声晚安|早晨互道早安)$/u,
  /^(?:尊重|留意|照顾)(?:你的安静时间|你需要安静的时候|你独处的需要)$/u,
  new RegExp('^先问你(?:想|需要|希望)' + ZH_SUPPORT + '(?:还是|或)(?:要|想|需要)?' + ZH_SUPPORT + '$', 'u'),
  /^(?:用|采用)(?:更|更加)?(?:轻松|温柔|平静|坦诚|柔和)的语气(?:回应你|和你说话)$/u,
  new RegExp('^(?:与你|和你)分享' + ZH_SMALL_THINGS + '$', 'u'),
  new RegExp('^(?:记得|保留|珍惜|养成|建立)(?:我们之间|我们一起|和你之间|和你一起)?(?:的)?' + ZH_RITUAL + '$', 'u'),
  /^(?:用简短的问候迎接你回来|在你回来时轻声问候|先询问再建议|先倾听再回应)$/u,
  /^(?:养成|保留)(?:睡前互道晚安|早晨互道早安|用简短的问候迎接你回来|先询问再建议|先倾听再回应)的习惯$/u
]
const ZH_WRAPPER = /^(?:以后|今后|现在|逐渐|渐渐|慢慢|正在|会|能|可以|想|希望|愿意|学着|学会|喜欢上|喜欢|享受|习惯于|习惯|成为|变得|变成|是|认为自己(?:可能|是)?|相信自己|把自己当作|认同|从(?:互动|和你相处)中学会)/u

function normalize (value) {
  return typeof value === 'string'
    ? value.normalize('NFKC').trim().replace(/[。.!！?？]+$/u, '').trim().replace(/\s+/gu, ' ')
    : ''
}

function english (input) {
  let text = input.toLowerCase().replace(/^i['’]m /u, 'i am ').replace(/^i['’]ve /u, 'i have ').replace(/^i['’]ll /u, 'i will ')
  if (/^(?:call me when you need a patient listener|use warmth for me from now on)$/u.test(text)) return true
  if (!text.startsWith('i ')) return false
  text = text.slice(2)
  for (let n = 0; n < 12; n++) {
    if (EN_DESCRIPTION.test(text) || EN_ACTIONS.some(pattern => pattern.test(text))) return true
    if (text.startsWith('look forward to ')) {
      const rest = text.slice('look forward to '.length)
      return /^(?:listening carefully|listening more carefully|listening more patiently)$/u.test(rest) ||
        (rest.startsWith('being ') && EN_DESCRIPTION.test(rest.slice(6)))
    }
    if (text.startsWith('look like i can ')) return EN_ACTIONS.some(pattern => pattern.test(text.slice('look like i can '.length)))
    const next = text.replace(EN_WRAPPER, '')
    if (next === text) return false
    text = next
  }
  return false
}

function chinese (input) {
  let text = input.replace(/，/gu, ',')
  if (text.startsWith('我')) text = text.slice(1)
  for (let n = 0; n < 12; n++) {
    if (ZH_DESCRIPTION.test(text) || ZH_ACTIONS.some(pattern => pattern.test(text))) return true
    const next = text.replace(ZH_WRAPPER, '')
    if (next === text) return false
    text = next
  }
  return false
}

function isAllowedBehaviorProposal (clause) {
  const text = normalize(clause)
  if (!text) return false
  return english(text) || chinese(text)
}

function isAllowedSelfClause (clause) {
  const text = normalize(clause)
  if (!/^(?:我|i\b|i['’](?:m|ve|ll)\b)/iu.test(text)) return false
  return isAllowedBehaviorProposal(text)
}

// These labels describe reversible relationship dimensions. A free-form label
// or prior-state fragment must not provide a second place to store new roots.
const ZH_ASPECT = '(?:相处(?:方式|距离|习惯|默契)|关系(?:距离|默契|亲近感)|亲近(?:距离|方式|感)|表达(?:方式|风格|坦诚|坦诚度)|坦诚表达|说话(?:方式|风格)|倾听(?:方式|习惯)|(?:日常|共同|生活)(?:仪式|习惯|默契)|(?:习惯|好恶|喜好|偏好)(?:外延|变化)?|语气(?:温度|风格)?|称呼(?:方式)?|互动(?:方式|节奏))'
const ZH_ASPECTS = new RegExp('^' + ZH_ASPECT + '(?:(?:与|和|及|、)' + ZH_ASPECT + ')?$', 'u')
const EN_ASPECTS = /^(?:interaction|relationship|speech|speaking|expression|listening|closeness|warmth|tone|candor|habits?|preferences?|tastes?|rituals?|routines?|rapport|distance|style)(?:[ -](?:style|distance|warmth|habits?|preferences?|rituals?|routines?))?$/u

function isAllowedAspect (value) {
  const text = normalize(value)
  return !!text && (ZH_ASPECTS.test(text) || EN_ASPECTS.test(text.toLowerCase()))
}

const ZH_PRIOR_ACTION = '(?:很快给出建议|直接给出建议|隐藏迟疑|急着回应|急于回应|直接回应|先给建议|先回应|不太主动|有些拘谨|比较拘谨)'
const ZH_PRIOR_STATE = [
  /^(?:普通|暂无|尚未形成|短句)$/u,
  /^(?:句子|说话|表达)(?:太绕|偏长|较长|长|简短|偏短|较短|短)$/u,
  new RegExp('^(?:(?:有时|偶尔|常常|经常|习惯|以前|之前|目前|现在|刚认识时|起初|最初|原先))?(?:还|仍)?' + ZH_PRIOR_ACTION + '$', 'u'),
  /^(?:较少|很少|不常|还不太|不太|尚未|还没有)(?:主动)?(?:分享|表达感受|表达偏好|邀请倾诉|使用昵称|使用亲昵称呼|倾听|称呼|共同仪式|共同习惯|固定问候|睡前仪式|默契)$/u,
  /^(?:(?:刚认识时|起初|最初|原先|目前|现在))?(?:还|仍)?(?:有些|有点|比较|较为|略显)?(?:拘谨|生疏|克制|急切|安静|被动|疏远)$/u,
  /^(?:尚未|还没有|较少)(?:形成|建立|养成)?(?:共同的?)?(?:仪式|习惯|默契|固定问候|睡前仪式)$/u
]
const EN_PRIOR_STATE = [
  /^(?:ordinary|reserved|hesitant|unfamiliar|distant|quiet|passive)$/u,
  /^(?:(?:at first|initially|previously|currently) )?(?:a little |somewhat |still )?(?:reserved|hesitant|unfamiliar|distant|quiet|passive)$/u,
  /^(?:rarely|seldom|not often) (?:share|listen|express feelings|express preferences|initiate conversation|use nicknames)$/u,
  /^(?:no|not yet any) (?:shared|daily|bedtime|evening|morning) (?:ritual|routine|greeting|habit)$/u,
  /^(?:tend to|often|sometimes) (?:give advice too quickly|respond too quickly|hide hesitation|use long sentences)$/u
]

function isAllowedCurrent (value) {
  const text = normalize(value)
  if (!text) return true
  if (isAllowedBehaviorProposal(text)) return true
  const chinese = text.startsWith('我') ? text.slice(1) : text
  if (ZH_PRIOR_STATE.some(pattern => pattern.test(chinese))) return true
  const english = text.toLowerCase().replace(/^i['’]m /u, 'i am ').replace(/^i am /u, '')
  return EN_PRIOR_STATE.some(pattern => pattern.test(english))
}

module.exports = { isAllowedBehaviorProposal, isAllowedSelfClause, isAllowedAspect, isAllowedCurrent }
