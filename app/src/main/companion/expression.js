'use strict'
/**
 * expression — 「她要说的话」的唯一候选台账 + 统一裁决（0.83.0 任务书阶段 3「表达有来由」）
 *
 * ── 为什么需要这一层 ────────────────────────────────────────────
 * 0.82.0 之前，「主动表达」的来由散在每个出口自己算，四条通道各有一套：
 *   · 欢迎回来：index.js 的 nudgeTimer 用 welcomeRec.lastActiveAt 自己推 absence + 翻边判定；
 *   · missing.js 又有一套 3 分钟门槛 + 分档台词表，直接 sayNarration。
 *     两条链会为**同一次回来**各说一句（缺口 F）。而且台词表里
 *     「我把没做完的事又理了一遍」「我都有点担心了」没有任何事实支撑（缺口 D）。
 *   · 约定到点、活动做完、问了没答，各自散落；「这件事说没说过」没有任何统一记录，
 *     桌面说过的，QQ/手机还可能再说一遍。
 *
 * ── 这一层做三件事（不做第四件）────────────────────────────────
 *   ① 台账：把事件（回来/离开/活动完成/约定到期/问了没答）登记成候选。候选带
 *      id（同一事件只能有一条）、sourceAt（来源事件发生的时间）、expiresAt（有效期）、
 *      intent（说出来是想干什么）、evidence（事实，每条带来源+时间）。
 *   ② 裁决：decide() 是「此刻能不能说」的唯一判定——静默窗口 / 睡前静默 / 负反馈 /
 *      他就在电脑前打字 / 两次欢迎太近 / 已被别的渠道处理。规则直判，不掷骰子。
 *   ③ 留痕：claim 占用（同一刻只给一个渠道）→ settle 结算（said / dropped），
 *      过期待 → expired。**过期不补演**：过了有效期就咽回去，绝不两小时后补一句。
 *
 * 它不生成台词、不调度、不发消息。谁来说由既有通道决定（nudgeTimer 说欢迎、
 * chatter/回复读约定候选、聊天心事读「可提之事」）。多一个调度器就是第四个时钟，
 * 任务书红线里明确不要。
 *
 * 所有函数都接受 { dir, now }，可纯跑（见 test/expression-candidates.test.js）。
 */
const fs = require('node:fs')
const path = require('node:path')

/** 事件种类 → 默认意图 + 有效期（有效期从**事件发生时刻**算起，不是从登记时刻）
 *  0.89.0 C2：加 priority（价值层级，任务书点名的从高到低）与 maxPerDay（每日上限）。
 *    priority 3 = 功能性/他明确在等的话（约定到点、他问过没答）；
 *    priority 2 = 有真实成果或来由的分享（做完一件事）；
 *    priority 1 = 问候/告知（回来、离开）——值得说，但永远不该挤掉前两级。
 *  due() 按价值排序；maxPerDay 限制「今天已经说出口」的条数，超限的候选留在
 *  pending 里自然过期——不是丢掉，是今天不再说。 */
const KINDS = {
  'local-ready': { label:'自己的待表达片段', intent:'share', ttlMs:120000, priority:2 },
  back: { label: '他回来了', intent: 'welcome', ttlMs: 3 * 60e3, priority: 1 },
  leave: { label: '他走了', intent: 'notice', ttlMs: 10 * 60e3, priority: 1 },
  'activity-done': { label: '你做完了一件事', intent: 'share', ttlMs: 2 * 3600e3, priority: 2 },
  /* H1.6-trouble：一次真实写作失败后留在检查点的困难；只作 45 分钟内可提可不提的候选，
     每个角色每个本地日最多一条（id 按角色+本地日），到期自然咽回去，不催问、不固定汇报。 */
  'activity-trouble': { label: '刚才有件事没做成', intent: 'share', ttlMs: 45 * 60e3, priority: 2, maxPerDay: 1 },
  due: { label: '约定到点了', intent: 'remind', ttlMs: 30 * 60e3, priority: 3 },
  // 问了没答：不是催问，是「这件事你还没接上」的当天事实
  unanswered: { label: '你问过的话他没答', intent: 'ask-after', ttlMs: 6 * 3600e3, priority: 2, maxPerDay: 2 }
}

/** 没写 priority 的种类兜底（自定义 kind 不该被挤到最前面） */
const DEFAULT_PRIORITY = 1

/** 同一 kind 两次开口的最小间隔（只对「他自己发生了好几次」的 kind 有意义） */
const GAP_MS = {
  back: 2 * 3600e3,   // 两次欢迎至少隔 2h（沿用 0.54.4 的 WELCOME_GAP）
  leave: 30 * 60e3
}

/** 回来不足这么久就不值得单独迎一句（她自己会注意到，但不必开口） */
const BACK_MIN_MS = 10 * 60e3

const MAX_ITEMS = 200        // 台账上限（pending 永不裁剪）
const KEEP_SETTLED = 60      // 已结算的保留条数（排查用）
const LEDGER_MAX_BYTES = 256 * 1024

let wsDirFn = () => ''
/** 宿主注册工作区目录提供者（切角色时重新注册即可） */
function setWsDir (fn) { if (typeof fn === 'function') wsDirFn = fn }

function dirOf (dir) {
  const w = dir || (wsDirFn ? wsDirFn() : '')
  return w ? path.join(w, 'pc', 'expression') : ''
}
function queueFile (dir) { const d = dirOf(dir); return d ? path.join(d, 'queue.json') : '' }
function ledgerFile (dir) { const d = dirOf(dir); return d ? path.join(d, 'ledger.jsonl') : '' }

function ensureDir (dir) {
  const d = dirOf(dir)
  if (!d) return ''
  try { fs.mkdirSync(d, { recursive: true }) } catch { return '' }
  return d
}

function readJson (f) {
  if (!f) return null
  try { return JSON.parse(fs.readFileSync(f, 'utf8')) } catch { return null }
}

/** 原子写：先写 .tmp 再 rename，避免半截 JSON 被读到 */
function writeJson (f, obj) {
  if (!f) return false
  try {
    const tmp = f + '.tmp'
    fs.writeFileSync(tmp, JSON.stringify(obj, null, 1), 'utf8')
    fs.renameSync(tmp, f)
    return true
  } catch { return false }
}

function ts (v) {
  const n = typeof v === 'function' ? Number(v()) : Number(v)
  return Number.isFinite(n) && n > 0 ? n : Date.now()
}

function load (dir) {
  const j = readJson(queueFile(dir))
  const out = { v: 1, items: [], meta: { lastSaidAt: {}, updatedAt: 0 } }
  if (!j || !Array.isArray(j.items)) return out
  out.items = j.items.filter((x) => x && x.id && x.kind)
  const m = j.meta || {}
  out.meta.lastSaidAt = (m.lastSaidAt && typeof m.lastSaidAt === 'object') ? m.lastSaidAt : {}
  out.meta.updatedAt = Number(m.updatedAt) || 0
  return out
}

function save (dir, q) {
  const f = queueFile(dir)
  if (!f) return q
  ensureDir(dir)
  q.meta.updatedAt = Date.now()
  writeJson(f, q)
  return q
}

/** 裁剪：pending/claimed 全留，已结算的只留最近 KEEP_SETTLED 条 */
function trim (q) {
  const live = q.items.filter((x) => x.status === 'pending' || x.status === 'claimed')
  const done = q.items.filter((x) => x.status !== 'pending' && x.status !== 'claimed')
    .sort((a, b) => (Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0))
    .slice(0, KEEP_SETTLED)
  q.items = live.concat(done)
    .sort((a, b) => (Number(a.createdAt) || 0) - (Number(b.createdAt) || 0))
    .slice(-MAX_ITEMS)
  return q
}

const LEDGER_FIELDS = ['id', 'kind', 'intent', 'sourceAt', 'expiresAt', 'status', 'claimedBy', 'saidAt', 'saidText', 'dropWhy', 'why']
function appendLedger (dir, op, item, at) {
  const f = ledgerFile(dir)
  if (!f) return
  ensureDir(dir)
  const row = { op, at }
  for (const k of LEDGER_FIELDS) if (item[k] !== undefined && item[k] !== '') row[k] = item[k]
  try {
    try {
      if (fs.statSync(f).size > LEDGER_MAX_BYTES) {
        fs.renameSync(f, path.join(path.dirname(f), 'ledger.old-' + new Date(at).toISOString().slice(0, 10) + '.jsonl'))
      }
    } catch { }
    fs.appendFileSync(f, JSON.stringify(row) + '\n', 'utf8')
  } catch { }
}

/** 证据：每条都是 { label, value, at, source }——事实必须带来源和时间，缺来源的丢掉 */
function normEvidence (list) {
  if (!Array.isArray(list)) return []
  const out = []
  for (const e of list) {
    if (!e) continue
    const label = String(e.label || '').trim()
    if (!label) continue
    out.push({
      label: label.slice(0, 60),
      value: String(e.value == null ? '' : e.value).slice(0, 160),
      at: Number(e.at) || 0,
      source: String(e.source || '').slice(0, 40)
    })
    if (out.length >= 8) break
  }
  return out
}

/**
 * 登记一条候选。同一个 id 只登记一次（同一事件跨渠道只处理一次的地基）。
 * @returns {{ok:boolean, created:boolean, item?:object, error?:string}}
 */
function raise (o) {
  const x = o || {}
  const now = ts(x.now)
  const id = String(x.id || '').trim()
  if (!id) return { ok: false, created: false, error: 'missing-id' }
  const q = load(x.dir)
  const hit = q.items.find((i) => i.id === id)
  if (hit) return { ok: true, created: false, item: hit }
  const kind = String(x.kind || 'unknown')
  const meta = KINDS[kind] || {}
  const sourceAt = Number(x.sourceAt) || now
  const ttl = Number(x.ttlMs) || meta.ttlMs || 30 * 60e3
  const item = {
    id: id.slice(0, 120),
    kind: kind.slice(0, 32),
    intent: String(x.intent || meta.intent || 'share').slice(0, 24),
    sourceAt,
    expiresAt: Number(x.expiresAt) || sourceAt + ttl,
    evidence: normEvidence(x.evidence),
    data: (x.data && typeof x.data === 'object') ? x.data : {},
    /* 0.86.0（第二轮 C3 前置）：候选属于哪个角色/工作区。切角色后旧角色的
       欢迎不许进新角色——登记时就固定身份，不靠消费时的全局当前角色。 */
    roleId: String(x.roleId || '').slice(0, 80),
    workspace: String(x.workspace || '').slice(0, 400),
    status: 'pending',
    createdAt: now,
    updatedAt: now,
    claimedBy: '',
    claimedAt: 0,
    claimedRole: '',
    claimedWs: '',
    claimedGen: '',
    saidAt: 0,
    saidText: '',
    saidVia: '',
    dropWhy: '',
    seenAt: 0
  }
  q.items.push(item)
  trim(q)
  save(x.dir, q)
  appendLedger(x.dir, 'raise', item, now)
  return { ok: true, created: true, item }
}

// Refresh host evidence without reopening, extending, claiming or delivering an
// existing event. In particular a legacy creative excerpt is not an observation.
function refreshEvidence (o = {}) {
  const q = load(o.dir)
  const item = q.items.find(row => row.id === String(o.id || ''))
  if (!item) return { ok: false, error: 'not-found' }
  if (!o.roleId || !o.workspace || item.roleId !== o.roleId ||
      path.resolve(item.workspace || '.') !== path.resolve(o.workspace) ||
      item.kind !== 'activity-done') return { ok: false, error: 'scope-mismatch' }
  const evidence = normEvidence(o.evidence)
  if (!evidence.length || evidence.some(row => !row.source)) return { ok: false, error: 'missing-evidence' }
  let data = item.data
  if (Object.hasOwn(o, 'workDiscussion')) {
    if(Object.hasOwn(item.data||{},'workDiscussionVersion')&&item.data.workDiscussionVersion!==1)return {ok:false,error:'discussion-version-unsupported'}
    const discussion = o.workDiscussion
    if (discussion !== null) {
      const activityId = item.data?.activityId || (item.id.startsWith('act:') ? item.id.slice(4) : '')
      const actual = require('./activity').discussionForActivity({dir:o.workspace,roleId:o.roleId,activityId})
      const project=actual?.binding?.projectId
      if ((project ? item.id!=='project:'+project+':'+actual.binding.projectRevision || (item.data?.projectId&&item.data.projectId!==project) || (item.data?.projectRevision&&item.data.projectRevision!==actual.binding.projectRevision) : !!item.data?.projectId) || !actual || actual.discussionSha256 !== discussion?.discussionSha256 ||
          !require('./workDiscussion').validate(discussion,{roleId:o.roleId,workspace:o.workspace,activityId}).ok) return {ok:false,error:'discussion-binding-mismatch'}
    }
    data = {...(item.data||{}),...(discussion?{kind:'write',...(discussion.binding.projectId?{projectId:discussion.binding.projectId,projectRevision:discussion.binding.projectRevision}:{})}:{}),workDiscussionVersion:1,workDiscussion:discussion}
  }
  if (JSON.stringify(evidence) === JSON.stringify(item.evidence) && JSON.stringify(data) === JSON.stringify(item.data)) return { ok: true, changed: false, item }
  item.evidence = evidence
  item.data = data
  const file = queueFile(o.dir)
  if (!file || !ensureDir(o.dir) || !writeJson(file, q)) return { ok: false, error: 'save-failed' }
  appendLedger(o.dir, 'refresh-evidence', item, ts(o.now))
  return { ok: true, changed: true, item }
}

function candidateEvidence (candidate) {
  const id = candidate?.data?.activityId || (typeof candidate?.id==='string'&&candidate.id.startsWith('act:') ? candidate.id.slice(4) : '')
  const hostWriting = candidate?.kind === 'activity-done' && !candidate.data?.kind && id && candidate.workspace && candidate.roleId && require('./activity').workProjectionForActivity({dir:candidate.workspace,roleId:candidate.roleId,activityId:id})
  // A bare projectId on an old/custom activity is not enough to reinterpret
  // its evidence.  Only project candidates carrying the bound activity or
  // revision (or the canonical project id) enter the guarded project
  // projection.  This preserves the established evidence contract for
  // unrelated candidates while keeping real project returns source-bound.
  const boundProject = candidate?.data?.projectId &&
    (candidate.data?.activityId || candidate.data?.projectRevision || candidate.id?.startsWith('project:'))
  if(candidate?.kind==='activity-done'&&(boundProject||hostWriting?.kind==='digital-project-work'||candidate.id?.startsWith('project:'))){
    const d=candidateDiscussion(candidate),work=d&&require('./activity').workProjectionForActivity({dir:candidate.workspace,roleId:candidate.roleId,activityId:id})
    return[{label:'数字项目操作',value:work?work.text:'存在项目收尾记录，当前作品来源待复核；不能据此补写现实经历或声称用户已经收到',at:Number(candidate.sourceAt)||0,source:'activity/数字项目'}]
  }
  if (candidate?.kind === 'activity-done' && !candidate.data?.projectId && (candidate.data?.kind === 'write' || Object.hasOwn(candidate.data||{},'workDiscussionVersion') || hostWriting)) {
    // Also covers historical candidates no longer backed by the current activity.
    return [{ label: '数字作品活动', value: '完成了一次数字手记写作；正文是作品内容，不能当作作者的现实经历',
      at: Number(candidate.sourceAt) || 0, source: 'activity/数字作品' }]
  }
  return candidate?.evidence || []
}

function candidateDiscussion (candidate, options = {}) {
  if (candidate?.kind !== 'activity-done' || typeof candidate.roleId!=='string' || !candidate.roleId || typeof candidate.workspace!=='string' || !candidate.workspace ||
      (options.dir && path.resolve(options.dir).toLowerCase() !== path.resolve(candidate.workspace).toLowerCase())) return null
  const activityId = candidate.data?.activityId || (typeof candidate.id==='string'&&candidate.id.startsWith('act:') ? candidate.id.slice(4) : '')
  if (!activityId) return null
  if(Object.hasOwn(candidate.data||{},'workDiscussionVersion')&&(candidate.data.workDiscussionVersion!==1||!candidate.data.workDiscussion))return null
  const actual = require('./activity').discussionForActivity({dir:candidate.workspace,roleId:candidate.roleId,activityId})
  if (!actual) return null
  const project=actual.binding.projectId
  if(project){if(candidate.id!=='project:'+project+':'+actual.binding.projectRevision || (candidate.data?.projectId!==undefined&&candidate.data.projectId!==project) || (candidate.data?.projectRevision!==undefined&&candidate.data.projectRevision!==actual.binding.projectRevision))return null}
  else if(candidate.data?.projectId||candidate.id?.startsWith('project:'))return null
  const cached = candidate.data?.workDiscussion
  if (cached != null && (!require('./workDiscussion').validate(cached,{roleId:candidate.roleId,workspace:candidate.workspace,activityId}).ok || cached.discussionSha256 !== actual.discussionSha256)) return null
  return actual
}

/** 某种 kind 今天（本地日）已经说出口的条数——每日上限的账（读台账自身，不另立账本） */
function saidToday (q, kind, now) {
  const d = new Date(now)
  const dayStart = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime()
  return q.items.filter((i) => i.kind === kind && i.status === 'said' &&
    (Number(i.saidAt) || 0) >= dayStart).length
}

// A short-lived scheduling hint, derived from the existing candidate owner or
// this tick's verified input edge. It is never a new event ledger or evidence
// that someone left/returned, and never grants expression permission.
function turningPoint ({ candidates = [], transition = null, roleId, workspace, now = Date.now() } = {}) {
  if (!roleId || !workspace) return null
  const sameScope = row => row && row.roleId === roleId && samePath(row.workspace, workspace)
  const edge = sameScope(transition) && transition.at > 0 && transition.at <= now && transition.expiresAt > now &&
    now - transition.at <= 90000 && ['focus-pause', 'desktop-return', 'presence-return'].includes(transition.kind)
    ? transition : null
  const candidate = candidates.filter(row => sameScope(row) && row.status === 'pending' &&
    ['activity-done', 'back'].includes(row.kind) && row.sourceAt > 0 && row.sourceAt <= now &&
    now - row.sourceAt <= 90000 && row.expiresAt > now && candidateEvidence(row).length > 0)
    .sort((a, b) => b.sourceAt - a.sourceAt)[0]
  if (candidate) return { id: candidate.id, kind: candidate.kind, at: candidate.sourceAt,
    expiresAt: Math.min(candidate.expiresAt, candidate.sourceAt + 90000), roleId, workspace }
  return edge
}

function samePath (a, b) {
  if (typeof a !== 'string' || !a || typeof b !== 'string' || !b) return false
  const left = path.resolve(a), right = path.resolve(b)
  return process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right
}

/** 当前可表达的候选（只读；不改状态）。
 *  0.89.0 C2：按价值层级排（priority 高的在前，同级按最新）；带 maxPerDay 的
 *  kind 超过当日已说条数的候选不返回（留在 pending，到点自然过期——不丢账）。 */
function due (o) {
  const x = o || {}
  const now = ts(x.now)
  const kinds = Array.isArray(x.kinds) && x.kinds.length ? new Set(x.kinds) : null
  const limit = Math.max(1, Number(x.limit) || 4)
  const q = load(x.dir)
  const saidCount = {}
  return q.items
    .filter((i) => i.status === 'pending')
    .filter((i) => !(Number(i.expiresAt) && now > Number(i.expiresAt)))
    .filter((i) => !kinds || kinds.has(i.kind))
    .filter((i) => {
      const cap = (KINDS[i.kind] || {}).maxPerDay
      if (!cap) return true
      saidCount[i.kind] = saidCount[i.kind] == null ? saidToday(q, i.kind, now) : saidCount[i.kind]
      if (saidCount[i.kind] >= cap) return false
      saidCount[i.kind]++
      return true
    })
    .sort((a, b) => {
      const pa = (KINDS[a.kind] || {}).priority || DEFAULT_PRIORITY
      const pb = (KINDS[b.kind] || {}).priority || DEFAULT_PRIORITY
      if (pa !== pb) return pb - pa
      return (Number(b.sourceAt) || 0) - (Number(a.sourceAt) || 0)
    })
    .slice(0, limit)
    .map((i) => Object.assign({}, i, { ageMs: now - (Number(i.sourceAt) || now), leftMs: Number(i.expiresAt) - now }))
}

/** 占用：同一刻只给一个渠道说（桌面/QQ/手机），别人拿到 handled */
function claim (o) {
  const x = o || {}
  const now = ts(x.now)
  const id = String(x.id || '')
  if (!id) return { ok: false, error: 'missing-id' }
  const q = load(x.dir)
  const it = q.items.find((i) => i.id === id)
  if (!it) return { ok: false, error: 'not-found' }
  if (it.status === 'claimed' && it.claimedBy !== String(x.by || '')) return { ok: false, error: 'claimed', item: it }
  if (it.status !== 'pending' && it.status !== 'claimed') return { ok: false, error: 'handled:' + it.status, item: it }
  if (Number(it.expiresAt) && now > Number(it.expiresAt)) return { ok: false, error: 'expired', item: it }
  it.status = 'claimed'
  it.claimedBy = String(x.by || 'desktop').slice(0, 20)
  it.claimedAt = now
  /* 0.86.0（第二轮 B1）：领取时固定身份与这一轮生成的标识。
     生成是异步的——等模型返回的十几秒里，他可能已经开口、可能切了角色、
     候选也可能过期。重判时靠这三项判断「这还是不是原来那件事」。 */
  it.claimedRole = String(x.roleId || it.roleId || '').slice(0, 80)
  it.claimedWs = String(x.workspace || it.workspace || '').slice(0, 400)
  it.claimedGen = String(x.genId || '').slice(0, 60)
  it.updatedAt = now
  save(x.dir, q)
  appendLedger(x.dir, 'claim', it, now)
  return { ok: true, item: it }
}

/**
 * 结算。status: said（说出去了）/ dropped（决定不说）/ expired（过期咽回去）
 * 「说了」要记文本，这是跨渠道去重与复读闸的共用账本。
 */
function settle (o) {
  const x = o || {}
  const now = ts(x.now)
  const id = String(x.id || '')
  const status = ['said', 'dropped', 'expired'].includes(x.status) ? x.status : 'dropped'
  const q = load(x.dir)
  const it = q.items.find((i) => i.id === id)
  if (!it) return { ok: false, error: 'not-found' }
  if (it.status === 'said' || it.status === 'dropped' || it.status === 'expired') return { ok: false, error: 'already:' + it.status, item: it }
  it.status = status
  it.updatedAt = now
  if (status === 'said') {
    it.saidAt = now
    it.saidText = String(x.text || '').slice(0, 120)
    it.claimedBy = String(x.by || it.claimedBy || 'desktop').slice(0, 20)
    /* said 的语义（0.86.0 第二轮 B1 定死）：**文本真的显示出来，或语音真的开始播**。
       被静默窗口/负反馈收着的、出口报错的，一律不算说出口——不许记说、不许推进
       「两次欢迎至少隔 2h」、不许记「迎了他一句」的经历。
       via 记「哪种出口成立」：displayed（气泡）/ spoken（语音）/ both。 */
    it.saidVia = String(x.via || '').slice(0, 20)
    q.meta.lastSaidAt[it.kind] = now
  } else {
    it.dropWhy = String(x.why || (status === 'expired' ? 'ttl' : 'decided-not-to')).slice(0, 60)
  }
  save(x.dir, q)
  appendLedger(x.dir, status, it, now)
  return { ok: true, item: it }
}

/** 只标「注入给模型看过」（不是说过）——避免同一件事每轮都往提示词里塞 */
function markSeen (o) {
  const x = o || {}
  const now = ts(x.now)
  const q = load(x.dir)
  let n = 0
  for (const i of q.items) {
    if (i.status === 'pending' && (!x.ids || x.ids.includes(i.id))) { i.seenAt = i.seenAt || now; n++ }
  }
  if (n) save(x.dir, q)
  return n
}

/**
 * 生成后的重判：「这条候选现在还该不该说出来」（0.86.0 第二轮 B1）。
 * 生成是异步的：等模型那十几秒里，他可能已经开口、可能切了角色、候选也可能过期。
 * 0.85.0 是在生成**前**裁决一次，生成后直接发送并登记 said —— 于是「他已经在提问了，
 * 欢迎还补在回答后面」「欢迎过期两分钟才冒出来」都可能发生。
 *
 * 只读，不改状态（要不要 drop 由调用方 settle，避免第二套状态机）。
 */
function stillValid (o) {
  const x = o || {}
  const now = ts(x.now)
  const id = String(x.id || '')
  if (!id) return { ok: false, why: 'missing-id' }
  const q = load(x.dir)
  const it = q.items.find((i) => i.id === id)
  if (!it) return { ok: false, why: 'not-found' }
  if (it.status === 'said') return { ok: false, why: 'already-said', item: it }
  if (it.status === 'dropped') return { ok: false, why: 'already-dropped:' + (it.dropWhy || ''), item: it }
  if (it.status === 'expired') return { ok: false, why: 'expired', item: it }
  if (it.status === 'pending') return { ok: false, why: 'not-claimed', item: it }
  const by = String(x.by || 'desktop').slice(0, 20)
  if (it.claimedBy && it.claimedBy !== by) return { ok: false, why: 'other-channel:' + it.claimedBy, item: it }
  if (Number(it.expiresAt) && now > Number(it.expiresAt)) return { ok: false, why: 'expired', item: it }
  const role = String(x.roleId || '')
  if (it.claimedRole && role && it.claimedRole !== role) return { ok: false, why: 'role-changed', item: it }
  const ws = String(x.workspace || '')
  if (it.claimedWs && ws && it.claimedWs !== ws) return { ok: false, why: 'workspace-changed', item: it }
  const gen = String(x.genId || '')
  if (it.claimedGen && gen && it.claimedGen !== gen) return { ok: false, why: 'gen-cancelled', item: it }
  return { ok: true, why: '', item: it }
}

/**
 * 把某一类的在途候选整体作废（0.86.0 B1）：他开口了 → 欢迎已经没有意义。
 * 走真实的用户事件，而不是让调用方手动 settle 某一条。
 * @returns {number} 作废条数
 */
function dropKind (o) {
  const x = o || {}
  const now = ts(x.now)
  const kind = String(x.kind || '')
  if (!kind) return 0
  const q = load(x.dir)
  let n = 0
  for (const it of q.items) {
    if (it.kind !== kind) continue
    if (it.status !== 'pending' && it.status !== 'claimed') continue
    it.status = 'dropped'
    it.dropWhy = String(x.why || 'drop-kind').slice(0, 60)
    it.updatedAt = now
    n++
    appendLedger(x.dir, 'dropped', it, now)
  }
  if (n) save(x.dir, q)
  return n
}

/**
 * 出口结果是否算「说出口了」（0.86.0 第二轮 B1 的唯一判定）。
 * 只有文本真的上屏（displayed）或语音真的开始播（spoken）才算；
 * suppressed（决定不说）/ failed（投递失败）/ interrupted（没说完）都不算。
 * 账本、欢迎间隔、「迎了他一句」的经历全部读这一个函数，不许各自再写一套。
 */
function countsAsSaid (res) {
  if (!res || typeof res !== 'object') return false
  return res.outcome === 'displayed' || res.outcome === 'spoken'
}

/** 过期清扫：过期的一律咽回去（写 expired 留痕），返回被咽掉的，供调用方进念头池 */
function sweep (o) {
  const x = o || {}
  const now = ts(x.now)
  const q = load(x.dir)
  const out = []
  for (const i of q.items) {
    if (i.status !== 'pending' && i.status !== 'claimed') continue
    if (!Number(i.expiresAt) || now <= Number(i.expiresAt)) continue
    i.status = 'expired'
    i.dropWhy = i.dropWhy || 'ttl'
    i.updatedAt = now
    out.push(Object.assign({}, i))
  }
  if (!out.length) return out
  trim(q)
  save(x.dir, q)
  for (const i of out) appendLedger(x.dir, 'expired', i, now)
  return out
}

/** 某种 kind 最近一次说出口的时间（跨重启；decide 的间隔判定用） */
function lastSaidAt (o) {
  const x = o || {}
  const q = load(x.dir)
  return Number((q.meta.lastSaidAt || {})[String(x.kind || '')]) || 0
}

/**
 * 统一裁决：此刻这条候选能不能说。
 * 所有判定都从 ctx 注入（这一层不认识 index 的模块），规则直判不掷骰。
 * @param {object} cand 候选
 * @param {{now, hushAllows, sleepQuiet, displeasure, lastUserAt, talkExclMs,
 *          lastSaidAt, gapMs, greetExclMs, lastGreetAt, greetingPref}} ctx
 * @returns {{ok:boolean, why:string}}
 */
function decide (cand, ctx) {
  const c = cand || {}
  const k = ctx || {}
  const now = Number(k.now) || Date.now()
  if (!c.id) return { ok: false, why: 'no-candidate' }
  if (c.status && c.status !== 'pending') return { ok: false, why: 'handled:' + c.status }
  if (Number(c.expiresAt) && now > Number(c.expiresAt)) return { ok: false, why: 'expired' }
  // 约定提醒是功能性的话（同闹钟），静默窗口与负反馈都拦不住
  const funcKind = c.kind === 'due'
  if (!funcKind && typeof k.hushAllows === 'function' && !k.hushAllows(c.kind)) return { ok: false, why: 'hush' }
  if (!funcKind && k.sleepQuiet) return { ok: false, why: 'sleep' }
  const d = Number(k.displeasure) || 0
  if (!funcKind && d >= 0.75) return { ok: false, why: 'displeasure' }
  if (c.kind === 'back') {
    // Explicit user greeting preference shares this single welcome decision
    // entry instead of opening a second scheduler. less retires this candidate
    // (no catch-up); more only shortens the existing welcome gap and never
    // bypasses higher-priority presence, quiet, negative-feedback or mutual-exclusion gates.
    const gp = k.greetingPref && typeof k.greetingPref === 'object' ? k.greetingPref : null
    if (gp && gp.level === 'less') return { ok: false, why: 'pref-less' }
    // 他 5 分钟内还在打字/说话——人就在电脑前，不存在「欢迎回来」
    const lu = Number(k.lastUserAt) || 0
    if (lu && now - lu < (Number(k.talkExclMs) || 5 * 60e3)) return { ok: false, why: 'just-talked' }
    // 出去一会儿（<10min）不值得单独迎一句；这期间她真做了点什么才说（有来由才开口）
    const awayMs = Number((c.data && c.data.awayMs) || 0)
    const act = Number((c.data && c.data.actAgeMs) || 0)
    if (awayMs && awayMs < BACK_MIN_MS && !(act && act < 60 * 60e3)) return { ok: false, why: 'too-short' }
    const last = Number(k.lastSaidAt) || 0
    let welcomeGap = Number(k.gapMs) || GAP_MS.back
    if (gp && gp.level === 'more') {
      const raw = Number(gp.mult)
      const factor = Number.isFinite(raw) && raw > 0 ? Math.min(1, raw) : 0.6
      welcomeGap *= factor
    }
    if (last && now - last < welcomeGap) return { ok: false, why: 'welcome-gap' }
    // 0.54.4 问候互斥：watch 的时间观念链刚问候过，这句让位（防同一分钟内两次早上好）
    const lg = Number(k.lastGreetAt) || 0
    if (lg && now - lg < (Number(k.greetExclMs) || 10 * 60e3)) return { ok: false, why: 'greet-exclusive' }
  }
  if (c.kind === 'leave') {
    const last = Number(k.lastSaidAt) || 0
    if (last && now - last < (Number(k.gapMs) || GAP_MS.leave)) return { ok: false, why: 'leave-gap' }
  }
  return { ok: true, why: 'ok' }
}

/** 本地时刻 HH:MM（证据里用，别给模型 ISO 串） */
function hhmm (v) {
  const t = Number(v) || 0
  if (!t) return ''
  const d = new Date(t)
  return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0')
}

/** 时长的人话（证据里用） */
function durText (ms) {
  const m = Math.round((Number(ms) || 0) / 60e3)
  if (m < 60) return m + ' 分钟'
  const h = Math.floor(m / 60)
  const r = m % 60
  return h + ' 小时' + (r ? ' ' + r + ' 分钟' : '')
}

/**
 * 证据块（给提示词）。任务书硬要求：事实带来源+时间+有效期。
 * 空 evidence 返回空串——没有证据的事宁可不提，也不许编。
 */
function evidenceOf (cand, o) {
  const c = cand || {}
  const ev = candidateEvidence(c)
  if (!ev.length) return ''
  const now = Number((o && o.now) || Date.now())
  const lines = ev.map((e) => {
    const at = e.at ? '（' + hhmm(e.at) + '）' : ''
    const src = e.source ? '〔' + e.source + '〕' : ''
    return '· ' + e.label + (e.value ? '：' + e.value : '') + at + src
  })
  const left = Number(c.expiresAt) - now
  const ttl = left > 0 ? '（这些是刚发生不久的事，' + durText(left) + '内有效，过了就别再提）' : '（已经过期了，别提）'
  const discussion = left > 0 ? require('./workDiscussion').render(candidateDiscussion(c,o)) : ''
  return '【这件事有据可查——只能说到这个程度，上面没写的细节不许补】\n' + lines.join('\n') + '\n' + ttl + (discussion ? '\n' + discussion : '')
}

/**
 * 「可提之事」块（聊天/自语注入）：不是待办清单，最多提一件。
 * 收三类有实际用处的事：
 *   · activity-done — 你刚做完一件事，想分享就分享（别汇报进度）
 *   · unanswered    — 你问过他没答，最多自然带一句，不许追
 *   · leave         — 他刚离开了一会儿（10 分钟窗口内），他要是说起「我去倒水」你能接上
 * 回来/欢迎有专属出口（nudgeTimer 消费 back 候选），不往聊天里塞。
 */
function pendingBlock (o) {
  const x = o || {}
  const now = ts(x.now)
  const max = Math.max(1, Number(x.max) || 2)
  // Direct chat reads the relevant activity from its owner. A pending share
  // still belongs to the autonomous outlet and is neither claimed nor dropped.
  const kinds = x.includeActivity === false ? ['unanswered', 'leave'] : ['activity-done', 'activity-trouble', 'unanswered', 'leave']
  const list = due({ dir: x.dir, now, kinds, limit: max })
  if (!list.length) return ''
  const lines = list.map((c) => {
    if (c.kind === 'activity-done') {
      const ev = candidateEvidence(c)[0] || {}
      const discussion = require('./workDiscussion').render(candidateDiscussion(c,{dir:x.dir}))
      return '· ' + hhmm(c.sourceAt) + ' ' + (ev.value || '你做完了一件事') +
        '——你要是想提就提一句，不想提就算了（别汇报进度）' + (discussion ? '\n' + discussion : '')
    }
    if (c.kind === 'activity-trouble') {
      const note = String((c.data && c.data.note) || '').slice(0, 180) || '你刚才有件事没做成'
      return '· ' + hhmm(c.sourceAt) + ' ' + note +
        '——这会儿要是有自然的话头、他也方便听，可以轻轻提一句；不想提、他正忙或没这个话头就算了，别追着说，也别把这次说成做成了'
    }
    if (c.kind === 'leave') {
      return '· ' + hhmm(c.sourceAt) + ' 他离开了一会儿' +
        '——他说起时你知道这件事就行，不用主动问「你去哪了」'
    }
    const q = (c.data && c.data.text) || ((c.evidence || [])[0] && (c.evidence || [])[0].value) || ''
    return '· ' + hhmm(c.sourceAt) + ' 你问过他「' + String(q).slice(0, 40) + '」，他没答' +
      '——你知道这件事就行，**不用再问一遍**（他要是自己提起，你自然接上；这不是他欠你的）'
  })
  return '【你手边有几件还没说出口的事（最多提一件，聊到了才提；不提也不会记仇）】\n' + lines.join('\n')
}

/** 调试/设置页用：台账全量（不写盘） */
function list (o) {
  const x = o || {}
  const q = load(x.dir)
  return q.items.map((i) => Object.assign({}, i))
}

module.exports = {
  KINDS, GAP_MS, BACK_MIN_MS, MAX_ITEMS, KEEP_SETTLED, DEFAULT_PRIORITY,
  setWsDir, dirOf, queueFile, ledgerFile,
  raise, refreshEvidence, due, claim, settle, markSeen, sweep, lastSaidAt, turningPoint,
  stillValid, dropKind, countsAsSaid,
  decide, evidenceOf, pendingBlock, list,
  hhmm, durText
}
