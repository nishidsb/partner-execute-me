'use strict'
/**
 * interactionPref — 他说过的「怎么相处」，真的改变行为（第三轮主线 D；0.88.0 R4 重构）
 *
 * ── 修的是什么 ──────────────────────────────────────────────────
 * 0.87.0 只做到「提取 + 倍率」，三个已证实缺口：
 *   ① 没有适用范围：「以后工作时这类提醒少一点」被当成**全局**少提醒，
 *      下班在家也照收着——他不是这个意思；
 *   ② 纠正与否定处理不了：「其实你可以多说一点」在原偏好上不生效（被判成短句）、
 *      「以后不要少提醒我」被反向提取成「少提醒」；
 *   ③ question / greeting 有存储定义但没有消费者——「已完成能力」名不副实。
 *
 * ── 现在的规则（全部确定性，不猜语气） ────────────────────────
 *   · 一条偏好 = 作用面 + 方向 + **适用场景** + 来源原话/时间 + 是否长期 + 被谁替代。
 *   · 只从「明确祈使 + 持续语境」提取；没有持续语境、或带假设/引述/反问的一律不落盘。
 *   · 否定要认：「不要少提醒」= 别再减 = more；双重否定不反着想。
 *   · 纠正要认：「其实你可以多说一点」「恢复以前那样」作用于**刚才那条**（同作用面），
 *     不需要再说一遍场景。
 *   · 撤销：「算了，当我没说过」→ 写一条 action=reset（默认行为恢复，历史留着）。
 *   · 场景由 sceneOf() 给（工作日白天=work / 全屏游戏=leisure / 其余 other），
 *     不确定就 other——other 不吃 work/leisure 的偏好，宁可保守。
 *
 * 纯逻辑 + 一个 JSON 文件；不做模型判定。
 */

const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')

const FILE = 'interaction-prefs.json'
const TTL_MS = 60 * 86400 * 1000
const MAX_ITEMS = 40

/** 作用面：只覆盖「打扰」，不碰问答本身 */
const SCOPES = {
  nudge: '提醒/催促',
  proactive: '主动开口',
  question: '追问',
  greeting: '问候'
}

/** 适用场景（识别不确定时用 other，保守） */
const SCENES = {
  any: '任何时候',
  work: '工作时',
  leisure: '休息时',
  other: '说不好'
}

/* 持续语境：没有这些词就当成「此刻」而不是长期偏好 */
const SUSTAIN_RE = /(以后|最近|这阵子|这几天|这段时间|工作时|上班时|我忙的?时候|平时|一般|一直|往后)/u
/* 明确未来/习惯性要求视为持续到用户改口；短期措辞仍走 60 天过期。 */
const DURABLE_RE = /(以后|往后|今后|长期|一直|始终|总是|每次|平时|一般)/u
const TEMPORARY_RE = /(最近|这阵子|这几天|这段时间)/u
/* 时间状语：显式“工作/上班/休息 + 时/的时候/时间”无条件判时段；
   “期间/中/阶段/那会儿”必须像裸时段词一样后接偏好祈使/方向副词+偏好动作才判时段，
   避免“工作中的事/上班中的穿搭/休息中心的事/工作期间的安排”等话题误伤，保守 any。 */
const PREF_TIME_TAIL = '(?:了|啦)?[，,、\\s]*(?:尽量|最好|请|可以|要|就|也|都|还是|记得|千万|一定|麻烦你?|请你?|先)*\\s*(?:别再|先别|不要|不用|不必|不再|别|(?:多|少)(?:一点|一些)?(?:提醒|催我|催|找我|追问|问|关心|打扰|弹窗|叫我|说|讲|聊|分享|主动|安静|闭嘴|说话))'
const TIME_WORD_EXPLICIT = '(?:(?:的)?(?:时候|时间)|时)'
const TIME_WORD_GATED = '(?:期间|中|阶段|那会儿)'
const WORK_RE = new RegExp('(?:(?:工作|上班)' + TIME_WORD_EXPLICIT + '|(?:工作|上班)' + TIME_WORD_GATED + PREF_TIME_TAIL + '|在(?:工作|上班|忙)|办公|加班|开会|写代码|赶工|(?<!在我)忙的?时候|做事的时候|(?:上班|工作)' + PREF_TIME_TAIL + ')', 'u')
const LEISURE_RE = new RegExp('(?:休息' + TIME_WORD_EXPLICIT + '|休息' + TIME_WORD_GATED + PREF_TIME_TAIL + '|下班|放假|周末|玩的时候|闲着(?:的时候|时)|摸鱼|睡前|休息' + PREF_TIME_TAIL + ')', 'u')
/* 引述别人的话：不是他对角色的要求 */
const QUOTE_RE = /(他说|她说|他们说|别人说|同事说|朋友说|我妈说|我爸说|老板说|有人跟我说|他让我|她让我)/u
/* 假设/反问：不落成长期偏好 */
const HYPOTHETICAL_RE = /(如果|假如|要是|万一|假设)[^。！？]{0,24}(说|让|叫|要求)|会怎样|会怎么办|是不是就/u
/* 纠正：作用于刚才那条偏好 */
const CORRECT_RE = /(其实|不过|话说回来|刚刚|刚才|前面|说错|收回|改一下)/u
/* 撤销 */
const REVOKE_RE = /(算了|当我没说过|当我没说|取消|撤销|恢复(以前|原来|之前)?那样|改回(以前|原来|之前)?)/u
/* 显式撤销动词压过“安静”等瞬时护栏；但“别/不要取消…”仍是否定，不算撤销。 */
const EXPLICIT_REVOKE_RE = /(取消|撤销|恢复(?:以前|原来|之前)?那样|改回(?:以前|原来|之前)?)/u
const NEGATED_REVOKE_RE = /(?:先别|别再|别|不要|不用|不必|不想|不能|不许|不准|不需要|无需)(?:再|急着|马上)?[^，。！？；,]{0,4}(?:取消|撤销|改回|恢复)/u
const PREFERENCE_TARGET_RE = /(?:模式|设置|偏好|要求|约定|规则|限制|设定|习惯|约束)/u
const isExplicitRevoke = (t) => EXPLICIT_REVOKE_RE.test(t) && PREFERENCE_TARGET_RE.test(t) && !NEGATED_REVOKE_RE.test(t)
/* 忙/换题/当下停止：不是对长期相处规则的纠正或撤销 */
const TRANSIENT_RE = /(换题|换个话题|别问了|别追|别说了|闭嘴|别吵|安静|先别|我(?:有点|在)?忙(?!完|好|结束)|停一下)/u

/* 提取规则：祈使 + 对象。顺序即优先级。 */
const RULES = [
  /* 双否要先于单否命中：「不要少提醒」不是「少提醒」 */
  { re: /(不要|别|不用|别再)[^，。！？]{0,4}(少|减少|降低)[^，。！？]{0,6}(提醒|打扰|催我|叫我|找我|弹窗)/u, scope: 'nudge', action: 'more', why: '别减少提醒' },
  /* 「别不找我」是双重否定=多找我，不能被下面的单否吞掉。 */
  { re: /(?:不要|别|不用|别再)(?:再|老是|老|总|总是|一直|经常)?不(?:再|用)?(?:多|来)?找我/u, scope: 'nudge', action: 'more', why: '别不找我' },
  /* 礼貌/顾虑谓词支配的否定：否定词后可带程度/频率副词与“对我/跟我/给我/和你…”介词短语，
     礼貌/顾虑谓词可带“我/麻烦我/给我添麻烦”等宾语补语；后面正向“多+对象”是请求 → more，排在泛单否前。 */
  { re: /(?:不必|不要|不用|别再|别|少)(?:太|过于|这么|那么|老是|总是|总|一直|经常|常常)*(?:[跟对和给与同向为替][我你他她])?(?:太|过于|这么|那么|老是|总是|总|一直|经常|常常)*(?:不好意思|害羞|见外|拘束|拘谨|局促|扭捏|腼腆|矜持|生分|外道|多礼|客气|怕麻烦|嫌(?:我|你)?(?:烦|麻烦)|担心|害怕|不敢|不愿|怕|过意不去|放在心上|介意|在意|在乎)(?:给我添麻烦|给你添麻烦|麻烦我|麻烦你|添麻烦|麻烦|我|你)?[，,、\s]*多(?:提醒|催我|催|找我|找你|打扰|弹窗|叫我)/u, scope: 'nudge', action: 'more', why: '多提醒' },
  /* 否定直接修饰动作：找我与提醒/打扰/催我/叫我/弹窗一视同仁，中间允许任意不含标点的自然状语（≤20 字）与“多”，排在正向 more 前。 */
  { re: /(?:别再|不必|不要|不用|别|少|减少)[^，。！？；;,.]{0,20}?(?:多)?(?:提醒|打扰|催我|催|找我|叫我|弹窗)/u, scope: 'nudge', action: 'less', why: '少提醒' },
  { re: /(提醒|打扰|催)[^，。！？]{0,6}(少一点|少些|少来|别来|不要)/u, scope: 'nudge', action: 'less', why: '少提醒' },
  { re: /(多提醒|多催|多找我)/u, scope: 'nudge', action: 'more', why: '多提醒' },
  { re: /(提醒|叫我|找我)[^，。！？]{0,4}(多一点|勤一点|频繁一点)/u, scope: 'nudge', action: 'more', why: '多提醒' },
  { re: /(别|不要|少)[^，。！？]{0,6}(问|追问|盘问|打听)/u, scope: 'question', action: 'less', why: '少追问' },
  { re: /(多问|追问多|多关心我)/u, scope: 'question', action: 'more', why: '多问一点' },
  { re: /(安静|静一点|别说话|少说话|少打扰)/u, scope: 'proactive', action: 'less', why: '安静一点' },
  { re: /(多说|多讲|多聊|多分享|主动一点|活泼一点)/u, scope: 'proactive', action: 'more', why: '多说一点' },
  { re: /(别|不用|不要)[^，。！？]{0,6}(打招呼|问好|迎我)/u, scope: 'greeting', action: 'less', why: '少打招呼' },
  { re: /(多打招呼|主动问好|每次回来.*(说|迎))/u, scope: 'greeting', action: 'more', why: '多打招呼' }
]

/*
 * All four interaction surfaces share the same polarity pass.  Keeping this
 * separate from the legacy RULES table is intentional: the table is part of
 * the on-disk/consumer contract, while this pass resolves the Chinese scope
 * and polarity before a narrower historical rule can accidentally win (for
 * example “别不好意思追问我” must be more-question, not less-question).
 */
const POLITE_NEGATION_RE = /(?:别|不要|不用|不必|无须|无需|少)[^，。！？；;]{0,14}(?:客气|不好意思|害羞|见外|拘束|拘谨|局促|扭捏|腼腆|生分|外道|怕麻烦|嫌(?:我|你)?(?:烦|麻烦)|担心|害怕|不敢|不愿|怕|过意不去|介意|在意|在乎)/u
const OBLIGATION_RE = /(?:别|不要|不用|不必|无须|无需)[^，。！？；;]{0,5}(?:忘(?:了|记)?|记得|忘记)[^，。！？；;]{0,16}/u
const OPPOSITE_QUANTITY_RE = /(?:别|不要|不用|不必|无须|无需)[^，。！？；;]{0,4}(?:少|减少|降低)/u
/* Keep the second negation adjacent to the requested action.  A broad
   “别…不…” match misread ordinary adverbs such as 动不动/不方便 as a double
   negative and flipped direct-less requests into more. */
const DOUBLE_NEGATIVE_RE = /(?:别|不要|不用|不必|无须|无需)[^，。！？；;]{0,4}(?:不(?:再|要|用)?)(?:多|少|找|提醒|催|问|追问|说|聊|打招呼|问好|关心|叫|弹窗)/u
const POLARITY_NEGATIVE_RE = /(?:别|不要|不用|不必|无须|无需|少|减少|降低|安静|静一点)/u
const POLARITY_POSITIVE_RE = /(?:多|主动|勤一点|频繁一点|积极一点|热情一点|经常|每次|总是)/u

function structuredRule (t) {
  const has = (re) => re.test(t)
  /* Explicit object words take precedence over broad “说/问” cues. */
  const nudge = /提醒|催我|催促|打扰|弹窗|叫我|找我/u
  const question = /追问|问问?我|盘问|打听|多关心我|关心我/u
  const greeting = /打招呼|打声招呼|问好|迎我|问候|早安|晚安|回来|进门|回家/u
  const proactive = /自语|搭话|聊天|多聊|多分享|多说|说说话|说话|讲讲|安静|静一点/u

  let scope = null
  if (has(nudge)) scope = 'nudge'
  else if (has(question)) scope = 'question'
  /* A return/home cue plus a speaking cue is a greeting request.  Without a
     return cue, ordinary “多说/多聊” stays on proactive. */
  else if (has(/打招呼|打声招呼|问好|迎我|问候|早安|晚安/u) ||
      (has(/回来|进门|回家/u) && has(/说|讲|聊/u))) scope = 'greeting'
  else if (has(proactive)) scope = 'proactive'
  if (!scope) return null

  const target = {
    nudge: '提醒',
    question: '多问一点',
    proactive: '多说一点',
    greeting: '多打招呼'
  }

  /* “别忘了/不要忘了” and “别不…” are obligations/double negatives. */
  if (has(OBLIGATION_RE) || has(OPPOSITE_QUANTITY_RE) || has(DOUBLE_NEGATIVE_RE)) {
    return { scope, action: 'more', why: target[scope] }
  }
  /* A politeness/hesitation negation governs the following positive action,
     even where “多” is omitted: “别不好意思追问我”. */
  if (has(POLITE_NEGATION_RE)) {
    return { scope, action: 'more', why: target[scope] }
  }

  /* Direct negative/quantity requests are less.  Check this before a generic
     positive cue so “不要多提醒我” cannot become more. */
  if (has(POLARITY_NEGATIVE_RE)) {
    return { scope, action: 'less', why: scope === 'proactive' ? '安静一点' : scope === 'question' ? '少追问' : scope === 'greeting' ? '少打招呼' : '少提醒' }
  }
  if (has(POLARITY_POSITIVE_RE)) {
    return { scope, action: 'more', why: target[scope] }
  }
  return null
}

const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0)
const txt = (v) => String(v == null ? '' : v).replace(/\s+/g, ' ').trim()
const legacyRetentionOf = (item) => {
  const evidence = txt(item && item.evidence)
  return evidence && DURABLE_RE.test(evidence) && !TEMPORARY_RE.test(evidence)
    ? 'until-superseded'
    : 'temporary'
}
const retentionOf = (item) => {
  if (item && item.retention === 'until-superseded') return 'until-superseded'
  if (item && item.retention === 'temporary') return 'temporary'
  // Old records have no retention field. Infer only from their preserved
  // original wording; missing/unclear evidence keeps the historical TTL.
  if (item && !Object.prototype.hasOwnProperty.call(item, 'retention')) return legacyRetentionOf(item)
  return 'temporary'
}
const withLegacyRetention = (item) => {
  if (!item || typeof item !== 'object' || Array.isArray(item) || Object.prototype.hasOwnProperty.call(item, 'retention')) return item
  return { ...item, retention: legacyRetentionOf(item) }
}
const expiredAt = (item, now) => retentionOf(item) !== 'until-superseded' && now - num(item && item.at) > TTL_MS
const activeAt = (item, now) => !!item && !item.supersededBy && !expiredAt(item, now)

let seq = 0
function newId (now) { return 'p' + String(now || Date.now()) + '-' + (++seq) }

/**
 * 现在的场景（保守：不确定就是 other）。
 * 规则写死在这里，日志/面板都要能解释「为什么这条偏好此刻生效/不生效」。
 * @param {{hour:number, weekday:number, gaming?:boolean, fullscreen?:boolean}} o
 *        weekday 0=周日 … 6=周六
 */
function sceneOf (o) {
  const x = o || {}
  if (x.gaming || x.fullscreen) return 'leisure'
  const hour = num(x.hour)
  const wd = num(x.weekday)
  const workday = wd >= 1 && wd <= 5
  if (workday && hour >= 9 && hour < 18) return 'work'
  if (workday && hour >= 18 && hour <= 23) return 'leisure'
  if (!workday) return 'leisure'
  return 'other'
}

function sceneFromText (t) {
  if (LEISURE_RE.test(t)) return 'leisure'
  if (WORK_RE.test(t)) return 'work'
  return 'any'
}

/** 宿主用：按真实时钟 + 传进来的环境事实判场景（判定规则仍在 sceneOf，单测不碰时钟） */
function sceneNow (o) {
  const x = o || {}
  const d = x.date instanceof Date ? x.date : new Date()
  return sceneOf({ hour: d.getHours(), weekday: d.getDay(), gaming: !!x.gaming, fullscreen: !!x.fullscreen })
}

/** 宿主实时场景：时钟 + 调用方给的 gaming + 真实全屏探测；探测失败保守按 false，保持原行为。 */
function liveSceneNow (o) {
  const x = o || {}
  let fullscreen = x.fullscreen === true
  if (!fullscreen) {
    try { fullscreen = !!require('../fullscreen').isFull() } catch { fullscreen = false }
  }
  return sceneNow({ date: x.date, gaming: !!x.gaming, fullscreen })
}

/** 这条偏好是否适用于当前场景 */
function appliesTo (item, scene) {
  const s = String((item && item.scene) || 'any')
  if (s === 'any') return true
  return s === String(scene || 'other')
}

/**
 * 从一句话里提取偏好。没有明确祈使就返回空数组（绝不猜）。
 * @param {string} text
 * @param {{items?:Array, now?:number}} ctx 现有偏好（纠正/撤销要用它）
 * @returns {Array<{scope, action, scene, label, evidence, why}>}
 */
function extract (text, ctx) {
  const instruction = require('../../shared/memoryRevision.cjs').currentInstruction(txt(text))
  const t = txt(instruction)
  if (/^[「“"『>]/.test(t)) return []
  if (!t || t.length > 200) return []
  const x = ctx || {}
  const items = Array.isArray(x.items) ? x.items : []
  const now = num(x.now) || Date.now()
  const live = items.filter((i) => activeAt(i, now))
  if (QUOTE_RE.test(t)) return []          // 「他说让我少说话」不是他的要求
  if (HYPOTHETICAL_RE.test(t)) return []   // 「如果我说少提醒，你会怎样」
  /* “别/不要取消……” is a refusal to revoke the existing preference, not a
     new less/more request.  Keep this guard ahead of scope/polarity parsing,
     including when a leading “以后” would otherwise make it look sustained. */
  if (NEGATED_REVOKE_RE.test(t)) return []

  const sustained = SUSTAIN_RE.test(t)
  const scene = sceneFromText(t)
  const out = []

  /* 撤销：只作用于「最近改过的那一条」，避免一句话把所有偏好清空 */
  if (REVOKE_RE.test(t) && !/(少|多)/.test(t) && (!TRANSIENT_RE.test(t) || isExplicitRevoke(t))) {
    const last = live.slice().sort((a, b) => num(b.at) - num(a.at))[0]
    if (last) {
      out.push({
        scope: last.scope,
        action: 'reset',
        scene: last.scene || 'any',
        retention: retentionOf(last),
        label: (SCOPES[last.scope] || last.scope) + '：恢复默认',
        evidence: t.slice(0, 80),
        why: '撤销'
      })
    }
    return out
  }

  /* 纠正：「其实你可以多说一点」——短句、没有场景词，但有明确方向 + 刚才那条同面偏好 */
  const isCorrection = CORRECT_RE.test(t) ||
    (!sustained && !TRANSIENT_RE.test(t) && !sceneFromText(t).match(/^(work|leisure)$/) && live.length > 0 && t.length <= 24)
  let target = structuredRule(t)
  if (!target) {
    for (const r of RULES) {
      if (!r.re.test(t)) continue
      if (!target) target = { scope: r.scope, action: r.action, why: r.why }
      /* 同一作用面只取第一条命中的规则（双否规则已经排在前面） */
    }
  }
  if (!target) return []

  /* 有没有「刚刚那条」可以纠正：取该作用面最近的 live 条目 */
  const recentSame = live.filter((i) => i.scope === target.scope).sort((a, b) => num(b.at) - num(a.at))[0]
  if (!sustained && !isCorrection) return []       // 没有持续语境、也不是纠正 → 当下的话
  if (!sustained && isCorrection && !recentSame) return []  // 想纠正却没有可纠正的条目

  out.push({
    scope: target.scope,
    action: target.action,
    scene: isCorrection && !sustained && recentSame ? (recentSame.scene || 'any') : scene,
    retention: isCorrection && !sustained && recentSame
      ? retentionOf(recentSame)
      : (!TEMPORARY_RE.test(t) && DURABLE_RE.test(t) ? 'until-superseded' : 'temporary'),
    label: (SCOPES[target.scope] || target.scope) + '：' + target.why +
      (scene !== 'any' && !isCorrection ? '（' + (SCENES[scene] || scene) + '）' : ''),
    evidence: t.slice(0, 80),
    why: isCorrection ? '纠正' : '祈使'
  })
  return out
}

function fileOf (ws) { return ws ? path.join(ws, FILE) : '' }

function validItems (items) {
  return Array.isArray(items) && items.every(item => item && typeof item === 'object' && !Array.isArray(item) &&
    typeof item.id === 'string' && !!item.id && Object.hasOwn(SCOPES, item.scope) &&
    ['less', 'more', 'reset'].includes(item.action) && typeof item.at === 'number' && Number.isFinite(item.at) && item.at > 0 &&
    (item.scene === undefined || Object.hasOwn(SCENES, item.scene)) &&
    (item.retention === undefined || ['temporary', 'until-superseded'].includes(item.retention)) &&
    ['label', 'evidence', 'source', 'supersededBy'].every(key => item[key] === undefined || typeof item[key] === 'string') &&
    (item.supersededAt === undefined || typeof item.supersededAt === 'number' && Number.isFinite(item.supersededAt) && item.supersededAt >= 0))
}
function load (ws, options = {}) {
  const f = fileOf(ws)
  if (!f) return { ok: false, items: [], revision: null, reason: 'workspace-unavailable', error: '相处偏好工作区尚未就绪' }
  const io = options.fsApi || fs
  try {
    const raw = io.readFileSync(f, 'utf8')
    const j = JSON.parse(raw)
    if (!j || typeof j !== 'object' || Array.isArray(j) || !validItems(j.items)) {
      return { ok: false, items: [], revision: null, reason: 'invalid-ledger', error: '相处偏好账本格式无效，未作修改' }
    }
    // Normalize legacy records in memory. Reads do not rewrite the user's file;
    // the inferred value is persisted only alongside a later ordinary update.
    return { ok: true, items: j.items.map(withLegacyRetention), exists: true,
      revision: crypto.createHash('sha256').update(raw).digest('hex') }
  } catch (err) {
    if (err && err.code === 'ENOENT') return { ok: true, items: [], exists: false, revision: null }
    return { ok: false, items: [], revision: null, reason: 'read-failed', error: '相处偏好账本不可读或已损坏，未作修改' }
  }
}

function save (ws, st, options = {}) {
  const f = fileOf(ws)
  const current = load(ws, options)
  const fail = (reason, error) => ({ ok: false, committed: false, reason, error, items: current.items })
  if (!current.ok) return fail(current.reason, current.error)
  if (!st || !validItems(st.items)) return fail('invalid-update', '相处偏好改动格式无效，未作修改')
  if (Object.hasOwn(st, 'revision') && st.revision !== current.revision) {
    return fail('ledger-changed', '相处偏好已被更新，本次未覆盖新记录')
  }
  const io = options.fsApi || fs
  const now = num(options.now) || Date.now()
  // Keep every still-active preference (durable baseline, temporary overlay,
  // reset) ahead of inactive history; only the oldest inactive rows are trimmed.
  const indexed = st.items.map((item, index) => ({ item, index }))
  const keep = new Set(indexed.filter(x => activeAt(x.item, now))
    .sort((a, b) => num(b.item.at) - num(a.item.at) || b.index - a.index)
    .slice(0, MAX_ITEMS).map(x => x.index))
  for (let i = indexed.length - 1; i >= 0 && keep.size < MAX_ITEMS; i--) keep.add(i)
  const items = indexed.filter(x => keep.has(x.index)).map(x => x.item)
  let tempFile = ''
  try {
    io.mkdirSync(path.dirname(f), { recursive: true })
    tempFile = f + '.' + process.pid + '.' + crypto.randomUUID() + '.tmp'
    const raw = JSON.stringify({ items })
    io.writeFileSync(tempFile, raw, { encoding: 'utf8', flag: 'wx' })
    io.renameSync(tempFile, f)
    return { ok: true, committed: true, items, revision: crypto.createHash('sha256').update(raw).digest('hex') }
  } catch {
    if (tempFile) { try { io.unlinkSync(tempFile) } catch { } }
    return fail('save-failed', '相处偏好尚未可靠保存，请稍后重试')
  }
}

/**
 * 记下一条偏好。同作用面、场景重叠的旧条目退位（supersededBy），历史保留。
 * added/superseded describe committed changes only; failed candidates never
 * appear as successful additions. Existing load/save callers still get items.
 * @returns {{ok:boolean, committed:boolean, added:object|null, superseded:object|null, items:Array}}
 */
function apply (ws, item, o) {
  const opt = o || {}
  const now = num(opt.now) || Date.now()
  const st = load(ws, opt)
  const fail = (reason, error, items = st.items) => ({ ok: false, committed: false, reason, error, added: null, superseded: null, items })
  if (!st.ok) return fail(st.reason, st.error)
  if (!item || typeof item !== 'object' || !Object.hasOwn(SCOPES, item.scope) || !['less', 'more', 'reset'].includes(item.action)) {
    return fail('invalid-update', '相处偏好改动格式无效，未作修改')
  }
  const scene = SCENES[item.scene] ? item.scene : 'any'
  const action = ['more', 'reset'].includes(item.action) ? item.action : 'less'
  const retention = item.retention === 'until-superseded' || (action === 'reset' && item.retention !== 'temporary')
    ? 'until-superseded'
    : 'temporary'
  const rec = {
    id: newId(now),
    scope: String(item.scope || ''),
    action,
    scene,
    retention,
    label: String(item.label || '').slice(0, 60),
    evidence: String(item.evidence || '').slice(0, 100),
    source: String(opt.source || 'chat').slice(0, 20),
    at: now,
    sustained: !!item.sustained,
    supersededBy: '',
    supersededAt: 0
  }
  // Work on a new candidate, retaining the last durable state on any failure.
  const candidate = { ...st, items: st.items.map(old => ({ ...old })) }
  let superseded = null
  for (const old of candidate.items) {
    if (old.scope !== rec.scope || old.supersededBy) continue
    /* 场景重叠才退位：any 与任何场景都重叠，work 只覆盖 work/any */
    const os = old.scene || 'any'
    const overlap = os === 'any' || scene === 'any' || os === scene
    if (!overlap) continue
    // A temporary request is an overlay on an explicit durable baseline. Once
    // the overlay expires, the earlier preference becomes effective again.
    if (retention === 'temporary' && retentionOf(old) === 'until-superseded') continue
    old.supersededBy = rec.id
    old.supersededAt = now
    superseded = old
  }
  if (action === 'reset' && retention === 'temporary') {
    // Revoking a temporary overlay restores whatever was underneath; the
    // reset is kept as history but must not mask an active durable baseline.
    rec.supersededBy = 'revoked-temporary'
    rec.supersededAt = now
  }
  candidate.items.push(rec)
  const saved = save(ws, candidate, opt)
  if (!saved.ok) return fail(saved.reason, saved.error, saved.items)
  return { ...saved, added: rec, superseded }
}

/** 当前生效的那条（未退位、未过期、场景匹配、最新的） */
function currentOf (ws, scope, now, scene) {
  const t = num(now) || Date.now()
  const st = load(ws)
  const alive = st.items.filter((x) => activeAt(x, t) && x.scope === scope && appliesTo(x, scene))
  return alive.length ? alive[alive.length - 1] : null
}

/**
 * 这个作用面现在该怎么对待。
 * @returns {{level:'normal'|'less'|'more', mult:number, item:object|null, scene:string}}
 *   mult 是「间隔倍率」：less 拉长（少打扰），more 缩短。
 */
function allows (ws, scope, now, opts) {
  const o = opts || {}
  const scene = o.scene || 'any'
  const it = currentOf(ws, scope, now, scene)
  if (!it || it.action === 'reset') return { level: 'normal', mult: 1, item: it, scene }
  if (it.action === 'more') return { level: 'more', mult: 0.6, item: it, scene }
  return { level: 'less', mult: 2.5, item: it, scene }
}

/** 面板/日志用：当前所有生效偏好的一句话 */
function summary (ws, now, scene) {
  const t = num(now) || Date.now()
  const st = load(ws)
  const scopes = [...new Set(st.items.filter((x) => activeAt(x, t) && appliesTo(x, scene)).map((x) => x.scope))]
  return scopes.map((scope) => currentOf(ws, scope, t, scene)).filter(Boolean).map((x) => x.label).filter(Boolean)
}

module.exports = {
  FILE, TTL_MS, MAX_ITEMS, SCOPES, SCENES, RULES, SUSTAIN_RE, DURABLE_RE, TEMPORARY_RE,
  extract, load, save, apply, currentOf, allows, summary,
  sceneOf, sceneFromText, appliesTo,
  /* 0.92.0：sceneNow 补导出——assistant/index.js 的 question 作用面消费者在调
     pref.sceneNow({})，漏导出让那一行起整段 try 块每轮静默抛 TypeError（audit
    0.92.0 实锤抓到）：相处偏好的场景判定与后面的成果反馈提取全被吞。 */
  sceneNow, liveSceneNow
}
