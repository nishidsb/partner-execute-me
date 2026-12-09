'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const http = require('node:http')
const { create } = require('../src/main/companion/localTalkTask')
const active = require('../src/main/companion/activeCompanionship')
const inner = require('../src/main/companion/inner')
const self = require('../src/main/companion/self')

test('personal diary uses local 4B writing with explicit source, clean terminal and independent feature switches', async t => {
  const requests = [], checks = []
  let finishReason = 'stop', paused = false, source = 'diary', cloud = 0
  const server = http.createServer(async (req, res) => {
    let body = ''
    for await (const chunk of req) body += chunk
    requests.push(JSON.parse(body))
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    res.end('data: ' + JSON.stringify({ choices: [{ delta: { content: '今天重新读了自己的短句，决定保留简短的结尾。\n[摘要] 重新想了想结尾' }, finish_reason: finishReason }] }) + '\n\ndata: [DONE]\n\n')
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => { server.closeAllConnections(); server.close(); inner.setContext({ wsDir: '', diaryWriter: null }) })

  const task = create({
    bus: { run: async (_kind, fn) => fn() },
    route: () => ({ baseUrl: 'http://127.0.0.1:' + server.address().port + '/v1', model: 'qwen3.5:4b' }),
    stopProof: async () => ({ stopped: true, method: 'controlled-loopback' }),
    admission: ctx => {
      checks.push(ctx)
      return active.decideSelfWorkAdmission({
        input: { available: true, humanIdleMs: 20 * 60e3 },
        config: { stageOn: false, curiosityOn: false, petPaused: paused },
        taskKind: ctx.writingSource === 'diary' ? 'diary' : ctx.taskKind,
        modelAdmission: decision => active.resourceGate({ cpuLoad: 0.1, gpuLoad: 0.1, freeBytes: 8 * 1024 ** 3, ageMs: 1, ...decision })
      })
    }
  })
  const date = self.dateStr()
  const setup = () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ryza-local-diary-'))
    self.appendEvent(dir, { kind: 'self', text: '想把结尾写短些。', meta: { evidence: 'unverified-model-output', src: 'curiosity' } })
    inner.setContext({
      wsDir: dir, roleId: 'diary-role', log: () => {},
      llmCfg: { baseUrl: 'https://cloud.invalid/v1', model: 'cloud-trap' },
      diaryWriter: args => task.run({ ...args, taskKind: 'writing', writingSource: source })
    })
    return dir
  }
  const llm = require('../src/main/companion/llm'), previous = llm.chatStreamAuto
  llm.chatStreamAuto = async () => { cloud++; throw Error('diary may not fall back to cloud') }
  t.after(() => { llm.chatStreamAuto = previous })

  const validDir = setup()
  const valid = await inner.writeDayDiary(date)
  assert.equal(valid.ok, true)
  assert.equal(self.hasDay(validDir, date), true)
  assert.equal(requests.length, 1)
  assert.equal(requests[0].model, 'qwen3.5:4b')
  assert.equal(requests[0].think, false)
  assert.ok(requests[0].max_tokens >= 512)
  assert.ok(checks.every(ctx => ctx.taskKind === 'writing' && ctx.writingSource === 'diary'))

  finishReason = 'length'
  const truncatedDir = setup()
  const truncated = await inner.writeDayDiary(date)
  assert.equal(truncated.ok, false)
  assert.equal(self.hasDay(truncatedDir, date), false)

  paused = true
  const pausedDir = setup(), beforePause = requests.length
  assert.equal((await inner.writeDayDiary(date)).ok, false)
  assert.equal(self.hasDay(pausedDir, date), false)
  assert.equal(requests.length, beforePause)

  paused = false
  source = 'stage'
  const stageDir = setup()
  assert.equal((await inner.writeDayDiary(date)).ok, false)
  assert.equal(self.hasDay(stageDir, date), false)
  assert.equal(requests.length, beforePause, 'diary subtype never enables a disabled stage writing lane')
  assert.equal(cloud, 0)
  assert.equal(task.status().quarantined, false)
})
