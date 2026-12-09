'use strict'
/**
 * AI 伴侣 · 在场判定（presence）
 *
 * 为什么要有这个：0.34 之前，三条主动通道（看屏搭话 / 时间观念 / 黏人模式）都不看
 * 「人在不在电脑前」。用户 10-29 出门 6 小时，她照样每 15 分钟看一次屏幕、看到什么说什么，
 * 还在 60 分钟时追问「怎么不理我」。用户回来第一句话是「[PRIVATE-CONTENT]」。
 *
 * 两个信号合并判断，缺一不可：
 *   idleSec()  键鼠无输入秒数（powerMonitor）—— 人走了，屏幕还亮着放视频时唯一可信的信号
 *   口头宣告   「我出门了」「我不在电脑前」—— 人还在但马上要走时，比 idle 更早、更准
 *
 * 三档：
 *   here  人在（刚有输入 / 刚说过话）—— 三条通道都放行
 *   away  暂时走开（≥ AWAY_MS 无输入）—— 不主动搭话，但保留「回来时欢迎一句」
 *   gone  确实不在（≥ GONE_MS 无输入，或口头宣告离开）—— 完全闭嘴，只在回来时说话
 *
 * 刻意做成纯函数 + 一个极小的状态壳：node:test 里不启 Electron 也能把每个分支跑一遍。
 */

const AWAY_MS = 5 * 60 * 1000    // 5 分钟没动静 → 暂时走开
const GONE_MS = 30 * 60 * 1000   // 30 分钟没动静 → 确实不在
const GRACE_MS = 90 * 1000       // 口头宣告离开后，看到「有人回来了」至少要隔这么久才作数（防自己手抖碰到）
/** 0.54.9 刚说过话也算「人在」。主人 11-12 傍晚实锤：
 *  16:35:11 与 16:36:20 他连聊两轮（日志两条 [assistant] 回复），16:36:31 系统却判
 *  「欢迎回来（离开 103 分钟）」——上半句注释一直写着「here 人在（刚有输入 / 刚说过话）」，
 *  但 classify 只读 idle，lastUserAt 根本没接线：说话这个最硬的在场证据被白白丢掉。
 *  他坐在电脑前打字，判定还停在 gone，于是「刚聊完天就欢迎他回来」。 */
const TALK_MS = 5 * 60 * 1000

/** 0.54.10 「屏幕在用」证据的有效期（主人 18:08「这种就别判定为离开啊」）。
 *  全屏开着 / 系统在出声 = 他在看视频或玩游戏，手不动也是人在。
 *  但人会挂着视频走开（B 站自动连播能一直有声），所以这条证据最多撑 3 小时——
 *  期间没有任何真实交互（键鼠/说话）就按 idle 口径回落，别让一个挂着的播放器
 *  把「他真走了」整夜盖住（QQ 找他那条路会一起哑掉）。 */
const IN_USE_MAX_MS = 3 * 60 * 60 * 1000

/** 0.55.0 留白回合的「离开」门槛（15 分钟）——比欢迎链的 AWAY_MS（5 分钟）宽，
 *  因为「暂时走开」值得迎一句，但不值得立刻当她一个人在家。数字留在这里当**唯一出处**，
 *  别再在 presenceState.js 里另写一个字面量（两套阈值各写各的正是上一轮漏接的土壤）。 */
const BLANK_AWAY_MS = 15 * 60 * 1000

/** 「我出门了」类：主动宣告离开 */
const LEAVE_WORDS = [
  '出门', '出去', '走了', '我走', '下楼', '上去一下', '离开', '不在电脑', '不在电脑前',
  '不在座位上', '离开一下', '出去一趟', '外出', '去上班', '上班去', '去公司', '去见',
  '晚点回来', '一会儿回来', '一会回来', '迟点回来', '待会回来', '晚点回', '可能晚回',
  '先出去', '我出去', '我要出去', '得出去', '准备出去',
  '坐车', '要走了', '该走了', '准备走了', '得走了', '走了啊', '我去了',
  '出かける', '外出', '出かけてくる', 'ちょっと出', '席を外', 'いない', '留守',
  'going out', 'be right back', 'brb', 'away from'
]

/** 「我回来了」类：主动宣告回来 */
const RETURN_WORDS = [
  '回来了', '回来啦', '到家', '我回', '刚回', '回到了', '我到了家', '进门',
  'ただいま', '帰ってきた', '戻った', '帰宅',
  "i'm back", 'im back', 'i am back', 'back home'
]

/** 「我出门了」→ true。问句、以及「别出门」这类否定祈使句都排除 */
function didDeclareLeave (text, parsed = require('./presenceDeclaration').parse(text)) {
  return parsed.kind === 'leave'
}

/** 「我回来了」→ true */
function didDeclareReturn (text) {
  return require('./presenceDeclaration').parse(text).kind === 'return'
}

/**
 * 纯判定：给定空闲毫秒与「是否被口头宣告离开」，返回 here/away/gone
 * @param {number} idleMs
 * @param {boolean} declaredAway
 * @param {number} [talkedMs] 距主人最后一条消息的毫秒数（-1/未传 = 没有对话证据）。
 *   0.54.9：TALK_MS 内说过话 → here。口头宣告离开仍优先（他可能临走在手机上发最后一句）。
 * @param {boolean} [inUse] 屏幕正在被用（全屏开着 / 系统在放声音）。0.54.10：看视频、玩游戏
 *   手不动也是人在——这条只在有真实交互兜底的窗口内才为 true，上限由 IN_USE_MAX_MS 管。
 */
function classify (idleMs, declaredAway, talkedMs, inUse) {
  const idle = Number(idleMs)
  const t = Number.isFinite(idle) && idle > 0 ? idle : 0
  if (declaredAway) return 'gone'      // 说了走，就是走，哪怕手抖碰了一下键鼠
  const talked = (talkedMs == null || talkedMs === '') ? NaN : Number(talkedMs)
  // 0.85.0：null 以前会被 Number() 变成 0 = 「刚刚说过话」→ 永远判 here（验收时踩到）。
  // null/'' 与「未传」同义（没有对话证据），只有真正的数字才算证据。
  if (Number.isFinite(talked) && talked >= 0 && talked < TALK_MS) return 'here'
  if (inUse === true) return 'here'
  if (t >= GONE_MS) return 'gone'
  if (t >= AWAY_MS) return 'away'
  return 'here'
}

/* ───────────── 0.86.0（第二轮 A1）在场信号适配：唯一一处「三态」翻译 ─────────────
 * 两套状态并存是历史事实，不靠猜：
 *   presenceState.state()  → 'present' | 'gaming' | 'away'   （模型路由/行为自由度总开关）
 *   presence.classify()    → 'here' | 'away' | 'gone'        （欢迎链档位）
 * missing 的状态机只认 present/away/gaming，其中 gaming = 让位不清账（挂机进全屏游戏，
 * 他在玩不是不在；回来判定等 present）。
 *
 * 0.85.0 及之前的缺陷：宿主写 `presenceState().name`——字符串没有 .name，undefined 被
 * missing 的 `|| 'present'` 兜底，于是 missing 永远收到 present，离开/回来事件一次都没
 * 成立过（新版欢迎因此没有真实事件来源）。这里做唯一一次显式映射；
 * 无效输入不伪装成在场，也不推进状态机。
 */
const SIGNAL_MAP = {
  present: 'present',
  here: 'present',
  away: 'away',
  gone: 'away',      // gone 是「更久的不在」，对 missing 就是不在（档位差异归欢迎链自己管）
  gaming: 'gaming',
  /* 0.90.0（DC 任务书 C）：「弱在场」= 全屏/音频/听感撑出来的 present，但没有新鲜键鼠证据。
     16:14/17:25 实锤：人不在、视频连播或系统在响 → 三态判 present → missing 把它当
     「回来了」确认 → 凭空出现回来候选。弱证据可以证明「屏幕在被用」，不能证明
     「人回到了电脑前」——对离开/回来状态机它只配「保持现状」（同 gaming 让位口径）。 */
  'present-weak': 'present-weak',
  unknown: 'unknown',
  sleeping: 'sleeping'
}

/** 纯函数：原始信号 → { state, ok, raw, why }。state 为空串表示没有可用状态 */
function adaptSignal (raw) {
  const key = typeof raw === 'string' ? raw.trim().toLowerCase() : ''
  const hit = SIGNAL_MAP[key]
  if (hit) return { state: hit, ok: true, raw, why: '' }
  return { state: '', ok: false, raw, why: 'invalid:' + String(raw) }
}

/**
 * 注入式读取器：读原始信号 → 适配 → 给 missing。无效输入**保留上一个有效状态**
 * （既不凭空判离开，也不假装在场），同一原因只诊断一次，避免 30s 一 tick 刷屏。
 */
function signalReader (rawGet, log) {
  const warn = typeof log === 'function' ? log : () => { }
  let lastGood = 'unknown'
  let lastWhy = ''
  return function read () {
    let raw
    try {
      raw = typeof rawGet === 'function' ? rawGet() : rawGet
    } catch (e) {
      const why = 'read-failed:' + ((e && e.message) || 'unknown')
      if (why !== lastWhy) { lastWhy = why; warn('[presence] 在场信号读取失败（保留上一个状态 ' + lastGood + '）：' + why) }
      return lastGood
    }
    const r = adaptSignal(raw)
    if (!r.ok) {
      if (r.why !== lastWhy) { lastWhy = r.why; warn('[presence] 无效在场状态（保留上一个状态 ' + lastGood + '）：' + r.why) }
      return lastGood
    }
    lastGood = r.state
    lastWhy = ''
    return lastGood
  }
}

function createPresence ({ idleSec, inUse, inputFacts, sleepState, log = () => { }, now = () => Date.now() }) {
  let declaredAway = false
  let declaredAt = 0
  /** 软离开：判读器只判出「暗示」（「先忙了」「手机快没电了先这样」）时用。
   *  不直接锁死成 gone——那种话也可能是「我看完这集再说」，
   *  只在她确实一段时间没动键鼠时才当 away。 */
  let softAway = false
  let lastUserAt = 0
  let lastLocalAt = 0
  let leaveEvidence = null
  let context = { dir: '', roleId: '' }
  let messageSeq=0,lastDeclaration=null
  function setContext ({ dir = '', roleId = '' } = {}) {
    if (context.dir === dir && context.roleId === roleId) return
    context = { dir, roleId }; declaredAway = false; declaredAt = 0; leaveEvidence = null; lastLocalAt = 0; lastUserAt = 0;softAway=false;messageSeq++;lastDeclaration=null
    if (dir) {
      try {
        const p = require('node:path').join(dir, 'pc', 'presence-declaration.json')
        const e = JSON.parse(require('node:fs').readFileSync(p, 'utf8'))
        if(e.source==='user-declaration'&&(!e.declarationVersion||!e.text||!didDeclareLeave(e.text))){
          leaveEvidence={...e,grade:'unknown',status:'unverified',reviewReason:'legacy-or-invalid-declaration'}
          saveDeclaration();return
        }
        if ((!e.status||e.status==='away') && e.grade==='confirmed' && e.roleId === roleId && e.dir === dir && e.expiresAt > now() && e.at <= now()) {
          leaveEvidence = e; declaredAway = true; declaredAt = e.at
        }
      } catch { }
    }
  }
  function saveDeclaration () {
    if (!context.dir) return
    try {
      const fs = require('node:fs'), path = require('node:path')
      const p = path.join(context.dir, 'pc', 'presence-declaration.json')
      fs.mkdirSync(path.dirname(p), { recursive: true })
      fs.writeFileSync(p + '.tmp', JSON.stringify(leaveEvidence || {})); fs.renameSync(p + '.tmp', p)
    } catch (e) { log('[presence] 声明保存失败: ' + e.message) }
  }
  function facts () { try { return typeof inputFacts === 'function' ? inputFacts() : null } catch { return null } }
  /** 0.54.10 最近一次真实交互（键鼠/说话）：inUse 证据的衰减锚点。
   *  启动即算一次——程序是他开的，默认人在。 */
  let lastTouchAt = 0
  /** 0.55.0 档位留痕：翻档那次必须写清「凭什么」——挂机几晚验收全靠这几行
   *  （否则只能看欢迎语猜判定，0.54.9 就是这么绕了一整圈的假象） */
  let lastState = ''
  const inUseFn = typeof inUse === 'function' ? inUse : null

  function idleMs () {
    try {
      const v = typeof idleSec === 'function' ? Number(idleSec()) : NaN
      return Number.isFinite(v) && v >= 0 ? v * 1000 : -1
    } catch { return -1 }
  }

  /** 当前档位（每次调用现算，不做缓存——powerMonitor 的读数本来就很便宜） */
  function get () {
    const t = now()
    const idle = idleMs()
    const input = facts()
    const humanAt = input && input.available && Number(input.humanAt) <= t ? Number(input.humanAt) : 0
    let sleep = null
    try { sleep = typeof sleepState === 'function' ? sleepState() : null } catch { }
    const sleeping = !!(sleep && (sleep.sleepArmed || Number(sleep.sleepUntil) > t))
    if (leaveEvidence && (t < leaveEvidence.at || t >= leaveEvidence.expiresAt)) {
      declaredAway = false; leaveEvidence = null; declaredAt = 0; saveDeclaration()
    }
    // 键鼠真动过（30 秒内）= 真实交互，刷新衰减锚点
    if (humanAt) lastTouchAt = Math.max(lastTouchAt, humanAt)
    // 口头宣告离开后，只有「隔了宽限期还在持续有输入」才算人真回来了（防她自己碰一下鼠标就撤销）
    if (!sleeping && declaredAway && humanAt > Math.max(declaredAt + GRACE_MS,lastLocalAt + GRACE_MS)) {
      declaredAway = false
      if (leaveEvidence) leaveEvidence = { ...leaveEvidence, status: 'returned', returnAt: humanAt, returnSource: 'os-unflagged' }
      saveDeclaration()
      log('[presence] 检测到键鼠活动，撤销「离开」宣告')
    }
    /* 0.54.10 屏幕在用（全屏 / 系统出声）：看视频、玩游戏手不动也是人在。
       但证据会衰减：超过 IN_USE_MAX_MS 没有真实交互，就不再撑「他在」——
       挂着的播放器不能替一个已经走开的人值班。 */
    let using = false
    if (inUseFn) {
      try { using = inUseFn() === true && lastTouchAt > 0 && t >= lastTouchAt && t - lastTouchAt < IN_USE_MAX_MS } catch { using = false }
    }
    let state = classify(idle, declaredAway, lastUserAt ? t - lastUserAt : -1, using)
    // 0.96.0 Quiet/idle and device activity are not a departure or a confirmed user.
    const localFresh = lastLocalAt > 0 && t >= lastLocalAt && t - lastLocalAt < TALK_MS
    const humanFresh = humanAt > 0 && t - humanAt < AWAY_MS
    if (sleeping) state = 'gone'
    else if (declaredAway) state = 'gone'
    else if (localFresh || humanFresh || using) state = 'here'
    else state = 'unknown'
    // 软离开只压到 away：不拦看屏（看片手不动是常态），但足够拦住碎碎念和黏人
    if (state === 'here' && softAway && idle >= AWAY_MS) state = 'away'
    const returnSignal = sleeping ? 'sleeping' : declaredAway ? 'away' : (localFresh || humanFresh) ? 'present' : 'unknown'
    return { state, returnSignal, idleMs: idle, declaredAway, soft: softAway, since: declaredAt, lastUserAt, lastLocalAt,
      inUse: using, sleeping, input, leaveEvidence, roleId: context.roleId, workspace: context.dir,messageSeq,lastDeclaration }
  }

  /** 只看状态字符串，给各通道做门禁用 */
  function state () { return get().state }

  /**
   * 用户说了一句话 → 解析是不是在宣告离开/回来。
   * 注意：任何用户消息都算「他在这里」（哪怕宣告离开，也是此刻还在）——
   * 所以 lastUserAt 一定更新，只是同时把 declaredAway 置上。
   */
  function noteUserMessage (text, opts = {}) {
    const t = now()
    lastUserAt = t
    messageSeq++
    const parsed=require('./presenceDeclaration').parse(text)
    lastDeclaration={...parsed,messageSeq,at:t,channel:opts.channel||'desktop',roleId:context.roleId,workspace:context.dir}
    const local = !['im','remote'].includes(opts.channel)
    if (local) { lastLocalAt = t; lastTouchAt = t }
    if(local && parsed.kind==='correction'){retractAway('explicit-no-departure');return 'correction'}
    if (local && parsed.kind==='return') {
      if (declaredAway) log('[presence] 主人说回来了，解除离开状态')
      declaredAway = false
      declaredAt = 0
      if (leaveEvidence) leaveEvidence = { ...leaveEvidence, status: 'returned', returnAt: t, returnSource: 'user-declaration' }
      saveDeclaration()
      return 'return'
    }
    if (didDeclareLeave(text,parsed)) {
      if (!declaredAway) log('[presence] 主人说出门了，进入离开状态')
      declaredAway = true
      declaredAt = t
      leaveEvidence = { id: require('node:crypto').randomUUID(), at: t, expiresAt: t + 24 * 3600e3,
        source: 'user-declaration', grade: 'confirmed', status:'away', declarationVersion:2,text:String(text).slice(0,500),messageSeq,channel: opts.channel || 'desktop', ...context }
      saveDeclaration()
      return 'leave'
    }
    // 说了话就说明人在，但不撤销口头的离开宣告（可能是临走前最后一句 / 手机上发的）
    return ''
  }

  function reset () { declaredAway = false; declaredAt = 0; softAway = false; leaveEvidence = null; saveDeclaration() }

  /**
   * 外部直接宣告（0.36.0 语义判读用）。
   * 词表认得的是字面，判读器认的是意思——「车来了」「到公司了」词表全瞎，
   * 判读器认出来之后从这里补进来，效果跟当场说了「我出门了」一样。
   */
  function declareAway (by = 'judge', opts = {}) {
    const t = now()
    lastUserAt = t
    lastTouchAt = t
    // soft = 只判出「暗示」（「先忙了」「手机快没电了先这样」）：按 away 处理，
    // 不锁死 gone——那种话也可能是「我看完这集再说」，人不一定真走。
    if (opts && opts.soft) {
      if (!softAway) log('[presence] 记下软离开（' + by + '）')
      softAway = true
      return 'leave'
    }
    softAway = false
    if (declaredAway) return 'leave'
    declaredAway = true
    declaredAt = t
    leaveEvidence = { id: require('node:crypto').randomUUID(), at: t, expiresAt: t + 24 * 3600e3, source: by, grade: 'confirmed', ...context }
    saveDeclaration()
    log('[presence] 进入离开状态（' + by + ' 判定）')
    return 'leave'
  }

  /** 撤销离开（判读器认为不是要走，或者确认回来了） */
  function declareBack (by = 'judge') {
    const t = now()
    lastUserAt = t
    lastTouchAt = t
    softAway = false
    lastLocalAt = t
    if (!declaredAway) return ''
    declaredAway = false
    declaredAt = 0
    if (leaveEvidence) leaveEvidence = { ...leaveEvidence, status: 'returned', returnAt:t, returnSource:by }
    saveDeclaration()
    log('[presence] 解除离开状态（' + by + '）')
    return 'return'
  }

  function retractAway(by='correction'){
    declaredAway=false;declaredAt=0;softAway=false
    if(leaveEvidence)leaveEvidence={...leaveEvidence,status:'retracted',retractedAt:now(),retractionSource:by}
    saveDeclaration();return 'correction'
  }
  function messageToken(){return {messageSeq,...context}}
  function tokenValid(token){return !!token&&token.messageSeq===messageSeq&&token.dir===context.dir&&token.roleId===context.roleId}
  function applyInterpretation(j,token){
    if(!tokenValid(token)||!j||!lastDeclaration)return {ok:false,why:'stale-message'}
    // No model may promote rejected/unknown text into confirmed leave/return.
    // A soft hint may influence policy only; it never creates departure evidence.
    if(lastDeclaration.kind==='none'&&j.leave===1){softAway=true;return {ok:true,kind:'soft'}}
    return {ok:true,kind:'no-fact-change'}
  }

  return { get, state, noteUserMessage, declareAway, declareBack, retractAway,messageToken,tokenValid,applyInterpretation,reset, idleMs, setContext }
}

module.exports = {
  AWAY_MS, GONE_MS, GRACE_MS, TALK_MS, IN_USE_MAX_MS, BLANK_AWAY_MS,
  LEAVE_WORDS, RETURN_WORDS,
  didDeclareLeave, didDeclareReturn, classify,
  SIGNAL_MAP, adaptSignal, signalReader,
  createPresence
}
