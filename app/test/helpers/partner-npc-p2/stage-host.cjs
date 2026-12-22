'use strict'
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm'), { createRequire } = require('node:module')
const root = path.resolve(__dirname, '../../..'), req = createRequire(path.join(root, 'src/main/companion/index.js'))
const { claimReply } = require('../writing-claim-reply')

module.exports = function fixture (out, options = {}) {
  fs.mkdirSync(out, { recursive: true })
  const activity = req('./activity'), memory = req('./memory'), inner = req('./inner'), self = req('./self')
  const projects = req('./projects'), needsMod = req('./needs'), character = req('./character')
  const realDate = Date, T = Date.parse('2026-12-05T12:00:00+08:00')
  let clock = T, mono = 0, role = 'role-a', busy = false, idle = 0, hook = null, hooked = false, kind = options.kind || 'write'
  global.Date = class extends realDate { constructor (...args) { super(...(args.length ? args : [clock])) } static now () { return clock } }
  const dirs = Object.fromEntries(['role-a','role-b'].map(id => [id, path.join(out, id)]))
  let ws = dirs[role], runner, host
  const cfg = { stageOn: true, talkFreeOn: true, stageVoiceOn: false, judgeOn: true, apiModel: 'fixed-provider', apiBaseUrl: 'mock://fixed', replyLang: 'zh' }
  const originalBase = character.base
  character.base = () => path.join(out, 'characters')
  const words = '这篇数字手记围绕作品里的选择展开，只谈写法与取舍。'.repeat(6)
  for (const dir of Object.values(dirs)) {
    fs.mkdirSync(path.join(dir, 'her-space'), { recursive: true })
    self.ensure(dir)
    self.patchState(dir, { mood: 0.5, displeasure: 0, quiet: 0 })
    fs.writeFileSync(path.join(dir, 'her-space', '合成材料.txt'), '只讨论合成作品的结构与表达，不能当成作者亲历。')
    fs.writeFileSync(path.join(dir, 'her-space', '模拟食谱.md'), '准备：核对模拟材料\n烹饪：记录模拟步骤\n完成：检查模拟收尾')
    // Historical files do not masquerade as fresh material in selection tests.
    for (const file of fs.readdirSync(path.join(dir, 'her-space'))) fs.utimesSync(path.join(dir, 'her-space', file), T/1000-864000, T/1000-864000)
  }
  const calls = [], delivered = [], completions = [], logs = [], judgments = []
  activity.setWsDir(() => ws)
  activity.setFinishSink(row => { completions.push(structuredClone(row)) })
  const needs = needsMod.create({ wsDir: () => ws, now: () => clock })
  const pj = projects.create({ wsDir: () => ws, now: () => clock, rand: options.projectRand || (() => 0) })
  const nativeInnerJudge = inner.judgeUser
  const innerAdapter = { ...inner, judgeUser: (...args) => { const p = nativeInnerJudge(...args); judgments.push(p); return p } }
  const index = fs.readFileSync(path.join(root, 'src/main/companion/index.js'), 'utf8')
  const section = (a,b) => { const start = index.indexOf(a), end = index.indexOf(b,start); if(start<0||end<0)throw Error('Host boundary drift'); return index.slice(start,end) }
  const runHook = async () => { if (hook && !hooked) { hooked = true; await hook() } }
  const provider = async args => {
    calls.push({ at: clock, role, workspace: ws, request: structuredClone({ messages: args.messages, taskKind: args.taskKind }) })
    await runHook()
    return claimReply(args) || { content: kind === 'cook' ? '这是桌宠模拟。' + words : words }
  }
  const fakeReq = name => {
    if (name === '../assistant') return { workspaceDirFor: id => dirs[id], getSession: () => ({ session: { history: [] } }) }
    if (name === './stageRunner') return { create: deps => {
      const real = req('./stageRunner').create({ ...deps, now: () => clock, monotonicNow: () => mono,
        sleep: async ms => { if(kind==='daze')await runHook(); clock += ms; mono += ms }, rand: () => 0.5, writeTargetChars: 100,
        fetchImpl: async () => ({ json: async () => ({ code:0,data:{list:Array.from({length:12},(_,i)=>({ bvid:'synthetic-'+i,title:'合成标题'+i,owner:{name:'合成作者'},stat:{view:1},desc:'仅合成简介' }))} }) }),
        ...(options.natural ? {} : { pickScene: () => kind }) })
      runner = real
      return { ...real, start () {} }
    } }
    return req(name)
  }
  host = {
    require: fakeReq, Date, Promise, inner: innerAdapter, self, selfMod: self,
    curRoleId: () => role, cfg: () => cfg, log: x => logs.push(String(x)), autonomyInst: null, recentTurns: () => [],
    getNeeds: () => needs, getProjects: () => pj, chatBusy: () => busy,
    talkFreeNow: () => true, userAwakeNow: () => true,
    activeExpressionGate: () => busy ? { ok: false, why: 'busy' } : { ok: true },
    localSelfWorkAdmission: () => busy ? { ok: false, why: 'user-talking' } : { ok: true },
    stageGate: () => busy ? {ok:false,why:'user-talking'} : {ok:true}, stageAway: () => false,
    stageWriter: () => ({route:()=>({local:true}), open:()=>({write:provider})}),
    stage: new Proxy({}, { get: () => () => {} }), llm: {}, chatForTalk: provider,
    sayNarration: async text => { delivered.push({ text, role, workspace: ws }); return { displayed: true } },
    sleepPolicy: { block: () => '' }, nudgeRec: {},
    writeMemoBlock: () => memory.summaryText(role, options.query || ''), writeMemoSources: () => ({ sources: [] }),
    spark: { claim: () => ({ ok: true }), readGates: () => ({}), release () {} },
    inputSource: { singleton: { snapshot: () => ({ available: true }) } }
  }
  vm.createContext(host)
  require('./host-entries.cjs')(host, section, { activity, memory, cfg, workspace: () => ws, setWorkspace: value => { ws = value },
    character: { list: () => [{ id: role }, { id: role === 'role-a' ? 'role-b' : 'role-a' }], save: rows => { role = rows[0].id }, get: id => ({ id: id || role }) } })
  const presence = req('./presence').createPresence({ idleSec: () => idle, inputFacts: () => ({ available:true,humanAt:clock-idle*1000,humanIdleMs:idle*1000 }), now:()=>clock })
  host.getPresence = () => presence
  host.activeExpressionGate = () => req('./activeCompanionship').expressionGate({ input:{available:true,humanIdleMs:idle*1000}, presence:presence.get(), busy, paused:cfg.petPaused, now:clock })
  host.stampChat = row => row.content || ''
  host.sleepQuietNow = () => false
  vm.runInContext(section('function writeMemoBlock ()', '\nfunction watchSharedBlock'), host)
  vm.runInContext(section('function startStage ()', '\n/* ---------------- 0.93.0'), host)
  host.syncInner({ id: role })
  host.startStage()
  async function run () { await runner.runSession(); await Promise.all(judgments) }
  async function dueRun () { clock = Math.max(clock, activity.current(ws)?.workPlan?.nextAt || clock); await run() }
  function save (name, value) { fs.writeFileSync(path.join(out, name + '.json'), JSON.stringify(value,null,2)) }
  return { host, runner, activity, memory, self, inner, calls, completions, delivered, logs, dirs, cfg, needs,
    run, dueRun, settle: () => Promise.all(judgments), current: () => activity.current(ws), now: () => clock, role: () => role, workspace: () => ws,
    presence, setIdle: value => { idle = value }, setBusy: value => { busy = value }, advance: ms => { clock += ms }, changeKind: value => { kind = value },
    hook: fn => { hook = fn; hooked = false }, save,
    close () { runner.stop(); activity.setFinishSink(null); inner.setJudge(null); inner.setContext({ wsDir: '' }); character.base = originalBase; global.Date = realDate }
  }
}
