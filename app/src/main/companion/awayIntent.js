'use strict'
/**
 * awayIntent —— 暂离意图协议（0.92.0 PARTNER-CONTINUITY-EVOLUTION-NEXT 阶段 A / P1）
 *
 * 11-18 实锤（任务书 P1）：assistant 送达钩子给 noteAssistantReply 传的是**生产语言**原文
 * ——replyLang=ja 时整条回复都是日语，roleAway 的中文正则一个都认不出。她日语说了
 * 「ご飯行ってくる」，状态却没有离开。翻译字幕（display）是衍生物：可能失败、可能延迟、
 * 可能改主语——不能作为意图判定的依据。
 *
 * 设计（任务书 A 逐条对应）：
 *  · 结构化意图优先：模型在回复末尾追加 ⟦away:kind|续接目标⟧（续接目标是她自己说的），
 *    宿主在一切下游处理（乱码重写/翻译/字幕/朗读/历史）之前剥下——peelMarker。
 *  · 身份与轮次由宿主固定：fromMarker(intent, host) 的 roleId/seq/workspace 全部来自
 *    宿主现场（当前角色、assistant:done 的 seq），模型文本说了不算。
 *  · NL 兼容层保守 bilingual：中日双语的明确第一人称暂离都能认；回忆（昨天/この間）、
 *    设想（如果/もし）、引用（「」）、否定（不去/行かなかった）、正文、问句一律拒绝——
 *    宁可漏认不可误认（误认把她的叙事当事实）。
 *  · 取消/改口：她自己说「算了不去了/やっぱり行かない」→ cancel；⟦back⟧ → 提前回来。
 *  · 轮次对账：turnLedger 按 seq 单调记账——同一回复不重复提交，旧轮迟到结果不提交。
 *  · 所有相关通道共用本模块：assistant 主链（提交+对账）、chatter（出口剥标记防泄漏）、
 *    onUserSpoke（纠正/召回判读）。语义只有一份。
 *
 * 纯函数 + 纯状态，node:test 全部直测。
 */

/* ── 标记协议 ───────────────────────────────────────────────
 * ⟦away:meal|吃完回来接着写第三章⟧ / ⟦away:errand⟧ / ⟦away:rest⟧
 * kind ∈ meal|errand|rest（与 roleAway.KINDS 对齐）；续接目标可选。
 * ⟦back⟧ = 她在暂离中宣布回桌前（跨语言，无需携带文本）。 */
const MARKER_RE = /⟦away:(meal|errand|rest)(?:\|([^⟧]{0,60}))?⟧/u
const BACK_RE = /⟦back⟧/u
const AWAY_KINDS = ['meal', 'errand', 'rest']

/** 剥标记：返回干净正文 + 携带的结构化信息。changed=true 时调用方必须用 bare 覆盖原文
 *  （历史/字幕/朗读/乱码重写全都只许见到 bare——peelActMarks 同款纪律）。 */
function peelMarker (text) {
  const t = String(text || '')
  const mm = MARKER_RE.exec(t)
  const back = BACK_RE.test(t)
  if (!mm && !back) return { bare: t, changed: false, marker: null, back: false }
  const bare = t.replace(MARKER_RE, ' ').replace(BACK_RE, ' ').replace(/\s{2,}/g, ' ').trim()
  return {
    bare,
    changed: true,
    marker: mm ? { kind: mm[1], resume: String(mm[2] || '').trim() } : null,
    back
  }
}

/** 结构化意图：宿主固定身份与轮次。 */
function fromMarker (marker, host) {
  const m = marker || {}
  if (!AWAY_KINDS.includes(m.kind)) return { ok: false, why: 'bad-kind' }
  const h = host || {}
  return {
    ok: true,
    kind: m.kind,
    reason: m.resume || '',
    promise: '',
    resume: String(m.resume || '').trim(),
    source: 'marker',
    lang: null,
    host: { roleId: String(h.roleId || ''), seq: h.seq, workspace: String(h.workspace || '') }
  }
}

/* ── NL 兼容层（保守，中日双语）──────────────────────────────
 * 宁可漏认不可误认。判定顺序：空/超长 → 问句 → 叙事/引用 → 过去时 →
 * 设想/条件 → 否定 → 第一人称行动词 → 目的或回来承诺。 */
const INTENT_RE = /(?:我|人家)(?:先|这就|这就去|去|要去|得去|出去|去去)?(?:去|离开|出门|走|离开一下|出去一趟|去趟|去一下)\s*[^。！？!？.]{0,16}/u
const PURPOSE_RE = /(吃|饭|食|拿|取|倒|洗|澡|开门|一趟|一下|办事|接水|热饭|泡面)/u
const PROMISE_RE = /(马上|很快|一会儿|一会|待会|待会儿|等下|等一下|去去就|就回|就回来|回头).{0,4}(回|来)/u
/** 引用/设想/正文/他人行动标记：命中即拒绝 */
const NARRATIVE_RE = /(?:「|『|"|』|」)|(?:如果你|当你|假设|比如|例如)|(?:小说|正文|第[一二三四五六七八九十]+章)|(?:她|他|它)(?:说|想|去|走)|(?:像是在说|仿佛)/u
const QUESTION_RE = /[?？]|吗[。.!！~～]?$|呢[。.!！~～]?$|是不是|要不要/u
/** 征求意见/未决定：意图（标记或 NL）必须伴随**陈述性承诺**——她在问「去哪吃/好不好」
 *  时就算贴了标记也不构成承诺（PC12 真实模型 run2/3 实锤：台词还是「カフェ行こうかな？」
 *  就贴了 ⟦away:meal⟧，宿主照单全收就会误触发）。中日两通道同一份语义。
 *  0.92.x REWORK：字符集补全角？与半角?（REWORK run1 实锤「食べようかな？」漏拦——
 *  全角问号不在 [。.!！~～] 里，宿主误启动；verdict=host-behavior-fail 抓到后修复）。 */
const UNDECIDED_RE = /(?:かな[。.!！~～？?]|ましょうか|だろうか|行こうか|しようか|てみようか)|(?:怎么样|好不好|如何|去哪)[?？。.！!]?$/u
/** 过去时/回忆标记（P4：回忆不是当前暂离） */
const PAST_RE = /(?:昨天|前天|大前天|刚刚|刚才|上周|上次|那天|当时|历史|记得我)(?:我|就)?/u
/** 设想/条件标记（P4：设想不暂停生活） */
const HYPHO_RE = /(?:如果|要是|假如|万一|倘若|若是|假如说|若)/u
/** 否定行动（取消/拒绝不等于出发） */
const NEG_RE = /(?:不|没|别)(?:去|走|离开|出门)|不去了|先不走/u
/** 日语：てくる/てきます 形是第一人称「去而复返」——明确暂离 */
const JA_INTENT_RE = /(?:行って(?:くる|きます|来る)|食べて(?:くる|きます)|(?:取|飲|買|受け取)って(?:くる|きます)|(?:休憩|休み|ひと休み)して(?:くる|きます))/u
/** 日语目的词：决定 kind */
const JA_MEAL_RE = /(?:ご飯|ごはん|飯|食事|食べ物|食べ|ランチ|夕飯|朝飯)/u
const JA_REST_RE = /(?:休憩|休み|ひと休み|寝転|横にな)/u
/** 日语过去/设想/否定/疑问/他人 */
const JA_PAST_RE = /(?:昨日|きのう|この間|さっき|先ほど|行ってきた|行ってた|行って(?:いた|なかった))/u
const JA_HYPHO_RE = /(?:もし|なら(?:ば)?|たら|れば|と仮定)/u
const JA_NEG_RE = /(?:行かな|行かず|止め[とお]く|やめ[とお]く)/u
const JA_THIRD_RE = /(?:彼女|彼|あの子|お客様)(?:は|が)?(?:行っ|休憩|食べ)/u

/**
 * 中日双语保守提取。返回与旧 extractAwayIntent 兼容的形状 + source/lang。
 * @returns {{ ok:true, kind, reason, promise, resume, source, lang } | { ok:false, why }}
 */
function extract (text) {
  const t0 = String(text || '').replace(/⟦act:[^⟧]*⟧/g, ' ').replace(MARKER_RE, ' ').replace(BACK_RE, ' ').trim()
  if (!t0 || t0.length > 120) return { ok: false, why: 'empty-or-too-long' }
  if (QUESTION_RE.test(t0)) return { ok: false, why: 'question' }
  if (UNDECIDED_RE.test(t0)) return { ok: false, why: 'question' }
  if (NARRATIVE_RE.test(t0)) return { ok: false, why: 'narrative' }
  /* 日语分支：てくる形本身已是第一人称「去而复返」，先试 */
  const isJa = JA_INTENT_RE.test(t0)
  if (isJa) {
    if (JA_PAST_RE.test(t0)) return { ok: false, why: 'past' }
    if (JA_HYPHO_RE.test(t0)) return { ok: false, why: 'hypothetical' }
    if (JA_NEG_RE.test(t0)) return { ok: false, why: 'negation' }
    if (JA_THIRD_RE.test(t0)) return { ok: false, why: 'mixed-subject' }
    if (/[?？]/.test(t0)) return { ok: false, why: 'question' }
    let kind = 'errand'
    if (JA_MEAL_RE.test(t0)) kind = 'meal'
    else if (JA_REST_RE.test(t0)) kind = 'rest'
    const seg = (JA_INTENT_RE.exec(t0)[0] || '').slice(0, 40)
    return { ok: true, kind, reason: seg.trim(), promise: '', resume: '', source: 'nl', lang: 'ja' }
  }
  /* 中文分支（旧判定 + P4 加固） */
  if (PAST_RE.test(t0)) return { ok: false, why: 'past' }
  if (HYPHO_RE.test(t0)) return { ok: false, why: 'hypothetical' }
  if (NEG_RE.test(t0)) return { ok: false, why: 'negation' }
  const m = INTENT_RE.exec(t0)
  if (!m) return { ok: false, why: 'no-first-person-leave' }
  if (/(?:你|您|他|她)(?:去|先|要)/u.test(t0)) return { ok: false, why: 'mixed-subject' }
  const seg = m[0]
  if (!PURPOSE_RE.test(seg) && !PROMISE_RE.test(t0)) return { ok: false, why: 'no-purpose-or-promise' }
  let kind = 'errand'
  if (/(吃|饭|食|热饭|泡面)/u.test(seg)) kind = 'meal'
  else if (/(歇|休息|躺)/u.test(seg)) kind = 'rest'
  const pm = PROMISE_RE.exec(t0)
  return { ok: true, kind, reason: seg.trim().slice(0, 40), promise: pm ? pm[0] : '', resume: '', source: 'nl', lang: 'zh' }
}

/* ── 取消 / 改口 / 用户纠正 / 召回 ─────────────────────────── */

/** 她自己的取消/改口（暂离中说的「算了不去了」）。日语 やっぱり行かない 系。
 *  与「出发」互斥：正文同时是明确的出发句（我去洗个澡）时不判取消。 */
const SELF_CANCEL_RE = /(?:还是不|算了.{0,6}不|先不|不去了|不走了|再坐(?:一会|会儿)|留在这|不去(?:了|啦)|行か(?:ない|ず)|や(?:っぱり|め)[とお]?く?)/u
function isSelfCancel (text) {
  const t = String(text || '').replace(MARKER_RE, ' ').replace(BACK_RE, ' ')
  return SELF_CANCEL_RE.test(t) && !JA_INTENT_RE.test(t) && !INTENT_RE.test(t)
}

/** 用户的纠正：她的暂离前提被戳破（「不是要去吃饭吗」「怎么还在」「还在写呢」） */
const USER_CORRECT_RE = /(?:不是\s*(?:说|要)\s*(?:去|先去|要去)|(?:怎么|咋)还\s*(?:在|没)|还\s*(?:在|没)\s*(?:吃|弄|写|忙|弄完)|还没\s*(?:吃|回|去|走)|说完\s*(?:就)?\s*回|人呢)/u
function isUserCorrection (text) {
  const t = String(text || '')
  if (/我\s*(?:这|就)?\s*(?:回|到)/u.test(t)) return false // 用户报自己回来，不是纠正她
  return USER_CORRECT_RE.test(t)
}

/** 用户的明确召回：让她回来（不是用户自己回来） */
const USER_RECALL_RE = /(?:快\s*回来|先\s*回来|(?:别\s*(?:吃|弄|弄了|玩了)[，,。]?)?\s*回来\s*(?:吧|呀|啦)|回桌前|过来坐)/u
function isUserRecall (text) {
  const t = String(text || '')
  if (/我\s*(?:这|就)?\s*(?:回|到)/u.test(t)) return false // 「我回来了」「我这就回来」
  if (/欢迎回来|お帰り|欢迎回家/u.test(t)) return false   // 她对他说的话不会出现在这里，但兜住
  return USER_RECALL_RE.test(t)
}

/* ── 回复分类（宿主出口的单一语义）───────────────────────── */

/**
 * 宿主在已送达回复上做唯一判定。优先级：back > marker(结构化) > cancel > NL。
 * @returns {{ action:'begin'|'cancel'|'back'|'none', intent?, why? }}
 */
/** 种类词表（中日双语）：文本侧的种类信号——用于标记与文本的**种类冲突核验**
 *  （PC12-MODEL-CONTRACT-REWORK 回归 4/6：文本说吃饭却标 rest、文本说休息却标 meal
 *   ——不一致输入状态不启动且必须指出冲突。标记不是绕过闸门的特权。） */
const KIND_MEAL_RE = /(食(べ|事)|ご飯|飯|昼ごはん|夜ごはん|カフェ|飲み|吃(个|点)?(饭|东西|饭)|饭|食|餐|点心|喝|奶茶)/u
const KIND_REST_RE = /(休(み|憩|む|ます)|ひと休み|少し休|歇(会|会儿|一下)|休息|眯一会|躺一会)/u
function textKindOf (t) {
  const meal = KIND_MEAL_RE.test(t)
  const rest = KIND_REST_RE.test(t)
  if (meal && !rest) return 'meal'
  if (rest && !meal) return 'rest'
  return null // 无明确种类信号或两者混说 → 以标记为准
}

/* ── 延后计划识别（E1：说「等会儿去吃饭」≠ 已出发/已完成）──── */
const DEFERRED_PLAN_RE = /(?:等会(?:儿)?|待会(?:儿)?|过会(?:儿)?|晚点(?:儿)?|稍后|一会儿(?:再|去)|等一下(?:再|去)|忙完(?:这|手头)?(?:再|去)|あとで|後で|もう少ししたら|もうちょっとしたら|そのうち)/u
const IMMEDIATE_LEAVE_RE = /(?:这就去|这就走|现在就去|马上就去|先走了|先去了|行ってきます)/u
const PLAN_ACTION_RE = /(?:离开|出门|办事|睡觉|小睡|去趟|去一下|去吃|去喝|去拿|取|洗|泡|煮|忙)/u

function isDeferredPlan (text) {
  const t = String(text || '').replace(/⟦act:[^⟧]*⟧/g, ' ').replace(MARKER_RE, ' ').replace(BACK_RE, ' ').trim()
  return !!t && DEFERRED_PLAN_RE.test(t) && !IMMEDIATE_LEAVE_RE.test(t)
}

function extractPlan (text, marker) {
  const t0 = String(text || '').replace(/⟦act:[^⟧]*⟧/g, ' ').replace(MARKER_RE, ' ').replace(BACK_RE, ' ').trim()
  if (!t0 || t0.length > 120) return { ok: false, why: 'empty-or-too-long' }
  if (QUESTION_RE.test(t0) || UNDECIDED_RE.test(t0)) return { ok: false, why: 'question' }
  if (NARRATIVE_RE.test(t0)) return { ok: false, why: 'narrative' }
  if (PAST_RE.test(t0) || JA_PAST_RE.test(t0)) return { ok: false, why: 'past' }
  if (HYPHO_RE.test(t0) || JA_HYPHO_RE.test(t0)) return { ok: false, why: 'hypothetical' }
  if (NEG_RE.test(t0) || JA_NEG_RE.test(t0) || isSelfCancel(t0)) return { ok: false, why: 'negation' }
  if (/(?:你|您|他|她)(?:去|先|要)/u.test(t0) || JA_THIRD_RE.test(t0)) return { ok: false, why: 'mixed-subject' }

  const tk = textKindOf(t0)
  const hasMarker = !!(marker && AWAY_KINDS.includes(marker.kind))
  if (!hasMarker && !tk && !PURPOSE_RE.test(t0) && !INTENT_RE.test(t0) && !JA_INTENT_RE.test(t0) && !PLAN_ACTION_RE.test(t0)) {
    return { ok: false, why: 'no-plan-purpose' }
  }
  const kind = hasMarker ? marker.kind : (tk || 'errand')
  return {
    ok: true,
    kind,
    reason: t0.slice(0, 40),
    resume: String((marker && marker.resume) || '').trim(),
    source: marker ? 'marker-deferred' : 'nl-deferred'
  }
}

function classifyReply ({ content, marker, back, lang, display } = {}) {
  if (back) return { action: 'back' }
  // A4 协议规则：未决定句式（征求意见）不构成承诺——标记也拦
  const t = String(content || '')
  if (UNDECIDED_RE.test(t)) return { action: 'none', why: 'question-no-commitment' }
  if (isDeferredPlan(t)) {
    if (isSelfCancel(t) && !marker) return { action: 'cancel' }
    const p = extractPlan(t, marker)
    return p.ok ? { action: 'plan', plan: p } : { action: 'none', why: p.why || 'deferred-plan-rejected' }
  }
  if (marker) {
    // 0.92.x 回归 4/6：文本侧有明确种类且与标记冲突 → 拒绝并指出冲突（不按标记启动）
    const tk = textKindOf(t)
    if (tk && marker.kind && tk !== marker.kind) {
      return { action: 'none', why: 'marker-text-kind-conflict', conflict: { textKind: tk, markerKind: marker.kind } }
    }
    const it = fromMarker(marker)
    return it.ok ? { action: 'begin', intent: it } : { action: 'none', why: it.why }
  }
  if (isSelfCancel(content)) return { action: 'cancel' }
  const it = extract(content)
  if (it.ok) return { action: 'begin', intent: it }
  return { action: 'none', why: it.why }
}

/* ── 轮次台账（送达对账）────────────────────────────────── */

/** seq 单调记账：重复提交拒绝、旧轮迟到拒绝。无 seq（旧调用方兼容）不挡。 */
function turnLedger () {
  let lastSeq = 0
  return {
    submit (seq) {
      if (seq === undefined || seq === null || seq === 0) return { ok: true, why: 'no-seq' }
      const s = Number(seq)
      if (!Number.isFinite(s)) return { ok: true, why: 'no-seq' }
      if (s <= lastSeq) return { ok: false, why: s === lastSeq ? 'duplicate-turn' : 'stale-turn' }
      lastSeq = s
      return { ok: true }
    }
  }
}

module.exports = {
  MARKER_RE, BACK_RE, AWAY_KINDS,
  INTENT_RE, PURPOSE_RE, PROMISE_RE, NARRATIVE_RE, QUESTION_RE, PAST_RE, HYPHO_RE, NEG_RE,
  UNDECIDED_RE,
  JA_INTENT_RE,
  peelMarker, fromMarker, extract, isSelfCancel, isUserCorrection, isUserRecall,
  classifyReply, turnLedger
}
