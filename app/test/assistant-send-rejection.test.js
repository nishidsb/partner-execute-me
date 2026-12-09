'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')

const source = fs.readFileSync(path.join(__dirname, '../src/renderer/assistant/app.js'), 'utf8')
const start = source.indexOf('async function doSend () {')
const end = source.indexOf('\n}', start) + 2
assert.ok(start >= 0 && end > start, 'doSend must be extractable for the renderer regression harness')
const doSendSource = source.slice(start, end)
const errorStart = source.indexOf('api.onError(({ message }) => {')
const errorEnd = source.indexOf('\n})', errorStart) + 3
assert.ok(errorStart >= 0 && errorEnd > errorStart, 'the production error handler must be extractable')
const onErrorSource = source.slice(errorStart, errorEnd)
const bootStart = source.indexOf('\n;(async () => {', source.indexOf('/* ---------------- 启动 ---------------- */'))
assert.ok(bootStart >= 0, 'the production startup must be extractable')
const startupSource = source.slice(bootStart)

function createRenderer (send) {
  const input = { value: 'test message' }
  const button = { disabled: false }
  const elements = { input, btnSend: button, toolchip: { hidden: true } }
  const created = []
  const runStates = []
  let onError
  const ctx = vm.createContext({
    api: { send, onError (handler) { onError = handler } },
    $: id => elements[id],
    pendingImages: [],
    renderImgStrip () {},
    autoGrow () {},
    addMsg (role, text, options) {
      const item = {
        role, childNodes: [{ textContent: options?.who || '' }, { textContent: text }],
        get textContent () { return this.childNodes.map(node => node.textContent).join('') },
        set textContent (value) { this.childNodes[0].textContent = ''; this.childNodes[1].textContent = value },
        classList: { removed: [], remove (name) { this.removed.push(name) } },
        options
      }
      created.push(item)
      return item
    },
    roleName: () => '莱莎',
    setRunState: busy => runStates.push(busy),
    typer: { reset () {} },
    buf: '',
    generating: false,
    pendingAi: null
  })
  vm.runInContext(`${doSendSource}\n${onErrorSource}\nglobalThis.sendOnce = () => doSend()`, ctx)
  return { ctx, input, button, created, runStates, emitError: message => onError({ message }) }
}

test('assistant composer recovers when assistant:send invoke rejects, and a retry is not locked out', async () => {
  let calls = 0
  const renderer = createRenderer(async () => {
    calls++
    if (calls === 1) throw new SyntaxError("Error invoking remote method 'assistant:send': Unexpected token ')'")
    return { ok: true }
  })

  await renderer.ctx.sendOnce()
  assert.equal(renderer.ctx.generating, false)
  assert.equal(renderer.button.disabled, false)
  assert.deepEqual(renderer.runStates, [true, false])
  assert.ok(renderer.created.at(-1).classList.removed.includes('typing'))
  assert.match(renderer.created.at(-1).textContent, /发送失败.*Unexpected token/)

  renderer.input.value = 'retry after transport error'
  await renderer.ctx.sendOnce()
  assert.equal(calls, 2)
  assert.equal(renderer.ctx.generating, true, 'the successful retry remains owned by assistant:done')
  assert.equal(renderer.button.disabled, true)
  assert.deepEqual(renderer.runStates, [true, false, true])
})

test('assistant composer recovers from an ordinary negative send result', async () => {
  const renderer = createRenderer(async () => ({ ok: false, error: 'provider unavailable' }))
  await renderer.ctx.sendOnce()
  assert.equal(renderer.ctx.generating, false)
  assert.equal(renderer.button.disabled, false)
  assert.deepEqual(renderer.runStates, [true, false])
  assert.match(renderer.created.at(-1).textContent, /provider unavailable/)
})

test('assistant error event before a negative invoke result settles once and permits retry', async () => {
  let calls = 0
  const renderer = createRenderer(async () => {
    if (++calls > 1) return { ok: true }
    renderer.emitError('controlled provider failure')
    return { ok: false, error: 'controlled provider failure' }
  })
  await renderer.ctx.sendOnce()
  assert.equal(renderer.ctx.pendingAi, null)
  assert.equal(renderer.ctx.generating, false)
  assert.equal(renderer.button.disabled, false)
  assert.deepEqual(renderer.runStates, [true, false], 'the error event already settled the composer')
  assert.equal(renderer.created.filter(item => item.role === 'ai').length, 1)
  assert.match(renderer.created.at(-1).textContent, /controlled provider failure/)
  renderer.input.value = 'retry after provider error'
  await renderer.ctx.sendOnce()
  assert.equal(calls, 2)
  assert.equal(renderer.ctx.generating, true)
  assert.equal(renderer.button.disabled, true)
})

test('assistant error event before invoke rejection does not dereference or duplicate its cleared message', async () => {
  const renderer = createRenderer(async () => {
    renderer.emitError('controlled main error')
    throw new Error('controlled invoke rejection')
  })
  await renderer.ctx.sendOnce()
  assert.equal(renderer.ctx.pendingAi, null)
  assert.equal(renderer.ctx.generating, false)
  assert.deepEqual(renderer.runStates, [true, false])
  assert.equal(renderer.created.filter(item => item.role === 'ai').length, 1)
  assert.match(renderer.created.at(-1).textContent, /controlled main error/)
})

test('a late negative invoke result cannot unlock or overwrite a retry started after its error event', async () => {
  let resolveFirst, calls = 0
  const renderer = createRenderer(() => ++calls === 1
    ? new Promise(resolve => { resolveFirst = resolve }) : Promise.resolve({ ok: true }))
  const first = renderer.ctx.sendOnce()
  renderer.emitError('first request failed')
  renderer.input.value = 'new request owns the composer'
  await renderer.ctx.sendOnce()
  const retryMessage = renderer.ctx.pendingAi
  resolveFirst({ ok: false, error: 'late first result' })
  await first
  assert.equal(calls, 2)
  assert.equal(renderer.ctx.pendingAi, retryMessage)
  assert.equal(retryMessage.childNodes[1].textContent, '')
  assert.equal(renderer.ctx.generating, true)
  assert.equal(renderer.button.disabled, true)
  assert.deepEqual(renderer.runStates, [true, false, true])
})

function startRenderer ({ busy = false, refresh = async () => {} } = {}) {
  const button = { disabled: true }
  const elements = { btnSend: button, btnImg: { hidden: true }, input: { focus () {} } }
  const errors = []
  const ctx = vm.createContext({
    $: id => elements[id], generating: busy, refreshState: refresh,
    loadHistory: async () => {}, refreshConsole () {}, setInterval () {},
    api: { extras: async () => ({ vision: false }) }, addSys: text => errors.push(text)
  })
  return { button, errors, ctx, completed: vm.runInContext(startupSource, ctx) }
}

test('assistant enables its initially disabled Send button only after initialization succeeds', async () => {
  let ready
  const renderer = startRenderer({ refresh: () => new Promise(resolve => { ready = resolve }) })
  assert.equal(renderer.button.disabled, true)
  ready()
  await renderer.completed
  assert.equal(renderer.button.disabled, false)
  assert.deepEqual(renderer.errors, [])
})

test('assistant initialization cannot unlock a conversation already generating', async () => {
  const renderer = startRenderer({ busy: true })
  await renderer.completed
  assert.equal(renderer.button.disabled, true)
})

test('assistant keeps Send disabled and shows the error when initialization fails', async () => {
  const renderer = startRenderer({ refresh: async () => { throw new Error('controlled initialization failure') } })
  await renderer.completed
  assert.equal(renderer.button.disabled, true)
  assert.equal(renderer.errors.length, 1)
  assert.match(renderer.errors[0], /初始化失败.*controlled initialization failure/)
})
