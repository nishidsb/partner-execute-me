'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { pathToFileURL } = require('node:url')
const imp = p => import(pathToFileURL(path.resolve(__dirname, '../src/assistant/core', p)).href)
const draft = '我小时候学骑车摔过，膝盖流血了。'
const answer = '我没有这段经历。你有过类似经历吗？'
const input = '你小时候学骑车摔倒是什么感觉？'
const reasoning = 'synthetic provider protocol reasoning: verify the recall result before answering'
const call = { id: 'read-riding-memory', name: 'recall_memory', arguments: '{"query":"骑车"}' }
const stop = content => ({ content, toolCalls: [], finishReason: 'stop', transport: { sawDone: true, sawFinish: true } })
const requestTool = () => ({ ...stop(draft), reasoning, toolCalls: [{ ...call }], finishReason: 'tool_calls' })

async function setup (t, id) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ryza-tool-draft-'))
  const cfg = await imp('config.js')
  cfg.initDataDir(dir)
  cfg.getConfig().provider = { type: 'mock', model: 'deepseek-reasoner-fixture' }
  cfg.getConfig().languageGuard = false
  const { Session } = await imp('core/session.js')
  const registry = await imp('tools/registry.js')
  const original = registry.get('recall_memory')
  let executions = 0
  registry.register({ ...original, exec: async (...args) => { executions++; return original.exec(...args) } })
  registry.setGate(name => name === 'recall_memory')
  t.after(() => { registry.register(original); registry.setGate(null); fs.rmSync(dir, { recursive: true, force: true }) })
  const role = { id, name: '莱莎', persona: '只按实际来源回答。', replyLang: 'zh', tools: ['recall_memory'] }
  return { dir, Session, role, session: new Session(role), historyFile: path.join(dir, 'history', id + '.json'), executions: () => executions }
}

function storedRows (f) { return JSON.parse(fs.readFileSync(f.historyFile, 'utf8')) }
function assertProtocolRows (rows) {
  const protocol = rows.find(m => m.role === 'assistant' && m.toolCalls?.some(c => c.id === call.id))
  assert.ok(protocol, 'the actual tool invocation must remain in history')
  assert.equal(protocol.content, '', 'an undelivered tool-call draft is not dialogue history')
  assert.equal(protocol.reasoning, reasoning, 'provider reasoning remains protocol data')
  assert.deepEqual(protocol.toolCalls, [call], 'tool IDs, names and exact serialized parameters remain unchanged')
  const result = rows.find(m => m.role === 'tool' && m.tool_call_id === call.id)
  assert.ok(result && result.name === call.name && result.content, 'the real tool result remains paired with its original ID')
  assert.ok(!rows.some(m => m.role === 'assistant' && String(m.content || '').includes(draft)))
  assert.ok(!JSON.stringify(rows).includes('旧约定已被用户更正'), 'empty protocol content cannot invent a user correction')
  return { protocol, result }
}

function assertProviderProtocol (messages) {
  const protocol = messages.find(m => m.role === 'assistant' && m.tool_calls?.some(c => c.id === call.id))
  assert.ok(protocol)
  assert.equal(protocol.content, null, 'provider receives a protocol-only assistant message, not the old draft or final answer')
  assert.equal(protocol.reasoning_content, reasoning, 'DeepSeek reasoning_content must remain byte-for-byte intact')
  assert.deepEqual(protocol.tool_calls, [{ id: call.id, type: 'function', function: { name: call.name, arguments: call.arguments } }])
  assert.ok(messages.some(m => m.role === 'tool' && m.tool_call_id === call.id))
  assert.ok(!messages.some(m => m.role === 'assistant' && String(m.content || '').includes(draft)))
  assert.ok(!JSON.stringify(messages).includes('旧约定已被用户更正'))
}

test('grounded tool-turn success preserves receipts and protocol while removing the undelivered draft from disk, reload and the next request', async t => {
  const f = await setup(t, 'grounded-tool-success'), requests = [], visible = []
  f.session.provider.chat = async opts => {
    requests.push(structuredClone(opts.messages))
    if (requests.length === 1) return requestTool()
    if (requests.length === 2) return stop(draft)
    assert.match(opts.messages[0].content, /正在为原角色定稿/)
    assert.deepEqual(opts.tools, [])
    return stop(answer)
  }
  const result = await f.session.send(input, { vision: false, onDelta: text => visible.push(text) })
  assert.equal(result.content, answer); assert.deepEqual(visible, [answer]); assert.equal(requests.length, 3)
  assert.equal(f.executions(), 1, 'source drafting must not execute the tool again')
  const saved = assertProtocolRows(storedRows(f)), live = assertProtocolRows(f.session.history)
  assert.equal(saved.result.content, live.result.content)
  assert.equal(storedRows(f).filter(m => m.role === 'assistant' && m.content === answer).length, 1, 'final answer is stored once, after the tool results')
  assertProviderProtocol(requests[1])
  const loaded = new f.Session(f.role); assertProtocolRows(loaded.history)
  let nextRequest
  loaded.provider.chat = async opts => { nextRequest = structuredClone(opts.messages); return stop('继续聊。') }
  await loaded.send('接着聊。', { vision: false })
  assertProviderProtocol(nextRequest)
  assert.equal(nextRequest.filter(m => m.role === 'assistant' && m.content === answer).length, 1)
  assert.equal(f.executions(), 1)
})

test('failed source drafting persists the actual tool receipt but never stores or replays its unsupported draft', async t => {
  const f = await setup(t, 'grounded-tool-failed'), visible = []; let requests = 0
  f.session.provider.chat = async opts => {
    requests++
    if (requests === 1) return requestTool()
    if (requests === 2) return stop(draft)
    assert.match(opts.messages[0].content, /正在为原角色定稿/)
    throw Error('synthetic source drafting unavailable')
  }
  const result = await f.session.send(input, { vision: false, onDelta: text => visible.push(text) })
  assert.equal(result.content, ''); assert.equal(result.delivery.reason, 'grounding-unavailable')
  assert.equal(requests, 3); assert.deepEqual(visible, []); assert.equal(f.executions(), 1)
  assertProtocolRows(storedRows(f)); assertProtocolRows(f.session.history)
  assert.ok(!storedRows(f).some(m => m.role === 'assistant' && m.content === answer), 'a failed drafting pass must not fabricate a final answer')
  const loaded = new f.Session(f.role); let nextRequest
  loaded.provider.chat = async opts => { nextRequest = structuredClone(opts.messages); return stop('继续聊。') }
  await loaded.send('接着聊。', { vision: false })
  assertProviderProtocol(nextRequest); assert.equal(f.executions(), 1)
})

test('legacy 0.98.50 tool drafts are isolated on load before UI, handoff and future request readers can consume them', async t => {
  const f = await setup(t, 'legacy-tool-draft')
  const legacy = [
    { role: 'user', content: input, at: 1000 },
    { role: 'assistant', content: draft, sub: 'old translated draft', reasoning, toolCalls: [call], at: 1001 },
    { role: 'tool', tool_call_id: call.id, name: call.name, content: '{"hits":[]}', at: 1002 },
    { role: 'assistant', content: answer, at: 1003 }
  ]
  fs.mkdirSync(path.dirname(f.historyFile), { recursive: true }); fs.writeFileSync(f.historyFile, JSON.stringify(legacy))
  const loaded = new f.Session(f.role), protocol = assertProtocolRows(loaded.history).protocol
  assert.ok(!protocol.sub, 'a legacy translated tool draft cannot remain as a displayable subtitle')
  assert.equal(loaded.history.at(-1).content, answer)
  let nextRequest
  loaded.provider.chat = async opts => { nextRequest = structuredClone(opts.messages); return stop('继续聊。') }
  await loaded.send('接着聊。', { vision: false })
  assertProviderProtocol(nextRequest); assertProtocolRows(storedRows(f)); assert.equal(f.executions(), 0, 'loading a receipt never re-executes the tool')
})

test('the provider 400 flat-history fallback retains the tool result without reintroducing the undelivered draft or repeating execution', async t => {
  const f = await setup(t, 'flat-tool-draft'), requests = []
  f.session.provider.chat = async opts => {
    requests.push(structuredClone(opts.messages))
    if (requests.length === 1) return requestTool()
    if (requests.length === 2) throw Object.assign(new Error('synthetic protocol 400'), { status: 400 })
    if (requests.length === 3) return stop(draft)
    assert.match(opts.messages[0].content, /正在为原角色定稿/)
    return stop(answer)
  }
  const result = await f.session.send(input, { vision: false })
  assert.equal(result.content, answer); assert.equal(requests.length, 4); assert.equal(f.executions(), 1)
  assert.ok(requests[2].every(m => m.role !== 'tool' && !m.tool_calls), 'fallback remains ordinary messages without orphan tool protocol')
  assert.ok(requests[2].some(m => m.role === 'user' && m.content.includes('【工具 recall_memory 的结果】')))
  assert.ok(!requests[2].some(m => m.role === 'assistant' && m.content.includes(draft)), 'flattening cannot turn a tool draft back into dialogue')
  assert.ok(!JSON.stringify(requests[2]).includes('旧约定已被用户更正'))
  assertProtocolRows(storedRows(f))
})

test('a role switch after a real tool result saves its receipt without persisting the tool-call draft or emitting a late answer', async t => {
  const f = await setup(t, 'stale-tool-draft'), visible = []; let current = true, requests = 0
  f.session.provider.chat = async () => {
    if (++requests === 1) return requestTool()
    current = false
    return stop(draft)
  }
  const result = await f.session.send(input, { vision: false, isCurrent: () => current, onDelta: text => visible.push(text) })
  assert.equal(result.stale, true); assert.equal(requests, 2); assert.deepEqual(visible, []); assert.equal(f.executions(), 1)
  assertProtocolRows(storedRows(f)); assertProtocolRows(f.session.history)
  const loaded = new f.Session(f.role); assertProtocolRows(loaded.history)
  assert.ok(!loaded.history.some(m => m.role === 'assistant' && !m.toolCalls && m.content), 'a stale turn has no delivered final answer')
})

test('saving an in-memory legacy tool protocol record cannot persist its draft body or subtitle as delivered dialogue', async t => {
  const f = await setup(t, 'save-tool-draft')
  f.session.history = [
    { role: 'user', content: input, at: 1000 },
    { role: 'assistant', content: draft, sub: 'old translated draft', reasoning, toolCalls: [call], at: 1001 },
    { role: 'tool', tool_call_id: call.id, name: call.name, content: '{"hits":[]}', at: 1002 }
  ]
  f.session.saveHistory()
  const protocol = assertProtocolRows(storedRows(f)).protocol
  assert.ok(!protocol.sub)
  assert.equal(f.executions(), 0)
})

test('an incomplete legacy tool envelope cannot become an invented user correction after tool-chain repair removes its calls', async t => {
  const f = await setup(t, 'legacy-incomplete-tool-draft')
  fs.mkdirSync(path.dirname(f.historyFile), { recursive: true })
  fs.writeFileSync(f.historyFile, JSON.stringify([
    { role: 'user', content: input, at: 1000 },
    { role: 'assistant', content: draft, sub: 'old translated draft', reasoning, toolCalls: [call], at: 1001 },
    { role: 'user', content: '上次没有收到答复。', at: 1002 }
  ]))
  const loaded = new f.Session(f.role)
  assert.equal(loaded.history[1].content, '')
  assert.equal(loaded.history[1].toolCalls, undefined, 'the legacy unmatched call is repaired by the existing chain owner')
  let nextRequest
  loaded.provider.chat = async opts => { nextRequest = structuredClone(opts.messages); return stop('继续聊。') }
  await loaded.send('接着聊。', { vision: false })
  assert.ok(!nextRequest.some(m => m.role === 'assistant' && m.content === '（旧约定已被用户更正）'), 'an empty repaired envelope is not an obsolete user preference')
  assert.ok(!JSON.stringify(nextRequest).includes(draft))
  assert.ok(!nextRequest.some(m => m.role === 'tool' || m.tool_calls), 'a missing tool result cannot be fabricated or retried')
  assert.equal(f.executions(), 0)
})
