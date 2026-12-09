'use strict'
const test = require('node:test'), assert = require('node:assert/strict')
const fs = require('node:fs'), os = require('node:os'), path = require('node:path')
const { pathToFileURL } = require('node:url')
const imp = p => import(pathToFileURL(path.resolve(__dirname, '../src/assistant/core', p)).href)
const stop = content => ({ content, toolCalls: [], finishReason: 'stop', transport: { sawDone: true, sawFinish: true } })
const draft = '这条更正已经在账上了，不用重复记。'
async function setup(t, id) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ryza-receipt-grounding-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const cfg = await imp('config.js'); cfg.initDataDir(dir)
  cfg.getConfig().provider = { type: 'mock', model: 'fixture' }; cfg.getConfig().languageGuard = false
  const { Session } = await imp('core/session.js'), { memory } = await imp('memory/memoryStore.js')
  const registry = await imp('tools/registry.js'), original = registry.get('remember')
  let executions = 0
  registry.register({ ...original, exec: async (...args) => { executions++; return original.exec(...args) } })
  t.after(() => registry.register(original))
  const session = new Session({ id, name: '莱莎', tools: ['remember'], replyLang: 'zh' })
  memory.extractTurn(id, '我喜欢红茶。', '')
  return { session, memory, dir, executions: () => executions }
}
for (const unavailable of [false, true]) test('real rejected old-value save keeps its exact cause separate from the applied correction: ' + (unavailable ? 'review unavailable' : 'delivered'), async t => {
  const f = await setup(t, 'rejected-save-' + unavailable), visible = [], requests = []
  f.session.provider.chat = async opts => {
    requests.push(structuredClone(opts.messages))
    if (requests.length === 1) return { ...stop('先记一下。'), toolCalls: [{ id: 'mixed-old-new', name: 'remember', arguments: JSON.stringify({ text: '用户现在喜欢绿茶，不再喜欢红茶（用户本人口头更正）' }) }] }
    if (requests.length === 2) return stop(draft)
    assert.equal(requests.length, 3, 'only one tools-off pass follows the actual failed receipt')
    assert.deepEqual(opts.tools, [])
    const frame = JSON.parse(opts.messages[1].content), receipt = frame.sources.toolResults[0]
    assert.ok(frame.reasons.includes('business-failed-receipt'))
    assert.equal(receipt.result.ok, false); assert.equal(receipt.result.committed, false)
    assert.equal(receipt.result.error, '这段内容已被用户明确更正，不重新保存为当前约定')
    assert.match(frame.sources.toolOutcome, /这段内容已被用户明确更正，不重新保存为当前约定/)
    assert.match(frame.sources.userRevision.text, /绿茶/)
    assert.ok(!frame.sources.conversation.some(m => m.role === 'assistant'), 'unsupported earlier drafts cannot be evidence')
    assert.equal(visible.length, 0); assert.equal(f.executions(), 1)
    if (unavailable) throw Error('synthetic review unavailable')
    return stop('现在按你更正的绿茶来；这次保存没有成功。')
  }
  const result = await f.session.send('我不再喜欢红茶，现在喜欢绿茶。', { vision: false, onDelta: text => visible.push(text) })
  assert.equal(requests.length, 3); assert.equal(f.executions(), 1)
  assert.ok(f.memory.effective(f.session.role.id).some(r => r.text.includes('绿茶')))
  const stored = fs.readFileSync(path.join(f.dir, 'history', f.session.role.id + '.json'), 'utf8')
  assert.ok(!stored.includes(draft), 'the unsupported failure explanation never enters delivered history')
  if (unavailable) {
    assert.equal(result.delivery.reason, 'grounding-unavailable'); assert.equal(result.content, ''); assert.deepEqual(visible, [])
  } else {
    assert.equal(result.delivery.status, 'delivered'); assert.deepEqual(visible, [result.content])
    assert.equal(f.session.history.at(-1).content, result.content)
  }
})
