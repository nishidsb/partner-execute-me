'use strict'
const test = require('node:test'), assert = require('node:assert/strict')
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), { pathToFileURL } = require('node:url')
const imp = p => import(pathToFileURL(path.resolve(__dirname, '../src/assistant/core', p)).href)
const correction = '我不再喜欢红茶，现在喜欢绿茶。'
const done = { content: '好，我记下这个变化了。', toolCalls: [], finishReason: 'stop', transport: { sawDone: true, sawFinish: true, readError: false } }
async function setup(t, role) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ryza-current-input-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const cfg = await imp('config.js'); cfg.initDataDir(dir)
  const { Session } = await imp('core/session.js'), { memory } = await imp('memory/memoryStore.js')
  const session = new Session({ id: role, name: '莱莎', persona: '只根据实际来源回答。', replyLang: 'zh', tools: ['recall_memory'] })
  memory.extractTurn(role, '我喜欢红茶，请把这个偏好记住。', '')
  session.history = [{ role: 'user', content: '我喜欢红茶。', at: Date.now() - 3000 }, { role: 'assistant', content: '你喜欢红茶。', at: Date.now() - 2000 }]
  return { session, memory }
}
for (const [id, text] of [
  ['original', correction],
  ['extra-instruction', correction + '请再给我出一道数字谜语。'],
  ['quoted', '小说里有人说：“我不再喜欢红茶，现在喜欢绿茶。”这里只是在讨论角色台词。']
]) test('provider retains actual current input: ' + id, async t => {
  const { session, memory } = await setup(t, id), calls = []
  session.provider = { model: 'input-fixture', chat: async opts => { calls.push(structuredClone(opts.messages)); return done } }
  await session.send(text, { vision: false })
  assert.equal(calls[0].filter(m => m.role === 'user').at(-1).content, text)
  assert.ok(session.history.some(m => m.role === 'user' && m.content === text))
  if (id === 'quoted') {
    assert.ok(memory.recallForPrompt(id, '红茶', 8).some(f => f.text.includes('我喜欢红茶')))
    assert.ok(!memory.list(id).some(f => f.revision))
  } else {
    assert.ok(memory.list(id).some(f => f.status === 'superseded'))
    assert.match(calls[0][0].content, /用户现在喜欢绿茶/)
    assert.ok(calls[0].slice(1, -1).every(m => !m.content.includes('喜欢红茶')))
    // The prior current record becomes history on the next send.
    await session.send('请按现在的偏好回答。', { vision: false })
    assert.ok(!calls.at(-1).slice(1).some(m => m.content === text))
    assert.ok(!calls.at(-1).slice(1).some(m => m.content.includes('我不再喜欢红茶')))
  }
})

test('tool and 400 rebuilds keep current identity while projecting equal-text and equal-time old records', async t => {
  const { session, memory } = await setup(t, 'rebuild'), calls = []
  const registry = await imp('tools/registry.js'); registry.setGate(n => n === 'recall_memory'); t.after(() => registry.setGate(null))
  session.history.unshift({ role: 'user', content: correction, at: Date.now() })
  session.provider = { model: 'input-fixture', chat: async opts => {
    calls.push(structuredClone(opts.messages))
    const inputs = opts.messages.filter(m => m.role === 'user')
    assert.equal(inputs.filter(m => m.content.includes(correction)).length, 1, 'only this send has an exemption')
    assert.ok(inputs.some(m => m.content.includes(correction)))
    if (calls.length === 1) {
      const current = session.history.at(-1)
      session.history[0].at = current.at
      current.external = true; current.via = 'qq' // tagging copies this record on rebuild
      return { ...done, content: '', toolCalls: [{ id: 'recall', name: 'recall_memory', arguments: '{"query":"绿茶"}' }] }
    }
    if (calls.length === 2) throw Object.assign(new Error('controlled rebuild'), { status: 400 })
    return done
  } }
  await session.send(correction, { vision: false })
  assert.equal(calls.length, 3)
  assert.ok(calls[1].some(m => m.role === 'tool'))
  assert.ok(calls[2].some(m => m.role === 'user' && m.content.includes('【工具 recall_memory 的结果】')))
  assert.ok(memory.list('rebuild').some(f => f.revision && f.text.includes('绿茶')))
  assert.equal(session.history[0].content, correction, 'projection never edits persisted records')
})

test('a late obsolete source cannot bypass the correction owner, and stale tool loops stop', async t => {
  const { session, memory } = await setup(t, 'late'), calls = []
  let release, entered
  const pending = new Promise(r => { release = r }), started = new Promise(r => { entered = r })
  let current = true
  session.provider = { model: 'input-fixture', chat: async opts => { calls.push(structuredClone(opts.messages)); entered(); await pending; return { ...done, content: '', toolCalls: [{ id: 'late', name: 'remember', arguments: '{"text":"用户喜欢红茶"}' }] } } }
  const sending = session.send('我喜欢红茶。', { vision: false, isCurrent: () => current })
  await started
  memory.observeUser('late', correction, { source: 'user:chat' })
  current = false; release()
  const result = await sending
  assert.equal(result.stale, true)
  assert.equal(calls.length, 1)
  assert.ok(memory.list('late').some(f => f.status === 'superseded'))
  assert.equal(memory.projectText('late', '用户喜欢红茶。'), '')
})

test('correction recall and the real recall tool retain original event time after reinforcement', async t => {
  const { session, memory } = await setup(t, 'correction-time')
  const correctionAt = Date.now() - 1500
  const fact = memory.observeUser('correction-time', correction, { source: 'user:chat' }, correctionAt)
  const timestamp = new Date(correctionAt).toISOString()
  const shown = memory.recallForPrompt('correction-time', '绿茶', 6)[0].shown
  assert.ok(shown.includes(timestamp))
  assert.match(shown, /用户明确更正/)
  assert.match(shown, /不推定何时开始/)
  memory.recallForPrompt('correction-time', '绿茶', 6)
  const prompt = session.buildSystem('那我平时喜欢喝什么？')
  assert.ok(prompt.includes(timestamp))
  assert.doesNotMatch(prompt, /忽然想起一件旧事/)
  const registry = await imp('tools/registry.js')
  registry.setGate(n => n === 'recall_memory'); t.after(() => registry.setGate(null))
  const result = await registry.exec('recall_memory', { query: '绿茶' }, { roleId: 'correction-time' })
  assert.ok(result.result.hits.some(f => f.text.includes(timestamp)))
  assert.equal(memory.list('correction-time').find(f => f.id === fact.id).at, correctionAt)
})
