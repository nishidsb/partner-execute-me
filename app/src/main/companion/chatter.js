'use strict'
/**
 * AI 伴侣 · 自言自语通道（chatter，0.46.0 表达决策化）
 *
 * 她说的话有两种：
 *   say       说给你听 —— 期待回应，被无视会计入负反馈
 *   narration 自言自语 —— 不期待回应，被无视也不受伤
 *
 * 只有第二种能做出「活人感」。一个只在有话要说时才开口的存在，再聪明也是助手；
 * 会碎碎念「好热」「这个字看了三遍还是没看懂」的，才像有人在家。
 *
 * 0.46.0（用户 11-02 自言自语系统）：旧版 tick 到点必生成一句，是「定时播报」不是
 * 「表达」。现在改成一次**决策**：素材里加上「此刻在干什么」（前台窗口、自主活动
 * 纪要、独白状态），模型自己选——保持安静（正常且常见的选择）/ 随口嘀咕一句 /
 * 围绕感兴趣的东西连续说几句（独白，soliloquy.js 管状态）。沉默不占当日预算。
 *
 * 规则（写死，防止变成骚扰）：
 *   - 本地自由表达没有小时/每日次数门禁；旧次数仅供显式云端配额模式。
 *   - 本地使用 rhythm.askFree 的自然最小间隔，不读取预算/nextAt。
 *   - 用户睡眠声明/可信在场/专注/资源由宿主判定，不按钟点强制闭嘴。
 *   - 她太安静（quiet >= 0.6）时不念 —— 心情不好的人不会哼歌
 *   - 朗读（Fish Audio）：0.46.0 起默认开、低频——chatterVoiceOn × 概率
 *     chatterVoiceChance（默认 1）；遗留 chatterVoiceDailyMax 不再控制朗读。
 *   - 可基于真实材料自然开启一个话题；不连续催问、不提醒、不说教
 */
const llm = require('./llm')
const cadenceMod = require('./personaCadence')
const { sampleFreeGap } = require('./rhythm')
const voicesim = require('./voicesim')
const dayflow = require('./dayflow')   // 0.46.59 时间单源：nowBlockOf 与回复/自主活动共用一块
const senses = require('./senses')     // 0.60.1 感知边界：没摄像头=看不见他的脸/动作，别编造
const selfImage = require('./selfImage') // 0.61.0 自我形象：她知道自己的模样/姿态/身体动作词
// 0.46.18 自言自语的语言要求：主聊天链路的【语言要求】在 index.js buildSystem，
// 这条链路不经过它——不注入模型就默认中文嘀咕，TTS 忠实念中文（用户实测）。
const { monologueLangBlock } = require('../../shared/lang-req')

const MAX_PER_DAY = 5
const MIN_GAP = 1 * 60 * 1000      // 0.42.0：只作为「被节奏器挡下之后再等多久」的下限
const MAX_GAP = 15 * 60 * 1000     // 上限：再久也该醒来看一眼节奏器放行了没
const WAKE_HOUR = 9
const SLEEP_HOUR = 23
/** 一场独白最多几句（与 soliloquy.MAX_LINES 一致，这里只是提示词里告诉她） */
const MONO_MAX_LINES = 4

/** 0.45.14 今日上限可调：cfg.chatterDailyMax（默认 5）× 高频模式（chatterBoostOn，×3，封顶 60）。
 *  高频是试险开关：让她的「活人感」更密，也更容易腻——默认关。 */
function dailyMaxOf (cfg) {
  const base = Math.max(1, Number(cfg && cfg.chatterDailyMax) || MAX_PER_DAY)
  const boost = (cfg && cfg.chatterBoostOn) ? 3 : 1
  return Math.min(60, base * boost)
}

/** 0.46.0 朗读参数（默认开、低频）。全部走 cfg，不硬编码进逻辑。 */
function voiceCfgOf (cfg) {
  // 0.46.11 默认必出声（用户：自言自语就该听得见，用轻声小音量才像嘀咕）；
  // 想要低频的老行为可以显式配 chatterVoiceChance=0.3
  const rawChance = cfg ? cfg.chatterVoiceChance : undefined
  const chance = rawChance == null ? 1 : Math.min(1, Math.max(0, Number(rawChance) || 0))
  return {
    on: !(cfg && cfg.chatterVoiceOn === false),
    chance,
    // Legacy chatterVoiceDailyMax is retained in user config for history only.
    // A narration's eligibility is not a per-day voice quota.
    unlimited: true
  }
}

/** 开场白按「多久没跟主人说话」分两副面孔（0.45.44）：
 *  刚聊完（<1h）还念「你现在一个人待着」就是睁眼说瞎话——用户实锤的那句
 *  「敲那么久键盘，一句话也没落我这边」，两分钟前你们还在聊备考。 */
const FRAME_ALONE = '你现在一个人待着，随口说一句话。'
/** 0.64.2 他到场但没说话 ≠ 一个人待着——11-14 实锤：他在场沉默 1 小时，frame 仍说
 *  「你现在一个人待着」，她只能编「久しぶりね」「画面の隅に縮こまってた」这类没发生的
 *  场景（主人：「极其突兀地告诉我这个角色是假的一样」）。frame 三副面孔按 presence 分。 */
const FRAME_NEARBY = '最近有本机交互证据；这不证明他此前离开过，也不证明他一直在听。你可以低声说手头的事，不编造他的行动或离开、返回经历。'
const FRAME_SESSION = '你们最近有过桌面互动；他此刻是否还在屏幕旁没有新证据。可以分享自己的事，但不要假定他正在看或等待回应。'
const FRAME_AFTER = '你们最近聊过天（带时间的历史在下面）。可以顺着话题自然联想；这不证明他现在在做什么，不需要等待回应。'
/** 0.46.0 决策提示词：先决定说不说，再决定说几句。「保持安静」必须是个正常选项。 */
const DECIDE_BODY = [
  '先判断：此刻有没有值得嘀咕的？多数时候可以沉默——输出一行 [沉默] 就好，这完全正常。',
  '有的话，输出 1~4 行，每行一句 10~25 个字，不要换行出句：',
  '- 只写 1 行：随口一句，说完就过。',
  '- 写 2~4 行：你在对着同一件事琢磨下去——观察、疑惑、猜测、修正，前后要连贯，像真的在想，不是同一句话换个说法。',
  '内容只能是你此刻的：你看到或听到的东西、一个没头没尾的念头、对他的一点观察、你刚做的一件小事、手头正摸到的东西。',
  '也可以是自己的心思：想要什么、有点烦、在等什么、忽然想起谁说过的一句话、没来由地想找人说句话。' +
    '真人独处时一大半的碎话是这种，不是描述眼前的物件——别每句都写成「看见了什么 + 一点感慨」，那是旁白，不是说话。',
  '硬性规则：',
  '1. 可以自然开启一个相关话题：从真实记忆、自己的作品或未完话头出发，最多轻轻问一个相关问题。不连续催问，不提醒他做事，不问累不累，不说教、不总结。沉默同样正常。',
  '2. 你是屏幕里的存在，没有会累的身体：绝不说自己肩膀酸、脖子僵、腰疼、眼睛花、手冷这类身体不适，也不许引用以前说过的身体状态。',
  '3. 不要用「自言自语」的方式开头，不要加括号说明，不要说「我在想」——直接把话说出来。',
  '4. 允许没意义、允许半句话、允许小心眼。这本来就是废话。',
  '5. 只输出 [沉默] 或那几行字，不要任何解释。',
  '6. 相对时间词必须换算：记忆和聊天记录里说的「今天/明天/昨天/今晚」都以**那句话记录的日期**为基准换算成绝对日期，再对照【当前时间】决定怎么说——他 11-05 说「明天开始学习」，到了 11-06 那个「明天」就是今天，绝不能照抄原词（11-06 实锤：他把学习定在今天，我嘴上还挂「明日から」）。',
  '7. 下面的【共同经历的回响】是你们之间真实的旧线头：接得上话头就顺口捞一件提半句（像想起什么似的），接不上就完全别提——绝不硬提，也不许一次全倒出来。',
  '8. 绝不编造没发生的事：不知道他在不在、他去没去过哪里，就绝不说「回来了」「好久不见」「你刚才不在」「你去忙了」——系统给你的开场白里写了他现在的真实状态，照那个说；他没做的事不许断言，你没做过的动作不许说自己做了（「画面の隅に蹲了很久」这种没发生过的一样不许编）。',
  '9. 具体的时长数字（几小时/几分钟/几天）只能来自【真实的时间锚】给的事实。你念头池里、以前咽回去的话里出现的时长数字可能是当初编错的（11-14 实锤：「隔って二時間」四轮生成里漂成「六時間」，全程没有任何事实来源），不许继承，也不许把同一句换个数字再说一遍——拿不准就模糊带过（「好一阵子」「好久」）。'
].join('\n')
const LINES = FRAME_ALONE + '\n' + DECIDE_BODY
/** 0.58.2 免预算模式追加的口吻：更随意，不必每句都有内容（本地模型在线时才用得上）。
 *  不加这段时她的输出是「观察 + 一点感慨」的完整句；人随口说话是「嗯…」「哦」这种半截。 */
const FREE_BODY = [
  '【此刻更随意】没人要求你每句都有内容：',
  '- 可以说半句、说一个语气词（嗯…/哦/唔）、一声轻叹、一句没头没尾的抱怨、半截笑。',
  '- 刚说完一句也可以马上再接一句，像话赶话；也可以只是应一声他刚才那句话的尾巴。',
  '- 不必每次都评论眼前的东西，也不必收尾——说完就停，剩下的留在空气里。'
].join('\n')
/** 10 分钟内跟主人说过话就不自言自语（中间状态下说话也轮不到碎碎念） */
const JUST_TALKED_MS = 10 * 60 * 1000
/** 1 小时内的聊天算「刚聊过」，开场白换第二副面孔 */
const AFTER_CHAT_MS = 60 * 60 * 1000

/** 0.64.4 毫秒 → 人口语时长（纯函数可单测）：「距上次说话 85 分钟」这种真实锚， */
function humanSpanOf (ms) {
  const n = Number(ms) || 0
  if (n < 60000) return '不到一分钟'
  const m = Math.round(n / 60000)
  if (m < 60) return m + ' 分钟'
  const h = Math.round((m / 60) * 10) / 10
  if (h < 24) return '约 ' + h + ' 小时'
  return '约 ' + (Math.round((h / 24) * 10) / 10) + ' 天'
}

/** 0.64.4 真实时间锚（纯函数可单测）：她嘴里的时长数字必须有事实来源。
 *  11-14 实锤链：18:55「隔って二時間経っても、まだ終わらないな」→ 19:04 漂成
 *  「六時間」→ 19:16 说出口——提示词里没有任何真实的「过了多久」，模型在念头
 *  循环里情绪化夸张随手编数（二→六），被咽回的念头又喂回去放大，泄压放行时
 *  数字已离谱。修法=①注入真实锚（在场状态+距上次聊天时长）②硬规则 9 禁继承。 */
function timeAnchorOf (sinceTalkMs, presenceNow) {
  const here = String(presenceNow || 'unknown') === 'here'
  const session = String(presenceNow || 'unknown') === 'session'
  return '【真实的时间锚（这是系统核实的全部真实时长，其他任何时长数字都没有事实来源）】' +
    (here ? '最近有本机交互证据；不能据此推断此前离开或一直在场。' : session ? '近期有过桌面互动；没有证据证明他现在仍在屏幕旁。' : '他现在的位置未确认；设备状态不证明离座或返回。') +
    (Number.isFinite(sinceTalkMs)
      ? '距你们上次说话已经过了 ' + humanSpanOf(sinceTalkMs) + '。'
      : '你们还没说过话。') +
    '要提「隔了多久/过了多久」只能用上面的数字；不合适就模糊带过（「好一阵子」），绝不发明数字。'
}

/** 0.65.1 指令回声检测（纯函数可单测）：本地小模型（qwen3.5:4b）会把提示词里的
 * 长度/格式约束原样抄成台词（11-14 21:18 实锤她嘀咕「对自己说的话。最多25个字符。」
 * ——DECIDE_BODY 的「每行一句 10~25 个字」被复述）。嘀咕链没有用户请求语境，
 * 出现这类元话语几乎必然是回声，不是她想说的内容 → 丢行（全丢=这轮沉默，完全正常）。
 * 只在嘀咕/自语链用；主聊天链有用户请求语境（他会让她「写个25字简介」），绝不能挂。 */
const ECHO_RE = /个?字符|字以内|每行一句|不要换行|换行出句|只输出|不要任何解释|不要解释|\[沉默\]|\d+\s*[~～到－-]\s*\d+\s*个?字/
function echoesInstruction (s) { return ECHO_RE.test(String(s || '')) }

/** 0.46.0 决策结果解析（纯函数，可单测）：[沉默]/[独白完]/每行一句（≤4） */function parseDecision (raw, soliloquy) {
  const text = String(raw || '').trim().replace(/[［］]/g, c => c === '［' ? '[' : ']')
  if (!text || /^\[沉默\]$/.test(text)) return { silent: true, lines: [], dropped: [] }
  // 独白收尾标记：说通了 → 关掉独白，这轮不再出声
  if (/^\[独白完\]$/.test(text)) {
    if (soliloquy) { try { soliloquy.close('done') } catch { } }
    return { silent: true, lines: [], dropped: [] }
  }
  // 每行一句，最多 4 句；剥掉可能的序号/引号；0.64.6 省略号硬闸（嘀咕是「……」重灾区）
  const speechMod = (() => { try { return require('../../shared/speech') } catch { return null } })()
  const dropped = []
  const lines = text.split(/\n+/)
    .map((s) => s.replace(/^\s*(?:[-*·]|\d+[.、)])?\s*/, '').replace(/^["「『]|["」』]$/g, '').trim())
    .map((s) => speechMod ? speechMod.stripEllipsis(s) : s)
    .filter((s) => s && !/^\[(沉默|独白完)\]$/.test(s))
    .filter((s) => { if (echoesInstruction(s)) { dropped.push(s); return false } return true })
    .slice(0, MONO_MAX_LINES)
    .map((s) => s.slice(0, 60))
  if (!lines.length) return { silent: true, lines: [], dropped }
  return { silent: false, lines, dropped }
}

function createChatter (deps) {
  const log = deps.log || (() => { })
  const cfgGet = deps.cfgGet || (() => ({}))
  const state = deps.state || (() => ({}))
  const isBusy = deps.isBusy || (() => false)
  const now = deps.now || (() => Date.now())   // 0.62.0 时钟可注入（清醒时段闸用，测试定死）
  const rand = typeof deps.rand === 'function' ? deps.rand : Math.random
  // Timer injection keeps event-wakeup scheduling behavior deterministic in tests.
  // Resolve the ambient timer at call time. Test harnesses may install a
  // deterministic clock after constructing the chatter instance; capturing
  // the global function here made the first tick escape that harness.
  const setScheduleTimer = typeof deps.setTimeout === 'function' ? deps.setTimeout : (...args) => setTimeout(...args)
  const clearScheduleTimer = typeof deps.clearTimeout === 'function' ? deps.clearTimeout : (...args) => clearTimeout(...args)
  const say = deps.say // async (text, { speech }) => void，由宿主接到 pet_say
  const waitVoiceDone = deps.waitVoiceDone || (async () => true) // 0.46.77 等真播完（宿主接 petBridge.waitVoiceDone）
  const prepareSpeech = deps.prepareSpeech || (() => null)
  const cancelPreparedSpeech = deps.cancelPreparedSpeech || (() => {})
  const voiceOutcome = deps.voiceOutcome || (seq => {
    try { return require('../petBridge').voiceOutcome(seq) } catch { return {status:'unknown'} }
  })
  const yieldsConversation = deps.yieldsConversation || (() => false)
  const note = deps.note || (() => { })
  // 0.35.0：在场判定 / 共享上下文（记忆+最近聊天）/ 整体负反馈
  const presence = deps.presence || (() => 'here')
  const sharedBlock = deps.sharedBlock || (() => '')
  const userStateBlock = deps.userStateBlock || (() => '')
  const displeasure = deps.displeasure || (() => 0)
  const gapScale = deps.gapScale || ((d) => 1 + (Number(d) || 0) * 2.4)
  /* 0.87.0 D2：他明确说过「这类提醒少一点/多一点」→ 真的改间隔。
     只作用于「打扰面」，正常问答不受影响（任务书 E13 的边界）。 */
  const prefMult = deps.prefMult || (() => 1)
  // 0.42.0：开口权交给全局节奏器（与看屏搭话共用一份预算）
  const rhythm = deps.rhythm || null
  // 0.45.44：最近几次主动说过的话（防「配合ノート」式复读）；主人上次说话的时间在 state().lastTalkAt
  const recentVoices = deps.recentVoices || (() => '')
  // 0.46.0：连续独白状态机 + 此刻的活动素材（宿主注入，可为空）
  const soliloquy = deps.soliloquy || null
  const activity = deps.activity || (() => '')
  const topicMaterial = deps.topicMaterial || (() => '')
  const topicCurrent = (topic,traceId) => { try { return typeof deps.topicCurrent !== 'function' || deps.topicCurrent(topic,{traceId}) === true } catch { return false } }
  // A durable proactive preference should shape the choice to share when this
  // pass already has grounded material; it must not invent a topic or bypass gates.
  const proactivePreference = deps.proactivePreference || (() => ({ level: 'normal' }))
  const cadence = () => cadenceMod.resolve(deps.getCadence?.())
  function turningPoint () {
    try {
      const point = deps.turningPoint?.()
      return point?.id && point.at <= now() && point.expiresAt > now() ? point : null
    } catch { return null }
  }
  function proactiveFactor () {
    try {
      const pref = proactivePreference() || {}
      const level = String(pref.level || 'normal')
      if (level !== 'more' && level !== 'less') return 1
      const fallback = level === 'more' ? 0.6 : 2.5
      const value = Number(pref.mult)
      const raw = Number.isFinite(value) && value > 0 ? value : fallback
      return level === 'more'
        ? Math.max(0.4, Math.min(0.9, raw))
        : Math.max(1.1, Math.min(2.5, raw))
    } catch { return 1 }
  }
  // 0.46.50 被吞句变资产：咽回去的话不再无痕消失——① 落事件流（日记里就是
  // 「我本来想说但没说」）；② decide 时把最近的念头池递回去，她可以把憋着的
  // 念头换个说法漏出来。都不算「说过的话」（不进 recentVoices 镜子）。
  const noteSwallowed = deps.noteSwallowed || null
  // 0.46.74 学习模式闸：陪学=静音陪（studyAuto.js 的原话），嘀咕全停。
  // 11-08 实锤：他做资料分析的两小时里她每隔几分钟嘀咕一轮——学习场景
  // 检测没进（浏览器做题标题没有课程词），但只要学习会话真开着就必须闭嘴。
  const studyActive = deps.studyActive || (() => false)
  const swallowedRecent = deps.swallowedRecent || (() => [])
  // 0.46.51 情绪残余：被打断自主活动的扫兴残量（needs.deflated），影响语气
  const mood = deps.mood || null
  // 0.74.0 缝①（mood→行为）：原始 mood 数值（0~1，self.state 跨天残值）。
  // 上面的 mood() 是措辞块；这个数值管行为——低迷时自语节奏放慢、深低迷收着。
  const moodNum = deps.moodNum || null
  // 0.74.0 缝②（惦记实时层）：她此刻心里正惦记什么（进行中活动/牵挂/约定拼的块）。
  // 空串=此刻没有惦记。有了这段她自语才能「接着手头的事说」，而不是只会看屏幕感慨。
  const preocc = deps.preocc || null
  // 0.59.0 主动回忆：宿主偶尔（概率+节流在宿主侧）递来一段几天前的日记旧事；
  // 空串=这轮没有回忆（不进预算）。素材不是指令——接不上就当没想起。
  const recall = deps.recall || (() => '')
  // 0.62.1 时间流逝：距上次做事/写手记/说话的真实间隔（宿主算好递进来，空串不进预算）
  const flow = deps.flow || (() => '')
  // 0.56.5 心境：她此刻心里憋着什么（needs 三股压力 → urgeOf 一段话）。
  // 与 act 分工：act 是外面发生了什么，这段是她自己想要什么。缺了这段，
  // 她的自语就只剩「观察 + 感慨」的旁白体（11-11 一整晚四条全是这个句式）。
  const urge = deps.urge || (() => '')
  // 0.46.54 听觉：耳朵里此刻的声音特征（安静无事 → 空串，这整段不进预算）
  const hear = deps.hear || null
  // 0.48.0 声纹：最近一句验过的话「是谁在说」（没验过 → 空串，不进预算）
  const voice = deps.voice || (() => '')
  // 0.47.0 共同生活的回响：她手头的小项目等旧线头（空串=没有，整段不进预算）
  const echoHint = deps.echoHint || (() => '')
  // 0.47.1 到点的约定（原闹钟看情况通道）：供料给她自己判断；说出口由宿主收账
  const duePlan = deps.duePlan || (() => '')
  const consumeDuePlan = deps.consumeDuePlan || (() => { })
  /* 0.58.2 合流（主人 11-12 12:07「之前有个自动搭话的功能，那个也重做吧，需要调用本地
     模型去搭话，这样可以不设置每小时次数的，而且也能更随意一点」）：
       ① free() —— 用户选择本地自由模式；暂时离线也不切成付费云端或旧配额；
       ② chat() —— 这条线专用的模型调用（宿主接成本地专用，不上云）。
     本地调用不可用则保留原因、稍后再试；显式云端模式独立保留原预算。 */
  const freeMode = deps.free || (() => false)
  const chatLocal = deps.chat || null
  /* 0.90.0（DC 任务书 A/DC08）：场景键 + 角色暂离情境。
     sceneKey：此刻场景的指纹（暂离状态/活动进展/小屏场景拼成）——生成前后必须一致，
     变了就说明「她想说的那个时刻」已经过去了，失效结果整轮丢弃。
     awayBlock：她自己的暂离情境（非空 = 她不在桌前）——此刻屏幕观察/键鼠/桌面
     即时听感全部退出素材（她看不见），换成暂离叙事块。 */
  const sceneKey = deps.sceneKey || (() => '')
  const awayBlock = deps.awayBlock || (() => '')
  /* 0.92.0（PC06/PC09）：续接事件（有身份有界时效）——回来收尾就位时注入一块「你刚回来」，
     真说出口了消费（onResumeDelivered→consumeResume）、没说出去记失败（onResumeFailed→
     markResumeAttempt 进冷却，不反复补发）。事件身份对账在 roleAway 里。 */
  const resumeEvent = deps.resumeEvent || (() => null)
  const onResumeDelivered = deps.onResumeDelivered || (() => { })
  const onResumeFailed = deps.onResumeFailed || (() => { })
  const eligibility = deps.eligibility || (() => ({ ok: true }))
  const onDelivered = deps.onDelivered || (() => {})
  const audit = deps.audit || (() => {})
  const prepared = deps.prepared || (() => null)
  let traceSeq = 0
  const tracePrefix = require('node:crypto').randomUUID()
  let activeTrace = ''
  function event (phase, extra = {}) { try { audit({ phase, at: now(), source: 'chatter', traceId:activeTrace, ...extra }) } catch {} }

  let timer = null
  let dayKey = ''
  let count = 0
  let voiceDayKey = ''
  let voiceCount = 0
  let stopped = true
  let lifecycleEpoch = 0
  let pendingSpeechToken = null
  function discardPreparedSpeech () {
    const token = pendingSpeechToken
    pendingSpeechToken = null
    if (token) { try { cancelPreparedSpeech(token) } catch {} }
  }
  let lastSkip = ''
  let nextTickAt = 0, deciding = false, lastPoke = '', queuedPoke = null
  /* 0.58.3 模式账：本地模型是开机后才探到的（探测是异步的，start() 那一刻
     localLlm.pick() 往往还空着），所以开机横幅可能写着「云端 + 每小时配额」，
     实际几十秒后就该切成免预算。这里只在模式真的翻转时补一行，否则
     「到底是哪条线在说话」只能靠猜。 */
  let lastFreeSeen = null

  /* 0.58.3 决策超时闸（见 tick）：给一个 Promise 加死线，到点返回 { timedOut: true }。
     原 promise 不取消（没法取消；模型那边自己会超时），这里只是不让整条线跟着等。 */
  const DECIDE_TIMEOUT_MS = Number(deps.decideTimeoutMs) > 0 ? Number(deps.decideTimeoutMs) : 90 * 1000
  function withDeadline (p, ms) {
    let t = null
    const guard = new Promise((resolve) => {
      /* 不能 unref()：这枚定时器唯一的职责就是「把 await 拉回来」，主进程里
         一旦没有别的活儿，unref 掉的定时器永远不会触发——tick 就卡在这一行，
         比不加死线更糟（11-12 测试实锤）。调用方 settle 后 finally 会清掉它。 */
      t = setTimeout(() => resolve({ silent: true, lines: [], timedOut: true }), ms)
    })
    return Promise.race([p, guard]).finally(() => { if (t) clearTimeout(t) })
  }
  // 0.46.46 复读闸泄压阀：持续话题（盯同一块屏幕/同一件事）下，镜子把模型锚在
  // 同几个话题词上 → 生成的每句都跟最近说过的话撞车 → 连续几十分钟全被咽回去
  // （11-04 18:38~19:00 实锤：22 分钟 8 轮 24 句全吞、只漏 1 句；15/16/18 时
  // 每小时吞 27~30 句只放行 6~8 句）。连续咽回去够多就泄压放行一轮，但仍拦
  // 近似原句（score ≥ 0.5 的最像变体照吞），0.45.85「变着花样重复同一句」的
  // 防护保住底线。
  let swallowStreak = 0
  // 0.46.50 泄压放宽（用户 11-05「得到的负反馈还是有些保守了」）：真机 210 句/天被吞，
  // 5 句才泄压 + 0.5 分数线压得太死。阈值 5→3（持续话题下 ~2 分钟就能漏一轮），
  // 分数线 0.5→0.65（「话题相近但内容不同」的句子更容易活下来，最像的变体照吞）。
  const SWALLOW_ESCAPE = 3
  const SWALLOW_ESC_SCORE = 0.65
  // 0.47.2 一字不差复读的长期闸：复读硬闸只看最近 90 分钟（REPEAT_WINDOW_MS），
  // 同一个刺激物（挂机游戏界面、常驻窗口）一晚上出现十几次，窗口一过模型就会把
  // 几乎原句的话再说一遍——用户 11-08 实锤「一模一样的话不只看到一次两次」。
  // 24h 内跟她说过的任何一句几乎一字不差（Jaccard ≥ 0.85）的，无条件咽回去；
  // 泄压也不放——泄压放的是「话题相近但内容不同」的念头，一字不差永远不是活人该说的话。
  const VERBATIM_WINDOW_MS = 24 * 60 * 60 * 1000
  const VERBATIM_HIT = 0.85

  function todayKey () {
    const d = new Date(now())
    return d.getFullYear() + '-' + (d.getMonth() + 1) + '-' + d.getDate()
  }

  /** 下一次醒来的时间：跟着节奏器的下一个开口点走，但夹在 1~15 分钟之间 */
  function nextWait () {
    // 0.74.0 缝①：心情低迷（<0.3）自语节奏放慢 1.5 倍——真人心情差不是不说，是懒得冒话
    // （moodNum 缺失视为「无数据」，不算低迷——Number(null)=0 的坑）
    let moodFactor = 1
    try {
      const mv = moodNum ? moodNum() : null
      const m = mv == null ? NaN : Number(mv)
      if (Number.isFinite(m) && m < 0.3) moodFactor = 1.5
    } catch { }
    let ms = 4 * 60 * 1000
    let free = false
    try { free = !!freeMode() } catch { }
    let pref = 1
    try { pref = Number(prefMult()) || 1 } catch { }
    const factor = moodFactor * pref * (free && !deps.getCadence ? proactiveFactor() : 1)
    // The existing scheduler keeps spontaneous sharing, with more space when
    // there is no fresh real transition. A transition is never a gate bypass.
    const transitionScale = deps.turningPoint && !turningPoint() ? 1.35 : 1
    if (free) {
      if (deps.getCadence) return Math.min(MAX_GAP, Math.max(30_000,
        Math.round(sampleFreeGap(cfgGet(), rand, cadence()) * factor * transitionScale)))
      /* 0.58.2 免预算：没有预算可等，节奏按「人什么时候会再冒一句」来掷——
         多数 2.5~6.5 分钟一次，偶尔 45~90 秒接一句（像话赶话）。
         不设每小时次数，但也不均匀：均匀就是节拍器。 */
      const burst = rand() < 0.18
      ms = burst ? (45 + rand() * 45) * 1000 : (150 + rand() * 240) * 1000
      return Math.min(MAX_GAP, Math.max(30_000, Math.round(ms * factor)))
    }
    if (rhythm) {
      try {
        const st = rhythm.status()
        ms = st.nextInMs > 0 ? st.nextInMs + 15_000 : 2 * 60 * 1000
      } catch { }
    }
    return Math.min(MAX_GAP, Math.max(MIN_GAP, Math.round(ms * factor * transitionScale)))
  }

  function schedule (ms) {
    if (stopped) return
    if (timer) clearScheduleTimer(timer)
    nextTickAt = now() + (ms == null ? nextWait() : ms)
    timer = setScheduleTimer(tick, Math.max(0,nextTickAt-now()))
    if (timer.unref) timer.unref()
  }

  /** 朗读这次的句子出不出声：开关 × 概率；次数只统计，不限额。 */
  function wantVoice (cfg) {
    const v = voiceCfgOf(cfg)
    if (!v.on) return false
    const k = todayKey()
    if (k !== voiceDayKey) { voiceDayKey = k; voiceCount = 0 }
    if (Math.random() >= v.chance) return false
    return true
  }

  /** 0.46.0 一次决策：说不说、说几句。返回 { silent, lines }。 */
  async function decide (traceId = activeTrace) {
    if (deps.gameOn?.()) return { silent: true, lines: [], reason: 'game', traceId }
    /* 0.58.2 免预算模式走本地模型：此时云端的 apiBaseUrl/apiModel 在不在都不重要
       （主人的本地模型在线就够了），别拿云端配置当「能不能开口」的前提。 */
    let free = false
    try { free = !!freeMode() } catch { }
    const c = cfgGet() || {}
    const topic = topicMaterial() || ''
    const topicBlock = typeof topic === 'string' ? topic : String(topic.block || '')
    if(free&&!chatLocal){event('suppressed',{traceId,reason:'provider-unavailable'});return{silent:true,lines:[],reason:'provider-unavailable',traceId}}
    if (!free && (!c.apiBaseUrl || !c.apiModel)){event('suppressed',{traceId,reason:'provider-unavailable'});return { silent: true, lines: [],reason:'provider-unavailable',traceId }}
    let sinceTalk = Infinity
    try { sinceTalk = Math.max(0, now() - (Number(state().lastTalkAt) || 0)) } catch { }
    // 0.45.44 开场白按聊天新近度换面孔；0.64.2 再按真实在场分——chatter 本来就只在
    // presence=here 时才轮得到开口，所以「一个人待着」这副面孔几乎永远在撒谎
    //（11-14 实锤：他在场沉默 1 小时，她编「久しぶりね」）。
    let whereNow = 'here'
    try { whereNow = String(presence() || 'here') } catch { }
    const userTruth = String(userStateBlock() || '')
    const frame = userTruth.includes('睡眠声明仍有效') ? '他已说去睡，你独立做自己的事；这不是等待他回应的场景。' : (sinceTalk < AFTER_CHAT_MS ? FRAME_AFTER : (whereNow === 'here' ? FRAME_NEARBY : whereNow === 'session' ? FRAME_SESSION : '他的位置目前未确认。你可以继续自己的事，不编造他离开或回来。'))
    // 0.64.4 真实时间锚：给模型唯一合法的时长数字，堵住「二時間漂成六時間」的编数链路
    let anchor = ''
    try { anchor = timeAnchorOf(sinceTalk, whereNow) } catch { }
    let shared = ''
    /* 0.92.0（PC04）：素材按场景选源——先取她自己的暂离状态，再决定 sharedBlock
       用哪个场景组装。暂离期实时桌面观察从组装层退出，历史与叙事按时间保留。 */
    const awayLine = String((awayBlock && awayBlock()) || '')
    const awayNow = !!awayLine
    try { shared = String((sharedBlock && sharedBlock(awayNow ? 'away' : 'chat')) || '') } catch { } // 0.45.42：sharedBlock 内部已按优先级排序+4000 截断
    /* 0.90.0 DC08：记下「这一轮素材属于哪个场景」——生成回来时要核对场景没变 */
    const scene0 = String(sceneKey() || '')
    let voices = ''
    // 0.46.42 时间窗：镜子只放最近 90 分钟说过的话——旧台词挂「最近说过」
    // 会误导模型围着几小时前的话题打转，生成的新句又全被硬闸咽回去
    try { voices = String(recentVoices(8, voicesim.REPEAT_WINDOW_MS) || '') } catch { }
    let act = ''
    try { act = awayNow ? '' : String(activity() || '') } catch { } // 0.90.0：暂离期不喂屏幕观察
    // 0.92.0（PC06/PC09）：回来收尾的续接事件（非空 = 刚回来且还没续接过）。
    // 与暂离块互斥：一个在她走后，一个在她回来后。事件 ID 带进结果，
    // tick 侧按「真说出口了才消费」对账。
    let resumeEv = null
    try { resumeEv = resumeEvent() || null } catch { }
    const resumeLine = resumeEv ? String(resumeEv.block || '') : ''
    // 0.46.50 念头池：最近咽回去的话递回去——她每天有一多半的生成被复读闸吃掉，
    // 这些念头是「想说没说的话」，攒着可以漏。只取近 2 小时的（更早的进日记就好）。
    // 0.90.0 DC01：念头池喂回带场景过滤（宿主侧按场景键筛；sceneKey 已含暂离状态）——
    // 旧场景的念头不进当前输入；她不在桌前时，桌前场景的旧念头同样不该冒出来
    let swallowed = ''
    try { swallowed = (swallowedRecent(3, scene0) || []).join('\n') } catch { }
    // 0.46.51 情绪残余：有扫兴残量就带一句语气基调（自然消散，没有就不出声）
    let moodLine = ''
    try { moodLine = String((mood && mood()) || '') } catch { }
    // 0.56.5 心境：她心里憋着的那股劲（压力不够时是空串，平静不硬安心情）
    let urgeLine = ''
    try { urgeLine = String(urge() || '') } catch { }
    // 0.74.0 缝②惦记实时层：她此刻心里正惦记什么（进行中活动/牵挂/约定；空串=没有）
    let preoccLine = ''
    try { preoccLine = String((preocc && preocc()) || '') } catch { }
    // 0.46.54 听觉：耳朵里此刻的声音（安静无事 → 空串）。嘀咕可以「听到」环境的动静，
    // 但她听到的是声音特征不是对话内容——提示词里说清楚，别让她编「他说了什么」。
    // 0.90.0：她自己的暂离期，桌面即时听感退出素材（不在桌前就听不到桌面）
    let hearLine = ''
    try { hearLine = awayNow ? '' : String((hear && hear()) || '') } catch { }
    // 0.48.0 声纹：刚那句是不是他的声音（3 分钟内验过才有，别处处占预算）
    // 0.90.0：暂离期同样退出（不在桌前没有桌面声纹可验）
    let voiceLine = ''
    try { voiceLine = awayNow ? '' : String((voice && voice()) || '') } catch { }
    // 0.47.0 共同生活的回响：她手头的小项目（没有 → 空串，不进预算）
    let echoLine = ''
    try { echoLine = String(echoHint() || '') } catch { }
    // 0.47.1 到点的约定：空串=没有到点的约定（不进预算）
    let dueLine = ''
    try { dueLine = String(duePlan() || '') } catch { }
    // 0.59.0 主动回忆：前几天日记里的一段旧事（宿主控制概率与节流）
    let recallLine = ''
    try { recallLine = String(recall() || '') } catch { }
    // 0.62.1 时间流逝：距上次的真实间隔（隔了几天再说的话不该像时间冻结）
    let flowLine = ''
    try { flowLine = String(flow() || '') } catch { }
    // 0.46.18 语言跟设置走：replyLang 固定语言时注入【语言要求】（auto=跟人设走，不注入）
    /*
     * 0.98.21：内在生活也是一等素材。
     *
     * urge/preoccupation 都来自她自己的持久状态或真实活动检查点。旧闸只把
     * 屏幕、项目回响、约定和外部记忆算作「有话」，于是模型虽然收到了「有点
     * 烦/想找人说句话/还惦记着下一步」的素材，material 却仍是 none，根本
     * 不会被调用。那会把主动交流硬性缩成「等外部刺激」，与她在电脑里生活
     * 的目标相冲突。内在状态可以让她分享自己的感受或牵挂，但不授权她编造
     * 用户行为、共同经历或不存在的屏幕事实；最终事实边界和出口闸仍生效。
     */
    const innerMaterial = preoccLine || urgeLine
    const material = topicBlock ? (topic.returnCandidate?'activity-done':typeof topic==='object'&&topic.category||'own-work') : resumeLine ? 'unfinished-topic' : act ? 'desktop-fact' : echoLine || awayLine ? 'own-work' : dueLine ? 'agreement' : shared || recallLine ? 'memory' : innerMaterial ? 'inner-state' : 'none'
    event('material',{traceId,material})
    if(material==='none'){event('suppressed',{traceId,reason:'no-material',material});return{silent:true,lines:[],reason:'no-material',traceId}}
    let proactiveHint = ''
    try {
      const level = String(proactivePreference()?.level || 'normal')
      if (level === 'more') proactiveHint = '【已确认的相处偏好】他希望你更主动分享。当前素材确有来源且有自然接点时，倾向挑一件有内容的事自然说出来，不要因为默认沉默规则而总是收回去；没有真实材料或时机不合适时仍可沉默。不要为增加次数编造内容或索取回应。'
      else if (level === 'less') proactiveHint = '【已确认的相处偏好】他希望你少主动开口。有真实材料且现在确实合适时再分享；没有就沉默，不要为了填补安静而开口。'
    } catch { }
    const langBlock = monologueLangBlock(c.replyLang)
    // 独白状态：正在独白就让她接着说（或收尾）
    let mono = soliloquy ? soliloquy.current() : null
    if (mono && mono.sceneKey !== scene0) { soliloquy.close('scene-changed'); mono = null }
    const monoBlock = mono
      ? '【你正在自言自语】你刚才在琢磨「' + mono.topic + '」，已经说了 ' + mono.lines.length + ' 句' +
        (mono.lines.length ? '：「' + mono.lines.slice(-2).join('」「') + '」' : '') +
        '。接着这往下说下一句（最多 ' + MONO_MAX_LINES + ' 句），想通了就正常收尾；没兴趣了输出 [沉默]，这件事就先放着。'
      : ''
    /* 0.58.2：免预算模式用宿主注入的本地专用调用（chatLocal）——不上云、不回落；
       没有注入或不在免预算模式时，仍是 0.50.0 的「本地优先、云端兜底」。 */
    const callModel = (free && chatLocal) ? chatLocal : (llm.chatStreamAuto || llm.chatStream)
    try {
      const res = await callModel({
        traceId,
        baseUrl: c.apiBaseUrl,
        apiKey: c.apiKey,
        model: c.apiModel,
        messages: [
          { role: 'system', content: String(deps.persona ? deps.persona() : '').slice(0, 900) },
          ...(proactiveHint ? [{role:'system',content:proactiveHint}] : []),
          ...(topicBlock ? [{role:'system',content:topicBlock}] : []),
          // 0.35.0：以前这里只有人设 + 一句指令，所以她自言自语的内容跟你们刚聊的完全无关
          // （用户原话：「自动说话的这个跟本体的聊天记录看的就像没有关联一样」）。
          // 现在把记忆和最近几条对话一起给她，让碎碎念接得上现实。
          ...(shared ? [{ role: 'system', content: '【带来源的背景；历史只能按当时语境回忆，不作为当前活动】\n' + shared }] : []),
          // 0.45.44：把自己最近几句递回去，明说别复读——没有这面镜子模型每次都凑同一个道具
          ...(userTruth ? [{ role: 'system', content: userTruth }] : []),
          ...(voices ? [{ role: 'system', content: '【你最近几次主动说过的话（别再重复这些话题、道具和句式，换点别的来说）】\n' + voices }] : []),
          // 0.46.0：她此刻在干什么（前台窗口/自主活动纪要）——嘀咕要有内容依据，不许凭空编正在看的东西
          ...(act ? [{ role: 'system', content: '【你此刻的处境（屏幕前正在发生的事；和你的嘀咕对不上就别硬扯）】\n' + act }] : []),
          // 0.90.0 DC02/DC03：她自己的暂离情境——非空时替代一切实时屏幕素材（block 里自带硬规则）
          ...(awayLine ? [{ role: 'system', content: awayLine }] : []),
          // 0.92.0（PC06）：回来收尾的续接块（事件 ID 在结果里对账）
          ...(resumeLine ? [{ role: 'system', content: resumeLine }] : []),
          // 0.46.50 她憋着的念头：可以换个说法漏出来，多数时候放着也好
          ...(swallowed ? [{ role: 'system', content: '【你刚才想过又咽回去的话（复读闸替你收着的）】\n' + swallowed + '\n这些都是你想说又收住的念头。想说的可以现在漏出来——必须换个说法：更短、更随口、换个角度或只漏半句，别原样照搬（原样会再被收回去一次）；多数时候放着不说也完全正常，别为漏而漏。' }] : []),
          // 0.46.51 情绪残余：被打断的扫兴还没散时，嘀咕带一点那个语气
          ...(moodLine ? [{ role: 'system', content: '【你此刻的心情底色】\n' + moodLine }] : []),
          // 0.56.5 心境：她自己的劲儿（不是任务清单——只说她心里挂着什么）。
          // 有了这段，她才有「我想要/我在等/我有点烦」这种从自己出发的话，
          // 而不是只能描述眼前的东西。
          ...(urgeLine ? [{ role: 'system', content: '【你此刻心里那股劲（不是让你去做事，是你自己憋着的东西；说不说都行）】\n' + urgeLine }] : []),
          // 0.74.0 缝②惦记实时层：手头的事/牵挂/说好的约定——让她能「接着自己过日子说」
          ...(preoccLine ? [{ role: 'system', content: preoccLine }] : []),
    // 0.46.54 听觉：她有耳朵了——环境声音的响度/特征/突变（安静且无事时不注入）
    ...(hearLine ? [{ role: 'system', content: '【你耳朵里的世界（此刻的环境声音；你听到的是声音特征，听不出谁在说什么内容，别编「他说了什么」）】\n' + hearLine }] : []),
    // 0.48.0 声纹：刚那句话是谁的声音（3 分钟内验过才有；是他就自然当他在说，不是就别认错人）
    ...(voiceLine ? [{ role: 'system', content: '【刚说话的声音（声纹判定）】\n' + voiceLine }] : []),
    // 0.47.0 共同生活的回响：旧线头有自然接点才捞，没接点就当没有
    ...(echoLine ? [{ role: 'system', content: '【共同经历的回响（有自然接点就顺口提半句，别硬提、别全倒出来）】\n' + echoLine }] : []),
    // 0.47.1 到点的约定：这条只有她自己知道——看他的状态决定提不提，提就用自己的话说
    ...(dueLine ? [{ role: 'system', content: dueLine }] : []),
    // 0.59.0 主动回忆：忽然想起的旧事（像真人一样会自己冒出来，不是每次都有）
    ...(recallLine ? [{ role: 'system', content: '【你忽然想起的一件旧事（前几天真实发生过的）】\n' + recallLine + '\n想提就自然提半句——像自己冒出来的回忆，不是背诵；接不上现在的话题就当没想起，别硬提。' }] : []),
    // 0.62.1 时间流逝：真实间隔让她的话带时间感，别像上一秒才活在同一个时刻
    ...(flowLine ? [{ role: 'system', content: flowLine }] : []),
    // 0.64.4 真实时间锚：在场状态 + 距上次聊天的真实时长（唯一合法的时长来源）
    ...(anchor ? [{ role: 'system', content: anchor }] : []),
          ...(langBlock ? [{ role: 'system', content: langBlock }] : []),
          // 0.46.59 时间单源：换 nowBlockOf（带精确钟点+不报时措辞+旧约定过期判定），
          // 与回复/自主活动链路共用一块，别再各写一份（链路×2 修一处≠修完）
          { role: 'user', content: (monoBlock ? monoBlock + '\n' : '') + frame + '\n' + DECIDE_BODY + '\n' + (free ? FREE_BODY + '\n' : '') + '\n' + dayflow.nowBlockOf(now()) + '\n' + senses.blockOf(cfgGet) + '\n' + selfImage.blockOf(selfImage.petActivity()) +
            '\n【本轮最终事实边界】' + userTruth + '\n本轮只接手头有来源的自己的事项。没有新的观察就不描述键盘声、屏幕变化或他在忙什么；没有原始事件就不创造共同回忆。没有可说的输出 [沉默]。' }
        ],
        temperature: 0.95
      })
      if(res?.reason&&!String(res.content||'').trim()){
        event('suppressed',{traceId,reason:res.reason})
        return{silent:true,lines:[],reason:res.reason,traceId}
      }
      const d = parseDecision(String((res && res.content) || ''), soliloquy)
      event('generated', { traceId, lines: d.lines.length, reason: d.silent ? 'no-material' : 'generated' })
      // 0.90.0 DC08：场景核对——素材取的时候和生成回来的时候必须是同一个「此刻」。
      // 场景键变了（活动切换/暂离进出/小屏换场）说明这轮想说的那个时刻已经过去，
      // 整轮丢弃：失效台词不回流，下一轮按新场景重新想。
      const sceneNow = String(sceneKey() || '')
      if (sceneNow !== scene0) {
        log('[chatter] 生成期间场景已变（' + (scene0 || '空') + ' → ' + (sceneNow || '空') + '），这轮结果整轮丢弃')
        event('suppressed',{traceId,reason:'stale'})
        return { silent: true, lines: [], sceneChanged: true, reason:'stale', traceId }
      }
      if (!topicCurrent(topic,traceId)) {
        event('suppressed',{traceId,reason:'stale-topic'})
        return {silent:true,lines:[],reason:'stale-topic',traceId}
      }
      if (d.dropped && d.dropped.length) {
        log('[chatter] 指令回声已丢弃 lines=' + d.dropped.length)
      }
      /* 0.90.0 DC08：把本轮捕获的场景基准带给 tick——逐句发送前用它再核对 */
      /* 0.92.0：续接事件 ID 一并带回（真说了才消费） */
      return { ...d, traceId, scene0, topic, candidateId: !d.silent && topic.candidateId || undefined, returnCandidate:topic.returnCandidate, resumeId: resumeEv ? resumeEv.id : null }
    } catch (err) {
      event('failed',{traceId,reason:'transport-failed'})
      return { silent: true, lines: [],traceId,reason:'transport-failed' }
    }
  }

  async function tick () {
    if (stopped || deciding) return
    deciding = true
    const epoch = lifecycleEpoch
    const current = () => !stopped && lifecycleEpoch === epoch && !deps.gameOn?.()
    activeTrace = tracePrefix + ':' + (++traceSeq)
    try {
      if (!current()) return
      const k = todayKey()
      if (k !== dayKey) { dayKey = k; count = 0 }
      // 0.62.0 时钟可注入（测试深夜跑不再因真实时钟挂掉），默认真实时间
      const hour = (typeof now === 'function' ? new Date(now()) : new Date()).getHours()
      const q = Number(state().quiet) || 0
      // 0.45.44：刚跟主人聊完就闭嘴。用户实锤：16:48 聊完备考，16:50 她自言自语
      // 「敲那么久键盘，一句话也没落我这边」——明明话头就在她眼前，像独立出去的另一个人
      let sinceTalk = Infinity
      try { sinceTalk = Math.max(0, now() - (Number(state().lastTalkAt) || 0)) } catch { }
      const justTalked = sinceTalk < JUST_TALKED_MS
      // 0.35.0：人不在就别说废话（她对着空房间碎碎念是最出戏的一环）
      let where = 'here'
      try { where = String(presence() || 'here') } catch { }
      /* 0.58.2 免预算：主人只要求「睡着/深夜」「专注学习工作」两种场合闭嘴——
         全屏游戏（gaming）不在闭嘴名单里，他打着游戏也能听她搭一句（弹幕那种陪法）。
         离开（away）仍然不说：对着空房间说话不是陪伴。 */
      let free = false
      try { free = !!freeMode() } catch { }
      // 0.58.3 模式翻转留一行账（本地模型探到/掉线都会走到这里）
      if (free !== lastFreeSeen) {
        if (lastFreeSeen !== null) log('[chatter] 搭话模式切换 → ' + (free ? '本地自由表达（无小时/每日配额，资源不足退避）' : '显式云端配额模式'))
        lastFreeSeen = free
      }
      const away = free ? !['here', 'session', 'gaming'].includes(where) : !['here', 'session'].includes(where)
      // 整体负反馈高时，连自言自语都收着（不是只在看屏那条路上拦）
      let d = 0
      try { d = Number(displeasure()) || 0 } catch { }
      // 0.74.0 缝①：mood 深度低迷（<0.2，跨天残值）连自语都收着——真人心情差懒得冒话，
      // 偶尔憋不住才冒一句（节奏已在 nextWait 放慢，这里是「这轮干脆不想说」）
      let lowMoodNum = NaN
      try {
        const mv = moodNum ? moodNum() : null
        lowMoodNum = mv == null ? NaN : Number(mv)
      } catch { }
      const deepLow = Number.isFinite(lowMoodNum) && lowMoodNum < 0.2
      // 0.46.74 陪学静音：学习会话开着就嘀咕全停（静音陪学的「静音」以前只管音量没管嘴）
      const studying = !!studyActive()
      /* 0.58.2 免预算：每日次数上限撤掉（那是配额的替身，既然不要配额就不该留着）；
         时长约束（清醒时段/刚聊完/她心情差/他在忙）继续留着——那些是「这会儿该不该说话」。 */
      const dailyCapHit = !free && count >= dailyMaxOf(cfgGet())
      const external = eligibility() || { ok: false, why: 'presence-unknown' }
      const reasons = [!external.ok && (external.why || 'presence-unknown'), justTalked && 'busy', dailyCapHit && 'cloud-budget',
        (!free && (hour < WAKE_HOUR || hour >= SLEEP_HOUR)) && 'cloud-hour-policy', q >= 0.6 && 'quiet',
        isBusy() && 'busy', away && 'presence-unknown', d >= 0.7 && 'quiet', studying && 'focused', deepLow && 'low-mood'].filter(Boolean)
      const quietNow = reasons.length > 0
      // 0.42.0：本地条件都满足之后，再去问节奏器（它管的是「现在这个时刻该不该开口」）
      let gate = { ok: !quietNow, why: reasons[0] || 'free' }
      if (quietNow) {
      } else if (rhythm) {
        try {
          // 免预算模式只问「别贴在一起说」；有配额模式仍走原来的预算
          gate = (free && typeof rhythm.askFree === 'function') ? rhythm.askFree('talk') : rhythm.ask('talk')
        } catch { gate = { ok: true } }
      }
      if (!gate.ok) {
        // 只在「卡住的原因变了」时留一行：既方便调（为什么她一直不说话），又不会每几分钟刷一遍日志
        if (gate.why !== lastSkip) log('[chatter] 先不说（' + gate.why + '）')
        lastSkip = gate.why
        event('suppressed', { reason: gate.why, reasons })
      } else {
        lastSkip = ''
      }
      if (gate.ok) {
        /* 0.58.3 防挂死：模型调用本身没有硬超时，一次 hang 会把整条嘀咕线连着
           「排下一轮」一起冻住——真机症状就是开机后一句话都没有、日志一片安静
           （11-12 12:23 那次排查了两小时）。90 秒没回来就当这轮没说，照常排下一轮。 */
        // Existing expression candidates may already contain a grounded own-work
        // line. They need no new 4B request during a resource/game yield.
        const ready = prepared()
        const r = ready || await withDeadline(decide(), DECIDE_TIMEOUT_MS)
        if (!current()) {
          event('suppressed', { traceId: r?.traceId, reason: 'stale' })
        } else if (r && r.timedOut) {
          event('suppressed',{reason:'timeout'})
          log('[chatter] 模型 ' + Math.round(DECIDE_TIMEOUT_MS / 1000) + ' 秒没回来，这轮作罢（下一轮照常）')
        } else if (r.silent) {
          // 0.46.0 沉默是正常选择：不占当日预算，独白保持开着（下次接着想）
          log(r.reason ? '[chatter] 这轮未表达（'+r.reason+'）' : '[chatter] 她想了想，决定不说')
        } else {
          // 0.47.1 她开口了 → 到点的约定就算有了着落（不管这句是不是在提它；没提说明不重要）。
          // 注意：consumeDuePlan 无条件调（clearDuePlan 内部对空约定是 no-op）——
          // dueLine 是 decide() 的局部变量，这里拿不到；以前写成条件调用会 ReferenceError 被 try 吞掉（20:31 真机实锤）。
          // 0.45.85 复读硬闸：提示词镜子（「别重复」）拦不住同一刺激物的变体修辞——
          // 用户实锤：对屏幕上同一行残留文字，一个半小时里变着花样嘀咕了 6 遍。
          // 生成结果再跟最近说过的话比一次，撞车的句子丢掉。
          let mirror = ''
          // 0.46.42 硬闸同款时间窗：时间窗外说过的不算复读（隔几小时再说相似的话不是复读机）
          try { mirror = String(recentVoices(8, voicesim.REPEAT_WINDOW_MS) || '') } catch { }
          const voiceList = mirror ? mirror.split('\n').map((s) => s.trim()).filter(Boolean) : []
          // 0.47.2 长期镜：24h 内说过的全部话（事件文件跨重启留存），只用来拦一字不差
          // 0.47.4 兼容两种形状：companion 的依赖实现返回 join('\n') 字符串（90min 镜按字符串消费），
          // 测试桩返回数组——11-09 真机实锤字符串直接 .some 抛 TypeError 崩整个 tick
          let longList = []
          try {
            const lv = recentVoices(0, VERBATIM_WINDOW_MS)
            longList = Array.isArray(lv) ? lv : String(lv || '').split('\n').map((s) => s.trim()).filter(Boolean)
          } catch { }
          const escape = swallowStreak >= SWALLOW_ESCAPE
          if (escape) log('[chatter] 连续咽回去 ' + swallowStreak + ' 句，泄压放行一轮（近似原句照拦）')
          /* 0.92.0（防泄漏）：自语行送出口前剥意图标记——标记只活在 assistant 主链
             （那边宿主已按协议提交/对账），自语链不提交暂离；但模型可能照抄语法，
             剥掉防它进字幕/朗读/独白记忆。 */
          const srcLines = r.lines.map((ln) => {
            try { return require('./awayIntent').peelMarker(ln).bare } catch { return ln }
          }).filter((ln) => ln && String(ln).trim())
          let passed = srcLines.filter((line) => {
            // 一字不差闸：24h 内说过几乎一样的 → 无条件咽回去（泄压也不放）
            if (longList.length && longList.some((h) => voicesim.similarity(line, h) >= VERBATIM_HIT)) {
              swallowStreak++
              try { if (noteSwallowed) noteSwallowed(line, String(sceneKey() || '')) } catch { }
              log('[chatter] 24h 内同文，保留复读抑制事实')
              return false
            }
            const rep = voiceList.length ? voicesim.isRepeat(line, voiceList) : null
            // 泄压时只拦最像的变体（score ≥ SWALLOW_ESC_SCORE），话题相近但内容不同的放行
            if (rep && rep.repeat && !(escape && rep.score < SWALLOW_ESC_SCORE)) {
              swallowStreak++
              // 0.46.50 被吞句入账：进事件流 suppress 类型——日记里成为
              // 「我本来想说但没说」，decide 时还能从念头池里换个说法漏出来。
              // 原来只进日志，每天 200+ 句生成无痕消失。
              try { if (noteSwallowed) noteSwallowed(line, String(sceneKey() || '')) } catch { }
              log('[chatter] 与近期表达重复，保留抑制事实')
              return false
            }
            return true
          })
          // 0.46.74 泄压只放一句：11-08 实锤泄压轮三句 4 秒内连出（11:46:41/43/46、
          // 12:01:14/15/18），一句没念完下一句就把声音顶掉。泄压的目的是让憋着的
          // 念头漏一口气，一轮漏一句足够——其余这轮收回去（不进念头池，下轮再说）。
          if (escape && passed.length > 1) {
            log('[chatter] 泄压只放一句，余下 ' + (passed.length - 1) + ' 句收住')
            passed = passed.slice(0, 1)
          }
          // One audio capability corresponds to one sentence and its onset
          // actions. A model line may contain several sentences; retain all of
          // them, using the same boundaries as the renderer instead of showing
          // a future sentence or its actions at the first sentence's onset.
          const keep = passed.flatMap(line => require('../../shared/speech-script').splitSpeechScript(line)
            .map(segment => (segment.acts.length ? '⟦act:' + segment.acts.join('/') + '⟧' : '') + segment.say))
          if (keep.length) swallowStreak = 0
          let spoken = 0   // 0.90.0 DC08：实际送达的句数——独白入账只算真说了的
          let lastRR = null // 0.98.5 记最后一句的回执：节奏记账要等它真播完才开始
          if (!keep.length) {
            event('suppressed', { traceId: r.traceId, reason: 'repeat' })
          } else {
            // 多句 = 连续独白：开/续一场；单句：独白没开就只是随口一句
            let mono = soliloquy ? soliloquy.current() : null
            const speech = wantVoice(cfgGet())
            for (let i = 0; i < keep.length; i++) {
              /* 0.90.0 DC08：逐句发送前再核一次场景——多句独白播到一半场景变了
                 （活动切换/暂离进出），剩下的句子属于已经过去的时刻，作废不回流。
                 基准取 decide 捕获的场景（r.scene0），第一句在 decide 里已核过。 */
              if (!current()) break
              if (r.scene0 !== undefined) {
                const sk = String(sceneKey() || '')
                if (sk !== r.scene0) {
                  log('[chatter] 独白播到第 ' + (i + 1) + ' 句时场景已变，余下 ' + (keep.length - i) + ' 句作废')
                  break
                }
              }
              const exitGate = eligibility(pendingSpeechToken ? {preparationToken:pendingSpeechToken} : undefined) || { ok: false, why: 'presence-unknown' }
              if (!exitGate.ok) { event('suppressed', { traceId: r.traceId, reason: exitGate.why }); break }
              if (!topicCurrent(r.topic,r.traceId)) { event('suppressed',{traceId:r.traceId,reason:'stale-topic'}); break }
              let rr = null
              const preparationToken = pendingSpeechToken
              try { rr = await say(keep[i], { speech, traceId: r.traceId, source: 'chatter', ...(r.topic?.returnCandidate ? {sourceCurrent:()=>current()&&topicCurrent(r.topic,r.traceId)} : {}), ...(preparationToken ? {preparationToken} : {}) }) } catch { }
              // Retain the token while claim may be awaiting audio, so stop()
              // can revoke it. A delivered successor has consumed it already.
              if (preparationToken && rr && !rr.stale && (rr.displayed === true || rr.playbackStarted === true)) {
                if (pendingSpeechToken === preparationToken) pendingSpeechToken = null
              } else if (preparationToken) discardPreparedSpeech()
              // A display acknowledgment can resolve just before a role switch.
              // Never put its late continuation into the new role's memory.
              if (!current() || rr?.stale || (r.scene0 !== undefined && String(sceneKey() || '') !== r.scene0)) {
                event('suppressed', { traceId: r.traceId, reason: 'stale' }); break
              }
              const delivered = !!(rr && (rr.displayed === true || rr.playbackStarted === true))
              if (!delivered) { event('failed', { traceId: r.traceId, reason: rr?.reason || 'outlet-failed' }); break }
              event(rr.playbackStarted?'playback-started':'displayed',{traceId:r.traceId,reason:'delivered',seq:rr.seq})
              count++; spoken++
              lastRR = rr && delivered ? rr : lastRR
              if(!mono && soliloquy && keep.length>1)mono=soliloquy.open(keep[i],r.scene0||String(sceneKey()||''))
              if (rr.speechRequested) voiceCount++
              note(keep[i],{sourceKind:'character-utterance',world:'utterance',policy:'utterance-only',delivery:{confirmed:true,traceId:r.traceId,seq:rr.seq,displayed:rr.displayed===true,playbackStarted:rr.playbackStarted===true}})
              if (spoken === 1) { try { consumeDuePlan('delivered') } catch {} }
              const delivery={ traceId: r.traceId, candidateId: r.candidateId, returnCandidate:r.returnCandidate,receipt:rr,text: keep[i] }
              const deliveredCandidateId=delivery.candidateId||delivery.returnCandidate?.id
              if(queuedPoke&&queuedPoke.id===deliveredCandidateId)queuedPoke=null
              try { onDelivered(delivery) } catch {}
              log('[chatter] 实际送达 ' + (mono ? '独白' : '自语') + ' seq=' + (rr.seq || 0))
              if (i < keep.length - 1) {
                // A question gives the floor to the user. This only retires
                // this turn's tail; it creates no waiting debt or reminder.
                if (yieldsConversation(keep[i])) break
                // Prepare only after a real parent onplaying. Preparation is
                // private and cannot display, assign a seq or book a delivery.
                if (speech && rr.playbackStarted === true && Number(rr.seq) > 0) {
                  try {
                    pendingSpeechToken = prepareSpeech(keep[i + 1], {parentSeq:Number(rr.seq)}) || null
                    if (!current() || (r.scene0 !== undefined && String(sceneKey() || '') !== r.scene0)) discardPreparedSpeech()
                  } catch {}
                }
                const est = Number(rr && rr.estimateSeconds) || 0
                const estMs = Math.max(2600, est * 1000 + 1500)
                if (speech && rr && rr.seq) {
                  // Playback rate and expressive pauses are not captured by
                  // the text estimate. Observe the existing voice lifecycle
                  // through its real watchdog rather than cutting off a slow
                  // but healthy parent after an estimated sentence duration.
                  await waitVoiceDone(rr.seq, rr.playbackStarted ? 95000 : 335000)
                  // A waiter can also settle for failure, timeout or a newer
                  // seq. Only this exact parent's normal end grants handoff.
                  if (voiceOutcome(Number(rr.seq))?.status !== 'ended') break
                } else {
                  if (speech) break // Missing ownership cannot prove an end.
                  await new Promise((res) => setTimeout(res, estMs))
                }
              }
            }
            discardPreparedSpeech()
            if (soliloquy) {
              try {
                /* 0.90.0 DC08：入账只算实际送达的句子——场景变化/打断作废的部分
                   不进独白记忆（否则下轮她又接着一句已经作废的话往下想） */
                const spokenLines = keep.slice(0, spoken)
                if (mono) { for (const line of spokenLines) soliloquy.addLine(line) } else if (spokenLines.length > 1) { soliloquy.open(spokenLines[0], r.scene0 || String(sceneKey() || '')); for (const line of spokenLines) soliloquy.addLine(line) }
              } catch { }
            }
            /* 0.98.5 计时起点=最后一句真的播完（主人 11-24：以前显示出来就开始计时，
               下一句会在语音尾巴还挂着时就排上来）。循环里只等句间衔接，最后一句
               的播完信号在这里补等；被打断就按打断时刻起算（那才是她真正闭嘴的时刻）。 */
            if (spoken && rhythm) {
              try {
                const lr = lastRR
                if (lr && (lr.speech === true || lr.speechRequested) && Number(lr.seq) > 0) {
                  let interrupted = false
                  try { interrupted = !!require('../petBridge').wasInterrupted(Number(lr.seq)) } catch { }
                  if (!interrupted) {
                    await waitVoiceDone(Number(lr.seq), lr.playbackStarted ? 95000 : 335000)
                  }
                }
              } catch { }
              if (current() && (r.scene0 === undefined || String(sceneKey() || '') === r.scene0)) {
                try { rhythm.note('talk') } catch { }
              }
            }
          }
          /* 0.92.0（PC09）：续接对账——真说了 ≥1 句才消费（一次收尾）；一句都没出去
             （全咽回/场景变/打断在第一句前）记失败进冷却，不反复补发。
             模型失败/静默轮在 decide 里就返回 silent（无 resumeId），事件原样保留。 */
          if (r.resumeId && current() && (r.scene0 === undefined || String(sceneKey() || '') === r.scene0)) {
            try {
              if (spoken > 0) onResumeDelivered(r.resumeId)
              else onResumeFailed(r.resumeId)
            } catch { }
          }
        }
      }
    } catch (err) {
      event('failed',{reason:'error'})
    } finally {
      discardPreparedSpeech()
      deciding = false
      // 不在场 / 被冷着 → 下次间隔拉长，别一回来就撞上一句
      let d = 0
      try { d = Number(displeasure()) || 0 } catch { }
      const nextDelay=nextWait()*gapScale(d)
      const pokeDelay=queuedPoke?Math.max(0,queuedPoke.at-now()):Infinity
      queuedPoke=null
      if (current()) schedule(Math.min(nextDelay,pokeDelay))
    }
  }

  return {
    /** 测试用：直接跑一轮决策（真机走 schedule→tick，不需要它） */
    _tick: () => tick(),
    _decide: () => decide(),
    _nextWait: () => nextWait(),
    poke (eventId) {
      if(stopped||!eventId||eventId===lastPoke)return false
      lastPoke=String(eventId)
      // A quiet preference keeps priority over an exciting event or card.
      const scale = deps.getCadence ? cadence().freeGapScale : 1
      const point = turningPoint()
      const floor = deps.getCadence ? Math.max(30_000, 30_000 * cadence().quietFloorScale) : 30_000
      const delay=Math.max(floor, (point ? 20+rand()*20 : 45+rand()*45)*1000*scale)
      if(deciding){
        const at=now()+delay
        queuedPoke=queuedPoke?{id:lastPoke,at:Math.min(queuedPoke.at,at)}:{id:lastPoke,at}
        return true
      }
      if(nextTickAt && nextTickAt<=now()+delay)return false
      schedule(delay);return true
    },
    status: () => ({ count, voiceCount, lastSkip, free: !!freeMode(), running: !stopped }),
    start () {
      if (!stopped) return
      lifecycleEpoch++
      stopped = false
      dayKey = todayKey()
      // 0.58.2 开机一行账：她现在是「本地模型自己判断」还是「云端+每小时配额」，一眼能看出来
      let fm = false
      try { fm = !!freeMode() } catch { }
      lastFreeSeen = fm
      log('[chatter] 搭话模式：' + (fm ? '本地模型自己判断（免每小时次数）' : '云端 + 每小时配额'))
      /* 0.58.3 起手别按「云端」的长间隔睡下去：本地模型是异步探测的，开机这一秒
         还空着（横幅就会写成云端+配额），要是按云端配额排到几十分钟后，等于
         免预算模式要等半小时才生效。第一轮固定最多 75 秒就醒一次——醒来就会
         按当时的真实模式重新排（翻转时打一行「搭话模式切换」）。 */
      schedule(Math.min(nextWait(), 75 * 1000))
    },
    stop () {
      stopped = true
      lifecycleEpoch++
      discardPreparedSpeech()
      queuedPoke=null
      if (timer) { clearScheduleTimer(timer); timer = null }
    }
  }
}

module.exports = {
  createChatter, MAX_PER_DAY, MIN_GAP, MAX_GAP, WAKE_HOUR, SLEEP_HOUR,
  LINES, FRAME_ALONE, FRAME_NEARBY, FRAME_SESSION, FRAME_AFTER, DECIDE_BODY, LINES_BODY: DECIDE_BODY,
  JUST_TALKED_MS, AFTER_CHAT_MS, dailyMaxOf, voiceCfgOf,
  MONO_MAX_LINES, parseDecision, humanSpanOf, timeAnchorOf
}
