const test = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const self = require('../src/main/companion/self')
const review = require('../src/main/companion/review')
const autonomy = require('../src/main/companion/autonomy')

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'taste-'))

test('polarityOf：显式字段 > reason 文字推断 > 默认喜欢', () => {
  assert.equal(self.polarityOf({ polarity: 'dislike' }), 'dislike')
  assert.equal(self.polarityOf({ polarity: 'like' }), 'like')
  assert.equal(self.polarityOf({ reason: '做梦回顾：不喜欢' }), 'dislike')
  assert.equal(self.polarityOf({ reason: '自主活动：不喜欢' }), 'dislike')
  assert.equal(self.polarityOf({ reason: '做梦回顾：喜欢' }), 'like')
  assert.equal(self.polarityOf({}), 'like', '无信号默认当喜欢')
})

test('review 判重：同物不同极性互不吞', () => {
  const like = { kind: 'taste', what: '被夸', payload: '被夸', polarity: 'like' }
  const dis = { kind: 'taste', what: '被夸', payload: '被夸', polarity: 'dislike' }
  assert.notEqual(review.dedupeKey(like), review.dedupeKey(dis), '喜欢被夸 ≠ 不喜欢被夸')
})

test('tasteBlockOf：极性行注入，空记忆给空块', () => {
  const block = autonomy.tasteBlockOf([
    { what: '听他多说话', polarity: 'like' },
    { what: '被冷落', polarity: 'dislike' },
    { what: '旧笔记' }                       // 无极性 → 喜欢
  ])
  assert.ok(block.includes('喜欢：听他多说话；旧笔记'), '无极性默认并入喜欢：' + block)
  assert.ok(block.includes('不喜欢：被冷落'))
  assert.equal(autonomy.tasteBlockOf([]), '', '空记忆不出声')
})

test('runFree：喜恶记忆进系统提示词（记忆改变行为）', async () => {
  let sysLen = 0
  const llm = {
    chatStream: async ({ messages, toolExec }) => {
      if (!sysLen) sysLen = String(messages[0].content).length
      assert.ok(messages[0].content.includes('喜欢：听他多说话'), 'sys 里要有她的喜欢')
      assert.ok(messages[0].content.includes('不喜欢：被冷落'), 'sys 里要有她的不喜欢')
      try { await toolExec('screenshot', {}) } catch { }
      return { content: '我看了桌面，翻了翻。', toolResults: [] }
    }
  }
  const r = await autonomy.runFree({
    llm, llmCfg: { baseUrl: 'x', model: 'm' },
    cua: { invoke: async () => 'ok' },
    userBack: () => false, journal: () => {}, openUrl: async () => {}, log: () => {},
    tastes: [{ what: '听他多说话', polarity: 'like' }, { what: '被冷落', polarity: 'dislike' }]
  })
  assert.equal(r && r.ok, true)
  assert.ok(sysLen > 0)
})

test('带来源taste提案实际批准后仍是发言/虚构回想，保留旧好恶读取而不新增稳定偏好', t => {
  const character = require('../src/main/companion/character')
  const memory = require('../src/main/companion/memory')
  const host = require('../src/main/companion/memorySourceHost')
  const sink = require('../src/main/companion/memorySourceSink')
  const { proposalEntries } = require('../src/main/companion/experienceDistiller')
  const { createReviewEnqueuer } = require('../src/main/companion/reviewEnqueuer')
  const root = tmp(), workspace = path.join(root, 'workspace'), roleId = 'taste-source-test', base = path.join(root, 'characters'), previousBase = character.base
  character.base = () => base
  t.after(() => { character.base = previousBase; fs.rmSync(root, { recursive: true, force: true }) })
  const history = [{ what: '听他多说话', polarity: 'like', reason: '历史已确认偏好' }]
  const tasteFile = path.join(self.selfDir(workspace), 'tastes.json')
  fs.mkdirSync(path.dirname(tasteFile), { recursive: true }); fs.writeFileSync(tasteFile, JSON.stringify(history))
  self.appendEvent(workspace, { kind: 'say', text: '我喜欢被夸，觉得开心。' })
  self.appendEvent(workspace, { kind: 'narration', text: '故事里，人物不喜欢被晾在门外。', meta: { world: 'fiction' } })
  const envelope = host.collect({ workspace, roleId, jobId: 'taste-reflection', eventDays: [self.dateStr()], self })
  const parsed = proposalEntries(JSON.stringify({ proposals: [
    { kind: 'taste', text: '莱莎永久喜欢被夸', sourceRefs: [{ source: 's1', quote: '我喜欢被夸' }] },
    { kind: 'taste', text: '莱莎不喜欢被冷落', sourceRefs: [{ source: 's2', quote: '不喜欢被晾在门外' }] }
  ] }), envelope)
  assert.equal(parsed.ok, true)
  assert.ok(parsed.entries.every(entry => entry.kind === 'memory' && entry.proposedKind === 'taste'))
  const enqueue = createReviewEnqueuer({ review, cfgGet: () => ({ dreamAutoApprove: true }), applyReviewItem: (item, scope) => sink.apply(item, scope, {
    memory, characterBase: base, revalidate: (source, binding) => host.current(source, binding, { self })
  }) })
  const result = enqueue(parsed.entries, { workspace, roleId })
  assert.equal(result.committed, 2)
  const events = memory.get(roleId).events
  assert.deepEqual(events.map(e => e.cat), ['source-memory', 'source-memory'])
  assert.deepEqual(events.map(e => e.sourceProjection.world), ['utterance', 'fiction'])
  assert.ok(events[1].text.includes('故事里'))
  assert.ok(events.every(e => e.sourceProjection.promoteAuthorFacts === false))
  assert.deepEqual(self.getTastes(workspace), history, '新模型提案不改写稳定好恶文件')
  assert.ok(autonomy.tasteBlockOf(self.getTastes(workspace)).includes('喜欢：听他多说话'), '既有有效好恶仍影响活动提示')
})
