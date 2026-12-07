'use strict'
/**
 * workfile — 「模型看到的范围」与「允许改的范围」彻底分开（第三轮返工 R1）
 *
 * ── 修的是什么 ──────────────────────────────────────────────────
 * 0.87.0 的改稿场：提示词只给原文前 2400 字（`body0.slice(0, 2400)`），
 * 模型输出「改完的完整正文」，然后**整篇覆盖写回文件**。
 * 一篇超过 2400 字的作品，后 60% 模型从没见过，却被它删掉了——
 * 这是真实的数据丢失路径，不是理论风险。
 *
 * ── 这一层的规则 ────────────────────────────────────────────────
 *   · 全文不长（≤ WINDOW）→ mode=full：模型看全文、输出全文，落盘前做完整性校验；
 *   · 全文超过 WINDOW   → mode=patch：模型只输出【找】/【换】两行，
 *     我们在一份**没被截断的原文**里定位并替换，窗口外的部分逐字保留；
 *   · 定位失败（找不到 / 出现多次却没说第几处 / 第几处越界）→ 直接判失败，
 *     不动文件、不推进阶段（宁可不改，也不能改错地方）。
 *
 * 纯函数：不读盘、不写盘、不取时钟。文件 IO 在 workCommit / stageRunner。
 */

const WINDOW = 2400
/** 全文超过这个长度就必须走局部修改（写死在这里，测试可直接断言） */
const FULL_REWRITE_MAX = WINDOW
/** 局部修改时给模型看的上下文半宽 */
const PATCH_CONTEXT = 420

const txt = (v) => String(v == null ? '' : v)
const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0)

/** 从「重读时发现的那一句」里抽出可以定位的原文片段（引号里的优先） */
function anchorOf (found) {
  const f = txt(found).trim()
  if (!f) return ''
  const q = /[「『“"]([^」』”"]{2,60})[」』”"]/.exec(f)
  if (q && q[1].trim()) return q[1].trim()
  /* 没有引号：取最长的一段连续中文/字母数字（去掉「太顺手了」这类评语） */
  const runs = f.match(/[\u4e00-\u9fa5A-Za-z0-9，。！？、：；…—《》]{4,60}/g) || []
  if (!runs.length) return ''
  return runs.sort((a, b) => b.length - a.length)[0].slice(0, 40)
}

/**
 * 这一场模型能看到什么、允许怎么改。
 * @param {object} o { body 当前全文, stage plan|draft|reread|revise|close, found 发现的那一处 }
 * @returns {{mode:string, visible:string, start:number, total:number, anchor:string, note:string}}
 */
function planOf (o) {
  const x = o || {}
  const body = txt(x.body)
  const stage = txt(x.stage || 'draft')
  const total = body.length

  if (stage === 'draft') {
    /* 续写：给尾部一段做衔接参考，写入是**追加**，不会覆盖前面任何字 */
    return {
      mode: 'append',
      visible: body.slice(Math.max(0, total - 800)),
      start: Math.max(0, total - 800),
      total,
      anchor: '',
      note: '追加写：前面已有的内容不会被动'
    }
  }
  if (stage === 'reread') {
    /* 重读只读：看得少不会丢东西，只是可能只发现前段的问题；如实说明范围 */
    return {
      mode: 'readonly',
      visible: body.slice(0, WINDOW),
      start: 0,
      total,
      anchor: '',
      note: total > WINDOW ? '只读了前 ' + WINDOW + ' 字（全文 ' + total + ' 字）' : '读了全文'
    }
  }
  if (stage === 'revise') {
    if (total <= FULL_REWRITE_MAX) {
      return { mode: 'full', visible: body, start: 0, total, anchor: '', note: '全文重写（模型拿到的是完整正文）' }
    }
    const anchor = anchorOf(x.found)
    const at = anchor ? body.indexOf(anchor) : -1
    const center = at >= 0 ? at + Math.floor(anchor.length / 2) : Math.min(total, PATCH_CONTEXT)
    const start = Math.max(0, center - PATCH_CONTEXT)
    const end = Math.min(total, center + PATCH_CONTEXT)
    return {
      mode: 'patch',
      visible: body.slice(start, end),
      start,
      total,
      anchor,
      note: '局部修改（全文 ' + total + ' 字，只改【找】到的那一处，其余逐字保留）'
    }
  }
  /* close：只写后记，正文一个字都不动 */
  return {
    mode: 'afterword',
    visible: body.slice(0, WINDOW),
    start: 0,
    total,
    anchor: '',
    note: '只写后记，正文保持原样'
  }
}

/* ── 补丁协议的准入规则（0.88.1 R8-1 A） ─────────────────────────
 * 0.88.0 的缺陷：模型只输出【找】、漏了【换】时，`replace` 被当成空串，
 * applyPatch 直接把那段正文**删掉**——「漏字段」被解释成「有意删除」，
 * 这是静默的数据损失。现在缺字段/空字段/错格式/截断一律拒绝。
 *
 * 删除语法：本版**不提供**。产品上的改稿只有「换一个说法」，没有「删掉这一段」，
 * 所以没有任何输入可以触发删除。若将来确实要删，必须新增独立的【删】标记 +
 * 显式确认参数，绝不允许复用「空【换】」——那正是这条缺陷的起因。 */
const DELETE_SYNTAX = null

/** 括号/引号成对但没闭合 = 输出在中间被截断（能确定性判断的那部分） */
const PAIRS = [['【', '】'], ['「', '」'], ['『', '』'], ['（', '）'], ['《', '》'], ['“', '”'], ['‘', '’']]

function countOf (s, ch) {
  let n = 0
  let from = 0
  for (;;) {
    const i = s.indexOf(ch, from)
    if (i < 0) return n
    n++
    from = i + ch.length
  }
}

/**
 * 结构性截断：结尾停在半个标记上，或有开无闭的括号/引号。
 * 局限（如实写明）：纯文字被砍在句子中间、且不含任何括号时，这里看不出来；
 * 那种情况由 checkFull 的比例校验和 stageRunner 的最小长度要求兜底。
 */
function looksTruncated (t) {
  if (/【\s*(?:找|换|第)?\s*$/.test(t)) return true
  for (const [a, b] of PAIRS) {
    if (countOf(t, a) !== countOf(t, b)) return true
  }
  return false
}

/**
 * 解析补丁，**带拒绝原因**。这是唯一权威实现；parsePatch 只是它的窄接口。
 * @returns {{ok:boolean, why:string, patch:object|null, keys:string[]}}
 */
function readPatch (text) {
  const t = txt(text)
  const no = (why, keys) => ({ ok: false, why, patch: null, keys: keys || [] })
  const keys = []
  for (const m of t.matchAll(/【\s*([^】]{0,4})\s*】/g)) keys.push(m[1])
  /* 标记本身没闭合（「【换」就断了）：这是截断，不是「漏了【换】字段」——
     两者都要拒绝，但报告的原因必须对得上真实形态。 */
  if (/【[^】]*$/.test(t)) return no('patch-truncated', keys)
  const findM = /【\s*找\s*】\s*([\s\S]*?)(?=【|$)/.exec(t)
  if (!findM) return no('patch-no-find', keys)
  const repM = /【\s*(?:换|改成|替换成?)\s*】\s*([\s\S]*?)(?=【|$)/.exec(t)
  if (!repM) return no('patch-no-replace', keys)          /* ← 0.88.0 的缺陷 A：这里曾被当成删除 */
  const find = findM[1].trim().replace(/^["'「『]|["'」』]$/g, '')
  if (!find) return no('patch-empty-find', keys)
  const replace = repM[1].replace(/\s+$/, '')
  if (!replace.trim()) return no('patch-empty-replace', keys)   /* 空【换】也不许删除原文 */
  if (looksTruncated(replace) || looksTruncated(find)) return no('patch-truncated', keys)
  const nthM = /【\s*第\s*】\s*(\d{1,3})/.exec(t)
  return { ok: true, why: '', patch: { find, replace, nth: nthM ? num(nthM[1]) : 0 }, keys }
}

/** 窄接口：只有「可用的补丁」或 null（老调用方的约定不变） */
function parsePatch (text) {
  const r = readPatch(text)
  return r.ok ? r.patch : null
}

/**
 * 在**完整原文**上定位并替换。歧义时停止，不猜。
 * @returns {{ok:boolean, next:string, why:string, at:number, count:number, changed:boolean}}
 */
function applyPatch (body, patch) {
  const b = txt(body)
  const p = patch || {}
  const find = txt(p.find)
  const fail = (why, extra) => Object.assign({ ok: false, next: b, why, at: -1, count: 0, changed: false }, extra || {})
  if (!find) return fail('patch-empty-find')
  /* 0.88.1 R8-1 A 的纵深防御：即使调用方绕过 readPatch 手搓一个 patch，
     空/缺【换】也绝不解释成删除——正文原样返回。 */
  if (!txt(p.replace).trim()) return fail('patch-empty-replace')
  const hits = []
  let from = 0
  for (;;) {
    const i = b.indexOf(find, from)
    if (i < 0) break
    hits.push(i)
    from = i + Math.max(1, find.length)
    if (hits.length > 200) break
  }
  if (!hits.length) return fail('patch-not-found', { count: 0 })
  const nth = num(p.nth)
  if (hits.length > 1 && nth < 1) return fail('patch-ambiguous', { count: hits.length })
  if (nth >= 1 && nth > hits.length) return fail('patch-nth-invalid', { count: hits.length })
  const at = hits[nth >= 1 ? nth - 1 : 0]
  const next = b.slice(0, at) + txt(p.replace) + b.slice(at + find.length)
  return { ok: true, next, why: '', at, count: hits.length, changed: next !== b }
}

/**
 * 整篇重写的完整性校验。宁可这一场不写，也不能把半截稿子覆盖上去。
 * @returns {{ok:boolean, why:string, chars:number}}
 */
function checkFull (text, body) {
  const t = txt(text).trim()
  const b = txt(body)
  if (!t) return { ok: false, why: 'empty', chars: 0 }
  if (/^\s*```/.test(t)) return { ok: false, why: 'code-fence', chars: t.length }
  if (/【\s*(找|换)\s*】/.test(t)) return { ok: false, why: 'wrong-format', chars: t.length }
  if (b.length >= 200 && t.length < Math.floor(b.length * 0.5)) {
    return { ok: false, why: 'truncated', chars: t.length }
  }
  return { ok: true, why: '', chars: t.length }
}

/** 追加（draft）：同一次生成重复提交时不重复追加（重试幂等） */
function mergeAppend (body, text) {
  const b = txt(body)
  const t = txt(text).trim()
  if (!t) return { next: b, dup: false, empty: true }
  if (b.trim().endsWith(t)) return { next: b, dup: true, empty: false }
  const base = b ? b.replace(/\s+$/, '') + '\n\n' : ''
  return { next: base + t + '\n', dup: false, empty: false }
}

// A notebook is shared by many activities. A revision may only replace the
// character ranges registered by the current activity, never the entire book.
function scopedBody (body, chunks) {
  const crypto = require('node:crypto'), b = txt(body)
  let last = -1
  const parts = []
  for (const c of Array.isArray(chunks) ? chunks : []) {
    if (!Number.isInteger(c.from) || !Number.isInteger(c.to) || c.from < 0 || c.to <= c.from || c.to > b.length || c.from < last) return null
    const part = b.slice(c.from, c.to)
    if (crypto.createHash('sha256').update(part).digest('hex') !== c.sha256) return null
    parts.push(part); last = c.to
  }
  return parts.length ? parts.join('\n\n') : null
}

function replaceScoped (body, chunks, nextBody) {
  const b = txt(body), t = txt(nextBody), old = scopedBody(b, chunks)
  if (old === null || !t.trim()) return { ok: false, why: 'scope-invalid', next: b }
  // Collapse this activity's fragments at its first range. Date headings and
  // every byte between/outside those ranges are preserved.
  let next = '', cursor = 0, from = 0
  chunks.forEach((c, i) => {
    next += b.slice(cursor, c.from)
    if (i === 0) { from = next.length; next += t }
    cursor = c.to
  })
  next += b.slice(cursor)
  return { ok: true, next, chunks: [{ from, to: from + t.length,
    sha256: require('node:crypto').createHash('sha256').update(t).digest('hex'),
    chars: (t.match(/[\u3400-\u9fff]/g) || []).length }] }
}

module.exports = {
  WINDOW, FULL_REWRITE_MAX, PATCH_CONTEXT, DELETE_SYNTAX,
  anchorOf, planOf, readPatch, parsePatch, applyPatch, checkFull, mergeAppend, looksTruncated,
  scopedBody, replaceScoped
}
