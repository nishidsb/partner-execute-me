'use strict'
/**
 * H1.4 temporal confidence over stable explicit impressions.
 * Freshness is a read-only projection of host-granted observedAt against the
 * build clock: 30-day half-open window, stale auxiliary rows, monotonic decay,
 * recovery only through new fresh explicit sources and the real production
 * relationMemory -> lifeBlocksNow -> Session.send path.
 */
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')
const vm = require('node:vm')
const crypto = require('node:crypto')
const { pathToFileURL } = require('node:url')
const { createRequire } = require('node:module')

const APP = path.resolve(__dirname, '..')
let userData = os.tmpdir()
const electronPath = require.resolve('electron')
require.cache[electronPath] = { id: electronPath, filename: electronPath, loaded: true, exports: { app: { getPath: () => userData } } }
const character = require('../src/main/companion/character')
const memory = require('../src/main/companion/memory')
const profile = require('../src/main/profile')
const relation = require('../src/main/companion/relationMemory')
const source = require('../src/main/profile/impressionSource')
const originalBase = character.base
const imp = (p) => import(pathToFileURL(path.resolve(APP, 'src/assistant/core', p)).href)
const companionRequire = createRequire(path.join(APP, 'src/main/companion/index.js'))
const sha = (value) => crypto.createHash('sha256').update(String(value)).digest('hex')
const TTL = 6 * 60 * 60 * 1000
const DAY = 24 * 60 * 60 * 1000
const W = 30 * DAY
const rawOf = (file) => { try { return fs.readFileSync(file, 'utf8') } catch { return null } }
const hostText = fs.readFileSync(path.join(APP, 'src/main/systemBridge.js'), 'utf8')
const hostImpressionSource = hostText.slice(hostText.indexOf('async function pcImpression ('), hostText.indexOf('\nasync function openApp'))
assert.ok(hostImpressionSource.includes('async function pcImpression ('), 'production pcImpression extracted')

function world (t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ryza-h14-tc-'))
  const role = 'role-a'
  const ws = path.join(root, 'assistant', 'workspaces', role)
  let currentRole = role, currentWs = ws
  userData = root
  character.base = () => path.join(root, 'companion')
  const w = {
    root, role, ws,
    file: path.join(ws, 'pc', 'impression.md'),
    ledger: path.join(root, 'companion', role, 'memory.json'),
    userData: root,
    current: () => currentRole === role && currentWs === ws,
    switchRole: (id) => { currentRole = id },
    switchWorkspace: (v) => { currentWs = v },
    read: () => rawOf(path.join(ws, 'pc', 'impression.md')),
    prov: (turnText, observedAt = Date.now(), roleId = role) => ({ v: 1, roleId, turnText, turnSha256: sha(turnText), observedAt }),
    apply: (entry, opts = {}) => {
      const provenance = opts.provenance !== undefined ? opts.provenance
        : (opts.turnText !== undefined ? w.prov(opts.turnText, opts.observedAt === undefined ? Date.now() : opts.observedAt, opts.provenanceRole || role) : null)
      return profile.applyImpression(ws, entry, { roleId: role, memory, isCurrent: opts.isCurrent || w.current, provenance, now: opts.now })
    },
    explicit: (note, opts = {}) => {
      const turnText = opts.turnText || ('合成明确原话：' + note)
      const quote = opts.quote === undefined ? note : opts.quote
      return w.apply({ ...(opts.extra || {}), note, kind: 'explicit', quote }, { ...opts, turnText })
    },
    inferred: (note, opts = {}) => w.apply({ ...(opts.extra || {}), note, ...(opts.kind === undefined ? {} : { kind: opts.kind, quote: opts.quote }) }, { ...opts, turnText: opts.turnText, observedAt: opts.observedAt })
  }
  const context = {
    currentWs: () => currentWs, log() {},
    require: (name) => name === './profile' ? profile : name === './companion/memory' ? memory
      : name === './companion/character' ? { get: () => ({ id: currentRole }) }
      : name === './assistant' ? { commitWorkspace() {} } : (() => { throw Error(name) })()
  }
  w.host = vm.runInNewContext('(' + hostImpressionSource + ')', context)
  t.after(() => { character.base = originalBase; fs.rmSync(root, { recursive: true, force: true }) })
  return w
}

function buildV1 (w, entries, roleId = w.role, workspace = w.ws) {
  const binding = source.scope(roleId, workspace)
  const items = entries.map((e, i) => ({ date: e.date || '2026-12-01', text: e.text,
    source: { schema: 1, id: e.id || ('legacy-source-' + String(i + 1).padStart(8, '0')), version: 1, ...binding, textSha256: sha(e.text) } }))
  const meta = { schema: 1, ...binding, revision: 1, operationId: 'legacy-operation-1', sources: items.map(i => i.source) }
  return ['# 她记下的他（她自己的观察，不是数据）', '', source.MARK_V1 + Buffer.from(JSON.stringify(meta)).toString('base64url') + ' -->', '',
    ...items.map(i => '- [' + i.date + '] ' + i.text)].join('\n') + '\n'
}

function decodeMeta (raw) {
  const line = raw.split(/\r?\n/).find((l) => l.trim().startsWith('<!-- ryza-impression-v2:'))
  assert.ok(line, 'v2 metadata marker present')
  return JSON.parse(Buffer.from(line.trim().slice('<!-- ryza-impression-v2:'.length, -4), 'base64url').toString('utf8'))
}
function encodeMeta (meta) { return '<!-- ryza-impression-v2:' + Buffer.from(JSON.stringify(meta)).toString('base64url') + ' -->' }
function replaceMeta (w, mutate) {
  const raw = w.read()
  const meta = decodeMeta(raw)
  mutate(meta)
  const next = raw.split(/\r?\n/).map((l) => l.trim().startsWith('<!-- ryza-impression-v2:') ? encodeMeta(meta) : l).join('\n')
  fs.writeFileSync(w.file, next, 'utf8')
}
function snapshotTree (root) {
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

// Production companion lifeBlocksNow callback executed verbatim; optional fake
// clock only controls Date.now() inside that callback for deterministic tests.
function productionHost (w, clock) {
  const SandboxDate = clock
    ? class FakeDate extends Date {
        constructor (...args) { if (args.length === 0) super(clock.now); else super(...args) }
        static now () { return clock.now }
      }
    : Date
  const cards = [{ id: w.role, createdAt: Date.now() - 29 * DAY }]
  const workspaces = { [w.role]: w.ws }
  const sandbox = {
    Date: SandboxDate,
    character: { get: () => cards[0], list: () => cards },
    dailyState: companionRequire('./daily-state'),
    sleepPolicy: companionRequire('./sleepPolicy'),
    goalsMod: companionRequire('./goals'),
    userEvents: companionRequire('./userEvents'),
    selfMod: companionRequire('./self'),
    curWsDir: w.ws,
    nudgeRec: null,
    inner: { recentVoices: () => [], observesToday: () => [] },
    cfg: () => ({ styleOn: false, desktopAwarenessOn: false, watchEnabled: false, replyLang: 'auto' }),
    styleMod: companionRequire('./style'),
    evoCorrections: () => '',
    log: () => {},
    sleepQuietNow: () => false,
    getRoleAway: () => ({ status: () => ({ active: false }), resumeEvent: () => null, planNow: () => null }),
    getDesktopAwareness: () => ({ onUserText: () => {}, block: () => '' }),
    require: (id) => id === '../assistant'
      ? { workspaceDirFor: (role) => workspaces[role] || '' }
      : companionRequire(id)
  }
  const src = fs.readFileSync(path.join(APP, 'src/main/companion/index.js'), 'utf8')
  const helperStart = src.indexOf('function lifeScopeFor (')
  const helperEnd = src.indexOf('\nfunction goalAdd', helperStart)
  const callbackStart = src.indexOf('function lifeBlocksNow (')
  const callbackEnd = src.indexOf('\nfunction attachLifeBlocks', callbackStart)
  assert.ok(helperStart >= 0 && helperEnd > helperStart && callbackStart >= 0 && callbackEnd > callbackStart)
  vm.createContext(sandbox)
  vm.runInContext(src.slice(helperStart, helperEnd) + '\n' + src.slice(callbackStart, callbackEnd) +
    '\nthis.life = lifeBlocksNow; this.goals = getGoals;', sandbox)
  return { life: (...args) => sandbox.life(...args) }
}

test('finite window: 30 days, half-open boundary, future/malformed conservative, missing-observedAt fixture compatible', () => {
  assert.equal(relation.FRESH_WINDOW_MS, W)
  assert.equal(W, 2592000000)
  const now = 1800000000000
  const row = (over = {}) => ({ date: '2026-11-01', text: '他特别喜欢喝咖啡', id: 'row-' + Math.random(), kind: 'explicit', ...over })
  const one = (it) => relation.clusterGroups([it], now)[0]
  const at = (age) => one(row({ observedAt: now - age }))
  assert.equal(at(0).state, 'tentative'); assert.equal(at(0).rows[0].stale, false)
  assert.equal(at(W - 1).state, 'tentative'); assert.equal(at(W - 1).rows[0].stale, false)
  assert.equal(at(W).state, 'stale'); assert.equal(at(W).rows[0].stale, true)
  assert.equal(at(W + 1).state, 'stale')
  assert.equal(one(row({ observedAt: now + 1 })).state, 'stale', 'future observedAt never enters stable')
  for (const bad of [Infinity, -Infinity, NaN, '1800000000000', null, {}]) {
    const theme = one(row({ observedAt: bad }))
    assert.equal(theme.state, 'stale', String(bad) + ' is conservative')
    assert.equal(theme.rows[0].stale, true)
  }
  const legacyFixture = one(row())
  assert.equal(legacyFixture.state, 'tentative')
  assert.equal(legacyFixture.rows[0].stale, false)
})

test('real applyImpression/provenance fixes observedAt: fresh at boundary-1ms, stale at boundary, monotonic with time', (t) => {
  const w = world(t)
  const obs = 1800000000000
  const note = '他特别喜欢吃辣'
  const r = w.explicit(note, { observedAt: obs, now: obs })
  assert.equal(r.ok, true); assert.equal(r.grantedKind, 'explicit'); assert.equal(r.downgraded, false)
  const doc = source.document(w.read(), source.scope(w.role, w.ws))
  assert.equal(doc.items[0].source.evidence.observedAt, obs)
  assert.equal(doc.items[0].source.evidence.kind, 'explicit')
  const rawAfterWrite = w.read()

  const states = []
  for (const now of [obs, obs + 1, obs + W - 1, obs + W, obs + W + 1, obs + 2 * W, obs + 10 * W]) {
    const out = relation.build({ wsDir: w.ws, roleId: w.role, userText: '川菜好吃吗？', memory, now })
    assert.equal(out.themes.length, 1)
    const theme = out.themes[0]
    states.push(theme.state)
    assert.equal(theme.rows[0].stale, now - obs >= W)
    if (now - obs < W) {
      assert.equal(theme.state, 'tentative'); assert.equal(theme.rows[0].stale, false)
      assert.ok(out.block.includes('[仅一次·别当定论]'))
      assert.ok(!out.block.includes('[待复验·有限参考]'))
    } else {
      assert.equal(theme.state, 'stale'); assert.equal(theme.rows[0].stale, true)
      assert.ok(out.block.includes('[待复验·有限参考]'))
      assert.ok(!out.block.includes('[仅一次·别当定论]') && !out.block.includes('[已形成'))
      assert.ok(out.hint.includes('待复验') && out.hint.includes('有限参考'), out.hint)
      assert.ok(!out.hint.includes('已经形成') && !out.hint.includes('先别当定论'))
      assert.ok(out.hint.length <= relation.HINT_LIMIT)
    }
    assert.ok(out.block.length <= relation.BLOCK_LIMIT)
  }
  assert.deepEqual(states, ['tentative', 'tentative', 'tentative', 'stale', 'stale', 'stale', 'stale'], 'time only downgrades, never re-freshens')
  assert.equal(w.read(), rawAfterWrite, 'reads never rewrite source/evidence or mint a refresh timestamp')
})

test('fresh pair forms then decays monotonically: one stale member leaves a tentative fresh primary with stale aux', (t) => {
  const w = world(t)
  const obs = 1800000000000
  const a = '他特别喜欢吃辣'
  const b = '他爱吃辣，也愿意尝试不同川菜'
  assert.equal(w.explicit(a, { observedAt: obs, now: obs }).ok, true)
  assert.equal(w.explicit(b, { observedAt: obs + 1000, now: obs + 1000 }).ok, true)
  const formed = relation.build({ wsDir: w.ws, roleId: w.role, userText: '周末吃川菜？', memory, now: obs + W - 1 })
  let theme = formed.themes.find(x => x.conceptIds.includes('spicy_food'))
  assert.equal(theme.state, 'formed'); assert.equal(theme.count, 2); assert.equal(theme.distinct, 2)
  assert.ok(theme.rows.every(r => r.kind === 'explicit' && r.stale === false))
  assert.ok(formed.block.includes('[已形成·2次]')); assert.ok(formed.hint.includes('已经形成'))

  // At exactly obs+W the first row is stale, the second is still fresh.
  const partial = relation.build({ wsDir: w.ws, roleId: w.role, userText: '周末吃川菜？', memory, now: obs + W })
  theme = partial.themes.find(x => x.conceptIds.includes('spicy_food'))
  assert.equal(theme.state, 'tentative'); assert.equal(theme.count, 1); assert.equal(theme.distinct, 1)
  assert.equal(theme.counts.explicit, 1); assert.equal(theme.staleCount, 1)
  assert.equal(theme.polarity, 1); assert.equal(theme.uncertain, false)
  const staleRow = theme.rows.find(r => r.text === a); const freshRow = theme.rows.find(r => r.text === b)
  assert.equal(staleRow.stale, true); assert.equal(freshRow.stale, false)
  assert.ok(partial.block.includes('[仅一次·别当定论]') && partial.block.includes(b))
  assert.ok(partial.block.includes('[待复验·有限参考]') && partial.block.includes(a))
  assert.ok(!partial.block.includes('[已形成')); assert.ok(!partial.hint.includes('已经形成'))

  const allStale = relation.build({ wsDir: w.ws, roleId: w.role, userText: '周末吃川菜？', memory, now: obs + 1000 + W })
  theme = allStale.themes.find(x => x.conceptIds.includes('spicy_food'))
  assert.equal(theme.state, 'stale'); assert.equal(theme.count, 2); assert.equal(theme.distinct, 2)
  assert.equal(theme.counts.explicit, 0); assert.equal(theme.staleCount, 2)
  assert.equal(theme.polarity, 1)
  assert.ok(theme.rows.every(r => r.stale === true && r.kind === 'explicit'))
  assert.ok(allStale.block.includes('[待复验·有限参考]') && !allStale.block.includes('[已形成'))
  assert.ok(allStale.hint.includes('待复验') && !allStale.hint.includes('已经形成'))
})

test('mixed fresh+stale: stable block/count/reminders use fresh only; new fresh explicit sources recover in two steps; same-text resend never refreshes', (t) => {
  const w = world(t)
  const obs = 1800000000000
  const oldA = '他特别喜欢吃辣'
  const oldB = '他爱吃辣，也愿意尝试不同川菜'
  assert.equal(w.explicit(oldA, { observedAt: obs, now: obs }).ok, true)
  assert.equal(w.explicit(oldB, { observedAt: obs, now: obs }).ok, true)
  const staleOnly = relation.build({ wsDir: w.ws, roleId: w.role, userText: '周末吃川菜？', memory, now: obs + W })
  let theme = staleOnly.themes.find(x => x.conceptIds.includes('spicy_food'))
  assert.equal(theme.state, 'stale'); assert.equal(theme.count, 2); assert.equal(theme.staleCount, 2)
  assert.ok(staleOnly.block.includes('[待复验·有限参考]') && !staleOnly.block.includes('[已形成'))
  assert.ok(staleOnly.hint.includes('待复验') && !staleOnly.hint.includes('已经形成'))

  const freshAt = obs + W + DAY
  const newA = '他无辣不欢，特别爱吃麻辣火锅'
  const newB = '他喜欢吃辣，每次都会点麻辣火锅'
  const added = w.explicit(newA, { observedAt: freshAt, now: freshAt })
  assert.equal(added.ok, true); assert.equal(added.added, true)
  const oneFresh = relation.build({ wsDir: w.ws, roleId: w.role, userText: '周末吃川菜？', memory, now: freshAt + 1 })
  theme = oneFresh.themes.find(x => x.conceptIds.includes('spicy_food'))
  assert.equal(oneFresh.count, 3, 'top-level count stays the valid row total')
  assert.equal(theme.state, 'tentative'); assert.equal(theme.count, 1); assert.equal(theme.distinct, 1)
  assert.equal(theme.counts.explicit, 1); assert.equal(theme.staleCount, 2)
  assert.ok(theme.rows.filter(r => r.stale === true).map(r => r.text).sort().join('|') === [oldA, oldB].sort().join('|'))
  assert.ok(oneFresh.block.includes('[仅一次·别当定论]') && oneFresh.block.includes(newA))
  assert.ok(oneFresh.block.includes('[待复验·有限参考]') && oneFresh.block.includes(oldA) && oneFresh.block.includes(oldB))
  assert.ok(!oneFresh.block.includes('[已形成')); assert.ok(!oneFresh.hint.includes('已经形成'))
  assert.ok(!oneFresh.hint.includes('待复验'), 'tentative fresh primary keeps its own reminder')

  assert.equal(w.explicit(newB, { observedAt: freshAt + 2, now: freshAt + 2 }).ok, true)
  const twoFresh = relation.build({ wsDir: w.ws, roleId: w.role, userText: '周末吃川菜？', memory, now: freshAt + 3 })
  theme = twoFresh.themes.find(x => x.conceptIds.includes('spicy_food'))
  assert.equal(twoFresh.count, 4)
  assert.equal(theme.state, 'formed'); assert.equal(theme.count, 2); assert.equal(theme.distinct, 2)
  assert.equal(theme.counts.explicit, 2); assert.equal(theme.staleCount, 2)
  const formedLine = twoFresh.block.split('\n').find(l => l.startsWith('- [已形成')) || ''
  assert.ok(formedLine.includes('[已形成·2次]') && formedLine.includes(newA) && formedLine.includes(newB) && !formedLine.includes(oldA))
  const staleAux = twoFresh.block.split('\n').find(l => l.includes('[待复验·有限参考]')) || ''
  assert.ok(staleAux.includes(oldA) && staleAux.includes(oldB) && !staleAux.includes(newA))
  assert.ok(twoFresh.hint.includes('已经形成'))

  const rawBeforeResend = w.read()
  const resend = w.explicit(oldA, { observedAt: freshAt + 10, now: freshAt + 10, turnText: '合成明确原话：' + oldA })
  assert.equal(resend.ok, true); assert.equal(resend.added, false, 'same text never mints a second source or refreshes the old one')
  assert.equal(w.read(), rawBeforeResend)
  const afterResend = source.document(w.read(), source.scope(w.role, w.ws))
  assert.equal(afterResend.items.length, 4)
  assert.equal(afterResend.items.find(i => i.text === oldA).source.evidence.observedAt, obs)
  const stillOld = relation.build({ wsDir: w.ws, roleId: w.role, userText: '周末吃川菜？', memory, now: freshAt + 20 })
  const oldRow = stillOld.themes.find(x => x.conceptIds.includes('spicy_food')).rows.find(r => r.text === oldA)
  assert.equal(oldRow.stale, true, 'the old stale row never auto-refreshes or upgrades')
  assert.equal(stillOld.themes.find(x => x.conceptIds.includes('spicy_food')).count, 2)
})

test('stale positive never creates stable conflict with fresh negative; stale correction cannot supersede fresh positive', (t) => {
  const w = world(t)
  const obs = 1800000000000
  const freshAt = obs + W + DAY
  assert.equal(w.explicit('他特别喜欢喝咖啡', { observedAt: obs, now: obs }).ok, true)
  assert.equal(w.explicit('他讨厌喝咖啡', { observedAt: freshAt, now: freshAt }).ok, true)
  const out = relation.build({ wsDir: w.ws, roleId: w.role, userText: '来杯咖啡吗？', memory, now: freshAt + 1 })
  const theme = out.themes.find(x => x.conceptIds.includes('coffee'))
  assert.equal(theme.state, 'tentative'); assert.equal(theme.count, 1); assert.equal(theme.staleCount, 1)
  assert.equal(theme.polarity, -1); assert.equal(theme.uncertain, false)
  assert.ok(theme.rows.find(r => r.polarity > 0).stale === true)
  assert.ok(!out.block.includes('[待确认·相反]') && out.block.includes('[仅一次·别当定论]'))
  assert.ok(out.block.includes('[待复验·有限参考]') && !out.hint.includes('相反说法'))

  // Direct in-memory fixture isolates the supersede rule from archive order.
  const now = 1800000000000
  const freshPositive = { date: '2026-02-01', text: '他喜欢喝咖啡', id: 'fresh-positive-0001', kind: 'explicit', observedAt: now }
  const staleCorrection = { date: '2026-01-01', text: '他以前喜欢喝咖啡，现在不喜欢了', id: 'stale-correction-001', kind: 'explicit', observedAt: now - W }
  const coffee = relation.clusterGroups([freshPositive, staleCorrection], now).find(x => x.conceptIds.includes('coffee'))
  assert.ok(coffee)
  assert.equal(coffee.state, 'tentative'); assert.equal(coffee.polarity, 1); assert.equal(coffee.count, 1)
  assert.equal(coffee.rows.find(r => r.text === staleCorrection.text).stale, true)
  assert.equal(coffee.rows.find(r => r.text === staleCorrection.text).superseded, false)
  assert.equal(coffee.rows.find(r => r.text === freshPositive.text).superseded, false)
})

test('new evidence correction: fresh verified replacement retires the old note; one fresh replacement remains tentative', (t) => {
  const w = world(t)
  const obs = 1800000000000
  const old = '他喜欢喝咖啡'
  assert.equal(w.explicit(old, { observedAt: obs, now: obs }).ok, true)
  const freshAt = obs + W + DAY
  const newNote = '他现在不喜欢喝咖啡了'
  const turnText = '我现在不喜欢喝咖啡了。'
  const corrected = w.apply({ remove: old, note: newNote, kind: 'explicit', quote: '现在不喜欢喝咖啡了' }, { turnText, observedAt: freshAt, now: freshAt })
  assert.equal(corrected.ok, true); assert.equal(corrected.grantedKind, 'explicit'); assert.equal(corrected.downgraded, false)
  assert.equal(corrected.removed, 1); assert.equal(corrected.added, true)
  const doc = source.document(w.read(), source.scope(w.role, w.ws))
  assert.deepEqual(doc.items.map(i => i.text), [newNote])
  assert.equal(doc.items[0].source.evidence.observedAt, freshAt)
  assert.ok(!w.read().includes(old))
  const out = relation.build({ wsDir: w.ws, roleId: w.role, userText: '喝咖啡吗？', memory, now: freshAt + 1 })
  const theme = out.themes.find(x => x.conceptIds.includes('coffee'))
  assert.equal(theme.state, 'tentative'); assert.equal(theme.count, 1); assert.equal(theme.polarity, -1); assert.equal(theme.staleCount, 0)
  assert.ok(out.block.includes('[仅一次·别当定论]') && out.block.includes(newNote) && !out.block.includes(old))
  assert.ok(!out.block.includes('[待复验·有限参考]') && !out.block.includes('[已形成'))
})

test('future-dated persisted explicit stays stale; corrupted observedAt metadata yields conservative empty projection', (t) => {
  const w = world(t)
  const realNow = Date.now()
  const future = realNow + W + DAY
  const r = w.explicit('他特别喜欢喝咖啡', { observedAt: future, now: realNow })
  assert.equal(r.ok, true); assert.equal(r.grantedKind, 'explicit')
  assert.equal(source.document(w.read(), source.scope(w.role, w.ws)).items[0].source.evidence.observedAt, future)
  const out = relation.build({ wsDir: w.ws, roleId: w.role, userText: '来杯咖啡吗？', memory, now: realNow })
  assert.equal(out.themes.length, 1)
  assert.equal(out.themes[0].state, 'stale'); assert.equal(out.themes[0].rows[0].stale, true)
  assert.ok(out.block.includes('[待复验·有限参考]') && !out.block.includes('[已形成'))
  assert.ok(out.hint.includes('待复验') && !out.hint.includes('已经形成'))

  const w2 = world(t)
  assert.equal(w2.explicit('他特别喜欢喝咖啡', { observedAt: realNow, now: realNow }).ok, true)
  const good = w2.read()
  const cases = {
    'observedAt-zero': (m) => { m.sources[0].evidence.observedAt = 0 },
    'observedAt-string': (m) => { m.sources[0].evidence.observedAt = '9999999999999' },
    'observedAt-missing': (m) => { delete m.sources[0].evidence.observedAt },
    'observedAt-null': (m) => { m.sources[0].evidence.observedAt = null }
  }
  for (const [name, mutate] of Object.entries(cases)) {
    fs.writeFileSync(w2.file, good, 'utf8'); replaceMeta(w2, mutate)
    const raw = w2.read()
    const broken = relation.build({ wsDir: w2.ws, roleId: w2.role, userText: '咖啡？', memory, now: realNow })
    assert.equal(broken.count, 0, name + ' yields empty projection')
    assert.equal(broken.block, '', name + ' block empty'); assert.equal(broken.hint, '', name + ' hint empty')
    assert.equal(w2.read(), raw, name + ' corruption stays read-only')
  }
})

test('active temporary overrides stale only in the reminder; expiry restores stale without reviving temporary', (t) => {
  const w = world(t)
  const obs = 1800000000000
  assert.equal(w.explicit('他特别喜欢喝咖啡', { observedAt: obs, now: obs }).ok, true)
  const tempAt = obs + W + DAY
  const tempNote = '他此刻突然很想喝咖啡'
  const temp = w.apply({ note: tempNote, kind: 'temporary', quote: '突然很想喝咖啡' }, { turnText: '我现在突然很想喝咖啡。', observedAt: tempAt, now: tempAt })
  assert.equal(temp.grantedKind, 'temporary'); assert.equal(temp.downgraded, false)
  const active = relation.build({ wsDir: w.ws, roleId: w.role, userText: '想喝咖啡吗？', memory, now: tempAt + TTL - 1 })
  const theme = active.themes.find(x => x.conceptIds.includes('coffee'))
  assert.equal(theme.state, 'stale', 'projection/primary remains stale, temporary is auxiliary')
  assert.equal(theme.count, 1); assert.equal(theme.staleCount, 1)
  assert.equal(theme.counts.explicit, 0); assert.equal(theme.counts.temporary, 1)
  assert.ok(active.block.includes('- [待复验·有限参考] 他特别喜欢喝咖啡'))
  assert.ok(active.block.includes('[短期状态·别当长期]') && active.block.includes(tempNote))
  assert.ok(active.block.includes('有效至') && active.block.includes('临时'))
  assert.ok(!active.block.includes('[已形成') && !active.block.includes('[仅一次'))
  assert.ok(active.hint.includes('短期状态') && active.hint.includes('别当成长期'), active.hint)
  assert.ok(!active.hint.includes('已经形成') && !active.hint.includes('待复验'), 'effective reminder state is temporary')

  const expired = relation.build({ wsDir: w.ws, roleId: w.role, userText: '想喝咖啡吗？', memory, now: tempAt + TTL })
  const after = expired.themes.find(x => x.conceptIds.includes('coffee'))
  assert.equal(after.state, 'stale'); assert.equal(after.counts.temporary, 0); assert.equal(after.staleCount, 1)
  assert.ok(!expired.block.includes('[短期状态·别当长期]') && !expired.block.includes(tempNote))
  assert.ok(expired.block.includes('[待复验·有限参考]'))
  assert.ok(expired.hint.includes('待复验') && expired.hint.includes('有限参考'), expired.hint)
  assert.ok(!expired.hint.includes('短期状态'), 'expired temporary does not override stale')
  assert.ok(w.read().includes(tempNote), 'expired temporary source stays auditable in archive')
})

test('reminder precedence: current>conflict>temporary>formed>tentative>stale>speculative>legacy, max 2 and HINT_LIMIT', (t) => {
  const w = world(t)
  const now = 1800000000000
  const fresh = { observedAt: now, now }
  // current
  assert.equal(w.explicit('他喜欢喝咖啡', { observedAt: now - 1, now }).ok, true)
  assert.equal(w.explicit('他以前喜欢喝咖啡，现在不喜欢了', fresh).ok, true)
  // conflict
  assert.equal(w.explicit('他特别喜欢听音乐', fresh).ok, true)
  assert.equal(w.explicit('他很讨厌听音乐', fresh).ok, true)
  // temporary
  assert.equal(w.apply({ note: '他此刻突然很想吃甜食', kind: 'temporary', quote: '突然很想吃甜食' }, { turnText: '我现在突然很想吃甜食。', observedAt: now, now }).grantedKind, 'temporary')
  // formed
  assert.equal(w.explicit('他特别喜欢吃辣', fresh).ok, true)
  assert.equal(w.explicit('他无辣不欢，特别爱吃麻辣火锅', fresh).ok, true)
  // tentative
  assert.equal(w.explicit('他喜欢读唐诗', fresh).ok, true)
  // stale (exactly on the boundary)
  assert.equal(w.explicit('他特别喜欢健身', { observedAt: now - W, now }).ok, true)
  // speculative
  assert.equal(w.inferred('他可能喜欢养小猫', { now }).ok, true)
  // legacy: write then turn that source into a schema1 legacy source inside v2 container
  assert.equal(w.explicit('他喜欢喝铁观音', { observedAt: now, now }).ok, true)
  replaceMeta(w, (m) => {
    const i = m.sources.findIndex((s, idx) => s && m.sources[idx] && w.read().includes('铁观音') && s.textSha256 === sha('他喜欢喝铁观音'))
    assert.ok(i >= 0)
    const s = m.sources[i]
    m.sources[i] = { schema: 1, id: s.id, version: 1, roleId: s.roleId, workspace: s.workspace, textSha256: s.textSha256 }
  })

  const all = relation.build({ wsDir: w.ws, roleId: w.role, userText: '咖啡、音乐、甜食、辣味、读书、运动、小猫、茶，你怎么看？', memory, now })
  const byId = Object.fromEntries(all.themes.map(x => [x.conceptIds[0], x]))
  assert.equal(byId.coffee.state, 'current')
  assert.equal(byId.music.state, 'conflict')
  assert.equal(byId.sweets.state, 'temporary')
  assert.equal(byId.spicy_food.state, 'formed')
  assert.equal(byId.reading.state, 'tentative')
  assert.equal(byId.exercise.state, 'stale')
  assert.equal(byId.pets.state, 'speculative')
  assert.equal(byId.tea.state, 'legacy')
  assert.equal(all.themes.length, 8)
  assert.ok(all.block.length <= relation.BLOCK_LIMIT && all.hint.length <= relation.HINT_LIMIT)
  const parts = (hint) => hint.replace(/^【印象提醒】/, '').replace(/。$/, '').split('；')
  const top = parts(all.hint)
  assert.equal(top.length, 2, 'at most two reminders')
  assert.ok(top[0].includes('已明确改口') && top[1].startsWith('关于这条他给过相反说法'), all.hint)
  const expectFirst = (q, phrase) => {
    const out = relation.build({ wsDir: w.ws, roleId: w.role, userText: q, memory, now })
    const ps = parts(out.hint)
    assert.ok(ps.length >= 1 && ps.length <= 2 && out.hint.length <= relation.HINT_LIMIT, out.hint)
    assert.ok(ps[0].includes(phrase), q + ' expected ' + JSON.stringify(phrase) + ' => ' + out.hint)
    return ps
  }
  expectFirst('甜食和辣味？', '短期状态')
  const f = expectFirst('辣味和读书？', '已经形成的观察')
  assert.ok(f.length === 2 && f[1].includes('一次观察'), JSON.stringify(f))
  const ts = expectFirst('读书和运动？', '一次观察')
  assert.ok(ts.length === 2 && ts[1].includes('待复验'), JSON.stringify(ts))
  const ss = expectFirst('运动和养小猫？', '待复验')
  assert.ok(ss.length === 2 && ss[1].includes('只是一次观察') === false && ss[1].includes('推测'), JSON.stringify(ss))
  const sl = expectFirst('养小猫和铁观音？', '推测')
  assert.ok(sl.length === 2 && sl[1].includes('旧档案'), JSON.stringify(sl))
})

test('role/workspace isolation and v1 legacy semantics stay intact across time', (t) => {
  const w = world(t)
  const obs = 1800000000000
  assert.equal(w.explicit('他特别喜欢喝咖啡', { observedAt: obs, now: obs }).ok, true)
  const staleNow = obs + W
  assert.equal(relation.build({ wsDir: w.ws, roleId: 'role-b', userText: '咖啡？', memory, now: staleNow }).count, 0, 'other role cannot read stale explicit')
  assert.equal(relation.build({ wsDir: path.join(w.root, 'assistant', 'workspaces', 'role-b'), roleId: w.role, userText: '咖啡？', memory, now: staleNow }).count, 0, 'other workspace cannot read stale explicit')
  assert.equal(relation.build({ wsDir: w.ws, roleId: w.role, userText: '咖啡？', memory, now: staleNow }).themes[0].state, 'stale')

  const v = world(t)
  fs.mkdirSync(path.dirname(v.file), { recursive: true })
  const legacyText = '他喜欢喝手冲咖啡'
  fs.writeFileSync(v.file, buildV1(v, [{ date: '2025-01-01', text: legacyText }]), 'utf8')
  const rawV1 = v.read()
  for (const now of [obs, obs + 10 * 365 * DAY]) {
    const legacy = relation.build({ wsDir: v.ws, roleId: v.role, userText: '来杯手冲咖啡吗？', memory, now })
    assert.equal(legacy.themes[0].state, 'legacy'); assert.equal(legacy.themes[0].count, 1)
    assert.equal(legacy.themes[0].rows[0].kind, 'legacy')
    assert.ok(!Object.prototype.hasOwnProperty.call(legacy.themes[0].rows[0], 'stale'), 'legacy is not reclassified as stale explicit')
    assert.ok(legacy.block.includes('[旧记录·未核实]') && !legacy.block.includes('[待复验·有限参考]'))
    assert.ok(!legacy.block.includes('[已形成') && legacy.hint.includes('旧档案'))
    assert.equal(v.read(), rawV1)
  }
  // New fresh explicit alongside v1 legacy: only fresh explicit is stable; legacy stays legacy when aged.
  assert.equal(v.explicit('他每天早上都要喝拿铁', { observedAt: obs, now: obs }).ok, true)
  const mixed = relation.build({ wsDir: v.ws, roleId: v.role, userText: '来杯咖啡吗？', memory, now: obs + 1 })
  const ct = mixed.themes.find(x => x.conceptIds.includes('coffee'))
  assert.equal(ct.state, 'tentative'); assert.equal(ct.count, 1); assert.equal(ct.counts.explicit, 1); assert.equal(ct.counts.legacy, 1)
  assert.ok(mixed.block.includes('[仅一次·别当定论]') && mixed.block.includes('[旧记录·未核实]'))
  const aged = relation.build({ wsDir: v.ws, roleId: v.role, userText: '来杯咖啡吗？', memory, now: obs + W })
  const agedCt = aged.themes.find(x => x.conceptIds.includes('coffee'))
  assert.equal(agedCt.state, 'stale'); assert.equal(agedCt.staleCount, 1); assert.equal(agedCt.counts.legacy, 1)
  assert.ok(aged.block.includes('[待复验·有限参考]') && aged.block.includes('[旧记录·未核实]'))
  assert.equal(agedCt.rows.find(r => r.kind === 'legacy').stale, undefined)
})

test('read-only projection: no file writes or ledger changes across fresh, boundary, stale and temporary-expiry reads', (t) => {
  const w = world(t)
  const obs = 1800000000000
  assert.equal(w.explicit('他特别喜欢吃辣', { observedAt: obs, now: obs }).ok, true)
  assert.equal(w.explicit('他爱吃辣，也愿意尝试不同川菜', { observedAt: obs + 1000, now: obs + 1000 }).ok, true)
  assert.equal(w.inferred('他也许喜欢甜食', { now: obs }).ok, true)
  assert.equal(w.apply({ note: '他今天有点累', kind: 'temporary', quote: '今天有点累' }, { turnText: '我今天有点累。', observedAt: obs, now: obs }).grantedKind, 'temporary')
  const before = snapshotTree(w.root)
  for (const now of [obs, obs + 1000, obs + W - 1, obs + W, obs + 1000 + W, obs + TTL + 1, obs + 60 * DAY]) {
    const out = relation.build({ wsDir: w.ws, roleId: w.role, userText: '周末聊聊天：吃辣、甜食还是听听音乐？', memory, now })
    assert.ok(out.block.length <= relation.BLOCK_LIMIT && out.hint.length <= relation.HINT_LIMIT)
    assert.ok(out.themes.length <= 8)
  }
  const after = snapshotTree(w.root)
  assert.deepEqual(after, before, 'no file created, rewritten, touched or retired by freshness reads')
})

test('bounded cost: archive/40-item cap, 8 themes, block/hint caps and repeated deterministic builds stay bounded', (t) => {
  const w = world(t)
  const base = 1800000000000
  const templates = [
    '第{n}次听说他特别喜欢吃辣', '第{n}次听说他特别喜欢喝咖啡', '第{n}次听说他特别喜欢听音乐',
    '第{n}次听说他特别喜欢小猫', '第{n}次听说他特别喜欢读唐诗', '第{n}次听说他特别喜欢健身',
    '第{n}次听说他特别喜欢吃甜食', '第{n}次听说他特别喜欢喝铁观音', '第{n}次听说他特别喜欢向日葵',
    '第{n}次听说他特别喜欢做饭'
  ]
  for (let i = 0; i < 46; i++) {
    const note = templates[i % templates.length].replace('{n}', String(i + 1))
    const r = w.explicit(note, { observedAt: base, now: base + i })
    assert.equal(r.ok, true, note)
  }
  const doc = source.document(w.read(), source.scope(w.role, w.ws))
  assert.ok(doc.items.length <= 40, 'existing storage cap holds')
  const query = '辣味、咖啡、音乐、小猫、唐诗、健身、甜食、铁观音、向日葵、做饭，随便聊聊？'
  const probe = relation.build({ wsDir: w.ws, roleId: w.role, userText: query, memory, now: base + 46 })
  assert.equal(probe.count, doc.items.length)
  assert.ok(probe.count <= 40)
  assert.ok(probe.themes.length > 0 && probe.themes.length <= 8)
  assert.ok(probe.block.length <= relation.BLOCK_LIMIT && probe.hint.length <= relation.HINT_LIMIT)
  for (const theme of probe.themes) {
    assert.ok(theme.rows.length <= 40)
    assert.ok(theme.count <= 40 && theme.staleCount <= 40)
  }
  const started = Date.now()
  const first = probe.block + '\n' + probe.hint + '\n' + JSON.stringify(probe.themes.map(x => [x.state, x.count, x.staleCount]))
  for (let i = 0; i < 120; i++) {
    const now = base + 46 + i * 1000
    const out = relation.build({ wsDir: w.ws, roleId: w.role, userText: query, memory, now })
    assert.ok(out.count <= 40 && out.themes.length <= 8)
    assert.ok(out.block.length <= relation.BLOCK_LIMIT && out.hint.length <= relation.HINT_LIMIT)
    if (i === 0) assert.equal(out.block + '\n' + out.hint + '\n' + JSON.stringify(out.themes.map(x => [x.state, x.count, x.staleCount])), first, 'same clock gives identical projection')
  }
  assert.ok(Date.now() - started < 15000, '120 bounded builds finish well inside the local budget')
})

test('production relationMemory -> lifeBlocksNow -> Session.send actual messages: stale is not current; fresh recovery goes tentative then formed', async (t) => {
  const w = world(t)
  const realNow = Date.now()
  const oldObs = realNow - W - 1000
  const oldA = '他特别喜欢吃辣'
  const oldB = '他爱吃辣，也愿意尝试不同川菜'
  assert.equal(w.explicit(oldA, { observedAt: oldObs, now: oldObs }).ok, true)
  assert.equal(w.explicit(oldB, { observedAt: oldObs, now: oldObs }).ok, true)
  const host = productionHost(w)
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ryza-h14-tc-wire-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const config = await imp('config.js')
  config.initDataDir(dir)
  config.getConfig().provider = { type: 'mock', model: 'mock' }
  config.getConfig().languageGuard = false
  const previousLayout = config.getConfig().promptCacheLayout
  config.getConfig().promptCacheLayout = 'stable-prefix'
  const mod = await imp('core/session.js')
  const profileTool = await imp('tools/profile.js')
  mod.setLifeBlocks(host.life)
  profileTool.setProfileBridge((name, args, ctx) => w.host(args, ctx))
  try {
    const session = new mod.Session({ id: w.role, name: '莱莎', persona: '你是莱莎，记得相处中的观察。', systemPrompt: '', systemReplace: false, worldInfo: [] })
    const requests = []
    const script = []
    session.provider.chat = async (request) => {
      requests.push(structuredClone(request.messages))
      const next = script.shift()
      assert.ok(next, 'provider response was scripted')
      return typeof next === 'function' ? next() : structuredClone(next)
    }
    const sendWithTool = async (userText, args, final) => {
      script.push({ content: '', toolCalls: [{ id: 'call-' + requests.length, name: 'pc_impression', arguments: JSON.stringify(args) }] })
      script.push({ content: final, toolCalls: [] })
      const r = await session.send(userText)
      const tool = (r.toolResults || []).find(x => x.name === 'pc_impression')
      assert.ok(tool, 'pc_impression tool actually executed'); assert.equal(tool.ok, true, JSON.stringify(tool))
      return tool.result
    }
    const sendPlain = async (userText, final) => {
      script.push({ content: final, toolCalls: [] })
      return await session.send(userText)
    }
    // 1) Both archived rows are older than the window: actual request sees only stale limited reference.
    await sendPlain('周末一起吃川菜怎么样？', '那可以找家川菜馆。')
    const systemStale = requests.at(-1)[0].content
    assert.ok(systemStale.includes('【你对他已经形成的印象'))
    assert.ok(systemStale.includes('- [待复验·有限参考]') && systemStale.includes(oldA) && systemStale.includes(oldB))
    assert.ok(!systemStale.includes('[已形成') && !systemStale.includes('[仅一次·别当定论]'))
    assert.ok(!systemStale.includes('[当前·') && !systemStale.includes('[待确认·相反]'))
    const staleHint = (systemStale.match(/【印象提醒】[^\n]*/) || [''])[0]
    assert.ok(staleHint.includes('待复验') && staleHint.includes('有限参考') && !staleHint.includes('已经形成'), staleHint)
    assert.equal(session._lastPromptDigest.layout, 'stable-prefix')

    // 2) Real tool call with exact fresh quote writes a new explicit source; one fresh row is only tentative.
    const r1 = await sendWithTool('跟你确认一下，我确实特别喜欢吃辣，无辣不欢。', { note: '他无辣不欢，特别偏爱麻辣火锅', kind: 'explicit', quote: '确实特别喜欢吃辣，无辣不欢' }, '记下了。')
    assert.equal(r1.grantedKind, 'explicit'); assert.equal(r1.downgraded, false); assert.equal(r1.added, true)
    const written1 = source.document(w.read(), source.scope(w.role, w.ws)).items.at(-1)
    assert.equal(written1.source.evidence.kind, 'explicit')
    assert.ok(written1.source.evidence.observedAt > oldObs + W, 'new source carries the real fresh turn observedAt')
    await sendPlain('那周末吃川菜吗？', '可以呀。')
    const systemOne = requests.at(-1)[0].content
    const oneLine = systemOne.split('\n').find(l => l.startsWith('- [仅一次·别当定论]')) || ''
    assert.ok(oneLine.includes('他无辣不欢，特别偏爱麻辣火锅'), 'one fresh explicit is tentative primary')
    assert.ok(systemOne.includes('[待复验·有限参考]') && systemOne.includes(oldA) && systemOne.includes(oldB), 'old rows remain stale aux')
    assert.ok(!systemOne.includes('[已形成'))
    const oneHint = (systemOne.match(/【印象提醒】[^\n]*/) || [''])[0]
    assert.ok(oneHint.includes('一次观察') && !oneHint.includes('已经形成'), oneHint)

    // 3) Second independent fresh explicit source: formed from the two fresh rows only.
    const r2 = await sendWithTool('还有，他爱吃麻辣火锅，也愿意尝试不同川菜。', { note: '他爱吃麻辣火锅，也愿意尝试不同川菜', kind: 'explicit', quote: '他爱吃麻辣火锅，也愿意尝试不同川菜' }, '好，记着呢。')
    assert.equal(r2.grantedKind, 'explicit'); assert.equal(r2.downgraded, false); assert.equal(r2.added, true)
    await sendPlain('周末一起去吃川菜吧？', '好啊，找家你喜欢的。')
    const systemTwo = requests.at(-1)[0].content
    const formedLine = systemTwo.split('\n').find(l => l.startsWith('- [已形成·2次]')) || ''
    assert.ok(formedLine.includes('他无辣不欢，特别偏爱麻辣火锅') && formedLine.includes('他爱吃麻辣火锅，也愿意尝试不同川菜'))
    assert.ok(!formedLine.includes(oldA) && !formedLine.includes(oldB), 'stale rows never count toward formed')
    const staleAux = systemTwo.split('\n').find(l => l.includes('[待复验·有限参考]')) || ''
    assert.ok(staleAux.includes(oldA) && staleAux.includes(oldB), 'stale aux still visible for audit')
    const twoHint = (systemTwo.match(/【印象提醒】[^\n]*/) || [''])[0]
    assert.ok(twoHint.includes('已经形成'), twoHint)
    const finalDoc = source.document(w.read(), source.scope(w.role, w.ws))
    assert.equal(finalDoc.items.length, 4)
    assert.equal(finalDoc.items.find(i => i.text === oldA).source.evidence.observedAt, oldObs)
    assert.ok(finalDoc.items.at(-1).source.evidence.observedAt > oldObs + W, 'fresh sources carry current turn observedAt')
    assert.equal(session._lastPromptDigest.layout, 'stable-prefix')
    assert.ok(session._lastPromptDigest.sectionDigests.filter(x => x.kind === 'dynamic').length > 0)
  } finally {
    mod.setLifeBlocks(null)
    profileTool.setProfileBridge(null)
    config.getConfig().promptCacheLayout = previousLayout
  }
})
