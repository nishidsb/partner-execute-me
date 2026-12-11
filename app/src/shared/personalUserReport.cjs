'use strict'

// A deliberately conservative lexical boundary for optional recall weight and
// care cues, not a language parser or a new source authority. The source stays
// intact; ambiguous or mixed subjects keep ordinary attributed recall only.
const FRAMED = /[?？「」『』“”"`]|如果|假如|假设|假定|要是|故事|小说|剧本|台词|虚构|梦里|听说|听闻|据说|传闻|转述|引用|转告|网上(?:看到|说)|\b(?:if|suppose|imagine|story|fiction|novel|heard|apparently|someone said)\b|物語|小説|もし|聞いた|聞きました/iu
const OTHER = /他|她|别人|有人|对方|(?:我(?:的)?|咱们的)(?:朋友|同事|同学|妈妈|爸爸|父母|家人|弟弟|妹妹|哥哥|姐姐|妻子|丈夫|老婆|老公|儿子|女儿|家)|我(?:很|最|非常)?喜欢的|\b(?:he|she|they|his|her|their|someone|somebody|my (?:friend|mother|father|colleague|classmate|brother|sister|wife|husband|son|daughter))\b|彼|彼女|友達[はが]/iu
// A first-person introduction does not establish the subject of its complement
// ("I know Ming ...", "我担心小明...") or of a delegated/accompanied action.
const EMBEDDED = /(?:知道|听到|看见|看到|认为|觉得|相信|发现|通知|告诉|祝愿|祝福)|(?:让|叫|劝|请|陪|替|帮).{0,12}(?:去|参加|考试|面试|准备|计划)|(?:准备|打算|计划|参加|去|喜欢)的|\b(?:know|think|believe|heard|hear|told|tell|wish|hope|accompany|that|because|who|whose|whom)\b/iu
const ZH_PREFIX = /^(?:(?:最近|今天|明天|后天|今晚|这几天|这周|下周|这星期|下星期|现在|刚刚|已经|整夜|整晚|一直|仍然|还有|也|还|但|不过|而且|然后)\s*)*/u
const ZH_SELF = /^(?:我们|咱们|我)(?!的)/u
const ZH_CONTINUATION = /^(?:心里|心情|有点|有些|很|非常|特别|真的|太|好|都|没有|没|不|压力|睡不着|难过|伤心|担心|紧张|开心|高兴|焦虑|疲惫|准备|打算|计划|要去|会去|想去|去|想|要|会|约好|答应|喜欢你|爱你|原谅你|和你约好)/u
const ZH_PREDICATE = /^(?:最|很|非常|特别|真的|超|有点|有些|已经|仍然|也|还|会|要|想|明天|后天|今天|下周|这周|最近)*(?:准备|打算|计划|参加|去|约|答应|承诺|希望|喜欢|讨厌|爱|原谅|收到|获得|拿到|找到|买到|丢失|送给|给你|带来|回到|离开|到达|开心|高兴|难过|伤心|生气|害怕|兴奋|担心|失落|焦虑|崩溃|恐慌|绝望|压力|紧张|不|没|和你|和好|好好学)/u
const ZH_ACTION = /^(?:(?:明天|后天|今天|下周|这周|最近|上午|下午|晚上|早上|中午|今晚|准备|打算|计划|要|会|想|将|已经|自己|我们|我)\s*)*(?:去|参加|完成|写|做|整理|预约|复查|休息|睡|考试|面试|搬家|结婚|毕业|上班|入职|离职)/u
const EVENT = /考试|面试|手术|毕业|入职|离职|搬家|婚礼|复查|\b(?:exam|interview|surgery|graduation|wedding|appointment)\b/iu
const EN_ACTION = /^(?:(?:am|was|['’]m)\s+)?(?:(?:planning|preparing|going)\s+to\s+|(?:intend|plan)\s+to\s+|will\s+)?(?:take\s+(?:an?\s+|my\s+)|taking\s+(?:an?\s+|my\s+)|attend\s+(?:an?\s+|my\s+)|go\s+to\s+(?:an?\s+|my\s+)|going\s+to\s+(?:an?\s+|my\s+)|start\s+my\s+|finish\s+my\s+|move\s+to\s+|graduate\b|promise\s+to\s+|agree\s+to\s+)/iu
const JA_SELF_REPORT = /^(?:私|僕|俺|わたし)は(?:(?:明日|明後日|今日|来週|最近|とても|すごく)\s*)*(?:試験を受け(?:ます|る)(?:予定です)?|面接に行(?:きます|く)|不安です|悲しいです|嬉しいです|疲れています)$/u

function clauseSubject (clause, inherited, joint) {
  const t = clause.trim().replace(ZH_PREFIX, '')
  if (!t) return inherited
  const zhSelf = ZH_SELF.test(t)
  const english = t.replace(/^(?:(?:today|tomorrow|recently|tonight|next (?:week|month)|still|also)\s+)*/iu, '')
  const enSelf = /^(?:i|we)\b/iu.test(english)
  const jaSelf = /^(?:私|僕|俺|わたし)(?:は|が)/u.test(t)
  const jointPlan = joint && /^(?:明天|后天|今天|下周|这周)(?:上午|下午|早上|晚上|凌晨|中午)?(?:[零〇一二两三四五六七八九十\d]{1,3}点(?:半|[零〇一二两三四五六七八九十\d]{1,3}分)?)?一起(?:去|参加|看|做)/u.test(clause.trim())
  if (!(zhSelf || enSelf || jaSelf || jointPlan || (inherited && ZH_CONTINUATION.test(t)))) return false
  const zhBody = t.replace(ZH_SELF, '')
  if (zhSelf && !ZH_PREDICATE.test(zhBody)) return false
  if ((/^(?:准备|打算|计划)/u.test(zhBody.replace(ZH_PREFIX, '')) || EVENT.test(t)) && !enSelf && !jaSelf &&
    !jointPlan && !ZH_ACTION.test(zhBody)) return false
  if (enSelf) {
    const body = english.replace(/^(?:i|we)\b\s*/iu, '')
    const emotion = /^(?:(?:am|was|['’]m|feel|feeling)\s+)(?:(?:really|very|extremely|so|a little)\s+)*(?:worried|afraid|anxious|sad|upset|happy|excited|stressed|tired|depressed)(?:\s+(?:today|tomorrow|tonight|recently|now))?$/iu.test(body)
    const action = EN_ACTION.test(body)
    if (!(emotion || action || (!EVENT.test(t) && /^(?:like|love|hate)\s+/iu.test(body)))) return false
  }
  if (jaSelf && !JA_SELF_REPORT.test(t)) return false
  // A bare emotional state is personal; the subject of an unbounded object or
  // subordinate clause is not established by that emotion.
  if (/(?:担心|害怕|希望|期待)(?!得|着|了|[。！!\s]*$|我(?:的)?|我们(?:的)?|自己)/u.test(t)) return false
  if (/(?:开心|高兴|难过|伤心|生气|兴奋|失落|焦虑|紧张)(?!得|到|着|了|[。！!\s]*$)/u.test(t)) return false
  if (/\b(?:worried|afraid|anxious)\s+(?:about|for)\s+(?!(?:my|our|myself|ourselves)\b)/iu.test(t)) return false
  if (/\b(?:worry|worrying)\s+\S/iu.test(t)) return false
  return true
}

function isDirect (text) {
  if (typeof text !== 'string' || !text.trim() || FRAMED.test(text) || OTHER.test(text) || EMBEDDED.test(text)) return false
  const clauses = text.split(/[，,。.!！；;\n]+|\b(?:and|but|while|whereas)\b|但是|不过|而且|然后/iu).map(t => t.trim()).filter(Boolean)
  const joint = /(?:我们|咱们)约好/u.test(text)
  let personal = false
  for (const clause of clauses) {
    if (!clauseSubject(clause, personal, joint)) return false
    personal = true
  }
  return personal
}

module.exports = { isDirect }
