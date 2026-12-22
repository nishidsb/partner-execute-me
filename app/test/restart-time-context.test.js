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
    await session.send('跨天后继续聊', { lifeSnapshot: { timeContext: precise } })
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
