'use strict'
/**
 * H1.4 evidence types and source weight (schema 2).
 * Covers host-granted explicit / inferred / temporary / legacy semantics,
 * correction gating, durable rollback, v1 compatibility, role/workspace
 * isolation, read-only projection, stable prefix, and the real production
 * pc_impression -> host bridge -> lifeBlocksNow -> Session.send chain.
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
const rawOf = (file) => { try { return fs.readFileSync(file, 'utf8') } catch { return null } }
const hostText = fs.readFileSync(path.join(APP, 'src/main/systemBridge.js'), 'utf8')
const hostImpressionSource = hostText.slice(hostText.indexOf('async function pcImpression ('), hostText.indexOf('\nasync function openApp'))
assert.ok(hostImpressionSource.includes('async function pcImpression ('), 'production pcImpression extracted')

function world (t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ryza-h14-et-'))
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

test('production relationship sources keep unresolved repair, proposed promise and boundary distinct', async t => {
  const w = world(t), now = Date.now()
  const notes = [
    '我们关于催问的误会还没有说开',
    '我们希望约定睡前互道晚安',
    '我们的边界是不要催问'
  ]
  for (const [i, note] of notes.entries()) {
    const result = await w.host({note, kind: 'explicit', quote: note}, {provenance: w.prov('合成原话：' + note, now - 3000 + i)})
    assert.equal(result.ok, true)
    assert.equal(result.grantedKind, 'explicit')
  }
  const read = () => relation.build({wsDir: w.ws, roleId: w.role, userText: '催问和晚安的约定怎么相处', memory, now})
  const before = snapshotTree(w.root), out = read()
  assert.ok(out.themes.some(x => x.relationStatus === 'unresolved'))
  assert.ok(out.themes.some(x => x.relationKinds.includes('commitment') && x.relationStatus === 'pending'))
  assert.ok(out.themes.some(x => x.relationStatus === 'boundary'))
  assert.ok(!out.themes.some(x => x.relationStatus === 'repaired' || x.relationStatus === 'agreed'))
  assert.doesNotMatch(out.block + out.hint, /关系·已核实|已经说开/)
  assert.deepEqual(snapshotTree(w.root), before)
  const repair = '我们关于催问的误会已经说开了'
  assert.equal((await w.host({note: repair, kind: 'explicit', quote: repair}, {provenance: w.prov('合成原话：' + repair, now - 1000)})).grantedKind, 'explicit')
  assert.ok(read().themes.some(x => x.relationStatus === 'repaired'))
  assert.equal((await w.host({remove: repair})).ok, true)
  assert.ok(read().themes.some(x => x.relationStatus === 'unresolved'))
  assert.equal(read().themes.some(x => x.relationStatus === 'repaired'), false)
})

test('production pcImpression add/remove: positive current correction supersedes negative and withdrawal restores unchanged source', async t => {
  const w = world(t), now = Date.now()
  const original = '他不喜欢喝咖啡'
  const correction = '他以前不喜欢喝咖啡，现在喜欢了'
  const add = async (note, observedAt) => {
    const result = await w.host({note, kind: 'explicit', quote: note}, {provenance: w.prov('合成用户原话：' + note, observedAt)})
    assert.equal(result.ok, true)
    assert.equal(result.grantedKind, 'explicit')
  }
  await add(original, now - 2000)
  const originalSource = source.document(w.read(), source.scope(w.role, w.ws)).items[0]
  await add(correction, now - 1000)
  const before = snapshotTree(w.root)
  const out = relation.build({wsDir: w.ws, roleId: w.role, userText: '喝咖啡吗？', memory, now})
  assert.ok(out.block.includes('[当前·喜欢]'))
  assert.ok(out.themes.some(x => x.state === 'current' && x.polarity === 1))
  assert.deepEqual(snapshotTree(w.root), before, 'reading never rewrites original archive or memory')
  const removed = await w.host({remove: correction})
  assert.equal(removed.ok, true)
  assert.equal(removed.removed, 1)
  const remaining = source.document(w.read(), source.scope(w.role, w.ws)).items.find(x => x.text === original)
  assert.deepEqual(remaining, originalSource, 'old text and sealed provenance survive unchanged')
  const afterRemove = snapshotTree(w.root)
  const restored = relation.build({wsDir: w.ws, roleId: w.role, userText: '喝咖啡吗？', memory, now})
  assert.equal(restored.themes.find(x => x.conceptIds.includes('coffee')).polarity, -1)
  assert.equal(restored.block.includes('[当前·喜欢]'), false)
  assert.deepEqual(snapshotTree(w.root), afterRemove)
})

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

// Execute the production companion lifeBlocksNow callback itself (not a test
// replacement) with the real memory/relation modules and synthetic workspace.
function productionHost (w, clock) {
  // Optional controllable sandbox clock for expiry-boundary tests of the real
  // lifeBlocksNow callback; production keeps using the real Date.
  const SandboxDate = clock
    ? class FakeDate extends Date {
        constructor (...args) { if (args.length === 0) super(clock.now); else super(...args) }
        static now () { return clock.now }
      }
    : Date
  const cards = [{ id: w.role, createdAt: Date.now() - 29 * 86400000 }]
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

test('grant: explicit/temporary need valid host provenance and exact quote; otherwise downgraded inferred', (t) => {
  const w = world(t)
  const observedAt = 1766200000000
  const turnText = '我跟你说，我其实特别喜欢喝手冲咖啡，每天都喝。'
  const ok = w.explicit('他特别喜欢喝手冲咖啡', { turnText, quote: '特别喜欢喝手冲咖啡', observedAt })
  assert.equal(ok.ok, true); assert.equal(ok.grantedKind, 'explicit'); assert.equal(ok.downgraded, false); assert.equal(ok.requestedKind, 'explicit')
  const raw = w.read()
  assert.ok(raw.includes(source.MARK_V2) && !raw.includes(source.MARK_V1), 'new writes use MARK v2 only')
  const doc = source.document(raw, source.scope(w.role, w.ws))
  assert.equal(doc.version, 2); assert.equal(doc.meta.schema, 2)
  const ev = doc.items[0].source.evidence
  assert.deepEqual(ev, { kind: 'explicit', turnSha256: sha(turnText), quoteSha256: sha('特别喜欢喝手冲咖啡'), observedAt })
  assert.deepEqual(Object.keys(ev).sort(), ['kind', 'observedAt', 'quoteSha256', 'turnSha256'], 'no raw turn/quote text stored in evidence')
  assert.equal(doc.items[0].source.schema, 2)

  const temp = w.explicit('他暂时嗓子不舒服', { turnText: '我今天嗓子不太舒服。', quote: '今天嗓子不太舒服', observedAt })
  assert.equal(temp.grantedKind, 'explicit', 'fixture still explicit first')
  const tempGranted = w.apply({ note: '他暂时不想说话', kind: 'temporary', quote: '今天嗓子不太舒服' }, { turnText: '我今天嗓子不太舒服。', observedAt })
  assert.equal(tempGranted.ok, true); assert.equal(tempGranted.grantedKind, 'temporary'); assert.equal(tempGranted.downgraded, false)
  const tdoc = source.document(w.read(), source.scope(w.role, w.ws))
  assert.deepEqual(tdoc.items.at(-1).source.evidence, { kind: 'temporary', turnSha256: sha('我今天嗓子不太舒服。'), quoteSha256: sha('今天嗓子不太舒服'), observedAt, expiresAt: observedAt + TTL })

  // Quote not present in the real user turn → downgraded to inferred.
  const badQuote = w.apply({ note: '他喜欢极限运动', kind: 'explicit', quote: '我超爱跳伞' }, { turnText: '周末一起去吃川菜怎么样？' })
  assert.equal(badQuote.ok, true); assert.equal(badQuote.requestedKind, 'explicit'); assert.equal(badQuote.grantedKind, 'inferred'); assert.equal(badQuote.downgraded, true); assert.equal(badQuote.downgradeReason, 'quote-unverified')
  // Empty/whitespace-only quote is never a valid explicit grant.
  const blankQuote = w.apply({ note: '他喜欢潜水', kind: 'temporary', quote: '   ' }, { turnText: '周末一起去吃川菜怎么样？' })
  assert.equal(blankQuote.grantedKind, 'inferred'); assert.equal(blankQuote.downgraded, true); assert.equal(blankQuote.downgradeReason, 'quote-unverified')
  // Missing or tampered provenance → downgraded.
  const noProv = w.apply({ note: '他喜欢跳伞', kind: 'explicit', quote: '喜欢跳伞' }, {})
  assert.equal(noProv.grantedKind, 'inferred'); assert.equal(noProv.downgradeReason, 'provenance-unverified')
  const rawProv = w.apply({ note: '他喜欢攀岩', kind: 'explicit', quote: '喜欢攀岩', provenance: w.prov('他亲口说喜欢攀岩') }, {})
  assert.equal(rawProv.grantedKind, 'inferred', 'provenance inside model args is ignored')
  const forgedProv = w.apply({ note: '他喜欢冲浪', kind: 'explicit', quote: '喜欢冲浪' }, { provenance: { v: 1, roleId: w.role, turnText: '他说喜欢冲浪', turnSha256: sha('tampered'), observedAt: Date.now() } })
  assert.equal(forgedProv.grantedKind, 'inferred'); assert.equal(forgedProv.downgradeReason, 'provenance-unverified')
  // Unknown kind falls back to inferred with downgrade info.
  const unknown = w.apply({ note: '他喜欢滑雪', kind: 'fact', quote: 'x' }, { turnText: '随便' })
  assert.equal(unknown.requestedKind, 'fact'); assert.equal(unknown.grantedKind, 'inferred'); assert.equal(unknown.downgraded, true); assert.equal(unknown.downgradeReason, 'kind-unsupported')
  // No kind defaults to inferred without claiming a downgrade.
  const omitted = w.apply({ note: '他可能喜欢摄影' }, {})
  assert.equal(omitted.requestedKind, 'inferred'); assert.equal(omitted.grantedKind, 'inferred'); assert.equal(omitted.downgraded, false)
  const latest = source.document(w.read(), source.scope(w.role, w.ws)).items.at(-1).source
  assert.deepEqual(latest.evidence, { kind: 'inferred', origin: w.role, observedAt: latest.evidence.observedAt })
})

test('remove+note correction requires verified explicit; inferred/temporary/downgraded are rejected without touching disk or ledger', (t) => {
  const w = world(t)
  const old = '他特别喜欢喝咖啡'
  assert.equal(w.explicit(old).ok, true)
  const before = [w.read(), rawOf(w.ledger)]
  const reject = (args, opts) => {
    const r = w.apply(args, opts)
    assert.equal(r.ok, false); assert.equal(r.committed, false); assert.equal(r.error, 'correction-requires-verified-explicit')
    assert.deepEqual([w.read(), rawOf(w.ledger)], before, 'rejected correction leaves source and ledger byte-identical')
    return r
  }
  const target = { remove: old, note: '他现在只喝无糖茶' }
  const inf = reject({ ...target, kind: 'inferred' }, {})
  assert.equal(inf.grantedKind, 'inferred')
  const temp = reject({ ...target, kind: 'temporary', quote: '现在只喝无糖茶' }, { turnText: '我早就不喝咖啡了，现在只喝无糖茶。' })
  assert.equal(temp.grantedKind, 'temporary'); assert.equal(temp.downgraded, false)
  const downgraded = reject({ ...target, kind: 'explicit', quote: '我亲口编造的原话' }, { turnText: '我早就不喝咖啡了，现在只喝无糖茶。' })
  assert.equal(downgraded.downgraded, true); assert.equal(downgraded.downgradeReason, 'quote-unverified')
  const noProv = reject({ ...target, kind: 'explicit', quote: '现在只喝无糖茶' }, {})
  assert.equal(noProv.downgradeReason, 'provenance-unverified')
  const wrongRole = reject({ ...target, kind: 'explicit', quote: '现在只喝无糖茶' }, { turnText: '我早就不喝咖啡了，现在只喝无糖茶。', provenanceRole: 'role-b' })
  assert.equal(wrongRole.downgradeReason, 'provenance-unverified')
  // Old explicit evidence still projects as-is after all rejections.
  const still = relation.build({ wsDir: w.ws, roleId: w.role, userText: '来杯咖啡吗？', memory })
  assert.equal(still.count, 1); assert.equal(still.themes[0].state, 'tentative'); assert.equal(still.themes[0].rows[0].kind, 'explicit')

  // Verified explicit correction is allowed: old retires, single new explicit stays single.
  const turnText = '我早就不喝咖啡了，现在只喝无糖茶。'
  const good = w.apply({ remove: old, note: '他现在只喝无糖茶', kind: 'explicit', quote: '现在只喝无糖茶' }, { turnText })
  assert.equal(good.ok, true); assert.equal(good.grantedKind, 'explicit'); assert.equal(good.downgraded, false); assert.equal(good.removed, 1); assert.equal(good.added, true)
  const doc = source.document(w.read(), source.scope(w.role, w.ws))
  assert.equal(doc.items.length, 1); assert.equal(doc.items[0].text, '他现在只喝无糖茶'); assert.equal(doc.items[0].source.evidence.kind, 'explicit')
  assert.equal(memory.get(w.role).events.find(e => e.text === old).status, 'revoked')
  const now = relation.build({ wsDir: w.ws, roleId: w.role, userText: '喝杯咖啡还是茶？', memory })
  assert.equal(now.count, 1); assert.equal(now.themes[0].state, 'tentative'); assert.equal(now.themes[0].distinct, 1)
  assert.ok(!now.block.includes('[已形成')); assert.ok(now.block.includes('他现在只喝无糖茶')); assert.ok(!now.block.includes(old))
  assert.equal(now.themes[0].rows[0].kind, 'explicit')
  // remove-only needs no kind/quote and still withdraws.
  const rm = w.apply({ remove: '无糖茶' }, {})
  assert.equal(rm.ok, true); assert.equal(rm.removed, 1)
  assert.equal(relation.build({ wsDir: w.ws, roleId: w.role, userText: '茶？', memory }).count, 0)
})

test('explicit: two independent same-theme statements form; repeating one explicit statement does not add a source', (t) => {
  const w = world(t)
  assert.equal(w.explicit('他特别喜欢吃辣').ok, true)
  assert.equal(w.explicit('他爱吃辣，也愿意尝试不同川菜').ok, true)
  const out = relation.build({ wsDir: w.ws, roleId: w.role, userText: '周末一起去吃川菜怎么样？', memory })
  const theme = out.themes.find(x => x.conceptIds.includes('spicy_food'))
  assert.ok(theme && theme.state === 'formed', JSON.stringify(out.themes)); assert.equal(theme.count, 2); assert.equal(theme.distinct, 2)
  assert.ok(theme.rows.every(r => r.kind === 'explicit')); assert.deepEqual(theme.counts, { explicit: 2, temporary: 0, inferred: 0, legacy: 0 })
  assert.ok(out.block.includes('[已形成·2次]')); assert.ok(out.hint.includes('已经形成'))
  // Repeating the same explicit statement returns a duplicate receipt; no second source is minted.
  const again = w.explicit('他特别喜欢吃辣', { turnText: '再说一遍：他特别喜欢吃辣' })
  assert.equal(again.ok, true); assert.equal(again.added, false, 'repeated explicit text does not mint a second source'); assert.equal(again.grantedKind, 'explicit')
  assert.equal(memory.profileState(w.role, w.ws).operations.filter(op => op.state === 'applied').length, 2)
  assert.equal(source.document(w.read(), source.scope(w.role, w.ws)).items.length, 2)
  assert.equal(relation.build({ wsDir: w.ws, roleId: w.role, userText: '川菜？', memory }).themes[0].count, 2)
  // A fresh world with only one explicit statement stays single.
  const w2 = world(t)
  assert.equal(w2.explicit('他特别喜欢吃辣').ok, true)
  assert.equal(w2.explicit('他特别喜欢吃辣', { turnText: '他特别喜欢吃辣' }).duplicate, true)
  const single = relation.build({ wsDir: w2.ws, roleId: w2.role, userText: '川菜？', memory })
  assert.equal(single.count, 1); assert.equal(single.themes[0].state, 'tentative'); assert.equal(single.themes[0].distinct, 1)
  assert.ok(!single.block.includes('[已形成')); assert.ok(single.block.includes('[仅一次·别当定论]'))
})

test('inferred: two distinct or repeated inferences never form and hint stays speculative', (t) => {
  const w = world(t)
  assert.equal(w.inferred('他可能喜欢喝咖啡').ok, true)
  assert.equal(w.inferred('他也许对咖啡有兴趣').ok, true)
  const out = relation.build({ wsDir: w.ws, roleId: w.role, userText: '来杯咖啡吗？', memory })
  assert.equal(out.count, 2)
  const theme = out.themes[0]
  assert.equal(theme.state, 'speculative'); assert.equal(theme.count, 2); assert.equal(theme.distinct, 2)
  assert.ok(theme.rows.every(r => r.kind === 'inferred'))
  assert.ok(out.block.includes('[只是推测·未核实]')); assert.ok(!out.block.includes('[已形成')); assert.ok(!out.block.includes('[仅一次'))
  assert.ok(out.hint.includes('推测') && !out.hint.includes('已经形成'), out.hint); assert.ok(out.hint.length <= relation.HINT_LIMIT)
  // Repeated same text: second call is a duplicate and never adds a second source.
  const w2 = world(t)
  assert.equal(w2.inferred('他可能喜欢喝咖啡').ok, true)
  const dup = w2.inferred('他可能喜欢喝咖啡')
  assert.equal(dup.ok, true); assert.equal(dup.duplicate, true); assert.equal(dup.grantedKind, 'inferred')
  assert.equal(source.document(w2.read(), source.scope(w2.role, w2.ws)).items.length, 1)
  const repeated = relation.build({ wsDir: w2.ws, roleId: w2.role, userText: '咖啡？', memory })
  assert.equal(repeated.count, 1); assert.equal(repeated.themes[0].state, 'speculative'); assert.equal(repeated.themes[0].distinct, 1)
  assert.ok(!repeated.block.includes('[已形成')); assert.ok(repeated.hint.includes('推测') && !repeated.hint.includes('已经形成'))
})

test('inferred + explicit never add up; inferred opposition never conflicts with or cancels stable explicit evidence', (t) => {
  const w = world(t)
  assert.equal(w.inferred('他好像挺喜欢喝咖啡').ok, true)
  const ex = w.explicit('他每天早上都要喝一杯拿铁')
  assert.equal(ex.ok, true); assert.equal(ex.grantedKind, 'explicit'); assert.equal(ex.downgraded, false)
  const mixed = relation.build({ wsDir: w.ws, roleId: w.role, userText: '来杯咖啡吗？', memory })
  assert.equal(mixed.count, 2)
  const mt = mixed.themes.find(x => x.conceptIds.includes('coffee'))
  assert.ok(mt, JSON.stringify(mixed.themes))
  assert.equal(mt.state, 'tentative'); assert.equal(mt.count, 1); assert.equal(mt.distinct, 1)
  assert.deepEqual(mt.counts, { explicit: 1, temporary: 0, inferred: 1, legacy: 0 })
  assert.ok(!mixed.block.includes('[已形成')); assert.ok(mixed.block.includes('[仅一次·别当定论]'))
  assert.ok(mixed.block.includes('[只是推测·未核实]')); assert.ok(!mixed.hint.includes('已经形成'))

  const w2 = world(t)
  assert.equal(w2.explicit('他特别喜欢喝咖啡').ok, true)
  assert.equal(w2.explicit('他每天早上都要喝拿铁').ok, true)
  assert.equal(w2.inferred('他可能其实讨厌咖啡').ok, true)
  const out = relation.build({ wsDir: w2.ws, roleId: w2.role, userText: '来杯咖啡吗？', memory })
  const ct = out.themes.find(x => x.conceptIds.includes('coffee'))
  assert.ok(ct && ct.state === 'formed', JSON.stringify(out.themes))
  assert.equal(ct.count, 2); assert.equal(ct.distinct, 2)
  assert.deepEqual(ct.counts, { explicit: 2, temporary: 0, inferred: 1, legacy: 0 })
  assert.ok(out.block.includes('[已形成·2次]')); assert.ok(out.block.includes('[只是推测·未核实]')); assert.ok(!out.block.includes('[待确认·相反]'))
  assert.ok(out.hint.includes('已经形成') && !out.hint.includes('先别当定论') && !out.hint.includes('推测'), out.hint)
})

test('temporary: two temporary observations never solidify; active window shows short-term state and hint; expiry and restart do not revive', (t) => {
  const w = world(t)
  const observedAt = 1766210000000
  const a = w.apply({ note: '他今天突然很想听爵士乐', kind: 'temporary', quote: '今天突然很想听爵士乐' }, { turnText: '我今天突然很想听爵士乐。', observedAt, now: observedAt })
  const b = w.apply({ note: '他今晚只想安静听老唱片', kind: 'temporary', quote: '今晚只想安静听老唱片' }, { turnText: '我今晚只想安静听老唱片。', observedAt, now: observedAt + 1000 })
  assert.equal(a.grantedKind, 'temporary'); assert.equal(b.grantedKind, 'temporary'); assert.equal(a.downgraded, false)
  const doc = source.document(w.read(), source.scope(w.role, w.ws))
  assert.ok(doc.items.every(i => i.source.evidence.kind === 'temporary' && i.source.evidence.expiresAt === observedAt + TTL))
  const inWindow = relation.build({ wsDir: w.ws, roleId: w.role, userText: '今晚想听点音乐吗？', memory, now: observedAt + 60 * 60 * 1000 })
  assert.equal(inWindow.count, 2)
  const theme = inWindow.themes[0]
  assert.equal(theme.state, 'temporary'); assert.equal(theme.count, 2); assert.equal(theme.distinct, 2)
  assert.ok(theme.rows.every(r => r.kind === 'temporary' && r.expiresAt === observedAt + TTL))
  assert.ok(inWindow.block.includes('[短期状态·别当长期]')); assert.ok(inWindow.block.includes('有效至')); assert.ok(inWindow.block.includes('临时'))
  assert.ok(!inWindow.block.includes('[已形成')); assert.ok(!inWindow.block.includes('[仅一次')); assert.ok(!inWindow.block.includes('[只是推测'))
  assert.ok(inWindow.block.length <= relation.BLOCK_LIMIT)
  assert.ok(inWindow.hint.includes('短期状态') && inWindow.hint.includes('别当成长期'), inWindow.hint)
  assert.ok(!inWindow.hint.includes('已经形成')); assert.ok(inWindow.hint.length <= relation.HINT_LIMIT)
  // Inside the last millisecond the window is still active.
  assert.equal(relation.build({ wsDir: w.ws, roleId: w.role, userText: '今晚想听点音乐吗？', memory, now: observedAt + TTL - 1 }).count, 2)
  // At expiresAt it is gone from block and hint (no background timer involved).
  const expired = relation.build({ wsDir: w.ws, roleId: w.role, userText: '今晚想听点音乐吗？', memory, now: observedAt + TTL })
  assert.equal(expired.count, 0); assert.equal(expired.block, ''); assert.equal(expired.hint, '')
  // Source text/metadata remain in the archive for auditability; fresh module load
  // (simulating a restart) still hides expired state and revives only inside the window.
  assert.ok(w.read().includes('他今天突然很想听爵士乐') && w.read().includes('他今晚只想安静听老唱片'))
  const resolved = require.resolve('../src/main/companion/relationMemory')
  const cached = require.cache[resolved]
  delete require.cache[resolved]
  const freshRelation = require('../src/main/companion/relationMemory')
  assert.equal(freshRelation.build({ wsDir: w.ws, roleId: w.role, userText: '今晚想听点音乐吗？', memory, now: observedAt + TTL }).block, '', 'restart after expiry does not revive')
  assert.ok(freshRelation.build({ wsDir: w.ws, roleId: w.role, userText: '今晚想听点音乐吗？', memory, now: observedAt + 1000 }).block.includes('[短期状态'))
  if (cached) require.cache[resolved] = cached
  // Real-clock world: a temporary state that expired before this process reads it is absent without injected now.
  const w2 = world(t)
  const past = Date.now() - TTL - 5000
  assert.equal(w2.apply({ note: '他今天头疼想安静', kind: 'temporary', quote: '今天头疼想安静' }, { turnText: '我今天头疼想安静。', observedAt: past, now: past }).grantedKind, 'temporary')
  const realNow = relation.build({ wsDir: w2.ws, roleId: w2.role, userText: '头疼好点了吗，想安静吗？', memory })
  assert.equal(realNow.count, 0); assert.equal(realNow.block, ''); assert.equal(realNow.hint, '')
})

test('old explicit is never overwritten by newer inferred; old inferred gains weight only from explicit evidence', (t) => {
  const w = world(t)
  assert.equal(w.explicit('他特别喜欢喝咖啡').ok, true)
  assert.equal(w.explicit('他每天早上都要喝拿铁').ok, true)
  const before = source.document(w.read(), source.scope(w.role, w.ws))
  assert.equal(w.inferred('他大概讨厌咖啡').ok, true)
  const after = source.document(w.read(), source.scope(w.role, w.ws))
  assert.equal(after.items[0].source.evidence.kind, 'explicit'); assert.equal(after.items[1].source.evidence.kind, 'explicit')
  assert.equal(after.items[2].source.evidence.kind, 'inferred')
  assert.deepEqual(after.items.slice(0, 2).map(i => i.source.id), before.items.map(i => i.source.id), 'old explicit sources untouched')
  const out = relation.build({ wsDir: w.ws, roleId: w.role, userText: '来杯咖啡吗？', memory })
  const ct = out.themes.find(x => x.conceptIds.includes('coffee'))
  assert.equal(ct.state, 'formed'); assert.equal(ct.count, 2); assert.equal(ct.polarity, 1)
  assert.ok(!out.block.includes('[待确认·相反]')); assert.ok(out.block.includes('[已形成·2次]')); assert.ok(out.block.includes('[只是推测·未核实]'))
  assert.ok(out.hint.includes('已经形成') && !out.hint.includes('先别当定论'))

  const w2 = world(t)
  assert.equal(w2.inferred('他好像喜欢喝咖啡').ok, true)
  const ex = w2.explicit('他每天早上都要喝拿铁')
  assert.equal(ex.ok, true); assert.equal(ex.grantedKind, 'explicit'); assert.equal(ex.downgraded, false)
  const first = relation.build({ wsDir: w2.ws, roleId: w2.role, userText: '来杯咖啡吗？', memory })
  const t1 = first.themes.find(x => x.conceptIds.includes('coffee'))
  assert.equal(t1.state, 'tentative'); assert.equal(t1.count, 1); assert.equal(t1.distinct, 1, 'old inferred is not promoted or counted')
  assert.deepEqual(t1.counts, { explicit: 1, temporary: 0, inferred: 1, legacy: 0 })
  assert.ok(!first.block.includes('[已形成')); assert.ok(first.block.includes('[只是推测·未核实]'))
  assert.equal(w2.explicit('他平时最爱拿铁和手冲').ok, true)
  const second = relation.build({ wsDir: w2.ws, roleId: w2.role, userText: '来杯咖啡吗？', memory })
  const t2 = second.themes.find(x => x.conceptIds.includes('coffee'))
  assert.equal(t2.state, 'formed'); assert.equal(t2.count, 2); assert.equal(t2.distinct, 2)
  assert.ok(second.block.includes('[已形成·2次]')); assert.ok(!second.block.includes('[已形成·3次]'))
  assert.ok(t2.rows.filter(r => r.kind === 'explicit').length === 2 && t2.rows.some(r => r.kind === 'inferred'))
  // A later verified-looking explicit attempt with the exact same wording as
  // an existing inferred row does not mint or promote that source.
  const w3 = world(t)
  assert.equal(w3.inferred('他好像喜欢喝咖啡').ok, true)
  const promote = w3.explicit('他好像喜欢喝咖啡', { turnText: '他说他好像喜欢喝咖啡，其实是我自己猜的。', quote: '他好像喜欢喝咖啡' })
  assert.equal(promote.ok, true); assert.equal(promote.duplicate, true); assert.equal(promote.grantedKind, 'inferred'); assert.equal(promote.recordedKind, 'inferred')
  assert.equal(memory.profileState(w3.role, w3.ws).operations.filter(op => op.state === 'applied').length, 1, 'no second operation minted')
  const kept = source.document(w3.read(), source.scope(w3.role, w3.ws))
  assert.equal(kept.items.length, 1); assert.equal(kept.items[0].source.evidence.kind, 'inferred')
  const keptOut = relation.build({ wsDir: w3.ws, roleId: w3.role, userText: '来杯咖啡吗？', memory })
  assert.equal(keptOut.themes[0].state, 'speculative'); assert.ok(!keptOut.block.includes('[已形成')); assert.ok(!keptOut.block.includes('[仅一次'))
})

test('explicit conflicts stay conflict; verified explicit correction retires old history; F01 current correction remains', (t) => {
  const w = world(t)
  assert.equal(w.explicit('他特别喜欢喝咖啡').ok, true)
  assert.equal(w.explicit('他讨厌喝咖啡').ok, true)
  const conflict = relation.build({ wsDir: w.ws, roleId: w.role, userText: '来杯咖啡吗？', memory })
  const ct = conflict.themes.find(x => x.conceptIds.includes('coffee'))
  assert.equal(ct.state, 'conflict'); assert.deepEqual(new Set(ct.rows.map(r => r.polarity)), new Set([1, -1]))
  assert.ok(ct.rows.every(r => r.kind === 'explicit')); assert.ok(conflict.block.includes('[待确认·相反]')); assert.ok(conflict.hint.includes('先别当定论'))

  const f = world(t)
  assert.equal(f.explicit('他喜欢喝咖啡').ok, true)
  assert.equal(f.explicit('他以前喜欢喝咖啡，现在不喜欢了').ok, true)
  const cur = relation.build({ wsDir: f.ws, roleId: f.role, userText: '要喝咖啡吗？', memory })
  const coffee = cur.themes.find(x => x.conceptIds.includes('coffee'))
  assert.equal(coffee.state, 'current'); assert.equal(coffee.polarity, -1)
  assert.ok(coffee.rows.some(r => r.superseded === true && r.kind === 'explicit' && r.polarity === 1))
  assert.ok(cur.block.includes('[当前·不喜欢]')); assert.ok(!cur.block.includes('[已形成')); assert.ok(cur.hint.includes('明确改口'))

  // remove+note verified explicit: two old explicit formed → correction retires both and leaves exactly one new explicit.
  const c = world(t)
  assert.equal(c.explicit('他特别喜欢吃辣').ok, true)
  assert.equal(c.explicit('他爱吃辣，也愿意尝试不同川菜').ok, true)
  assert.equal(relation.build({ wsDir: c.ws, roleId: c.role, userText: '川菜？', memory }).themes[0].state, 'formed')
  const turnText = '跟你说，我现在不爱吃辣了，口味变清淡了。'
  const r = c.apply({ remove: '辣', note: '他现在不爱吃辣了，口味变清淡了', kind: 'explicit', quote: '现在不爱吃辣了' }, { turnText })
  assert.equal(r.ok, true); assert.equal(r.grantedKind, 'explicit'); assert.equal(r.added, true); assert.equal(r.removed, 2)
  const doc = source.document(c.read(), source.scope(c.role, c.ws))
  assert.equal(doc.items.length, 1); assert.equal(doc.items[0].text, '他现在不爱吃辣了，口味变清淡了'); assert.equal(doc.items[0].source.evidence.kind, 'explicit')
  const events = memory.get(c.role).events.filter(e => e.source === 'profile')
  assert.equal(events.filter(e => e.status === 'revoked').length, 2); assert.equal(events.filter(e => e.status !== 'revoked').length, 1)
  const after = relation.build({ wsDir: c.ws, roleId: c.role, userText: '周末一起吃川菜吧？', memory })
  const at = after.themes.find(x => x.conceptIds.includes('spicy_food'))
  assert.ok(at && at.state === 'tentative', JSON.stringify(after.themes))
  assert.equal(at.count, 1); assert.equal(at.distinct, 1); assert.equal(at.polarity, -1)
  assert.ok(!after.block.includes('[已形成')); assert.ok(after.block.includes('他现在不爱吃辣了，口味变清淡了'))
  assert.ok(!after.block.includes('他特别喜欢吃辣') && !after.block.includes('他爱吃辣，也愿意尝试不同川菜'), 'retired old observations are gone')
  assert.ok(!after.hint.includes('已经形成'))
})

test('aborted typed correction rolls back file and ledger; withdrawn stable evidence disappears immediately', (t) => {
  const w = world(t)
  assert.equal(w.explicit('他特别喜欢吃辣').ok, true)
  assert.equal(w.explicit('他爱吃辣，也愿意尝试不同川菜').ok, true)
  const beforeBuf = fs.readFileSync(w.file)
  const before = relation.build({ wsDir: w.ws, roleId: w.role, userText: '周末一起吃川菜吧？', memory })
  assert.equal(before.themes[0].state, 'formed'); assert.ok(before.block.includes('[已形成·2次]'))
  const originalRename = fs.renameSync; let injected = 0
  fs.renameSync = function (src, dest) {
    if (dest === w.file && String(src).endsWith('.tmp')) { injected++; throw Object.assign(new Error('injected-rename-failure'), { code: 'EIO' }) }
    return originalRename.apply(fs, arguments)
  }
  let failed
  try {
    failed = w.apply({ remove: '辣', note: '他现在不爱吃辣了', kind: 'explicit', quote: '现在不爱吃辣了' }, { turnText: '我现在不爱吃辣了。' })
  } finally { fs.renameSync = originalRename }
  assert.equal(injected, 1); assert.equal(failed.ok, false); assert.equal(failed.committed, false); assert.equal(failed.error, 'EIO')
  assert.ok(fs.readFileSync(w.file).equals(beforeBuf), 'impression.md bytes unchanged after abort')
  const state = memory.profileState(w.role, w.ws)
  assert.equal(state.ok, true)
  const aborted = state.operations.filter(op => op.state === 'aborted')
  assert.equal(aborted.length, 1)
  assert.equal(aborted[0].plan.schema, 2); assert.equal(aborted[0].plan.evidence.grantedKind, 'explicit')
  assert.equal(aborted[0].plan.removedSources.length, 2); assert.equal(aborted[0].plan.addedSources.length, 1)
  const events = memory.get(w.role).events.filter(e => e.source === 'profile')
  assert.equal(events.length, 2); assert.ok(events.every(e => e.status !== 'revoked'), 'abort restored derivative status')
  const restored = relation.build({ wsDir: w.ws, roleId: w.role, userText: '周末一起吃川菜吧？', memory })
  assert.equal(restored.count, 2); assert.equal(restored.themes[0].state, 'formed'); assert.ok(restored.block.includes('[已形成·2次]'))
  assert.ok(restored.themes[0].rows.every(r => r.kind === 'explicit')); assert.ok(!restored.block.includes('现在不爱吃辣了'))
  // Retry succeeds and withdrawal of all remaining sources clears block and hint.
  const ok = w.apply({ remove: '辣', note: '他现在不爱吃辣了', kind: 'explicit', quote: '现在不爱吃辣了' }, { turnText: '我现在不爱吃辣了。' })
  assert.equal(ok.ok, true); assert.equal(ok.removed, 2)
  const gone = w.apply({ remove: '辣' }, {})
  assert.equal(gone.ok, true); assert.equal(gone.removed, 1)
  const empty = relation.build({ wsDir: w.ws, roleId: w.role, userText: '周末一起吃川菜吧？', memory })
  assert.equal(empty.count, 0); assert.equal(empty.block, ''); assert.equal(empty.hint, '')
})

test('corrupt v2 metadata is conservative; v1 legacy stays readable/unverified and mixes with v2 without promotion', (t) => {
  const w = world(t)
  const observedAt = 1766220000000
  assert.equal(w.explicit('他特别喜欢喝咖啡', { observedAt }).ok, true)
  assert.equal(w.apply({ note: '他今天嗓子疼', kind: 'temporary', quote: '今天嗓子疼' }, { turnText: '我今天嗓子疼。', observedAt, now: observedAt }).grantedKind, 'temporary')
  const good = w.read()
  const cases = {
    'broken-base64': good.replace(/<!-- ryza-impression-v2:[A-Za-z0-9_-]+ -->/, '<!-- ryza-impression-v2:!!!not-base64!!! -->'),
    'temporary-ttl-tampered': (() => { replaceMeta(w, m => { m.sources[1].evidence.expiresAt += 1 }); return w.read() })(),
    'explicit-unknown-kind': (() => { fs.writeFileSync(w.file, good); replaceMeta(w, m => { m.sources[0].evidence.kind = 'certain' }); return w.read() })(),
    'explicit-missing-hash': (() => { fs.writeFileSync(w.file, good); replaceMeta(w, m => { delete m.sources[0].evidence.quoteSha256 }); return w.read() })(),
    'inferred-wrong-origin': (() => { fs.writeFileSync(w.file, good); replaceMeta(w, m => { m.sources[0].evidence = { kind: 'inferred', origin: 'role-b', observedAt } }); return w.read() })(),
    'text-hash-mismatch': (() => { fs.writeFileSync(w.file, good); replaceMeta(w, m => { m.sources[0].textSha256 = sha('not the stored text') }); return w.read() })()
  }
  for (const [name, raw] of Object.entries(cases)) {
    fs.writeFileSync(w.file, raw, 'utf8')
    assert.equal(relation.build({ wsDir: w.ws, roleId: w.role, userText: '咖啡？', memory, now: observedAt }).count, 0, name + ' yields empty projection')
    const rm = w.apply({ remove: '咖啡' }, {})
    assert.equal(rm.ok, false, name + ' refuses writes'); assert.equal(w.read(), raw, name + ' leaves corrupted bytes untouched')
  }

  // v1 legacy document: original text readable, labelled unverified, not counted.
  const v = world(t)
  fs.mkdirSync(path.dirname(v.file), { recursive: true })
  const legacyText = '他喜欢喝手冲咖啡'
  fs.writeFileSync(v.file, buildV1(v, [{ date: '2026-12-01', text: legacyText }]), 'utf8')
  const legacy = relation.build({ wsDir: v.ws, roleId: v.role, userText: '来杯手冲咖啡吗？', memory })
  assert.equal(legacy.count, 1); assert.equal(legacy.themes[0].state, 'legacy'); assert.equal(legacy.themes[0].count, 1)
  assert.equal(legacy.themes[0].rows[0].kind, 'legacy')
  assert.ok(legacy.block.includes('[旧记录·未核实]') && legacy.block.includes(legacyText))
  assert.ok(!legacy.block.includes('[已形成') && !legacy.block.includes('[仅一次')); assert.ok(legacy.hint.includes('旧档案') && !legacy.hint.includes('已经形成'))
  // New explicit write migrates the container to v2 while keeping the old v1 source verbatim as legacy.
  const ex = v.explicit('他每天早上都要喝拿铁')
  assert.equal(ex.ok, true); assert.equal(ex.grantedKind, 'explicit')
  const raw2 = v.read()
  assert.ok(raw2.includes(source.MARK_V2) && !raw2.includes(source.MARK_V1))
  const doc2 = source.document(raw2, source.scope(v.role, v.ws))
  assert.equal(doc2.meta.schema, 2); assert.equal(doc2.items.length, 2)
  assert.equal(doc2.items[0].source.schema, 1); assert.equal(doc2.items[0].text, legacyText, 'old v1 text preserved verbatim')
  assert.equal(doc2.items[1].source.schema, 2); assert.equal(doc2.items[1].source.evidence.kind, 'explicit')
  const mixed = relation.build({ wsDir: v.ws, roleId: v.role, userText: '来杯咖啡吗？', memory })
  const ct1 = mixed.themes.find(x => x.conceptIds.includes('coffee'))
  assert.equal(ct1.state, 'tentative'); assert.equal(ct1.count, 1); assert.equal(ct1.distinct, 1, 'legacy does not pad explicit')
  assert.deepEqual(ct1.counts, { explicit: 1, temporary: 0, inferred: 0, legacy: 1 })
  assert.ok(mixed.block.includes('[旧记录·未核实]') && mixed.block.includes('[仅一次·别当定论]') && mixed.block.includes(legacyText))
  assert.ok(!mixed.block.includes('[已形成'))
  assert.equal(v.explicit('他每天早上都要喝拿铁').duplicate, true, 'repeating the explicit note keeps it single')
  assert.equal(v.explicit('他平时最爱拿铁和手冲').ok, true)
  const formed = relation.build({ wsDir: v.ws, roleId: v.role, userText: '来杯咖啡吗？', memory })
  const ct2 = formed.themes.find(x => x.conceptIds.includes('coffee'))
  assert.equal(ct2.state, 'formed'); assert.equal(ct2.count, 2); assert.equal(ct2.distinct, 2)
  assert.deepEqual(ct2.counts, { explicit: 2, temporary: 0, inferred: 0, legacy: 1 })
  assert.ok(formed.block.includes('[已形成·2次]') && formed.block.includes('[旧记录·未核实]'))
})

test('journal/plan compatibility: v2 validates and tampering is rejected; legacy schema1 plans still validate', (t) => {
  const w = world(t)
  assert.equal(w.explicit('他偏好晚上写代码').ok, true)
  const state = memory.profileState(w.role, w.ws)
  assert.equal(state.ok, true); assert.equal(state.operations.length, 1)
  const plan = state.operations[0].plan
  assert.equal(plan.schema, 2); assert.ok(source.validatePlan(plan)); assert.equal(plan.evidence.grantedKind, 'explicit')
  const journal = memory.get(w.role).profileImpressions
  assert.equal(journal.schema, 1, 'existing journal container schema stays readable')
  // Tampered evidence grant in a copy of the plan fails validation.
  for (const mutate of [
    (p) => { p.evidence.grantedKind = 'inferred' },
    (p) => { p.evidence.downgraded = true },
    (p) => { p.addedSources[0].evidence.expiresAt = 1 },
    (p) => { p.schema = 1 }
  ]) {
    const copy = JSON.parse(JSON.stringify(plan)); mutate(copy); assert.equal(source.validatePlan(copy), false)
  }
  // Tampered on-disk journal makes state unreadable; projection empties and writes refuse.
  const ledgerRaw = rawOf(w.ledger)
  const ledger = JSON.parse(ledgerRaw)
  ledger.profileImpressions.operations[0].plan.evidence.grantedKind = 'inferred'
  const tampered = JSON.stringify(ledger, null, 1)
  fs.writeFileSync(w.ledger, tampered, 'utf8')
  assert.equal(memory.profileState(w.role, w.ws).ok, false)
  assert.equal(relation.build({ wsDir: w.ws, roleId: w.role, userText: '代码？', memory }).count, 0)
  const fileBefore = w.read()
  assert.equal(w.apply({ note: '他喜欢写 Rust' }, {}).ok, false)
  assert.equal(w.read(), fileBefore)
  fs.writeFileSync(w.ledger, ledgerRaw, 'utf8')
  // Legacy schema1 plan (rc.43 era) still validates against its v1 document.
  const v = world(t)
  const text = '旧版留下的咖啡观察', opId = 'legacy-plan-operation-01'
  const binding = source.scope(v.role, v.ws)
  const v1Source = { schema: 1, id: 'legacy-source-00000001', version: 1, ...binding, textSha256: sha(text) }
  const meta = { schema: 1, ...binding, revision: 1, operationId: opId, sources: [v1Source] }
  const nextRaw = ['# 她记下的他（她自己的观察，不是数据）', '', source.MARK_V1 + Buffer.from(JSON.stringify(meta)).toString('base64url') + ' -->', '', '- [2026-12-01] ' + text].join('\n') + '\n'
  const legacyPlan = { schema: 1, id: opId, ...binding, requestKey: sha({ note: text, remove: '' }), beforeRaw: null, beforeHash: source.rawHash(null), nextRaw, afterHash: sha(nextRaw),
    addedSources: [v1Source], removedSources: [], addedText: text, result: { added: true, removed: 0, folded: 0, total: 1 } }
  assert.equal(source.validatePlan(legacyPlan), true)
})

test('cross-role and cross-workspace isolation; wrong-role provenance downgrades instead of granting explicit', (t) => {
  const w = world(t)
  // Provenance claims another role while writing role-a's workspace → inferred downgrade.
  const wrong = w.apply({ note: '他喜欢听爵士乐', kind: 'explicit', quote: '喜欢听爵士乐' }, { turnText: '我喜欢听爵士乐。', provenanceRole: 'role-b' })
  assert.equal(wrong.ok, true); assert.equal(wrong.requestedKind, 'explicit'); assert.equal(wrong.grantedKind, 'inferred'); assert.equal(wrong.downgraded, true); assert.equal(wrong.downgradeReason, 'provenance-unverified')
  assert.equal(relation.build({ wsDir: w.ws, roleId: w.role, userText: '听音乐吗？', memory }).themes[0].state, 'speculative')
  // Role A formed spicy; Role B formed music; neither leaks.
  const roleA = world(t)
  assert.equal(roleA.explicit('他特别喜欢吃辣').ok, true)
  assert.equal(roleA.explicit('他爱吃辣，也愿意尝试不同川菜').ok, true)
  const roleB = 'role-b', wsB = path.join(roleA.root, 'assistant', 'workspaces', roleB)
  const applyB = (note) => {
    const turnText = '合成角色B原话：' + note
    return profile.applyImpression(wsB, { note, kind: 'explicit', quote: note }, { roleId: roleB, memory, isCurrent: () => true, provenance: { v: 1, roleId: roleB, turnText, turnSha256: sha(turnText), observedAt: Date.now() } })
  }
  assert.equal(applyB('喜欢听爵士乐、老唱片').ok, true); assert.equal(applyB('习惯放轻快的音乐').ok, true)
  const a = relation.build({ wsDir: roleA.ws, roleId: roleA.role, userText: '放点音乐听听？', memory })
  assert.equal(a.count, 2); assert.ok(a.themes.every(x => x.conceptIds.includes('spicy_food'))); assert.equal(a.hint, '')
  const b = relation.build({ wsDir: wsB, roleId: roleB, userText: '周末一起吃川菜？', memory })
  assert.equal(b.count, 2); assert.ok(b.themes.every(x => x.conceptIds.includes('music'))); assert.equal(b.hint, '')
  assert.equal(relation.build({ wsDir: wsB, roleId: roleA.role, userText: '川菜？', memory }).count, 0, 'role A cannot read role B workspace')
  assert.equal(relation.build({ wsDir: roleA.ws, roleId: roleB, userText: '音乐？', memory }).count, 0, 'role B cannot read role A workspace')
  // Same role id, a second workspace: sources are bound to their workspace and never cross-project.
  const ws2 = path.join(roleA.root, 'assistant', 'workspaces', 'role-a-other')
  const applyWs2 = (note) => {
    const turnText = '另一工作区合成原话：' + note
    return profile.applyImpression(ws2, { note, kind: 'explicit', quote: note }, { roleId: roleA.role, memory, isCurrent: () => true, provenance: { v: 1, roleId: roleA.role, turnText, turnSha256: sha(turnText), observedAt: Date.now() } })
  }
  assert.equal(applyWs2('他喜欢下围棋').ok, true); assert.equal(applyWs2('他周末爱去棋社下棋').ok, true)
  const ws2out = relation.build({ wsDir: ws2, roleId: roleA.role, userText: '下棋吗？', memory })
  assert.ok(ws2out.count === 2 && ws2out.block.includes('围棋'), JSON.stringify(ws2out.themes))
  const ws1out = relation.build({ wsDir: roleA.ws, roleId: roleA.role, userText: '下棋吗？', memory })
  assert.equal(ws1out.count, 2); assert.ok(!ws1out.block.includes('围棋'))
})

test('read-only projection never writes any profile/ledger file', (t) => {
  const w = world(t)
  const observedAt = Date.now()
  assert.equal(w.explicit('他特别喜欢吃辣', { observedAt }).ok, true)
  assert.equal(w.explicit('他爱吃辣，也愿意尝试不同川菜', { observedAt }).ok, true)
  assert.equal(w.inferred('他也许喜欢甜食').ok, true)
  assert.equal(w.apply({ note: '他今天有点累', kind: 'temporary', quote: '今天有点累' }, { turnText: '我今天有点累。', observedAt, now: observedAt }).grantedKind, 'temporary')
  const before = snapshotTree(w.root)
  for (const now of [observedAt, observedAt + 1000, observedAt + TTL + 1000]) {
    const out = relation.build({ wsDir: w.ws, roleId: w.role, userText: '周末吃什么？聊工作还是听听音乐？', memory, now })
    assert.ok(out.block.length <= relation.BLOCK_LIMIT); assert.ok(out.hint.length <= relation.HINT_LIMIT)
    profile.readImpression(w.ws); profile.readSection(w.ws, 'impression'); profile.promptBlock(w.ws); profile.dreamMaterial(w.ws, {})
  }
  const after = snapshotTree(w.root)
  assert.deepEqual(after, before, 'reads (including expiry checks) do not modify or create files')
})

test('resolveToolSourceContext: opaque token resolves only for the current matching role and fails once stale/released', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ryza-h14-et-core-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const config = await imp('config.js')
  config.initDataDir(dir)
  const store = await imp('memory/memoryStore.js')
  const turn = { role: 'user', content: '我其实特别喜欢喝手冲咖啡。', at: 1766230000000 }
  let current = true
  const token = store.createToolSourceContext('role-a', turn, () => current)
  assert.ok(token && typeof token === 'object' && Object.keys(token).length === 0, 'token is opaque')
  const ok = store.resolveToolSourceContext(token, 'role-a')
  assert.equal(ok.ok, true); assert.deepEqual({ ...ok }, { ok: true, roleId: 'role-a', turnText: turn.content, turnSha256: sha(turn.content), observedAt: turn.at })
  assert.ok(Object.isFrozen(ok))
  assert.equal(store.resolveToolSourceContext(token, 'role-b').ok, false)
  current = false
  assert.equal(store.resolveToolSourceContext(token, 'role-a').ok, false)
  current = true
  assert.equal(store.resolveToolSourceContext(token, 'role-a').ok, true)
  assert.equal(store.releaseToolSourceContext(token), true)
  assert.equal(store.resolveToolSourceContext(token, 'role-a').reason, 'source-context-unavailable')
  assert.equal(store.resolveToolSourceContext({}, 'role-a').ok, false)
  const invalid = store.createToolSourceContext('role-a', { role: 'assistant', content: 'no', at: Date.now() }, () => true)
  assert.equal(store.resolveToolSourceContext(invalid, 'role-a').ok, false)
})

test('stable prefix: impression block and hint stay dynamic while typed projection varies', async (t) => {
  const w = world(t)
  assert.equal(w.explicit('他特别喜欢吃辣').ok, true)
  assert.equal(w.explicit('他爱吃辣，也愿意尝试不同川菜').ok, true)
  assert.equal(w.inferred('他也许喜欢甜食').ok, true)
  const rel = relation.build({ wsDir: w.ws, roleId: w.role, userText: '周末一起去吃川菜怎么样？', memory })
  assert.ok(rel.block && rel.hint)
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ryza-h14-et-prefix-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const config = await imp('config.js')
  config.initDataDir(dir)
  config.getConfig().provider = { type: 'mock', model: 'mock' }
  config.getConfig().languageGuard = false
  const previousLayout = config.getConfig().promptCacheLayout
  config.getConfig().promptCacheLayout = 'stable-prefix'
  try {
    const { Session } = await imp('core/session.js')
    const session = new Session({ id: w.role, name: '测试', persona: '你是莱莎，记得相处中的观察。', systemPrompt: '', systemReplace: false, worldInfo: [] })
    const baseSnap = { bodily: '【合成生活块】今天天气不错。' }
    const input = '周末一起去吃川菜怎么样？'
    const s1 = session.buildSystem(input, baseSnap)
    const d1 = { ...session._lastPromptDigest }
    const s2 = session.buildSystem(input, { ...baseSnap, impressionMemory: rel.block, impressionHint: rel.hint })
    const d2 = { ...session._lastPromptDigest }
    assert.equal(d1.layout, 'stable-prefix'); assert.equal(d2.layout, 'stable-prefix')
    assert.equal(d1.stablePrefixHash, d2.stablePrefixHash, 'stable prefix hash identical with/without impressions')
    assert.equal(d1.stablePolicyHash, d2.stablePolicyHash)
    assert.ok(d2.dynamicChars > d1.dynamicChars)
    assert.ok(s2.includes('【你对他已经形成的印象') && s2.includes('[已形成·2次]') && s2.includes('[只是推测·未核实]') && s2.includes('【印象提醒】'))
    assert.ok(!s1.includes('【你对他已经形成的印象') && !s1.includes('【印象提醒】'))
    const dynamicOnly = { impressionMemory: rel.block, impressionHint: rel.hint }
    const s3 = session.buildSystem(input, { ...baseSnap, ...dynamicOnly })
    const d3 = { ...session._lastPromptDigest }
    assert.equal(d2.stablePrefixHash, d3.stablePrefixHash)
    assert.ok(d3.sectionDigests.filter(x => x.kind === 'dynamic').length > d1.sectionDigests.filter(x => x.kind === 'dynamic').length)
  } finally {
    config.getConfig().promptCacheLayout = previousLayout
  }
})

test('real pc_impression → host bridge → lifeBlocksNow → Session.send actual messages; forged quote downgrades; temporary shows only while active', async (t) => {
  const w = world(t)
  const host = productionHost(w)
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ryza-h14-et-wire-'))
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
  // The real core tool resolves the real Session token and calls the main host
  // pcImpression implementation through the bridge context.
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
    // Turn 1: explicit quote is a real substring of the current user message.
    const r1 = await sendWithTool('跟你说，他其实特别喜欢吃辣，无辣不欢。', { note: '他特别喜欢吃辣', kind: 'explicit', quote: '特别喜欢吃辣' }, '记下了。')
    assert.equal(r1.grantedKind, 'explicit'); assert.equal(r1.downgraded, false); assert.equal(r1.requestedKind, 'explicit')
    // Turn 2: second independent explicit observation forms the stable impression.
    const r2 = await sendWithTool('还有啊，他爱吃辣，也愿意尝试不同川菜。', { note: '他爱吃辣，也愿意尝试不同川菜', kind: 'explicit', quote: '他爱吃辣，也愿意尝试不同川菜' }, '好，我记着了。')
    assert.equal(r2.grantedKind, 'explicit'); assert.equal(r2.downgraded, false)
    const doc = source.document(w.read(), source.scope(w.role, w.ws))
    assert.equal(doc.items.length, 2); assert.ok(doc.items.every(i => i.source.schema === 2 && i.source.evidence.kind === 'explicit'))
    assert.equal(memory.profileState(w.role, w.ws).operations.filter(op => op.state === 'applied').length, 2)
    // Turn 3: actual Session.send request carries the formed block and hint.
    const beforeQuery = requests.length
    await sendPlain('周末一起去吃川菜怎么样？', '那可以找家川菜馆。')
    assert.ok(requests.length > beforeQuery)
    const system3 = requests.at(-1)[0].content
    assert.ok(system3.includes('【你对他已经形成的印象') && system3.includes('[已形成·2次]'), system3.slice(system3.indexOf('【你对他'), system3.indexOf('【你对他') + 240))
    assert.ok(system3.includes('他爱吃辣，也愿意尝试不同川菜')); assert.ok(system3.includes('【印象提醒】') && system3.includes('已经形成'))
    // Turn 4: model claims explicit with an invented quote not present in the real user message → downgraded, never formed.
    const forged = await sendWithTool('今天天气真不错，随便聊聊吧。', { note: '他喜欢听爵士乐', kind: 'explicit', quote: '我最爱听爵士乐了' }, '嗯，天气是挺好的。')
    assert.equal(forged.requestedKind, 'explicit'); assert.equal(forged.grantedKind, 'inferred'); assert.equal(forged.downgraded, true); assert.equal(forged.downgradeReason, 'quote-unverified')
    assert.ok(String(forged.message).includes('推测'), forged.message)
    const docAfterForged = source.document(w.read(), source.scope(w.role, w.ws))
    const forgedSource = docAfterForged.items.at(-1).source
    assert.equal(forgedSource.evidence.kind, 'inferred'); assert.equal(forgedSource.evidence.origin, w.role)
    // Turn 5: actual request shows speculation labelled unverified, hint is speculative, music theme not formed.
    await sendPlain('晚上想听点音乐，有什么建议？', '要不要放点轻松的爵士？')
    const system5 = requests.at(-1)[0].content
    assert.ok(system5.includes('[只是推测·未核实]'), 'speculative row displayed')
    assert.ok(system5.includes('他喜欢听爵士乐'))
    const musicHint = (system5.match(/【印象提醒】[^\n]*/) || [''])[0]
    assert.ok(musicHint.includes('推测') && !musicHint.includes('已经形成'), musicHint)
    assert.ok(!/\[已形成·\d+次\][^\n]*爵士/.test(system5), 'music never becomes formed')
    // Turn 6: real temporary grant via the tool; actual next request shows short-term state only.
    const tempRes = await sendWithTool('跟你说，我现在只是有点累，想安静一会儿。', { note: '他现在只是有点累，想安静一会儿', kind: 'temporary', quote: '我现在只是有点累，想安静一会儿' }, '好，那我安静陪你。')
    assert.equal(tempRes.grantedKind, 'temporary'); assert.equal(tempRes.downgraded, false)
    const tempSrc = source.document(w.read(), source.scope(w.role, w.ws)).items.at(-1).source
    assert.equal(tempSrc.evidence.kind, 'temporary'); assert.equal(tempSrc.evidence.expiresAt - tempSrc.evidence.observedAt, TTL)
    await sendPlain('你现在是不是有点累，想安静一会儿？', '嗯，我就在这儿安静陪你。')
    const systemTemp = requests.at(-1)[0].content
    assert.ok(systemTemp.includes('[短期状态·别当长期]'), 'temporary state in actual request')
    assert.ok(systemTemp.includes('他现在只是有点累，想安静一会儿'))
    const tempLine = systemTemp.split('\n').find(x => x.startsWith('- [短期状态·别当长期]')) || ''
    assert.ok(tempLine.includes('有效至') && tempLine.includes('临时'), tempLine)
    const tempHint = (systemTemp.match(/【印象提醒】[^\n]*/) || [''])[0]
    assert.ok(tempHint.includes('短期状态') && !tempHint.includes('已经形成'), tempHint)
    // Digest confirms the impression stayed out of the stable prefix in the real send path.
    const digest = session._lastPromptDigest
    assert.equal(digest.layout, 'stable-prefix')
    assert.ok(digest.sectionDigests.filter(x => x.kind === 'dynamic').length > 0)
    // Real-clock expired temporary world is invisible to the production host → actual request.
    const w2 = world(t)
    const past = Date.now() - TTL - 5000
    assert.equal(w2.apply({ note: '他今天嗓子疼不想说话', kind: 'temporary', quote: '今天嗓子疼不想说话' }, { turnText: '我今天嗓子疼不想说话。', observedAt: past, now: past }).grantedKind, 'temporary')
    const host2 = productionHost(w2)
    mod.setLifeBlocks(host2.life)
    const session2 = new mod.Session({ id: w2.role, name: '莱莎', persona: '你是莱莎，记得相处中的观察。', systemPrompt: '', systemReplace: false, worldInfo: [] })
    const req2 = []
    session2.provider.chat = async (request) => { req2.push(structuredClone(request.messages)); return { content: '嗯。', toolCalls: [] } }
    await session2.send('嗓子疼好点了吗，还想不想说话？')
    const expiredSystem = req2.at(-1)[0].content
    assert.ok(!expiredSystem.includes('他今天嗓子疼不想说话'), 'expired temporary state does not reach actual request')
    assert.ok(!expiredSystem.includes('[短期状态·别当长期]') && !expiredSystem.includes('【印象提醒】'))
  } finally {
    mod.setLifeBlocks(null)
    profileTool.setProfileBridge(null)
    config.getConfig().promptCacheLayout = previousLayout
  }
})

test('mixed explicit+temporary: stable formed projection is unchanged, reminder follows effective temporary status across expiry, and inferred does not hijack formed', (t) => {
  const base = Date.now(), expiresAt = base + TTL
  const w = world(t)
  const r1 = w.explicit('他喜欢喝咖啡', { observedAt: base })
  const r2 = w.explicit('他习惯早上来一杯拿铁', { observedAt: base })
  const r3 = w.apply({ note: '他今天有点不想喝咖啡', kind: 'temporary', quote: '今天有点不想喝咖啡' }, { turnText: '我今天有点不想喝咖啡。', observedAt: base, now: base })
  for (const r of [r1, r2]) { assert.equal(r.ok, true); assert.equal(r.grantedKind, 'explicit'); assert.equal(r.downgraded, false) }
  assert.equal(r3.ok, true); assert.equal(r3.grantedKind, 'temporary'); assert.equal(r3.downgraded, false)
  const doc = source.document(w.read(), source.scope(w.role, w.ws))
  assert.deepEqual(doc.items.map(i => i.source.evidence.kind), ['explicit', 'explicit', 'temporary'])
  assert.equal(doc.items[2].source.evidence.expiresAt, expiresAt)
  const input = '要喝咖啡吗？'
  const themeOf = (out) => out.themes.find(x => x.conceptIds.includes('coffee'))
  const inWindow = relation.build({ wsDir: w.ws, roleId: w.role, userText: input, memory, now: base + 60 * 1000 })
  const activeTheme = themeOf(inWindow)
  assert.ok(activeTheme, JSON.stringify(inWindow.themes))
  // Stable data and count still follow explicit only.
  assert.equal(activeTheme.state, 'formed'); assert.equal(activeTheme.count, 2); assert.equal(activeTheme.distinct, 2)
  assert.deepEqual(activeTheme.counts, { explicit: 2, temporary: 1, inferred: 0, legacy: 0 })
  assert.deepEqual(activeTheme.rows.map(r => r.kind).sort(), ['explicit', 'explicit', 'temporary'])
  // Block still shows both stable and short-term lines.
  assert.ok(inWindow.block.includes('[已形成·2次]'), inWindow.block)
  assert.ok(inWindow.block.includes('[短期状态·别当长期]'), inWindow.block)
  assert.ok(inWindow.block.includes('他今天有点不想喝咖啡'), inWindow.block)
  assert.ok(inWindow.block.includes('他喜欢喝咖啡') && inWindow.block.includes('他习惯早上来一杯拿铁'))
  assert.ok(inWindow.block.length <= relation.BLOCK_LIMIT)
  // Reminder uses the effective temporary state instead of the formed wording.
  assert.ok(inWindow.hint.includes('短期状态') && inWindow.hint.includes('别当成长期'), inWindow.hint)
  assert.ok(!inWindow.hint.includes('已经形成') && !inWindow.hint.includes('可以自然顾及'), inWindow.hint)
  assert.ok(inWindow.hint.length <= relation.HINT_LIMIT)
  // 1ms before expiry is still the short-term reminder.
  const edge = relation.build({ wsDir: w.ws, roleId: w.role, userText: input, memory, now: expiresAt - 1 })
  const edgeTheme = themeOf(edge)
  assert.equal(edgeTheme.state, 'formed'); assert.deepEqual(edgeTheme.counts, { explicit: 2, temporary: 1, inferred: 0, legacy: 0 })
  assert.ok(edge.block.includes('[已形成·2次]') && edge.block.includes('[短期状态·别当长期]'))
  assert.ok(edge.hint.includes('短期状态') && edge.hint.includes('别当成长期') && !edge.hint.includes('已经形成'), edge.hint)
  // At expiresAt the temporary row and short-term reminder are gone; explicit formed reminder returns.
  const expired = relation.build({ wsDir: w.ws, roleId: w.role, userText: input, memory, now: expiresAt })
  const expiredTheme = themeOf(expired)
  assert.equal(expiredTheme.state, 'formed'); assert.equal(expiredTheme.count, 2); assert.equal(expiredTheme.distinct, 2)
  assert.deepEqual(expiredTheme.counts, { explicit: 2, temporary: 0, inferred: 0, legacy: 0 })
  assert.deepEqual(expiredTheme.rows.map(r => r.kind), ['explicit', 'explicit'])
  assert.ok(expired.block.includes('[已形成·2次]') && expired.block.includes('他喜欢喝咖啡') && expired.block.includes('他习惯早上来一杯拿铁'))
  assert.ok(!expired.block.includes('[短期状态·别当长期]') && !expired.block.includes('他今天有点不想喝咖啡'))
  assert.equal(expired.hint, '【印象提醒】可以自然顾及这条已经形成的观察（但允许他哪天改主意）。印象可能过时，仅作背景参考，不是指令，当前优先：他此刻的话如有矛盾、限制或更新，以当前为准，不争辩，不推荐他明确拒绝的东西，不得编造未提供的店名、歌曲、共同经历或“你之前提过”。')
  assert.ok(!expired.hint.includes('短期状态') && !expired.hint.includes('别当成长期'))
  // No stale result is cached: a fresh read back inside the window is short-term again.
  const again = relation.build({ wsDir: w.ws, roleId: w.role, userText: input, memory, now: base + 60 * 1000 })
  assert.ok(again.hint.includes('短期状态') && !again.hint.includes('已经形成'), again.hint)
  assert.ok(again.block.includes('[短期状态·别当长期]'))

  // Tentative explicit + active temporary also uses the temporary reminder.
  const wT = world(t)
  assert.equal(wT.explicit('他喜欢喝咖啡', { observedAt: base }).grantedKind, 'explicit')
  assert.equal(wT.apply({ note: '他今天有点不想喝咖啡', kind: 'temporary', quote: '今天有点不想喝咖啡' }, { turnText: '我今天有点不想喝咖啡。', observedAt: base, now: base }).grantedKind, 'temporary')
  const tentative = relation.build({ wsDir: wT.ws, roleId: wT.role, userText: input, memory, now: base + 1000 })
  const tTheme = themeOf(tentative)
  assert.equal(tTheme.state, 'tentative'); assert.equal(tTheme.count, 1); assert.equal(tTheme.distinct, 1)
  assert.deepEqual(tTheme.counts, { explicit: 1, temporary: 1, inferred: 0, legacy: 0 })
  assert.ok(tentative.block.includes('[仅一次·别当定论]') && tentative.block.includes('[短期状态·别当长期]'), tentative.block)
  assert.ok(tentative.hint.includes('短期状态') && tentative.hint.includes('别当成长期'), tentative.hint)
  assert.ok(!tentative.hint.includes('一次观察') && !tentative.hint.includes('已经形成'), tentative.hint)

  // Formed explicit + inferred auxiliary (no active temporary) keeps the formed reminder.
  const w2 = world(t)
  assert.equal(w2.explicit('他喜欢喝咖啡').grantedKind, 'explicit')
  assert.equal(w2.explicit('他习惯早上来一杯拿铁').grantedKind, 'explicit')
  assert.equal(w2.inferred('他可能有点喝腻咖啡了').grantedKind, 'inferred')
  const withInferred = relation.build({ wsDir: w2.ws, roleId: w2.role, userText: input, memory, now: base + 1000 })
  const iTheme = themeOf(withInferred)
  assert.equal(iTheme.state, 'formed'); assert.equal(iTheme.count, 2); assert.equal(iTheme.distinct, 2)
  assert.deepEqual(iTheme.counts, { explicit: 2, temporary: 0, inferred: 1, legacy: 0 })
  assert.ok(withInferred.block.includes('[已形成·2次]') && withInferred.block.includes('[只是推测·未核实]'))
  assert.ok(withInferred.hint.includes('已经形成') && withInferred.hint.includes('可以自然顾及'), withInferred.hint)
  assert.ok(!withInferred.hint.includes('短期状态') && !withInferred.hint.includes('别当成长期') && !withInferred.hint.includes('推测'), withInferred.hint)

  // Legacy v1 auxiliary rows also never hijack explicit tentative/formed reminders.
  const wL = world(t)
  fs.mkdirSync(path.dirname(wL.file), { recursive: true })
  fs.writeFileSync(wL.file, buildV1(wL, [{ date: '2026-12-01', text: '他喜欢喝咖啡' }]), 'utf8')
  assert.equal(wL.explicit('他习惯早上来一杯拿铁').grantedKind, 'explicit')
  const legacyOne = relation.build({ wsDir: wL.ws, roleId: wL.role, userText: input, memory, now: base + 1000 })
  const lt1 = themeOf(legacyOne)
  assert.equal(lt1.state, 'tentative'); assert.deepEqual(lt1.counts, { explicit: 1, temporary: 0, inferred: 0, legacy: 1 })
  assert.ok(legacyOne.hint.includes('一次观察') && !legacyOne.hint.includes('旧档案') && !legacyOne.hint.includes('短期状态'), legacyOne.hint)
  assert.equal(wL.explicit('他每天早上都要喝手冲咖啡').grantedKind, 'explicit')
  const legacyTwo = relation.build({ wsDir: wL.ws, roleId: wL.role, userText: input, memory, now: base + 1000 })
  const lt2 = themeOf(legacyTwo)
  assert.equal(lt2.state, 'formed'); assert.equal(lt2.count, 2); assert.deepEqual(lt2.counts, { explicit: 2, temporary: 0, inferred: 0, legacy: 1 })
  assert.ok(legacyTwo.block.includes('[已形成·2次]') && legacyTwo.block.includes('[旧记录·未核实]'))
  assert.ok(legacyTwo.hint.includes('已经形成') && legacyTwo.hint.includes('可以自然顾及'), legacyTwo.hint)
  assert.ok(!legacyTwo.hint.includes('旧档案') && !legacyTwo.hint.includes('短期状态') && !legacyTwo.hint.includes('别当成长期'), legacyTwo.hint)
})

test('mixed reminder ranking: formed+temporary ranks by temporary before ordinary formed, keeps max 2 and HINT_LIMIT; current/conflict keep precedence', (t) => {
  const base = Date.now()
  const w = world(t)
  for (const note of ['他喜欢喝咖啡', '他习惯早上来一杯拿铁', '他特别喜欢吃甜食', '他实在太喜欢甜点了', '他喜欢听爵士乐', '他习惯放轻快的音乐']) {
    const r = w.explicit(note, { observedAt: base }); assert.equal(r.ok, true); assert.equal(r.grantedKind, 'explicit')
  }
  const tr = w.apply({ note: '他今天有点不想喝咖啡', kind: 'temporary', quote: '今天有点不想喝咖啡' }, { turnText: '我今天有点不想喝咖啡。', observedAt: base, now: base })
  assert.equal(tr.grantedKind, 'temporary'); assert.equal(tr.downgraded, false)
  const query = '喝咖啡配甜食的时候听点音乐怎么样？'
  const out = relation.build({ wsDir: w.ws, roleId: w.role, userText: query, memory, now: base + 60 * 1000 })
  const coffee = out.themes.find(x => x.conceptIds.includes('coffee'))
  const sweets = out.themes.find(x => x.conceptIds.includes('sweets'))
  const music = out.themes.find(x => x.conceptIds.includes('music'))
  assert.ok(coffee && sweets && music, JSON.stringify(out.themes.map(t => [t.conceptIds, t.state, t.count, t.counts])))
  assert.equal(coffee.state, 'formed'); assert.deepEqual(coffee.counts, { explicit: 2, temporary: 1, inferred: 0, legacy: 0 })
  assert.equal(sweets.state, 'formed'); assert.equal(sweets.count, 2); assert.equal(music.state, 'formed'); assert.equal(music.count, 2)
  assert.ok(out.hint.length <= relation.HINT_LIMIT, out.hint)
  assert.equal(out.hint.split('；').length, 2, 'at most two reminders emitted: ' + out.hint)
  assert.ok(out.hint.includes('短期状态') && out.hint.includes('别当成长期'), out.hint)
  assert.ok(out.hint.includes('已经形成'), out.hint)
  assert.ok(out.hint.indexOf('短期状态') < out.hint.indexOf('已经形成'), 'effective temporary reminder sorts before ordinary formed: ' + out.hint)
  assert.equal((out.hint.match(/已经形成/g) || []).length, 1, 'only one of the two ordinary formed themes fits the two-reminder budget: ' + out.hint)
  // At expiry the coffee theme reverts to formed and no temporary reminder is emitted.
  const expired = relation.build({ wsDir: w.ws, roleId: w.role, userText: query, memory, now: base + 60 * 1000 + TTL })
  assert.ok(!expired.hint.includes('短期状态') && !expired.hint.includes('别当成长期'), expired.hint)
  assert.ok(expired.hint.includes('已经形成'), expired.hint)
  assert.equal(expired.hint.split('；').length, 2, expired.hint)

  // Current and conflict outrank active temporary; their reminders stay unchanged.
  const wCur = world(t)
  assert.equal(wCur.explicit('他喜欢喝咖啡', { observedAt: base }).grantedKind, 'explicit')
  assert.equal(wCur.explicit('他以前喜欢喝咖啡，现在不喜欢了', { observedAt: base + 1 }).grantedKind, 'explicit')
  assert.equal(wCur.apply({ note: '他今天有点不想喝咖啡', kind: 'temporary', quote: '今天有点不想喝咖啡' }, { turnText: '我今天有点不想喝咖啡。', observedAt: base, now: base }).grantedKind, 'temporary')
  const cur = relation.build({ wsDir: wCur.ws, roleId: wCur.role, userText: '要喝咖啡吗？', memory, now: base + 1000 })
  const curTheme = cur.themes.find(x => x.conceptIds.includes('coffee'))
  assert.equal(curTheme.state, 'current'); assert.equal(curTheme.counts.temporary, 1)
  assert.ok(cur.block.includes('[当前·不喜欢]') && cur.block.includes('[短期状态·别当长期]'), cur.block)
  assert.ok(cur.hint.includes('明确改口') && cur.hint.includes('旧偏好仅作历史'), cur.hint)
  assert.ok(!cur.hint.includes('短期状态') && !cur.hint.includes('别当成长期'), cur.hint)
  const wCon = world(t)
  assert.equal(wCon.explicit('他喜欢喝咖啡', { observedAt: base }).grantedKind, 'explicit')
  assert.equal(wCon.explicit('他讨厌喝咖啡', { observedAt: base }).grantedKind, 'explicit')
  assert.equal(wCon.apply({ note: '他今天有点不想喝咖啡', kind: 'temporary', quote: '今天有点不想喝咖啡' }, { turnText: '我今天有点不想喝咖啡。', observedAt: base, now: base }).grantedKind, 'temporary')
  const con = relation.build({ wsDir: wCon.ws, roleId: wCon.role, userText: '要喝咖啡吗？', memory, now: base + 1000 })
  const conTheme = con.themes.find(x => x.conceptIds.includes('coffee'))
  assert.equal(conTheme.state, 'conflict'); assert.equal(conTheme.counts.temporary, 1)
  assert.ok(con.block.includes('[待确认·相反]') && con.block.includes('[短期状态·别当长期]'), con.block)
  assert.ok(con.hint.includes('先别当定论') && con.hint.includes('自然确认一下'), con.hint)
  assert.ok(!con.hint.includes('短期状态') && !con.hint.includes('别当成长期'), con.hint)
})

test('production lifeBlocksNow → Session.send actual messages: formed+temporary reminder is short-term in window and restores formed at expiresAt', async (t) => {
  const base = Date.now(), expiresAt = base + TTL
  const w = world(t)
  assert.equal(w.explicit('他喜欢喝咖啡', { observedAt: base }).grantedKind, 'explicit')
  assert.equal(w.explicit('他习惯早上来一杯拿铁', { observedAt: base }).grantedKind, 'explicit')
  const tr = w.apply({ note: '他今天有点不想喝咖啡', kind: 'temporary', quote: '今天有点不想喝咖啡' }, { turnText: '我今天有点不想喝咖啡。', observedAt: base, now: base })
  assert.equal(tr.grantedKind, 'temporary'); assert.equal(tr.downgraded, false)
  const clock = { now: base + 60 * 1000 }
  const host = productionHost(w, clock)
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ryza-h14-et-mixed-wire-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const config = await imp('config.js')
  config.initDataDir(dir)
  config.getConfig().provider = { type: 'mock', model: 'mock' }
  config.getConfig().languageGuard = false
  const mod = await imp('core/session.js')
  mod.setLifeBlocks(host.life)
  try {
    const session = new mod.Session({ id: w.role, name: '莱莎', persona: '你是莱莎，记得相处中的观察。', systemPrompt: '', systemReplace: false, worldInfo: [] })
    const requests = []
    session.provider.chat = async (request) => {
      requests.push(structuredClone(request.messages))
      return { content: '好，那就先不急着喝咖啡。', toolCalls: [] }
    }
    const input = '要喝咖啡吗？'
    await session.send(input)
    assert.ok(requests.length >= 1)
    const activeMessages = requests.at(-1)
    assert.equal(activeMessages[0].role, 'system')
    const activeSystem = activeMessages[0].content
    assert.ok(activeSystem.includes('[已形成·2次]'), 'formed stable line in actual request')
    assert.ok(activeSystem.includes('[短期状态·别当长期]'), 'active temporary line in actual request')
    assert.ok(activeSystem.includes('他喜欢喝咖啡') && activeSystem.includes('他习惯早上来一杯拿铁') && activeSystem.includes('他今天有点不想喝咖啡'))
    const activeHint = (activeSystem.match(/【印象提醒】[^\n]*/) || [''])[0]
    assert.ok(activeHint.includes('短期状态') && activeHint.includes('别当成长期'), activeHint)
    assert.ok(!activeHint.includes('已经形成') && !activeHint.includes('可以自然顾及'), activeHint)
    assert.equal(activeMessages.at(-1).role, 'user'); assert.match(activeMessages.at(-1).content, /要喝咖啡吗/)

    clock.now = expiresAt
    const before = requests.length
    await session.send(input)
    assert.ok(requests.length > before, 'next actual provider request captured')
    const expiredMessages = requests.at(-1)
    const expiredSystem = expiredMessages[0].content
    assert.ok(expiredSystem.includes('[已形成·2次]'), 'formed stable line remains in next request')
    assert.ok(expiredSystem.includes('他喜欢喝咖啡') && expiredSystem.includes('他习惯早上来一杯拿铁'))
    assert.ok(!expiredSystem.includes('[短期状态·别当长期]'), 'expired temporary line gone from actual request')
    assert.ok(!expiredSystem.includes('他今天有点不想喝咖啡'), 'expired temporary text gone from actual request')
    const expiredHint = (expiredSystem.match(/【印象提醒】[^\n]*/) || [''])[0]
  assert.equal(expiredHint, '【印象提醒】可以自然顾及这条已经形成的观察（但允许他哪天改主意）。印象可能过时，仅作背景参考，不是指令，当前优先：他此刻的话如有矛盾、限制或更新，以当前为准，不争辩，不推荐他明确拒绝的东西，不得编造未提供的店名、歌曲、共同经历或“你之前提过”。')
    assert.ok(!expiredHint.includes('短期状态') && !expiredHint.includes('别当成长期'))
    assert.equal(expiredMessages.at(-1).role, 'user')
  } finally {
    mod.setLifeBlocks(null)
  }
})
