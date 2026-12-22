'use strict'
/**
 * H1.7-interaction-pref-integrity: active durable preferences survive capacity
 * trimming, revoking a temporary overlay restores its baseline, and one main
 * chat utterance produces one authoritative preference receipt/write.
 */
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const vm = require('node:vm')

const APP = path.resolve(__dirname, '..')
const pref = require('../src/main/companion/interactionPref')
const DAY = 86400000
const T = 1700000000000
const tmp = t => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'ryza-h17-pref-integrity-'))
  t.after(() => fs.rmSync(ws, { recursive: true, force: true }))
  return ws
}
const applyText = (ws, text, now) => {
  const got = pref.extract(text, { items: pref.load(ws).items, now })
  assert.equal(got.length, 1, 'fixture phrase extracts one preference: ' + text)
  return pref.apply(ws, got[0], { source: 'chat', now })
}

test('revoking a temporary overlay restores its durable baseline in every scene and remains restored after expiry', t => {
  const ws = tmp(t)
  const base = applyText(ws, '以后一直多说一点', T)
  assert.equal(base.added.retention, 'until-superseded')
  const overlay = applyText(ws, '最近工作时安静一点', T + DAY)
  assert.equal(overlay.added.scope, 'proactive')
  assert.equal(overlay.added.action, 'less')
  assert.equal(overlay.added.scene, 'work')
  assert.equal(overlay.added.retention, 'temporary')
  assert.equal(pref.allows(ws, 'proactive', T + 2 * DAY, { scene: 'work' }).level, 'less')
  assert.equal(pref.allows(ws, 'proactive', T + 2 * DAY, { scene: 'leisure' }).level, 'more')

  const revoke = pref.extract('算了，当我没说过', { items: pref.load(ws).items, now: T + 2 * DAY })[0]
  assert.equal(revoke.action, 'reset')
  assert.equal(revoke.scene, 'work')
  assert.equal(revoke.retention, 'temporary')
  const reset = pref.apply(ws, revoke, { source: 'chat', now: T + 2 * DAY })
  assert.equal(reset.ok, true)
  assert.equal(pref.allows(ws, 'proactive', T + 3 * DAY, { scene: 'work' }).level, 'more')
  assert.equal(pref.allows(ws, 'proactive', T + 3 * DAY, { scene: 'leisure' }).level, 'more')
  const items = pref.load(ws).items
  assert.equal(items.find(x => x.id === base.added.id).supersededBy, '', 'durable baseline is not retired by temporary revocation')
  assert.ok(items.find(x => x.id === overlay.added.id).supersededBy, 'temporary overlay is retired')
  assert.equal(pref.allows(ws, 'proactive', T + 62 * DAY, { scene: 'work' }).level, 'more', 'baseline survives reset expiry')
  assert.equal(pref.allows(ws, 'proactive', T + 62 * DAY, { scene: 'any' }).level, 'more')
})

test('explicit revoke of a durable baseline still restores default beyond both windows (paired control)', t => {
  const ws = tmp(t)
  applyText(ws, '以后一直多说一点', T)
  const revoke = pref.extract('算了，当我没说过', { items: pref.load(ws).items, now: T + 1 })[0]
  assert.equal(revoke.retention, 'until-superseded')
  pref.apply(ws, revoke, { now: T + 1 })
  assert.equal(pref.allows(ws, 'proactive', T + 2 * DAY).level, 'normal')
  assert.equal(pref.allows(ws, 'proactive', T + 62 * DAY).level, 'normal')
})

test('capacity trim keeps active durable baseline plus newest temporary overlay and remains bounded at 40', t => {
  const ws = tmp(t)
  const base = applyText(ws, '以后一直多说一点', T)
  for (let i = 0; i < 45; i++) {
    const result = pref.apply(ws, {
      scope: 'proactive', action: 'less', scene: 'any', retention: 'temporary',
      label: '临时安静 ' + i, evidence: '最近安静一点 #' + i
    }, { source: 'chat', now: T + 1000 + i })
    assert.equal(result.ok, true)
  }
  const items = pref.load(ws).items
  assert.ok(items.length <= pref.MAX_ITEMS)
  assert.ok(items.some(x => x.id === base.added.id && !x.supersededBy), 'active durable baseline survives 45 later overlays')
  assert.equal(pref.allows(ws, 'proactive', T + 5000).level, 'less', 'newest temporary overlay still wins while active')
  assert.equal(pref.allows(ws, 'proactive', T + 62 * DAY).level, 'more', 'after temporary expiry the retained baseline returns')
})

test('production noteInteractionPreference returns receipt, writes one record, and repeated identical request is idempotent', t => {
  const ws = tmp(t)
  const src = fs.readFileSync(path.join(APP, 'src/main/companion/index.js'), 'utf8')
  const start = src.indexOf('function noteInteractionPreference (')
  const end = src.indexOf('\n}\n\nfunction noteOwnActivityIntent', start) + 2
  assert.ok(start >= 0 && end > start)
  const sandbox = {
    curWsDir: ws,
    require: id => id === '../../shared/memoryRevision.cjs' ? require('../src/shared/memoryRevision.cjs')
      : id === './interactionPref' ? pref : (() => { throw new Error('unused ' + id) })()
  }
  vm.createContext(sandbox)
  vm.runInContext(src.slice(start, end) + '\nthis.note = noteInteractionPreference;', sandbox)
  const first = sandbox.note('以后一直多说一点', ws)
  assert.equal(first.workspace, ws)
  assert.equal(first.items.length, 1)
  assert.equal(first.items[0].receipt.committed, true)
  assert.equal(pref.load(ws).items.length, 1)
  const raw = fs.readFileSync(path.join(ws, pref.FILE), 'utf8')
  const second = sandbox.note('以后一直多说一点', ws)
  assert.equal(second.items.length, 1)
  assert.equal(second.items[0].receipt.skipped, true)
  assert.equal(second.items[0].receipt.committed, false)
  assert.equal(fs.readFileSync(path.join(ws, pref.FILE), 'utf8'), raw, 'repeat does not add a duplicate or refresh TTL')
})

test('assistant preference fragment consumes early receipt without second apply; failed early receipt stays failed', t => {
  const src = fs.readFileSync(path.join(APP, 'src/main/assistant/index.js'), 'utf8')
  const start = src.indexOf("    const pref = require('../companion/interactionPref')")
  const end = src.indexOf('    /* 0.89.0 A2', start)
  assert.ok(start >= 0 && end > start)
  const fragment = src.slice(start, end)
  assert.ok(src.includes('prefReceipt = require(\'../companion\').onUserSpoke(t, { channel, workspace: turnScope.workspace })'))

  const run = (ws, receipt) => {
    const notices = [], logs = []
    let applies = 0
    const observed = {
      ...pref,
      load: wsArg => pref.load(wsArg),
      apply: (...args) => { applies++; return pref.apply(...args) },
      allows: (...args) => pref.allows(...args),
      sceneNow: (...args) => pref.sceneNow(...args)
    }
    vm.runInNewContext(fragment, {
      t: '以后一直多说一点', turnScope: { workspace: ws }, prefReceipt: receipt,
      session: { pushNotice: n => notices.push(String(n)) }, log: m => logs.push(String(m)),
      require: id => { assert.equal(id, '../companion/interactionPref'); return observed }
    })
    return { notices, logs, applies }
  }
  const ws = tmp(t)
  const item = pref.extract('以后一直多说一点', { items: [], now: T })[0]
  const ok = run(ws, { workspace: ws, items: [{ item, receipt: { ok: true, committed: true } }], loadError: '' })
  assert.equal(ok.applies, 0, 'early committed receipt is authoritative; no second write')
  assert.ok(ok.logs.some(x => x.includes('相处偏好')))
  assert.ok(!ok.notices.some(x => x.includes('尚未可靠保存')))
  const failed = run(ws, { workspace: ws, items: [{ item, receipt: { ok: false, committed: false, error: 'EIO' } }], loadError: '' })
  assert.equal(failed.applies, 0)
  assert.ok(failed.notices.some(x => x.includes('尚未可靠保存')))
  assert.ok(failed.logs.some(x => x.includes('未保存') && x.includes('EIO')))
  assert.ok(!failed.logs.some(x => x.startsWith('[chat] 相处偏好:')))
})
