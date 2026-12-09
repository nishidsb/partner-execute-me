'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const activity = require('../src/main/companion/activity')
const stageRunner = require('../src/main/companion/stageRunner')

function fixture (t, kind, { interruptAfterFileRead = false } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ryza-p2-host-interrupt-'))
  const workspace = path.join(root, 'workspace'), space = path.join(workspace, 'her-space')
  fs.mkdirSync(space, { recursive: true })
  if (kind === 'files') fs.writeFileSync(path.join(space, 'draft.md'), '开头保留空白，等下一稿再决定要不要补上街景。')
  if (kind === 'cook') fs.writeFileSync(path.join(space, '模拟食谱.md'), '准备：核对合成材料\n烹饪：记录模拟步骤\n完成：做一次收尾检查')
  let now = 1796443200000, mono = 0, busy = false, modelCalls = 0, sayCalls = 0, finishCalls = 0, startProvider
  const providerStarted = new Promise(resolve => { startProvider = resolve })
  const stage = {
    start () {}, done () {}, thinking () {}, scene () {}, appendText () {}, line () {},
    fileView () { if (interruptAfterFileRead) busy = true }
  }
  const waitForAbort = signal => new Promise((resolve, reject) => {
    const abort = () => reject(new Error('synthetic user interruption'))
    if (signal.aborted) return abort()
    signal.addEventListener('abort', abort, { once: true })
    startProvider()
  })
  const runner = stageRunner.create({
    cfgGet: () => ({ stageOn: true, stageVoiceOn: false }),
    localFree: () => true,
    stage,
    llm: {
      chatOnce: async () => { modelCalls++; return '只谈这段作品的表达。' },
      chatStreamWriting: async request => { modelCalls++; return waitForAbort(request.signal) }
    },
    llmCfg: () => ({ baseUrl: 'http://fixture.invalid', apiKey: '', model: 'fixture', replyLang: 'zh' }),
    wsDir: () => workspace,
    spaceDir: () => space,
    roleId: () => 'p2-role',
    userBusy: () => busy,
    expressionGate: () => busy ? { ok: false, why: 'busy' } : { ok: true },
    say: async () => { sayCalls++; return { displayed: true } },
    now: () => now,
    monotonicNow: () => mono,
    sleep: async ms => { now += ms; mono += ms },
    pickScene: () => kind,
    spark: { claim: () => ({ ok: true }), release () {} },
    activity
  })
  activity.setFinishSink(row => { finishCalls++; return row })
  t.after(() => { runner.stop(); activity.setFinishSink(null); fs.rmSync(root, { recursive: true, force: true }) })
  return { runner, workspace, space, startProvider, providerStarted, setBusy: value => { busy = value }, stats: () => ({ modelCalls, sayCalls, finishCalls }) }
}

test('P2 read-only activity yields after reading and does not start a narration request when the user returns', async t => {
  const f = fixture(t, 'files', { interruptAfterFileRead: true })
  await f.runner.runSession()
  const current = activity.current(f.workspace), stats = f.stats()
  assert.equal(current.status, 'paused')
  assert.equal(current.pauseWhy, 'user-talking')
  assert.equal(current.depth, 'skimmed')
  assert.match(current.progress.text, /draft\.md/)
  assert.deepEqual(stats, { modelCalls: 0, sayCalls: 0, finishCalls: 0 })
})

test('P2 simulated cooking aborts its in-flight local stage and keeps the unfinished checkpoint', async t => {
  const f = fixture(t, 'cook')
  const run = f.runner.runSession()
  await f.providerStarted
  f.setBusy(true)
  await run
  const current = activity.current(f.workspace), stats = f.stats()
  assert.equal(current.status, 'paused')
  assert.equal(current.pauseWhy, 'user-talking')
  assert.equal(current.workPlan.phases.length, 0)
  assert.equal(current.completionEvidence, null)
  assert.equal(fs.existsSync(path.join(f.space, '模拟做饭-' + current.activityId + '.md')), false)
  assert.deepEqual(stats, { modelCalls: 1, sayCalls: 0, finishCalls: 0 })
})
