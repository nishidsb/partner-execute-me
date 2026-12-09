'use strict'
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm'), crypto = require('node:crypto'), { createRequire } = require('node:module')
const root = path.resolve(__dirname, '../../..'), out = path.resolve(process.argv[2]), caseId = process.argv[3]
const spec = JSON.parse(fs.readFileSync(path.join(__dirname, "p201-spec.json"), 'utf8')), c = spec.cases.find(r => r.id === caseId)
if (!c || fs.existsSync(out)) throw Error('Use a registered case in a fresh isolated root')
fs.mkdirSync(out, { recursive: true })
const sha = value => crypto.createHash('sha256').update(Buffer.isBuffer(value) || typeof value === 'string' ? value : JSON.stringify(value)).digest('hex')
const data = path.join(out, 'data'), ws = path.join(data, 'workspaces/role-a'), other = path.join(data, 'workspaces/role-b'), space = path.join(ws, 'owned'), base = path.join(data, 'characters')
for (const d of [space, other]) fs.mkdirSync(d, { recursive: true })
let clock = new Date(spec.t0).getTime(), mono = 0, seed = spec.seed, counter = 0, role = 'role-a', currentWs = ws
const NativeDate = Date
global.Date = class extends NativeDate { constructor (...args) { super(...(args.length ? args : [clock])) } static now () { return clock } }
Math.random = () => { seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5; return (seed >>> 0) / 4294967296 }
crypto.randomUUID = () => { const s = sha(spec.seed + ':' + (++counter)); return s.slice(0, 8) + '-' + s.slice(8, 12) + '-4' + s.slice(13, 16) + '-8' + s.slice(17, 20) + '-' + s.slice(20, 32) }
const req = createRequire(path.join(root, 'src/main/companion/index.js'))
const activity = req('./activity'), returns = req('./activityReturn'), expression = req('./expression'), character = req('./character'), memory = req('./memory'), continuity = req('./continuityContext'), life = req('./chatLifecycle')
const sourceHost = req('./memorySourceHost'), sink = req('./memorySourceSink'), review = req('./review'), contract = req('../../shared/memorySource.cjs')
const { createExperienceQueue } = req('./experienceQueue'), { createExperienceDistiller } = req('./experienceDistiller'), { createReviewEnqueuer } = req('./reviewEnqueuer')
const { claimReply } = require(path.join(root, 'test/helpers/writing-claim-reply'))
character.base = () => base
activity.setWsDir(ws)
const NOTE = req('./stageRunner').NOTE_FILE, file = path.join(space, NOTE), old = '## 以前的手记\n旧数字记录，保持原字节。\n'
const body = '灯塔只是这篇数字手记里的创作想法。'.repeat(7)
if (c.kind === 'write') fs.writeFileSync(file, old)
if (c.kind === 'files') fs.writeFileSync(path.join(space, '材料甲.txt'), '这是合成文档：主题索引帮助查找线索，时间排序保留先后关系。' + '这里只证明文件写过这些字，不是角色亲历。'.repeat(35))
const recipe = path.join(space, '模拟食谱.md')
if (c.kind === 'cook') fs.writeFileSync(recipe, '准备：只检查模拟材料\n烹饪：记录桌宠模拟流程\n完成：核对模拟收尾')
fs.writeFileSync(path.join(ws, 'PARTNER.md'), '用户当前约定：材料与角色亲历必须分开。')
for (const f of fs.readdirSync(space)) fs.utimesSync(path.join(space, f), new NativeDate(clock), new NativeDate(clock))
const pending = [], requests = [], logs = [], finishCallbacks = [], pokes = []
let memoryModelCalls = 0, armChat = false, chatTurn = null, armSwitch = false, resumeCalls = 0
const enqueueReview = createReviewEnqueuer({ review, cfgGet: () => ({ dreamAutoApprove: true }), applyReviewItem: (item, scope) => sink.apply(item, scope, { memory, characterBase: base, revalidate: (s, e) => sourceHost.current(s, e) }) })
const queue = createExperienceQueue({ process: createExperienceDistiller({ chatOnce: async () => { memoryModelCalls++; throw Error('No model distillation authorized') }, enqueueReview }) })
const index = fs.readFileSync(path.join(root, 'src/main/companion/index.js'), 'utf8'), doneStart = index.indexOf('function noteActivityWorkMemory (proj) {'), doneEnd = index.indexOf('/** 「她问了', doneStart), memoStart = index.indexOf('function writeMemoBlock () {'), memoEnd = index.indexOf('function writeMemoSources () {', memoStart)
if ([doneStart, doneEnd, memoStart, memoEnd].some(n => n < 0)) throw Error('Cannot resolve exact production host functions')
const ctx = { require: name => name === '../assistant' ? { getSession: () => ({ session: { history: [] } }) } : req(name), memorySources: contract, experienceDistillQueue: { enqueue: input => { const p = queue.enqueue(input); pending.push(p); return p } }, curRoleId: () => role, curWsDir: ws, getChatter: () => ({ poke: id => pokes.push(id) }), log: s => logs.push(String(s)), Promise, memory, character: { get: () => ({ id: role }) }, sleepPolicy: { block: () => '' }, nudgeRec: {}, stampChat: m => m.content }
vm.createContext(ctx)
vm.runInContext(index.slice(doneStart, doneEnd) + '\n' + index.slice(memoStart, memoEnd) + '\nthis.completed=noteActivityDone;this.memo=writeMemoBlock', ctx)
activity.setFinishSink(p => { finishCallbacks.push({ activityId: p.activityId, status: p.status, at: clock }); ctx.completed(p) })
life.rebind({ now: () => clock })
const deps = { cfgGet: () => ({ talkFreeOn: true, stageOn: true, stageVoiceOn: false }), stage: new Proxy({}, { get: () => () => {} }), roleId: () => role, wsDir: () => currentWs, spaceDir: () => path.join(currentWs, 'owned'), now: () => clock, monotonicNow: () => mono, rand: Math.random, writeTargetChars: 100, pickScene: () => c.kind,
  sleep: async ms => { clock += ms; mono += ms }, userBusy: () => life.busy(), wasInterrupted: () => life.busy(), spark: { release () {}, readGates: () => ({}) },
  sharedBlock: () => ctx.memo(), say: async () => null, llmCfg: () => null,
  llm: { chatStreamWriting: async args => {
    requests.push({ at: clock, source: 'in-memory-fixed', messages: args.messages.map(m => ({ role: m.role, content: m.content })) }); clock += 1000; mono += 1000
    if (armChat) { armChat = false; chatTurn = life.begin('assistant') }
    if (armSwitch) { armSwitch = false; role = 'role-b'; currentWs = other; ctx.curWsDir = other }
    return claimReply(args) || { content: c.kind === 'cook' ? '这是桌宠模拟。' + '依据食谱核对当前模拟阶段，记录操作边界与检查结果。'.repeat(5) : body }
  }, chatStreamAuto: async () => { throw Error('No cloud route authorized') }, chatOnce: async () => '' } }
const runner = req('./stageRunner').create(deps)
const wire = req('./chatWiring').create({ life, attentionPulse () {}, attentionSettle () {}, resumeSoon: why => { resumeCalls++; return runner.resumeSoon(why) } })
function walk (dir) { return fs.existsSync(dir) ? fs.readdirSync(dir, { withFileTypes: true }).flatMap(e => e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)]).sort() : [] }
function snapshot () { return walk(data).map(f => { const bytes = fs.readFileSync(f); return { file: path.relative(data, f).replaceAll('\\', '/'), bytes: bytes.length, sha256: sha(bytes) } }) }
const initial = snapshot()
for (const row of initial) { const dest = path.join(out, 'initial-snapshot', row.file); fs.mkdirSync(path.dirname(dest), { recursive: true }); fs.copyFileSync(path.join(data, row.file), dest) }
fs.writeFileSync(path.join(out, 'initial-state.json'), JSON.stringify({ clock, role, workspace: '<case>/data/workspaces/role-a', seed: spec.seed, files: initial }, null, 2) + '\n')
const events = [], facts = {}, observations = [], current = () => activity.current(ws), rows = () => memory.get('role-a').events || []
let completeId = null, draftHash = null, captured = null, interruptedId = null
function observe () {
  const p = current(), candidate = returns.pending({ dir: ws, roleId: 'role-a', now: clock }), related = continuity.select({ workspace: ws, roleId: 'role-a', query: '你在做什么', now: clock }), unrelated = continuity.select({ workspace: ws, roleId: 'role-a', query: 'quasarvolcano', now: clock })
  const result = { activity: p, candidate, related, unrelated, sourceRows: rows().filter(r => r.sourceProjection), memoryRows: rows().length, hostMemo: role === 'role-a' ? ctx.memo() : '', finishCallbacks: finishCallbacks.length, memoryModelCalls, requests: requests.length }
  observations.push(result)
  return result
}
async function settle () { await Promise.all(pending); if (queue.status().running) throw Error('Queue not drained') }
async function run () { await runner.runSession(); await settle() }
async function event (op) {
  const before = snapshot(), at = clock
  if (op === 'run') await run()
  else if (op === 'due-run') { clock = Math.max(clock, current()?.workPlan?.nextAt || clock); await run() }
  else if (op === 'settle-memory') await settle()
  else if (op === 'arm-chat-interruption') { armChat = true; draftHash = sha(fs.readFileSync(file)); interruptedId = current().activityId }
  else if (op === 'arm-scope-switch') armSwitch = true
  else if (op === 'change-recipe') fs.appendFileSync(recipe, '\n新的模拟步骤：需重新核对')
  else if (op === 'observe-interrupted') { const p = current(); facts.pausedForUser = p.status === 'paused' && p.pauseWhy === 'user-talking'; facts.draftBytesPreserved = sha(fs.readFileSync(file)) === draftHash; facts.noCompletionWhileBusy = life.busy() && finishCallbacks.length === 0 && !returns.pending({ dir: ws, roleId: 'role-a', now: clock }) }
  else if (op === 'chat-end') life.end(chatTurn, 'done')
  else if (op === 'observe-consumers') {
    const o = observe(), p = o.activity
    Object.assign(facts, { done: p?.status === 'done', verified: returns.verified(p), phaseChain: (p?.workPlan?.phases || []).map(r => r.phase).join(','), workedMs: p?.workedMs, simulationPositive: Number(p?.workPlan?.simulationMs) > 0, simulationBoundary: /模拟做饭，没有现实厨房经历/.test(o.candidate?.block || ''), pendingBeforeReceipt: !!o.candidate, relatedContext: !!o.related.ownActivity, unrelatedContextEmpty: !o.unrelated.ownActivity, memoryRows: o.memoryRows, sourceRows: o.sourceRows.length, attributedWorlds: o.sourceRows.map(r => r.sourceProjection.world).join(','), documentNotAuthorFact: o.sourceRows.length > 0 && o.sourceRows.every(r => r.sourceProjection.promoteAuthorFacts === false), hostMemoHasTopic: o.hostMemo.includes('灯塔'), memoryModelCalls, pauseWhy: p?.pauseWhy, noCompletionCandidate: !o.candidate && !expression.list({ dir: ws }).some(r => r.kind === 'activity-done'), newWorkspaceEmpty: walk(other).length === 0, oldNotebookUnchanged: fs.existsSync(file) && fs.readFileSync(file, 'utf8') === old })
    captured = o.candidate; completeId = p?.activityId
  } else if (op === 'unconfirmed-delivery') { facts.failedReceiptRetains = !returns.delivered({ dir: ws, roleId: 'role-a', candidate: captured, receipt: { displayed: false, playbackStarted: false }, now: clock }) && !!returns.pending({ dir: ws, roleId: 'role-a', now: clock }) }
  else if (op === 'confirmed-delivery') { facts.confirmedReceiptConsumes = returns.delivered({ dir: ws, roleId: 'role-a', candidate: captured, receipt: { displayed: true, traceId: 'synthetic-domain-receipt' }, text: '刚才只读了这份材料的开头。', now: clock }) && !returns.pending({ dir: ws, roleId: 'role-a', now: clock }) }
  else if (op === 'duplicate-delivery') facts.duplicateRejected = !returns.delivered({ dir: ws, roleId: 'role-a', candidate: captured, receipt: { displayed: true }, now: clock })
  else if (op === 'next-planning-request') { const n = requests.length; await run(); facts.nextPromptHasTopic = requests.slice(n).some(r => r.messages.some(m => m.content.includes('灯塔'))); facts.newActivityId = current()?.activityId !== completeId }
  else throw Error('Unmapped operation: ' + op)
  const p = current(), payload = { id: c.id + '-e' + (events.length + 1), op, atBefore: at, atAfter: clock, beforeHash: sha(before), afterHash: sha(snapshot()), result: { activityId: p?.activityId || null, status: p?.status || null, pauseWhy: p?.pauseWhy || null, phases: p?.workPlan?.phases?.map(r => r.phase) || [], sourceRows: rows().filter(r => r.sourceProjection).length, memoryRows: rows().length, requests: requests.length, finishCallbacks: finishCallbacks.length, role, facts: { ...facts } } }
  const record = { ...payload, recordHash: sha(payload) }; events.push(record); fs.appendFileSync(path.join(out, 'events.jsonl'), JSON.stringify(record) + '\n')
}
;(async () => {
  for (const op of c.events) await event(op)
  if (c.id === 'P2-I') Object.assign(facts, { resumeCalls, sameActivityId: current()?.activityId === interruptedId, done: current()?.status === 'done', verified: returns.verified(current()), sourceRows: rows().filter(r => r.sourceProjection).length })
  const checks = Object.entries(c.checks).map(([field, expected]) => ({ field, expected, actual: facts[field] ?? null, met: JSON.stringify(facts[field]) === JSON.stringify(expected) }))
  const result = { caseId, caseSpecHash: c.caseSpecHash, execution: 'EXECUTED', met: checks.every(r => r.met), checks, events: events.length, initialStateHash: sha(fs.readFileSync(path.join(out, 'initial-state.json'))), initialFiles: initial, finalFiles: snapshot(), facts, observations, requests, logs, finishCallbacks, pokes, boundary: spec.delivery, actualMedia: false, realModelTtsRequests: 0 }
  fs.writeFileSync(path.join(out, 'observations.json'), JSON.stringify(result, null, 2) + '\n'); console.log(JSON.stringify({ caseId, met: result.met, checks, events: events.length })); process.exitCode = result.met ? 0 : 2
})().catch(error => { fs.writeFileSync(path.join(out, 'fatal.json'), JSON.stringify({ error: error.message, stack: error.stack }, null, 2)); console.error(error.stack); process.exitCode = 1 }).finally(() => { wire.detach(); activity.setFinishSink(null) })
