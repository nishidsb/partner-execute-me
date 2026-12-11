'use strict'
/**
 * 风格 few-shot（第 1 期）：从真实对话里攒「主人说 ↔ 她答得好」的样本对，
 * 聊天时注入少量最近样本，让她说话越来越像「你们的相处方式」。
 *
 * 定位与记忆库错开：记忆库存**事实**（陈述句），这里存**说法**（对话对）。
 * 纯追加的环形池（cap 200），坏了删一条就行，不走审查队列；
 * 注入走 context.js 装配管线，自带小预算（800 字符），不挤别的段。
 */

const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')

/** 池文件 */
function fileFor (wsDir) { return path.join(wsDir, 'style-samples.jsonl') }

const stableWorkspaceFingerprints = new Map()

function fingerprint (raw) {
  return crypto.createHash('sha256').update(String(raw || ''), 'utf8').digest('hex')
}

function clearStableWorkspace (wsDir) {
  const root = 'workspace:' + String(wsDir || '')
  for (const key of stableSnapshots.keys()) {
    if (key === root || key.startsWith(root + '\\') || key.startsWith(root + '/') || key.startsWith(root + '\u0000')) stableSnapshots.delete(key)
  }
}

function load (wsDir) {
  try {
    const raw = fs.readFileSync(fileFor(wsDir), 'utf8')
    const nextFingerprint = fingerprint(raw)
    const previousFingerprint = stableWorkspaceFingerprints.get(String(wsDir || ''))
    if (previousFingerprint && previousFingerprint !== nextFingerprint) clearStableWorkspace(wsDir)
    stableWorkspaceFingerprints.set(String(wsDir || ''), nextFingerprint)
    return raw.split('\n').filter(Boolean)
      .map((l) => { try { return JSON.parse(l) } catch { return null } })
      .filter(Boolean)
  } catch {
    if (stableWorkspaceFingerprints.has(String(wsDir || ''))) clearStableWorkspace(wsDir)
    stableWorkspaceFingerprints.delete(String(wsDir || ''))
    return []
  }
}

function save (wsDir, pool) {
  const file = fileFor(wsDir)
  const tmp = file + '.tmp'
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const raw = pool.map((x) => JSON.stringify(x)).join('\n') + '\n'
  fs.writeFileSync(tmp, raw, 'utf8')
  fs.renameSync(tmp, file)
  stableWorkspaceFingerprints.set(String(wsDir || ''), fingerprint(raw))
}

/**
 * 样本是否值得收：两边都短小有内容、不是工具调用流水。
 *
 * 0.56.0：上限从 600 压到 120。原来只挡「特别长」，于是池子里沉淀的全是
 * 她自己的长回复（实测 200 条：中位 119 字、最长 404 字），而注入时写着
 * 「只学语气和长度感」——教的长度感就是「一段话三百字」。这是自我强化的回音室：
 * 长回复入池 → few-shot 示范长 → 下次输出更长。语感池只该沉淀「短而准」的话。
 *
 * 0.56.3：120 还是太长（主人当天又说「说话还是这么多」）。池里 200 条中位 118.5 字，
 * 120 这个闸只筛掉了不到一半，选出来的"短样本"仍是一百多字——示范还是长的。
 * 压到 80：池里现存 200 条里有 40 条合格（≥ 一次 pick 需要的 2~4 条），够用。
 */
const SAMPLE_MAX = 80

function valid (userText, reply) {
  const u = String(userText || '').trim()
  const r = String(reply || '').trim()
  if (u.length < 2 || r.length < 4) return false
  if (u.length > 200 || r.length > SAMPLE_MAX) return false
  if (/^\[|^\{|^\{"/.test(r)) return false // JSON/标记开头的多半是工具结构
  return true
}

/**
 * 入池（纯，返回新池）。同问同答去重；超 cap 挤掉最旧的。
 * @param {Array} pool
 * @param {{user:string, reply:string, lang?:string, at?:number}} s
 */
function addSample (pool, s, cap) {
  const list = (pool || []).slice()
  rememberStableScope(list, pool && pool[STABLE_POOL_SCOPE])
  const user = String(s.user || '').trim()
  const reply = String(s.reply || '').trim()
  const sig = user.slice(0, 60) + '=>' + reply.slice(0, 80)
  if (list.some((x) => x.sig === sig)) return { pool: list, dup: true }
  list.push({ sig, user, reply, lang: s.lang || '', at: Number(s.at) || Date.now() })
  const c = Math.max(20, Number(cap) || 200)
  while (list.length > c) list.shift()
  return { pool: list, dup: false }
}

/** 0.56.0 注入只认这么长的样本：超过就不是「聊天」的样子了 */
const SHORT_MAX = SAMPLE_MAX

// Keep the derived few-shot view stable for the lifetime of the companion
// process, even if the cap-200 ring later evicts one of the selected rows.
// Production callers provide a workspace key; the hidden pool token keeps
// the pure helper isolated when callers only pass an array.  The anchor is
// intentionally process-lifetime and bucket-scoped; restarting the app (or
// crossing the time bucket) re-anchors from the persisted pool.
const STABLE_POOL_SCOPE = Symbol('styleStablePoolScope')
let stableScopeSeq = 0
const stableSnapshots = new Map()

function stableScopeOf (pool, scopeKey) {
  const explicit = String(scopeKey || '').trim()
  if (explicit) return 'workspace:' + explicit
  if (pool && pool[STABLE_POOL_SCOPE]) return pool[STABLE_POOL_SCOPE]
  const scope = 'pool:' + (++stableScopeSeq)
  if (pool && typeof pool === 'object') {
    try {
      Object.defineProperty(pool, STABLE_POOL_SCOPE, {
        value: scope,
        enumerable: false,
        configurable: false,
        writable: false
      })
    } catch {}
  }
  return scope
}

function rememberStableScope (pool, scope) {
  if (!pool || !scope || pool[STABLE_POOL_SCOPE]) return
  try {
    Object.defineProperty(pool, STABLE_POOL_SCOPE, {
      value: scope,
      enumerable: false,
      configurable: false,
      writable: false
    })
  } catch {}
}

/** 取最近 n 条（优先同语言，不够再拿别的语言凑） */
function pick (pool, lang, n) {
  const all = (pool || []).slice()
  const want = Math.max(1, Number(n) || 4)
  // 老池里已经沉淀的 200 条长样本不再当示范（文件一条不删，只是不注入）；
  // 全池都超标时退回原逻辑，不至于一条都拿不到。
  const short = all.filter((x) => String(x.reply || '').length <= SHORT_MAX)
  const base = (short.length ? short : all).sort((a, b) => (b.at || 0) - (a.at || 0))
  if (!lang) return base.slice(0, want)
  const same = base.filter((x) => x.lang === lang)
  const out = same.slice(0, want)
  for (const x of base) {
    if (out.length >= want) break
    if (!out.includes(x)) out.push(x)
  }
  return out
}

/** Stable time-bucket selection: adding newer samples cannot slide the chosen
 * settled window, and the cold-start fallback pins the earliest rows. */
function pickStable (pool, lang, n = 4, { now = Date.now(), bucketMs = 2 * 3600 * 1000, scopeKey = '' } = {}) {
  const all = (pool || []).slice()
  const want = Math.max(1, Number(n) || 4)
  const short = all.filter(x => String(x.reply || '').length <= SHORT_MAX)
  const base = (short.length ? short : all).filter(x => x && x.reply)
  const span = Math.max(1, Number(bucketMs) || 1)
  const cutoff = Math.floor((Number(now) || Date.now()) / span) * span
  const scope = stableScopeOf(pool, scopeKey)
  const cacheKey = [scope, String(lang || ''), span, cutoff, want].join('\u0000')
  const cached = stableSnapshots.get(cacheKey)
  if (cached) return cached.samples.map(x => ({ ...x }))
  const settled = base.filter(x => Number(x.at) <= cutoff).sort((a, b) => (Number(b.at) || 0) - (Number(a.at) || 0))
  const ordered = settled.length ? settled : base.slice().sort((a, b) => (Number(a.at) || 0) - (Number(b.at) || 0))
  const same = lang ? ordered.filter(x => x.lang === lang) : ordered
  const out = same.slice(0, want)
  for (const x of ordered) { if (out.length >= want) break; if (!out.includes(x)) out.push(x) }
  const snapshot = out.map(x => ({ ...x }))
  stableSnapshots.set(cacheKey, { samples: snapshot })
  if (stableSnapshots.size > 256) stableSnapshots.delete(stableSnapshots.keys().next().value)
  return snapshot.map(x => ({ ...x }))
}

/**
 * 组 systemPrompt 段落（含 800 字符预算封顶）。
 * 0.78.2 B 招反锚定：corrections = 生效中的演化提案文本（self.proposalDirective 的精简行）。
 * 示例池天然是旧话——没有这行宣示，few-shot 的示范力（比规则强）会把她拽回旧样子，直接抵消提案。
 */
function buildSection (samples, corrections, maxChars = 800) {
  const list = (samples || []).filter((x) => x && x.user && x.reply)
  if (!list.length) return ''
  let head = '【对话风格示例 · 她最近和他说话的真实样子】\n' +
    '（只学语气、长度和毛边：短、可以半截、可以不接满。不要复述内容，也不要把几句话拼成一段）\n'
  const corr = String(corrections || '').trim()
  if (corr) {
    head += '（注意：她正在执行的自我修正优先于这些示例——示例只管语气毛边，凡与下面修正冲突的地方，以修正为准：' +
      corr.slice(0, 220) + '）\n'
  }
  const lines = list.map((x) => '他：' + x.user + '\n她：' + x.reply).join('\n---\n')
  return (head + lines).slice(0, Math.max(1, Number(maxChars) || 800))
}

module.exports = { fileFor, load, save, valid, addSample, pick, pickStable, buildSection }
