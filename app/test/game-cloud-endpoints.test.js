'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const { isLocalModelEndpoint, isCloudModelEndpoint } = require('../src/shared/model-endpoint')
const { singleton: bus, createInferBus } = require('../src/main/companion/inferBus')
const llm = require('../src/main/companion/llm')

const localUrls = ['http://127.0.0.1:11434/v1', 'http://127.2.3.4:1234/v1', 'http://localhost:8080/v1', 'http://[::1]:8080/v1', 'http://0.0.0.0:9000/v1', 'http://localhost.:8080/v1', 'http://[::ffff:127.0.0.1]:11434/v1', 'http://[::]:9000/v1']
const remote = 'https://synthetic.invalid/v1'
function result (body) {
  if (body.stream) return new Response('data: ' + JSON.stringify({ choices: [{ delta: { content: 'fixture' }, finish_reason: 'stop' }] }) + '\n\ndata: [DONE]\n\n')
  return Response.json({ choices: [{ message: { content: 'fixture' }, finish_reason: 'stop' }] })
}

test('shared endpoint classification covers local loopback without classifying similarly named remote APIs as local', () => {
  for (const url of localUrls) { assert.equal(isLocalModelEndpoint(url), true, url); assert.equal(isCloudModelEndpoint(url), false, url); assert.deepEqual(llm.localExtra(url), { reasoning_effort: 'none' }) }
  for (const url of [remote, 'https://localhost.remote.invalid/v1', 'https://127.0.0.1.remote.invalid/v1']) { assert.equal(isLocalModelEndpoint(url), false, url); assert.equal(isCloudModelEndpoint(url), true, url); assert.equal(llm.localExtra(url), null) }
})

test('game blocks every explicit local LLM adapter but permits cloud adapters without calling a local router', async t => {
  const oldFetch = global.fetch, calls = []
  bus._reset(); await bus.setGameMode(true)
  t.after(() => { global.fetch = oldFetch; llm.setRouter(null); bus._reset() })
  global.fetch = async (url, opts = {}) => { calls.push(String(url)); return /\/models$/.test(url) ? Response.json({ data: [{ id: 'fixture' }] }) : result(JSON.parse(opts.body)) }
  let routes = 0
  const localRoute = () => { routes++; return { baseUrl: localUrls[0], model: 'local' } }
  llm.setRouter({ side: localRoute, auto: localRoute, fallback: localRoute })
  const adapters = [llm.chatOnce, llm.chatOnceImpl, llm.chatStream, llm.chatStreamImpl, llm.chatStreamAuto, llm.listModels]
  for (const baseUrl of localUrls) for (const fn of adapters) await assert.rejects(() => fn({ baseUrl, model: 'fixture', messages: [] }), /game-yield/)
  assert.equal(calls.length, 0)
  for (const fn of adapters) await fn({ baseUrl: remote, model: 'fixture', messages: [] })
  assert.equal(calls.length, adapters.length); assert.ok(calls.every(url => url.startsWith(remote))); assert.equal(routes, 0)
  global.fetch = async url => { calls.push(String(url)); return new Response('fixture denied', { status: 400 }) }
  await assert.rejects(() => llm.chatStream({ baseUrl: remote, model: 'fixture', messages: [] }), /LLM 400/)
  assert.equal(routes, 0); assert.equal(calls.length, adapters.length + 1)
})

test('entering game aborts local inference, keeps cloud foreground and background alive, and human return still stops cloud background', async () => {
  const b = createInferBus(), jobs = []
  const wait = signal => new Promise((resolve, reject) => { jobs.push({ signal, resolve }); signal.addEventListener('abort', () => reject(signal.reason), { once: true }) })
  const local = b.guard(wait, { local: true, background: false })
  const fg = b.guard(wait, { local: false, background: false })
  const bg = b.guard(wait, { local: false, background: true })
  const localResult = assert.rejects(local, /game-yield/)
  const bgResult = assert.rejects(bg, /human-return/)
  await b.setGameMode(true); await localResult
  assert.equal(jobs[0].signal.aborted, true); assert.equal(jobs[1].signal.aborted, false); assert.equal(jobs[2].signal.aborted, false)
  b.cancelBackground('human-return'); await bgResult
  assert.equal(jobs[1].signal.aborted, false); jobs[1].resolve('cloud-fg'); assert.equal(await fg, 'cloud-fg')
  b.stop()
})

test('core provider game guard uses its actual endpoint and cloud failures never execute local fallback', async t => {
  const core = await import('../src/assistant/core/models/index.js')
  bus._reset(); await bus.setGameMode(true); core.setInferenceGuard(bus.guard)
  let fallbacks = 0
  core.setChatFallback(async () => { fallbacks++; return { content: 'must not run' } })
  t.after(() => { core.setInferenceGuard(null); core.setChatFallback(null); bus._reset() })
  for (const baseUrl of localUrls) await assert.rejects(() => core.createProvider({ type: 'mock', baseUrl }).chat({ background: false, messages: [{ role: 'user', content: 'fixture' }] }), /game-yield/)
  const provider = core.createProvider({ type: 'mock', baseUrl: remote })
  assert.equal((await provider.chat({ background: false, messages: [{ role: 'user', content: 'fixture' }] })).content, '[mock] fixture')
  await assert.rejects(() => provider.chat({ background: false, messages: [{ role: 'user', content: 'fail:fixture' }] }), /mock/)
  assert.equal(fallbacks, 0)
})

test('game cloud writing retains persistent scene and call limits without probing a local model', async t => {
  const fs = require('node:fs'), os = require('node:os'), path = require('node:path')
  const writing = require('../src/main/companion/stageWriting'), dir = fs.mkdtempSync(path.join(os.tmpdir(), 'game-cloud-write-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  let time = new Date(2026, 11, 16, 12).getTime(), calls = 0
  const file = path.join(dir, 'quota.json')
  const config = () => ({ apiBaseUrl: remote, apiModel: 'fixture', apiKey: 'synthetic' })
  const make = () => writing.create({ budget: writing.createBudget({ file, now: () => time }), bus: { isGamePeriod: () => true }, config, isAway: () => false,
    models: () => { throw Error('must not inspect local model during game') }, resources: () => { throw Error('must not probe WMI') }, localTask: () => { throw Error('must not start local model') }, allowed: () => true,
    stream: async args => { args.beforeRequest(); calls++; assert.equal(args.extra.max_tokens <= 1500, true); assert.equal(args.noRetry, true); return { content: 'fixture', finishReason: 'stop' } } })
  for (let i = 0; i < 3; i++) {
    const writer = make(), selected = writer.route(); assert.deepEqual(selected, { cloud: true })
    const scene = writer.open(selected); await scene.write({ messages: [] }); await scene.write({ messages: [] }); await assert.rejects(() => scene.write({ messages: [] }), /writing-call-limit/); scene.finish(false)
    assert.equal(make().route(), null); time += 46 * 60000
  }
  assert.equal(calls, 6); assert.equal(make().route(), null)
})
