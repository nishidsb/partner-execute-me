'use strict'
/**
 * draftPoint — 共享指向与共同选择的核心裁决（JR 任务书，0.93.0）
 *
 * ── 修的是什么 ──────────────────────────────────────────────────
 * 之前她的小屏幕只是单向的画：主人看到她在写《某某》，但没法指着其中一段说
 * 「这里有点急」；她自己也指不出「我说的就是这句」。改稿时旧版被 .prev 静默
 * 收走，主人永远没有机会说「我觉得旧版好」。
 *
 * ── 这一层做三件事（不做第四件）────────────────────────────────
 * ① 快照绑定（A3）：草稿按段落切分并编号（重复句靠片段 ID 区分：同文不同段
 *    = idx 不同 → ID 不同）。指向必须绑 {角色, 工作区, 文档ID, 修订ID, 片段ID,
 *    来源, 轮次, 有效期}；改稿/切稿/切角色/关查看器 → 内容对不上即失效。
 * ② 指认校验（A1/A2）：主人指选是只读焦点（随下一条消息附带、一次性消费）；
 *    她的指认是 ⟦point:片段ID⟧ 标记——宿主按快照验 ID、取原文、再请求高亮，
 *    渲染端回报实际呈现才算「已呈现」（假 ID / 渲染失败不记）。模型只收到
 *    选区与有限邻文，不进长期记忆。
 * ③ 共同选择（B）：两版真实留存才开取舍（首版=改稿真改动后的 新版 vs 原稿）；
 *    选择和采用分开结算——「选第二版」解析成决策，采用要走既有提交链核对
 *    基线与落盘；未答/跳过按她的预设继续（记为角色自行决定）；取消=保持原稿。
 *    同一取舍至多邀请一次、主动邀请每天至多一次、同一提交幂等。
 *
 * 纯逻辑：所有时间与时钟可注入，文件读写可注入（测试用内存 fs）。
 * 高亮请求与渲染回报、提交链的真实 IO 由宿主（stage.js / stageRunner / assistant）做。
 */

const path = require('node:path')
const { createHash } = require('node:crypto')
const contentSha = text => createHash('sha256').update(String(text)).digest('hex')

/* ---------------- 小料 ---------------- */

/** 8 位十六进制内容指纹（FNV-1a 32bit；0.87.0 subject.slug 同款思路） */
function hash8 (s) {
  let h = 0x811c9dc5
  const str = String(s || '')
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i)
    h = (h + ((h << 1) + (h << 4) + (h << 7) + (h << 8) + (h << 24))) >>> 0
  }
  return h.toString(16).padStart(8, '0')
}

/** 按空行切段，段号从 1 起。片段 ID = p<段号>-<内容指纹>：重复句同文不同段 ID 必不同。 */
function parasOf (body) {
  const raw = String(body || '').split(/\n\s*\n/)
  const out = []
  for (let i = 0; i < raw.length; i++) {
    const t = raw[i].replace(/\s+$/, '').replace(/^\n+/, '')
    if (!t.trim()) continue
    out.push({ id: 'p' + (i + 1) + '-' + hash8(t), text: t })
  }
  return out
}

function fragById (paras, id) {
  const want = String(id || '')
  const hits = paras.filter((p) => p.id === want)
  return hits.length === 1 ? hits[0] : null // 映射不唯一/不存在 → null（保守）
}

/** 选区与有限邻文（默认前后各 1 段、每段截 160 字）——模型只收到这些，不是全文 */
function clipBlock (paras, fragId, ctx) {
  const x = ctx || {}
  const side = Math.max(0, Number(x.side) || 1)
  const maxLen = Math.max(40, Number(x.maxLen) || 160)
  const i = paras.findIndex((p) => p.id === String(fragId || ''))
  if (i < 0) return ''
  const parts = []
  for (let j = Math.max(0, i - side); j <= Math.min(paras.length - 1, i + side); j++) {
    const mark = j === i ? '▶' : '·'
    parts.push(mark + ' ' + paras[j].text.slice(0, maxLen) + (paras[j].text.length > maxLen ? '…' : ''))
  }
  return parts.join('\n')
}

/* ---------------- 焦点（指向）生命周期 ---------------- */

const FOCUS_TTL_MS = 10 * 60e3        // 指选 10 分钟不发送就自然失效
const FOCUS_CTX_SIDES = 1

function stateOf (s) { return s || (s = { user: null, ryza: null, seq: 0 }) }

/** 主人指选（只读，不触发消息不写盘）。快照必须有 docId/revId/paras。 */
function setUserFocus (s, o) {
  const st = stateOf(s)
  const snap = o && o.snapshot
  if (!snap || !snap.docId || !snap.revId || !Array.isArray(snap.paras)) return { ok: false, why: 'bad-snapshot' }
  const frag = fragById(snap.paras, o && o.fragId)
  if (!frag) return { ok: false, why: 'bad-frag' }
  const now = Number(o.now) || 0
  st.user = {
    kind: 'user',
    roleId: String((o && o.roleId) || ''),
    ws: String((o && o.ws) || ''),
    docId: String(snap.docId),
    revId: String(snap.revId),
    fragId: frag.id,
    text: frag.text,
    source: 'user-pick',
    turn: ++st.seq,
    createdAt: now,
    expiresAt: now + FOCUS_TTL_MS
  }
  return { ok: true, focus: st.user }
}

function clearFocus (s, why) {
  const st = stateOf(s)
  const had = { user: !!st.user, ryza: !!st.ryza }
  st.user = null
  if (why === 'all' || why === 'ryza') st.ryza = null
  return had
}

/** 指向是否仍然有效：未过期 + 角色一致 + 快照内容未变（revId 对得上才算未变） */
function focusValid (s, focus, o) {
  if (!focus) return { ok: false, why: 'none' }
  const now = Number(o.now) || 0
  if (now > focus.expiresAt) return { ok: false, why: 'expired' }
  if ((o.roleId || '') !== focus.roleId) return { ok: false, why: 'role' }
  if ((o.ws || '') !== focus.ws) return { ok: false, why: 'ws' }
  if (o.revNow != null && String(o.revNow) !== focus.revId) return { ok: false, why: 'rev-changed' }
  return { ok: true }
}

/** 随消息附带的选区块（模型只看到这一段与有限邻文）。附带即消费（一次性）。 */
function takeUserFocusBlock (s, o) {
  const st = stateOf(s)
  const f = st.user
  const v = focusValid(s, f, o || {})
  st.user = null // 无论是否有效，这一轮之后旧焦点都撤下（换话题不带旧选区）
  if (!v.ok) return { block: '', why: v.why, consumed: false }
  const snap = o && o.snapshot
  const paras = (snap && snap.revId === f.revId && Array.isArray(snap.paras)) ? snap.paras : parasOf(f.text)
  const clip = clipBlock(paras, f.fragId, { side: FOCUS_CTX_SIDES })
  const block = '（他此刻正指着你的《' + baseNameOf(f.docId) + '》里的这一段跟你说下面的话——回应要对准这一段：\n' +
    clip + '\n不是在说全文，也别整篇点评。）'
  return { block, why: '', consumed: true, focus: f }
}

/** 她的指认块（他接「对，就是这句」时要承接的上下文） */
function ryzaFocusBlock (s, o) {
  const st = stateOf(s)
  const f = st.ryza
  if (!f || !f.presented) return { block: '', why: f ? 'not-presented' : 'none' }
  const v = focusValid(s, f, o || {})
  if (!v.ok) return { block: '', why: v.why }
  if (o && o.revNow != null && String(o.revNow) !== f.revId) return { block: '', why: 'rev-changed' }
  return {
    block: '（你刚才指给他看的就是《' + baseNameOf(f.docId) + '》里的这一句：\n「' + f.text.slice(0, 120) + (f.text.length > 120 ? '…' : '') + '」\n他说「对，就是这句」这类话时，指的就是它。）',
    focus: f
  }
}

function baseNameOf (docId) { return String(docId || '').split('/').pop().replace(/\.md$/, '') }

/* ---------------- 她的指认（⟦point:…⟧ 标记） ---------------- */

const POINT_RE = /⟦point:\s*([A-Za-z0-9_-]+)\s*⟧/g
/* 0.93.0 run1 真实模型实锤：模型会用「⟦point: p2-xxxx⟧」（冒号后带空格）且 ID 本身
   全对——宿主解析容忍空白是健壮性要求，不是放宽：ID 仍必须严格命中快照白名单。 */

/** 从回复里剥出指认标记（标记不进历史/字幕/朗读——awayIntent 同款纪律） */
function peelPoint (text) {
  const ids = []
  const bare = String(text || '').replace(POINT_RE, (_m, id) => { ids.push(id); return '' })
  return { bare: bare.replace(/\s{2,}/g, ' ').trim(), ids, changed: ids.length > 0 }
}

/** 校验她的指认：必须是快照里唯一存在的片段 → 返回原文（宿主据此请求高亮） */
function validatePoint (s, o) {
  const snap = o && o.snapshot
  if (!snap || !Array.isArray(snap.paras)) return { ok: false, why: 'no-snapshot' }
  const frag = fragById(snap.paras, o && o.fragId)
  if (!frag) return { ok: false, why: 'unknown-frag' }
  const st = stateOf(s)
  const now = Number(o.now) || 0
  st.ryza = {
    kind: 'ryza',
    roleId: String((o && o.roleId) || ''),
    ws: String((o && o.ws) || ''),
    docId: String(snap.docId),
    revId: String(snap.revId),
    fragId: frag.id,
    text: frag.text,
    source: 'ryza-point',
    turn: ++st.seq,
    createdAt: now,
    expiresAt: now + FOCUS_TTL_MS,
    presented: false // 渲染端回报实际呈现后才置 true（JR02：假 ID/渲染失败不记已呈现）
  }
  return { ok: true, frag, focus: st.ryza }
}

/** 渲染端回报呈现结果：只有成功才置 presented。
 *  genId=指认代次（turn，同毫秒双指认也能分先后）；迟到回报不覆盖新指认。
 *  兼容旧数据：无 turn 的焦点退回 createdAt 比对。 */
function notePointPresented (s, o) {
  const st = stateOf(s)
  const f = st.ryza
  if (!f) return { ok: false, why: 'none' }
  const want = f.turn != null ? String(f.turn) : String(f.createdAt)
  if (String(o && o.genId || '') !== want) return { ok: false, why: 'stale' }
  if (!(o && o.ok)) { st.ryza = null; return { ok: true, presented: false, why: String((o && o.why) || 'render-fail') } }
  f.presented = true
  return { ok: true, presented: true }
}

/** 迟到的呈现回报不得覆盖新指认（§8-3：对准**她的**指认代次——以前查 user 焦点查错了对象）。
 *  genId < 当前指认的 turn → 迟到；>= 当前 turn → 不是迟到（渲染回报按精确相等在
 *  notePointPresented 里核对，这里只拦明显过期的）。 */
function lateGuard (s, genId) {
  const st = stateOf(s)
  const f = st.ryza
  if (!f || f.turn == null) return false
  const g = Number(genId)
  if (!Number.isFinite(g)) return false
  return g < f.turn
}

/* ---------------- 共同选择（B） ---------------- */

const CHOICE_TTL_MS = 6 * 3600e3       // 取舍 6 小时没人理就过期
const CHOICE_DAY_MAX = 1               // 主动邀请每天至多一次

/** 文本解析：只有明确的「选/用 + 第N版|A/B版」才算决策；「B 挺好」是评价不解析 */
const CHOICE_TEXT_RE = /^\s*(?:选|用|就要|要|就定)\s*(?:第\s*([一二两1-2])\s*版|([ABab])\s*版)\s*[吧。.!！]?\s*$/

function textResolveParse (text) {
  const m = CHOICE_TEXT_RE.exec(String(text || ''))
  if (!m) return null
  if (m[1]) return m[1] === '1' || m[1] === '一' ? 'a' : 'b'
  return String(m[2]).toLowerCase()
}

/** 开取舍：两版真实内容都必须在场且不同（同文没有「取舍」可言） */
function openChoice (s, o) {
  const st = stateOf(s)
  const a = String((o && o.aBody) || '')
  const b = String((o && o.bBody) || '')
  if (!a || !b) return { ok: false, why: 'missing-version' }
  if (a === b) return { ok: false, why: 'same-content' }
  const now = Number(o.now) || 0
  // 每天至多一次主动邀请（§8-2：按**真实邀请记录**计数——今天落过的 dayKey 都算，
  // 不随取消/决议/过期清零；开出来就是一次真邀请，没有「空邀约」可言）
  const dayKey = dayKeyOf(now)
  const todayInvited = st.choices.filter((c) => c.dayKey === dayKey).length
  if (todayInvited >= CHOICE_DAY_MAX) return { ok: false, why: 'daily-cap' }
  const dup = st.choices.find((c) => c.docId === String(o.docId || '') && c.baseRev === String(o.baseRev || '') &&
    (c.status === 'open' || c.status === 'resolved'))
  if (dup && dup.status === 'open') return { ok: false, why: 'dup' }
  const c = {
    id: 'ch' + now.toString(36) + '-' + hash8(a + '|' + b).slice(0, 6),
    ws: String((o && o.ws) || ''),
    roleId: String((o && o.roleId) || ''),
    docId: String(o && o.docId || ''),
    baseRev: String(o && o.baseRev || ''),
    fragId: String((o && o.fragId) || ''),
    a: { label: String((o && o.aLabel) || '原稿'), body: a, hash: hash8(a) },
    b: { label: String((o && o.bLabel) || '新版'), body: b, hash: hash8(b) },
    prefer: (o && o.prefer) === 'a' ? 'a' : 'b',
    reason: String((o && o.reason) || '').slice(0, 200),
    preset: (o && o.prefer) === 'a' ? 'a' : 'b', // 未答/跳过时按她的预设继续
    createdAt: now,
    expiresAt: now + CHOICE_TTL_MS,
    dayKey,
    invitedAt: now,          // 开取舍即算邀请（JR06：无空邀约——开出来就必须可答）
    status: 'open',
    decidedBy: '', decidedAt: 0,
    adopted: { state: 'none', why: '' } // none|pending|done|failed
  }
  st.choices.push(c)
  if (st.choices.length > 50) st.choices = st.choices.slice(-50)
  return { ok: true, choice: publicChoice(c) }
}

function publicChoice (c) {
  return {
    id: c.id, docId: c.docId, baseRev: c.baseRev, fragId: c.fragId,
    aLabel: c.a.label, bLabel: c.b.label,
    aText: c.a.body.slice(0, 600), bText: c.b.body.slice(0, 600),
    aFull: c.a.body, bFull: c.b.body,
    prefer: c.prefer, reason: c.reason, status: c.status,
    createdAt: c.createdAt, expiresAt: c.expiresAt,
    decidedBy: c.decidedBy, adopted: { state: c.adopted.state, why: c.adopted.why }
  }
}

function openChoiceOf (s, o) {
  const st = stateOf(s)
  const now = Number(o.now) || 0
  for (const c of st.choices) {
    if (c.status !== 'open') continue
    if (now > c.expiresAt) { c.status = 'expired'; continue }
    if ((o.ws || '') !== c.ws || (o.roleId || '') !== c.roleId) continue
    return c
  }
  return null
}

// A broadcast is not evidence that the choice card was visible. The renderer
// reports the exact card identity only after its real DOM has been laid out.
function noteChoicePresented (s, o = {}) {
  const c = openChoiceOf(s, { ws: o.ws, roleId: o.roleId, now: o.now })
  if (!c || o.displayed !== true || c.id !== o.choiceId || c.docId !== o.docId || c.baseRev !== o.baseRev) return { ok: false, why: 'stale-choice' }
  if (!c.presentation) c.presentation = {
    choiceId: c.id, docId: c.docId, baseRev: c.baseRev, displayedAt: Number(o.now),
    aExcerptSha256: contentSha(c.a.body.slice(0, 400)), bExcerptSha256: contentSha(c.b.body.slice(0, 400))
  }
  return { ok: true, displayed: true }
}

/**
 * 决策（一次取舍只决议一次）。by: 'button-a'|'button-b'|'text-a'|'text-b'|'skip'|'cancel'|'preset'
 * 文本路径必须外部先确认这是「当前唯一有效取舍」再进来（多义先澄清，宿主职责）。
 */
function resolveChoice (s, o) {
  const c = o && o.choice
  if (!c || c.status !== 'open') return { ok: false, why: c ? 'not-open' : 'none' }
  const now = Number(o.now) || 0
  if (now > c.expiresAt) { c.status = 'expired'; return { ok: false, why: 'expired' } }
  if (o.roleId && c.roleId && o.roleId !== c.roleId) return { ok: false, why: 'role' }
  const by = String(o.by || '')
  if (by === 'cancel') { c.status = 'cancelled'; c.decidedBy = 'user-cancel'; c.decidedAt = now; return { ok: true, action: 'cancel', choice: publicChoice(c) } }
  if (by === 'skip') { c.status = 'resolved'; c.decidedBy = 'user-skip'; c.decidedAt = now; return { ok: true, action: 'preset', pick: c.preset, choice: publicChoice(c) } }
  let pick = ''
  if (by === 'button-a' || by === 'text-a') pick = 'a'
  else if (by === 'button-b' || by === 'text-b') pick = 'b'
  else return { ok: false, why: 'bad-by' }
  c.status = 'resolved'
  c.decidedBy = by
  c.decidedAt = now
  c.userDecision = { choiceId: c.id, source: by.startsWith('text-') ? 'user-chat' : 'user-button',
    quote: by.startsWith('text-') ? String(o.text || '').slice(0, 800) : (pick === 'a' ? '用第一版' : '用第二版'), pick, at: now }
  c.adopted = { state: 'pending', why: '' } // 已选 ≠ 已采用：落盘由宿主按提交链核对
  return { ok: true, action: 'adopt', pick, choice: publicChoice(c) }
}

/** 决策后实际采用哪一版（§8：别再从 decidedBy 反推——skip/cancel 没有按钮语义，
 *  必须走显式 pickKey 或她的预设；以前 decidedBy='user-skip' 会被当成选了 b）。 */
function pickKeyOf (c, o) {
  const explicit = o && (o.pickKey || o.pick)
  if (explicit === 'a' || explicit === 'b') return explicit
  const by = String(c.decidedBy || '')
  if (by === 'button-a' || by === 'text-a') return 'a'
  if (by === 'button-b' || by === 'text-b') return 'b'
  return c.preset || 'b'
}

/**
 * 采用落盘（沿用既有提交链）。io: {readAbs, commit({abs,before,next})} —— commit 返回
 * workCommit.commit 的结果。核对基线：盘上当前内容指纹 ≠ baseRev → 过期修订不写。
 * 提交后读回核对与所选版本一致才置 done；否则 failed（她不许声称已采用）。
 */
async function adoptChoice (s, o) {
  const c = o && o.choice
  if (!c || c.status !== 'resolved') return { ok: false, why: 'not-resolved' }
  if (c.adopted.state === 'done') return { ok: true, already: true, state: 'done' } // 幂等
  if (c.adopted.state === 'failed') return { ok: false, why: 'prev-failed' }
  const io = o && o.io
  if (!io || typeof io.commit !== 'function') return { ok: false, why: 'no-io' }
  const pickKey = pickKeyOf(c, o)
  const pick = pickKey === 'a' ? c.a : c.b
  let cur = ''
  try { cur = String(await io.readAbs(o.abs)) } catch (e) {
    c.adopted = { state: 'failed', why: 'read-failed' }
    return { ok: false, why: 'read-failed' }
  }
  if (hash8(cur) !== c.baseRev) {
    c.adopted = { state: 'failed', why: 'stale-rev' } // 过期修订：改稿后再决议不覆盖新稿
    return { ok: false, why: 'stale-rev' }
  }
  if (cur === pick.body) { // exact content, not a short fingerprint collision
    c.adopted = { state: 'done', why: 'already-current', pick: pickKey,
      evidence: { contentSha256: contentSha(cur), bytes: Buffer.byteLength(cur), confirmedAt: Number(o.now) } }
    return { ok: true, state: 'done', pick: pickKey }
  }
  let r
  try { r = await io.commit({ abs: o.abs, before: cur, next: pick.body }) } catch (e) {
    c.adopted = { state: 'failed', why: 'commit-error' }
    return { ok: false, why: 'commit-error' }
  }
  if (!r || !r.ok || !r.wrote) {
    c.adopted = { state: 'failed', why: String((r && r.why) || 'commit-failed') }
    return { ok: false, why: c.adopted.why, commit: r }
  }
  // 落盘后读回核对：确认写入内容与所选版本一致
  try {
    const back = String(await io.readAbs(o.abs))
    if (back !== pick.body) {
      c.adopted = { state: 'failed', why: 'confirm-failed' }
      return { ok: false, why: 'confirm-failed' }
    }
  } catch (e) {
    c.adopted = { state: 'failed', why: 'confirm-failed' }
    return { ok: false, why: 'confirm-failed' }
  }
  c.adopted = { state: 'done', why: '', pick: pickKey,
    evidence: { contentSha256: contentSha(pick.body), bytes: Buffer.byteLength(pick.body), confirmedAt: Number(o.now) } }
  return { ok: true, state: 'done', pick: pickKey, commit: r }
}

/**
 * 取消的恢复（§8-1：stageRunner 先提交了新版才开取舍——「取消=保持原稿」必须是
 * 真恢复，不能只结清状态却让新版留在盘上还声称原稿未动）。
 * 基线保护：盘上**仍是取舍时的新版**（hash=baseRev）才写回原稿；盘被第三方改过
 * → stale-rev 拒写、账面如实记 failed。幂等。宿主用真实提交链 io 调用。 */
async function restoreOriginal (s, o) {
  const c = o && o.choice
  if (!c) return { ok: false, why: 'none' }
  if (c.adopted && c.adopted.state === 'done' && c.adopted.pick === 'a') return { ok: true, already: true, restored: true }
  if (c.adopted && c.adopted.state === 'failed') return { ok: false, why: 'prev-failed' }
  if (!['cancelled', 'resolved'].includes(String(c.status || ''))) return { ok: false, why: 'not-closed' }
  const io = o && o.io
  if (!io || typeof io.readAbs !== 'function' || typeof io.commit !== 'function') return { ok: false, why: 'no-io' }
  let cur = ''
  try { cur = String(await io.readAbs(o.abs)) } catch (e) {
    c.adopted = { state: 'failed', why: 'read-failed' }
    return { ok: false, why: 'read-failed' }
  }
  if (hash8(cur) !== c.baseRev) {
    c.adopted = { state: 'failed', why: 'stale-rev' } // 盘上已不是取舍时的新版：不覆盖别人的改动
    return { ok: false, why: 'stale-rev' }
  }
  if (hash8(cur) === c.a.hash) { // 盘上已经是原稿（比如还没人提交过新版）
    c.adopted = { state: 'done', why: 'already-current', pick: 'a' }
    return { ok: true, restored: true, already: true }
  }
  let r
  try { r = await io.commit({ abs: o.abs, before: cur, next: c.a.body }) } catch (e) {
    c.adopted = { state: 'failed', why: 'commit-error' }
    return { ok: false, why: 'commit-error' }
  }
  if (!r || !r.ok || !r.wrote) {
    c.adopted = { state: 'failed', why: String((r && r.why) || 'commit-failed') }
    return { ok: false, why: c.adopted.why, commit: r }
  }
  try {
    const back = String(await io.readAbs(o.abs))
    if (hash8(back) !== c.a.hash) {
      c.adopted = { state: 'failed', why: 'confirm-failed' }
      return { ok: false, why: 'confirm-failed' }
    }
  } catch (e) {
    c.adopted = { state: 'failed', why: 'confirm-failed' }
    return { ok: false, why: 'confirm-failed' }
  }
  c.adopted = { state: 'done', why: '', pick: 'a' }
  return { ok: true, restored: true }
}

/* ---------------- 持久化（取舍要活过重启；焦点不落盘——重启即失效是安全方向） ---------------- */

function dayKeyOf (now) {
  const d = new Date(Number(now) || 0)
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0')
}

function dirOf (dir) { return dir ? path.join(dir, 'pc', 'draftpoint') : '' }

function save (s, o) {
  const st = stateOf(s)
  const d = dirOf(o && o.dir)
  if (!d || typeof (o && o.writeFile) !== 'function') return false
  const slim = st.choices.map((c) => ({
    id: c.id, ws: c.ws, roleId: c.roleId, docId: c.docId, baseRev: c.baseRev, fragId: c.fragId,
    aLabel: c.a.label, aBody: c.a.body, bLabel: c.b.label, bBody: c.b.body,
    prefer: c.prefer, reason: c.reason, preset: c.preset,
    createdAt: c.createdAt, expiresAt: c.expiresAt, dayKey: c.dayKey,
    status: c.status, decidedBy: c.decidedBy, decidedAt: c.decidedAt, adopted: c.adopted,
    presentation: c.presentation, userDecision: c.userDecision
  }))
  try { o.writeFile(path.join(d, 'choices.json'), JSON.stringify({ v: 1, choices: slim })) ; return true } catch { return false }
}

function load (s, o) {
  const st = stateOf(s)
  const d = dirOf(o && o.dir)
  if (!d || typeof (o && o.readFile) !== 'function') return 0
  let raw = ''
  try { raw = String(o.readFile(path.join(d, 'choices.json')) || '') } catch { return 0 }
  if (!raw) return 0
  let j = null
  try { j = JSON.parse(raw) } catch { return 0 }
  const list = Array.isArray(j && j.choices) ? j.choices : []
  let n = 0
  for (const c of list) {
    if (!c || !c.id || !c.aBody || !c.bBody) continue
    st.choices.push({
      id: String(c.id), ws: String(c.ws || ''), roleId: String(c.roleId || ''),
      docId: String(c.docId || ''), baseRev: String(c.baseRev || ''), fragId: String(c.fragId || ''),
      a: { label: String(c.aLabel || '原稿'), body: String(c.aBody), hash: hash8(c.aBody) },
      b: { label: String(c.bLabel || '新版'), body: String(c.bBody), hash: hash8(c.bBody) },
      prefer: c.prefer === 'a' ? 'a' : 'b', preset: c.preset === 'a' ? 'a' : 'b',
      reason: String(c.reason || ''), createdAt: Number(c.createdAt) || 0,
      expiresAt: Number(c.expiresAt) || 0, dayKey: String(c.dayKey || ''),
      status: String(c.status || 'open'), decidedBy: String(c.decidedBy || ''),
      decidedAt: Number(c.decidedAt) || 0,
      presentation: c.presentation && typeof c.presentation === 'object' ? c.presentation : undefined,
      userDecision: c.userDecision && typeof c.userDecision === 'object' ? c.userDecision : undefined,
      adopted: c.adopted && typeof c.adopted === 'object'
        ? { state: String(c.adopted.state || 'none'), why: String(c.adopted.why || ''), pick: c.adopted.pick, evidence: c.adopted.evidence }
        : { state: 'none', why: '' }
    })
    n++
  }
  return n
}

/* ---------------- 通知块（她展示两版与理由，进聊天/气泡） ---------------- */

function choiceBlock (choice) {
  const c = choice || {}
  if (c.status !== 'open') return ''
  const aLabel = (c.a && c.a.label) || c.aLabel || '原稿'
  const bLabel = (c.b && c.b.label) || c.bLabel || '新版'
  const aText = (c.a && c.a.body) || String(c.aText || '')
  const bText = (c.b && c.b.body) || String(c.bText || '')
  return '（有一处取舍想听他定：' + baseNameOf(c.docId) +
    '——【第一版·' + aLabel + '】\n' + aText.slice(0, 200) +
    '\n【第二版·' + bLabel + '】\n' + bText.slice(0, 200) +
    '\n你自己偏向' + (c.prefer === 'a' ? '第一版' : '第二版') + '，理由：' + (c.reason || '（没写）') +
    '\n可以说「选第一版/选第二版」，也可以不作声——不作声就按你的偏向继续。）'
}

function newState () { return { user: null, ryza: null, seq: 0, choices: [] } }

module.exports = {
  hash8, parasOf, fragById, clipBlock,
  FOCUS_TTL_MS, CHOICE_TTL_MS, CHOICE_DAY_MAX,
  setUserFocus, clearFocus, focusValid, takeUserFocusBlock, ryzaFocusBlock,
  peelPoint, validatePoint, notePointPresented, lateGuard,
  openChoice, openChoiceOf, resolveChoice, adoptChoice, restoreOriginal, textResolveParse, choiceBlock, noteChoicePresented,
  dayKeyOf, dirOf, save, load, newState, publicChoice
}
