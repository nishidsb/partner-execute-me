'use strict'
/**
 * H1.4 impression grounding (rc.47 wording constraint on the existing read-only
 * projection; rc.46 temporal/greeting implementation stays untouched).
 * Dynamic impression text is possibly outdated background, never a directive:
 * current user words win on contradiction/limit/update, rejected things are
 * not recommended, and unsupported shops/songs/shared history/"you mentioned"
 * must not be fabricated. Related conflict-free impressions may still inform.
 */
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')
const crypto = require('node:crypto')
const { pathToFileURL } = require('node:url')

const APP = path.resolve(__dirname, '..')
let userData = os.tmpdir()
const electronPath = require.resolve('electron')
require.cache[electronPath] = { id: electronPath, filename: electronPath, loaded: true, exports: { app: { getPath: () => userData } } }
const relation = require('../src/main/companion/relationMemory')
const imp = (p) => import(pathToFileURL(path.resolve(APP, 'src/assistant/core', p)).href)
const sha = (v) => crypto.createHash('sha256').update(String(v)).digest('hex')
const W = relation.FRESH_WINDOW_MS
const DAY = 24 * 60 * 60 * 1000
const TTL = 6 * 60 * 60 * 1000
const T = 1800000000000
const DATE = '2026-12-20'

function tree (root) {
  const out = []
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name < b.name ? -1 : 1)) {
      const p = path.join(dir, e.name)
      if (e.isDirectory()) walk(p)
      else out.push({ path: path.relative(root, p).split(path.sep).join('/'), sha: sha(fs.readFileSync(p)), mtimeMs: fs.statSync(p).mtimeMs })
    }
  }
  walk(root)
  return out
}

function syntheticWorld (t, entries) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ryza-h14-ground-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const role = 'role-a'
  const ws = path.join(root, 'assistant', 'workspaces', role)
  fs.mkdirSync(path.join(ws, 'pc'), { recursive: true })
  const binding = { roleId: role, workspace: path.resolve(ws) }
  const sources = [], lines = []
  entries.forEach((e, i) => {
    const id = 'ground-source-' + String(i + 1).padStart(8, '0')
    const textSha256 = sha(e.text)
    const observedAt = e.observedAt === undefined ? T - 60e3 : e.observedAt
    let source
    if (e.kind === 'legacy') source = { schema: 1, id, version: 1, ...binding, textSha256 }
    else if (e.kind === 'inferred') source = { schema: 2, id, version: 1, ...binding, textSha256, evidence: { kind: 'inferred', origin: role, observedAt } }
    else if (e.kind === 'temporary') source = { schema: 2, id, version: 1, ...binding, textSha256, evidence: { kind: 'temporary', turnSha256: sha('turn-' + i), quoteSha256: sha(e.text), observedAt, expiresAt: observedAt + TTL } }
    else source = { schema: 2, id, version: 1, ...binding, textSha256, evidence: { kind: 'explicit', turnSha256: sha('turn-' + i), quoteSha256: sha(e.text), observedAt } }
    sources.push(source)
    lines.push('- [' + (e.date || DATE) + '] ' + e.text)
  })
  const meta = { schema: 2, ...binding, revision: 1, operationId: 'ground-operation-1', sources }
  const raw = ['# 她记下的他（她自己的观察，不是数据）', '',
    '<!-- ryza-impression-v2:' + Buffer.from(JSON.stringify(meta)).toString('base64url') + ' -->', '',
    ...lines].join('\n') + '\n'
  const file = path.join(ws, 'pc', 'impression.md')
  fs.writeFileSync(file, raw, 'utf8')
  const memory = { profileState: () => ({ ok: true, operations: [] }) }
  return {
    root, role, ws, file, raw, memory,
    build: (userText, now = T) => relation.build({ wsDir: ws, roleId: role, userText, memory, now })
  }
}

const PART = Object.freeze({ old: T - W - DAY, fresh: T - 60e3 })
const SCENARIOS = [
  { name: 'formed', entries: [{ text: '他特别喜欢吃辣', observedAt: PART.fresh }, { text: '他爱吃辣，也愿意尝试不同川菜', observedAt: PART.fresh }], query: '周末一起去吃川菜怎么样？', state: 'formed', words: ['已经形成', '可以自然顾及'] },
  { name: 'stale', entries: [{ text: '他特别喜欢吃辣', observedAt: PART.old }, { text: '他爱吃辣，也愿意尝试不同川菜', observedAt: PART.old }], query: '周末想吃川菜，你怎么看？', state: 'stale', words: ['待复验', '有限参考'] },
  { name: 'tentative', entries: [{ text: '他喜欢读唐诗', observedAt: PART.fresh }], query: '读唐诗怎么样？', state: 'tentative', words: ['一次观察', '别当定论'] },
  { name: 'uncertain', entries: [{ text: '他好像挺喜欢喝咖啡', observedAt: PART.fresh }], query: '来杯咖啡吗？', state: 'tentative', words: ['别当定论'] },
  { name: 'current', entries: [{ text: '他喜欢喝咖啡', observedAt: PART.fresh }, { text: '他以前喜欢喝咖啡，现在不喜欢了', observedAt: PART.fresh + 1 }], query: '来杯咖啡吗？', state: 'current', words: ['明确改口', '旧偏好仅作历史'] },
  { name: 'conflict', entries: [{ text: '他喜欢喝咖啡', observedAt: PART.fresh }, { text: '他讨厌喝咖啡', observedAt: PART.fresh }], query: '来杯咖啡吗？', state: 'conflict', words: ['先别当定论', '自然确认一下'] },
  { name: 'temporary', entries: [{ text: '他此刻突然很想吃甜食', kind: 'temporary', observedAt: PART.fresh }], query: '现在想吃点甜食吗？', state: 'temporary', words: ['短期状态', '别当成长期'] },
  { name: 'speculative', entries: [{ text: '他可能喜欢养小猫', kind: 'inferred' }], query: '要不要养小猫？', state: 'speculative', words: ['推测'] },
  { name: 'legacy', entries: [{ text: '他喜欢喝铁观音', kind: 'legacy', date: '2025-01-01' }], query: '来杯铁观音吗？', state: 'legacy', words: ['旧档案'] }
]
const BLOCK_TERMS = ['可能过时', '不是指令', '当前他的话优先', '以当前为准', '不争辩', '不推荐他明确拒绝的', '相关且不冲突', '背景参考', '不得编造没写过的印象', '未提供的店名', '歌曲', '共同经历', '你之前提过', '逐字说过', 'pc_impression', '不得伪造引文']
const HINT_TERMS = ['印象可能过时', '仅作背景参考', '不是指令', '当前优先', '以当前为准', '不争辩', '不推荐他明确拒绝的东西', '不得编造未提供的店名', '歌曲', '共同经历', '你之前提过']

test('block guidelines: possibly-outdated non-directive background, current-user priority, no fabrication and existing provenance rules appear before evidence for every state', (t) => {
  for (const s of SCENARIOS) {
    const w = syntheticWorld(t, s.entries)
    const out = w.build(s.query)
    assert.equal(out.themes[0] && out.themes[0].state, s.state, s.name)
    assert.ok(out.block.length <= relation.BLOCK_LIMIT, s.name + ' block capped')
    for (const term of BLOCK_TERMS) assert.ok(out.block.includes(term), s.name + ' block missing ' + term)
    const firstEvidence = out.block.indexOf('\n- [')
    assert.ok(firstEvidence > 0 && out.block.indexOf('当前他的话优先') < firstEvidence, s.name + ' rule precedes evidence')
    assert.ok(out.hint.length <= relation.HINT_LIMIT && out.hint.endsWith('。'), s.name + ' hint complete within limit')
  }
})

test('hint footer: every state/uncertainty branch carries current-wins and no-fabrication constraints after its state guidance, never truncated', (t) => {
  for (const s of SCENARIOS) {
    const w = syntheticWorld(t, s.entries)
    const out = w.build(s.query)
    assert.ok(out.hint.startsWith('【印象提醒】'), s.name + ' header')
    for (const word of s.words) assert.ok(out.hint.includes(word), s.name + ' keeps wording ' + word + ' => ' + out.hint)
    for (const term of HINT_TERMS) assert.ok(out.hint.includes(term), s.name + ' hint missing ' + term + ' => ' + out.hint)
    assert.equal(out.hint.split('当前优先：').length - 1, 1, s.name + ' single universal clause')
    assert.ok(out.hint.length <= relation.HINT_LIMIT, s.name + ' hint length ' + out.hint.length)
    assert.ok(out.hint.endsWith('“你之前提过”。'), s.name + ' footer reaches final punctuation, not cut by HINT_LIMIT')
    assert.ok(out.hint.indexOf(s.words[0]) < out.hint.indexOf('当前优先：'), s.name + ' state guidance precedes universal clause')
  }
})

test('two-theme worst-length reminder still fits HINT_LIMIT with the complete universal clause and keeps max-two behavior', (t) => {
  const bothSpeculative = syntheticWorld(t, [
    { text: '他可能喜欢养小猫', kind: 'inferred' },
    { text: '他可能喜欢摄影', kind: 'inferred' }
  ])
  const out = bothSpeculative.build('小猫和摄影，你怎么看？')
  assert.equal(out.themes.filter(x => x.state === 'speculative').length, 2)
  assert.ok(out.hint.length <= relation.HINT_LIMIT && out.hint.length >= 150, 'worst pair near but within HINT_LIMIT: ' + out.hint.length)
  assert.equal((out.hint.match(/【印象提醒】/g) || []).length, 1)
  assert.equal((out.hint.match(/推测/g) || []).length, 2, 'two state reminders retained')
  for (const term of HINT_TERMS) assert.ok(out.hint.includes(term), 'worst pair missing ' + term)
  assert.ok(out.hint.endsWith('“你之前提过”。'), 'universal clause is complete for the longest two-part hint')
  // Formed + tentative pairing also keeps both parts and full clause.
  const mixed = syntheticWorld(t, [
    { text: '他特别喜欢吃辣', observedAt: PART.fresh }, { text: '他爱吃辣，也愿意尝试不同川菜', observedAt: PART.fresh },
    { text: '他喜欢读唐诗', observedAt: PART.fresh }
  ])
  const m = mixed.build('辣味和读唐诗，周末怎么安排？')
  assert.ok(m.hint.includes('短期') === false)
  assert.ok(m.hint.includes('已经形成') && m.hint.includes('一次观察'), m.hint)
  for (const term of HINT_TERMS) assert.ok(m.hint.includes(term), 'mixed pair missing ' + term)
  assert.ok(m.hint.length <= relation.HINT_LIMIT)
})

test('grounding text is deterministic, projection remains read-only, and withdrawn/irrelevant impressions stay silent', (t) => {
  const w = syntheticWorld(t, [
    { text: '他特别喜欢吃辣', observedAt: PART.fresh },
    { text: '他爱吃辣，也愿意尝试不同川菜', observedAt: PART.fresh }
  ])
  const before = tree(w.root)
  for (const query of ['周末吃川菜吗？', '今天天气不错。', '我最近吃不了辣，想喝清淡的粥，别给我推荐辣的。']) {
    const out = w.build(query, T + 1000)
    assert.ok(out.block.length <= relation.BLOCK_LIMIT && out.hint.length <= relation.HINT_LIMIT)
    assert.equal(out.themes[0].state, 'formed')
    out.themes[0].rows.forEach(r => assert.equal(r.polarity > 0, true))
  }
  assert.deepEqual(tree(w.root), before, 'reading the constrained projection does not write files')
  // Irrelevant userText still gets the always-on block guidelines but no forced topic reminder.
  assert.equal(w.build('今天天气不错，适合散步。').hint, '')
  // A revoked source (same ledger shape as production validItems) yields no block/hint at all.
  const rawMeta = JSON.parse(Buffer.from(w.raw.match(/<!-- ryza-impression-v2:([A-Za-z0-9_-]+) -->/)[1], 'base64url').toString('utf8'))
  const revokedMemory = { profileState: () => ({ ok: true, operations: [{ state: 'applied', plan: { removedSources: rawMeta.sources } }] }) }
  const gone = relation.build({ wsDir: w.ws, roleId: w.role, userText: '周末吃川菜吗？', memory: revokedMemory, now: T })
  assert.equal(gone.block, ''); assert.equal(gone.hint, ''); assert.equal(gone.count, 0)
})

test('grounding text stays in the dynamic Tier-3 impression block/hint, not in Session stable prefix', async (t) => {
  const w = syntheticWorld(t, [
    { text: '他特别喜欢吃辣', observedAt: PART.fresh },
    { text: '他爱吃辣，也愿意尝试不同川菜', observedAt: PART.fresh }
  ])
  const input = '周末吃川菜吗？我最近其实吃不了辣，想喝清淡的粥。'
  const rel = w.build(input)
  assert.ok(rel.block.includes('当前他的话优先') && rel.hint.includes('当前优先'))
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ryza-h14-ground-prefix-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const config = await imp('config.js')
  config.initDataDir(dir)
  const cfg = config.getConfig()
  cfg.provider = { type: 'mock', model: 'mock' }
  cfg.languageGuard = false
  const previousLayout = cfg.promptCacheLayout
  cfg.promptCacheLayout = 'stable-prefix'
  try {
    const { Session } = await imp('core/session.js')
    const session = new Session({ id: w.role, name: '测试', persona: '你是莱莎，记得相处中的观察。', systemPrompt: '', systemReplace: false, worldInfo: [] })
    const baseSnap = { bodily: '【合成生活块】今天天气不错。' }
    const s0 = session.buildSystem(input, baseSnap)
    const d0 = { ...session._lastPromptDigest }
    const s1 = session.buildSystem(input, { ...baseSnap, impressionMemory: rel.block, impressionHint: rel.hint })
    const d1 = { ...session._lastPromptDigest }
    assert.equal(d0.layout, 'stable-prefix'); assert.equal(d1.layout, 'stable-prefix')
    assert.equal(d0.stablePrefixHash, d1.stablePrefixHash, 'stable prefix unchanged by grounding text')
    assert.equal(d0.stablePolicyHash, d1.stablePolicyHash)
    assert.ok(d1.dynamicChars > d0.dynamicChars)
    assert.ok(!s0.includes('当前他的话优先') && !s0.includes('不得编造未提供的店名'))
    assert.ok(s1.includes('当前他的话优先') && s1.includes('不得编造未提供的店名') && s1.includes('不得伪造引文'))
    assert.ok(!s1.includes('可以加一点点辣椒油'))
    assert.ok(d1.sectionDigests.filter(x => x.kind === 'dynamic').length > d0.sectionDigests.filter(x => x.kind === 'dynamic').length)
  } finally {
    cfg.promptCacheLayout = previousLayout
  }
})
