'use strict'
const test = require('node:test'), assert = require('node:assert/strict')
const { create } = require('../src/main/companion/localTalkTask')
function fixture () {
  const submitted = []
  const task = create({ bus: { run: async (_, fn) => fn() }, admission: () => ({ ok: true }),
    route: () => ({ baseUrl: 'http://127.0.0.1:11434/v1', model: 'qwen3.5:4b' }),
    stopProof: async () => ({ stopped: true, method: 'fixture-native-idle' }),
    fetchImpl: async (_, options) => {
      submitted.push(JSON.parse(options.body))
      return new Response('data: ' + JSON.stringify({ choices: [{ delta: { content: '{"rows":[]}' }, finish_reason: 'stop' }] }) + '\n\ndata: [DONE]\n\n', { headers: { 'Content-Type': 'text/event-stream' } })
    } })
  return { task, submitted }
}
test('only an explicit local writing review requests provider JSON decoding with the fixed local recipe', async () => {
  const { task, submitted } = fixture()
  const result = await task.run({ taskKind: 'writing', jsonMode: true, messages: [{ role: 'user', content: '核对来源' }] })
  assert.deepEqual(submitted[0].response_format, { type: 'json_object' })
  assert.equal(submitted[0].model, 'qwen3.5:4b')
  assert.equal(submitted[0].think, false)
  assert.equal(submitted[0].reasoning_effort, 'none')
  assert.equal(result.localTask.stopConfirmed, true)
  assert.equal(result.localTask.finishReason, 'stop')
  // Provider JSON mode does not stamp source validity or repair missing claims.
  assert.equal(result.content, '{"rows":[]}')
  assert.equal(result.contentFactVerified, undefined)
})
test('normal creative writing and other local tasks keep their prose protocol', async () => {
  const { task, submitted } = fixture()
  for (const args of [{ taskKind: 'writing' }, { taskKind: 'writing', jsonMode: 'true' }, { taskKind: 'chat', jsonMode: true }, { taskKind: 'self-work', jsonMode: true }]) await task.run({ ...args, messages: [] })
  for (const request of submitted) assert.equal(Object.hasOwn(request, 'response_format'), false)
})

test('host review schema is sent only with explicit writing JSON mode and does not certify content', async () => {
  const { task, submitted } = fixture()
  const schema = { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'], additionalProperties: false }
  const result = await task.run({ taskKind: 'writing', jsonMode: true, jsonSchema: schema, messages: [] })
  assert.deepEqual(submitted[0].response_format, { type: 'json_schema', json_schema: { name: 'writing_review', strict: true, schema } })
  assert.equal(result.contentFactVerified, undefined)
  for (const args of [{taskKind:'writing'}, {taskKind:'chat',jsonMode:true}, {taskKind:'self-work',jsonMode:true}]) await task.run({...args,jsonSchema:schema,messages:[]})
  for (const request of submitted.slice(1)) assert.equal(Object.hasOwn(request,'response_format'),false)
})
