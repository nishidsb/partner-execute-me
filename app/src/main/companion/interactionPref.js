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
/* 显式撤销动词压过“安静”等瞬时护栏；但“别/不要取消…”仍是否定，不算撤销。 */
const EXPLICIT_REVOKE_RE = /(取消|撤销|恢复(?:以前|原来|之前)?那样|改回(?:以前|原来|之前)?)/u
const NEGATED_REVOKE_RE = /(?:先别|别再|别|不要|不用|不必|不想|不能|不许|不准|不需要|无需)(?:再|急着|马上)?[^，。！？；,]{0,4}(?:取消|撤销|改回|恢复)/u
const PREFERENCE_TARGET_RE = /(?:模式|设置|偏好|要求|约定|规则|限制|设定|习惯|约束)/u
const isExplicitRevoke = (t) => EXPLICIT_REVOKE_RE.test(t) && PREFERENCE_TARGET_RE.test(t) && !NEGATED_REVOKE_RE.test(t)
/* 忙/换题/当下停止：不是对长期相处规则的纠正或撤销 */
const TRANSIENT_RE = /(换题|换个话题|别问了|别追|别说了|闭嘴|别吵|安静|先别|我(?:有点|在)?忙(?!完|好|结束)|停一下)/u

/* These are lexical action objects, not polarity rules. Every action below
 * goes through the same clause-local composer; there is no per-surface regex
 * fallback. Longest matches keep 问好/打声招呼/说说话 intact. */
const SURFACES = [
  { scope: 'greeting', re: /打(?:个|声)?招呼|问好|迎我|问候|早安|晚安/u },
  { scope: 'nudge', re: /提醒|催促|催(?:我)?|打扰|弹窗|叫我|找[我你]/u },
  { scope: 'question', re: /追问|盘问|打听|关心我|问(?!题|候|好)(?:问)?(?:我)?/u },
  { scope: 'proactive', re: /说说话|说话|搭话|自语|聊天|分享|讲讲|聊聊|主动一点|活泼一点|安静(?:一点)?|静一点|闭嘴|说(?!错|过)|讲|(?<!无)聊/u }
]
const POLITE_WORD_RE = /不好意思|害羞|见外|拘束|拘谨|局促|扭捏|腼腆|矜持|生分|外道|多礼|客气|嫌(?:我|你)?(?:烦|麻烦)|担心|害怕|不敢|不愿|过意不去|放在心上|介意|在意|在乎|怕/u
const NEGATIVE_WORD_RE = /不要|不用|不必|无须|无需|不需要|别再|别|不再|减少|降低|少/gu
const POSITIVE_WORD_RE = /多|主动|勤一点|频繁一点|积极一点|热情一点|经常|每次|总是/u
const MEMORY_WORD_RE = /忘记|忘了?|记得/u
const CURRENT_STOP_RE = /换题|换个话题|先别|停一下|(?:现在|今天|此刻|这会儿|眼下|暂时)[^，,。！？；;]{0,8}(?:别|不要|少|安静)/u
const STOP_RE = /别问了|别追(?:问)?了|别说了|闭嘴|别吵|我(?:有点|在)?忙(?!完|好|结束)/u
const RETURN_TIME_RE = /(?:回来|进门|回家)(?:的)?(?:时候|时)|每次(?:我)?(?:回来|进门|回家)|早晚/u
const ANY_SCENE_RE = /任何时候|不分时段|不论什么时候/u
const LIFETIME_DURABLE_RE = /以后|往后|今后|长期|始终|一直|平时|一般/u
const LABELS = {
  nudge: { more: '多提醒', less: '少提醒' },
  question: { more: '多问一点', less: '少追问' },
  proactive: { more: '多说一点', less: '安静一点' },
  greeting: { more: '多打招呼', less: '少打招呼' }
}

function clausesOf (text) {
  // A contrast/correction starts a new local operator scope even without a
  // comma. Ordinary adverbs such as 动不动/时不时 remain inside their clause.
  return text.replace(/(?=但是|但(?:别|不要|不用|多|少)|不过|不对|其实|而是|改成|改为)/gu, '，')
    .split(/[，,。！？；;、]/u).map(s => s.trim()).filter(Boolean)
}

function actionsOf (clause, greetingContext = false) {
  const hits = SURFACES.flatMap((rule, rank) => [...clause.matchAll(new RegExp(rule.re.source, 'gu'))]
    .map(m => ({ scope: rule.scope, word: m[0], at: m.index, end: m.index + m[0].length, rank })))
    .sort((a, b) => a.at - b.at || b.word.length - a.word.length || a.rank - b.rank)
  const out = []
  for (const hit of hits) {
    if (out.length && hit.at < out[out.length - 1].end) continue
    const scope = hit.scope === 'proactive' && greetingContext && /说|讲|聊|搭话/u.test(hit.word) ? 'greeting' : hit.scope
    out.push({ ...hit, scope })
  }
  return out
}

function negativeWords (text) {
  const words = [...text.matchAll(NEGATIVE_WORD_RE)]
  // Bare 不 is an operator only next to this action, not in the condition
  // 不方便 or adverbs 动不动/时不时. The longer tokens above already count 不再.
  const adjacent = text.match(/不(?:再|来|用|要)?(?:跟我|对我|给我)?(?:多|少)?$/u)
  if (adjacent && !words.some(m => adjacent.index >= m.index && adjacent.index < m.index + m[0].length)) words.push(adjacent)
  return words
}

function withoutPoliteNegation (prefix) {
  let rest = prefix, polite = false
  for (let rounds = 0; rounds < 4; rounds++) {
    const word = rest.match(POLITE_WORD_RE)
    if (!word) break
    const before = rest.slice(0, word.index)
    const neg = negativeWords(before).at(-1)
    // The negation belongs to the hesitation predicate. Remove only that
    // predicate; a later 少/不要 remains and still controls the actual action.
    if (!neg || word.index - neg.index - neg[0].length > 14) break
    const tail = rest.slice(word.index + word[0].length)
    const complement = tail.match(/^(?:给[我你]添麻烦|麻烦[我你]?|添麻烦|[我你])?/u)[0]
    rest = rest.slice(0, neg.index) + tail.slice(complement.length)
    polite = true
  }
  return { text: rest, polite }
}

function polarityOf (prefix, suffix, word) {
  const stripped = withoutPoliteNegation(prefix)
  let before = stripped.text, memorySign = 1, memory = false
  let obligation = before.match(MEMORY_WORD_RE)
  while (obligation) {
    const outer = negativeWords(before.slice(0, obligation.index)).length
    memorySign *= (obligation[0].startsWith('忘') ? -1 : 1) * (outer % 2 ? -1 : 1)
    before = before.slice(obligation.index + obligation[0].length)
    memory = true
    obligation = before.match(MEMORY_WORD_RE)
  }
  const negatives = negativeWords(before).length
  // A quantity after the action belongs to it only near the object, before
  // a topic noun phrase. This preserves 这类提醒少一点 / 追问多一点.
  const after = suffix.match(/^(?:[我你]|一点|一些|都|也|就|要|得|可以|最好|尽量|的次数|的频率|次数|频率|稍微|再|请)*\s*(少一点|少一些|少些|少来|别来|不要|多一点|多一些|勤一点|频繁一点|多)/u)
  const inherent = /^(?:安静|静一点|闭嘴)/u.test(word) ? -1 : /^(?:主动一点|活泼一点)$/u.test(word) ? 1 : 0
  const afterSign = after ? (/^(?:少|别|不要)/u.test(after[1]) ? -1 : 1) : 0
  const hasDirection = negatives > 0 || POSITIVE_WORD_RE.test(before) || afterSign || inherent || memory || stripped.polite
  if (!hasDirection) return null
  const sign = memorySign * (negatives % 2 ? -1 : 1) * (afterSign || inherent || 1)
  return sign < 0 ? 'less' : 'more'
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
  if (!t || t.length > 200 || /^[「“"『>]/.test(t)) return []
  if (QUOTE_RE.test(t) || HYPOTHETICAL_RE.test(t) || /[?？]|难道|岂不是/u.test(t)) return []
  const x = ctx || {}, now = num(x.now) || Date.now()
  const live = (Array.isArray(x.items) ? x.items : []).filter(i => activeAt(i, now))
  const recent = scope => live.slice().reverse().filter(i => !scope || i.scope === scope).sort((a, b) => num(b.at) - num(a.at))[0]
  const clauses = clausesOf(t)
  const details = clauses.map((clause, index) => ({
    clause,
    scene: sceneFromText(clause) !== 'any' ? sceneFromText(clause)
      : actionsOf(clause).length ? 'any' : sceneFromText(clause + '，' + (clauses[index + 1] || ''))
  }))
  // A standalone trailing environment clause can qualify the request before
  // it (安静一点，我在工作). A later request's own scene cannot reach backward
  // and narrow an earlier global preference.
  const scenes = [...new Set(details.filter(d => !actionsOf(d.clause).length).map(d => d.scene).filter(scene => scene !== 'any'))]
  const fallbackScene = scenes.length === 1 ? scenes[0] : 'any'
  const state = { sustained: false, retention: 'temporary', scene: 'any', returning: false }
  const out = new Map()
  let last = null, correctionPending = false

  for (const { clause, scene: explicitScene } of details) {
    if (NEGATED_REVOKE_RE.test(clause)) continue
    const localSustained = SUSTAIN_RE.test(clause) || DURABLE_RE.test(clause) || TEMPORARY_RE.test(clause)
    if (localSustained) {
      if (TEMPORARY_RE.test(clause)) state.retention = 'temporary'
      else if (LIFETIME_DURABLE_RE.test(clause) || (!state.sustained && DURABLE_RE.test(clause))) state.retention = 'until-superseded'
      state.sustained = true
    }
    if (ANY_SCENE_RE.test(clause)) state.scene = 'any'
    else if (explicitScene !== 'any') state.scene = explicitScene
    const scene = ANY_SCENE_RE.test(clause) ? 'any' : state.scene !== 'any' ? state.scene : fallbackScene
    const returning = RETURN_TIME_RE.test(clause) || state.returning
    let actions = actionsOf(clause, returning)

    /* Explicit rule revocation may name its surface, including “取消少问的
       偏好”. A bare “算了/取消吧” still only touches the latest live change.
       Cancelling today's reminder/topic is outside this preference owner. */
    const genericRevoke = /^(?:算了|(?:算了)?当我没说(?:过)?|取消吧?|撤销吧?|恢复(?:以前|原来|之前)?那样|改回(?:以前|原来|之前)?)$/u.test(clause)
    const reset = isExplicitRevoke(clause) || (genericRevoke && (last || !TRANSIENT_RE.test(t)))
    if (reset) {
      const named = actions[0]?.scope
      if (last?.action === 'reset' && (!named || last.scope === named)) continue
      // Retraction of this very utterance removes its uncommitted candidate
      // before consulting stored history, even if another surface was the
      // most recently persisted preference.
      if (last && (!named || last.scope === named)) {
        out.delete(last.scope + '|' + last.scene + '|' + last.retention)
        last = [...out.values()].at(-1) || null
        continue
      }
      const previous = recent(named)
      if (previous) {
        const key = previous.scope + '|' + (previous.scene || 'any') + '|' + retentionOf(previous)
        const item = { scope: previous.scope, action: 'reset', scene: previous.scene || 'any', retention: retentionOf(previous),
          label: (SCOPES[previous.scope] || previous.scope) + '：恢复默认', evidence: t.slice(0, 80), why: '撤销' }
        out.set(key, item); last = item
      }
      continue
    }

    /* A current stop cannot inherit an earlier “以后” and turn into a durable
       reversal. Quiet/安静 itself remains a valid explicitly sustained rule. */
    if (CURRENT_STOP_RE.test(clause) || (!localSustained && STOP_RE.test(clause)) ||
        (!state.sustained && TRANSIENT_RE.test(clause))) continue
    const correction = correctionPending || CORRECT_RE.test(clause) || /不对|改成|改为|而是/u.test(clause)
    if (!actions.length) {
      const reference = last || recent()
      if (correction && reference && polarityOf(clause, '', '')) actions = [{ ...reference, word: '', at: clause.length, end: clause.length, elliptical: true }]
      else {
        correctionPending = correction
        state.returning = RETURN_TIME_RE.test(clause)
        continue
      }
    }

    for (let index = 0; index < actions.length; index++) {
      const action = actions[index]
      const prefix = clause.slice(index ? actions[index - 1].end : 0, action.at)
      const suffix = clause.slice(action.end, actions[index + 1]?.at ?? clause.length)
      const direction = polarityOf(prefix, suffix, action.word)
      if (!direction) continue
      const prior = [...out.values()].filter(i => i.scope === action.scope).at(-1) || recent(action.scope)
      const shortCorrection = !state.sustained && !TRANSIENT_RE.test(clause) && explicitScene === 'any' && clause.length <= 24
      if (!state.sustained && (!(correction || shortCorrection) || !prior)) continue
      const inherited = !state.sustained && prior
      const itemScene = action.elliptical && last ? last.scene : inherited ? prior.scene || 'any' : scene
      const retention = action.elliptical && last ? last.retention : inherited ? retentionOf(prior) : state.retention
      const item = { scope: action.scope, action: direction, scene: itemScene, retention,
        label: SCOPES[action.scope] + '：' + LABELS[action.scope][direction] +
          (itemScene !== 'any' ? '（' + SCENES[itemScene] + '）' : ''),
        evidence: t.slice(0, 80), why: correction || inherited ? '纠正' : '祈使' }
      // Same surface/scene/lifetime: only the final local correction is a
      // write. A temporary layer and its durable baseline remain distinct.
      out.set(item.scope + '|' + item.scene + '|' + item.retention, item)
      last = item
    }
    correctionPending = false
    state.returning = false
  }
  return [...out.values()]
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
  FILE, TTL_MS, MAX_ITEMS, SCOPES, SCENES, SUSTAIN_RE, DURABLE_RE, TEMPORARY_RE,
  extract, load, save, apply, currentOf, allows, summary,
  sceneOf, sceneFromText, appliesTo,
  /* 0.92.0：sceneNow 补导出——assistant/index.js 的 question 作用面消费者在调
     pref.sceneNow({})，漏导出让那一行起整段 try 块每轮静默抛 TypeError（audit
    0.92.0 实锤抓到）：相处偏好的场景判定与后面的成果反馈提取全被吞。 */
  sceneNow, liveSceneNow
}
