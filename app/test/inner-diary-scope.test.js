'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const inner = require('../src/main/companion/inner')
const self = require('../src/main/companion/self')
const eventCorrections = require('../src/main/companion/eventCorrections')

const date = '2026-11-27'
const diaryPath = (ws, day = date) => path.join(ws, 'self', 'days', day + '.md')
const growthPath = ws => path.join(ws, 'self', 'growth.md')
const indexPath = ws => path.join(ws, 'self', 'index.jsonl')

function workspace (note = '原始事件') {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'ryza-diary-scope-'))
  self.appendEvent(ws, { kind: 'user', text: note, at: new Date(date + 'T12:00:00').getTime() })
  return ws
}

function deferred () {
  let resolve
  const promise = new Promise(r => { resolve = r })
  return { promise, resolve }
}

function diary (body, summary = '今天最重要的事') {
  return { content: body + '\n[摘要] ' + summary }
}

function readOptional (file) {
  try { return fs.readFileSync(file, 'utf8') } catch { return '' }
}

test('diary snapshots role, workspace, persona and events across A→B→A', async t => {
  const a = workspace('A 的事件')
  const b = workspace('B 的事件')
  const gate = deferred()
  let args
  inner.setContext({
    wsDir: a, roleId: 'role-a', persona: 'A 人设', personaName: '甲', log: () => {},
    diaryWriter: value => { args = value; return gate.promise }
  })
  t.after(() => inner.setContext({ wsDir: '', roleId: '', diaryWriter: null }))

  const pending = inner.writeDayDiary(date)
  assert.equal(args.roleId, 'role-a')
  assert.equal(args.workspace, a)
  assert.match(args.messages[0].content, /A 人设/)
  assert.match(args.messages[1].content, /A 的事件/)

  inner.setContext({ wsDir: b, roleId: 'role-b', persona: 'B 人设', personaName: '乙' })
  inner.setContext({ wsDir: a, roleId: 'role-a-new-session', persona: '新 A 人设', personaName: '甲二' })
  gate.resolve(diary('A 在旧上下文里写下的日记。'))
  const result = await pending

  assert.equal(result.ok, true)
  assert.equal(result.workspace, a)
  assert.equal(result.roleId, 'role-a')
  assert.equal(fs.readFileSync(diaryPath(a), 'utf8'), 'A 在旧上下文里写下的日记。\n')
  assert.equal(fs.existsSync(diaryPath(b)), false)
  assert.equal(self.getState(a).dayWrittenDate, date)
  assert.equal(self.getState(b).dayWrittenDate, undefined)
})

test('current diary commits body, growth, index and only its captured event count', async t => {
  const ws = workspace('事件甲')
  let captured
  inner.setContext({
    wsDir: ws, roleId: 'role-current', persona: '当前人设', log: () => {},
    diaryWriter: async args => { captured = args; return diary('我记下了今天发生的事。', '记住这件事') }
  })
  t.after(() => inner.setContext({ wsDir: '', roleId: '', diaryWriter: null }))

  const result = await inner.writeDayDiary(date)
  assert.equal(result.ok, true)
  assert.equal(result.eventCount, 1)
  assert.equal(captured.workspace, ws)
  assert.equal(captured.roleId, 'role-current')
  assert.equal(self.readDay(ws, date), '我记下了今天发生的事。')
  assert.equal(self.getState(ws).dayWrittenDate, date)
  assert.equal(self.getState(ws).dayWrittenCount, 1)
  assert.match(readOptional(growthPath(ws)), /记住这件事/)
  assert.equal(self.readIndex(ws, 10).find(x => x.date === date).summary, '记住这件事')
})

for (const mutation of ['edited', 'deleted', 'created']) {
  test('diary source changed while writing (' + mutation + ') is preserved and rejected', async t => {
    const ws = workspace()
    const file = diaryPath(ws)
    if (mutation !== 'created') self.writeDay(ws, date, '旧日记内容。')
    const gate = deferred()
    inner.setContext({
      wsDir: ws, roleId: 'role-conflict', log: () => {},
      diaryWriter: () => gate.promise
    })
    t.after(() => inner.setContext({ wsDir: '', roleId: '', diaryWriter: null }))

    const pending = inner.writeDayDiary(date)
    if (mutation === 'edited') fs.writeFileSync(file, '用户修改过的日记。\n')
    else if (mutation === 'deleted') fs.unlinkSync(file)
    else fs.writeFileSync(file, '新建的用户日记。\n')
    gate.resolve(diary('模型生成的新版本。'))

    const result = await pending
    assert.equal(result.ok, false)
    assert.equal(result.error, 'diary-conflict')
    if (mutation === 'deleted') assert.equal(fs.existsSync(file), false)
    else assert.match(fs.readFileSync(file, 'utf8'), /用户|新建/)
    assert.equal(self.getState(ws).dayWrittenCount, undefined)
    assert.equal(readOptional(growthPath(ws)), '')
    assert.equal(readOptional(indexPath(ws)), '')
  })
}

test('diary requires injected local writer and preserves writer failure reason', async t => {
  const ws = workspace()
  inner.setContext({ wsDir: ws, roleId: 'role-no-writer', llmCfg: { model: 'cloud-config' }, log: () => {}, diaryWriter: null })
  t.after(() => inner.setContext({ wsDir: '', roleId: '', diaryWriter: null }))
  assert.deepEqual(await inner.writeDayDiary(date), { ok: false, error: 'local-writing-unavailable' })

  inner.setContext({ diaryWriter: async () => ({ content: '', reason: 'provider-unavailable' }) })
  assert.deepEqual(await inner.writeDayDiary(date), { ok: false, error: 'provider-unavailable' })
  assert.equal(self.getState(ws).dayWrittenCount, undefined)
  assert.equal(fs.existsSync(diaryPath(ws)), false)
})

test('diary writer exception returns real reason and does not mark events as written', async t => {
  const ws = workspace()
  inner.setContext({
    wsDir: ws, roleId: 'role-provider-error', log: () => {},
    diaryWriter: async () => { throw new Error('local-generation-failed') }
  })
  t.after(() => inner.setContext({ wsDir: '', roleId: '', diaryWriter: null }))
  const result = await inner.writeDayDiary(date)
  assert.equal(result.ok, false)
  assert.equal(result.error, 'local-generation-failed')
  assert.equal(self.getState(ws).dayWrittenCount, undefined)
  assert.equal(fs.existsSync(diaryPath(ws)), false)
})

for (const change of ['added-event', 'corrected-event', 'retracted-correction']) {
  test('diary rejects changed source events after writer await (' + change + ')', async t => {
    const ws = workspace('触发日记的原始事件')
    if (change === 'retracted-correction') {
      self.appendEvent(ws, { kind: 'reply', text: '仍然保留在日记里的事件', at: new Date(date + 'T12:30:00').getTime() })
    }
    const sourceEvent = self.readEvents(ws, date)[0]
    const eventId = eventCorrections.eventId(sourceEvent)
    const correctionFile = path.join(ws, 'self', 'event-corrections.json')
    if (change === 'retracted-correction') {
      fs.writeFileSync(correctionFile, JSON.stringify({
        version: 1,
        items: [{ eventId, active: true, reason: 'test correction' }]
      }))
    }
    const gate = deferred()
    inner.setContext({
      wsDir: ws, roleId: 'role-event-race', log: () => {},
      diaryWriter: () => gate.promise
    })
    t.after(() => inner.setContext({ wsDir: '', roleId: '', diaryWriter: null }))

    const pending = inner.writeDayDiary(date)
    if (change === 'added-event') {
      self.appendEvent(ws, { kind: 'user', text: '生成期间新增的事件', at: new Date(date + 'T13:00:00').getTime() })
    } else if (change === 'corrected-event') {
      const corrections = fs.existsSync(correctionFile)
        ? JSON.parse(fs.readFileSync(correctionFile, 'utf8'))
        : { version: 1, items: [] }
      corrections.items.push({ eventId, active: true, reason: 'corrected while generating' })
      fs.writeFileSync(correctionFile, JSON.stringify(corrections))
    } else {
      assert.deepEqual(eventCorrections.rollback(ws, [eventId]), true)
    }
    gate.resolve(diary('基于过期事件快照写成的日记。'))

    const result = await pending
    assert.equal(result.ok, false)
    assert.equal(result.error, 'event-source-changed')
    assert.equal(fs.existsSync(diaryPath(ws)), false)
    assert.equal(self.getState(ws).dayWrittenCount, undefined)
  })
}

test('diary does not claim durable cursor when state persistence fails', async t => {
  const ws = workspace()
  // A directory at the state-file path creates a real deterministic write error.
  fs.mkdirSync(path.join(ws, 'self', 'state.json'))
  inner.setContext({
    wsDir: ws, roleId: 'role-state-failure', log: () => {},
    diaryWriter: async () => diary('正文已提交，但状态无法落盘。')
  })
  t.after(() => inner.setContext({ wsDir: '', roleId: '', diaryWriter: null }))
  const result = await inner.writeDayDiary(date)

  assert.equal(result.ok, false)
  assert.equal(result.error, 'diary-state-write-failed')
  assert.equal(result.diaryCommitted, true)
  assert.equal(fs.readFileSync(diaryPath(ws), 'utf8'), '正文已提交，但状态无法落盘。\n')
  assert.equal(self.getState(ws).dayWrittenCount, undefined)
  assert.equal(readOptional(growthPath(ws)), '')
  assert.equal(readOptional(indexPath(ws)), '')
})
