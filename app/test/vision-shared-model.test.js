'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const vision = require('../src/main/companion/vision')
const bus = require('../src/main/companion/inferBus').singleton

const names = ['qwen3-vl:4b', 'qwen3.5:4b', 'llama3:8b']
function fresh (main, base = 'http://127.0.0.1:11434') {
  vision.resetForTest()
  vision.configure({ base })
  vision.setFetch(async () => ({ ok: true, json: async () => ({ models: names.map(name => ({ name })) }) }))
  bus.setLocal('http://127.0.0.1:11434/v1', main)
}
test.afterEach(() => { bus.stop(); bus.setLocal('', ''); vision.resetForTest(); vision.setFetch(null) })

test('vision reuses the compatible text model instead of loading another 4B model', async () => {
  fresh('qwen3.5:4b')
  assert.equal((await vision.probe()).model, 'qwen3.5:4b')
})
test('an explicit vision model still wins over model reuse', async () => {
  fresh('qwen3.5:4b')
  vision.configure({ model: 'qwen3-vl:4b' })
  assert.equal((await vision.probe()).model, 'qwen3-vl:4b')
})
test('a text-only primary model is never chosen for vision', async () => {
  fresh('llama3:8b')
  assert.equal((await vision.probe()).model, 'qwen3-vl:4b')
})
test('model reuse never crosses endpoints', async () => {
  fresh('qwen3.5:4b', 'http://127.0.0.1:22434')
  assert.equal((await vision.probe()).model, 'qwen3-vl:4b')
})
test('changing the selected primary invalidates the old vision cache', async () => {
  fresh('llama3:8b')
  assert.equal((await vision.probe()).model, 'qwen3-vl:4b')
  bus.setLocal('http://127.0.0.1:11434/v1', 'qwen3.5:4b')
  assert.equal((await vision.probe()).model, 'qwen3.5:4b')
})
test('changing an explicit vision configuration invalidates the old cache', async () => {
  fresh('qwen3.5:4b')
  vision.configure({ model: 'qwen3-vl:4b' })
  assert.equal((await vision.probe()).model, 'qwen3-vl:4b')
  vision.configure({ model: 'qwen3.5:4b' })
  assert.equal((await vision.probe()).model, 'qwen3.5:4b')
})
