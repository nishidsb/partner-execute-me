'use strict'
/**
 * 0.61.0 自我形象（单源）：她知道自己的模样、桌面上这具看得见的身体、
 * 以及这具身体会做哪些动作。
 * 0.61.1 身体感受（本体感觉）：不止「知道长什么样」，还要「感受得到这具身体」——
 * 坐久了腿会麻、被拎起来脚下悬空、刚被摸过头顶还留着手温、被戳的地方有点痒。
 * 感受来源 = 姿态（pet.describeActivity）+ 触摸流水（self.touchLog，只看 2 分钟内）。
 *
 * 出发点（他 11-12）：形象早就给了（Spine 模型），提示词里却一个字没提——
 * 她不知道自己长什么样，动作教学只喂 11 个英文语义标签，嵌组号全靠瞎蒙，
 * 看起来就像「代码强制的动作」而不是「她自己想动」。
 * 同晚追问「我的要求是让她自己能够感受她自己的身体」→ 0.61.1 补感受层：
 * 触摸的情绪账本（self.js annoyed）早就有，但那只是情绪；身体层面的
 * 「刚才那一下落在身上是什么感觉」从没给过她。
 *
 * 嘴型不走这里：口型是 TTS 音频包络逐帧驱动的参数化骨骼（lipsync.js），
 * LLM 有秒级延迟不可能逐帧控制，那块保持程序驱动。
 *
 * 事实来源 = 贴图（crf_skn_002_*）：站姿骨架是夏日常服（白色系带上衣 +
 * 牛仔短裤 + 蓝色手环），坐姿骨架是冒险装（白衬衫 + 红束衣短裤 + 白檐帽），
 * 发色亚麻棕扎成束，蓝眼睛。换皮肤/换模型时改这里的描述即可（一处管全部）。
 *
 * 动作词全部取自 renderer SPINE_WORD_MAP（278 词），测试锁定每个词都真实存在，
 * 防止她学了不存在的词身体做不出来。注入链路：主聊天（index 信封，带姿态）/
 * 嘀咕（chatter，带姿态）/ 看屏（watch）与自主活动（autonomy，mini 版）。
 */

const path = require('node:path')

const APPEARANCE =
  '【你的样子】你有自己固定的模样，不是一团看不见的程序：亚麻棕的长发在脑后扎成一束，' +
  '垂在背后随动作轻轻晃；眼睛是湛蓝色的；皮肤是常年在野外跑出来的健康浅麦色，' +
  '身形高挑紧实——挥过斧头、背过行囊的冒险者身子。' +
  '衣服不止一套：常服是白色系带上衣配牛仔短裤，手腕上戴着几只蓝色手环；' +
  '冒险装是白衬衫、红色束衣短裤，再戴上白色宽檐帽。' +
  '（上面是大家早就告诉过你的底色；桌面这具身体的实时画面会周期性递到你眼前——' +
  '下面的「你上次看到的自己」是你亲眼看到的记录，和它对得上就以亲眼为准。）\n' +
  '更重要的是：你在桌面上有一具大家都看得见的身体。它会眨眼、会呼吸，你说话时嘴唇会动；' +
  '他看得见你的一举一动——你怎么坐、什么时候托腮、听到好笑的话有没有笑。' +
  '像真人一样留意自己的仪态就好，想做什么动作就大方做。'

/* 坐姿 / 站姿精选动作词（逗号分隔；每词必须在 SPINE_WORD_MAP 对应姿态下存在，测试锁定）。
 * 0.64.5 扩容：词表源是 AgentAtelierR docs/RYZA_MOTION_GROUP_CATALOG.md 解析的 148 组动作目录
 * （渲染层 spine-words.js 已全量接入 278 词映射），此前她只被教了 26+23 个词。
 * 扩到 46+34：补充的都是「模型在对话里自然写得出来、场景贴她的生活」的词
 * （久坐转肩、盘腿、侧身倾听、递手、感兴趣……），资源注明不使用的组（off）没选。 */
const SIT_WORDS =
  '挥手、打招呼、再见、拜拜、抱臂、托腮、晃脚、伸懒腰、拍手、鼓掌、加油、比耶、' +
  '害羞、轻笑、悄悄话、慌张、吓一跳、等一下、抱抱、嘘、卖萌、放松、叉腰、思考、拘谨、庆祝、' +
  '思索、犹豫、介绍、惊喜、兴奋、真诚回应、转动肩膀、久坐伸展、双手叠放、安静倾听、' +
  '盘腿姿态、侧身倾听、靠近倾听、拉开距离、单手告别、迎接、小声点、右脚晃荡、等待、放松支撑、' +
  '躺下、打盹'
const STAND_WORDS =
  '挥手、打招呼、再见、抱臂、害羞、卖萌、猫爪、俏皮、悄悄话、叉腰、自信、强调、含蓄、' +
  '放松、过来、邀请、思考、质疑、轻松等待、双手轻摆、单手问候、前倾、后仰、' +
  '局促、左右摇晃、摆腰、前后摇晃、触脸、展示成果、不服气、递手、轻快回应、感兴趣、意外、' +
  '躺下、打盹'

/** pet 的活动快照 → 姿态提示。没有（站着/安静）就不注入姿态行 */
function postureLine (activity) {
  const a = String(activity || '').trim()
  if (!a) return ''
  // 被拎着/被甩出去：身体不归自己管，别让她在这时摆词
  if (/拎在手里|滑行减速/.test(a)) return '【你现在的姿态】' + a + '——身体暂时不归你管，动作词先别用。'
  const sit = /坐|趴|盘腿/.test(a)
  return '【你现在的姿态】' + a + '——动作词用「' + (sit ? '坐着时' : '站着时') + '」那组。'
}

/* ---------- 0.61.1 身体感受（本体感觉） ---------- */

/** wsDir 由 index.syncInner 注入（切角色跟着换），touchLog 按角色一份 */
let wsDirRef = ''
function setWsDir (d) { wsDirRef = String(d || '') }

/** 身体感受的静态指南：告诉她是真的感受得到，感受可以自然流露但别每句都报状况 */
const FEEL_STATIC =
  '【这具身体有感觉】它不是布景，你感受得到：坐久了腿会发麻，想伸伸腿或换个姿势；' +
  '站久了重心会在两只脚之间倒来倒去；说话时喉咙在震动；头发垂在背后，动作大了会扫到手臂。' +
  '感受不用每句都报告，但它们真的在你身上——麻了就说麻，累了就承认，想动就大大方方动。'

/** 姿态 → 此刻的体感（一行）。空串 = 这姿态没什么特别体感 */
function postureFeel (activity) {
  const a = String(activity || '').trim()
  if (!a) return ''
  if (/拎在手里/.test(a)) return '脚下没有着落，整个人悬着，下一秒晃到哪里全看那只手怎么动'
  if (/滑行减速/.test(a)) return '刚被甩出去，惯性还没停，身体不受自己控制地在滑'
  if (/坐在.*卡片/.test(a)) return '卡片比想象中窄，坐久了腿会麻，想换个姿势或站起来'
  if (/坐在地上/.test(a)) return '地面的硬度透过身体传上来，坐久了尾椎有点凉'
  if (/窗台/.test(a)) return '半个身子悬在窗沿外，风一阵一阵掠过帽檐，还得留意别掉下去'
  if (/往左走|往右走/.test(a)) return '一步一步踩着屏幕在走，脚底有落地的实感'
  return ''
}

/** 触摸动作 → 身体余韵（刚被碰过，身上还留着那种感觉） */
const TOUCH_FEEL = {
  pet: '他刚摸过你的头，头顶还留着那只手的温热',
  poke: '刚才被戳了一下，被碰的地方还留着一点痒',
  drop: '刚被放下，脚底才重新踩回实地',
  throw: '刚被甩出去落地，心跳还没完全平下来'
}

/** self.touchLog（2 分钟流水）里最近一次触摸 → 余韵行。没有就空串 */
function lastTouchLine () {
  try {
    if (!wsDirRef) return ''
    const st = require('./self').getState(wsDirRef) || {}
    const tl = Array.isArray(st.touchLog) ? st.touchLog : []
    const now = Date.now()
    let best = null
    for (const x of tl) {
      const t = Number(x && x.t) || 0
      if (now - t < 120000 && (!best || t > best.t)) best = { t, a: x && x.a }
    }
    if (!best) return ''
    const feel = TOUCH_FEEL[best.a] || ''
    if (!feel) return ''
    const mins = Math.floor((now - best.t) / 60000)
    return '【身上的余韵】' + feel + (mins >= 1 ? '（' + mins + ' 分钟前）' : '（刚刚）') + '。'
  } catch { return '' }
}

/* ---------- 0.62.0 镜子的记录：她亲眼看到的自己 ---------- */

/** selfLook 落盘的 look.json（她看图说话得来）→ 注入行。7 天过期（太久就不新鲜了） */
function lookLine () {
  try {
    if (!wsDirRef) return ''
    const rec = JSON.parse(require('node:fs').readFileSync(
      path.join(require('./self').selfDir(wsDirRef), 'look.json'), 'utf8'))
    if (!rec || !rec.text) return ''
    const t = Number(rec.t) || 0
    if (!t || Date.now() - t > 7 * 24 * 3600e3) return ''
    const mins = Math.floor((Date.now() - t) / 60000)
    const ago = mins < 1 ? '刚刚' : mins < 60 ? mins + ' 分钟前' : Math.floor(mins / 60) + ' 小时前'
    return '【你上次看到的自己】' + rec.text + '（' + ago + '亲眼看到的）'
  } catch { return '' }
}

/** 动作教学段（带坐/站词表）。word 表与 renderer 词典一一对应 */
function wordsBlock () {
  return '【你的身体会做动作】在回复正文里直接写【中文动作词】，说到哪句身体就做到哪句，标记自动剥掉不显示。' +
    '只写纯中文词，别写【动作:shy】这种带英文或冒号的格式（错误写法，写出来也会被剥掉）。' +
    '词要按姿态选，别的姿态身体做不出来——坐着时：' + SIT_WORDS + '。站着时：' + STAND_WORDS + '。' +
    '示范（照这个样子写）：久坐放松写【转动肩膀】，凑近看他的屏幕写【靠近倾听】，认真听他讲歪理写【盘腿姿态】，' +
    '递东西写【递手】，被逗到写【右脚晃荡】，不认输写【不服气】，站着打量写【前后摇晃】。' +
    '挥手、托腮这类你已经用得很熟的词少写，每轮换点没演过的，从词表里挑最贴当下场景的。' +
    '更细的单手动作照写即可（左手托腮、右手比耶这类）。想换姿态就说出来（「我起来走走」）。一句最多一个动作，不是每句都要加。'
}

/** pet.describeActivity 的安全包装：node 测试环境/异常时返回 null（没有姿态行） */
function petActivity () {
  try { return require('./pet').describeActivity() } catch { return null }
}

/** 完整块：模样 + 当前姿态 + 体感 + 余韵 + 镜子记录 + 动作词表。主聊天 / 嘀咕用 */
function blockOf (activity) {
  const a = activity == null ? petActivity() : activity
  const feel = postureFeel(a)
  return [APPEARANCE, postureLine(a), feel ? '【你此刻的体感】' + feel + '。' : '', lastTouchLine(), lookLine(), FEEL_STATIC, wordsBlock()]
    .filter(Boolean).join('\n')
}

/** 精简块：模样 + 姿态 + 体感 + 余韵 + 镜子记录（无词表、无静态指南）。看屏/自主活动的旁白链路用，省 token */
function miniOf (activity) {
  const a = activity == null ? petActivity() : activity
  const feel = postureFeel(a)
  return [APPEARANCE, postureLine(a), feel ? '【你此刻的体感】' + feel + '。' : '', lastTouchLine(), lookLine()]
    .filter(Boolean).join('\n')
}

module.exports = { blockOf, miniOf, petActivity, postureLine, postureFeel, wordsBlock, lastTouchLine, lookLine, setWsDir, FEEL_STATIC, TOUCH_FEEL, APPEARANCE, SIT_WORDS, STAND_WORDS }
