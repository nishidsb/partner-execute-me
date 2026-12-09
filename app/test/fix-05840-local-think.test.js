'use strict'
/**
 * 本地端点关掉思考（0.58.4）。
 *
 * 真机（11-12 12:36）：搭话切到本地 qwen3.5:4b 后 90 秒死线直接超时，正文一字未出。
 * 手测同一个模型：
 *   · /v1/chat/completions 普通请求 → 15 秒，200 tokens 全被 reasoning 吃掉，content 空
 *   · chat_template_kwargs.enable_thinking:false → 无效（照样写思维链）
 *   · think:false 放在 /v1 body 里 → 无效（那是 /api/chat 的字段）
 *   · reasoning_effort:'none' → 0.3 秒，9 tokens，正常出话 ✅
 * 所以：本地端点一律带 reasoning_effort:'none'（云端不加，各家语义不一）。
 */
const test = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const path = require('node:path')
const R = (p) => fs.readFileSync(path.resolve(__dirname, '..', p), 'utf8')

const llm = require('../src/main/companion/llm')

/* ---------------- 选路 ---------------- */

test('0.58.4 只有本地端点加 reasoning_effort:none', () => {
  assert.deepEqual(llm.localExtra('http://127.0.0.1:11434/v1'), { reasoning_effort: 'none' })
  assert.deepEqual(llm.localExtra('http://localhost:11434/v1'), { reasoning_effort: 'none' })
  assert.equal(llm.localExtra('https://api.deepseek.com/v1'), null)
  assert.equal(llm.localExtra(''), null)
  assert.equal(llm.localExtra('http://192.168.1.9:11434/v1'), null, '别的机器上的 Ollama 不吃这个参数前先别乱加')
})

/* ---------------- 请求体 ---------------- */

function mockFetch (bodies, sseChunks) {
  const enc = new TextEncoder()
  global.fetch = async (url, opts) => {
    bodies.push(JSON.parse(opts.body))
    let i = 0
    return {
      ok: true,
      body: {
        getReader: () => ({
          read: async () => (i < sseChunks.length ? { done: false, value: enc.encode(sseChunks[i++]) } : { done: true, value: undefined })
        })
      }
    }
  }
}

const SSE = ['data: {"choices":[{"delta":{"content":"嗯，"}}]}\n', 'data: {"choices":[{"delta":{"content":"你回来了"}}]}\n', 'data: [DONE]\n']

test('0.58.4 chatStreamImpl 的 extra 能进请求体，但盖不掉协议骨架', async () => {
  const bodies = []
  mockFetch(bodies, SSE)
  const r = await llm.chatStreamImpl({
    baseUrl: 'http://127.0.0.1:11434/v1',
    model: 'qwen3.5:4b',
    messages: [{ role: 'user', content: 'hi' }],
    extra: { reasoning_effort: 'none', max_tokens: 400, stream: false, model: 'evil', messages: [] }
  })
  assert.equal(r.content, '嗯，你回来了')
  const b = bodies[0]
  assert.equal(b.reasoning_effort, 'none')
  assert.equal(b.max_tokens, 400)
  assert.equal(b.stream, true, 'stream 必须还是 true（extra 不许覆盖）')
  assert.equal(b.model, 'qwen3.5:4b', 'model 必须还是调用的那个')
  assert.equal(b.messages.length, 1)
  delete global.fetch
})

test('0.58.4 挂机位走本地时自动带 reasoning_effort:none', async () => {
  const bodies = []
  mockFetch(bodies, SSE)
  llm.setRouter({ auto: () => ({ baseUrl: 'http://127.0.0.1:11434/v1', apiKey: '', model: 'qwen3.5:4b' }) })
  try {
    await llm.chatStreamAuto({ messages: [{ role: 'user', content: 'hi' }] })
    assert.equal(bodies[0].reasoning_effort, 'none', '本地挂机活动不该再花 15 秒写思维链')
  } finally {
    llm.setRouter(null)
    delete global.fetch
  }
})

test('0.58.4 判读（chatOnce）走本地时也关思考（8 秒预算经不起思维链）', async () => {
  const bodies = []
  global.fetch = async (url, opts) => {
    bodies.push(JSON.parse(opts.body))
    return { ok: true, json: async () => ({ choices: [{ message: { content: '是' }, finish_reason: 'stop' }] }) }
  }
  const out = await llm.chatOnceImpl({ baseUrl: 'http://127.0.0.1:11434/v1', model: 'qwen3.5:4b', messages: [{ role: 'user', content: 'hi' }], extra: llm.localExtra('http://127.0.0.1:11434/v1') })
  assert.equal(out, '是')
  assert.equal(bodies[0].reasoning_effort, 'none')
  delete global.fetch
})

/* ---------------- 搭话线 ---------------- */

test('0.58.4 搭话线本地调用：关思考 + 掐 max_tokens', () => {
  const idx = R('src/main/companion/index.js')
  assert.match(idx, /function chatForTalk \(args\)\s*\{\s*return getLocalTalkTask\(\)\.run\(args\)/, '宿主走有资源门禁及停止证明的任务')
  const task = R('src/main/companion/localTalkTask.js')
  assert.match(task, /reasoning_effort:'none',think:false,max_tokens:maxTokens/, 'Ollama本地4B显式关思考并按任务分类限制输出')
  assert.match(task, /:\s*400/, '聊天分支保留400上限；写作使用独立有界预算')
  const l = R('src/main/companion/llm.js')
  assert.ok(/const LOCAL_URL_RE = /.test(l) && /function localExtra/.test(l))
  assert.ok(/extra: args\.extra \|\| localExtra\(side\.baseUrl\)/.test(l), '挂机位自动带')
  assert.ok(/extra: args\.extra \|\| localExtra\(fb\.baseUrl\)/.test(l), '备胎位自动带')
})
