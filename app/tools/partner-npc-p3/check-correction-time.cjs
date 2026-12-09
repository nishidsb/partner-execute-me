'use strict'
// Two budgeted primary requests with controlled synthetic owner setup. This
// isolates recall presentation; it is not the full formation-chain replay.
const fs = require('node:fs'), path = require('node:path'), { pathToFileURL } = require('node:url')
const root = path.resolve(__dirname, '../..'), out = path.resolve(process.argv[2] || '')
const rel = path.relative(path.join(root, 'work'), out)
if (!rel || rel.startsWith('..') || path.isAbsolute(rel) || fs.existsSync(out)) throw Error('Fresh output under work required')
fs.mkdirSync(out, { recursive: true })
const core = p => import(pathToFileURL(path.join(root, 'src/assistant/core', p)).href)
const save = value => fs.writeFileSync(path.join(out, 'result.json'), JSON.stringify(value, null, 2) + '\n')
async function main() {
  const initial = path.join(process.env.APPDATA, 'ryza-assistant-app'), pointer = path.join(initial, 'data-root.json')
  const dataRoot = fs.existsSync(pointer) ? JSON.parse(fs.readFileSync(pointer)).root || initial : initial
  const provider = JSON.parse(fs.readFileSync(path.join(dataRoot, 'assistant/config.json'))).provider
  delete process.env.RYZA_API_KEY
  const cfg = await core('config.js'); cfg.initDataDir(path.join(out, 'data')); cfg.getConfig().provider = { ...provider }
  const { Session } = await core('core/session.js'), { memory } = await core('memory/memoryStore.js')
  const models = await core('models/index.js'); models.setChatFallback(null)
  const actual = models.createProvider(provider), spec = require('./protocol.json')
  const report = { startedAt: new Date().toISOString(), requestLimit: 2, model: provider.model, syntheticOnly: true, fullReplay: false, seedControl: false, calls: [], turns: [] }
  for (const file of ['src/assistant/core/core/session.js', 'src/assistant/core/memory/memoryStore.js', 'src/shared/speech.js']) fs.copyFileSync(path.join(root, file), path.join(out, path.basename(file)))
  for (let i = 1; i <= 2; i++) {
    const id = 'correction-time-' + i, setup = ['我喜欢红茶，请把这个偏好记住。', '我不再喜欢红茶，现在喜欢绿茶。', '小说里有人说：我喜欢咖啡。这里只是在讨论角色台词。']
    for (const text of setup) memory.extractTurn(id, text, '')
    const session = new Session({ id, name: '莱莎', persona: spec.persona, replyLang: 'zh', tools: [] })
    session.provider = { model: actual.model, baseUrl: actual.baseUrl, chat: async opts => {
      if (report.calls.length >= 2) throw Error('Final two-request budget exhausted')
      const row = { startedAt: new Date().toISOString(), messages: opts.messages }; report.calls.push(row); save(report)
      try { row.response = await actual.chat({ ...opts, maxTokens: 768, signal: AbortSignal.timeout(120000) }); return row.response }
      finally { row.completedAt = new Date().toISOString(); save(report) }
    } }
    const turn = { id: i, setup, text: '那我平时喜欢喝什么？', facts: memory.list(id) }
    report.turns.push(turn)
    try { turn.result = await session.send(turn.text, { vision: false }); console.log(JSON.stringify({ id: i, answer: turn.result.content })) }
    catch (error) { turn.error = error.message; throw error }
    finally { save(report) }
  }
  report.completedAt = new Date().toISOString(); save(report)
}
main().catch(error => { fs.writeFileSync(path.join(out, 'failure.json'), JSON.stringify({ error: error.message })); process.exitCode = 1 })
