'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { pathToFileURL } = require('node:url')

const activity = require('../src/main/companion/activity')
const activityReturn = require('../src/main/companion/activityReturn')
const expression = require('../src/main/companion/expression')
const { createChatter } = require('../src/main/companion/chatter')
const quietPresence = require('../src/main/companion/quietPresence')
const APP = path.resolve(__dirname, '..')
const T = Date.parse('2026-12-22T10:00:00+08:00')

function workspace (t, prefix) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  return root
}

test('H1.8 S08: busy gate and failed delivery retain one grounded share; a receipt consumes it once', async t => {
  const dir = workspace(t, 'h18-s08-')
  let now = T, allowed = false, displayed = false, modelCalls = 0, sayCalls = 0
  const p = activity.begin({ dir, workspace: dir, roleId: 'role-a', kind: 'files', goal: { type: 'activity' }, now,
    reason: '读一份合成材料', nextStep: '核对摘录' })
  const artifact = path.join(dir, 'synthetic-note.md')
  fs.writeFileSync(artifact, '合成材料摘录：章节顺序已核对。', 'utf8')
  activity.step(p.activityId, { dir, now: now + 1000, depth: 'written', artifactRef: activity.artifactSnapshot(artifact, dir),
    text: '读到一段合成材料并保存了摘录' })
  activity.setFinishSink(proj => activityReturn.raise(proj, { now: proj.finishedAt }))
  try {
    const done = activity.finish(p.activityId, { dir, now: now + 2000, status: 'done', text: '完成一次合成材料整理' })
    assert.equal(done.status, 'done')
    activity.setFinishSink(null)
    const [raised] = expression.due({ dir, now: now + 2000, kinds: ['activity-done'] })
    assert.ok(raised)

    const chatter = createChatter({
      now: () => now,
      rand: () => 0.5,
      free: () => true,
      cfgGet: () => ({ chatterVoiceOn: false }),
      state: () => ({ lastTalkAt: 0, quiet: 0 }),
      presence: () => 'here',
      eligibility: () => ({ ok: allowed, why: allowed ? 'free' : 'busy' }),
      topicMaterial: () => {
        const pending = activityReturn.pending({ dir, roleId: 'role-a', now })
        return pending ? { block: pending.block, candidateId: pending.id, returnCandidate: pending } : ''
      },
      topicCurrent: (topic, context) => !topic?.returnCandidate || activityReturn.current({
        dir, roleId: 'role-a', candidate: topic.returnCandidate, traceId: context?.traceId, now
      }),
      chat: async () => {
        modelCalls++
        return { content: '我把这份合成笔记整理好了。' }
      },
      say: async () => {
        sayCalls++
        return { displayed, playbackStarted: false, reason: displayed ? 'delivered' : 'synthetic-outlet-failure' }
      },
      onDelivered: delivery => {
        if (delivery.returnCandidate) activityReturn.delivered({ dir, roleId: 'role-a', candidate: delivery.returnCandidate,
          receipt: { ...delivery.receipt, traceId: delivery.traceId }, text: delivery.text, now })
      },
      setTimeout: () => ({ unref () {} }),
      clearTimeout: () => {}
    })

    chatter.start()
    try {
      await chatter._tick()
      assert.equal(modelCalls, 0, 'busy gate suppresses generation')
      assert.equal(sayCalls, 0)
      assert.equal(activityReturn.pending({ dir, roleId: 'role-a', now }).id, raised.id, 'blocked candidate remains pending')

      allowed = true
      await chatter._tick()
      assert.equal(modelCalls, 1)
      assert.equal(sayCalls, 1)
      assert.equal(activityReturn.pending({ dir, roleId: 'role-a', now }).id, raised.id, 'failed outlet is not a delivery receipt')

      displayed = true
      await chatter._tick()
      assert.equal(modelCalls, 2)
      assert.equal(sayCalls, 2)
      assert.equal(activityReturn.pending({ dir, roleId: 'role-a', now }), null, 'display receipt consumes the candidate')
      assert.equal(expression.list({ dir }).filter(row => row.id === raised.id && row.status === 'said').length, 1)
      await chatter._tick()
      assert.equal(modelCalls, 2, 'a handled completion does not immediately replay')
    } finally { chatter.stop() }
  } finally { activity.setFinishSink(null) }
})

test('H1.8 S09: a silent shared-stay action emits no text; the next real user turn reaches the Session with history', async t => {
  const root = workspace(t, 'h18-s09-')
  let now = T, humanSeq = 10, keySeq = 10
  const commands = []
  const quiet = quietPresence.create({
    now: () => now,
    emitCommand: (command, scope) => { commands.push({ command, scope }); return true }
  })
  const pulse = (patch = {}, advance = 30_000) => {
    now += advance
    if (patch.key) { humanSeq += 20; keySeq += 20 }
    const idle = patch.idle || 0
    return quiet.tick({
      roleId: 'role-a', workspace: 'workspace-a', presence: 'here', state: 'idle', gate: { ok: true }, config: {},
      input: { available: true, instanceId: 'synthetic-monitor', workerId: 'synthetic-worker', humanSeq, humanKeySeq: keySeq,
        humanIdleMs: idle, humanAt: now - idle }
    })
  }

  const config = await import(pathToFileURL(path.join(APP, 'src/assistant/core/config.js')).href)
  config.initDataDir(path.join(root, 'core'))
  config.loadConfig()
  config.getConfig().provider = { type: 'mock', model: 'fixture' }
  config.getConfig().languageGuard = false
  const mod = await import(pathToFileURL(path.join(APP, 'src/assistant/core/core/session.js')).href)
  const captured = []
  try {
    const { Session } = mod
    const session = new Session({ id: 'role-a', name: '合成角色', persona: '合成测试', worldInfo: [], tools: [] })
    session.provider.chat = async request => {
      captured.push(structuredClone(request.messages))
      return { content: '好，我接着这份笔记继续。', toolCalls: [] }
    }

    pulse({}, 0)
    for (let i = 0; i < 4; i++) pulse({ key: true })
    const pause = pulse({ idle: 30_000 })
    assert.equal(pause.emitted, true)
    assert.equal(pause.transition.kind, 'focus-pause')
    assert.equal(commands.length, 1, 'one acknowledged ambient action')
    assert.equal(captured.length, 0, 'quiet presence does not start a text or model turn')

    const first = await session.send('先记下合成笔记的章节顺序。')
    const second = await session.send('继续刚才那份笔记。')
    assert.equal(first.content, '好，我接着这份笔记继续。')
    assert.equal(second.content, '好，我接着这份笔记继续。')
    assert.equal(captured.length, 2)
    assert.ok(JSON.stringify(captured[1]).includes('先记下合成笔记的章节顺序'))
    assert.ok(JSON.stringify(captured[1]).includes('继续刚才那份笔记'))
    assert.equal(commands.length, 1, 'ordinary user turns do not replay the prior ambient edge')
  } finally { mod.setLifeBlocks(null) }
})
