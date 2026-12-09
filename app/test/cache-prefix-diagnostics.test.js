import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const IMP = (p) => new URL(`../src/assistant/core/${p}`, import.meta.url).href

test('E2-1: DEFAULT_CONFIG.promptCacheLayout 为 stable-prefix 且保留 legacy 显式回退', async () => {
  const cfgMod = await import(IMP('config.js'))
  const sessMod = await import(IMP('core/session.js'))
  const { EXTERNAL_RULES } = await import(IMP('security/untrusted.js'))
  assert.equal(cfgMod.DEFAULT_CONFIG.promptCacheLayout, 'stable-prefix')

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'e2-default-'))
  try {
    cfgMod.initDataDir(dir)
    const config = cfgMod.loadConfig()
    assert.equal(config.promptCacheLayout, 'stable-prefix')

    const s = new sessMod.Session({ id: 'e2-role', name: 'E2', persona: 'E2-PERSONA', worldInfo: [] })
    const defPrompt = s.buildSystem('测试输入', { bodily: 'E2-LIFE-A', lifeNarrative: 'E2-NARRATIVE-A' })
    const stablePrompt = s.buildSystem('测试输入', { bodily: 'E2-LIFE-A', lifeNarrative: 'E2-NARRATIVE-A' }, { layout: 'stable-prefix' })
    assert.equal(defPrompt, stablePrompt)
    assert.ok(defPrompt.includes('E2-NARRATIVE-A'))
    assert.ok(defPrompt.indexOf('【动作的自动调用】') < defPrompt.indexOf('E2-NARRATIVE-A'))
    assert.ok(defPrompt.endsWith(EXTERNAL_RULES))

    // 显式回退 legacy → 与传入 layout:'legacy' 完全一致
    config.promptCacheLayout = 'legacy'
    const rollbackPrompt = s.buildSystem('测试输入', { bodily: 'E2-LIFE-A', lifeNarrative: 'E2-NARRATIVE-A' })
    const explicitLegacy = s.buildSystem('测试输入', { bodily: 'E2-LIFE-A', lifeNarrative: 'E2-NARRATIVE-A' }, { layout: 'legacy' })
    assert.equal(rollbackPrompt, explicitLegacy)
    assert.notEqual(rollbackPrompt, stablePrompt)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('E2-2/3/4: 跨轮 stablePrefixHash 与 orderedToolsHash 保持一致，诊断零原文泄漏且最多保留 200 条', async () => {
  const cfgMod = await import(IMP('config.js'))
  const sessMod = await import(IMP('core/session.js'))
  const usageMod = await import(IMP('core/usage.js'))
  const memMod = await import(IMP('memory/memoryStore.js'))
  const regMod = await import(IMP('tools/registry.js'))

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'e2-diag-'))
  const toolName = 'e2_sentinel_tool'
  const origSnapshot = sessMod.takeLifeBlocks ? undefined : null
  regMod.register({
    name: toolName,
    description: 'SENTINEL_TOOL_SCHEMA_TEXT_SHOULD_NOT_LEAK',
    parameters: { type: 'object', properties: { q: { type: 'string', description: 'SENTINEL_PARAM_DESC' } } },
    exec: async () => null
  })

  try {
    cfgMod.initDataDir(dir)
    const config = cfgMod.getConfig()
    config.promptCacheLayout = 'stable-prefix'
    config.languageGuard = false
    config.provider = {
      type: 'mock',
      model: 'e2-mock-model',
      apiKey: 'SENTINEL_API_KEY_SECRET_999',
      baseUrl: 'http://localhost:0/v1',
      temperature: null,
      reasoningEffort: 'none'
    }

    memMod.memory.add('e2-role-diag', 'SENTINEL_ROLE_MEMORY_TEXT_12345', { cat: 'fact' })

    let currentLife = { bodily: 'LIFE-STATE-1', lifeNarrative: 'NARRATIVE-1' }
    sessMod.setLifeBlocks(() => currentLife)

    const session = new sessMod.Session({ id: 'e2-role-diag', name: 'E2Diag', persona: 'SENTINEL_PERSONA', worldInfo: [] })
    session.provider = {
      model: 'e2-mock-model',
      chat: async () => ({
        content: '正常回复一句。',
        toolCalls: [],
        usage: { prompt_tokens: 1200, completion_tokens: 18, prompt_cache_hit_tokens: 720 }
      })
    }

    await session.send('SENTINEL_USER_PROMPT_FIRST_TURN')
    currentLife = { bodily: 'LIFE-STATE-2', lifeNarrative: 'NARRATIVE-2' }
    await session.send('SENTINEL_USER_PROMPT_SECOND_TURN')

    const diagPath = path.join(dir, 'cache-diag.json')
    const rawDiag = fs.readFileSync(diagPath, 'utf8')
    const diag = JSON.parse(rawDiag)
    assert.equal(diag.schemaVersion, 1)
    assert.equal(diag.entries.length, 2)

    const [e1, e2] = diag.entries
    assert.equal(e1.callKind, 'chat')
    assert.equal(e2.callKind, 'chat')
    assert.equal(e1.layout, 'stable-prefix')
    assert.equal(e2.layout, 'stable-prefix')
    assert.equal(e1.buildId, 'development/unknown')
    assert.equal(e2.buildId, e1.buildId)
    assert.ok(e1.stablePolicyHash.length >= 8)
    assert.equal(e1.stablePolicyHash, e2.stablePolicyHash, 'policy identity survives dynamic life/recall changes')
    assert.ok(e1.stablePrefixHash.length >= 8)
    assert.equal(e1.stablePrefixHash, e2.stablePrefixHash, '生活状态与用户输入变化时，stable-prefix 前缀哈希必须稳定一致')
    assert.ok(e1.orderedToolsHash.length >= 8)
    assert.equal(e1.orderedToolsHash, e2.orderedToolsHash, '同工具清单的有序载荷哈希必须稳定一致')
    assert.ok(Array.isArray(e1.sectionDigests) && e1.sectionDigests.length > 0)
    assert.ok(e1.sectionDigests.some(d => d.kind === 'stable-rule'))
    assert.ok(e1.sectionDigests.some(d => d.kind === 'dynamic'))
    assert.equal(e1.sectionDigests[e1.sectionDigests.length - 1].kind, 'external-rules')

    // 严禁任何原文/记忆/schema/密钥落入 cache-diag.json
    for (const secret of [
      'SENTINEL_USER_PROMPT_FIRST_TURN',
      'SENTINEL_USER_PROMPT_SECOND_TURN',
      'SENTINEL_ROLE_MEMORY_TEXT_12345',
      'SENTINEL_TOOL_SCHEMA_TEXT_SHOULD_NOT_LEAK',
      'SENTINEL_PARAM_DESC',
      'SENTINEL_API_KEY_SECRET_999',
      'SENTINEL_PERSONA'
    ]) {
      assert.equal(rawDiag.includes(secret), false, `cache-diag.json 不得包含原文/敏感内容: ${secret}`)
    }

    // 上限 200 条环形截断验证
    for (let i = 0; i < 205; i++) {
      usageMod.recordCacheDiagnostic({
        model: 'e2-mock-model',
        role: 'e2-role-diag',
        callKind: 'chat',
        layout: 'stable-prefix',
        prompt: 100 + i,
        completion: 5,
        cached: 50,
        cacheStatus: 'reported',
        stableChars: 100,
        dynamicChars: 50,
        stablePolicyHash: 'policy123456',
        stablePrefixHash: 'abc123def456',
        sectionDigests: [],
        toolCount: 1,
        toolBytes: 10,
        orderedToolsHash: 'toolhash0001'
      })
    }
    const capped = JSON.parse(fs.readFileSync(diagPath, 'utf8'))
    assert.equal(capped.entries.length, 200, 'cache-diag.json 最多保留最近 200 条')
    assert.equal(capped.entries[0].prompt, 105, '最旧的 7 条（2 + 205 - 200 = 7）应被逐出，第 200 窗口起点 prompt=105')
    assert.equal(capped.entries[0].stablePolicyHash, 'policy123456')
  } finally {
    sessMod.setLifeBlocks(null)
    regMod.unregister(toolName)
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('cache diagnostics lazily read the packaged build identity once and use an explicit development fallback', async () => {
  const config = await import(IMP('config.js'))
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'e2-build-id-'))
  config.initDataDir(dir)
  const readFile = fs.readFileSync
  const expectedMetadata = new URL('../build-info.json', import.meta.url).href
  try {
    for (const [index, fixture] of [
      JSON.stringify({ buildId: '0.98.53-rc.7-gabcdef0-insynthetic-b01' }),
      '{invalid-json',
      JSON.stringify({ buildId: '' }),
      null
    ].entries()) {
      let reads = 0
      fs.readFileSync = function (file, ...args) {
        if (file instanceof URL && file.href === expectedMetadata) {
          reads++
          if (fixture == null) throw Object.assign(new Error('synthetic missing metadata'), { code: 'ENOENT' })
          return fixture
        }
        return readFile.call(this, file, ...args)
      }
      const usage = await import(IMP('core/usage.js') + '?build-identity-fixture=' + index)
      assert.equal(reads, 0, 'module loading must not read build metadata')
      for (let i = 0; i < 2; i++) usage.recordCacheDiagnostic({ stablePolicyHash: 'policy-fixture', stablePrefixHash: 'prefix-fixture' })
      assert.equal(reads, 1, 'build-info identity is cached after the first diagnostic')
      const stored = JSON.parse(readFile(path.join(dir, 'cache-diag.json'), 'utf8')).entries.at(-1)
      assert.equal(stored.buildId, index === 0 ? '0.98.53-rc.7-gabcdef0-insynthetic-b01' : 'development/unknown')
      assert.equal(stored.stablePolicyHash, 'policy-fixture')
      assert.equal(stored.stablePrefixHash, 'prefix-fixture')
    }
  } finally {
    fs.readFileSync = readFile
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
