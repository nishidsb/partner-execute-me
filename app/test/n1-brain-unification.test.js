'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const crypto = require('node:crypto')
const style = require('../src/main/companion/style')
const self = require('../src/main/companion/self')

const IMP = (p) => 'file:///' + path.join(__dirname, '..', 'src', 'assistant', 'core', p).replace(/\\/g, '/')
let mods = null

async function load () {
  if (!mods) {
    const cfg = await import(IMP('config.js'))
    const sess = await import(IMP('core/session.js'))
    mods = { cfg, sess }
  }
  return mods
}

async function sandbox () {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ryza-n1-prompt-'))
  const m = await load()
  m.cfg.initDataDir(dir)
  return { dir, ...m }
}

const hash = (value) => crypto.createHash('sha256').update(String(value), 'utf8').digest('hex').slice(0, 12)

test('N1: chatSelfCoreBlock is a stable, ordered projection without live mood or self-event data', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ryza-n1-self-core-'))
  try {
    assert.equal(self.chatSelfCoreBlock(dir), '', 'empty workspaces add no placeholder')
    self.applyPersona(dir, { aspect: '语气', current: '说话太绕', proposed: '先说重点，再自然补一句' }, '2026-12-09')
    self.saveHabits(dir, [
      { desc: '记得他喜欢先听结论', strength: 0.8 },
      { desc: '未稳定形成的习惯', strength: 0.49 }
    ])
    fs.mkdirSync(self.selfDir(dir), { recursive: true })
    fs.writeFileSync(path.join(self.selfDir(dir), 'tastes.json'), JSON.stringify([
      { kind: 'like', what: '雨天散步' },
      { kind: 'hate', what: '被催着回答' }
    ]), 'utf8')
    self.writeDay(dir, '2026-12-09', '正文不应进入稳定自我段。\n[摘要] 今天在窗边听雨，心情安稳。')
    self.patchState(dir, { quiet: 0.9, mood: 0.1, cold: 0.6, annoyed: 0.8 })
    self.appendEvent(dir, { kind: 'self', text: 'SELF-EVENT-SECRET', at: Date.now() })

    const first = self.chatSelfCoreBlock(dir, { budget: 750 })
    const firstHash = hash(first)
    assert.ok(first.length <= 750, 'projection observes the requested character budget')
    assert.ok(first.indexOf('正在执行的自我修正') < first.indexOf('已经养成的相处方式'), 'proposal directives come first')
    assert.ok(first.indexOf('已经养成的相处方式') < first.indexOf('近几天写下的自述摘要'), 'habits and tastes precede diary summaries')
    assert.match(first, /记得他喜欢先听结论/)
    assert.match(first, /雨天散步/)
    assert.doesNotMatch(first, /未稳定形成的习惯/)
    assert.match(first, /今天在窗边听雨/)
    assert.doesNotMatch(first, /正文不应进入稳定自我段|SELF-EVENT-SECRET|心情偏低|说话比平时少|被扔的几次/)

    self.patchState(dir, { quiet: 0, mood: 0.5, cold: 0, annoyed: 0 })
    self.appendEvent(dir, { kind: 'self', text: 'SECOND-SELF-EVENT-SECRET', at: Date.now() + 1 })
    assert.equal(hash(self.chatSelfCoreBlock(dir, { budget: 750 })), firstHash,
      'same-day content ignores changing mood state and the live self-event stream')
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('N1: selfCore and styleFewShot occupy stable-prefix tiers without changing legacy section content', async () => {
  const { dir, sess } = await sandbox()
  try {
    const session = new sess.Session({ id: 'n1-tier-test', name: 'N1', persona: 'N1-PERSONA', worldInfo: [] })
    session.history = [{ role: 'user', content: 'prior user turn' }]
    const capabilities = { toolNames: ['synthetic_tool'], computerControlEnabled: false }
    const life = {
      bodily: 'N1-BODY-DYNAMIC',
      crossDayCare: 'N1-CARE-DYNAMIC',
      selfCore: 'N1-SELF-CORE-A',
      styleFewShot: 'N1-STYLE-FEW-SHOT-A',
      observedToday: 'N1-OBSERVED-DYNAMIC'
    }

    const legacy = session.buildSystem('N1 stable request', life, { layout: 'legacy', capabilities })
    const stable = session.buildSystem('N1 stable request', life, { layout: 'stable-prefix', capabilities })
    const first = session._lastPromptDigest
    assert.deepEqual(stable.split('\n\n').sort(), legacy.split('\n\n').sort(), 'stable-prefix preserves every legacy section')
    assert.ok(legacy.indexOf('N1-BODY-DYNAMIC') < legacy.indexOf('N1-CARE-DYNAMIC'))
    assert.ok(legacy.indexOf('N1-CARE-DYNAMIC') < legacy.indexOf('N1-SELF-CORE-A'), 'legacy keeps original life-block order before appended N1 sections')
    assert.ok(legacy.indexOf('N1-SELF-CORE-A') < legacy.indexOf('N1-STYLE-FEW-SHOT-A'))

    const selfDigest = first.sectionDigests.find((section) => section.hash === hash(life.selfCore))
    const styleDigest = first.sectionDigests.find((section) => section.hash === hash(life.styleFewShot))
    assert.equal(selfDigest && selfDigest.kind, 'stable-memory', 'Tier 2a2 maps to stable-memory')
    assert.equal(styleDigest && styleDigest.kind, 'stable-rule', 'Tier 2d maps to stable-rule')
    assert.ok(stable.indexOf(life.selfCore) < stable.indexOf('【本轮实际工具能力】'), 'Tier 2a2 precedes Tier 2c')
    assert.ok(stable.indexOf('【本轮实际工具能力】') < stable.indexOf(life.styleFewShot), 'Tier 2d follows Tier 2c')
    assert.ok(stable.indexOf(life.styleFewShot) < stable.indexOf(life.bodily), 'Tier 2d precedes Tier 3')

    const selfChanged = session.buildSystem('N1 stable request', { ...life, selfCore: 'N1-SELF-CORE-B' }, { layout: 'stable-prefix', capabilities })
    const selfChangedDigest = session._lastPromptDigest
    assert.equal(selfChangedDigest.stablePolicyHash, first.stablePolicyHash, 'Tier 2a2 does not enter stablePolicyHash')
    assert.notEqual(selfChangedDigest.stablePrefixHash, first.stablePrefixHash, 'Tier 2a2 is part of the reusable prefix')

    const styleChanged = session.buildSystem('N1 stable request', { ...life, styleFewShot: 'N1-STYLE-FEW-SHOT-B' }, { layout: 'stable-prefix', capabilities })
    const styleChangedDigest = session._lastPromptDigest
    assert.equal(styleChangedDigest.stablePolicyHash, first.stablePolicyHash, 'Tier 2d does not enter stablePolicyHash')
    assert.notEqual(styleChangedDigest.stablePrefixHash, first.stablePrefixHash, 'Tier 2d is part of stablePrefixHash')
    assert.equal(styleChanged.slice(0, styleChanged.indexOf('N1-STYLE-FEW-SHOT-B')),
      stable.slice(0, stable.indexOf('N1-STYLE-FEW-SHOT-A')),
      'a Tier 2d update leaves the Tier 0–2c prefix byte-stable')
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('N1: stable style selection is anchored within a time bucket for a full ring and cold start', () => {
  const bucketMs = 60_000
  const now = 1_000_000
  const cutoff = Math.floor(now / bucketMs) * bucketMs
  let full = Array.from({ length: 200 }, (_, i) => ({
    user: 'settled-user-' + i,
    reply: 'settled-reply-' + i,
    lang: i % 2 ? 'zh' : 'ja',
    at: cutoff - 200_000 + i * 500
  }))
  const pinned = style.pickStable(full, 'zh', 4, { now, bucketMs }).map((sample) => sample.sig || sample.user + '=>' + sample.reply)
  for (let i = 0; i < 30; i++) {
    full = style.addSample(full, { user: 'current-user-' + i, reply: 'current-reply-' + i, lang: 'zh', at: now + i + 1 }).pool
    assert.deepEqual(style.pickStable(full, 'zh', 4, { now: now + i + 2, bucketMs }).map((sample) => sample.sig || sample.user + '=>' + sample.reply), pinned)
  }
  const nextBucket = cutoff + bucketMs + 1
  const nextPool = full.concat(Array.from({ length: 4 }, (_, i) => ({
    user: 'next-bucket-user-' + i,
    reply: 'next-bucket-reply-' + i,
    lang: 'zh',
    at: cutoff + 1000 + i
  })))
  const nextSelected = style.pickStable(nextPool, 'zh', 4, { now: nextBucket, bucketMs })
  const nextPinned = nextSelected.map((sample) => sample.user + '=>' + sample.reply)
  assert.notDeepEqual(nextPinned, pinned, 'a settled time-bucket change can refresh the selected few-shot set')
  const oldFewShot = style.buildSection(style.pickStable(full, 'zh', 4, { now, bucketMs }), '', 650)
  const nextFewShot = style.buildSection(nextSelected, '', 650)
  assert.notEqual(nextFewShot, oldFewShot, 'crossing the bucket updates only the derived Tier 2d content')

  let cold = Array.from({ length: 5 }, (_, i) => ({
    user: 'cold-user-' + i,
    reply: 'cold-reply-' + i,
    lang: 'zh',
    at: cutoff + 1_000 + i
  }))
  const coldPinned = style.pickStable(cold, 'zh', 4, { now, bucketMs }).map((sample) => sample.user + '=>' + sample.reply)
  for (let i = 0; i < 20; i++) {
    cold = style.addSample(cold, { user: 'cold-new-user-' + i, reply: 'cold-new-reply-' + i, lang: 'zh', at: cutoff + 5_000 + i }).pool
    assert.deepEqual(style.pickStable(cold, 'zh', 4, { now, bucketMs }).map((sample) => sample.user + '=>' + sample.reply), coldPinned)
  }
})

test('N1 F1: a cold-start selection stays byte-stable when a second same-bucket sample arrives', () => {
  const bucketMs = 60_000
  const now = 1_000_000
  let pool = [{ user: 'cold-user-1', reply: 'cold-reply-1', lang: 'zh', at: now + 1 }]
  const before = style.buildSection(style.pickStable(pool, 'zh', 4, { now, bucketMs }), '', 650)
  pool = style.addSample(pool, { user: 'cold-user-2', reply: 'cold-reply-2', lang: 'zh', at: now + 2 }).pool
  const after = style.buildSection(style.pickStable(pool, 'zh', 4, { now: now + 3, bucketMs }), '', 650)
  assert.equal(after, before, 'same-bucket cold-start few-shot bytes remain anchored')
})

test('N1 F1: a selected short row survives a full-ring eviction for the bucket', () => {
  const bucketMs = 60_000
  const now = 1_000_000
  const cutoff = Math.floor(now / bucketMs) * bucketMs
  let pool = [{ user: 'legacy-short', reply: 'legacy-short-reply', lang: 'zh', at: cutoff - 120_000 }]
  for (let i = 1; i < 200; i++) {
    pool.push({
      user: 'legacy-long-' + i,
      reply: 'x'.repeat(120) + i,
      lang: 'zh',
      at: cutoff - 120_000 + i
    })
  }
  const before = style.buildSection(style.pickStable(pool, 'zh', 4, { now, bucketMs }), '', 650)
  pool = style.addSample(pool, { user: 'new-short', reply: 'new-short-reply', lang: 'zh', at: now + 1 }).pool
  const after = style.buildSection(style.pickStable(pool, 'zh', 4, { now: now + 2, bucketMs }), '', 650)
  assert.equal(after, before, 'same-bucket full-ring eviction does not change the derived bytes')
})

test('N1 F1: load/save round-trip preserves ordinary append anchors but a full replacement re-anchors', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ryza-n1-style-disk-'))
  const bucketMs = 60_000
  const now = 1_000_000
  try {
    let pool = [{ user: 'disk-cold-1', reply: 'disk-cold-reply-1', lang: 'zh', at: now + 1 }]
    style.save(dir, pool)
    const scopeKey = path.join(dir, 'role-a')
    const before = style.buildSection(style.pickStable(style.load(dir), 'zh', 4, { now, bucketMs, scopeKey }), '', 650)

    pool = style.addSample(pool, { user: 'disk-cold-2', reply: 'disk-cold-reply-2', lang: 'zh', at: now + 2 }).pool
    style.save(dir, pool)
    const afterAppend = style.buildSection(style.pickStable(style.load(dir), 'zh', 4, { now: now + 3, bucketMs, scopeKey }), '', 650)
    assert.equal(afterAppend, before, 'ordinary addSample/save/load keeps the same bucket anchor')

    const replacement = [{ user: 'disk-replaced', reply: 'disk-replaced-reply', lang: 'zh', at: now + 4 }]
    fs.writeFileSync(style.fileFor(dir), replacement.map((x) => JSON.stringify(x)).join('\n') + '\n', 'utf8')
    const afterReplace = style.buildSection(style.pickStable(style.load(dir), 'zh', 4, { now: now + 5, bucketMs, scopeKey }), '', 650)
    assert.notEqual(afterReplace, before, 'a complete workspace file replacement re-anchors')
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
