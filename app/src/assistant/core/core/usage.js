/**
 * 1.9 用量/成本统计（纯数据层，可单测）：
 * 每次模型调用记一笔（prompt/completion tokens），落 data/usage.json。
 * 成本为「估算」：按 vendors 表人民币/百万 tokens 单价 × 当天用量，仅量级参考。
 *
 * 0.25.0 用量页升级（对齐 Coopanion #15）：
 * - 记账补 byRole/角色×模型（按角色分组、按角色算钱要靠它）
 * - 新增 reportFromDays()：纯函数，任意区间 × 日/周/月粒度 × 按模型/角色分组 × 币种汇率
 * - usageSummary() 原样保留（assistant 窗口 10s 轮询还在用它的 today/days 结构）
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { dataPath } from '../config.js'

let cachedBuildId = null
function readBuildId () {
  if (cachedBuildId !== null) return cachedBuildId
  try {
    const here = path.dirname(fileURLToPath(import.meta.url))
    const infoPath = path.resolve(here, '../../../../build-info.json')
    const parsed = JSON.parse(fs.readFileSync(infoPath, 'utf8'))
    const id = parsed && typeof parsed.buildId === 'string' ? parsed.buildId.trim() : ''
    cachedBuildId = id || 'development/unknown'
  } catch {
    cachedBuildId = 'development/unknown'
  }
  return cachedBuildId
}

function todayKey (d = new Date()) {
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
}

/** 'YYYY-MM-DD' → 当地零点的 Date（不用 new Date(str)，避免 UTC 偏移把日期挪一天） */
function keyToDate (key) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(key || ''))
  if (!m) return null
  return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]))
}

function shiftKey (key, days) {
  const d = keyToDate(key) || new Date()
  d.setDate(d.getDate() + days)
  return todayKey(d)
}

/** 区间内每一天的 key（含首含尾），上限 366 天防手滑 */
function listDays (from, to) {
  const out = []
  let cur = from
  let guard = 0
  while (cur <= to && guard++ < 400) {
    out.push(cur)
    cur = shiftKey(cur, 1)
  }
  return out
}

/** 周桶 = 那一周的周一；月桶 = YYYY-MM */
function bucketKeyOf (dateKey, granularity) {
  if (granularity === 'month') return dateKey.slice(0, 7)
  if (granularity === 'week') {
    const d = keyToDate(dateKey)
    if (!d) return dateKey
    const dow = (d.getDay() + 6) % 7 // 周一=0
    d.setDate(d.getDate() - dow)
    return todayKey(d)
  }
  return dateKey
}

function bucketLabel (key, granularity) {
  if (granularity === 'month') return key.slice(2).replace('-', '/')
  if (granularity === 'week') return key.slice(5) + '周'
  return key.slice(5)
}

function emptyBucket (key, granularity) {
  return { ...emptyUsageBox(), key, label: bucketLabel(key, granularity), tokens: 0, cost: 0 }
}

function emptyUsageBox () {
  return {
    calls: 0, prompt: 0, completion: 0, cached: 0,
    cacheReportedCalls: 0, cacheUnsupportedCalls: 0, cacheUntrackedCalls: 0,
    cacheReportedPrompt: 0, cacheUnsupportedPrompt: 0, cacheUntrackedPrompt: 0,
    cacheReportedHits: 0,
    toolPayloadTrackedCalls: 0, toolPayloadUntrackedCalls: 0,
    toolDefinitionCountTotal: 0, toolDefinitionBytesTotal: 0
  }
}

function emptyDay () {
  return { ...emptyUsageBox(), byModel: {}, byRole: {}, byLayout: {} }
}

function loadAll () {
  try {
    const j = JSON.parse(fs.readFileSync(dataPath('usage.json'), 'utf8'))
    return j && typeof j === 'object' && j.days ? j : { days: {} }
  } catch { return { days: {} } }
}

function saveAll (all) {
  fs.mkdirSync(dataPath(), { recursive: true })
  // 只留 90 天，防文件无限膨胀
  const keys = Object.keys(all.days).sort()
  while (keys.length > 90) delete all.days[keys.shift()]
  fs.writeFileSync(dataPath('usage.json'), JSON.stringify(all, null, 2))
}

function num (v) { return Math.max(0, Number(v) || 0) }

const CACHE_TRACKING_KEYS = [
  'cacheReportedCalls', 'cacheUnsupportedCalls', 'cacheUntrackedCalls',
  'cacheReportedPrompt', 'cacheUnsupportedPrompt', 'cacheUntrackedPrompt', 'cacheReportedHits'
]
const TOOL_PAYLOAD_KEYS = [
  'toolPayloadTrackedCalls', 'toolPayloadUntrackedCalls',
  'toolDefinitionCountTotal', 'toolDefinitionBytesTotal'
]

/** A legacy box has no per-request cache support state; keep it explicitly untracked. */
function ensureCacheTracking (box) {
  if (!CACHE_TRACKING_KEYS.some((key) => Object.prototype.hasOwnProperty.call(box, key))) {
    box.cacheReportedCalls = 0
    box.cacheUnsupportedCalls = 0
    box.cacheUntrackedCalls = num(box.calls)
    box.cacheReportedPrompt = 0
    box.cacheUnsupportedPrompt = 0
    box.cacheUntrackedPrompt = num(box.prompt)
    box.cacheReportedHits = 0
    return box
  }
  for (const key of CACHE_TRACKING_KEYS) box[key] = num(box[key])
  return box
}

function bumpCacheCoverage (box, prompt, cached, cacheStatus) {
  ensureCacheTracking(box)
  if (cacheStatus === 'reported') {
    box.cacheReportedCalls++
    box.cacheReportedPrompt += prompt
    box.cacheReportedHits += cached
  } else {
    box.cacheUnsupportedCalls++
    box.cacheUnsupportedPrompt += prompt
  }
}

function cacheMetrics (box = {}) {
  const tracked = CACHE_TRACKING_KEYS.some((key) => Object.prototype.hasOwnProperty.call(box, key))
  if (!tracked) {
    return {
      cacheReportedCalls: 0, cacheUnsupportedCalls: 0, cacheUntrackedCalls: num(box.calls),
      cacheReportedPrompt: 0, cacheUnsupportedPrompt: 0, cacheUntrackedPrompt: num(box.prompt),
      cacheReportedHits: 0
    }
  }
  const out = {}
  for (const key of CACHE_TRACKING_KEYS) out[key] = num(box[key])
  return out
}

function addCacheMetrics (target, source) {
  const m = source && Object.prototype.hasOwnProperty.call(source, 'cacheReportedCalls')
    ? source
    : cacheMetrics(source)
  for (const key of CACHE_TRACKING_KEYS) target[key] = num(target[key]) + num(m[key])
}

/** Old usage boxes lack per-request tool payload dimensions; preserve them as unknown. */
function toolPayloadMetrics (box = {}) {
  if (!TOOL_PAYLOAD_KEYS.some((key) => Object.prototype.hasOwnProperty.call(box, key))) {
    return {
      toolPayloadTrackedCalls: 0,
      toolPayloadUntrackedCalls: num(box.calls),
      toolDefinitionCountTotal: 0,
      toolDefinitionBytesTotal: 0
    }
  }
  return {
    toolPayloadTrackedCalls: num(box.toolPayloadTrackedCalls),
    toolPayloadUntrackedCalls: num(box.toolPayloadUntrackedCalls),
    toolDefinitionCountTotal: num(box.toolDefinitionCountTotal),
    toolDefinitionBytesTotal: num(box.toolDefinitionBytesTotal)
  }
}

function ensureToolPayloadTracking (box) {
  const metrics = toolPayloadMetrics(box)
  for (const key of TOOL_PAYLOAD_KEYS) box[key] = metrics[key]
  return box
}

function addToolPayloadMetrics (target, source) {
  const metrics = toolPayloadMetrics(source)
  for (const key of TOOL_PAYLOAD_KEYS) target[key] = num(target[key]) + metrics[key]
}

function bumpToolPayload (box, count, bytes, tracked) {
  if (!tracked) {
    box.toolPayloadUntrackedCalls++
    return
  }
  box.toolPayloadTrackedCalls++
  box.toolDefinitionCountTotal += count
  box.toolDefinitionBytesTotal += bytes
}

function toolPayloadSummary (box = {}) {
  const metrics = toolPayloadMetrics(box)
  const calls = num(box.calls)
  const tracked = metrics.toolPayloadTrackedCalls
  return {
    ...metrics,
    toolPayloadCoverage: calls > 0 ? tracked / calls : null,
    avgToolDefinitionCount: tracked > 0 ? metrics.toolDefinitionCountTotal / tracked : null,
    avgToolDefinitionBytes: tracked > 0 ? metrics.toolDefinitionBytesTotal / tracked : null
  }
}

function cacheStateOf (metrics) {
  const m = metrics || {}
  if (num(m.cacheReportedCalls)) {
    return num(m.cacheUnsupportedCalls) || num(m.cacheUntrackedCalls) ? 'partial' : 'reported'
  }
  if (num(m.cacheUnsupportedCalls) && num(m.cacheUntrackedCalls)) return 'unknown'
  if (num(m.cacheUnsupportedCalls)) return 'unsupported'
  if (num(m.cacheUntrackedCalls)) return 'untracked'
  return 'no-data'
}

function cacheSummary (box) {
  const m = cacheMetrics(box)
  const prompt = num(box && box.prompt)
  return {
    ...m,
    cacheHitRate: m.cacheReportedPrompt > 0 ? m.cacheReportedHits / m.cacheReportedPrompt : null,
    cacheCoverage: prompt > 0 ? m.cacheReportedPrompt / prompt : null,
    cacheState: cacheStateOf(m)
  }
}

/**
 * Read provider-specific cache-read counters without treating an absent field as zero.
 * cache creation/write tokens are deliberately excluded from cache hits.
 */
export function cacheUsageFromProvider (usage) {
  if (!usage || typeof usage !== 'object') return { status: 'unsupported', tokens: 0, field: null }
  const candidates = [
    ['prompt_cache_hit_tokens', usage.prompt_cache_hit_tokens],
    ['prompt_tokens_details.cached_tokens', usage.prompt_tokens_details && usage.prompt_tokens_details.cached_tokens],
    ['input_tokens_details.cached_tokens', usage.input_tokens_details && usage.input_tokens_details.cached_tokens],
    ['cache_read_input_tokens', usage.cache_read_input_tokens],
    ['cachedContentTokenCount', usage.cachedContentTokenCount],
    // Generic aliases are fallback-only: provider-specific usage can coexist
    // with an unrelated/default cached_tokens field that reports zero.
    ['cached_tokens', usage.cached_tokens]
  ]
  for (const [field, value] of candidates) {
    if (value === undefined || value === null || value === '') continue
    const tokens = Number(value)
    if (!Number.isFinite(tokens) || tokens < 0) continue
    return { status: 'reported', tokens: Math.floor(tokens), field }
  }
  return { status: 'unsupported', tokens: 0, field: null }
}

/** 往一个计数盒子里塞一笔（byModel 只记 prompt/completion，够算钱就行） */
function bumpBox (box, { prompt, completion, cached }) {
  box.calls = (box.calls || 0) + 1
  box.prompt = (box.prompt || 0) + prompt
  box.completion = (box.completion || 0) + completion
  box.cached = (box.cached || 0) + cached
  return box
}

const PROMPT_LAYOUTS = new Set(['legacy', 'stable-prefix', 'translation', 'unknown'])

function promptLayoutOf (value) {
  const key = String(value || '').trim().toLowerCase()
  return PROMPT_LAYOUTS.has(key) ? key : 'unknown'
}

function bumpLayout (day, layout, { prompt, completion, cached, cacheStatus, toolCount, toolBytes, hasToolPayload }) {
  if (!day.byLayout || typeof day.byLayout !== 'object' || Array.isArray(day.byLayout)) day.byLayout = {}
  const key = promptLayoutOf(layout)
  if (!day.byLayout[key] || typeof day.byLayout[key] !== 'object') day.byLayout[key] = emptyUsageBox()
  const box = day.byLayout[key]
  ensureCacheTracking(box)
  ensureToolPayloadTracking(box)
  bumpBox(box, { prompt, completion, cached })
  bumpCacheCoverage(box, prompt, cached, cacheStatus)
  bumpToolPayload(box, toolCount, toolBytes, hasToolPayload)
}

function addLayoutBoxes (target, source) {
  const known = emptyUsageBox()
  for (const [key, raw] of Object.entries(source && source.byLayout || {})) {
    const layout = promptLayoutOf(key)
    if (!target[layout]) target[layout] = emptyUsageBox()
    const box = target[layout]
    box.calls += num(raw.calls)
    box.prompt += num(raw.prompt)
    box.completion += num(raw.completion)
    box.cached += num(raw.cached)
    addCacheMetrics(box, cacheMetrics(raw))
    addToolPayloadMetrics(box, raw)
    known.calls += num(raw.calls)
    known.prompt += num(raw.prompt)
    known.completion += num(raw.completion)
    known.cached += num(raw.cached)
    addCacheMetrics(known, cacheMetrics(raw))
    addToolPayloadMetrics(known, raw)
  }

  // Buckets created before layout tracking have no layout key. Keep their
  // exact totals visible as unknown instead of silently dropping them.
  const totals = {
    calls: num(source && source.calls), prompt: num(source && source.prompt),
    completion: num(source && source.completion), cached: num(source && source.cached),
    ...cacheMetrics(source), ...toolPayloadMetrics(source)
  }
  const residual = emptyUsageBox()
  for (const key of ['calls', 'prompt', 'completion', 'cached', ...CACHE_TRACKING_KEYS, ...TOOL_PAYLOAD_KEYS]) {
    residual[key] = Math.max(0, num(totals[key]) - num(known[key]))
  }
  const hasResidual = ['calls', 'prompt', 'completion', 'cached', ...CACHE_TRACKING_KEYS, ...TOOL_PAYLOAD_KEYS]
    .some(key => residual[key] > 0)
  if (hasResidual) {
    if (!target.unknown) target.unknown = emptyUsageBox()
    const box = target.unknown
    box.calls += residual.calls
    box.prompt += residual.prompt
    box.completion += residual.completion
    box.cached += residual.cached
    for (const key of CACHE_TRACKING_KEYS) box[key] += residual[key]
    for (const key of TOOL_PAYLOAD_KEYS) box[key] += residual[key]
  }
  return target
}

function layoutSummary (source = {}) {
  const out = {}
  for (const [key, box] of Object.entries(source.byLayout || {})) {
    out[promptLayoutOf(key)] = { ...box, ...cacheSummary(box), ...toolPayloadSummary(box) }
  }
  return out
}

/** 记一笔。token 数缺失/非法按 0 处理（有的端点不给 usage）。role=用哪个角色花的钱 */
export function recordUsage (input = {}) {
  const { model = '', role = '', prompt = 0, completion = 0 } = input || {}
  const hasCachedValue = Object.prototype.hasOwnProperty.call(input || {}, 'cached') && input.cached !== null && input.cached !== undefined
  const cacheStatus = input.cacheStatus === 'reported' && hasCachedValue
    ? 'reported'
    : input.cacheStatus === 'unsupported'
      ? 'unsupported'
      : hasCachedValue
        ? 'reported'
        : 'unsupported'
  const all = loadAll()
  const key = todayKey()
  if (!all.days[key]) all.days[key] = emptyDay()
  const day = all.days[key]
  const p = num(prompt)
  const c = num(completion)
  const hit = cacheStatus === 'reported' ? num(input.cached) : 0
  const rawToolCount = Number(input.toolDefinitionCount)
  const rawToolBytes = Number(input.toolDefinitionBytes)
  const hasToolPayload = input.toolDefinitionCount !== undefined && input.toolDefinitionCount !== null &&
    input.toolDefinitionBytes !== undefined && input.toolDefinitionBytes !== null &&
    Number.isFinite(rawToolCount) && rawToolCount >= 0 && Number.isFinite(rawToolBytes) && rawToolBytes >= 0
  const toolCount = hasToolPayload ? Math.floor(rawToolCount) : 0
  const toolBytes = hasToolPayload ? Math.floor(rawToolBytes) : 0
  const m = String(model || 'unknown').slice(0, 80)
  const r = String(role || 'unknown').slice(0, 80)

  ensureCacheTracking(day)
  ensureToolPayloadTracking(day)
  bumpBox(day, { prompt: p, completion: c, cached: hit })
  bumpCacheCoverage(day, p, hit, cacheStatus)
  bumpToolPayload(day, toolCount, toolBytes, hasToolPayload)
  bumpLayout(day, input.promptLayout, { prompt: p, completion: c, cached: hit, cacheStatus, toolCount, toolBytes, hasToolPayload })

  if (!day.byModel[m]) day.byModel[m] = emptyUsageBox()
  ensureCacheTracking(day.byModel[m])
  ensureToolPayloadTracking(day.byModel[m])
  bumpBox(day.byModel[m], { prompt: p, completion: c, cached: hit })
  bumpCacheCoverage(day.byModel[m], p, hit, cacheStatus)
  bumpToolPayload(day.byModel[m], toolCount, toolBytes, hasToolPayload)

  if (!day.byRole) day.byRole = {}
  if (!day.byRole[r]) day.byRole[r] = { ...emptyUsageBox(), byModel: {} }
  ensureCacheTracking(day.byRole[r])
  ensureToolPayloadTracking(day.byRole[r])
  bumpBox(day.byRole[r], { prompt: p, completion: c, cached: hit })
  bumpCacheCoverage(day.byRole[r], p, hit, cacheStatus)
  bumpToolPayload(day.byRole[r], toolCount, toolBytes, hasToolPayload)
  const rb = day.byRole[r]
  if (!rb.byModel) rb.byModel = {}
  if (!rb.byModel[m]) rb.byModel[m] = emptyUsageBox()
  ensureCacheTracking(rb.byModel[m])
  ensureToolPayloadTracking(rb.byModel[m])
  bumpBox(rb.byModel[m], { prompt: p, completion: c, cached: hit })
  bumpCacheCoverage(rb.byModel[m], p, hit, cacheStatus)
  bumpToolPayload(rb.byModel[m], toolCount, toolBytes, hasToolPayload)

  saveAll(all)
  return day
}

/** 单价：优先按模型查表（modelPrices 可以是函数或对象），查不到退回当前模型单价 */
function priceFor (model, price, modelPrices) {
  if (modelPrices) {
    let hit = null
    if (typeof modelPrices === 'function') { try { hit = modelPrices(model) } catch { hit = null } } else hit = modelPrices[model]
    if (hit && hit.inp != null && hit.out != null) return hit
  }
  if (price && price.inp != null && price.out != null) return price
  return null
}

/** ¥ → 目标币种（rate = 1 美元兑多少人民币） */
function convert (cny, currency, rate) {
  const c = String(currency || 'CNY').toUpperCase()
  if (c === 'CNY' || !rate || rate <= 0) return cny
  return cny / rate
}

/**
 * 纯函数：从 days 映射生成报表（不读盘，方便单测）。
 * @param {object} daysMap  { 'YYYY-MM-DD': day }
 * @param {object} opts { from, to, granularity:'day|week|month', groupBy:'none|model|role',
 *                        price:{inp,out}, modelPrices: object|fn, currency:'CNY|USD', rate }
 */
export function reportFromDays (daysMap, {
  from, to, granularity = 'day', groupBy = 'none',
  price = null, modelPrices = null, currency = 'CNY', rate = 7.2
} = {}) {
  const all = daysMap || {}
  const end = /^\d{4}-\d{2}-\d{2}$/.test(String(to || '')) ? to : todayKey()
  const start = /^\d{4}-\d{2}-\d{2}$/.test(String(from || '')) ? from : shiftKey(end, -6)
  const gran = granularity === 'week' || granularity === 'month' ? granularity : 'day'
  const group = groupBy === 'model' || groupBy === 'role' ? groupBy : 'none'
  const keys = listDays(start, end)

  // 先按区间把桶排好（空桶也占位，柱状图才不会缺格）
  const bucketMap = new Map()
  const groupsMap = new Map()
  for (const k of keys) {
    const bk = bucketKeyOf(k, gran)
    if (!bucketMap.has(bk)) bucketMap.set(bk, emptyBucket(bk, gran))
  }
  const ensureGroup = (gk) => {
    if (!groupsMap.has(gk)) {
      groupsMap.set(gk, {
        key: gk,
        label: gk,
        ...emptyUsageBox(), tokens: 0, cost: 0,
        buckets: new Map([...bucketMap.keys()].map((bk) => [bk, emptyBucket(bk, gran)]))
      })
    }
    return groupsMap.get(gk)
  }

  const totals = { ...emptyUsageBox(), tokens: 0, cost: 0 }
  const heat = []
  const layoutTotals = {}

  // 逐日累加（sum 只加区间内的天）
  for (const k of keys) {
    const d = all[k]
    const heatCell = { date: k, calls: 0, tokens: 0, cost: 0 }
    if (d) {
      const bk = bucketKeyOf(k, gran)
      const bucket = bucketMap.get(bk)
      bucket.calls += num(d.calls)
      bucket.prompt += num(d.prompt)
      bucket.completion += num(d.completion)
      bucket.cached += num(d.cached)
      bucket.tokens += num(d.prompt) + num(d.completion)
      addCacheMetrics(bucket, cacheMetrics(d))
      addToolPayloadMetrics(bucket, d)
      addLayoutBoxes(layoutTotals, d)
      heatCell.calls += num(d.calls)
      heatCell.tokens += num(d.prompt) + num(d.completion)

      // 钱要按「当天每个模型各自的单价」算，不能拿当前模型单价乘全部
      for (const [model, mv] of Object.entries(d.byModel || {})) {
        const pr = priceFor(model, price, modelPrices)
        const cny = pr ? (num(mv.prompt) * pr.inp + num(mv.completion) * pr.out) / 1000000 : 0
        bucket.cost += cny
        heatCell.cost += cny
        if (group === 'model') {
          const g = ensureGroup(model || 'unknown')
          g.calls += num(mv.calls); g.prompt += num(mv.prompt); g.completion += num(mv.completion)
          g.cached += num(mv.cached)
          g.tokens += num(mv.prompt) + num(mv.completion); g.cost += cny
          addCacheMetrics(g, cacheMetrics(mv))
          addToolPayloadMetrics(g, mv)
          const gb = g.buckets.get(bk)
          if (gb) {
            gb.calls += num(mv.calls); gb.prompt += num(mv.prompt); gb.completion += num(mv.completion)
            gb.cached += num(mv.cached); gb.tokens += num(mv.prompt) + num(mv.completion); gb.cost += cny
            addCacheMetrics(gb, cacheMetrics(mv))
            addToolPayloadMetrics(gb, mv)
          }
        }
      }
      if (group === 'role') {
        for (const [role, rv] of Object.entries(d.byRole || {})) {
          const g = ensureGroup(role || 'unknown')
          // 老数据没有 byRole.byModel 时退回角色总量 × 当天模型单价（精度略差但不丢数）
          const rbm = rv.byModel && Object.keys(rv.byModel).length ? rv.byModel : null
          let cny = 0
          if (rbm) {
            for (const [model, mv] of Object.entries(rbm)) {
              const pr = priceFor(model, price, modelPrices)
              if (pr) cny += (num(mv.prompt) * pr.inp + num(mv.completion) * pr.out) / 1000000
            }
          } else {
            const pr = priceFor('', price, null)
            if (pr) cny = (num(rv.prompt) * pr.inp + num(rv.completion) * pr.out) / 1000000
          }
          g.calls += num(rv.calls); g.prompt += num(rv.prompt); g.completion += num(rv.completion)
          g.cached += num(rv.cached); g.tokens += num(rv.prompt) + num(rv.completion); g.cost += cny
          addCacheMetrics(g, cacheMetrics(rv))
          addToolPayloadMetrics(g, rv)
          const gb = g.buckets.get(bk)
          if (gb) {
            gb.calls += num(rv.calls); gb.prompt += num(rv.prompt); gb.completion += num(rv.completion)
            gb.cached += num(rv.cached); gb.tokens += num(rv.prompt) + num(rv.completion); gb.cost += cny
            addCacheMetrics(gb, cacheMetrics(rv))
            addToolPayloadMetrics(gb, rv)
          }
        }
      }
    }
    heat.push(heatCell)
  }

  const round3 = (n) => +Number(n || 0).toFixed(3)
  const finish = (o) => {
    o.tokens = round3(o.tokens)
    o.cost = round3(convert(o.cost, currency, rate))
    Object.assign(o, cacheSummary(o))
    Object.assign(o, toolPayloadSummary(o))
    return o
  }

  const buckets = [...bucketMap.values()].map(finish)
  totals.calls = buckets.reduce((s, b) => s + b.calls, 0)
  totals.prompt = buckets.reduce((s, b) => s + b.prompt, 0)
  totals.completion = buckets.reduce((s, b) => s + b.completion, 0)
  totals.cached = buckets.reduce((s, b) => s + b.cached, 0)
  totals.tokens = round3(buckets.reduce((s, b) => s + b.tokens, 0))
  totals.cost = round3(buckets.reduce((s, b) => s + b.cost, 0))
  for (const key of CACHE_TRACKING_KEYS) totals[key] = buckets.reduce((s, b) => s + num(b[key]), 0)
  for (const key of TOOL_PAYLOAD_KEYS) totals[key] = buckets.reduce((s, b) => s + num(b[key]), 0)

  const groups = [...groupsMap.values()].map((g) => ({
    key: g.key,
    label: g.label,
    calls: g.calls,
    prompt: g.prompt,
    completion: g.completion,
    cached: g.cached,
    ...cacheSummary(g),
    ...toolPayloadSummary(g),
    tokens: round3(g.tokens),
    cost: round3(convert(g.cost, currency, rate)),
    buckets: [...g.buckets.values()].map(finish)
  })).sort((a, b) => b.tokens - a.tokens)

  return {
    from: start,
    to: end,
    rangeDays: keys.length,
    granularity: gran,
    groupBy: group,
    currency: String(currency || 'CNY').toUpperCase(),
    rate,
    buckets,
    groups,
    layouts: layoutSummary({ byLayout: layoutTotals }),
    totals: { ...totals, ...cacheSummary(totals), ...toolPayloadSummary(totals) },
    heat: heat.map((h) => ({ ...h, tokens: round3(h.tokens), cost: round3(convert(h.cost, currency, rate)) }))
  }
}

/** 读盘版：设置页用。opts 同 reportFromDays */
export function usageReport (opts = {}) {
  return reportFromDays(loadAll().days, opts)
}

/** 汇总：近 N 天（默认 7）+ 今天 + 累计。price = { inp, out }（¥/百万 tokens，估算用） */
export function usageSummary ({ days = 7, price = null } = {}) {
  const all = loadAll()
  const today = todayKey()
  const out = []
  let total = emptyUsageBox()
  const totalLayouts = {}
  for (const [date, d] of Object.entries(all.days)) {
    total.calls += d.calls || 0
    total.prompt += d.prompt || 0
    total.completion += d.completion || 0
    total.cached += d.cached || 0
    addCacheMetrics(total, cacheMetrics(d))
    addToolPayloadMetrics(total, d)
    addLayoutBoxes(totalLayouts, d)
  }
  for (let i = days - 1; i >= 0; i--) {
    const dt = new Date(Date.now() - i * 86400000)
    const key = todayKey(dt)
    const d = all.days[key] || emptyDay()
    out.push({ date: key, ...pick(d), cost: estCost(d, price) })
  }
  return {
    today: { ...pick(all.days[today] || emptyDay()), cost: estCost(all.days[today] || emptyDay(), price) },
    days: out,
    total: { ...total, ...cacheSummary(total), ...toolPayloadSummary(total), layouts: layoutSummary({ byLayout: totalLayouts }), cost: null }, // 累计跨厂商价格变动大，不给累计成本，只给今日估算
    price
  }
}

function pick (d) {
  return {
    calls: d.calls || 0,
    prompt: d.prompt || 0,
    completion: d.completion || 0,
    cached: d.cached || 0,
    ...cacheSummary(d),
    ...toolPayloadSummary(d),
    layouts: layoutSummary(d)
  }
}

function estCost (d, price) {
  if (!price || !price.inp || !price.out) return null
  return +(((d.prompt || 0) * price.inp + (d.completion || 0) * price.out) / 1000000).toFixed(3)
}

const CACHE_DIAG_MAX_ENTRIES = 200

/**
 * 隐私安全缓存断点与有序工具载荷摘要（仅本地短期诊断，上限 200 条）。
 * 严禁写入用户正文、角色记忆、提示词文本、schema 原文或密钥。
 */
export function recordCacheDiagnostic (entry = {}) {
  try {
    const file = dataPath('cache-diag.json')
    let store = { schemaVersion: 1, entries: [] }
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
      if (parsed && Array.isArray(parsed.entries)) {
        store = { schemaVersion: 1, entries: parsed.entries }
      }
    } catch { }
    const digests = Array.isArray(entry.sectionDigests)
      ? entry.sectionDigests.map((d) => ({
        kind: String(d && d.kind ? d.kind : 'unknown'),
        len: num(d && d.len),
        hash: String((d && d.hash) || '').slice(0, 16)
      }))
      : []
    const clean = {
      at: String(entry.at || new Date().toISOString()),
      buildId: String(entry.buildId || readBuildId()),
      role: String(entry.role || ''),
      model: String(entry.model || ''),
      callKind: String(entry.callKind || 'chat'),
      layout: String(entry.layout || 'unknown'),
      prompt: num(entry.prompt),
      completion: num(entry.completion),
      cached: num(entry.cached),
      cacheStatus: String(entry.cacheStatus || 'unsupported'),
      stableChars: num(entry.stableChars),
      dynamicChars: num(entry.dynamicChars),
      stablePrefixHash: String(entry.stablePrefixHash || '').slice(0, 16),
      sectionDigests: digests,
      toolCount: num(entry.toolCount),
      toolBytes: num(entry.toolBytes),
      orderedToolsHash: String(entry.orderedToolsHash || '').slice(0, 16)
    }
    store.entries.push(clean)
    if (store.entries.length > CACHE_DIAG_MAX_ENTRIES) {
      store.entries = store.entries.slice(-CACHE_DIAG_MAX_ENTRIES)
    }
    fs.mkdirSync(dataPath(), { recursive: true })
    fs.writeFileSync(file, JSON.stringify(store, null, 2))
  } catch { /* diagnostic failure must never affect replies */ }
}

export { todayKey as dayKeyLocal, shiftKey as dayShift, bucketKeyOf }
