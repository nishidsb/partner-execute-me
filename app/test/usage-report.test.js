/**
 * 0.25.0 用量页数据层（reportFromDays 纯函数）。
 * 这里只喂构造数据，不碰磁盘——记账落盘那部分由 session 侧覆盖。
 */
import test from 'node:test'
import assert from 'node:assert'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { reportFromDays, bucketKeyOf, cacheUsageFromProvider, recordUsage, usageSummary, dayKeyLocal } from '../src/assistant/core/core/usage.js'

/** 造一天：每模型一笔，可选按角色拆分 */
function day ({ model = 'm-a', prompt = 0, completion = 0, cached = 0, calls = 1, role = 'ryza' } = {}) {
  const d = {
    calls,
    prompt,
    completion,
    cached,
    byModel: { [model]: { calls, prompt, completion } },
    byRole: { [role]: { calls, prompt, completion, cached, byModel: { [model]: { calls, prompt, completion } } } }
  }
  return d
}

const PRICE_A = { inp: 2, out: 8 } // ¥/百万 tokens

test('用量报表：按日桶补齐空日，区间外的天不算进来', () => {
  const days = {
    '2026-10-01': day({ prompt: 1000000, completion: 0 }),
    '2026-10-03': day({ prompt: 0, completion: 1000000 }),
    '2026-09-30': day({ prompt: 5000000, completion: 0 }) // 区间外
  }
  const r = reportFromDays(days, {
    from: '2026-10-01', to: '2026-10-03', granularity: 'day', price: PRICE_A, currency: 'CNY'
  })
  assert.equal(r.rangeDays, 3)
  assert.equal(r.buckets.length, 3)
  assert.deepEqual(r.buckets.map((b) => b.key), ['2026-10-01', '2026-10-02', '2026-10-03'])
  assert.equal(r.buckets[1].tokens, 0, '空日要占位，不能缺格')
  assert.equal(r.totals.tokens, 2000000)
  // 100万 prompt × 2 + 100万 completion × 8 = 2 + 8 = 10 元
  assert.equal(r.totals.cost, 10)
  assert.equal(r.heat.length, 3)
})

test('用量报表：周桶落在周一，月桶按自然月合并', () => {
  // 2026-10-05 是周一
  const days = {
    '2026-10-05': day({ prompt: 100, completion: 0 }),
    '2026-10-11': day({ prompt: 200, completion: 0 }), // 同一周的周日
    '2026-10-12': day({ prompt: 400, completion: 0 }) // 下一周
  }
  const w = reportFromDays(days, { from: '2026-10-05', to: '2026-10-12', granularity: 'week' })
  assert.deepEqual(w.buckets.map((b) => b.key), ['2026-10-05', '2026-10-12'])
  assert.equal(w.buckets[0].tokens, 300)
  assert.equal(w.buckets[1].tokens, 400)

  const m = reportFromDays(days, { from: '2026-10-05', to: '2026-10-12', granularity: 'month' })
  assert.deepEqual(m.buckets.map((b) => b.key), ['2026-10'])
  assert.equal(m.buckets[0].tokens, 700)
})

test('用量报表：按模型分组，每个模型用自己那档单价算钱', () => {
  const days = {
    '2026-10-10': {
      calls: 2,
      prompt: 1000000, completion: 0, cached: 0,
      byModel: {
        cheap: { calls: 1, prompt: 1000000, completion: 0 },
        pricey: { calls: 1, prompt: 0, completion: 1000000 }
      },
      byRole: {}
    }
  }
  const r = reportFromDays(days, {
    from: '2026-10-10', to: '2026-10-10', groupBy: 'model',
    price: { inp: 999, out: 999 }, // 当前模型单价应该是最后一档兜底，不该被用到
    modelPrices: { cheap: { inp: 1, out: 1 }, pricey: { inp: 10, out: 10 } }
  })
  const byKey = Object.fromEntries(r.groups.map((g) => [g.key, g]))
  assert.equal(byKey.cheap.cost, 1)
  assert.equal(byKey.pricey.cost, 10)
  assert.equal(r.totals.cost, 11, '总额 = 各模型按各自单价相加')
  assert.equal(r.groups[0].key, 'cheap', '默认按 token 从多到少（同量时保持稳定顺序）')
})

test('用量报表：按角色分组，取角色自己的模型明细算钱', () => {
  const days = {
    '2026-10-10': {
      calls: 2, prompt: 0, completion: 0, cached: 0,
      byModel: { 'm-a': { calls: 2, prompt: 1000000, completion: 1000000 } },
      byRole: {
        ryza: { calls: 1, prompt: 500000, completion: 0, cached: 0, byModel: { 'm-a': { calls: 1, prompt: 500000, completion: 0 } } },
        ff14: { calls: 1, prompt: 0, completion: 1000000, cached: 0, byModel: { 'm-a': { calls: 1, prompt: 0, completion: 1000000 } } }
      }
    }
  }
  const r = reportFromDays(days, {
    from: '2026-10-10', to: '2026-10-10', groupBy: 'role', price: PRICE_A
  })
  const byKey = Object.fromEntries(r.groups.map((g) => [g.key, g]))
  assert.equal(byKey.ryza.cost, 1)
  assert.equal(byKey.ff14.cost, 8)
  assert.equal(byKey.ryza.tokens, 500000)
  assert.equal(byKey.ff14.tokens, 1000000)
})

test('用量报表：老数据没有 byRole 时不报错，也不丢总量', () => {
  const days = {
    '2026-10-10': {
      calls: 1, prompt: 1000000, completion: 0,
      byModel: { 'm-a': { calls: 1, prompt: 1000000, completion: 0 } }
    }
  }
  const r = reportFromDays(days, { from: '2026-10-10', to: '2026-10-10', groupBy: 'role', price: PRICE_A })
  assert.equal(r.groups.length, 0, '0.25.0 之前的数据没有角色维度，分组为空但不崩')
  assert.equal(r.totals.tokens, 1000000)
  assert.equal(r.totals.cost, 2)
})

test('用量报表：币种换算只影响显示，不改 token 与调用次数', () => {
  const days = { '2026-10-10': day({ prompt: 1000000, completion: 0 }) }
  const cny = reportFromDays(days, { from: '2026-10-10', to: '2026-10-10', price: PRICE_A })
  const usd = reportFromDays(days, {
    from: '2026-10-10', to: '2026-10-10', price: PRICE_A, currency: 'USD', rate: 7.2
  })
  assert.equal(cny.totals.cost, 2)
  assert.equal(usd.totals.cost, +(2 / 7.2).toFixed(3))
  assert.equal(usd.totals.tokens, cny.totals.tokens)
  assert.equal(usd.currency, 'USD')
})

test('用量报表：没有单价时 cost 一律 0（不编造金额）', () => {
  const days = { '2026-10-10': day({ prompt: 1000000, completion: 0 }) }
  const r = reportFromDays(days, { from: '2026-10-10', to: '2026-10-10' })
  assert.equal(r.totals.cost, 0)
  assert.equal(r.totals.tokens, 1000000)
})

test('桶键：周一为周起点，月桶截到年月', () => {
  assert.equal(bucketKeyOf('2026-10-05', 'week'), '2026-10-05')
  assert.equal(bucketKeyOf('2026-10-11', 'week'), '2026-10-05')
  assert.equal(bucketKeyOf('2026-10-31', 'month'), '2026-10')
  assert.equal(bucketKeyOf('2026-10-31', 'day'), '2026-10-31')
})

test('cache usage provider aliases distinguish a real zero from an omitted field', () => {
  assert.deepEqual(cacheUsageFromProvider({ prompt_cache_hit_tokens: 0 }), { status: 'reported', tokens: 0, field: 'prompt_cache_hit_tokens' })
  assert.deepEqual(cacheUsageFromProvider({ prompt_tokens_details: { cached_tokens: 17 } }), { status: 'reported', tokens: 17, field: 'prompt_tokens_details.cached_tokens' })
  assert.deepEqual(cacheUsageFromProvider({ input_tokens_details: { cached_tokens: 19 } }), { status: 'reported', tokens: 19, field: 'input_tokens_details.cached_tokens' })
  assert.deepEqual(cacheUsageFromProvider({ cache_read_input_tokens: 23, cache_creation_input_tokens: 11 }), { status: 'reported', tokens: 23, field: 'cache_read_input_tokens' })
  assert.deepEqual(cacheUsageFromProvider({ cachedContentTokenCount: 29 }), { status: 'reported', tokens: 29, field: 'cachedContentTokenCount' })
  assert.deepEqual(cacheUsageFromProvider({ cached_tokens: 0, prompt_cache_hit_tokens: 31 }), { status: 'reported', tokens: 31, field: 'prompt_cache_hit_tokens' }, 'provider-specific positive usage takes precedence over a generic zero')
  assert.deepEqual(cacheUsageFromProvider({ cached_tokens: 31, prompt_tokens_details: { cached_tokens: 0 } }), { status: 'reported', tokens: 0, field: 'prompt_tokens_details.cached_tokens' }, 'an explicit provider-specific zero remains authoritative')
  assert.deepEqual(cacheUsageFromProvider({ cache_creation_input_tokens: 31 }), { status: 'unsupported', tokens: 0, field: null }, 'cache creation is not a cache read/hit')
  assert.deepEqual(cacheUsageFromProvider({ prompt_tokens: 100 }), { status: 'unsupported', tokens: 0, field: null })
})

test('cache usage coverage reports provider zero, unsupported calls and legacy history separately', () => {
  const days = {
    '2026-10-10': {
      calls: 5, prompt: 5000, completion: 50, cached: 0,
      cacheReportedCalls: 1, cacheUnsupportedCalls: 1, cacheUntrackedCalls: 3,
      cacheReportedPrompt: 1000, cacheUnsupportedPrompt: 1000, cacheUntrackedPrompt: 3000, cacheReportedHits: 0,
      byModel: {
        current: {
          calls: 3, prompt: 3000, completion: 30, cached: 0,
          cacheReportedCalls: 1, cacheUnsupportedCalls: 1, cacheUntrackedCalls: 1,
          cacheReportedPrompt: 1000, cacheUnsupportedPrompt: 1000, cacheUntrackedPrompt: 1000, cacheReportedHits: 0
        }
      },
      byRole: {
        ryza: {
          calls: 3, prompt: 3000, completion: 30, cached: 0,
          cacheReportedCalls: 1, cacheUnsupportedCalls: 1, cacheUntrackedCalls: 1,
          cacheReportedPrompt: 1000, cacheUnsupportedPrompt: 1000, cacheUntrackedPrompt: 1000, cacheReportedHits: 0,
          byModel: { current: {
            calls: 3, prompt: 3000, completion: 30, cached: 0,
            cacheReportedCalls: 1, cacheUnsupportedCalls: 1, cacheUntrackedCalls: 1,
            cacheReportedPrompt: 1000, cacheUnsupportedPrompt: 1000, cacheUntrackedPrompt: 1000, cacheReportedHits: 0
          } }
        }
      }
    }
  }
  const report = reportFromDays(days, { from: '2026-10-10', to: '2026-10-10', groupBy: 'model' })
  assert.equal(report.totals.cacheState, 'partial')
  assert.equal(report.totals.cacheReportedCalls, 1)
  assert.equal(report.totals.cacheUnsupportedCalls, 1)
  assert.equal(report.totals.cacheUntrackedCalls, 3, 'legacy aggregate calls without per-model details remain visible as untracked')
  assert.equal(report.totals.cacheHitRate, 0, 'a provider-reported zero hit rate is distinct from unknown')
  assert.equal(report.totals.cacheCoverage, 0.2)
  assert.equal(report.groups[0].cacheState, 'partial')

  const legacy = reportFromDays({ '2026-10-10': day({ prompt: 900, calls: 2 }) }, { from: '2026-10-10', to: '2026-10-10' })
  assert.equal(legacy.totals.cacheState, 'untracked')
  assert.equal(legacy.totals.cacheHitRate, null)
  assert.equal(legacy.totals.cacheUntrackedCalls, 2)
  const unsupported = reportFromDays({ '2026-10-10': {
    calls: 1, prompt: 400, completion: 5, cached: 0,
    cacheReportedCalls: 0, cacheUnsupportedCalls: 1, cacheUntrackedCalls: 0,
    cacheReportedPrompt: 0, cacheUnsupportedPrompt: 400, cacheUntrackedPrompt: 0, cacheReportedHits: 0
  } }, { from: '2026-10-10', to: '2026-10-10' })
  assert.equal(unsupported.totals.cacheState, 'unsupported')
  assert.equal(unsupported.totals.cacheHitRate, null)
})

test('cache coverage backfills legacy usage as untracked without rewriting old totals', async () => {
  const config = await import('../src/assistant/core/config.js')
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ryza-cache-coverage-'))
  config.initDataDir(dir)
  const today = dayKeyLocal()
  const legacy = {
    calls: 2, prompt: 2000, completion: 10, cached: 100,
    byModel: { old: { calls: 2, prompt: 2000, completion: 10, cached: 100 } },
    byRole: { ryza: { calls: 2, prompt: 2000, completion: 10, cached: 100, byModel: { old: { calls: 2, prompt: 2000, completion: 10, cached: 100 } } } }
  }
  fs.writeFileSync(path.join(dir, 'usage.json'), JSON.stringify({ days: { [today]: legacy } }))
  try {
    recordUsage({ model: 'deepseek-flash', role: 'ryza', prompt: 100, completion: 5, cached: 0, cacheStatus: 'reported' })
    recordUsage({ model: 'unsupported-model', role: 'ryza', prompt: 200, completion: 5, cacheStatus: 'unsupported' })
    const stored = JSON.parse(fs.readFileSync(path.join(dir, 'usage.json'), 'utf8')).days[today]
    assert.equal(stored.calls, 4)
    assert.equal(stored.prompt, 2300)
    assert.equal(stored.cached, 100, 'historical cache total is retained exactly')
    assert.equal(stored.cacheReportedCalls, 1)
    assert.equal(stored.cacheReportedPrompt, 100)
    assert.equal(stored.cacheReportedHits, 0, 'a reported zero remains a measured zero')
    assert.equal(stored.cacheUnsupportedCalls, 1)
    assert.equal(stored.cacheUnsupportedPrompt, 200)
    assert.equal(stored.cacheUntrackedCalls, 2)
    assert.equal(stored.cacheUntrackedPrompt, 2000)
    const summary = usageSummary({ days: 1 }).today
    assert.equal(summary.cacheState, 'partial')
    assert.equal(summary.cacheHitRate, 0)
    assert.equal(summary.cacheCoverage, 100 / 2300)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('tool payload coverage tracks only count and UTF-8 bytes, and leaves legacy usage untracked', async () => {
  const config = await import('../src/assistant/core/config.js')
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ryza-tool-payload-coverage-'))
  config.initDataDir(dir)
  const today = dayKeyLocal()
  const legacy = {
    calls: 2, prompt: 2000, completion: 10, cached: 40,
    byModel: { old: { calls: 2, prompt: 2000, completion: 10, cached: 40 } },
    byRole: { ryza: { calls: 2, prompt: 2000, completion: 10, cached: 40, byModel: { old: { calls: 2, prompt: 2000, completion: 10, cached: 40 } } } }
  }
  fs.writeFileSync(path.join(dir, 'usage.json'), JSON.stringify({ days: { [today]: legacy } }))
  try {
    recordUsage({
      model: 'deepseek-flash', role: 'ryza', prompt: 100, completion: 5, cached: 25, cacheStatus: 'reported',
      toolDefinitionCount: 2, toolDefinitionBytes: 1800
    })
    recordUsage({ model: 'unsupported-model', role: 'ryza', prompt: 200, completion: 5, cacheStatus: 'unsupported' })

    const ledgerText = fs.readFileSync(path.join(dir, 'usage.json'), 'utf8')
    const stored = JSON.parse(ledgerText).days[today]
    assert.equal(stored.prompt, 2300)
    assert.equal(stored.cached, 65, 'existing cache totals are preserved and new hits accumulate')
    assert.equal(stored.toolPayloadTrackedCalls, 1)
    assert.equal(stored.toolPayloadUntrackedCalls, 3, 'legacy calls and missing metadata stay untracked')
    assert.equal(stored.toolDefinitionCountTotal, 2)
    assert.equal(stored.toolDefinitionBytesTotal, 1800)
    assert.equal(ledgerText.includes('tool names'), false)
    assert.equal(ledgerText.includes('pet_act'), false, 'tool names and schema text are never persisted')

    const summary = usageSummary({ days: 1 }).today
    assert.equal(summary.toolPayloadCoverage, 0.25)
    assert.equal(summary.avgToolDefinitionCount, 2)
    assert.equal(summary.avgToolDefinitionBytes, 1800)
    assert.equal(summary.toolPayloadUntrackedCalls, 3)

    const report = reportFromDays({ [today]: stored }, { from: today, to: today, groupBy: 'model' })
    const current = report.groups.find((group) => group.key === 'deepseek-flash')
    assert.equal(current.avgToolDefinitionBytes, 1800)
    assert.equal(current.cacheHitRate, 0.25)
    assert.equal(report.totals.toolPayloadCoverage, 0.25)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('prompt layout buckets keep legacy, stable-prefix and non-chat usage separately', async () => {
  const config = await import('../src/assistant/core/config.js')
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ryza-layout-buckets-'))
  config.initDataDir(dir)
  const today = dayKeyLocal()
  try {
    recordUsage({ model: 'deepseek-flash', role: 'ryza', prompt: 100, completion: 4, cached: 25, cacheStatus: 'reported', promptLayout: 'legacy' })
    recordUsage({ model: 'deepseek-flash', role: 'ryza', prompt: 100, completion: 4, cached: 60, cacheStatus: 'reported', promptLayout: 'stable-prefix' })
    recordUsage({ model: 'deepseek-flash', role: 'ryza', prompt: 50, completion: 3, cacheStatus: 'unsupported', promptLayout: 'translation' })
    recordUsage({ model: 'deepseek-flash', role: 'ryza', prompt: 20, completion: 1, cached: 0, cacheStatus: 'reported', promptLayout: 'unexpected-layout' })

    const stored = JSON.parse(fs.readFileSync(path.join(dir, 'usage.json'), 'utf8')).days[today]
    assert.deepEqual(Object.keys(stored.byLayout).sort(), ['legacy', 'stable-prefix', 'translation', 'unknown'])
    assert.equal(stored.byLayout.legacy.prompt, 100)
    assert.equal(stored.byLayout.legacy.cacheReportedHits, 25)
    assert.equal(stored.byLayout['stable-prefix'].cacheReportedHits, 60)
    assert.equal(stored.byLayout.translation.cacheUnsupportedPrompt, 50)
    assert.equal(stored.byLayout.unknown.prompt, 20)
    assert.equal(stored.prompt, 270, 'layout buckets do not replace the existing total')

    const summary = usageSummary({ days: 1 }).today
    assert.equal(summary.layouts.legacy.cacheHitRate, 0.25)
    assert.equal(summary.layouts['stable-prefix'].cacheHitRate, 0.6)
    assert.equal(summary.layouts.translation.cacheState, 'unsupported')
    assert.equal(summary.layouts.unknown.cacheHitRate, 0)

    const report = reportFromDays({ [today]: stored }, { from: today, to: today })
    assert.equal(report.layouts.legacy.prompt, 100)
    assert.equal(report.layouts['stable-prefix'].cacheReportedHits, 60)
    assert.equal(report.layouts.translation.cacheCoverage, 0)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('prompt layout reports retain pre-instrumentation totals in an untracked unknown bucket', () => {
  const legacy = {
    calls: 3, prompt: 900, completion: 30, cached: 120,
    cacheReportedCalls: 1, cacheUnsupportedCalls: 0, cacheUntrackedCalls: 2,
    cacheReportedPrompt: 300, cacheUnsupportedPrompt: 0, cacheUntrackedPrompt: 600, cacheReportedHits: 120,
    toolPayloadTrackedCalls: 0, toolPayloadUntrackedCalls: 3,
    toolDefinitionCountTotal: 0, toolDefinitionBytesTotal: 0
  }
  const report = reportFromDays({ '2026-10-10': legacy }, { from: '2026-10-10', to: '2026-10-10' })
  assert.equal(report.layouts.unknown.calls, 3)
  assert.equal(report.layouts.unknown.prompt, 900)
  assert.equal(report.layouts.unknown.cacheReportedCalls, 1)
  assert.equal(report.layouts.unknown.cacheUntrackedCalls, 2)
  assert.equal(report.layouts.unknown.cacheReportedHits, 120)
  assert.equal(report.layouts.unknown.toolPayloadUntrackedCalls, 3)
  assert.equal(report.totals.prompt, 900, 'layout grouping does not alter legacy totals')
})
