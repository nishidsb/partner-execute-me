'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const http = require('node:http')
const crypto = require('node:crypto')
const { pathToFileURL } = require('node:url')
const { promisify } = require('node:util')
const execFile = promisify(require('node:child_process').execFile)
const root = path.resolve(__dirname, '..')
const revisionPath = path.join(root, 'src/shared/memoryRevision.cjs')
// A red run substitutes only the backed-up transition module; all consumers
// and assertions stay identical. The production source is never swapped.
if (process.env.MEMORY_PRAISE_REVISION_BEFORE) {
  Object.assign(require(revisionPath), require(path.resolve(process.env.MEMORY_PRAISE_REVISION_BEFORE)))
}
const revision = require(revisionPath)
const imp = p => import(pathToFileURL(path.join(root, 'src/assistant/core', p)).href)
const old = '夸我之前先说一声'
const fresh = '我希望你以后夸我的时候不用提前说，可以直接夸我。'
const words = [
  fresh,
  '以后夸奖不必事先和我说一声，可以直接夸奖。',
  '以后表扬我的时候无需提前打招呼，可以直接表扬。',
  '以后称赞我不用再跟我说一声，可以直接称赞。',
  '以后夸莱莎不用提前讲一下，可以直接夸。',
  '以后夸角色不需要提前告知，可以直接夸。',
  '夸我之前先说一声的约定取消了，以后直接夸我。',
  '取消“夸我之前先说一声”的约定，以后可以直接夸我。'
]
const denied = [
  '不要取消夸我之前先说一声的约定。',
  '不用取消夸我之前先说一声的约定。',
  '我没有取消夸我之前先说一声的约定。',
  '以后夸我不能不用提前说。',
  '以后夸我不能不用提前通知。',
  '以后夸我不可以不必提前说。',
  '我没有说夸我不用提前说。',
  '我不是说夸我不用提前说，是想让你先说一声。',
  '我不希望你以后夸我的时候不用提前说。',
  '夸我前还是先说一声，不用紧张，可以直接夸我。',
  '夸我前还是要提前通知，不用紧张，可以直接夸我。',
  '夸我前先说一声，取消下午的会议。',
  '如果以后夸我的时候不用提前说，可以直接夸我，你觉得呢',
  '他说：“以后夸我不用提前说，可以直接夸我。”',
  '“以后夸我不用提前说，可以直接夸我。”',
  '这句“夸我不用提前说”是故事里的台词。',
  '我希望你以后夸我的时候不用提前说，可以直接夸我吗？'
]
function proof (row) {
  if (process.env.MEMORY_PRAISE_REVISION_EVIDENCE) fs.appendFileSync(process.env.MEMORY_PRAISE_REVISION_EVIDENCE, JSON.stringify(row) + '\n')
}
async function setup (t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ryza-praise-revision-'))
  const core = path.join(dir, 'assistant'), peer = path.join(dir, 'companion')
  const cfg = await imp('config.js'); cfg.initDataDir(core)
  const { memory, mergeCandidate } = await imp('memory/memoryStore.js')
  const character = require('../src/main/companion/character'), base = character.base
  character.base = () => peer
  const companion = require('../src/main/companion/memory')
  t.after(() => { character.base = base; fs.rmSync(dir, { recursive: true, force: true }) })
  return { dir, core, peer, cfg, memory, mergeCandidate, companion }
}

test('natural advance-notice reversals share one domain key; explicit scoped phrases retain their scope', () => {
  for (const text of words) {
    const parsed = revision.parse(text, { source: 'user:desktop' })
    assert.ok(parsed, text)
    assert.equal(parsed.key, 'rule:praise-notice', text)
    assert.equal(parsed.scope, 'global', text)
  }
  for (const subject of ['夸我', '表扬我', '称赞我', '夸角色']) {
    const parsed = revision.parse('只在周末' + subject + '的时候不用提前说，可以直接表达。')
    assert.equal(parsed?.scope, '周末', subject)
  }
})

test('quoted, denied, unrelated permissions and untrusted sources cannot withdraw the notice agreement', () => {
  for (const text of denied) assert.equal(revision.parse(text), null, text)
  for (const source of ['assistant', 'model', 'tool', 'assistant:desktop', 'user:untrusted']) {
    assert.equal(revision.parse(fresh, { source }), null, source)
  }
})

test('both real ledgers retire natural old notice wording, persist the revision and reject obsolete model additions', async t => {
  const { core, peer, memory, companion, mergeCandidate } = await setup(t)
  for (const [index, input] of words.entries()) {
    const role = 'natural-' + index
    const currentText = revision.parse(input)?.text
    memory.add(role, old, { cat: 'promise', importance: 5 })
    companion.addEvent(role, { text: old, cat: 'promise', importance: 5 })
    assert.ok(memory.observeUser(role, input, { source: 'user:desktop' }), input)
    assert.ok(companion.observeUser(role, input, { source: 'user:desktop' }), input)
    memory.extractTurn(role, input, '好，我会按照现在的约定。')
    mergeCandidate(role, [{ text: old, category: 'promise', importance: 5 }])
    assert.equal(companion.addEvent(role, { text: old, source: 'model' }), null)
    for (const [file, list] of [[path.join(core, 'memory', role + '.json'), 'facts'], [path.join(peer, role, 'memory.json'), 'events']]) {
      const facts = JSON.parse(fs.readFileSync(file, 'utf8'))[list]
      assert.equal(facts.find(f => f.text === old).status, 'superseded')
      assert.ok(facts.some(f => f.text === currentText && f.revision?.key === 'rule:praise-notice'))
      assert.deepEqual(revision.effective(facts).filter(f => f.revision).map(f => f.text), [currentText])
    }
    assert.ok(!memory.recallForPrompt(role, '夸我', 20).some(f => f.text === old))
    assert.ok(!companion.recall(role, '夸我', 20).some(f => f.text === old))
    assert.ok(companion.summaryText(role, '').includes(currentText))
    assert.ok(!companion.summaryText(role, '').split('\n').some(line => line.includes('[约定]') && line.endsWith(old)), 'old promise is not a separate current summary entry')
  }
  proof({ case: 'both-ledgers', phrases: words.length, obsoleteModelReaddRejected: true, persistedAuditRetained: true })
})

test('negative statements leave both stored promises active; scoped exceptions leave the global rule active', async t => {
  const { memory, companion } = await setup(t)
  for (const [index, text] of denied.entries()) {
    const role = 'denied-' + index
    memory.add(role, old, { cat: 'promise' }); companion.addEvent(role, { text: old, cat: 'promise' })
    assert.equal(memory.observeUser(role, text, { source: 'user:desktop' }), null, text)
    assert.equal(companion.observeUser(role, text), null, text)
    assert.equal(memory.list(role).find(f => f.text === old).status || 'active', 'active', text)
    assert.equal(companion.get(role).events.find(f => f.text === old).status || 'active', 'active', text)
  }
  const role = 'scoped'
  memory.add(role, old, { cat: 'promise' }); companion.addEvent(role, { text: old, cat: 'promise' })
  const scoped = '只在周末夸我的时候不用提前说，可以直接夸我。'
  memory.observeUser(role, scoped); companion.observeUser(role, scoped)
  assert.equal(memory.list(role).find(f => f.text === old).status || 'active', 'active')
  assert.equal(companion.get(role).events.find(f => f.text === old).status || 'active', 'active')
  assert.ok(memory.list(role).some(f => f.scope === '周末'))
  assert.ok(companion.get(role).events.some(f => f.scope === '周末'))
})

test('real Session observes a natural correction before its first provider request', async t => {
  const { cfg, memory } = await setup(t)
  Object.assign(cfg.getConfig(), { provider: { type: 'mock', model: 'controlled-provider' }, languageGuard: false })
  const role = 'current-turn'
  memory.add(role, old, { cat: 'promise', importance: 5 })
  const { Session } = await imp('core/session.js')
  const session = new Session({ id: role, name: '合成测试角色', persona: '', worldInfo: [] })
  session.history = [{ role: 'user', content: old }, { role: 'assistant', content: '好的。' }]
  let requests = 0
  session.provider.chat = async request => {
    requests++
    assert.ok(revision.norm(request.messages[0].content).includes(revision.norm(fresh)))
    assert.ok(!request.messages.map(m => m.content || '').join('\n').includes(old))
    assert.equal(memory.list(role).find(f => f.text === old).status, 'superseded')
    return { content: '我按现在的约定来。', toolCalls: [] }
  }
  assert.match((await session.send(fresh)).content, /现在的约定/)
  assert.equal(requests, 1)
  proof({ case: 'real-session-current-turn', controlledProviderRequests: requests, revisedBeforeFirstRequest: true, modelRequests: 0 })
})

test('peer-only correction reaches real Session provider HTTP after process restarts; history, recent and PARTNER project the current rule', async t => {
  const { dir, core, peer, memory, companion } = await setup(t)
  const role = 'provider-reload', other = 'other-role'
  const { partner, workspaceDir } = await imp('memory/partner.js')
  memory.add(role, old, { cat: 'promise', importance: 5 })
  memory.add(other, old, { cat: 'promise', importance: 5 })
  companion.addEvent(role, { text: old, cat: 'promise', importance: 5 })
  // Only the peer receives this desktop correction. The core's current-fact
  // projection must read that revision without mutating the core audit entry.
  companion.observeUser(role, fresh, { source: 'user:desktop' })
  partner.writeDoc('# 关系与约定\n- ' + old + '\n- 喜欢一起看星星。', { scope: role })
  const archive = path.join(workspaceDir(role), 'partner', 'archive.md')
  fs.mkdirSync(path.dirname(archive), { recursive: true }); fs.writeFileSync(archive, old)
  const partnerBefore = partner.readDoc(role), peerBefore = fs.readFileSync(path.join(peer, role, 'memory.json'))
  const coreFile = path.join(core, 'memory', role + '.json'), doc = JSON.parse(fs.readFileSync(coreFile, 'utf8'))
  doc.recent = [{ text: old + '。喜欢一起看星星。', at: Date.now() }]
  fs.writeFileSync(coreFile, JSON.stringify(doc))
  let restored = false; const requests = []
  const server = http.createServer(async (req, res) => {
    let raw = ''; for await (const chunk of req) raw += chunk
    try {
      const data = JSON.parse(raw), system = data.messages[0].content, all = data.messages.map(m => m.content || '').join('\n')
      const expected = restored ? old : fresh, obsolete = restored ? fresh : old
      assert.ok(revision.norm(system).includes(revision.norm(expected)), 'actual system has the current preference')
      assert.ok(!all.includes(obsolete), 'old promise is absent from system and historical messages')
      assert.ok(system.includes('星星'), 'unrelated shared experience remains in the prompt')
      requests.push({ currentOnly: true, restored, systemSha256: crypto.createHash('sha256').update(system).digest('hex') })
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.end('data: ' + JSON.stringify({ choices: [{ delta: { content: '我记得现在的约定。' }, finish_reason: 'stop' }] }) + '\n\ndata: [DONE]\n\n')
    } catch (error) { requests.push({ error: error.message }); res.writeHead(500); res.end('controlled-provider assertion failed') }
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => { server.closeAllConnections(); server.close() })
  const worker = path.join(dir, 'provider-worker.cjs')
  fs.writeFileSync(worker, `(async () => {
    const path=require('node:path'); const revisionPath=${JSON.stringify(revisionPath)};
    if(process.env.MEMORY_PRAISE_REVISION_BEFORE){Object.assign(require(revisionPath),require(path.resolve(process.env.MEMORY_PRAISE_REVISION_BEFORE)));}
    const cfg=await import(${JSON.stringify(pathToFileURL(path.join(root, 'src/assistant/core/config.js')).href)});
    cfg.initDataDir(${JSON.stringify(core)});Object.assign(cfg.getConfig(),{provider:{type:'openai',baseUrl:${JSON.stringify('http://127.0.0.1:' + server.address().port + '/v1')},apiKey:'',model:'controlled-provider'},languageGuard:false});
    const {Session}=await import(${JSON.stringify(pathToFileURL(path.join(root, 'src/assistant/core/core/session.js')).href)});
    const s=new Session({id:${JSON.stringify(role)},name:'合成测试角色',persona:'',worldInfo:[]});
    s.history=[{role:'user',content:${JSON.stringify(old)}},{role:'assistant',content:${JSON.stringify(fresh)}}];
    const result=await s.send('接着刚才的话题聊吧');if(!result.content)throw Error('no final reply');console.log('CONTROLLED_PROVIDER_FINAL');
  })().catch(error=>{console.error(error.stack);process.exitCode=1})`)
  for (let restart = 0; restart < 2; restart++) {
    const output = await execFile(process.execPath, [worker], { windowsHide: true, timeout: 30000 })
    assert.ok(output.stdout.includes('CONTROLLED_PROVIDER_FINAL'))
  }
  assert.deepEqual(fs.readFileSync(path.join(peer, role, 'memory.json')), peerBefore, 'core requests leave the peer audit byte-for-byte intact')
  assert.equal(partner.readDoc(role), partnerBefore, 'projection leaves the historical PARTNER source intact')
  assert.equal(fs.readFileSync(archive, 'utf8'), old)
  assert.ok(!partner.recall('夸我', 8, role).some(hit => String(hit.content || hit.text || '').includes(old)))
  assert.ok(memory.recallForPrompt(other, '夸我', 10).some(f => f.text === old), 'another role keeps its own agreement')
  restored = true
  companion.observeUser(role, '重新启用“' + old + '”的约定', { source: 'user:qq' })
  await execFile(process.execPath, [worker], { windowsHide: true, timeout: 30000 })
  assert.equal(requests.length, 3); assert.ok(requests.every(row => row.currentOnly))
  proof({ case: 'real-session-controlled-http', modelRequests: 0, controlledProviderRequests: requests.length, independentProcessRestarts: 3, peerOnlyCorrection: true, projectionPreservesAudit: true, requests })
})
