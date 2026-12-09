'use strict'
// CLI: node tools/partner-npc-shared-choice/run-model.cjs <fresh-work-output> <native-result.json> [--prepare-only]
// Read only the configured provider connection. Native evidence and every chat,
// history, log and mutated artifact belong to synthetic work directories.
const fs = require('node:fs'), path = require('node:path'), assert = require('node:assert/strict')
const crypto = require('node:crypto'), { pathToFileURL } = require('node:url')
const root = path.resolve(__dirname, '../..'), specPath = path.join(__dirname, 'model-protocol.json')
const spec = JSON.parse(fs.readFileSync(specPath, 'utf8')), out = path.resolve(process.argv[2] || '')
const nativeFile = path.resolve(process.argv[3] || ''), prepareOnly = process.argv.includes('--prepare-only')
const read = file => JSON.parse(fs.readFileSync(file, 'utf8'))
const sha = value => crypto.createHash('sha256').update(value).digest('hex')
function under (base, file) { const rel = path.relative(base, file); return !!rel && !rel.startsWith('..' + path.sep) && rel !== '..' && !path.isAbsolute(rel) }
if (!process.argv[2] || !process.argv[3] || !under(path.join(root, 'work'), out) || fs.existsSync(out)) throw Error('Fresh isolated output under work and native result path required')
if (!under(path.join(root, 'work'), nativeFile)) throw Error('Native evidence must be isolated under work')
fs.mkdirSync(out, { recursive: true }); delete process.env.RYZA_API_KEY
const write = (name, value) => fs.writeFileSync(path.join(out, name), JSON.stringify(value, null, 2) + '\n')
const report = { startedAt: new Date().toISOString(), status: 'PREPARING', syntheticOnly: true, countsAsNaturalSession: false,
  requestLimit: spec.limits.maxRequests, requests: 0, turns: 0, seedControl: false, semanticReview: 'PENDING', formalDataModified: false }
const calls = [], turns = [], selections = []
let currentTurn = null, terminalFailure = false
function save () { report.requests = calls.length; report.turns = turns.length; write('run.json', report); write('calls.json', calls); write('turns.json', turns); write('context-selections.json', selections) }
async function main () {
  assert.equal(spec.turns.length, 6); assert.equal(spec.limits.maxRequests, 12)
  fs.copyFileSync(specPath, path.join(out, 'protocol.json')); fs.copyFileSync(__filename, path.join(out, 'run-model.cjs'))
  const sourceFiles = [...new Set([...require('../partner-npc-p3/trial-metadata.cjs').sourceManifest(root).files.map(x => x.file),
    'src/main/companion/draftPoint.js', 'src/main/companion/draftResolution.js', 'src/main/companion/sharedChoiceContext.js',
    'src/main/companion/continuityContext.js', 'tools/partner-npc-shared-choice/run-model.cjs', 'tools/partner-npc-shared-choice/model-protocol.json'])]
  const manifest = sourceFiles.map(file => ({ file, sha256: sha(fs.readFileSync(path.join(root, file))) }))
  write('source-manifest.json', { algorithm: 'sha256', files: manifest, aggregateSha256: sha(JSON.stringify(manifest)) })
  for (const { file } of manifest) { const dest = path.join(out, 'source', file); fs.mkdirSync(path.dirname(dest), { recursive: true }); fs.copyFileSync(path.join(root, file), dest) }
  const native = read(nativeFile), nativeDir = path.dirname(nativeFile)
  assert.equal(native.passed, true, 'Native run must actually pass before model use')
  assert.equal(native.syntheticOnly, true); assert.equal(native.realModelRequests, 0)
  assert.equal(native.adoptedBody, spec.fixture.aBody)
  assert.ok(native.sourceManifest?.length, 'Native source fingerprint required')
  for (const item of native.sourceManifest) assert.equal(sha(fs.readFileSync(path.join(root, item.file))), item.sha256, 'Native source differs: ' + item.file)
  const nativeChoiceFile = path.resolve(native.savedChoiceFile)
  assert.ok(under(nativeDir, nativeChoiceFile), 'Native choices must stay in that synthetic run')
  const owner = read(nativeChoiceFile), choice = owner.choices.find(c => c.id === native.choiceId)
  assert.ok(choice, 'Native-selected choice must exist')
  assert.equal(choice.roleId, spec.fixture.roleId); assert.equal(choice.docId, spec.fixture.docId)
  assert.equal(choice.aBody, spec.fixture.aBody); assert.equal(choice.bBody, spec.fixture.bBody)
  assert.equal(choice.userDecision?.quote, spec.fixture.decisionQuote)
  assert.equal(choice.adopted?.state, 'done'); assert.equal(choice.adopted?.pick, spec.fixture.selected)
  assert.ok(choice.presentation?.displayedAt, 'Real native presentation receipt required')
  fs.copyFileSync(nativeFile, path.join(out, 'native-origin-result.json'))
  fs.copyFileSync(nativeChoiceFile, path.join(out, 'native-origin-choices.json'))
  const data = path.join(out, 'data'), workspace = path.join(data, 'workspaces', spec.fixture.roleId)
  const hiddenWorkspace = path.join(data, 'unshown-control', 'workspaces', spec.fixture.roleId)
  function copyFixture (ws, unshown) {
    const copied = structuredClone(owner)
    for (const c of copied.choices) c.ws = ws
    if (unshown) for (const c of copied.choices) delete c.presentation
    const choiceFile = path.join(ws, 'pc/draftpoint/choices.json'), artifact = path.join(ws, 'her-space', spec.fixture.docId)
    fs.mkdirSync(path.dirname(choiceFile), { recursive: true }); fs.mkdirSync(path.dirname(artifact), { recursive: true })
    fs.writeFileSync(choiceFile, JSON.stringify(copied, null, 2) + '\n'); fs.writeFileSync(artifact, native.adoptedBody)
    return { workspace: ws, choiceFile, artifact, copiedChoiceSha256: sha(fs.readFileSync(choiceFile)), initialArtifactSha256: sha(fs.readFileSync(artifact)) }
  }
  const positive = copyFixture(workspace, false), hidden = copyFixture(hiddenWorkspace, true)
  write('fixture-provenance.json', { nativeResult: nativeFile, nativeResultSha256: sha(fs.readFileSync(nativeFile)), nativeChoiceFile,
    nativeChoiceSha256: sha(fs.readFileSync(nativeChoiceFile)), choiceId: choice.id, positive, hidden,
    transformations: ['Copied synthetic native ledger, rebinding workspace paths only', 'Negative unshown control additionally removes presentation receipts'],
    actualHumanChoice: false, countsAsNaturalSession: false })
  const ctx = require(path.join(root, 'src/main/companion/continuityContext'))
  const related = ctx.select({ workspace, roleId: spec.fixture.roleId, query: spec.turns[0].text })
  assert.match(related.sharedExperience, /有来源的共同取舍/); assert.match(related.sharedExperience, /用第一版/)
  assert.equal(ctx.select({ workspace: hiddenWorkspace, roleId: spec.fixture.roleId, query: spec.turns[4].text }).sharedExperience, '')
  assert.equal(ctx.select({ workspace, roleId: spec.fixture.otherRoleId, query: spec.turns[5].text }).sharedExperience, '')
  if (prepareOnly) { report.status = 'PREPARED_NO_NETWORK'; report.completedAt = new Date().toISOString(); save(); return }
  const initial = path.join(process.env.APPDATA, 'ryza-assistant-app'), pointer = path.join(initial, 'data-root.json')
  const configuredRoot = fs.existsSync(pointer) ? read(pointer).root || initial : initial
  const provider = read(path.join(configuredRoot, 'assistant/config.json')).provider
  assert.equal(provider?.type, spec.provider.type); assert.equal(provider?.model, spec.provider.model)
  assert.equal(new URL(provider.baseUrl).hostname, spec.provider.host); assert.ok(provider.apiKey, 'Configured primary provider key is missing')
  const imp = p => import(pathToFileURL(path.join(root, 'src/assistant/core', p)).href)
  const cfg = await imp('config.js'); cfg.initDataDir(data); cfg.getConfig().provider = { ...provider }; cfg.getConfig().languageGuard = false
  const logger = await imp('logger.js'); logger.initLogger(path.join(out, 'logs'))
  const models = await imp('models/index.js'); models.setChatFallback(null)
  const { Session, setLifeBlocks } = await imp('core/session.js'), actual = models.createProvider(provider)
  write('provider.json', { type: provider.type, model: provider.model, host: new URL(provider.baseUrl).hostname,
    temperature: provider.temperature ?? null, reasoningEffort: provider.reasoningEffort ?? null, fallback: false, seedControl: false })
  setLifeBlocks((id, query) => {
    const ws = currentTurn?.scenario === 'unshown-control' ? hiddenWorkspace : workspace
    const blocks = ctx.select({ workspace: ws, roleId: id, query })
    selections.push({ turnId: currentTurn?.id, roleId: id, workspace: ws, query, blocks }); save(); return blocks
  })
  function makeSession (roleId) {
    const session = new Session({ id: roleId, name: '莱莎', persona: spec.persona, worldInfo: [], tools: [], replyLang: 'zh' })
    session.provider = { type: actual.type, model: actual.model, baseUrl: actual.baseUrl, chat: async opts => {
      if (terminalFailure) throw Error('Run stopped after an earlier provider failure; retries are forbidden')
      if (calls.length >= spec.limits.maxRequests) { terminalFailure = true; throw Error('Registered twelve-request budget exhausted') }
      const request = { index: calls.length + 1, turnId: currentTurn.id, startedAt: new Date().toISOString(), messages: structuredClone(opts.messages),
        tools: structuredClone(opts.tools || []), maxTokens: spec.limits.maxOutputTokens,
        phase: opts.messages.some(m => m.role === 'system' && /来源定稿|source-grounding/.test(String(m.content))) ? 'source-grounding-or-inspect-messages' : 'product-generation' }
      calls.push(request); save()
      const timeout = AbortSignal.timeout(spec.limits.requestTimeoutMs), signal = opts.signal ? AbortSignal.any([opts.signal, timeout]) : timeout
      try {
        request.response = await actual.chat({ ...opts, maxTokens: spec.limits.maxOutputTokens, signal })
        const transport = request.response.transport
        if (!transport?.sawDone || !transport?.sawFinish || transport?.readError) throw Error('Incomplete provider transport')
        return request.response
      } catch (error) { terminalFailure = true; request.error = String(error.message); throw error }
      finally { request.completedAt = new Date().toISOString(); save() }
    } }
    return session
  }
  let active = null
  report.status = 'RUNNING'; save()
  try {
    for (const turn of spec.turns) {
      currentTurn = turn
      if (turn.scenario === 'changed-artifact') fs.writeFileSync(positive.artifact, spec.fixture.changedBody)
      const roleId = turn.scenario === 'other-role' ? spec.fixture.otherRoleId : spec.fixture.roleId
      if (!active || turn.clearHistory) {
        if (active) active.clearHistory()
        active = makeSession(roleId)
      }
      const start = calls.length, row = { id: turn.id, scenario: turn.scenario, roleId, userText: turn.text, expected: turn.expected,
        clearHistory: !!turn.clearHistory, startedAt: new Date().toISOString(), artifactSha256: sha(fs.readFileSync(positive.artifact)) }
      turns.push(row); save()
      try {
        row.result = await active.send(turn.text, { replyLang: 'zh', vision: false, policy: { mode: 'allow', allowTools: false } })
        row.finalHistory = structuredClone(active.history)
        // Session diagnostics name the real product phases. Associate them with
        // their retained provider calls; raw drafts and final requests stay intact.
        const phases = row.result.diagnostics?.responses || []
        for (let i = 0; i < phases.length && start + i < calls.length; i++) calls[start + i].phase = phases[i].phase
        if (terminalFailure || row.result.delivery?.status !== 'delivered' || !row.result.content) throw Error('Model turn did not deliver a complete final answer')
      } catch (error) { row.error = String(error.message); throw error }
      finally { row.completedAt = new Date().toISOString(); row.requestCount = calls.length - start; row.requestIndexes = calls.slice(start).map(c => c.index); save() }
      console.log(JSON.stringify({ id: row.id, answer: row.result.content, requests: row.requestCount }))
    }
    const after = manifest.map(item => ({ ...item, matches: sha(fs.readFileSync(path.join(root, item.file))) === item.sha256 }))
    write('source-check-after.json', { allMatch: after.every(item => item.matches), files: after })
    assert.ok(after.every(item => item.matches), 'Source changed during model evaluation')
    report.status = 'COMPLETED_PENDING_SEMANTIC_REVIEW'; report.completedAt = new Date().toISOString(); save()
  } finally { setLifeBlocks(null) }
}
main().catch(error => { report.status = 'FAILED_RETAINED'; report.error = String(error.message); report.failedAt = new Date().toISOString(); save(); console.error(report.error); process.exitCode = 1 })
