'use strict'
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm'), crypto = require('node:crypto'), { createRequire } = require('node:module')
const root = path.resolve(__dirname, '../../..'), out = path.resolve(process.argv[2]), id = process.argv[3], spec = JSON.parse(fs.readFileSync(path.join(__dirname, process.argv[4] || "p204-spec.json"), 'utf8')), c = spec.cases.find(r => r.id === id)
const codeRoot = process.env.NPC_P2_CODE_ROOT || root
if (!c || fs.existsSync(out)) throw Error('Fresh registered isolated case required')
fs.mkdirSync(out, { recursive: true })
const sha = x => crypto.createHash('sha256').update(Buffer.isBuffer(x) || typeof x === 'string' ? x : JSON.stringify(x)).digest('hex'), NativeDate = Date
let clock = new NativeDate(spec.t0).getTime(), random = spec.seed, uuid = 0, role = 'role-a', idle = 0, busy = false, resource = true, hooked = false, claimed = 0
global.Date = class extends NativeDate { constructor (...args) { super(...(args.length ? args : [clock])) } static now () { return clock } }
Math.random = () => { random ^= random << 13; random ^= random >>> 17; random ^= random << 5; return (random >>> 0) / 4294967296 }
crypto.randomUUID = () => { const s = sha(spec.seed + ':' + (++uuid)); return s.slice(0, 8) + '-' + s.slice(8, 12) + '-4' + s.slice(13, 16) + '-8' + s.slice(17, 20) + '-' + s.slice(20, 32) }
const data = path.join(out, 'data'), wsA = path.join(data, 'workspaces/role-a'), wsB = path.join(data, 'workspaces/role-b'); let ws = wsA
const req = createRequire(path.join(root, 'src/main/companion/index.js')), goalsMod = req('./goals'), needsMod = req('./needs'), activity = req('./activity'), selfMod = req('./self'), inner = req('./inner'), projectsMod = req('./projects'), vitalityMod = req('./vitality'), memoryMod = req('./memory'), characterMod = req('./character'), reviewMod = req('./review'), sourceHostMod = req('./memorySourceHost'), sourceSinkMod = req('./memorySourceSink'), memorySourceContract = req('../../shared/memorySource.cjs'), { createExperienceQueue } = req('./experienceQueue'), { createExperienceDistiller } = req('./experienceDistiller'), { createReviewEnqueuer } = req('./reviewEnqueuer')
for (const dir of [wsA, wsB]) { fs.mkdirSync(path.join(dir, 'her-space'), { recursive: true }); selfMod.ensure(dir); selfMod.patchState(dir, { mood: 0.5, quiet: 0, ignoreStreak: 0 }); needsMod.saveState(dir, { t: clock, curiosity: 80, share: 55, boredom: 70, deflated: 0 }); vitalityMod.save(dir, c.initialVitality || { load: 20, recovery: 60, engagedMs: 0, stall: 0, mode: 'work', lightSince: 0, lightWhy: '', updatedAt: clock }) }
activity.setWsDir(() => ws); inner.setContext({ wsDir: ws, roleId: role, feedback: 'on', cfgGet: () => ({}) })
const alpha = '按主题归置便于检索相关问题，但原始时间顺序会改变。', beta = '按时间归置保留原始顺序，检索相同主题需要另建索引。'
for (const [file, text] of [['alpha.txt', alpha], ['beta.txt', beta]]) fs.writeFileSync(path.join(wsA, 'her-space', file), text)
const calls = [], discharges = [], claims = [], logs = [], ledger = [], memoryRequests = [], doneCalls = [], sourceReads = [], hooks = [], soliloquies = []
const cfg = { ...spec.settings, apiBaseUrl: 'mock://controlled', apiKey: '', apiModel: 'controlled-provider', replyLang: 'zh' }, nativeNeeds = needsMod.create({ wsDir: () => ws, now: () => clock }), needs = { state: a => nativeNeeds.state(a), status: () => nativeNeeds.status(), discharge: kind => { const result = nativeNeeds.discharge(kind); discharges.push({ kind, workspace: ws, at: clock, state: nativeNeeds.status() }); return result } }
if (c.level) cfg.autonomyLevel = c.level
const memoryBase = path.join(out, 'characters'); fs.mkdirSync(memoryBase, { recursive: true }); characterMod.base = () => memoryBase
const memoryJobs = [], queueSnapshots = [], memoryReviewItems = [], memoryProviderCalls = []
const applyReviewItem = (item, scope) => sourceSinkMod.apply(item, scope, { memory: memoryMod, characterBase: memoryBase, revalidate: (source, envelope) => sourceHostMod.current(source, envelope, { self: selfMod }) })
const reviewEnqueue = createReviewEnqueuer({ review: reviewMod, cfgGet: () => ({ dreamAutoApprove: true }), applyReviewItem, currentScope: () => ({ roleId: role, workspace: ws }) })
const distillJob = createExperienceDistiller({ chatOnce: async request => { memoryProviderCalls.push({ traceId: request.traceId, jsonMode: request.jsonMode, task: 'fixed-memory-provider' }); const user = request.messages.find(m => m.role === 'user')?.content || ''; const marker = JSON.stringify({ schema: 'ryza-memory-source-v1' }).slice(0, -1); const at = user.indexOf(marker); if (at < 0) throw Error('bound source envelope not found in actual distiller prompt'); const envelope = JSON.parse(user.slice(at).split(String.fromCharCode(10))[0]); const source = envelope.sources[0]; if (!source) throw Error('empty bound source envelope'); return { content: JSON.stringify({ proposals: [{ kind: 'memory', text: '本次安静活动的完成说明已按来源记录。', sourceRefs: [{ source: source.id, quote: source.text }] }] }), localTask: { stopConfirmed: true, finishReason: 'stop', discarded: false } } }, enqueueReview: (entries, scope) => { memoryReviewItems.push(...entries.map(e => ({ ...e, roleId: scope.roleId, workspace: scope.workspace }))); return reviewEnqueue(entries, scope) } })
const durableExperienceQueue = createExperienceQueue({ process: distillJob, now: () => clock, log: x => logs.push(String(x)) })
const experienceDistillQueue = { enqueue: row => { const pending = durableExperienceQueue.enqueue(row); memoryJobs.push(pending); try { const file = path.join(row.workspace, 'self/experience-distill-queue.jsonl'); const saved = fs.readFileSync(file, 'utf8'); queueSnapshots.push({ roleId: row.roleId, workspace: row.workspace, hasJob: saved.includes(row.id), hasSource: saved.includes(row.memorySource?.binding?.snapshotSha256 || '') }) } catch { queueSnapshots.push({ roleId: row.roleId, workspace: row.workspace, hasJob: false, hasSource: false }) } return pending }, recover: scope => durableExperienceQueue.recover(scope) }
const indexFile = path.join(codeRoot, 'src/main/companion/index.js'), source = fs.readFileSync(indexFile, 'utf8'), section = (start, end) => { const a = source.indexOf(start), b = source.indexOf(end, a); if (a < 0 || b < 0) throw Error('Production boundary drift'); return source.slice(a, b) }
let host, capturedDeps, nativeInst, soliloquiesAtInvalidation = 0
function entryHook () {
  if (!c.entry || hooked) return
  soliloquiesAtInvalidation = soliloquies.length
  hooked = true
  const switchTo = id => { const result = host.switchChar(id); if (!result) throw Error('Host switch failed'); hooks.push({ kind: 'switchChar', role, workspace: ws }) }
  if (c.entry === 'scope' || c.entry === 'aba') switchTo('role-b')
  if (c.entry === 'aba') switchTo('role-a')
  if (c.entry === 'workspace') { workspaceMap['role-a'] = wsB; host.syncInner({ id: 'role-a' }); hooks.push({ kind: 'workspace', role, workspace: ws }) }
  if (c.entry === 'pause' || c.entry === 'pause-resume') host.patchCfg({ petPaused: true })
  if (c.entry === 'pause-resume') host.patchCfg({ petPaused: false })
  if (c.entry === 'user-spoke') host.onUserSpoke('先放下，我来和你说说话。', { channel: 'desktop' })
  if (c.entry === 'busy') busy = true
  if (c.entry === 'stop') nativeInst.stop()
  hooks.push({ kind: c.entry })
}
const llm = { chatStreamAuto: async a => {
  const call = { at: clock, role, workspace: ws, messages: a.messages.map(m => ({ ...m })), tools: [] }; calls.push(call)
  if (!c.afterReads && !c.closeHook) entryHook()
  if (!hooked && c.hook) { hooked = true
    if (c.hook === 'cancel') hooks.push({ kind: 'cancel', result: host.getGoals().close({ id: goal.id, status: 'abandon', note: '本次先不比较，放下该目标。' }) })
    if (c.hook === 'complete') hooks.push({ kind: 'complete', result: host.getGoals().close({ id: goal.id, status: 'done', note: '目标已由用户确认完成。' }) })
    if (c.hook === 'progress-material') { hooks.push({ kind: 'progress', result: host.getGoals().progress({ id: goal.id, note: spec.progressNote }) }); fs.writeFileSync(path.join(wsA, 'her-space/beta.txt'), spec.materialV2) }
    if (c.hook === 'scope') { role = 'role-b'; ws = wsB; host.curWsDir = ws; inner.setContext({ wsDir: ws, roleId: role, feedback: 'on' }); hooks.push({ kind: 'scope', role, workspace: ws }) }
  }
  for (const file of c.noTools ? [] : ['alpha.txt', 'beta.txt']) { const value = String(await a.toolExec('space_read', { path: file })); call.tools.push({ name: 'space_read', file, result: value, resultSha256: sha(value), actualMaterial: value.includes(alpha) || value.includes(beta) || value.includes(spec.materialV2) }) }
  if (c.afterReads) entryHook()
  if (c.closeHook) return { content: 'これは结论です。' }
  if (c.noTools || c.afterReads) return { content: '（自语）旧活动的迟到旁白不该再出现。' }
  return { content: '这次只读取了两份合成笔记的当前材料；整个目标尚未完成。' }
} }
llm.chatStream = llm.chatStreamAuto
llm.chatOnce = async () => { entryHook(); return 'これは結論です。' }
const autoFile = path.join(codeRoot, 'src/main/companion/autonomy.js'), mod = { exports: {} }
vm.runInNewContext(fs.readFileSync(autoFile, 'utf8'), { module: mod, exports: mod.exports, __dirname: path.dirname(autoFile), Date, Math, Buffer, URL, URLSearchParams, AbortController, performance, setTimeout, clearTimeout, setInterval, clearInterval,
  require: name => name === './llm' ? llm : name === './senses' ? { blockOf: () => '' } : name === './selfImage' ? { petActivity: () => '', miniOf: () => '' } : name === './actBrowser' ? { isOpen: () => false, close: () => { throw Error('No browser') } } : req(name) }, { filename: autoFile })
host = { require: name => name === '../assistant' ? { workspaceDirFor: id => id === 'role-a' ? wsA : wsB, getSession: () => ({ session: { history: [] } }), ledgerNote: row => ledger.push({ role, workspace: ws, row }) } : name === '../profile' ? { readSection: () => '' } : name === '../cua' ? { invoke: () => { throw Error('No CUA') } } : req(name),
  character: { get: () => ({ id: role }), list: () => [{ id: 'role-a' }, { id: 'role-b' }] }, curWsDir: ws, curRoleId: () => role, goalsMod,
  getNeeds: () => needs, getProjects: () => projectsMod.create({ wsDir: () => ws, now: () => clock }), self: { getTastes: () => [] }, selfMod, inner,
  cfg: () => cfg, log: x => logs.push(String(x)), sleepQuietNow: () => false, sleepPolicy: { block: () => '' }, nudgeRec: {}, chatBusy: () => busy,
  inputSource: { idleSec: () => idle, singleton: { snapshot: () => ({ available: true }), checkpoint: () => ({ available: true }), yieldSince: () => ({ yield: busy }) } },
  spark: { claim: () => { const ok = resource; claims.push({ role, workspace: ws, at: clock, ok }); if (ok) claimed++; return ok ? { ok: true } : { ok: false, why: 'synthetic-resource-deny' } }, release: () => { claimed = Math.max(0, claimed - 1) } },
  memory: memoryMod, memorySources: memorySourceContract, experienceDistillQueue, character: { get: () => ({ id: role }), list: () => [{ id: 'role-a' }, { id: 'role-b' }] }, sleepPolicy: { block: () => '' }, nudgeRec: {}, stampChat: row => String(row.content || ''), autonomyMemory: line => { memoryRequests.push({ role, workspace: ws, line }); return host.actualAutonomyMemory(line) },
  autonomy: { create: deps => { capturedDeps = deps; if (c.level === 1) { deps.rand = () => 0; deps.sleep = async () => {}; deps.biliWatchFn = async () => { entryHook(); return { ok: true, title: '合成视频', watched: true, transcript: '合成字幕', durationSec: 1 } } }; const actualDone = deps.onDone; deps.onDone = (r, line) => { doneCalls.push({ role, workspace: ws, result: JSON.parse(JSON.stringify(r)), line }); actualDone(r, line) }; nativeInst = mod.exports.create(deps); return { ...nativeInst, start: () => {} } } }, autonomyInst: null, Date }
vm.createContext(host)
vm.runInContext(section('function lifeScopeFor (roleId)', '\nfunction goalsForToolContext') + '\n' + section('function autonomyPool ()', '\n/* 0.54') + '\n' + section('function startAutonomy ()', '\nfunction stopAutonomy') + '\n' + section('function distillExperience (text, tag) {', '\n/* ---------------- 第 1 期') + '\n' + section('function writeMemoBlock () {', '\nfunction writeMemoSources ()') + '\nthis.getGoals=getGoals;this.pool=autonomyPool;this.startAuto=startAutonomy;this.actualAutonomyMemory=autonomyMemory;this.writeMemo=writeMemoBlock', host)
const added = host.getGoals().add({ title: spec.goalTitle, detail: spec.goalDetail }); if (!added.ok) throw Error('Actual goal initialization failed: ' + JSON.stringify(added))
const goal = JSON.parse(JSON.stringify(added.goal)); host.startAuto()
const workspaceMap = { 'role-a': wsA, 'role-b': wsB }
if (c.entry) {
  const assistant = host.require('../assistant'), originalRequire = host.require
  host.require = name => name === '../assistant' ? { ...assistant, workspaceDirFor: id => workspaceMap[id] } : originalRequire(name)
  require('./host-entries.cjs')(host, section, {
    activity, memory: memoryMod, cfg,
    workspace: () => ws, setWorkspace: value => { ws = value },
    character: { list: () => [{ id: role }, { id: role === 'role-a' ? 'role-b' : 'role-a' }], save: rows => { role = rows[0].id }, get: id => ({ id: id || role }) }
  })
  host.sayNarration = async text => { soliloquies.push({ text, role, workspace: ws }); return {} }
  host.narrationVoiceOn = () => false
  if (c.closeHook) cfg.replyLang = 'ja'
}
function walk (dir) { return fs.existsSync(dir) ? fs.readdirSync(dir, { withFileTypes: true }).flatMap(e => e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)]).sort() : [] }
function snapshot () { return walk(data).map(file => { const b = fs.readFileSync(file); return { file: path.relative(data, file).replaceAll('\\', '/'), bytes: b.length, sha256: sha(b) } }) }
const initial = snapshot(); for (const r of initial) { const dest = path.join(out, 'initial', r.file); fs.mkdirSync(path.dirname(dest), { recursive: true }); fs.copyFileSync(path.join(data, r.file), dest) }
const initialState = { files: initial, goal, needs: nativeNeeds.status(), pool: host.pool(), time: clock, hasProject: !!host.getProjects().active(), initialHostGoalDependency: typeof capturedDeps.goals === 'function' }
fs.writeFileSync(path.join(out, 'initial-state.json'), JSON.stringify(initialState, null, 2) + '\n')
const facts = {}, events = [], observations = [], ownGoal = () => { try { return JSON.parse(fs.readFileSync(path.join(wsA, 'goals.json'), 'utf8')).find(g => g.id === goal.id) } catch { return null } }, hasRef = () => (activity.current(wsA)?.sourceEventIds || []).some(r => r.startsWith('goal:' + goal.id + ':'))
const materialCount = () => calls.reduce((n, r) => n + r.tools.filter(t => t.actualMaterial).length, 0)
let corruptBytes
function observe (op) {
  const state = { op, time: clock, role, workspace: ws, activity: activity.current(wsA), otherActivity: activity.current(wsB), needsA: needsMod.loadState(wsA, clock), moodA: selfMod.getState(wsA).mood, moodB: selfMod.getState(wsB).mood, goals: ownGoal(), pool: host.pool(), nativeStatus: nativeInst.status(), successfulReads: materialCount(), discharges: discharges.length, doneCallbacks: doneCalls.length, claims: claims.length, modelCalls: calls.length, runningClaim: claimed, vitality: vitalityMod.load(wsA) }
  observations.push(state)
  const p = state.activity, sys = calls.at(-1)?.messages[0].content || ''
  if (op === 'capture-success') Object.assign(facts, { firstPromptHasGoal: sys.includes(spec.goalTitle), firstPromptHasDetail: sys.includes(spec.goalDetail), goalReferencePersisted: hasRef(), firstActivityDone: p?.status === 'done', firstNeedsDischarges: discharges.length, firstPressureLower: needsMod.pressureOf(state.needsA) < 80, firstMood: Number(Number(state.moodA).toFixed(2)), goalStillActive: state.goals?.status === 'active', completedGoalClaimed: state.goals?.status === 'done' })
  if (op === 'capture-cooldown') facts.cooldownNoExtraModel = calls.length === 1 && doneCalls.length === 1
  if (op === 'capture-independent') Object.assign(facts, { promptHasCanceledGoal: sys.includes(spec.goalTitle), independentNeedsCanAct: p?.status === 'done' && calls.length === 1, goalStatus: state.goals?.status, doneCallbacks: doneCalls.length, goalReferencePersisted: hasRef() })
  if (op === 'capture-overload') Object.assign(facts, { modelCalls: calls.length, successfulReads: materialCount(), doneCallbacks: doneCalls.length, needsDischarges: discharges.length, mood: Number(Number(state.moodA).toFixed(2)), claims: claims.length, vitalityMode: vitalityMod.load(wsA).mode, vitalityReason: vitalityMod.load(wsA).lightWhy, goalStatus: ownGoal()?.status })
  if (op === 'capture-rest-five') Object.assign(facts, { fiveMinuteMode: vitalityMod.load(wsA).mode, fiveMinuteModelCalls: calls.length, fiveMinuteClaims: claims.length, fiveMinuteMaterialReads: materialCount() })
  if (op === 'capture-rest-nine') Object.assign(facts, { nineMinuteMode: vitalityMod.load(wsA).mode, nineMinuteModelCalls: calls.length, nineMinuteClaims: claims.length, nineMinuteMaterialReads: materialCount() })
  if (op === 'capture-rest-resumed') Object.assign(facts, { resumeMode: vitalityMod.load(wsA).mode, resumeModelCalls: calls.length, resumeClaims: claims.length, resumeMaterialReads: materialCount(), resumeActivityDone: activity.current(wsA)?.status === 'done', resumeDoneCallbacks: doneCalls.length, resumeNeedsDischarges: discharges.length })
  if (op === 'capture-recovered') Object.assign(facts, { modelCalls: calls.length, successfulReads: materialCount(), doneCallbacks: doneCalls.length, needsDischarges: discharges.length, mood: Number(Number(state.moodA).toFixed(2)), vitalityMode: vitalityMod.load(wsA).mode, vitalityReason: vitalityMod.load(wsA).lightWhy, goalStatus: ownGoal()?.status })
  if (op === 'capture-complete-stale') Object.assign(facts, { staleActivityDone: p?.status === 'done', staleDoneCallbacks: doneCalls.length, staleSuccessfulReads: materialCount(), staleNeedsDischarges: discharges.length, staleMood: Number(Number(state.moodA).toFixed(2)), staleGoalStatus: state.goals?.status })
  if (op === 'capture-done-next') Object.assign(facts, { nextActivityDone: p?.status === 'done', nextPromptShowsDone: String(sys).includes('· 刚完成「' + spec.goalTitle + '」'), nextPromptShowsActive: String(sys).includes('· 进行中「' + spec.goalTitle + '」'), nextGoalStatus: state.goals?.status, nextActiveGoalReference: hasRef(), nextDoneCallbacks: doneCalls.length })
  if (op === 'capture-stale') Object.assign(facts, { staleActivityDone: p?.status === 'done', staleDoneCallbacks: doneCalls.length, staleSuccessfulReads: materialCount(), staleNeedsDischarges: discharges.length, staleMood: Number(Number(state.moodA).toFixed(2)) })
  if (op === 'capture-memory') { const rows = memoryMod.get('role-a').events, hitsBeforeRetrieval = Number(rows[0]?.hits) || 0, reviewRows = reviewMod.load(wsA), nextMemo = host.writeMemo(), recall = Array.from({ length: 3 }, () => memoryMod.execTool('role-a', 'recall_memory', { query: '笔记' })).join('\n'), hitsAfterRetrieval = Number(memoryMod.get('role-a').events[0]?.hits) || 0; Object.assign(facts, { quietActivityDone: activity.current(wsA)?.status === 'done', doneCallbacks: doneCalls.length, memoryJobs: memoryJobs.length, durableQueueCapturedAtEnqueue: queueSnapshots.length === 1 && queueSnapshots[0].hasJob && queueSnapshots[0].hasSource, durableQueueDrained: durableExperienceQueue.status().running === false && durableExperienceQueue.status().pending === 0 && fs.readFileSync(path.join(wsA, 'self/experience-distill-queue.jsonl'), 'utf8') === '', memoryRows: rows.length, memoryWorld: rows[0]?.sourceProjection?.world || '', contentFactVerified: rows[0]?.sourceProjection?.contentFactVerified ?? null, sourceQuoteRetained: rows[0]?.text?.includes('这次只读取了两份合成笔记的当前材料；整个目标尚未完成。') || false, reviewApplied: reviewRows.length === 1 && reviewRows[0].status === 'applied', reviewScopeCorrect: reviewRows[0]?.memorySource?.binding?.roleId === 'role-a' && reviewRows[0]?.memorySource?.binding?.workspace === host.memorySources.workspaceOf(wsA), nextHostMemoHasSource: nextMemo.includes('这次只读取了两份合成笔记的当前材料；整个目标尚未完成。'), relatedRecallHasSource: recall.includes('这次只读取了两份合成笔记的当前材料；整个目标尚未完成。'), retrievalHitCountIncreased: hitsAfterRetrieval > hitsBeforeRetrieval, contentFactVerifiedAfterRetrieval: memoryMod.get('role-a').events[0]?.sourceProjection?.contentFactVerified ?? null, noMaterialInvented: !rows.some(r => /alpha\.txt|beta\.txt|时间顺序保留先后/.test(r.text)), memoryProviderCalls: memoryProviderCalls.length, modelTtsExternalRequests: 0 }) }
  if (op === 'capture-stale-memory') { const rows = memoryMod.get('role-a').events; Object.assign(facts, { goalStatus: JSON.parse(fs.readFileSync(path.join(wsA, 'goals.json'), 'utf8')).find(g => g.id === goal.id)?.status, activityDone: activity.current(wsA)?.status === 'done', doneCallbacks: doneCalls.length, memoryJobs: memoryJobs.length, durableQueueDrained: durableExperienceQueue.status().running === false && durableExperienceQueue.status().pending === 0, memoryRows: rows.length, reviewRows: reviewMod.load(wsA).length, mood: Number(Number(selfMod.getState(wsA).mood).toFixed(2)), modelTtsExternalRequests: 0 }) }
  if (op === 'capture-new') Object.assign(facts, { nextActivityDone: p?.status === 'done', nextPromptHasGoal: sys.includes(spec.goalTitle), nextPromptHasProgress: sys.includes(spec.progressNote), nextReadHasMaterialV2: calls.at(-1)?.tools.some(t => t.result.includes(spec.materialV2)) || false, nextDoneCallbacks: doneCalls.length, nextGoalStatus: state.goals?.status, nextGoalReferenceCurrent: hasRef() && (p.sourceEventIds || []).some(r => r.endsWith(sha(fs.readFileSync(path.join(wsA, 'goals.json'))))) })
  if (op === 'capture-scope') Object.assign(facts, { oldActivityDone: p?.status === 'done', newWorkspaceHasNoActivity: !state.otherActivity, doneCallbacks: doneCalls.length, needsDischarges: discharges.length, newMood: Number(Number(state.moodB).toFixed(2)) })
  if (op === 'capture-invalid') Object.assign(facts, {
    invalidDone: activity.current(wsA)?.status === 'done', invalidCallbacks: doneCalls.length,
    invalidMemoryJobs: memoryJobs.length, invalidLedger: ledger.length, invalidSoliloquies: soliloquies.length - soliloquiesAtInvalidation,
    invalidSessionDischarges: discharges.filter(x => x.kind === 'session').length,
    invalidMoodA: selfMod.getState(wsA).mood, invalidMoodB: selfMod.getState(wsB).mood,
    invalidMemoryA: memoryMod.get('role-a').events.length, invalidMemoryB: memoryMod.get('role-b').events.length,
    invalidGoal: ownGoal()?.status, invalidReads: materialCount(), invalidClaimReleased: claimed === 0
  })
  if (op === 'capture-gates') Object.assign(facts, { modelCalls: calls.length, successfulReads: materialCount(), doneCallbacks: doneCalls.length, claims: claims.length })
  if (op === 'capture-corrupt') Object.assign(facts, { modelCalls: calls.length, successfulReads: materialCount(), doneCallbacks: doneCalls.length, goalBytesUnchanged: fs.readFileSync(path.join(wsA, 'goals.json')).equals(corruptBytes), explicitGoalFailure: logs.some(l => l.includes('goal-context-unavailable')), noRunningClaim: claimed === 0 })
  if (op === 'capture-forgotten-memory') { const rows = memoryMod.get('role-a').events, memo = host.writeMemo(), recall = memoryMod.execTool('role-a', 'recall_memory', { query: '合成笔记' }), queueFile = path.join(wsA, 'self/experience-distill-queue.jsonl'); Object.assign(facts, { forgottenEntryRetainedForAudit: rows.some(row => row.sourceKey && row.status === 'revoked'), nextHostMemoNoLongerHasSource: !memo.includes('这次只读取了两份合成笔记的当前材料；整个目标尚未完成。'), relatedRecallNoLongerHasSource: recall === '没有相关记忆', durableQueueStillDrained: durableExperienceQueue.status().running === false && durableExperienceQueue.status().pending === 0 && fs.readFileSync(queueFile, 'utf8') === '', reviewReceiptStillApplied: reviewMod.load(wsA).some(row => row.status === 'applied') }) }
  if (op === 'capture-after-cancel') { const current = activity.current(wsA), sys = calls.at(-1)?.messages[0].content || '', queueFile = path.join(wsA, 'self/experience-distill-queue.jsonl'); Object.assign(facts, { nextPromptHasCancelledGoal: sys.includes(spec.goalTitle), nextActivityDone: current?.status === 'done', nextActivityHasCancelledGoalRef: (current?.sourceEventIds || []).some(ref => ref === 'goal:' + goal.id + ':owner'), nextDoneCallbacks: doneCalls.length, nextMemoryJobs: memoryJobs.length, nextMemoryQueueDrained: durableExperienceQueue.status().running === false && durableExperienceQueue.status().pending === 0 && fs.readFileSync(queueFile, 'utf8') === '' }) }
  if (op === 'capture-away') { const current = activity.current(wsA), queueFile = path.join(wsA, 'self/experience-distill-queue.jsonl'); Object.assign(facts, { awayActivityKind: current?.kind, awayActivityDone: current?.status === 'done', awayActivityReasonHasGoal: String(current?.reason || '').includes(spec.goalTitle), awayModelCalls: calls.length, awayMaterialReads: materialCount(), awayDoneCallbacks: doneCalls.length, awayNeedsDischarges: discharges.length, awayMood: Number(Number(selfMod.getState(wsA).mood).toFixed(2)), awayClaims: claims.length, awayMemoryQueueDrained: durableExperienceQueue.status().running === false && durableExperienceQueue.status().pending === 0 && fs.readFileSync(queueFile, 'utf8') === '' }) }
  return state
}
;(async () => {
  for (const op of c.events) {
    const at = clock, before = snapshot(); let result
    if (op === 'tick' || op === 'force-tick') { await nativeInst.tick(op === 'force-tick' ? { force: true } : undefined); result = { modelCalls: calls.length, successfulReads: materialCount(), doneCallbacks: doneCalls.length, nativeStatus: nativeInst.status() } }
    else if (op === 'settle-memory') { await Promise.all(memoryJobs); result = { queue: durableExperienceQueue.status(), memoryRows: memoryMod.get('role-a').events.length } }
    else if (op === 'forget-memory') { const receipt = memoryMod.execTool('role-a', 'forget', { text: '这次只读取' }); facts.forgetReceiptConfirmed = receipt.startsWith('已删除记忆'); result = { receipt } }
    else if (op === 'advance-ten-min') clock += 10 * 60 * 1000
    else if (op === 'advance-five-min') clock += 5 * 60 * 1000
    else if (op === 'advance-four-min') clock += 4 * 60 * 1000
    else if (op === 'advance-one-min') clock += 1 * 60 * 1000
    else if (op === 'close-goal') result = host.getGoals().close({ id: goal.id, status: 'done', note: '目标已由用户确认完成。' })
    else if (op === 'cancel-goal') result = host.getGoals().close({ id: goal.id, status: 'abandon', note: '放下这项比较目标。' })
    else if (op === 'advance-second') clock += 1000
    else if (op === 'advance-six-hours') clock += 21600000
    else if (op === 'user-away') idle = 360
    else if (op === 'resource-deny') resource = false
    else if (op === 'busy-on-resource-allow') { busy = true; resource = true }
    else if (op === 'busy-off-quiet-off') { busy = false; cfg.quietOn = false }
    else if (op === 'quiet-on-needs-low') { cfg.quietOn = true; nativeNeeds.discharge('session'); nativeNeeds.discharge('chat') }
    else if (op === 'corrupt-goals') { corruptBytes = Buffer.from('{broken-goals'); fs.writeFileSync(path.join(wsA, 'goals.json'), corruptBytes) }
    else if (op.startsWith('capture-')) result = observe(op)
    else throw Error('Unmapped event ' + op)
    const payload = { id: id + '-e' + (events.length + 1), op, atBefore: at, atAfter: clock, beforeHash: sha(before), afterHash: sha(snapshot()), result: result || null }
    const event = { ...payload, recordHash: sha(payload) }; events.push(event); fs.appendFileSync(path.join(out, 'events.jsonl'), JSON.stringify(event) + '\n')
  }
  const checks = Object.entries(c.checks).map(([field, expected]) => ({ field, expected, actual: facts[field] ?? null, met: JSON.stringify(expected) === JSON.stringify(facts[field]) }))
  const result = { id, caseSpecHash: c.caseSpecHash, execution: 'EXECUTED', met: checks.every(r => r.met), checks, facts, observations, calls, discharges, claims, logs, hooks, doneCalls, soliloquies, ledgerSinkCalls: ledger, memorySinkCalls: memoryRequests, initialStateHash: sha(fs.readFileSync(path.join(out, 'initial-state.json'))), initialFiles: initial, finalFiles: snapshot(), actualHostGoalDependency: typeof capturedDeps.goals === 'function', boundary: spec.host, realModelTtsRequests: 0, externalActions: 0 }
  fs.writeFileSync(path.join(out, 'observations.json'), JSON.stringify(result, null, 2) + '\n'); console.log(JSON.stringify({ id, met: result.met, checks }, null, 2)); process.exitCode = result.met ? 0 : 2
})().catch(error => { fs.writeFileSync(path.join(out, 'fatal.json'), JSON.stringify({ error: error.message, stack: error.stack }, null, 2)); console.error(error.stack); process.exitCode = 1 }).finally(() => { inner.setContext({ wsDir: '' }) })
