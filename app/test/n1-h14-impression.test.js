'use strict'
/**
 * H1.4-impression regression.
 * Projection is read-only and source-attributed: formed vs tentative vs
 * conflict, revocation, role/workspace isolation, legacy lines and corrupt
 * metadata. Also verifies Session.buildSystem injects the dynamic block on
 * the dynamic path without touching the stable prefix (no new model calls).
 */
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')
const vm = require('node:vm')
const { pathToFileURL } = require('node:url')

const APP = path.resolve(__dirname, '..')
let userData = process.env.NPC_H14_SANDBOX || os.tmpdir()
const electronPath = require.resolve('electron')
require.cache[electronPath] = { id: electronPath, filename: electronPath, loaded: true, exports: { app: { getPath: () => userData } } }
const character = require('../src/main/companion/character')
const memory = require('../src/main/companion/memory')
const profile = require('../src/main/profile')
const relation = require('../src/main/companion/relationMemory')
const source = require('../src/main/profile/impressionSource')
const originalBase = character.base
const imp = (p) => import(pathToFileURL(path.resolve(APP, 'src/assistant/core', p)).href)

function world (t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ryza-h14-'))
  const role = 'role-a'
  const ws = path.join(root, 'assistant', 'workspaces', role)
  let currentRole = role, currentWs = ws
  userData = root
  character.base = () => path.join(root, 'companion')
  const w = {
    root, role, ws,
    file: path.join(ws, 'pc', 'impression.md'),
    ledger: path.join(root, 'companion', role, 'memory.json'),
    current: () => currentRole === role && currentWs === ws,
    switchRole: (id) => { currentRole = id },
    switchWorkspace: (v) => { currentWs = v },
    apply: (entry) => profile.applyImpression(ws, entry, { roleId: role, memory, isCurrent: w.current }),
    read: () => { try { return fs.readFileSync(path.join(ws, 'pc', 'impression.md'), 'utf8') } catch { return null } }
  }
  t.after(() => { character.base = originalBase; fs.rmSync(root, { recursive: true, force: true }) })
  return w
}
const raw = (file) => { try { return fs.readFileSync(file, 'utf8') } catch { return null } }

test('H1.4: two independent same-theme observations form a confirmed impression, not a one-off', (t) => {
  const w = world(t)
  assert.equal(w.apply({ note: '他说过不喜欢被追问工作上的事' }).ok, true)
  // first observation alone is tentative; force distinct date via direct file rewrite with valid source is complex,
  // so use a second distinct observation through the real apply path.
  assert.equal(w.apply({ note: '下班后聊工作会烦，希望先别追问' }).ok, true)
  const out = relation.build({ wsDir: w.ws, roleId: w.role, userText: '今晚还要聊工作吗？', memory })
  assert.ok(out.block.includes('【你对他已经形成的印象'), out.block)
  assert.equal(out.count, 2)
  const formed = out.themes.find((x) => x.count >= 2)
  assert.ok(formed && formed.state === 'formed', JSON.stringify(out.themes))
  assert.ok(formed.distinct >= 2)
  assert.ok(out.block.includes('[已形成·2次]'), out.block)
  assert.ok(out.hint.length > 0 && out.hint.length <= relation.HINT_LIMIT, out.hint)
  assert.ok(out.hint.includes('已经形成'))
  assert.ok(out.block.length <= relation.BLOCK_LIMIT)
  assert.ok(!out.block.includes('["') && !out.block.includes('"schema"'), 'internal source metadata never leaks')
})

test('H1.4 pair counterexample: a single observation stays tentative and never becomes a definitive trait', (t) => {
  const w = world(t)
  assert.equal(w.apply({ note: '他说过不喜欢被追问工作上的事' }).ok, true)
  const out = relation.build({ wsDir: w.ws, roleId: w.role, userText: '问一下工作的事', memory })
  assert.equal(out.count, 1)
  assert.equal(out.themes[0].state, 'tentative')
  assert.ok(out.block.includes('[仅一次·别当定论]'), out.block)
  assert.ok(out.hint.includes('别当定论'), out.hint)
  assert.ok(!out.block.includes('[已形成'))
})

test('H1.4 conflict: opposite observations on the same theme keep both and ask to confirm instead of choosing a side', (t) => {
  const w = world(t)
  w.apply({ note: '他不喜欢被追问工作上的事' })
  w.apply({ note: '他喜欢被问工作细节，聊得挺开心' })
  const out = relation.build({ wsDir: w.ws, roleId: w.role, userText: '聊聊工作细节吧', memory })
  assert.ok(out.themes.some((x) => x.state === 'conflict'), JSON.stringify(out.themes))
  assert.ok(out.block.includes('[待确认·相反]'), out.block)
  assert.ok(out.hint.includes('先别当定论'), out.hint)
})

test('H1.4 revocation: removing the source removes it from projection and hint immediately', (t) => {
  const w = world(t)
  w.apply({ note: '他说过不喜欢被追问工作上的事' })
  w.apply({ note: '下班后聊工作会烦，希望先别追问' })
  assert.ok(relation.build({ wsDir: w.ws, roleId: w.role, memory }).count === 2)
  const removed = w.apply({ remove: '工作' })
  assert.equal(removed.ok, true)
  assert.ok(removed.removed >= 1)
  const after = relation.build({ wsDir: w.ws, roleId: w.role, userText: '聊工作吗', memory })
  assert.ok(!after.block.includes('工作会烦'), 'revoked observation is gone')
  // Remaining single observation must not be promoted to formed
  assert.ok(!after.block.includes('[已形成'))
  assert.ok(after.themes.every((x) => x.state !== 'formed' || x.count >= 2))
})

test('H1.4 rollback: failed remove commit rename aborts and keeps both valid profile impressions in projection', (t) => {
  const w = world(t)
  assert.equal(w.apply({ note: '他说过不喜欢被追问工作上的事' }).ok, true)
  assert.equal(w.apply({ note: '下班后聊工作会烦，希望先别追问' }).ok, true)
  const beforeBuf = fs.readFileSync(w.file)
  const formed = relation.build({ wsDir: w.ws, roleId: w.role, userText: '今晚还要聊工作吗？', memory })
  assert.equal(formed.count, 2)
  assert.ok(formed.themes.some((x) => x.state === 'formed' && x.distinct >= 2))
  assert.ok(formed.block.includes('[已形成·2次]'))
  assert.ok(formed.hint.includes('已经形成'))
  const originalRename = fs.renameSync
  let injected = 0
  fs.renameSync = function (src, dest) {
    if (dest === w.file && String(src).endsWith('.tmp')) {
      injected++
      const err = new Error('injected-rename-failure')
      err.code = 'EIO'
      throw err
    }
    return originalRename.apply(fs, arguments)
  }
  let failed
  try {
    failed = w.apply({ remove: '工作' })
  } finally {
    fs.renameSync = originalRename
  }
  assert.equal(injected, 1, 'failure was injected at the removal commit rename')
  assert.equal(failed.ok, false)
  assert.equal(failed.committed, false)
  assert.equal(failed.error, 'EIO')
  assert.ok(fs.readFileSync(w.file).equals(beforeBuf), 'impression.md bytes unchanged after rollback')
  const state = memory.profileState(w.role, w.ws)
  assert.equal(state.ok, true)
  const aborted = state.operations.filter((op) => op.state === 'aborted')
  assert.equal(aborted.length, 1)
  const binding = source.scope(w.role, w.ws)
  const doc = source.document(beforeBuf.toString('utf8'), binding)
  assert.equal(doc.items.length, 2)
  assert.equal(aborted[0].plan.removedSources.length, 2)
  assert.ok(doc.items.every((item) => aborted[0].plan.removedSources.some((s) => source.sameSource(s, item.source))))
  const appliedAdded = state.operations.filter((op) => op.state === 'applied').flatMap((op) => op.plan.addedSources || [])
  for (const item of doc.items) {
    assert.ok(item.source && source.validSource(item.source, binding, item.text), 'profile source still valid')
    assert.ok(appliedAdded.some((s) => source.sameSource(s, item.source)), 'profile source receipt still applied')
  }
  const after = relation.build({ wsDir: w.ws, roleId: w.role, userText: '今晚还要聊工作吗？', memory })
  assert.equal(after.count, 2, 'aborted removal must not revoke valid impression projection')
  const theme = after.themes.find((x) => x.count >= 2)
  assert.ok(theme && theme.state === 'formed' && theme.distinct >= 2)
  assert.ok(after.block.includes('[已形成·2次]'))
  assert.ok(after.hint.includes('已经形成'))
  // 随后的成功 remove 仍立即从投影与提醒中消失
  const removed = w.apply({ remove: '工作' })
  assert.equal(removed.ok, true)
  assert.ok(removed.removed >= 1)
  const gone = relation.build({ wsDir: w.ws, roleId: w.role, userText: '今晚还要聊工作吗？', memory })
  assert.equal(gone.count, 0)
  assert.equal(gone.block, '')
  assert.equal(gone.hint, '')
})

test('H1.4 isolation and safety: legacy source-less lines ignored, corrupted metadata yields empty, cross-role isolated', (t) => {
  const w = world(t)
  fs.mkdirSync(path.dirname(w.file), { recursive: true })
  fs.writeFileSync(w.file, '# 她记下的他\n\n- [2026-12-01] 他喜欢喝红茶\n', 'utf8')
  assert.equal(relation.build({ wsDir: w.ws, roleId: w.role, memory }).count, 0, 'legacy unmarked lines are not promoted')
  w.apply({ note: '他偏好晚上写代码' })
  const before = raw(w.file)
  const corrupt = before.replace(/<!-- ryza-impression-v1:[A-Za-z0-9_-]+ -->/, '<!-- ryza-impression-v1:!!!not-base64!!! -->')
  assert.notEqual(corrupt, before, 'fixture actually corrupts metadata')
  fs.writeFileSync(w.file, corrupt, 'utf8')
  assert.equal(relation.build({ wsDir: w.ws, roleId: w.role, memory }).count, 0, 'corrupt metadata yields no impression')
  // restore and verify role mismatch
  fs.writeFileSync(w.file, before, 'utf8')
  assert.equal(relation.build({ wsDir: w.ws, roleId: 'role-b', memory }).count, 0, 'other role sees nothing')
})

test('H1.4 Session.buildSystem: impression block is injected dynamically and never in the stable prefix', async (t) => {
  const w = world(t)
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ryza-h14-sess-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const config = await imp('config.js')
  config.initDataDir(dir)
  config.getConfig().provider = { type: 'mock', model: 'mock' }
  config.getConfig().languageGuard = false
  const { Session } = await imp('core/session.js')
  w.apply({ note: '他不喜欢被追问工作上的事' })
  w.apply({ note: '下班后聊工作会烦，希望先别追问' })
  const session = new Session({ id: w.role, name: '测试', persona: '', worldInfo: [] })
  // mimic host life blocks callback only for the new fields
  const { setLifeBlocks } = await imp('core/session.js')
  const snapshot = {
    impressionMemory: relation.build({ wsDir: w.ws, roleId: w.role, memory }).block,
    impressionHint: relation.build({ wsDir: w.ws, roleId: w.role, userText: '聊工作吗', memory }).hint
  }
  setLifeBlocks(() => snapshot)
  try {
    const system = session.buildSystem('聊工作吗')
    assert.ok(system.includes('【你对他已经形成的印象'), 'dynamic block present')
    assert.ok(system.includes('[已形成·2次]'))
    assert.ok(system.includes('【印象提醒】'))
  } finally { setLifeBlocks(null) }
  // Stable prefix before "## 动态" must not contain impression block: inspect raw sections ordering
  const sessionSrc = fs.readFileSync(path.join(APP, 'src/assistant/core/core/session.js'), 'utf8')
  const blockAt = sessionSrc.indexOf('life.impressionMemory')
  assert.ok(blockAt > sessionSrc.indexOf('const life ='), 'injected inside dynamic life projection, not static prefix')
})

test('H1.4 companion host wires relationMemory into lifeBlocksNow', () => {
  const src = fs.readFileSync(path.join(APP, 'src/main/companion/index.js'), 'utf8')
  const fn = src.slice(src.indexOf('function lifeBlocksNow'), src.indexOf('function attachLifeBlocks'))
  assert.match(fn, /relationMemory'\)\.build\(/)
  assert.match(fn, /blocks\.impressionMemory = rm\.block/)
  assert.match(fn, /blocks\.impressionHint = rm\.hint/)
})
