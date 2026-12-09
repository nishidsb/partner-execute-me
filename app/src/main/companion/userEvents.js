'use strict'
/**
 * userEvents — 他正在做的事：事件结构与阶段理解（0.94.0 T 线二）
 *
 * ── 为什么要有这个 ──────────────────────────────────────────────
 * 之前他说「我去煮饭，等下回来」，几分钟后再说「我回来了」——她收到的上下文
 * 只有「他离开了一会儿」这种模糊在场信号。任务书核心回放：她应该保持
 * 「准备/烹饪中」的可能性，不能直接认成「刚吃完」；回来只说明重新互动，
 * 不等于任何生活事件完成。
 *
 * 事件结构（任务书 §4.1）：原话、主体（他）、来源渠道、开始时间、明确阶段、
 * 证据、可选预期用时、置信。阶段：prepare/doing/wait/consume（进行族）与
 * done/cancelled（结论族）——准备食物、烹饪、等待、进食、完成是不同阶段。
 * 同一机制覆盖煮饭、吃饭、出门拿物、洗澡、散步、考试/工作。
 *
 * 语义硬规则：
 *   · 「我回来了」确认重新互动，不自动确认任何事件完成；
 *   · 手机（IM）消息不能独自证明他回到电脑前——渠道分开记；
 *   · 明确陈述（电饭煲按上了/热个剩饭/吃完了）优先更新阶段；
 *   · 时间只调合理性和提问策略，不当完成证据；短时完成可以是真实的；
 *   · 原事件取消、改口、重复提及：不重复开始、不续命、不串事项；
 *   · 已确认的事实后续采用，不反复问「吃了吗」；记忆回放保留当时日期与时态。
 *
 * 纯逻辑 + io 注入（按工作区落盘 user-events.json，切角色隔离）。
 */

const fs = require('node:fs')
const path = require('node:path')

const MIN = 60 * 1000

/** 事件类别 → 人话 + 默认预期用时（只调合理性/提问策略，不当完成证据） */
const KINDS = {
  cook: { label: '煮饭/做饭', expectMs: 30 * MIN },
  meal: { label: '吃饭', expectMs: 20 * MIN },
  errand: { label: '出门拿东西', expectMs: 15 * MIN },
  shower: { label: '洗澡', expectMs: 20 * MIN },
  walk: { label: '散步', expectMs: 30 * MIN },
  work: { label: '工作/学习', expectMs: 60 * MIN }
}
const STAGE_LABEL = {
  prepare: '还在准备', doing: '进行中（具体到哪一步他没细说）', wait: '在等（如等饭煮好）',
  consume: '正在吃/正在做', done: '已完成', cancelled: '已取消', unknown: '未知'
}
const CHANNEL_LABEL = { desktop: '桌面聊天', im: '手机/外部消息', voice: '语音' }
const INFLIGHT_CAP = 4      // 并存进行族事件上限（不串事项：各自独立记账）
const LEDGER_CAP = 20       // 账本总量上限（含已结论事件）
const CONCLUDE_FRESH_MS = 60 * MIN // 刚结论的事件在上下文里保留这么久（防反复盘问）

const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0)

/* ---------------- 词语解析（词表只认字面；语义级修正走既有 judgeUser 链） ----------------
 * 中日双语（生产语言是日语——P1 实锤：只写中文正则在日语输入下全瞎）。
 * 问句（吗/？）不是陈述：他说「吃了吗？」可能是问她吃没吃，绝不当「他吃完了」。 */
const FUTURE_RE = /(等(下|会|一会|一會)|待会|待會|稍后|稍後|马上|馬上|回头|回头再|すぐ|後で)/
const QUESTION_RE = /(吗|嘛|？|\?|？)/

/* ── 0.94.1 F01 语义边界（独立验收报告）：先保护语义再入账 ──
 * 否定/问句/假设/回忆都不是「他现在正在做/做完了」的证据。
 * 0.94.0 的教训：问句只保护了结论分支，start 分支照单全收；
 * done 子串包含「吃完」连「还没吃完」都命中。这三类一律不当事件。
 * 语义级纠偏仍走 inner.judgeUser 链（0.94.0 注释宣称的「自动修好」并不存在，
 * 这里如实改为：词表只做字面边界，语义修正依赖既有负反馈链的后续接线）。 */
const NEG_WIN_RE = /(没|沒|未|不|别|別|尚未|還|还没|還沒|まだ|ない|ません)/
const HYP_RE = /(如果|假如|要是|万一|萬一|もし|比如说|比如說|比如)/
const MEM_RE = /(昨天|前天|大前天|上礼拜|上禮拜|上周|上週|上次|刚才|剛才|方才|当时|當時|この前|この間|昨日|きのう)/

/** 动词短语在 t 里的首个匹配位置；前面紧邻窗口带否定词就算被否定 */
function negatedHit (t, re) {
  const m = re.exec(t)
  if (!m) return false
  const win = t.slice(Math.max(0, m.index - 4), m.index)
  return NEG_WIN_RE.test(win)
}

const RES = {
  return: /(我)?(回|来)(来了|家了|啦|了)|ただいま|戻(っ|り)まし?た|帰(っ|り)た/,
  cancel: /(不|别|先不)(做|煮|烧|吃)(饭)?了|やめ(た|る)|止め(た|る)|キャンセル/,
  cancelMeal: /(不|别|先不)(吃)(饭)?了/,
  cancelCook: /(不|别|先不)(做|煮|烧)(饭)?了|やめ(た|る)|止め(た|る)/,
  doneMeal: /(我)?(吃|食)(完|好)(了)?|食べ(た|終わった)|ご飯食べた/,
  doneCook: /(饭|菜|晚饭|午飯)(做|煮|烧|炊)(好|完)(了)?|作(り)終わった|料理が出来た/,
  cooking: /(电饭煲|電気釜|炊飯器)(按|按上|按下|开始)|按上(了)?煮饭|开始(煮|焖|蒸)/,
  reheat: /热(一?下|个)?(剩饭|饭|菜)|温(剩饭|饭)|残り物を温める|チンする/,
  startCook: /煮饭|做饭|烧饭|煮飯|做飯|ご飯を(作|炊)|ごはんを作|料理(を)?(する|作る|して)/,
  startMeal: /(去|出去)?(吃|食)(个|点)?饭|吃饭去|外食|食べに行/,
  startErrand: /(出去|出门|下楼|去)(拿|取|买)(个|点)?(快递|东西|外卖|菜)|拿(个)?快递|取(个)?快递|买(点|个)?东西|买东西|買い物|荷物を受け取/,
  startShower: /(去)?(洗|冲)(个)?澡|洗澡去|シャワー|風呂に入/,
  startWalk: /(出去|去)(散步|走走)|散(个)?步|散歩/,
  startWork: /(去)(干活|上班|开会|上课|考试|学习)|上班去|开会去|仕事に行|試験を受け/
}

/**
 * 一句话 → 动作序列（保序）。判定顺序：结论族 → 明确推进 → 开始 → 回来；
 * 「等下回来」这种未来时不算回来；问句不当结论。
 * @returns {Array<{act:string, kind?:string, stage?:string, short?:boolean}>}
 */
function extract (text) {
  const t = String(text || '').trim()
  if (!t) return []
  const isQ = QUESTION_RE.test(t)
  /* 0.94.1 F01：问句/假设/回忆都不是对「他现在在做什么」的陈述——
     0.94.0 只挡了结论分支，start 照收（「你去煮饭了吗？」建立了煮饭事件）。
     现在一律不建立事件（问句可能是问她；假设/回忆不是当下的事实）。 */
  if (isQ || HYP_RE.test(t) || MEM_RE.test(t)) return []
  const acts = []
  /* 否定闸（0.94.1 F01）：done/stage/start 都要过——「还没吃完」「我不去洗澡了」
     不得确认完成也不得开启事件；cancel 分支本来就是否定语义，不过闸。 */
  const negDoneMeal = negatedHit(t, RES.doneMeal)
  const negDoneCook = negatedHit(t, RES.doneCook)
  const negCooking = negatedHit(t, RES.cooking)
  const negReheat = negatedHit(t, RES.reheat)
  if (!negDoneMeal && RES.doneMeal.test(t)) acts.push({ act: 'done', kind: 'meal' })
  if (!negDoneCook && RES.doneCook.test(t)) acts.push({ act: 'done', kind: 'cook' })
  if (RES.cancel.test(t)) acts.push({ act: 'cancel', kind: RES.cancelMeal.test(t) && !RES.cancelCook.test(t) ? 'meal' : (RES.cancelCook.test(t) ? 'cook' : '') })
  if (!negCooking && RES.cooking.test(t)) acts.push({ act: 'stage', kind: 'cook', stage: 'doing' })
  if (!negReheat && RES.reheat.test(t)) acts.push({ act: 'start', kind: 'cook', stage: 'doing', short: true })
  if (!acts.length) {
    const negStart = [
      RES.startCook, RES.startMeal, RES.startErrand,
      RES.startShower, RES.startWalk, RES.startWork
    ].some((re) => negatedHit(t, re))
    if (!negStart) {
      if (RES.startCook.test(t)) acts.push({ act: 'start', kind: 'cook', stage: 'prepare' })
      else if (RES.startMeal.test(t)) acts.push({ act: 'start', kind: 'meal', stage: 'doing' })
      else if (RES.startErrand.test(t)) acts.push({ act: 'start', kind: 'errand' })
      else if (RES.startShower.test(t)) acts.push({ act: 'start', kind: 'shower' })
      else if (RES.startWalk.test(t)) acts.push({ act: 'start', kind: 'walk' })
      else if (RES.startWork.test(t)) acts.push({ act: 'start', kind: 'work' })
    }
  }
  if (!acts.length && RES.return.test(t) && !FUTURE_RE.test(t)) acts.push({ act: 'return' })
  return acts
}

/* ---------------- 账本（按工作区落盘） ---------------- */
const fileOf = (wsDir) => (wsDir ? path.join(wsDir, 'user-events.json') : '')

function blank () {
  return { events: [] }
}

function stOf (raw) {
  const r = (raw && typeof raw === 'object') ? raw : {}
  return { events: Array.isArray(r.events) ? r.events.slice(0, LEDGER_CAP) : [] }
}

function load (wsDir, io) {
  const f = (io && typeof io.readFile === 'function') ? io : fs
  try { return stOf(JSON.parse(f.readFileSync(fileOf(wsDir), 'utf8'))) } catch { return blank() }
}

function save (wsDir, st, io) {
  if (!wsDir || !st) return false
  const f = (io && typeof io.readFile === 'function') ? io : fs
  try {
    fs.mkdirSync(wsDir, { recursive: true })
    f.writeFileSync(fileOf(wsDir), JSON.stringify(st), 'utf8')
    return true
  } catch { return false }
}

const isFlying = (e) => e && !['done', 'cancelled'].includes(String(e.stage))
const flyingOf = (st) => st.events.filter(isFlying)

function newEvent (a, text, ch, now) {
  const kind = String(a.kind || '')
  return {
    id: 'ue' + now + Math.floor(Math.random() * 1000),
    kind,
    raw: String(text || '').slice(0, 80),
    channel: String(ch || 'desktop'),
    startedAt: now,
    stage: String(a.stage || 'doing'),
    stageAt: now,
    stageRaw: String(text || '').slice(0, 80),
    expectMs: (KINDS[kind] ? KINDS[kind].expectMs : 20 * MIN),
    short: !!a.short,
    evidence: [{ text: String(text || '').slice(0, 80), at: now, channel: String(ch || 'desktop') }],
    backAt: 0, backChannel: ''
  }
}

/** 把一个事件加进账本（去重按 id；上限裁剪最旧的已结论项优先） */
function push (st, ev) {
  st.events = st.events.filter((e) => e && e.id !== ev.id)
  st.events.unshift(ev)
  while (st.events.length > LEDGER_CAP) {
    const idx = st.events.map((e) => !isFlying(e)).lastIndexOf(true)
    if (idx < 0) break
    st.events.splice(idx, 1)
  }
}

/**
 * 他的一句话入账（onUserSpoke 调用；channel=desktop/im/voice）。
 * @returns {{handled:boolean, acts:Array, ev:object|null}}
 */
function noteUserWords (wsDir, text, opts) {
  const o = opts || {}
  const now = num(o.now) || Date.now()
  const ch = ['desktop', 'im', 'voice'].includes(o.channel) ? o.channel : 'desktop'
  const st = load(wsDir)
  const acts = extract(text)
  if (!acts.length) return { handled: false, acts, ev: null }
  let touched = null
  for (const a of acts) {
    if (a.act === 'start') {
      /* 同类进行族已在：重复提及/改口——不重复开始、不续命，只补证据 */
      const same = flyingOf(st).find((e) => e.kind === a.kind)
      if (same) {
        same.evidence.push({ text: String(text || '').slice(0, 80), at: now, channel: ch })
        touched = same
        continue
      }
      const ev = newEvent(a, text, ch, now)
      push(st, ev)
      touched = ev
    } else if (a.act === 'stage') {
      /* 明确陈述推进阶段（电饭煲按上了）：同类在案才推进，不凭空造事件 */
      const same = flyingOf(st).find((e) => e.kind === a.kind)
      if (same) {
        same.stage = a.stage
        same.stageAt = now
        same.stageRaw = String(text || '').slice(0, 80)
        same.evidence.push({ text: String(text || '').slice(0, 80), at: now, channel: ch })
        touched = same
      }
    } else if (a.act === 'done') {
      /* 明确完成（吃完了）：在案同类 → 结论（已确认事实）；没有就不造事件。
         0.94.1 F01 组内互认不越级：只有「吃完了」（meal）可以顺带结论 cook
         （吃饭依赖做饭——吃了就说明做成了）；反向不成立——「饭做好了」只是
         做熟，不是吃完，0.94.0 把 meal 一并结论掉是错误升级。 */
      const flying = flyingOf(st).sort((x, y) => num(y.startedAt) - num(x.startedAt))
      const same = flying.find((e) => e.kind === a.kind) ||
        (a.kind === 'meal' ? flying.find((e) => e.kind === 'cook') : null)
      if (same) {
        same.stage = 'done'
        same.stageAt = now
        same.stageRaw = String(text || '').slice(0, 80)
        same.evidence.push({ text: String(text || '').slice(0, 80), at: now, channel: ch })
        touched = same
      }
    } else if (a.act === 'cancel') {
      /* 优先取消与原话同类的进行族；类型认不出时取消最近一件（unshift 在前 = 最新） */
      const flying = flyingOf(st).sort((x, y) => num(y.startedAt) - num(x.startedAt))
      const same = (a.kind ? flying.find((e) => e.kind === a.kind) : null) || flying[0]
      if (same) {
        same.stage = 'cancelled'
        same.stageAt = now
        same.stageRaw = String(text || '').slice(0, 80)
        same.evidence.push({ text: String(text || '').slice(0, 80), at: now, channel: ch })
        touched = same
      }
    } else if (a.act === 'return') {
      /* 回来 = 重新互动，不完成任何事件。渠道分开记：手机消息不代表回到电脑前。 */
      const flying = flyingOf(st).sort((x, y) => num(y.startedAt) - num(x.startedAt))
      if (flying.length) {
        const ev = flying[0]
        ev.backAt = now
        ev.backChannel = ch
        ev.evidence.push({ text: String(text || '').slice(0, 80), at: now, channel: ch })
        touched = ev
      }
    }
  }
  /* 进行族上限：超出时把最旧的进行族降级为 unknown 保留（不删证据、不串事项） */
  const flying = flyingOf(st)
  for (let i = INFLIGHT_CAP; i < flying.length; i++) flying[i].stage = 'unknown'
  save(wsDir, st)
  return { handled: true, acts, ev: touched }
}

/* ---------------- 上下文块（生产上下文直接给事实，不只给「他离开了一会儿」） ---------------- */

function stampOf (ts) {
  const d = new Date(num(ts))
  if (!Number.isFinite(d.getTime())) return ''
  const p2 = (n) => String(n).padStart(2, '0')
  return p2(d.getHours()) + ':' + p2(d.getMinutes())
}

function gapHuman (ms) {
  ms = num(ms)
  if (ms < MIN) return '不到 1 分钟'
  if (ms < 60 * MIN) return Math.round(ms / MIN) + ' 分钟'
  const h = Math.floor(ms / (60 * MIN))
  const m = Math.round((ms % (60 * MIN)) / MIN)
  return h + ' 小时' + (m ? ' ' + m + ' 分钟' : '')
}

/** 合理性：经过时间 vs 预期（只调语气/提问策略；短时完成可以是真实的，不强行质疑） */
function plausibility (ev, now) {
  const gone = Math.max(0, now - num(ev.startedAt))
  const expect = num(ev.expectMs) || 20 * MIN
  if (ev.short && gone < 5 * MIN) return '很快——热个剩饭确实用不了多久'
  if (gone < expect * 0.3) return '时间还不长'
  if (gone < expect) return '时间在正常范围内'
  return '比一般情况久一些'
}

/**
 * 生活上下文块：进行族事件的事实 + 经过时间 + 已知/未知阶段 + 行为硬规则。
 * 没有事件在案时返回 ''（不占预算）。
 */
function block (wsDir, now) {
  const t = num(now) || Date.now()
  const st = load(wsDir)
  const flying = flyingOf(st).sort((x, y) => num(y.startedAt) - num(x.startedAt))
  const lines = []
  for (const e of flying.slice(0, INFLIGHT_CAP)) {
    const k = KINDS[e.kind] || { label: e.kind }
    const gone = t - num(e.startedAt)
    lines.push(
      '· 他说过「' + e.raw + '」（' + (CHANNEL_LABEL[e.channel] || e.channel) + ' ' + stampOf(e.startedAt) + '，已经 ' + gapHuman(gone) + '）——这件事是「' + k.label + '」，目前阶段：' +
      (STAGE_LABEL[e.stage] || e.stage) + '。' + plausibility(e, t) + '。' +
      (e.backAt
        ? (e.backChannel === 'desktop'
          ? '他刚说「回来了」/刚开口——他人在电脑前和你说话了，但这不等于这件事完成了。'
          : '他刚从' + (CHANNEL_LABEL[e.backChannel] || e.backChannel) + '发来消息——这只是他重新跟你说话，不代表他回到了电脑前，更不代表这件事完成。')
        : '他还没说过「回来了」。'))
    if (e.stage === 'prepare' || e.stage === 'doing') {
      lines.push('  别替他下结论：可能是还在准备、也可能已经动手了，他没说清就不知道。真正不清楚又和现在要说的话有关时，可以自然地轻确认一句；同一个问题问过一次就够了。')
    }
  }
  /* 刚结论的事件：已确认事实后续采用，不反复问「吃了吗」 */
  for (const e of st.events) {
    if (isFlying(e)) continue
    if (t - num(e.stageAt) > CONCLUDE_FRESH_MS) continue
    if (e.stage === 'done') lines.push('· 他 ' + stampOf(e.stageAt) + ' 明确说过「' + e.stageRaw + '」——这是他确认的事实（' + KINDS[e.kind].label + '完成了），后续别再问他做没做/吃没吃。')
    if (e.stage === 'cancelled') lines.push('· 他 ' + stampOf(e.stageAt) + ' 说过「' + e.stageRaw + '」——那件事（' + KINDS[e.kind].label + '）取消了，别再当作他还惦记着它。')
  }
  if (!lines.length) return ''
  return '【他正在做的事（全部来自他亲口说的话，不是你猜的）】\n' + lines.join('\n') +
    '\n硬规则：时间长短只是参考，不是完成证据——短短几分钟吃完也可以是真的，别强行质疑；也别因为过了一个常规时长就替他宣布「应该吃完了」。'
}

/** 调试/面板 */
function statusOf (wsDir, now) {
  const t = num(now) || Date.now()
  const st = load(wsDir)
  return { flying: flyingOf(st).length, total: st.events.length, block: block(wsDir, t) }
}

module.exports = {
  KINDS, STAGE_LABEL, CHANNEL_LABEL, INFLIGHT_CAP, LEDGER_CAP, CONCLUDE_FRESH_MS,
  extract, load, save, noteUserWords, block, statusOf, isFlying, flyingOf
}
