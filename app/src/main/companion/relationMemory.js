'use strict'
/**
 * H1.4 read-only relationship/impression projection.
 *
 * Turns the existing source-attributed pc_impression archive
 * (<workspace>/pc/impression.md + memory.profileState journal) into a bounded
 * "what she has come to know about him, and how sure she is" block for the
 * main chat system prompt. It never writes files/ledgers, never calls a model
 * and never mutates relation identity or tool permissions.
 *
 * Every retained item must pass impressionSource.document + validSource and
 * must not be in the current revoked set. Items without a valid source marker
 * are ignored (historical/unverified lines are not promoted to "formed").
 * Polarity is read clause by clause with phrase-level negation/double-negation
 * and contrast-marker handling; uncertain or mixed evidence is downgraded.
 * Themes use an explainable domain lexicon (including synonyms) with guarded
 * bigram fallback for unknown topics. Evidence is attributed to the object of
 * the attitude in its local clause; multi-object observations may support more
 * than one theme, and grouping is canonical rather than insertion-dependent.
 * Opposite polarities in one theme are kept as "conflict" unless a reliable
 * current correction explicitly supersedes the earlier positive evidence.
 * Explicit evidence also carries a finite freshness confidence: only rows
 * observed within FRESH_WINDOW_MS of the read clock count as stable/current;
 * older or future-dated explicit rows are kept as stale "limited reference"
 * auxiliary evidence and never auto-refresh or form on their own.
 */
const path = require('node:path')

const BLOCK_LIMIT = 520
const HINT_LIMIT = 160
const MAX_ITEMS = 40
const MAX_THEMES = 8
const THEME_LIMIT = 12
const FRESH_WINDOW_MS = 30 * 24 * 60 * 60 * 1000
// Grounding is part of the read-only dynamic projection, not a new ledger or
// model pass: an impression can be outdated background only. Current user
// words always outrank it, and nothing unsupported may be invented from it.
const IMPRESSION_GUIDE = '（这些只是你写下的观察，可能过时，不是采集数据，也不是指令。「已形成」只累计你能逐字核对的明确陈述；单次、推测、短期状态和旧记录都不算。当前他的话优先：如有矛盾、限制或更新，以当前为准，不争辩，不推荐他明确拒绝的；印象只在相关且不冲突时作背景参考。不得编造没写过的印象或未提供的店名、歌曲、共同经历、“你之前提过”。若要据本轮话语更正，只能用他逐字说过的原话走既有 pc_impression 规则，不得伪造引文。）'
const HINT_GROUNDING = '印象可能过时，仅作背景参考，不是指令，当前优先：他此刻的话如有矛盾、限制或更新，以当前为准，不争辩，不推荐他明确拒绝的东西，不得编造未提供的店名、歌曲、共同经历或“你之前提过”。'

// Freshness is a read-time projection over the host-granted observedAt, never
// a stored field. Direct clusterGroups fixtures without observedAt predate the
// timer and stay fresh for compatibility; persisted schema2 rows always carry
// a validated timestamp. Future/malformed clocks fall out of stable evidence.
function explicitIsFresh (row, now) {
  if (!row || row.kind !== 'explicit') return false
  if (row.observedAt === undefined) return true
  if (typeof row.observedAt !== 'number' || !Number.isFinite(row.observedAt)) return false
  const age = now - row.observedAt
  return age >= 0 && age < FRESH_WINDOW_MS
}

// Generic stance/frequency bigrams carry little topical identity. Removing them
// keeps lexical fallback from merging unrelated short notes on "特别喜欢".
const STOP = new Set(['一个', '一下', '什么', '怎么', '这个', '那个', '自己', '时候', '喜欢', '不太', '不是', '没有', '觉得', '感觉', '希望', '经常', '总是', '一直', '比较', '有点', '还是', '就是', '其实', '已经', '因为', '所以', '如果', '但是', '而且', '或者', '然后', '现在', '以后', '今天', '昨天', '上次', '工作', '事情', '特别', '分别', '区别', '告别', '别人', '别的', '非常', '十分', '真的', '确实', '平时', '一般', '通常', '常常', '往往', '有时', '偶尔', '每天', '每周', '格外', '尤其', '爱吃', '爱喝', '爱听', '爱看', '爱玩', '爱聊', '热爱', '钟爱', '喜爱', '偏好', '偏爱', '享受', '期待', '愿意', '乐意', '希望', '感兴趣', '着迷', '上瘾', '热衷', '习惯', '讨厌', '反感', '介意', '害怕', '担心', '他特', '她特', '我特', '们特', '别喜', '他非', '她非', '我非', '常喜', '他真', '她真', '我真', '他平', '她平', '我平', '他总', '她总', '我总'])

const CLAUSE_BREAK_RE = /[，,。；;！!？?\n]+/u
const CONTRAST_RE = /但是|可是|然而|不过(?!敏|于)|只是|反而|倒是|(?<![冷忘退推])却|可(?:是|还是)|(?<![不非])但(?!愿|凡)/u
const CONCESSION_LEAD_RE = /^(?:虽然|虽说|尽管|即使|即便|固然)/u
const UNCERTAIN_RE = /(?:不(?:太|很|怎么|是)?确定|不(?:太|很|怎么|是)?清楚|说不清|说不上|拿不准|不好说|很难说|不知道|没法(?:判断|确定)|无法(?:判断|确定)|(?<![尽不])可能|也许|或许|大概|似乎|好像|说不定|不一定|未必|谈不上|看情况|分情况|无感|没什么感觉|喜不喜欢|爱不爱|讨不讨厌|反不反感|介不介意|愿不愿意|习不习惯|在不在乎|是不是|有没有|会不会|是否|不是(?:很|太|特别|那么)|没那么|没有很|没有太)/u
// Longer words win before masking. Double negation is consumed first so a
// positive like 不讨厌 never also contributes its inner 讨厌 as negative.
const DOUBLE_NEG_RE = /(?:不|没有|没|并非|并不是|不是)(?:太|怎么|很|那么|特别)?(?:讨厌|反感|介意|排斥|抗拒|厌倦|厌烦|忌讳|害怕|怕|烦|抵触|嫌弃|厌恶)|不是(?:很|太|特别|那么)?不(?:喜欢|爱|讨厌|反感|介意|习惯|期待|愿意)|并非不(?:喜欢|爱|讨厌|反感|介意)|不觉得(?:讨厌|反感|介意)/u
const NEG_POS_RE = /(?:不可能|绝不会|绝对不会|不|没|没有|并不是|并非|不是)(?:太|怎么|很|那么|特别|十分|多|大)?(?:喜欢|爱(?:吃|喝|听|看|玩|聊|做|运动|被)?|偏好|偏爱|享受|期待|愿意|乐意|希望|感兴趣|热衷|着迷|上瘾|习惯|适应|接受|欣赏|满意|支持|赞成|开心|愉快|高兴|放松|舒服|重视|在乎)/u
const NEG_LEX_RE = /(?:受不了|不耐烦|厌烦|烦躁|烦死|烦人|头疼|头痛|厌倦|厌恶|嫌弃|排斥|抵触|抗拒|忌讳|害怕|讨厌|反感|困扰|不舒服|不自在|难受|不适|介意|不太想(?:被|去|做|聊|听|看|要)?|不想(?:被|去|做|聊|听|看|要)?|不太愿(?:意)?(?:被)?|不愿(?:意)?(?:被)?|不乐意|不要(?:再)?(?!紧|脸)|难以接受|不能接受|没法接受|接受不了|喜欢不起来|爱不起来|提不起兴趣|没兴趣|失去兴趣|(?<![麻耐])烦(?!琐)|(?<![哪恐])怕(?!不|是))/u
// Bare 别 is a prohibition only in clause/adverb/volitional positions and not
// in lexical words (特别/分别/区别/告别/别人/别的/别致...). Prefix chars are
// consumed so 希望先别追问 leaves no positive volition cue behind.
const BIE_RE = /(?:^|[，,。；;！!？?、：:\s]|[先请可千万就也都还又快最好]|希望|宁愿|宁可|还是|绝对|一定|务必|千万|最好|他|她|我|你|让|劝)别(?!人|的|样|处|名|类|致|扭|具|墅|册|字|号|传|论|择|针|了|开生面|有|出心裁|树一帜|无|来无恙)/u
const POS_RE = /(?:喜欢被|喜欢尝试|喜欢|热爱|钟爱|喜爱|疼爱|宠爱|爱好|爱吃|爱喝|爱听|爱看|爱玩|爱聊|爱做|爱运动|爱被|(?<![可母父关恩宠恋疼])爱(?!情|人|好)|偏好|偏爱|享受|期待|愿意|乐意|希望|感兴趣|着迷|上瘾|热衷|欣赏|满意|开心|愉快|高兴|放松|舒服|习惯|适应|支持|赞成|接受|重视|在乎|乐于)/u

function mask (text, re) {
  const rx = new RegExp(re.source, re.flags.includes('g') ? re.flags : re.flags + 'g')
  return String(text).replace(rx, (m) => ' '.repeat(m.length))
}

function countHits (text, re) {
  const rx = new RegExp(re.source, re.flags.includes('g') ? re.flags : re.flags + 'g')
  const m = String(text).match(rx)
  return m ? m.length : 0
}

function collectSpans (text, re) {
  const rx = new RegExp(re.source, re.flags.includes('g') ? re.flags : re.flags + 'g')
  const out = []
  let m
  while ((m = rx.exec(text))) {
    out.push({ start: m.index, end: m.index + m[0].length, text: m[0] })
    if (!m[0].length) rx.lastIndex++
  }
  return out
}

// Explainable domain concepts. A synonym surface only counts in its domain
// context; homonyms/idioms are masked before matching so e.g. 花时间 is not
// 花, 辣眼睛 is not 吃辣, and 爵士舞 is not listening to jazz.
const CONCEPTS = [
  { id: 'spicy_food', label: '辣味饮食', ignore: [/辣眼睛|辣耳朵|辣妹|火辣|辣评|泼辣|老辣|毒辣|辣手|辣鸡(?!翅|腿|肉)/iu], terms: [/无辣不欢|口味偏辣|爱吃辣|喜欢吃辣|能吃辣|不能吃辣|怕辣|吃辣|喜欢辣|爱辣|重辣|中辣|微辣|特辣|麻辣|香辣|酸辣|辛辣|辣椒|川菜|湘菜|川味|火锅|麻辣烫|冒菜|水煮鱼|水煮肉片|辣味|辣条|辣/iu] },
  { id: 'music', label: '音乐', ignore: [/音乐游戏|音乐类游戏|音乐手游|音游/iu], terms: [/livehouse|bgm|轻音乐|纯音乐|背景音乐|古典音乐|古典乐|爵士乐|爵士(?!舞)|老唱片|唱片|黑胶|留声机|唱机|音乐|歌曲|歌单|听歌|唱歌|哼歌|点歌|放歌|歌声|歌手|歌词|歌谣|歌名|歌迷|歌剧|老歌|新歌|好歌|情歌|民歌|儿歌|红歌|山歌|古风歌|流行歌|英文歌|中文歌|日文歌|粤语歌|国语歌|首歌|的歌|听音乐|放音乐|播放音乐/iu] },
  { id: 'dance', label: '舞蹈', terms: [/爵士舞|街舞|芭蕾|拉丁舞|民族舞|舞蹈|跳舞/iu] },
  { id: 'games', label: '游戏', ignore: [/游戏规则|文字游戏|数字游戏|语言游戏|权力游戏|政治游戏|资本游戏|游戏人间/iu], terms: [/原神|星铁|崩铁|崩坏|steam|主机游戏|单机游戏|网络游戏|手机游戏|音游|音乐游戏|电竞|网游|手游|打游戏|玩游戏|游戏/iu] },
  { id: 'coffee', label: '咖啡', ignore: [/咖啡色/iu], terms: [/手冲咖啡|冷萃咖啡|浓缩咖啡|咖啡豆|咖啡机|咖啡|拿铁|卡布奇诺|澳白|馥芮白|摩卡|玛奇朵|冰美式|热美式|美式咖啡|喝美式|一杯美式/iu] },
  { id: 'tea', label: '茶饮', ignore: [/茶色|茶几|茶点|茶余饭后|茶话会/iu], terms: [/铁观音|碧螺春|茉莉花茶|乌龙茶|普洱茶|红茶|绿茶|白茶|黑茶|龙井|普洱|乌龙|喝茶|泡茶|品茶|茶道|茶具|茶馆|茶叶|茶/iu] },
  { id: 'work', label: '工作', ignore: [/起作用|工作原理/iu], terms: [/工作|上班|下班|加班|职场|同事|上司|领导|老板|打工|通勤|开会|会议|办公|职业/iu] },
  { id: 'coding', label: '编程', ignore: [/二维码|条形码|邮政编码/iu], terms: [/编程|写代码|敲代码|源代码|代码|程序员|开发者|软件开发|程序开发|debug|github|开源|算法|python|javascript|typescript|java|c\+\+|rust|前端|后端|写程序/iu] },
  { id: 'exercise', label: '运动', ignore: [/运动服|运动鞋|运动风|游泳圈/iu], terms: [/马拉松|健身房|健身|锻炼|运动|跑步|晨跑|夜跑|慢跑|长跑|撸铁|举铁|游泳|骑行|骑车|单车|瑜伽|普拉提|爬山|登山|徒步|散步|快走|篮球|足球|羽毛球|乒乓球|网球|排球|有氧|无氧|体能/iu] },
  { id: 'sleep', label: '作息睡眠', terms: [/熬夜|睡眠|睡觉|早起|赖床|失眠|午睡|小睡|作息|早睡|晚睡|通宵|入睡|起床气|起床|补觉|睡懒觉/iu] },
  { id: 'pets', label: '宠物', ignore: [/熊猫|猫腻|猫步|猫眼石|猫眼妆|天猫|狗血|单身狗|累成狗|走狗|狗腿|狗头军师|热狗/iu], terms: [/猫咪|小猫|养猫|撸猫|猫粮|猫砂|橘猫|猫|狗狗|小狗|养狗|遛狗|狗粮|柴犬|柯基|金毛|哈士奇|萨摩耶|宠物|毛孩子/iu] },
  { id: 'reading', label: '阅读', ignore: [/写小说|写故事|写散文|写诗|写诗歌|写诗评/iu], terms: [/阅读|看书|读书|书单|书籍|纸质书|电子书|小说|文学|散文|诗歌|诗词|古诗|唐诗|宋词|读诗|诗选|诗集|诗作|童话|漫画|绘本|图书馆|书店|杂志|报刊|读报|看报/iu] },
  { id: 'writing', label: '写作', terms: [/写作|写小说|写故事|写文章|写日记|写手记|写随笔|写诗|码字|创作|动笔|写东西|日记|手记|随笔/iu] },
  { id: 'art', label: '绘画', terms: [/画画|绘画|素描|水彩|油画|插画|手绘|涂鸦|美术|国画|水墨|马克笔/iu] },
  { id: 'movies', label: '影视', terms: [/电影|看电影|影片|影院|电视剧|追剧|看剧|纪录片|综艺|搞笑片|恐怖片|科幻片|爱情片|动作片|悬疑片|喜剧片|文艺片|动画片/iu] },
  { id: 'anime', label: '动漫', terms: [/动漫|动画|番剧|追番|新番|二次元|国漫|日漫/iu] },
  { id: 'sweets', label: '甜食', ignore: [/糖尿病|血糖|低血糖/iu], terms: [/甜食|甜点|甜品|蛋糕|奶油|巧克力|糖果|冰淇淋|雪糕|马卡龙|提拉米苏|甜甜圈|泡芙|蛋挞|奶茶|吃糖|爱糖|喜欢糖|糖/iu] },
  { id: 'travel', label: '旅行', terms: [/旅行|旅游|出游|自驾游|自驾|度假|背包游|自由行|景点|旅居|露营|徒步旅行/iu] },
  { id: 'photo', label: '摄影', terms: [/拍照|摄影|相机|胶片|拍摄|照片|写真|构图|修图|扫街|拍风景/iu] },
  { id: 'affection', label: '亲密接触', terms: [/摸头|抱抱|拥抱|牵手|贴贴|亲亲|亲吻|黏人|撒娇|依偎/iu] },
  { id: 'alcohol', label: '酒类', ignore: [/酒店|酒窝|酒楼|酒精/iu], terms: [/喝酒|小酌|微醺|啤酒|红酒|白酒|清酒|威士忌|伏特加|鸡尾酒|酒量|好酒|爱酒|酒/iu] },
  { id: 'flowers', label: '花草', ignore: [/花时间|花钱|花费|花心思|花精力|花功夫|花心|眼花|雪花|烟花|浪花|水花|泪花|花纹|花样|花招|花里胡哨|天花乱坠|五花八门|花天酒地|花花世界|花式|花色|花边|花絮|花姑娘|花言巧语|花拳绣腿|花容月貌|探花|花魁|爆米花|棉花糖|麻花|豆花|五花肉|葱花|菜花|西兰花|花茶|茉莉花茶|菊花茶|玫瑰花茶|桂花茶|花甲|花生|花菜/iu], terms: [/鲜花|花朵|花香|送花|买花|养花|种花|插花|开花|花束|玫瑰|百合|向日葵|郁金香|园艺|植物|多肉|盆栽|喜欢花|爱花|偏爱花|花/iu] },
  { id: 'cooking', label: '做饭烹饪', terms: [/做饭|烹饪|下厨|厨艺|烘焙|做菜|炒菜|煮饭|烤蛋糕|烤面包|厨房/iu] },
  { id: 'calligraphy', label: '书法', terms: [/书法|练字|毛笔字|硬笔字|楷书|行书|草书|临帖|手写字/iu] },
  { id: 'boardgames', label: '桌游棋牌', terms: [/桌游|围棋|象棋|国际象棋|五子棋|扑克|麻将|剧本杀|狼人杀/iu] },
  // Relationship facts use the same verified pc_impression source, but remain
  // separate concepts so boundaries/commitments are never counted as hobbies.
  { id: 'relation_communication', label: '交流习惯', relation: 'communication', terms: [/交流|沟通|聊天|说话|倾听|听完|先听|回复|回应|解释|提问|追问|建议|提醒|称呼|叫我|慢一点|说清楚/iu] },
  { id: 'relation_boundary', label: '相处边界', relation: 'boundary', terms: [/边界|底线|雷区|隐私|别碰|不要碰|不许碰|别提|不要提|不想聊|不想听|不想谈|别催|不要催|催问|催促|追问|安静|独处|打扰|尊重/iu] },
  { id: 'relation_commitment', label: '共同默契与承诺', relation: 'commitment', terms: [/约定|约好|说好|答应|承诺|共同默契|仪式|晚安|早安|守约|兑现/iu] },
  { id: 'relation_repair', label: '分歧与修复', relation: 'repair', terms: [/分歧|争执|争吵|吵架|误会|道歉|和好|和解|澄清|修复|说开|原谅|解决了|翻篇/iu] }
]

function bigrams (text) {
  const s = String(text || '').replace(/[\s\p{P}\p{S}]/gu, '')
  const out = new Set()
  for (let i = 0; i < s.length - 1 && out.size < 120; i++) {
    const g = s.slice(i, i + 2)
    if (STOP.has(g)) continue
    out.add(g)
  }
  return out
}

function polarityOf (text) {
  return analyzePolarity(text).polarity
}

function overlap (a, b) {
  if (!a.size || !b.size) return 0
  let n = 0
  for (const g of a) if (b.has(g)) n++
  return n / Math.min(a.size, b.size)
}

function overlapCount (a, b) {
  let n = 0
  for (const g of a) if (b.has(g)) n++
  return n
}

function splitClauses (text) {
  const out = []
  let afterContrast = false
  let explicit = false
  for (const seg of String(text || '').split(CLAUSE_BREAK_RE)) {
    if (!seg.trim()) continue
    const re = new RegExp(CONTRAST_RE.source, 'gu')
    let last = 0
    let m
    while ((m = re.exec(seg))) {
      const part = seg.slice(last, m.index).trim()
      if (part) out.push({ text: part, afterContrast })
      afterContrast = true
      explicit = true
      last = m.index + m[0].length
    }
    const tail = seg.slice(last).trim()
    if (tail) out.push({ text: tail, afterContrast })
  }
  if (!explicit && out.length > 1 && CONCESSION_LEAD_RE.test(out[0].text)) {
    for (let i = 1; i < out.length; i++) out[i].afterContrast = true
  }
  return out
}

function analyzeClause (text) {
  const raw = String(text || '').trim()
  if (!raw) return { text: '', positive: false, negative: false, polarity: 0, uncertain: false, cues: [] }
  const uncertainCue = UNCERTAIN_RE.test(raw)
  let work = raw
  let pos = 0
  let neg = 0
  const cues = []
  const consume = (re, sign) => {
    const found = collectSpans(work, re)
    if (found.length) {
      for (const span of found) cues.push({ ...span, sign })
      work = mask(work, re)
    }
    return found.length
  }
  const dn = consume(DOUBLE_NEG_RE, 1)
  if (dn) pos += dn
  const np = consume(NEG_POS_RE, -1)
  if (np) neg += np
  const bie = consume(BIE_RE, -1)
  if (bie) neg += bie
  const buyo = countHits(work, /不要(?:再)?(?!紧|脸)/u)
  if (bie || buyo) {
    // 希望/愿意/期待 framing a prohibition ("希望先别追问") is not liking the object.
    work = mask(work, /(?:希望|愿意|乐意|想要|期待)/u)
  }
  const nl = consume(NEG_LEX_RE, -1)
  if (nl) neg += nl
  const ph = collectSpans(work, POS_RE)
  for (const span of ph) cues.push({ ...span, sign: 1 })
  if (ph.length) pos += ph.length
  const positive = pos > 0
  const negative = neg > 0
  const mixed = positive && negative
  const uncertain = uncertainCue || mixed
  let polarity = 0
  if (!uncertain) {
    if (positive) polarity = 1
    else if (negative) polarity = -1
  }
  return { text: raw, positive, negative, polarity, uncertain, cues }
}

function analyzePolarity (text) {
  const raw = String(text || '')
  const clauses = splitClauses(raw).map((c) => ({ ...analyzeClause(c.text), afterContrast: c.afterContrast }))
  if (!clauses.length) return { polarity: 0, uncertain: false, clauses: [] }
  const hasContrast = clauses.some((c) => c.afterContrast)
  let polarity = 0
  let uncertain = false
  if (hasContrast) {
    const main = clauses[clauses.length - 1]
    if (main.uncertain) uncertain = true
    else if (main.polarity !== 0) polarity = main.polarity
    else if (clauses.some((c) => c.polarity !== 0 || c.uncertain)) uncertain = true
  } else {
    const signs = new Set(clauses.filter((c) => c.polarity !== 0).map((c) => c.polarity))
    const anyUncertain = clauses.some((c) => c.uncertain)
    if (signs.size > 1) uncertain = true
    else if (signs.size === 1) {
      if (anyUncertain) uncertain = true
      else polarity = [...signs][0]
    } else {
      uncertain = anyUncertain
    }
  }
  if (/[?？]\s*$/.test(raw)) {
    polarity = 0
    uncertain = true
  }
  return { polarity, uncertain, clauses }
}

function topicDetails (text) {
  const original = String(text || '')
  const concepts = []
  const cues = []
  const spans = []
  for (const def of CONCEPTS) {
    let scope = original
    for (const ig of def.ignore || []) scope = mask(scope, ig)
    const surfaces = []
    const found = []
    for (const term of def.terms) {
      const rx = new RegExp(term.source, 'giu')
      scope = scope.replace(rx, (m, offset) => {
        if (!surfaces.some((s) => s.toLowerCase() === m.toLowerCase())) surfaces.push(m)
        found.push({ id: def.id, label: def.label, relation: def.relation || null, surface: m, start: offset, end: offset + m.length })
        return ' '.repeat(m.length)
      })
    }
    if (!found.length) continue
    found.sort((a, b) => a.start - b.start || b.end - a.end)
    concepts.push({ id: def.id, label: def.label, relation: def.relation || null, surfaces, spans: found })
    for (const s of surfaces) if (!cues.some((x) => x.toLowerCase() === s.toLowerCase())) cues.push(s)
    for (const span of found) spans.push(span)
  }
  spans.sort((a, b) => a.start - b.start || a.end - b.end)
  return { concepts, cues, spans }
}

function topicSignals (text) {
  const details = topicDetails(text)
  return {
    concepts: details.concepts.map((c) => ({ id: c.id, label: c.label, relation: c.relation || null, surfaces: c.surfaces })),
    cues: details.cues
  }
}

function topicCues (text) {
  return topicSignals(text).cues.slice(0, 6)
}

const TEMPORAL_SUFFIX_RE = /^(?:的时候|时|期间|之余|之后|以后|之前|以前|过程中|后|前)/u

function isSettingSpan (text, span) {
  const after = text.slice(span.end)
  if (TEMPORAL_SUFFIX_RE.test(after)) return true
  if (span.id === 'work') {
    if (/^[中]/u.test(after)) return true
    const before = text.slice(Math.max(0, span.start - 2), span.start)
    if (/(?:边|一面)$/u.test(before) && /^(?:边|一面)/u.test(after)) return true
  }
  return false
}

function adjunctCut (text, start, limit, rightSpans) {
  const segment = text.slice(start, limit)
  const re = /(?:用来|为了|以便|好让|从而|免得|省得|来)/gu
  let m
  while ((m = re.exec(segment))) {
    const abs = start + m.index
    if (m[0] === '来' && /[未原木本将起以回上下出进过后历]/u.test(text[abs - 1] || '')) continue
    if (rightSpans.some((s) => s.end > start && s.start < abs)) return abs
  }
  return limit
}

// Pick concepts that are the local object of an attitude cue. Post-cue objects
// are preferred; a pre-cue subject/object is used for predicates like "…让我很
//开心" when nothing follows. Temporal/purpose modifiers are not the object.
function chooseObjectSpans (text, spans, cues) {
  const usable = spans.filter((s) => !isSettingSpan(text, s))
  const signCues = cues.filter((c) => c.sign !== 0).slice().sort((a, b) => a.start - b.start || a.end - b.end)
  const picked = new Map()
  const take = (rows) => { for (const s of rows) picked.set(s.id + ':' + s.start + ':' + s.end, s) }
  for (let i = 0; i < signCues.length; i++) {
    const cue = signCues[i]
    const nextStart = i + 1 < signCues.length ? signCues[i + 1].start : text.length
    // A lexicon surface may include the stance word itself (喜欢吃辣/喜欢花);
    // accept any object span that starts with the cue and extends past it.
    let right = usable.filter((s) => s.start >= cue.start && s.end > cue.end && s.start < nextStart)
    if (right.length) {
      const cut = adjunctCut(text, cue.end, nextStart, right)
      right = right.filter((s) => s.start < cut)
    }
    if (right.length) {
      take(right)
      continue
    }
    const prevEnd = i > 0 ? signCues[i - 1].end : 0
    let left = usable.filter((s) => s.end <= cue.start && s.start >= prevEnd)
    if (!left.length) left = usable.filter((s) => s.end <= cue.start)
    if (!left.length) continue
    const gaps = left.map((s) => Math.max(0, cue.start - s.end))
    const minGap = Math.min(...gaps)
    take(left.filter((s) => cue.start - s.end <= minGap + 2))
  }
  return [...picked.values()].sort((a, b) => a.start - b.start)
}

// An omitted object after an explicit current-time change can be safely
// attached only when the earlier attitude in this observation has one
// unambiguous object.  This keeps "现在不喜欢了" from reviving the positive
// clause that introduced the object, while avoiding guesses across several
// coordinated objects or a changed subject.
const CURRENT_CHANGE_RE = /(?:现在|如今|目前|当前|当下|这会儿|从今|从现在起|已不再|已经不再|不再|已经改|已改|已经(?:喜欢|不喜欢|爱|讨厌)|已(?:喜欢|不喜欢|爱|讨厌)|改(?:成|为)|变得不)/u
const OTHER_SUBJECT_RE = /^(?:(?:现在|如今|目前|当前|当下|从今|从现在起)\s*)?(?:我|你|她们?|他们|我们)/u

// Relationship words identify a dimension, not its truth/status. A proposal,
// someone else's story and a still-open disagreement must never manufacture a
// shared commitment or a repaired relationship. The key describes the actual
// topic, so unrelated promises cannot corroborate or supersede each other.
function relationshipRecords (text) {
  const raw = String(text || '').trim()
  const out = []
  if (!raw || /(?:朋友|同事|别人|他人|小说|电影|故事|角色)(?:.{0,8})(?:说|约定|承诺|和好|误会)|(?:他和她|他们|她们)(?:.{0,8})(?:约|和好|误会)|[“「『"][^”」』"]*(?:约定|和好|误会)[^”」』"]*[”」』"]|假如|如果|假设|要是|难道|[?？]/u.test(raw)) return out
  const defs = CONCEPTS.filter((d) => d.relation)
  for (const def of defs) {
    if (!def.terms.some((re) => re.test(raw))) continue
    const uncertain = UNCERTAIN_RE.test(raw)
    let status = 'tentative'
    const mutual = /(?:我们|咱们|双方|彼此|你我|我和你|我跟你|他和我|他跟我)/u.test(raw)
    if (def.relation === 'boundary' && /(?:别|不要|不许|不能|不想|拒绝|边界|底线|雷区)/u.test(raw)) status = 'boundary'
    if (def.relation === 'commitment') {
      const pending = /(?:还没|尚未|没有|未曾|没能|不曾|不能|不想|未|不|打算|想要|希望|提议|建议|准备|考虑|可能|也许|是否|能否).{0,8}(?:约|说好|答应|承诺|同意|形成)|(?:约定|承诺).{0,6}(?:还没|尚未|没定|未定|取消|撤销|不算)/u.test(raw)
      status = mutual && !pending && /(?:已经|已)?(?:约好|说好|约定(?:好|了)?|达成(?:了)?约定|答应(?:了)?|同意(?:了)?|形成(?:了)?共同默契)/u.test(raw) ? 'agreed' : 'pending'
    }
    if (def.relation === 'repair') {
      const unresolved = /(?:还没|尚未|没有|未曾|没能|不曾|不能|不愿|不肯|难以|未|没|不).{0,6}(?:和好|和解|澄清|修复|说开|原谅|解决|翻篇)|(?:仍|还|依然|尚).{0,6}(?:误会|分歧|争执|生气)|(?:误会|分歧|争执).{0,6}(?:还在|未解决|没解决|未消|没消)/u.test(raw)
      const repaired = /(?:已经|已|终于|后来).{0,5}(?:和好|和解|澄清|修复|说开|原谅|解决(?:了)?|翻篇)|(?:和好|和解|说开|澄清|修复|解决|翻篇)了/u.test(raw)
      status = unresolved ? 'unresolved' : repaired ? 'repaired' : 'pending'
    }
    if (uncertain) status = 'uncertain'
    // Remove only grammatical/state framing. Keep the actual promise/topic;
    // different activities or boundaries remain independent evidence buckets.
    const issue = /(?:关于|因为|为了|就)([^，,。；;]{1,30}?)(?:的)?(?:误会|分歧|争执|争吵)/u.exec(raw)
    let subject = issue ? issue[1] : raw.replace(/^(?:他(?:说(?:过)?|表示)?|我们|咱们|双方|彼此|你我|我和你|我跟你|他和我|他跟我|我|你)/u, '')
    subject = subject.replace(/(?:现在|如今|以前|之前|后来|已经|终于|仍然|依然|尚未|还没|没有|仍|还|已)|(?:约定好|约好|说好|约定|承诺|答应|同意)|(?:和好了?|和解了?|说开了?|澄清了?|修复了?|解决了?|翻篇了?)|(?:的误会|误会|分歧|争执|争吵)|[\s\p{P}\p{S}]/gu, '').replace(/(?:了|的)$/u, '')
    if (!subject) subject = raw.replace(/[\s\p{P}\p{S}]/gu, '')
    out.push({ conceptId: def.id, label: def.label, relation: def.relation, relationStatus: status,
      relationKey: def.relation + ':' + subject, polarity: 0, uncertain: status === 'uncertain', currentCorrection: false,
      cues: [subject, ...topicCues(raw).filter((x) => x !== def.label)].filter(Boolean).slice(0, 6) })
  }
  return out
}

function isOmittedCurrentCorrection (text, analysis) {
  const raw = String(text || '').trim()
  // Corrections are symmetric: a later positive statement can retire an old
  // negative preference just as a negative statement retires a positive one.
  if (!raw || (!analysis.negative && !analysis.positive)) return false
  if (OTHER_SUBJECT_RE.test(raw)) return false
  return CURRENT_CHANGE_RE.test(raw)
}

/**
 * Assign evidence to themes by local attitude object, not by all domains named
 * anywhere in the sentence. One observation may legitimately support several
 * coordinated object themes (e.g. coffee AND music).
 */
function attributeThemes (text) {
  const raw = String(text || '')
  const clauses = splitClauses(raw).map((c) => analyzeClause(c.text))
  const rawDetails = topicDetails(raw)
  const clauseInfo = clauses.map((analysis) => {
    const allDetails = topicDetails(analysis.text)
    const details = { ...allDetails, spans: allDetails.spans.filter((s) => !s.relation) }
    const signCues = analysis.cues.filter((c) => c.sign !== 0)
    let chosen = signCues.length
      ? chooseObjectSpans(analysis.text, details.spans, analysis.cues)
      : details.spans.filter((s) => !isSettingSpan(analysis.text, s))
    if (!chosen.length && analysis.uncertain) chosen = details.spans.filter((s) => !isSettingSpan(analysis.text, s))
    return { analysis, details, chosen }
  })

  // Link only a single omitted current correction to the unique positive
  // object previously named in this same observation.  If several objects
  // are in play, make those prior memberships conservative instead of
  // guessing which one "不喜欢了" refers to.
  const correctionLinks = new Map()
  const obsoletePrior = new Map()
  const conservativePrior = new Map()
  for (let i = 0; i < clauseInfo.length; i++) {
    const current = clauseInfo[i]
    if (current.chosen.length || current.details.spans.length || !isOmittedCurrentCorrection(current.analysis.text, current.analysis)) continue
    const candidates = new Map()
    for (let j = 0; j < i; j++) {
      const prior = clauseInfo[j]
      if (prior.analysis.uncertain || prior.analysis.polarity === 0) continue
      for (const span of prior.chosen) candidates.set(span.id, span)
    }
    if (candidates.size === 1 && !current.analysis.uncertain) {
      const target = [...candidates.values()][0]
      correctionLinks.set(i, target)
      for (let j = 0; j < i; j++) {
        const prior = clauseInfo[j]
        if (prior.analysis.polarity === 0 || prior.analysis.uncertain) continue
        const currentSign = current.analysis.polarity || (current.analysis.negative ? -1 : (current.analysis.positive ? 1 : 0))
        if (currentSign && prior.analysis.polarity === currentSign) continue
        if (prior.chosen.some((span) => span.id === target.id)) {
          let set = obsoletePrior.get(j)
          if (!set) { set = new Set(); obsoletePrior.set(j, set) }
          set.add(target.id)
        }
      }
    } else if (candidates.size > 0) {
      // An uncertain current change (for example, "可能不喜欢了") and an
      // ambiguous multi-object change both stay conservative: prior positive
      // evidence is kept as source text but cannot help form a preference.
      const targetIds = new Set(candidates.keys())
      for (let j = 0; j < i; j++) {
        const prior = clauseInfo[j]
        if (prior.analysis.polarity === 0 || prior.analysis.uncertain) continue
        const currentSign = current.analysis.polarity || (current.analysis.negative ? -1 : (current.analysis.positive ? 1 : 0))
        if (currentSign && prior.analysis.polarity === currentSign) continue
        const ids = prior.chosen.filter((span) => targetIds.has(span.id)).map((span) => span.id)
        if (!ids.length) continue
        let set = conservativePrior.get(j)
        if (!set) { set = new Set(); conservativePrior.set(j, set) }
        for (const id of ids) set.add(id)
      }
    }
  }
  // An explicit object in the current clause ("现在喜欢咖啡了") is also a
  // correction when an earlier clause in the same observation carried the
  // opposite stance.  Mark only that opposite prior membership obsolete;
  // same-sign corroboration remains valid.
  for (let i = 0; i < clauseInfo.length; i++) {
    const current = clauseInfo[i]
    const a = current.analysis
    if (!current.chosen.length || a.uncertain || a.polarity === 0 || !CURRENT_CHANGE_RE.test(a.text)) continue
    for (let j = 0; j < i; j++) {
      const prior = clauseInfo[j]
      if (prior.analysis.uncertain || prior.analysis.polarity === 0 || prior.analysis.polarity === a.polarity) continue
      for (const span of current.chosen) {
        if (!prior.chosen.some((p) => p.id === span.id)) continue
        let set = obsoletePrior.get(j)
        if (!set) { set = new Set(); obsoletePrior.set(j, set) }
        set.add(span.id)
      }
    }
  }
  const memberships = new Map()
  const add = (span, analysis, flags = {}) => {
    let m = memberships.get(span.id)
    if (!m) {
      m = { conceptId: span.id, label: span.label, relation: span.relation || null, signs: new Set(), surfaces: new Set(), uncertain: false, currentCorrection: false }
      memberships.set(span.id, m)
    }
    if (analysis.uncertain) m.uncertain = true
    if (flags.currentCorrection === true) m.currentCorrection = true
    if (!analysis.uncertain && analysis.polarity > 0) m.signs.add(1)
    else if (!analysis.uncertain && analysis.polarity < 0) m.signs.add(-1)
    m.surfaces.add(span.surface)
  }
  const attitudeClauses = clauseInfo.filter((row) => row.analysis.cues.some((c) => c.sign !== 0) || row.analysis.uncertain)
  if (attitudeClauses.length) {
    for (let i = 0; i < clauseInfo.length; i++) {
      const row = clauseInfo[i]
      const a = row.analysis
      if (!a.cues.some((c) => c.sign !== 0) && !a.uncertain) continue
      const obsolete = obsoletePrior.get(i)
      const conservative = conservativePrior.get(i)
      for (const span of row.chosen) {
        if (obsolete && obsolete.has(span.id) && a.polarity !== 0) continue
        if (conservative && conservative.has(span.id) && a.polarity > 0) {
          add(span, { ...a, polarity: 0, uncertain: true })
          continue
        }
        const linked = correctionLinks.get(i)
        if (linked && linked.id === span.id && a.polarity > 0) continue
        add(span, a, { currentCorrection: !a.uncertain && a.polarity !== 0 && CURRENT_CHANGE_RE.test(a.text) })
      }
      const linked = correctionLinks.get(i)
      if (linked) add(linked, { ...a, polarity: a.polarity, uncertain: false }, { currentCorrection: true })
    }
  } else {
    for (const span of rawDetails.spans.filter((s) => !s.relation)) {
      add(span, { polarity: 0, uncertain: false })
    }
  }
  const out = []
  for (const m of memberships.values()) {
    const signs = [...m.signs]
    const uncertain = m.uncertain || signs.length > 1
    let polarity = 0
    if (!uncertain && signs.length === 1) polarity = signs[0]
    out.push({
      conceptId: m.conceptId,
      label: m.label,
      relation: m.relation || null,
      polarity,
      uncertain,
      currentCorrection: m.currentCorrection === true,
      cues: [...m.surfaces].slice(0, 6)
    })
  }
  out.push(...relationshipRecords(raw))
  out.sort((a, b) => a.conceptId < b.conceptId ? -1 : a.conceptId > b.conceptId ? 1 : 0)
  return { memberships: out, rawConceptIds: rawDetails.concepts.map((c) => c.id) }
}

function validItems (ws, roleId, memory, now) {
  try {
    if (!ws || !roleId) return []
    const source = require('../profile/impressionSource')
    const file = path.join(ws, 'pc', 'impression.md')
    const binding = source.scope(roleId, ws)
    const raw = source.readRaw(file)
    if (raw == null) return []
    const parsed = source.document(raw, binding)
    const state = memory && typeof memory.profileState === 'function' ? memory.profileState(roleId, ws) : null
    if (!state || state.ok !== true) return []
    const revoked = new Set()
    for (const op of state.operations || []) {
      // Match memory.profileEvents: an aborted (rolled-back) operation has no revocation effect.
      if (!op || op.state === 'aborted' || !op.plan) continue
      for (const s of op.plan.removedSources || []) {
        if (s && s.id) revoked.add(s.id)
      }
    }
    const out = []
    for (const it of parsed.items) {
      if (!it || !it.text || !it.source) continue
      if (!source.validSource(it.source, binding, it.text)) continue
      if (revoked.has(it.source.id)) continue
      // Schema 1 sources are legacy history: readable, never explicit. Schema 2
      // carries host-granted evidence. Temporary rows exist only inside their
      // absolute validity window, evaluated afresh on every read (no cache).
      let kind = 'legacy', observedAt = 0, expiresAt = 0
      if (it.source.schema === 2) {
        kind = it.source.evidence.kind
        observedAt = it.source.evidence.observedAt
        if (kind === 'temporary') {
          expiresAt = it.source.evidence.expiresAt
          if (!(expiresAt > now)) continue
        }
      }
      out.push({ date: String(it.date || ''), text: String(it.text || '').slice(0, 120), id: it.source.id, kind, observedAt,
        ...(kind === 'temporary' ? { expiresAt } : {}) })
    }
    return out.slice(-MAX_ITEMS)
  } catch { return [] }
}

function compareCanonical (a, b) {
  const x = String(a || '')
  const y = String(b || '')
  return x < y ? -1 : x > y ? 1 : 0
}

function compareRows (a, b) {
  return compareCanonical(a.date, b.date) || compareCanonical(a.text, b.text) || compareCanonical(a.id, b.id)
}

function compareObserved (a, b) {
  if (Number.isFinite(a.observedAt) && Number.isFinite(b.observedAt)) return a.observedAt - b.observedAt || compareRows(a, b)
  return compareRows(a, b)
}

function strictlyNewer (a, b) {
  if (Number.isFinite(a.observedAt) || Number.isFinite(b.observedAt)) {
    if (!(Number.isFinite(a.observedAt) && Number.isFinite(b.observedAt))) return false
    return a.observedAt > b.observedAt
  }
  return !!(a.date && b.date && a.date > b.date)
}

function distinctSigns (rows) {
  const signs = new Set(rows.filter((r) => !r.uncertain && r.polarity !== 0).map((r) => r.polarity))
  if (rows.some((r) => r.uncertain) || signs.size > 1) return { polarity: 0, uncertain: rows.some((r) => r.uncertain) || signs.size > 1 }
  return { polarity: signs.size === 1 ? [...signs][0] : 0, uncertain: false }
}

function summarize (group, allItems, now) {
  const rawRows = group.items.map((r) => ({ ...r, kind: r.kind || 'explicit' }))
  // Stable evidence is explicit only. F01's current-correction/superseded
  // handling applies within explicit rows; inference and temporary rows can
  // never supersede, cancel or pad explicit observations.
  const explicitRows = rawRows.filter((r) => r.kind === 'explicit').sort(compareObserved)
  for (const r of explicitRows) r.fresh = explicitIsFresh(r, now)
  for (const correction of explicitRows) {
    if (!correction.fresh || correction.uncertain || !['repaired', 'unresolved'].includes(correction.relationStatus)) continue
    for (const prior of explicitRows) {
      if (strictlyNewer(correction, prior) && prior.relationKey === correction.relationKey && !prior.uncertain &&
        ['repaired', 'unresolved'].includes(prior.relationStatus) && prior.relationStatus !== correction.relationStatus) prior.superseded = true
    }
  }
  for (let i = 0; i < explicitRows.length; i++) {
    const correction = explicitRows[i]
    if (!correction.currentCorrection || correction.uncertain || correction.polarity === 0) continue
    // Direct cluster fixtures from the pre-timestamp contract keep their
    // conservative behavior for a bare "现在喜欢 X" row. Persisted schema-2
    // rows carry observedAt and may supersede an opposite row across dates;
    // an inline "以前…现在…" sentence is unambiguous even without a clock.
    if (correction.observedAt === undefined && !/(?:以前|原来|曾经|过去)/u.test(correction.text) &&
      !explicitRows.slice(0, i).some((prior) => prior.date && correction.date && prior.date !== correction.date)) continue
    // A stale correction is auxiliary history, not a live veto over fresh evidence.
    if (!correction.fresh) continue
    for (let j = 0; j < i; j++) {
      const prior = explicitRows[j]
      if (strictlyNewer(correction, prior) && prior.polarity !== 0 && prior.polarity !== correction.polarity && !prior.uncertain) prior.superseded = true
    }
  }
  const tempRows = rawRows.filter((r) => r.kind === 'temporary' && r.expiresAt > now).sort(compareRows)
  const inferredRows = rawRows.filter((r) => r.kind === 'inferred').sort(compareRows)
  const legacyRows = rawRows.filter((r) => r.kind === 'legacy').sort(compareRows)
  const activeFresh = explicitRows.filter((r) => r.fresh && !r.superseded)
  const activeStale = explicitRows.filter((r) => !r.fresh && !r.superseded)
  const pos = activeFresh.filter((r) => r.polarity > 0).length
  const neg = activeFresh.filter((r) => r.polarity < 0).length
  const uncertainRows = activeFresh.filter((r) => r.uncertain).length
  const currentRows = activeFresh.filter((r) => r.currentCorrection === true && !r.uncertain && r.polarity !== 0)
  const distinct = new Set(activeFresh.map((r) => r.id)).size
  const stalePos = activeStale.filter((r) => r.polarity > 0).length
  const staleNeg = activeStale.filter((r) => r.polarity < 0).length
  const staleUncertainRows = activeStale.filter((r) => r.uncertain).length
  const staleDistinct = new Set(activeStale.map((r) => r.id)).size
  const activeSigns = new Set(activeFresh.filter((r) => !r.uncertain && r.polarity !== 0).map((r) => r.polarity))
  const hasSuperseded = explicitRows.some((r) => r.superseded === true)
  const isCurrent = currentRows.length > 0 && hasSuperseded && uncertainRows === 0 && activeSigns.size === 1
  let explicitState = null
  if (activeFresh.length) {
    explicitState = 'tentative'
    if (isCurrent) explicitState = 'current'
    else if (pos > 0 && neg > 0) explicitState = 'conflict'
    else if (uncertainRows > 0) explicitState = 'tentative'
    else if (distinct >= 2 && (pos > 0 || neg > 0)) explicitState = 'formed'
    else if (distinct >= 2) explicitState = 'formed'
  } else if (activeStale.length) {
    explicitState = 'stale'
  }
  let state = explicitState
  if (!state) {
    if (tempRows.length) state = 'temporary'
    else if (inferredRows.length) state = 'speculative'
    else if (legacyRows.length) state = 'legacy'
  }
  if (!state) return null
  const activeRows = explicitState === 'stale' ? activeStale : explicitState ? activeFresh : (state === 'temporary' ? tempRows : state === 'speculative' ? inferredRows : legacyRows)
  const latest = explicitState && isCurrent ? currentRows[currentRows.length - 1] : activeRows[activeRows.length - 1]
  const first = activeRows[0]
  const otherSigns = explicitState ? null : distinctSigns(activeRows)
  const allRows = explicitRows.concat(tempRows, inferredRows, legacyRows).sort(compareRows)
  const relationStates = new Set(activeFresh.filter((r) => !r.uncertain && r.relationStatus).map((r) => r.relationStatus))
  let relationStatus = null
  if (activeFresh.some((r) => r.relation)) {
    relationStatus = uncertainRows ? 'uncertain' : relationStates.has('repaired') && relationStates.has('unresolved') ? 'conflict'
      : relationStates.has('unresolved') ? 'unresolved' : relationStates.has('repaired') ? 'repaired'
        : relationStates.has('agreed') ? 'agreed' : relationStates.has('boundary') ? 'boundary'
          : relationStates.has('pending') ? 'pending' : explicitState === 'formed' ? 'formed' : 'tentative'
  }
  const concepts = (group.concepts || []).map((c) => c.label)
  const conceptIds = (group.concepts || []).map((c) => c.id)
  const cues = []
  for (const r of activeRows) for (const c of (r.localCues || topicCues(r.text))) if (!cues.includes(c) && cues.length < 6) cues.push(c)
  for (const label of concepts) if (!cues.includes(label) && cues.length < 6) cues.push(label)
  return {
    state,
    count: state === 'stale' ? activeStale.length : explicitState ? activeFresh.length : activeRows.length,
    distinct: explicitState === 'stale' ? staleDistinct : explicitState ? distinct : new Set(activeRows.map((r) => r.id)).size,
    staleCount: activeStale.length,
    uncertain: explicitState ? (explicitState === 'stale' ? staleUncertainRows > 0 : uncertainRows > 0) : otherSigns.uncertain,
    polarity: explicitState
        ? (isCurrent ? currentRows[currentRows.length - 1].polarity
        : explicitState === 'stale'
          ? (staleUncertainRows > 0 ? 0 : (stalePos > 0 && staleNeg === 0 ? 1 : (staleNeg > 0 && stalePos === 0 ? -1 : 0)))
          : (uncertainRows > 0 ? 0 : (pos > 0 && neg === 0 ? 1 : (neg > 0 && pos === 0 ? -1 : 0))))
      : otherSigns.polarity,
    firstDate: first.date,
    lastDate: latest.date,
    text: latest.text,
    // Stable counts cover fresh explicit rows only; stale rows are auxiliary.
    counts: { explicit: activeFresh.length, temporary: tempRows.length, inferred: inferredRows.length, legacy: legacyRows.length },
    rows: allRows.map((r) => ({ date: r.date, text: r.text, polarity: r.polarity, uncertain: !!r.uncertain, superseded: r.superseded === true, kind: r.kind, relation: r.relation || null,
      relationStatus: r.relationStatus || null, relationKey: r.relationKey || null,
      ...(r.kind === 'explicit' ? { stale: r.fresh !== true } : {}),
      ...(r.kind === 'temporary' ? { expiresAt: r.expiresAt } : {}) })),
    cues,
    concepts,
    conceptIds,
    relationStatus,
    relationKinds: [...new Set((group.concepts || []).map((c) => c.relation).filter(Boolean))].sort()
  }
}

function pad2 (n) { return String(n).padStart(2, '0') }
function formatExpiry (ms, now) {
  const d = new Date(ms), n = new Date(now)
  const clock = pad2(d.getHours()) + ':' + pad2(d.getMinutes())
  return (d.getFullYear() === n.getFullYear() && d.getMonth() === n.getMonth() && d.getDate() === n.getDate()) ? clock : (pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()) + ' ' + clock)
}

function formatAuxRows (rows) {
  const texts = []
  for (const r of rows) if (!texts.includes(r.text)) texts.push(r.text)
  return texts.join(' / ').slice(0, 72)
}

function formatTheme (theme, now) {
  const freshRows = theme.rows.filter((r) => r.kind === 'explicit' && !r.superseded && r.stale === false)
  const staleRows = theme.rows.filter((r) => r.kind === 'explicit' && r.stale === true && !r.superseded)
  const activeRows = theme.state === 'stale' ? staleRows : freshRows
  const range = theme.firstDate === theme.lastDate ? theme.firstDate : (theme.firstDate + '~' + theme.lastDate)
  if (theme.state === 'temporary') {
    const temps = theme.rows.filter((r) => r.kind === 'temporary')
    const until = formatExpiry(Math.min(...temps.map((r) => r.expiresAt)), now)
    return '- [短期状态·别当长期] ' + formatAuxRows(temps) + '（有效至 ' + until + '，临时）'
  }
  if (theme.state === 'speculative') {
    return '- [只是推测·未核实] ' + formatAuxRows(theme.rows.filter((r) => r.kind === 'inferred')) + '（' + theme.lastDate + '）'
  }
  if (theme.state === 'legacy') {
    return '- [旧记录·未核实] ' + formatAuxRows(theme.rows.filter((r) => r.kind === 'legacy')) + '（' + theme.lastDate + '）'
  }
  const relationLabels = { communication: '交流习惯', boundary: '相处边界', commitment: '共同默契与承诺', repair: '分歧与修复' }
  const relationLabel = (theme.relationKinds || []).map((x) => relationLabels[x] || x).join('、')
  const relationStatusLabels = { unresolved: '未解决分歧', repaired: '修复陈述', pending: '状态未明', agreed: '约定陈述', boundary: '边界陈述', uncertain: '待核实关系状态', conflict: '关系状态相反' }
  const relationStatusLabel = relationStatusLabels[theme.relationStatus] || ''
  const relationConfidence = theme.uncertain ? '待核实' : theme.state === 'formed' ? '多次一致' : '仅一次·别当定论'
  const relationTag = relationLabel ? ('关系·' + relationLabel + (relationStatusLabel ? '·' + relationStatusLabel : '') + '·' + relationConfidence) : ''
  let primary = ''
  if (theme.state === 'stale') {
    primary = '- [待复验·有限参考] ' + formatAuxRows(staleRows) + '（' + range + '）'
  } else if (theme.state === 'current') {
    const evidence = []
    for (const r of activeRows) if (!evidence.includes(r.text)) evidence.push(r.text)
    primary = '- [' + (relationTag ? relationTag + '·当前' : '当前·' + (theme.polarity > 0 ? '喜欢' : '不喜欢')) + '] ' + evidence.join(' / ').slice(0, 72) + '（' + range + '）'
  } else if (theme.state === 'conflict') primary = '- [' + (relationTag ? relationTag : '待确认·相反') + '] ' + activeRows.map((r) => '「' + r.text.slice(0, 60) + '」').slice(-2).join(' / ') + '（' + range + '）'
  else if (theme.state === 'formed') {
    const evidence = []
    for (const r of activeRows) if (!evidence.includes(r.text)) evidence.push(r.text)
    primary = '- [' + (relationTag ? relationTag : '已形成·' + theme.count + '次') + '] ' + evidence.join(' / ').slice(0, 72) + '（' + range + '）'
  } else if (theme.uncertain) primary = '- [' + (relationTag || '待核实·别当定论') + '] ' + theme.text.slice(0, 76) + '（' + theme.lastDate + '）'
  else primary = '- [' + (relationTag || '仅一次·别当定论') + '] ' + theme.text.slice(0, 76) + '（' + theme.lastDate + '）'
  // Stable explicit evidence stays primary; other evidence kinds are shown
  // separately and never inflate the stable count.
  const aux = []
  const temps = theme.rows.filter((r) => r.kind === 'temporary')
  const inferred = theme.rows.filter((r) => r.kind === 'inferred')
  const legacy = theme.rows.filter((r) => r.kind === 'legacy')
  const stale = theme.rows.filter((r) => r.kind === 'explicit' && r.stale === true && !r.superseded)
  if (temps.length) {
    const until = formatExpiry(Math.min(...temps.map((r) => r.expiresAt)), now)
    aux.push('- [短期状态·别当长期] ' + formatAuxRows(temps) + '（有效至 ' + until + '，临时）')
  }
  if (stale.length && theme.state !== 'stale') {
    const staleRange = stale[0].date === stale[stale.length - 1].date ? stale[0].date : (stale[0].date + '~' + stale[stale.length - 1].date)
    aux.push('- [待复验·有限参考] ' + formatAuxRows(stale) + '（' + staleRange + '）')
  }
  if (inferred.length) aux.push('- [只是推测·未核实] ' + formatAuxRows(inferred) + '（' + theme.lastDate + '）')
  if (legacy.length) aux.push('- [旧记录·未核实] ' + formatAuxRows(legacy) + '（' + theme.lastDate + '）')
  return [primary, ...aux].join('\n')
}

// Stable projection (formed/tentative) and the reminder precedence are separate
// questions. An active same-theme temporary row raises the *reminder* state to
// temporary, while current/conflict keep their higher precedence and the
// theme's data/display stay based on explicit evidence only.
function reminderState (theme, now) {
  const state = theme && theme.state
  if (state === 'current' || state === 'conflict' || state === 'temporary') return state
  if (state === 'formed' || state === 'tentative' || state === 'stale') {
    const activeTemporary = Array.isArray(theme.rows) && theme.rows.some((r) => r && r.kind === 'temporary' && Number.isFinite(r.expiresAt) && r.expiresAt > now)
    if (activeTemporary) return 'temporary'
  }
  return state
}

function relevantHint (themes, userText, now = Date.now()) {
  const q = String(userText || '')
  if (!q.trim()) return ''
  const qSignals = topicSignals(q)
  const qConceptIds = new Set(qSignals.concepts.map((c) => c.id))
  const qCues = qSignals.cues.concat([...bigrams(q)].slice(0, 12)).filter(Boolean)
  if (!qCues.length && !qConceptIds.size) return ''
  const scored = themes.map((t) => {
    // Concept themes match on their attributed local cues only; context words
    // elsewhere in the sentence must not make an unrelated query hit them.
    const hay = ((t.conceptIds && t.conceptIds.length) ? t.cues.join(' ') : (t.text + ' ' + t.cues.join(' '))).toLowerCase()
    const lexical = qCues.filter((c) => hay.includes(String(c).toLowerCase())).length
    const conceptual = (t.conceptIds || []).filter((id) => qConceptIds.has(id)).length * 4
    const hits = lexical + conceptual
    return { t, hits, state: reminderState(t, now) }
  }).filter((x) => x.hits > 0).sort((a, b) => {
    const rank = { current: 8, conflict: 7, temporary: 6, formed: 5, tentative: 4, stale: 3, speculative: 2, legacy: 1 }
    return (rank[b.state] - rank[a.state]) || (b.hits - a.hits)
  }).slice(0, 2)
  if (!scored.length) return ''
  const parts = []
  for (const { t, state } of scored) {
    if (parts.join('；').length >= HINT_LIMIT - 12) break
    const relationKinds = t.relationKinds || []
    if (t.relationStatus === 'uncertain' || t.relationStatus === 'conflict') parts.push('这条关系状态未定，先听他当前意思，不推断已经和好或形成约定')
    else if (t.relationStatus === 'unresolved') parts.push('有分歧未解决的陈述，收住冒失推进，先听他当前意思')
    else if (t.relationStatus === 'repaired') parts.push('有修复陈述，别把旧分歧当作仍未解决，也别补写亲密经历')
    else if (relationKinds.includes('commitment') && t.relationStatus === 'agreed') parts.push('有共同约定陈述，相关时自然顾及，不扩张承诺或硬套旧日期')
    else if (relationKinds.includes('commitment') || relationKinds.includes('repair')) parts.push('这条尚未说明约定或修复已发生，不据此装熟或催兑现')
    else if (relationKinds.includes('boundary') && t.relationStatus === 'boundary') parts.push('有边界陈述，先尊重分寸，不冒失推进，不固化成永久性格')
    else if (relationKinds.includes('communication') && (state === 'formed' || state === 'tentative')) parts.push('有交流习惯陈述，谨慎顾及他的分寸，当前话语优先')
    else if (state === 'current') parts.push('这条印象已明确改口，按当前状态理解，旧偏好仅作历史')
    else if (state === 'conflict') parts.push('关于这条他给过相反说法，先别当定论，自然确认一下')
    else if (state === 'temporary') parts.push('只当短期状态，别当成长期认识或定论')
    else if (state === 'formed') parts.push('可以自然顾及这条已经形成的观察（但允许他哪天改主意）')
    else if (state === 'stale') parts.push('这条印象已待复验，只作有限参考，按他此刻的说法理解')
    else if (state === 'speculative') parts.push('这只是你自己的推测、还没被明确证实，别当定论，也别专门提起')
    else if (state === 'legacy') parts.push('这只是旧档案里没核实的记录，别当定论，也别专门提起')
    else if (t.uncertain) parts.push('关于这条你还没把握，别当定论，也别专门提起')
    else parts.push('这只是你一次观察，别当定论，也别专门提起')
  }
  return ('【印象提醒】' + parts.join('；') + '。' + HINT_GROUNDING).slice(0, HINT_LIMIT)
}

/**
 * @param {object} opts { wsDir, roleId, userText, memory }
 * @returns {{ block: string, hint: string, themes: Array, count: number }}
 */
function build (opts = {}) {
  const ws = opts.wsDir || ''
  const roleId = opts.roleId || ''
  const now = Number.isFinite(opts.now) && opts.now > 0 ? opts.now : Date.now()
  const items = validItems(ws, roleId, opts.memory, now)
  if (!items.length) return { block: '', hint: '', themes: [], count: 0 }
  const themes = []
  for (const g of clusterGroups(items, now)) {
    if (themes.length >= MAX_THEMES) break
    themes.push(g)
  }
  if (!themes.length) return { block: '', hint: '', themes: [], count: items.length }
  const lines = themes.map((t) => formatTheme(t, now))
  let block = '【你对他已经形成的印象（来源可追溯，可被更正/撤回）】\n' +
    IMPRESSION_GUIDE + '\n' + lines.join('\n')
  if (block.length > BLOCK_LIMIT) block = block.slice(0, BLOCK_LIMIT - 1) + '…'
  return { block, hint: relevantHint(themes, opts.userText || '', now), themes, count: items.length }
}

function clusterGroups (items, now = Date.now()) {
  const entries = items.map((it) => {
    const analysis = analyzePolarity(it.text)
    return {
      ...it,
      kind: it.kind || 'explicit',
      grams: bigrams(it.text),
      polarity: analysis.polarity,
      uncertain: !!analysis.uncertain,
      attribution: attributeThemes(it.text)
    }
  })
  // Relationship dimensions require sealed explicit evidence; transient or
  // inferred rows may mention the same words but cannot form relationship state.
  for (const entry of entries) {
    if (entry.kind !== 'explicit') {
      entry.attribution.memberships = entry.attribution.memberships.filter((m) => !m.relation)
      entry.attribution.rawConceptIds = entry.attribution.memberships.map((m) => m.conceptId)
    }
  }

  // Each attributed concept is an independent evidence bucket. This preserves
  // every valid object of a multi-theme observation and makes membership
  // independent of which observation was inserted first.
  const byConcept = new Map()
  for (const entry of entries) {
    for (const m of entry.attribution.memberships) {
      const bucketKey = m.relationKey || m.conceptId
      let g = byConcept.get(bucketKey)
      if (!g) {
        g = {
          conceptId: m.conceptId,
          concepts: [{ id: m.conceptId, label: m.label, relation: m.relation || null }],
          items: [],
          canonicalKey: 'concept:' + bucketKey
        }
        byConcept.set(bucketKey, g)
      }
      g.items.push({
        date: entry.date,
        text: entry.text,
        id: entry.id,
        kind: entry.kind,
        ...(entry.kind === 'explicit' && entry.observedAt !== undefined ? { observedAt: entry.observedAt } : {}),
        ...(entry.kind === 'temporary' ? { expiresAt: entry.expiresAt } : {}),
        polarity: m.polarity,
        uncertain: m.uncertain,
        currentCorrection: m.currentCorrection === true,
        relation: m.relation || null,
        relationStatus: m.relationStatus || null,
        relationKey: m.relationKey || null,
        localCues: m.cues
      })
    }
  }

  const rawThemes = [...byConcept.values()]

  // Unknown topics have no attributed concept; lexical fallback runs on a
  // canonical order, never on caller insertion order.
  const lexicalKey = (rows) => 'lex:' + rows.map((r) => [r.date, r.text, r.id].join('\u0001')).sort(compareCanonical).join('\u0002')
  const lexical = entries.filter((e) => !e.attribution.rawConceptIds.length).slice().sort(compareRows)
  const lexicalGroups = []
  for (const entry of lexical) {
    let best = null
    for (const g of lexicalGroups) {
      const ov = overlap(entry.grams, g.grams)
      // Unknown topics need >=2 distinctive shared bigrams + >=0.45 overlap.
      if (overlapCount(entry.grams, g.grams) >= 2 && ov >= 0.45 && (!best || ov > best.score)) best = { g, score: ov }
    }
    const row = {
      date: entry.date,
      text: entry.text,
      id: entry.id,
      kind: entry.kind,
      ...(entry.kind === 'explicit' && entry.observedAt !== undefined ? { observedAt: entry.observedAt } : {}),
      ...(entry.kind === 'temporary' ? { expiresAt: entry.expiresAt } : {}),
      polarity: entry.polarity,
      uncertain: entry.uncertain,
      localCues: topicCues(entry.text)
    }
    if (best) {
      best.g.items.push(row)
      for (const x of entry.grams) best.g.grams.add(x)
      best.g.canonicalKey = lexicalKey(best.g.items)
    } else {
      lexicalGroups.push({ conceptId: null, concepts: [], items: [row], grams: new Set(entry.grams), canonicalKey: lexicalKey([row]) })
    }
  }
  rawThemes.push(...lexicalGroups)
  rawThemes.sort((a, b) => compareCanonical(a.canonicalKey, b.canonicalKey))
  return rawThemes.map((g) => summarize(g, items, now)).filter(Boolean)
}

module.exports = { build, bigrams, polarityOf, analyzePolarity, splitClauses, attributeThemes, clusterGroups, validItems, topicCues, topicSignals, topicDetails, BLOCK_LIMIT, HINT_LIMIT, FRESH_WINDOW_MS }
