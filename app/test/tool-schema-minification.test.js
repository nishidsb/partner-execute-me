import test from 'node:test'
import assert from 'node:assert/strict'
import '../src/assistant/core/tools/index.js'
import * as registry from '../src/assistant/core/tools/registry.js'
import { convertTools as anthropicTools } from '../src/assistant/core/models/anthropic.js'
import { convertTools as geminiTools } from '../src/assistant/core/models/gemini.js'
import { translate as chatgptTranslate } from '../src/assistant/core/models/chatgpt.js'

function collectEmptyRequired (value, paths = [], at = '$') {
  if (!value || typeof value !== 'object') return paths
  if (Array.isArray(value)) {
    value.forEach((child, index) => collectEmptyRequired(child, paths, `${at}[${index}]`))
    return paths
  }
  for (const [key, child] of Object.entries(value)) {
    const next = `${at}.${key}`
    if (key === 'required' && Array.isArray(child) && child.length === 0) paths.push(next)
    collectEmptyRequired(child, paths, next)
  }
  return paths
}

test('provider tool payloads omit only empty required arrays without mutating registry schemas', () => {
  const source = registry.list()
  const sent = registry.listDefs()
  const sourceByName = new Map(source.map((tool) => [tool.name, tool]))
  assert.equal(sent.length, source.length)

  let removed = 0
  for (const definition of sent) {
    const original = sourceByName.get(definition.function.name)
    assert.ok(original, `registry definition retained: ${definition.function.name}`)
    assert.equal(definition.function.description, original.description)
    assert.deepEqual(collectEmptyRequired(definition.function.parameters), [], `${definition.function.name} provider schema`)
    removed += collectEmptyRequired(original.parameters).length
  }

  assert.ok(removed > 0, 'fixtures include provider-side empty required arrays')
  assert.ok(source.some((tool) => collectEmptyRequired(tool.parameters).length > 0), 'registry definitions retain their original schemas')
})

test('provider schema clone keeps nonempty required lists and nested parameter constraints', () => {
  const name = 'cache_schema_compaction_fixture'
  const parameters = {
    type: 'object',
    required: ['action'],
    properties: {
      action: { type: 'string', enum: ['read', 'write'] },
      detail: { type: 'object', required: [], properties: { value: { type: 'number', minimum: 0 } } }
    }
  }
  registry.register({ name, description: 'synthetic schema preservation fixture', parameters, exec: async () => null })
  try {
    const output = registry.listDefs().find((tool) => tool.function.name === name).function.parameters
    assert.deepEqual(output, {
      type: 'object',
      required: ['action'],
      properties: {
        action: { type: 'string', enum: ['read', 'write'] },
        detail: { type: 'object', properties: { value: { type: 'number', minimum: 0 } } }
      }
    })
    assert.deepEqual(parameters.properties.detail.required, [], 'the registry schema stays unchanged')
  } finally {
    registry.unregister(name)
  }
})

test('Anthropic, Gemini and ChatGPT adapters preserve compact schemas without restoring empty required arrays', () => {
  const definitions = registry.listDefs()
  const anthropic = anthropicTools(definitions)
  const gemini = geminiTools(definitions)[0].functionDeclarations
  const chatgpt = chatgptTranslate([], definitions).tools
  const outputs = [
    ['Anthropic', anthropic, (tool) => tool.input_schema],
    ['Gemini', gemini, (tool) => tool.parameters],
    ['ChatGPT', chatgpt, (tool) => tool.parameters]
  ]
  const requiredSource = definitions.find((tool) => Array.isArray(tool.function.parameters?.required) && tool.function.parameters.required.length)
  assert.ok(requiredSource, 'built-in schemas include a nonempty required list')

  for (const [provider, tools, schemaOf] of outputs) {
    assert.equal(tools.length, definitions.length, `${provider} retains every available tool`)
    for (const tool of tools) assert.deepEqual(collectEmptyRequired(schemaOf(tool)), [], `${provider} ${tool.name}`)
    const requiredTool = tools.find((tool) => tool.name === requiredSource.function.name)
    assert.deepEqual(schemaOf(requiredTool).required, requiredSource.function.parameters.required, `${provider} retains nonempty requirements`)
  }
})
