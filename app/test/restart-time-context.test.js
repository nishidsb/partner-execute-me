import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const IMP = p => new URL(`../src/assistant/core/${p}`, import.meta.url).href

test('restart time context: precise day block stays dynamic and history projection anchors fixed local dates', async () => {
  const cfg = await import(IMP('config.js'))
  const sessMod = await import(IMP('core/session.js'))
  const dayflow = await import(new URL('../src/main/companion/dayflow.js', import.meta.url).href)
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'restart-time-context-'))
  try {
    cfg.initDataDir(dir)
    const fixed = new Date(2026, 11, 22, 21, 5).getTime()
    const precise = dayflow.nowBlockOf(fixed)
    assert.match(precise, /2026\/12\/22 21:05/)
    assert.match(precise, /不要报日期、不要报钟点/)

    const session = new sessMod.Session({ id: 'restart-role', name: '重启测试', persona: 'TEST_PERSONA', worldInfo: [] })
    const firstNight = new Date(2026, 11, 21, 22, 10).getTime()
    const secondNight = new Date(2026, 11, 22, 21, 0).getTime()
    session.history = [
      { role: 'user', content: '第一晚的原话', at: firstNight },
      { role: 'assistant', content: '第一晚的回复', at: firstNight + 60 * 1000 },
      { role: 'user', content: '第二晚的原话', at: secondNight },
      { role: 'assistant', content: '第二晚的回复', at: secondNight + 60 * 1000 }
    ]
    const original = session.history.map(row => ({ ...row }))
    sessMod.setLifeBlocks(() => ({ timeContext: precise }))
    let captured = null
    session.provider = {
      model: 'restart-time-mock',
      chat: async opts => {
        captured = opts.messages
        return { content: '按当前话题正常接话。', toolCalls: [] }
      }
    }
    await session.send('跨天后继续聊')
    assert.ok(captured)
    assert.ok(String(captured[0]?.content || '').includes(precise))
    const users = captured.filter(m => m.role === 'user')
    assert.ok(users.some(m => m.content.startsWith('[历史消息·2026-12-21] 第一晚的原话')))
    assert.ok(users.some(m => m.content.startsWith('[历史消息·2026-12-22] 第二晚的原话')))
    assert.equal(captured.some(m => m.role === 'assistant' && String(m.content).includes('[历史消息·')), false)
    assert.equal(session.history[0].content, original[0].content)
    assert.equal(session.history[2].content, original[2].content)
  } finally {
    sessMod.setLifeBlocks(null)
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

for (const layout of ['stable-prefix', 'legacy']) {
  test(`restart/year boundary (${layout}): disk reload, fixed history anchors and tool pairing survive clock changes`, async () => {
    const cfg = await import(IMP('config.js'))
    const mod = await import(IMP('core/session.js'))
    const dayflow = await import(new URL('../src/main/companion/dayflow.js', import.meta.url).href)
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'restart-year-'))
    const originalNow = Date.now
    let clock = new Date(2027, 0, 2, 21, 5).getTime()
    const oldAt = new Date(2026, 11, 31, 23, 50).getTime()
    const midnight = new Date(2027, 0, 1, 0, 1).getTime()
    const nextEvening = new Date(2027, 0, 1, 21, 0).getTime()
    const role = { id: 'restart-year-role', name: '合成角色', persona: '合成跨年测试', worldInfo: [] }
    const history = [
      {role: 'user', content: '跨年前的原话', at: oldAt},
      {role: 'assistant', content: '', toolCalls: [{id: 'clock-fixture', name: 'synthetic_read', arguments: '{}'}], reasoning: 'synthetic reasoning', at: midnight},
      {role: 'tool', tool_call_id: 'clock-fixture', name: 'synthetic_read', content: '合成工具回执', at: midnight},
      {role: 'assistant', content: '午夜后的回复', at: midnight},
      {role: 'user', content: '新年当晚的原话', at: nextEvening},
      {role: 'assistant', content: '新年当晚的回复', at: nextEvening + 1000},
      {role: 'user', content: '没有时间戳的旧消息'},
      {role: 'assistant', content: '没有时间戳的旧回复'}
    ]
    try {
      cfg.initDataDir(dir)
      Object.assign(cfg.getConfig(), {provider: {type: 'mock', model: 'restart-year-mock', reasoningEffort: 'none'}, promptCacheLayout: layout, languageGuard: false})
      Date.now = () => clock
      const before = new mod.Session(role)
      before.history = structuredClone(history)
      before.saveHistory()
      const session = new mod.Session(role)
      assert.deepEqual(session.history, history, 'a new Session reloads the persisted synthetic history')
      const captured = []
      session.provider = {model: 'restart-year-mock', chat: async request => {
        captured.push(structuredClone(request.messages))
        return {content: '按当前话题继续。', toolCalls: [], usage: {prompt_tokens: 1200, completion_tokens: 12}}
      }}
      mod.setLifeBlocks(() => ({timeContext: dayflow.nowBlockOf(clock)}))
      await session.send('重启后继续聊')
      const first = captured[0]
      assert.ok(first[0].content.includes(dayflow.nowBlockOf(clock)))
      const users = first.filter(x => x.role === 'user').map(x => x.content)
      assert.ok(users.includes('[历史消息·2026-12-31] 跨年前的原话'))
      assert.ok(users.includes('[历史消息·2027-01-01] 新年当晚的原话'), 'assistant crossing midnight cannot swallow the next user date')
      assert.ok(users.includes('没有时间戳的旧消息'), 'undated content passes through without a guessed date')
      const toolIndex = first.findIndex(x => x.role === 'tool')
      assert.equal(first[toolIndex - 1].tool_calls[0].id, 'clock-fixture')
      assert.equal(first[toolIndex].tool_call_id, 'clock-fixture')
      assert.equal(first[toolIndex].content, '合成工具回执')
      assert.equal(first.some(x => x.role === 'assistant' && String(x.content).includes('[历史消息·')), false)
      assert.deepEqual(session.history.slice(0, history.length), history, 'provider markers never mutate the history owner')
      clock = new Date(2027, 0, 3, 22, 17).getTime()
      await session.send('再过一天继续聊')
      const second = captured[1]
      assert.ok(second[0].content.includes(dayflow.nowBlockOf(clock)))
      assert.notEqual(second[0].content, first[0].content)
      assert.deepEqual(second.slice(1, first.length), first.slice(1), 'earlier provider history remains byte-stable as today changes')
      const disk = JSON.parse(fs.readFileSync(path.join(dir, 'history', role.id + '.json'), 'utf8'))
      assert.deepEqual(disk.slice(0, history.length), history)
      const diag = JSON.parse(fs.readFileSync(path.join(dir, 'cache-diag.json'), 'utf8')).entries
      assert.equal(diag.length, 2)
      for (const field of ['orderedToolsHash', 'stablePolicyHash', ...(layout === 'stable-prefix' ? ['stablePrefixHash'] : [])]) {
        assert.ok(diag[0][field])
        assert.equal(diag[0][field], diag[1][field], field + ' survives exact clock/day/year changes')
      }
    } finally {
      Date.now = originalNow
      mod.setLifeBlocks(null)
      fs.rmSync(dir, {recursive: true, force: true})
    }
  })
}
