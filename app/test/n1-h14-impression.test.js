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
const crypto = require('node:crypto')
const vm = require('node:vm')
const { pathToFileURL } = require('node:url')
const { createRequire } = require('node:module')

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
const sha = (value) => crypto.createHash('sha256').update(String(value)).digest('hex')
const imp = (p) => import(pathToFileURL(path.resolve(APP, 'src/assistant/core', p)).href)
const companionRequire = createRequire(path.join(APP, 'src/main/companion/index.js'))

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
    clock: Date.now() - 1000,
    prov: (turnText, observedAt = w.clock, roleId = role) => ({ v: 1, roleId, turnText, turnSha256: sha(turnText), observedAt }),
    // H1.4 regression fixtures model explicit statements from a real user
    // turn: the host-verified provenance + verbatim quote are supplied here,
    // never through model args. Evidence-type specifics live in the separate
    // n1-h14-evidence-types.test.js.
    apply: (entry) => {
      const explicitTurn = typeof entry.note === 'string' && entry.note.length > 0
      const turnText = explicitTurn ? '合成对话原话：' + entry.note : ''
      const normalized = explicitTurn ? { kind: 'explicit', quote: entry.note, ...entry } : entry
      // Separate synthetic turns have increasing fixed observation times.
      return profile.applyImpression(ws, normalized, { roleId: role, memory, isCurrent: w.current, provenance: explicitTurn ? w.prov(turnText, ++w.clock) : null })
    },
    read: () => { try { return fs.readFileSync(path.join(ws, 'pc', 'impression.md'), 'utf8') } catch { return null } }
  }
  t.after(() => { character.base = originalBase; fs.rmSync(root, { recursive: true, force: true }) })
  return w
}
const raw = (file) => { try { return fs.readFileSync(file, 'utf8') } catch { return null } }

// Execute the production host callback itself (not a test replacement) with
// real profile/memory/relation modules; unrelated live services are inert.
function productionHost (w) {
  const cards = [{ id: w.role, createdAt: Date.now() - 29 * 86400000 }]
  const workspaces = { [w.role]: w.ws }
  const sandbox = {
    Date,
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
  const source = fs.readFileSync(path.join(APP, 'src/main/companion/index.js'), 'utf8')
  const helperStart = source.indexOf('function lifeScopeFor (')
  const helperEnd = source.indexOf('\nfunction goalAdd', helperStart)
  const callbackStart = source.indexOf('function lifeBlocksNow (')
  const callbackEnd = source.indexOf('\nfunction attachLifeBlocks', callbackStart)
  assert.ok(helperStart >= 0 && helperEnd > helperStart && callbackStart >= 0 && callbackEnd > callbackStart)
  vm.createContext(sandbox)
  vm.runInContext(source.slice(helperStart, helperEnd) + '\n' + source.slice(callbackStart, callbackEnd) +
    '\nthis.life = lifeBlocksNow; this.goals = getGoals;', sandbox)
  return { life: (...args) => sandbox.life(...args) }
}

function permutations (values) {
  if (values.length <= 1) return [values.slice()]
  const out = []
  values.forEach((v, i) => {
    for (const rest of permutations(values.slice(0, i).concat(values.slice(i + 1)))) out.push([v, ...rest])
  })
  return out
}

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
  const corrupt = before.replace(/<!-- ryza-impression-v([12]):[A-Za-z0-9_-]+ -->/, '<!-- ryza-impression-v$1:!!!not-base64!!! -->')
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

test('H1.4 polarity repair: phrase-level 别 and intensifiers keep spicy evidence positive and formed', (t) => {
  for (const text of [
    '他特别喜欢吃辣',
    '他特别期待周末',
    '他特别爱喝咖啡',
    '他们分别喜欢爵士和摇滚',
    '他能区别不同咖啡豆，尤其喜欢手冲',
    '他告别了甜食，开始喜欢清淡口味',
    '他不在意别人怎么看，特别喜欢听爵士乐',
    '他喜欢尝试别的口味，也爱吃辣'
  ]) assert.equal(relation.polarityOf(text), 1, text)

  const w = world(t)
  assert.equal(w.apply({ note: '他特别喜欢吃辣' }).ok, true)
  assert.equal(w.apply({ note: '他爱吃辣，也愿意尝试不同川菜' }).ok, true)
  assert.equal(relation.polarityOf('他特别喜欢吃辣'), 1)
  assert.equal(relation.polarityOf('他爱吃辣，也愿意尝试不同川菜'), 1)
  const out = relation.build({ wsDir: w.ws, roleId: w.role, userText: '周末一起去吃川菜怎么样？', memory })
  assert.equal(out.count, 2)
  const theme = out.themes.find((x) => x.conceptIds.includes('spicy_food'))
  assert.ok(theme, JSON.stringify(out.themes))
  assert.equal(theme.state, 'formed')
  assert.equal(theme.count, 2)
  assert.equal(theme.distinct, 2)
  assert.ok(theme.rows.every((r) => r.polarity === 1 && r.uncertain === false), JSON.stringify(theme.rows))
  assert.ok(out.block.includes('[已形成·2次]'), out.block)
  assert.ok(!out.block.includes('[待确认·相反]'), out.block)
  assert.ok(out.hint.includes('已经形成'), out.hint)
  assert.ok(!out.hint.includes('先别当定论'), out.hint)
})

test('H1.4 double negation forms positive evidence while genuine opposites stay conflict', (t) => {
  assert.equal(relation.polarityOf('他不讨厌聊工作'), 1)
  assert.equal(relation.polarityOf('他不反感被摸头'), 1)
  assert.equal(relation.polarityOf('他不介意加班'), 1)
  assert.equal(relation.polarityOf('他不太介意加班'), 1)
  assert.equal(relation.polarityOf('他讨厌聊工作'), -1)

  const w = world(t)
  assert.equal(w.apply({ note: '他不讨厌聊工作' }).ok, true)
  assert.equal(w.apply({ note: '他不介意加班到很晚' }).ok, true)
  const positive = relation.build({ wsDir: w.ws, roleId: w.role, userText: '今晚还要聊工作吗？', memory })
  assert.equal(positive.count, 2)
  const theme = positive.themes.find((x) => x.conceptIds.includes('work'))
  assert.ok(theme && theme.state === 'formed', JSON.stringify(positive.themes))
  assert.ok(theme.rows.every((r) => r.polarity === 1), JSON.stringify(theme.rows))
  assert.ok(positive.block.includes('[已形成·2次]'), positive.block)
  assert.ok(!positive.block.includes('[待确认·相反]'), positive.block)
  assert.ok(positive.hint.includes('已经形成'), positive.hint)

  const w2 = world(t)
  assert.equal(w2.apply({ note: '他特别喜欢喝咖啡' }).ok, true)
  assert.equal(w2.apply({ note: '他讨厌喝咖啡' }).ok, true)
  const conflict = relation.build({ wsDir: w2.ws, roleId: w2.role, userText: '来杯咖啡吗？', memory })
  const ct = conflict.themes.find((x) => x.conceptIds.includes('coffee'))
  assert.ok(ct && ct.state === 'conflict', JSON.stringify(conflict.themes))
  assert.deepEqual(new Set(ct.rows.map((r) => r.polarity)), new Set([1, -1]))
  assert.ok(conflict.block.includes('[待确认·相反]'), conflict.block)
  assert.ok(conflict.hint.includes('先别当定论'), conflict.hint)
})

test('H1.4 contrast is resolved by clause in both directions and mixed clauses are conservative', () => {
  assert.equal(relation.polarityOf('他喜欢热闹，但不太喜欢太吵'), -1)
  assert.equal(relation.polarityOf('他喜欢喝咖啡，不过很讨厌太甜的'), -1)
  assert.equal(relation.polarityOf('他喜欢早起，却讨厌晨跑'), -1)
  assert.equal(relation.polarityOf('虽然他不喜欢早起，但特别享受晨跑'), 1)
  assert.equal(relation.polarityOf('他讨厌早起，不过很喜欢晨跑'), 1)
  assert.equal(relation.polarityOf('尽管他不爱喝咖啡，可是很爱吃甜品'), 1)
  assert.equal(relation.polarityOf('他不但不讨厌加班，反而特别喜欢'), 1)
  const mixed = relation.analyzePolarity('他喜欢咖啡又怕失眠')
  assert.equal(mixed.polarity, 0)
  assert.equal(mixed.uncertain, true)
})

test('H1.4 synonym theme: music observations with different wording cluster into one formed theme', (t) => {
  const w = world(t)
  assert.equal(w.apply({ note: '喜欢听爵士乐、老唱片' }).ok, true)
  assert.equal(w.apply({ note: '习惯放轻快的音乐' }).ok, true)
  const out = relation.build({ wsDir: w.ws, roleId: w.role, userText: '晚上想放点歌，顺便听听爵士，怎么样？', memory })
  assert.equal(out.count, 2)
  assert.equal(out.themes.length, 1, JSON.stringify(out.themes))
  const theme = out.themes[0]
  assert.equal(theme.state, 'formed')
  assert.equal(theme.count, 2)
  assert.equal(theme.distinct, 2)
  assert.ok(theme.concepts.includes('音乐'), JSON.stringify(theme))
  assert.ok(theme.cues.includes('爵士乐') && theme.cues.includes('老唱片') && theme.cues.includes('音乐'), JSON.stringify(theme.cues))
  assert.ok(out.block.includes('[已形成·2次]'), out.block)
  assert.ok(out.block.includes('习惯放轻快的音乐'), out.block)
  assert.ok(!out.block.includes('[待确认·相反]'), out.block)
  assert.equal(out.hint.includes('已经形成'), true, out.hint)
})

test('H1.4 homonymous keyword interference does not merge unrelated themes', (t) => {
  const w1 = world(t)
  w1.apply({ note: '他喜欢花时间研究代码' })
  w1.apply({ note: '他喜欢花' })
  const out1 = relation.build({ wsDir: w1.ws, roleId: w1.role, memory })
  assert.equal(out1.themes.length, 2, JSON.stringify(out1.themes))
  assert.ok(out1.themes.every((x) => x.state === 'tentative'), JSON.stringify(out1.themes))
  const code = out1.themes.find((x) => x.concepts.includes('编程'))
  const flower = out1.themes.find((x) => x.concepts.includes('花草'))
  assert.ok(code && flower, JSON.stringify(out1.themes))
  assert.ok(!code.cues.includes('花') && !code.cues.includes('花草'), JSON.stringify(code.cues))
  assert.ok(!flower.cues.includes('代码'), JSON.stringify(flower.cues))

  const w2 = world(t)
  w2.apply({ note: '他特别喜欢吃辣' })
  w2.apply({ note: '他喜欢看辣眼睛的搞笑片' })
  const out2 = relation.build({ wsDir: w2.ws, roleId: w2.role, memory })
  assert.equal(out2.themes.length, 2, JSON.stringify(out2.themes))
  assert.ok(out2.themes.every((x) => x.state === 'tentative'), JSON.stringify(out2.themes))
  assert.ok(out2.themes.some((x) => x.concepts.includes('辣味饮食')), JSON.stringify(out2.themes))
  const film = out2.themes.find((x) => x.concepts.includes('影视'))
  assert.ok(film && !film.cues.includes('辣味饮食') && !film.cues.includes('辣'), JSON.stringify(film))

  const w3 = world(t)
  w3.apply({ note: '他喜欢听爵士乐' })
  w3.apply({ note: '他喜欢爵士舞' })
  const out3 = relation.build({ wsDir: w3.ws, roleId: w3.role, memory })
  assert.equal(out3.themes.length, 2, JSON.stringify(out3.themes))
  assert.ok(out3.themes.some((x) => x.concepts.includes('音乐')), JSON.stringify(out3.themes))
  assert.ok(out3.themes.some((x) => x.concepts.includes('舞蹈')), JSON.stringify(out3.themes))
  assert.ok(out3.themes.every((x) => x.state === 'tentative'), JSON.stringify(out3.themes))

  const w4 = world(t)
  w4.apply({ note: '他特别喜欢喝咖啡' })
  w4.apply({ note: '他特别喜欢听爵士乐' })
  const out4 = relation.build({ wsDir: w4.ws, roleId: w4.role, memory })
  assert.equal(out4.themes.length, 2, JSON.stringify(out4.themes))
  assert.ok(out4.themes.every((x) => x.state === 'tentative'), JSON.stringify(out4.themes))
})

test('H1.4 uncertain or mixed evidence downgrades to tentative instead of formed or conflict', (t) => {
  const w1 = world(t)
  assert.equal(w1.apply({ note: '他可能特别喜欢喝咖啡' }).ok, true)
  assert.equal(w1.apply({ note: '他喜欢喝咖啡' }).ok, true)
  const out1 = relation.build({ wsDir: w1.ws, roleId: w1.role, userText: '来杯咖啡吗？', memory })
  assert.equal(out1.themes.length, 1, JSON.stringify(out1.themes))
  const theme1 = out1.themes[0]
  assert.equal(theme1.state, 'tentative')
  assert.equal(theme1.uncertain, true)
  assert.ok(out1.block.includes('[待核实·别当定论]'), out1.block)
  assert.ok(!out1.block.includes('[已形成'), out1.block)
  assert.ok(!out1.block.includes('[待确认·相反]'), out1.block)
  assert.ok(out1.hint.includes('别当定论'), out1.hint)
  assert.ok(!out1.hint.includes('已经形成'), out1.hint)
  assert.ok(!out1.hint.includes('先别当定论'), out1.hint)

  const w2 = world(t)
  assert.equal(w2.apply({ note: '他喜欢喝咖啡' }).ok, true)
  assert.equal(w2.apply({ note: '他好像讨厌喝咖啡' }).ok, true)
  const out2 = relation.build({ wsDir: w2.ws, roleId: w2.role, userText: '来杯咖啡吗？', memory })
  assert.equal(out2.themes.length, 1, JSON.stringify(out2.themes))
  assert.equal(out2.themes[0].state, 'tentative')
  assert.equal(out2.themes[0].uncertain, true)
  assert.ok(out2.block.includes('[待核实·别当定论]'), out2.block)
  assert.ok(!out2.block.includes('[待确认·相反]'), out2.block)
  assert.ok(!out2.hint.includes('先别当定论'), out2.hint)
})

test('H1.4 new polarity path: aborted remove restores formed impression, then successful withdraw clears it', (t) => {
  const w = world(t)
  assert.equal(w.apply({ note: '他特别喜欢吃辣' }).ok, true)
  assert.equal(w.apply({ note: '他爱吃辣，也愿意尝试不同川菜' }).ok, true)
  const beforeBuf = fs.readFileSync(w.file)
  const before = relation.build({ wsDir: w.ws, roleId: w.role, userText: '周末一起吃川菜吧', memory })
  assert.equal(before.themes[0].state, 'formed')
  assert.ok(before.block.includes('[已形成·2次]'))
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
  try { failed = w.apply({ remove: '辣' }) } finally { fs.renameSync = originalRename }
  assert.equal(injected, 1)
  assert.equal(failed.ok, false)
  assert.equal(failed.committed, false)
  assert.equal(failed.error, 'EIO')
  assert.ok(fs.readFileSync(w.file).equals(beforeBuf))
  const aborted = memory.profileState(w.role, w.ws).operations.filter((op) => op.state === 'aborted')
  assert.equal(aborted.length, 1)
  assert.equal(aborted[0].plan.removedSources.length, 2)
  const restored = relation.build({ wsDir: w.ws, roleId: w.role, userText: '周末一起吃川菜吧', memory })
  assert.equal(restored.count, 2)
  assert.equal(restored.themes[0].state, 'formed')
  assert.ok(restored.block.includes('[已形成·2次]'), restored.block)
  assert.ok(restored.hint.includes('已经形成'), restored.hint)
  const removed = w.apply({ remove: '辣' })
  assert.equal(removed.ok, true)
  assert.ok(removed.removed >= 2)
  const gone = relation.build({ wsDir: w.ws, roleId: w.role, userText: '周末一起吃川菜吧', memory })
  assert.equal(gone.count, 0)
  assert.equal(gone.block, '')
  assert.equal(gone.hint, '')
})

test('H1.4 cross-role isolation holds for separate formed spicy and music projections', (t) => {
  const w = world(t)
  assert.equal(w.apply({ note: '他特别喜欢吃辣' }).ok, true)
  assert.equal(w.apply({ note: '他爱吃辣，也愿意尝试不同川菜' }).ok, true)
  const roleB = 'role-b'
  const wsB = path.join(w.root, 'assistant', 'workspaces', roleB)
  const applyB = (entry) => {
    const turnText = '合成角色B对话原话：' + entry.note
    const provenance = { v: 1, roleId: roleB, turnText, turnSha256: sha(turnText), observedAt: Date.now() }
    return profile.applyImpression(wsB, { kind: 'explicit', quote: entry.note, ...entry }, { roleId: roleB, memory, isCurrent: () => true, provenance })
  }
  assert.equal(applyB({ note: '喜欢听爵士乐、老唱片' }).ok, true)
  assert.equal(applyB({ note: '习惯放轻快的音乐' }).ok, true)

  const a = relation.build({ wsDir: w.ws, roleId: w.role, userText: '放点音乐听听？', memory })
  assert.equal(a.count, 2)
  assert.ok(a.themes.every((x) => x.concepts.includes('辣味饮食')), JSON.stringify(a.themes))
  assert.ok(a.block.includes('[已形成·2次]'))
  assert.ok(!/爵士|老唱片|轻快的音乐/.test(a.block), a.block)
  assert.equal(a.hint, '', 'role B music hint must not surface for role A')

  const b = relation.build({ wsDir: wsB, roleId: roleB, userText: '周末一起去吃川菜怎么样？', memory })
  assert.equal(b.count, 2)
  assert.ok(b.themes.every((x) => x.concepts.includes('音乐')), JSON.stringify(b.themes))
  assert.ok(b.block.includes('[已形成·2次]'))
  assert.ok(!/吃辣|川菜|辣味饮食/.test(b.block), b.block)
  assert.equal(b.hint, '', 'role A spicy hint must not surface for role B')
  assert.equal(relation.build({ wsDir: wsB, roleId: w.role, memory }).count, 0, 'role A cannot read role B workspace')
  assert.equal(relation.build({ wsDir: w.ws, roleId: roleB, memory }).count, 0, 'role B cannot read role A workspace')
})

test('H1.4 production host → real Session request: formed impression and hint reach actual messages, withdrawal clears next request', async (t) => {
  const w = world(t)
  const host = productionHost(w)
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ryza-h14-wire-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const config = await imp('config.js')
  config.initDataDir(dir)
  config.getConfig().provider = { type: 'mock', model: 'mock' }
  config.getConfig().languageGuard = false
  const mod = await imp('core/session.js')
  mod.setLifeBlocks(host.life)
  try {
    assert.equal(w.apply({ note: '他特别喜欢吃辣' }).ok, true)
    assert.equal(w.apply({ note: '他爱吃辣，也愿意尝试不同川菜' }).ok, true)
    const session = new mod.Session({ id: w.role, name: '莱莎', persona: '你是莱莎，记得相处中的观察。', systemPrompt: '', systemReplace: false, worldInfo: [] })
    const requests = []
    session.provider.chat = async (request) => {
      requests.push(structuredClone(request.messages))
      return { content: '那可以找家川菜馆。', toolCalls: [] }
    }
    const input = '周末一起去吃川菜怎么样？'
    await session.send(input)
    assert.ok(requests.length >= 1)
    const messages = requests[0]
    assert.equal(messages[0].role, 'system')
    const system = messages[0].content
    assert.ok(system.includes('【你对他已经形成的印象'), 'formed impression block in actual request system message')
    assert.ok(system.includes('[已形成·2次]'), 'formed count from production host')
    assert.ok(system.includes('他爱吃辣，也愿意尝试不同川菜'), 'latest positive observation reaches request')
    assert.ok(!system.includes('[待确认·相反]'), 'intensifier pair is not misprojected as conflict')
    assert.ok(system.includes('【印象提醒】') && system.includes('已经形成'), 'formed hint reaches actual request')
    assert.equal(messages.at(-1).role, 'user')
    assert.match(messages.at(-1).content, /周末一起去吃川菜怎么样/)

    const removed = w.apply({ remove: '辣' })
    assert.equal(removed.ok, true)
    assert.ok(removed.removed >= 2)
    const beforeSecond = requests.length
    await session.send(input)
    assert.ok(requests.length > beforeSecond, 'second turn produced another actual provider request')
    const afterMessages = requests.at(-1)
    const afterSystem = afterMessages[0].content
    assert.ok(!afterSystem.includes('【你对他已经形成的印象'), 'withdrawn impression block gone from next actual request')
    assert.ok(!afterSystem.includes('【印象提醒】'), 'withdrawn hint gone from next actual request')
    assert.ok(!afterSystem.includes('他特别喜欢吃辣') && !afterSystem.includes('愿意尝试不同川菜'))
    assert.equal(afterMessages.at(-1).role, 'user')
  } finally { mod.setLifeBlocks(null) }
})

test('H1.4 object clustering: interleaved work fact never steals music formed evidence across all insert orders', (t) => {
  const A = '他工作累了就喜欢听爵士乐'
  const B = '他最近工作很忙'
  const C = '他平时习惯放轻快的音乐'
  const notes = [A, B, C]
  const signatures = []
  for (const order of permutations([0, 1, 2])) {
    const w = world(t)
    for (const i of order) assert.equal(w.apply({ note: notes[i] }).ok, true)
    const out = relation.build({ wsDir: w.ws, roleId: w.role, userText: '晚上放点音乐听听', memory })
    assert.equal(out.count, 3)
    assert.equal(out.themes.length, 2, JSON.stringify(out.themes))
    const music = out.themes.find((x) => x.conceptIds.includes('music'))
    const work = out.themes.find((x) => x.conceptIds.includes('work'))
    assert.ok(music && work, JSON.stringify(out.themes))
    assert.equal(music.state, 'formed')
    assert.equal(music.count, 2)
    assert.equal(music.distinct, 2)
    assert.deepEqual(music.rows.map((r) => r.text), [A, C])
    assert.ok(music.rows.every((r) => r.polarity === 1 && r.uncertain === false), JSON.stringify(music.rows))
    assert.ok(music.concepts.includes('音乐'), JSON.stringify(music))
    assert.equal(work.state, 'tentative')
    assert.equal(work.count, 1)
    assert.deepEqual(work.rows.map((r) => r.text), [B])
    assert.equal(work.rows[0].polarity, 0)
    assert.ok(!work.rows.some((r) => r.text === A), 'work only in a temporal background must not be a work preference')
    assert.ok(out.block.includes('[已形成·2次]'), out.block)
    assert.ok(out.block.includes(A + ' / ' + C), out.block)
    assert.ok(out.block.includes('- [仅一次·别当定论] ' + B), out.block)
    assert.equal((out.block.match(/\[已形成·2次\]/g) || []).length, 1, out.block)
    assert.ok(!out.block.includes('[待确认·相反]'), out.block)
    assert.ok(out.hint.startsWith('【印象提醒】') && out.hint.includes('已经形成'), out.hint)
    assert.ok(!out.hint.includes('先别当定论') && !out.hint.includes('这只是你一次观察'), out.hint)
    signatures.push(out.themes.map((x) => ({
      conceptIds: x.conceptIds,
      state: x.state,
      count: x.count,
      rows: x.rows.map((r) => ({ text: r.text, polarity: r.polarity, uncertain: r.uncertain }))
    })))
  }
  assert.equal(signatures.length, 6)
  for (const sig of signatures) assert.deepEqual(sig, signatures[0])
})

test('H1.4 object clustering: direct clusterGroups summary is canonical for every permutation', () => {
  const A = '他工作累了就喜欢听爵士乐'
  const B = '他最近工作很忙'
  const C = '他平时习惯放轻快的音乐'
  const items = [
    { id: 'source-a', date: '2026-12-19', text: A },
    { id: 'source-b', date: '2026-12-19', text: B },
    { id: 'source-c', date: '2026-12-19', text: C }
  ]
  const snapshots = permutations(items).map((p) => relation.clusterGroups(p))
  for (const snap of snapshots) assert.deepEqual(snap, snapshots[0])
  assert.equal(snapshots[0].length, 2)
  const music = snapshots[0].find((x) => x.conceptIds.includes('music'))
  const work = snapshots[0].find((x) => x.conceptIds.includes('work'))
  assert.equal(music.state, 'formed')
  assert.deepEqual(music.rows.map((r) => r.text), [A, C])
  assert.equal(work.state, 'tentative')
  assert.deepEqual(work.rows.map((r) => r.text), [B])
})

test('H1.4 single-character 歌 regression: poetry and literature stay reading, not music', (t) => {
  const ids = (s) => relation.topicSignals(s).concepts.map((c) => c.id).sort()
  assert.deepEqual(ids('他喜欢读诗歌'), ['reading'])
  assert.deepEqual(ids('他热爱文学和诗集'), ['reading'])
  assert.deepEqual(ids('他喜欢读古诗和诗选'), ['reading'])
  assert.deepEqual(ids('他喜欢听歌'), ['music'])
  assert.deepEqual(ids('他喜欢听爵士乐'), ['music'])
  assert.ok(!ids('他喜欢歌德').includes('music'), 'Goethe is not a song')
  const goethe = ids('他喜欢读歌德的小说')
  assert.ok(goethe.includes('reading') && !goethe.includes('music'), JSON.stringify(goethe))
  assert.equal(relation.polarityOf('他喜欢读诗歌'), 1)
  assert.equal(relation.polarityOf('他热爱文学和诗集'), 1)

  const w1 = world(t)
  assert.equal(w1.apply({ note: '他喜欢读诗歌' }).ok, true)
  assert.equal(w1.apply({ note: '他热爱文学和诗集' }).ok, true)
  const reading = relation.build({ wsDir: w1.ws, roleId: w1.role, userText: '最近在读诗歌吗？', memory })
  assert.equal(reading.count, 2)
  assert.equal(reading.themes.length, 1, JSON.stringify(reading.themes))
  const rt = reading.themes[0]
  assert.equal(rt.state, 'formed')
  assert.equal(rt.count, 2)
  assert.deepEqual(rt.conceptIds, ['reading'])
  assert.ok(rt.rows.every((r) => r.polarity === 1), JSON.stringify(rt.rows))
  assert.ok(reading.block.includes('[已形成·2次]'), reading.block)
  assert.ok(reading.hint.includes('已经形成'), reading.hint)
  assert.ok(!reading.block.includes('音乐'), reading.block)

  const w2 = world(t)
  assert.equal(w2.apply({ note: '他喜欢听爵士乐' }).ok, true)
  assert.equal(w2.apply({ note: '他喜欢读诗歌' }).ok, true)
  const pair = relation.build({ wsDir: w2.ws, roleId: w2.role, userText: '晚上放点音乐听听', memory })
  assert.equal(pair.count, 2)
  assert.equal(pair.themes.length, 2, JSON.stringify(pair.themes))
  assert.ok(pair.themes.every((x) => x.state === 'tentative'), JSON.stringify(pair.themes))
  const pMusic = pair.themes.find((x) => x.conceptIds.includes('music'))
  const pRead = pair.themes.find((x) => x.conceptIds.includes('reading'))
  assert.ok(pMusic && pRead, JSON.stringify(pair.themes))
  assert.deepEqual(pMusic.rows.map((r) => r.text), ['他喜欢听爵士乐'])
  assert.deepEqual(pRead.rows.map((r) => r.text), ['他喜欢读诗歌'])
  assert.ok(!pair.block.includes('[已形成'), pair.block)
  assert.ok(pair.hint.includes('这只是你一次观察') && !pair.hint.includes('已经形成'), pair.hint)

  const w3 = world(t)
  assert.equal(w3.apply({ note: '他喜欢听爵士乐' }).ok, true)
  assert.equal(w3.apply({ note: '他喜欢读诗歌' }).ok, true)
  assert.equal(w3.apply({ note: '他习惯放轻快的音乐' }).ok, true)
  const mixed = relation.build({ wsDir: w3.ws, roleId: w3.role, userText: '晚上放点音乐听听', memory })
  assert.equal(mixed.count, 3)
  assert.equal(mixed.themes.length, 2, JSON.stringify(mixed.themes))
  const mMusic = mixed.themes.find((x) => x.conceptIds.includes('music'))
  const mRead = mixed.themes.find((x) => x.conceptIds.includes('reading'))
  assert.equal(mMusic.state, 'formed')
  assert.equal(mMusic.count, 2)
  assert.ok(!mMusic.rows.some((r) => r.text.includes('诗歌')), JSON.stringify(mMusic.rows))
  assert.equal(mRead.state, 'tentative')
  assert.equal(mRead.count, 1)
  const formedLine = mixed.block.split('\n').find((line) => line.includes('[已形成·2次]'))
  assert.ok(formedLine && !formedLine.includes('诗歌') && formedLine.includes('音乐'), mixed.block)
  assert.ok(mixed.hint.includes('已经形成'), mixed.hint)
})

test('H1.4 multi-object evidence supports both actual objects and ignores purpose/temporal background', (t) => {
  assert.deepEqual(relation.attributeThemes('他喜欢听爵士乐来缓解工作压力').memberships.map((m) => m.conceptId), ['music'])
  assert.deepEqual(relation.attributeThemes('他喜欢工作时听爵士乐').memberships.map((m) => m.conceptId), ['music'])
  assert.deepEqual(relation.attributeThemes('他喜欢一边喝咖啡一边听爵士乐').memberships.map((m) => m.conceptId), ['coffee', 'music'])

  const multi = '他喜欢一边喝咖啡一边听爵士乐'
  const latte = '他习惯每天早上喝拿铁'
  const light = '他平时喜欢放轻音乐'
  const w = world(t)
  for (const note of [multi, latte, light]) assert.equal(w.apply({ note }).ok, true)
  const out = relation.build({ wsDir: w.ws, roleId: w.role, userText: '来杯咖啡或者放点音乐？', memory })
  assert.equal(out.count, 3)
  assert.equal(out.themes.length, 2, JSON.stringify(out.themes))
  const coffee = out.themes.find((x) => x.conceptIds.includes('coffee'))
  const music = out.themes.find((x) => x.conceptIds.includes('music'))
  assert.ok(coffee && music, JSON.stringify(out.themes))
  assert.ok(!out.themes.some((x) => x.conceptIds.includes('work')), 'temporal 一边…一边 context is not work evidence')
  assert.equal(coffee.state, 'formed')
  assert.equal(coffee.count, 2)
  assert.deepEqual(coffee.rows.map((r) => r.text).sort(), [multi, latte].sort())
  assert.equal(music.state, 'formed')
  assert.equal(music.count, 2)
  assert.deepEqual(music.rows.map((r) => r.text).sort(), [multi, light].sort())
  assert.equal((out.block.match(/\[已形成·2次\]/g) || []).length, 2, out.block)
  assert.ok(out.hint.includes('已经形成'), out.hint)
  assert.ok(out.hint.length <= relation.HINT_LIMIT)
})

test('H1.4 production host → real Session request: interleaved evidence yields music formed hint, work remains a single fact, withdrawal clears', async (t) => {
  const A = '他工作累了就喜欢听爵士乐'
  const B = '他最近工作很忙'
  const C = '他平时习惯放轻快的音乐'
  const w = world(t)
  const host = productionHost(w)
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ryza-h14-order-wire-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const config = await imp('config.js')
  config.initDataDir(dir)
  config.getConfig().provider = { type: 'mock', model: 'mock' }
  config.getConfig().languageGuard = false
  const mod = await imp('core/session.js')
  mod.setLifeBlocks(host.life)
  try {
    for (const note of [A, B, C]) assert.equal(w.apply({ note }).ok, true)
    const session = new mod.Session({ id: w.role, name: '莱莎', persona: '你是莱莎，记得相处中的观察。', systemPrompt: '', systemReplace: false, worldInfo: [] })
    const requests = []
    session.provider.chat = async (request) => {
      requests.push(structuredClone(request.messages))
      return { content: '可以放点爵士乐，慢慢缓一缓。', toolCalls: [] }
    }
    const musicInput = '晚上放点音乐听听，你有什么建议？'
    await session.send(musicInput)
    assert.ok(requests.length >= 1)
    const messages = requests[0]
    assert.equal(messages[0].role, 'system')
    const system = messages[0].content
    assert.ok(system.includes('【你对他已经形成的印象'), 'impression block reaches the actual request')
    assert.ok(system.includes('【印象提醒】') && system.includes('已经形成'), 'formed music hint reaches the actual request')
    const formedLines = system.split('\n').filter((line) => line.includes('[已形成·2次]'))
    assert.equal(formedLines.length, 1, system)
    assert.ok(formedLines[0].includes(A) && formedLines[0].includes(C), formedLines[0])
    assert.ok(!formedLines[0].includes(B), 'work fact must not be projected as a two-evidence formed theme')
    assert.ok(system.includes('- [仅一次·别当定论] ' + B), system)
    assert.ok(!system.includes('[待确认·相反]'), system)
    assert.equal(messages.at(-1).role, 'user')
    assert.match(messages.at(-1).content, /晚上放点音乐听听/)

    const beforeWork = requests.length
    await session.send('今晚还要聊工作吗？')
    assert.ok(requests.length > beforeWork)
    const workSystem = requests.at(-1)[0].content
    const workHint = (workSystem.match(/【印象提醒】[^\n]*/) || [''])[0]
    assert.ok(workHint.includes('别当定论') && !workHint.includes('已经形成') && !workHint.includes('先别当定论'), workHint)
    assert.equal((workSystem.match(/\[已形成·2次\]/g) || []).length, 1, workSystem)

    const removed = w.apply({ remove: '乐' })
    assert.equal(removed.ok, true)
    assert.ok(removed.removed >= 2)
    const beforeAfter = requests.length
    await session.send(musicInput)
    assert.ok(requests.length > beforeAfter)
    const afterMessages = requests.at(-1)
    const afterSystem = afterMessages[0].content
    assert.ok(!afterSystem.includes('[已形成·2次]'), 'withdrawn music evidence must not remain formed')
    assert.ok(!afterSystem.includes('【印象提醒】'), 'music query must not receive a hint from the remaining work fact')
    assert.ok(!afterSystem.includes(A) && !afterSystem.includes(C))
    assert.ok(afterSystem.includes('- [仅一次·别当定论] ' + B), afterSystem)
    assert.equal(afterMessages.at(-1).role, 'user')
  } finally { mod.setLifeBlocks(null) }
})

test('H1.4 F01: an explicit past-to-current correction with an omitted object cannot form the obsolete positive preference', async (t) => {
  const w = world(t)
  const first = '他喜欢喝咖啡'
  const correction = '他以前喜欢喝咖啡，现在不喜欢了'
  assert.equal(w.apply({ note: first }).ok, true)
  assert.equal(w.apply({ note: correction }).ok, true)

  const attributed = relation.attributeThemes(correction).memberships.find((m) => m.conceptId === 'coffee')
  assert.ok(attributed, 'correction still retains the source object')
  assert.equal(attributed.polarity, -1, JSON.stringify(attributed))
  assert.equal(attributed.uncertain, false, JSON.stringify(attributed))

  const out = relation.build({ wsDir: w.ws, roleId: w.role, userText: '要喝咖啡吗？', memory })
  const coffee = out.themes.find((x) => x.conceptIds.includes('coffee'))
  assert.ok(coffee, JSON.stringify(out.themes))
  assert.equal(coffee.state, 'current', JSON.stringify(coffee))
  assert.equal(coffee.polarity, -1, JSON.stringify(coffee))
  assert.deepEqual(new Set(coffee.rows.map((r) => r.polarity)), new Set([1, -1]))
  assert.ok(coffee.rows.some((r) => r.superseded === true && r.polarity === 1), JSON.stringify(coffee.rows))
  assert.ok(coffee.rows.some((r) => r.superseded !== true && r.polarity === -1), JSON.stringify(coffee.rows))
  assert.ok(!out.block.includes('[已形成·2次]'), out.block)
  assert.ok(out.block.includes('[当前·不喜欢]'), out.block)
  assert.ok(!out.block.includes('[待确认·相反]'), out.block)
  assert.ok(!out.hint.includes('已经形成'), out.hint)
  assert.ok(out.hint.includes('明确改口'), out.hint)
  assert.ok(!out.hint.includes('先别当定论'), out.hint)
  assert.ok(out.block.includes(correction), out.block)

  // Follow the production path and inspect the actual provider request. The
  // next request must preserve the source and correction while withholding the
  // old formed-positive reminder.
  const host = productionHost(w)
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ryza-h14-f01-wire-'))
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
      return { content: '那先不急着喝。', toolCalls: [] }
    }
    await session.send('要喝咖啡吗？')
    assert.equal(requests.length, 1)
    const system = requests[0][0].content
    assert.ok(system.includes(correction), system)
    assert.ok(!system.includes('[已形成·2次]'), system)
    assert.ok(!system.includes('可以自然顾及这条已经形成'), system)
    assert.ok(system.includes('[当前·不喜欢]'), system)
    assert.ok(!system.includes('[待确认·相反]'), system)
    assert.ok(system.includes('明确改口'), system)
    assert.equal(requests[0].at(-1).role, 'user')
  } finally { mod.setLifeBlocks(null) }
})

test('H1.4 F01 paired controls: current agreement still forms and explicit opposition still conflicts', () => {
  const changedSubject = relation.attributeThemes('他喜欢喝咖啡，她现在不喜欢了').memberships.find((m) => m.conceptId === 'coffee')
  assert.ok(changedSubject && changedSubject.polarity === 1 && changedSubject.uncertain === false, JSON.stringify(changedSubject))
  const prefixedSubject = relation.attributeThemes('他喜欢喝咖啡，现在我不喜欢了').memberships.find((m) => m.conceptId === 'coffee')
  assert.ok(prefixedSubject && prefixedSubject.polarity === 1 && prefixedSubject.uncertain === false, JSON.stringify(prefixedSubject))
  const conditional = relation.attributeThemes('他喜欢喝咖啡，工作时不喜欢了').memberships.find((m) => m.conceptId === 'coffee')
  assert.ok(conditional && conditional.polarity === 1 && conditional.uncertain === false, JSON.stringify(conditional))
  const uncertainCorrection = relation.clusterGroups([
    { id: 'a', date: '2026-12-20', text: '他喜欢喝咖啡' },
    { id: 'b', date: '2026-12-20', text: '他以前喜欢喝咖啡，现在可能不喜欢了' }
  ]).find((x) => x.conceptIds.includes('coffee'))
  assert.ok(uncertainCorrection && uncertainCorrection.state === 'tentative', JSON.stringify(uncertainCorrection))
  assert.equal(uncertainCorrection.polarity, 0, JSON.stringify(uncertainCorrection))
  assert.ok(uncertainCorrection.rows.some((r) => r.uncertain), JSON.stringify(uncertainCorrection))
  assert.ok(uncertainCorrection.rows.every((r) => r.superseded !== true), JSON.stringify(uncertainCorrection.rows))

  const laterAgreement = relation.clusterGroups([
    { id: 'a', date: '2026-12-20', text: '他喜欢喝咖啡' },
    { id: 'b', date: '2026-12-20', text: '他以前喜欢喝咖啡，现在不喜欢了' },
    { id: 'c', date: '2026-12-20', text: '他现在喜欢喝咖啡' }
  ]).find((x) => x.conceptIds.includes('coffee'))
  assert.ok(laterAgreement && laterAgreement.state === 'conflict', JSON.stringify(laterAgreement))
  assert.deepEqual(new Set(laterAgreement.rows.filter((r) => !r.superseded).map((r) => r.polarity)), new Set([1, -1]))

  const positive = [
    { id: 'a', date: '2026-12-20', text: '他喜欢喝咖啡' },
    { id: 'b', date: '2026-12-20', text: '他现在喜欢喝咖啡' }
  ]
  const formed = relation.clusterGroups(positive).find((x) => x.conceptIds.includes('coffee'))
  assert.ok(formed && formed.state === 'formed', JSON.stringify(formed))
  assert.deepEqual(formed.rows.map((r) => r.polarity), [1, 1])

  const conflict = relation.clusterGroups([
    { id: 'a', date: '2026-12-20', text: '他喜欢喝咖啡' },
    { id: 'b', date: '2026-12-20', text: '他讨厌喝咖啡' }
  ]).find((x) => x.conceptIds.includes('coffee'))
  assert.ok(conflict && conflict.state === 'conflict', JSON.stringify(conflict))
  assert.deepEqual(new Set(conflict.rows.map((r) => r.polarity)), new Set([1, -1]))
})

test('H1.4 F01 correction revocation restores the historical source without rewriting it', (t) => {
  const w = world(t)
  const first = '他喜欢喝咖啡'
  const correction = '他以前喜欢喝咖啡，现在不喜欢了'
  assert.equal(w.apply({ note: first }).ok, true)
  assert.equal(w.apply({ note: correction }).ok, true)
  const current = relation.build({ wsDir: w.ws, roleId: w.role, userText: '要喝咖啡吗？', memory })
  assert.equal(current.themes.find((x) => x.conceptIds.includes('coffee')).state, 'current')

  const removed = w.apply({ remove: '以前喜欢' })
  assert.equal(removed.ok, true)
  assert.equal(removed.removed, 1)
  const after = relation.build({ wsDir: w.ws, roleId: w.role, userText: '要喝咖啡吗？', memory })
  const coffee = after.themes.find((x) => x.conceptIds.includes('coffee'))
  assert.ok(coffee && coffee.state === 'tentative' && coffee.polarity === 1, JSON.stringify(after.themes))
  assert.ok(after.block.includes(first), after.block)
  assert.ok(!after.block.includes(correction), after.block)
})
