'use strict'
const test = require('node:test'), assert = require('node:assert/strict')
const fs = require('node:fs'), path = require('node:path'), os = require('node:os')
const fixture = require('./helpers/partner-npc-p2/stage-host.cjs')
const parent = process.env.NPC_P2_RUN || os.tmpdir()
fs.mkdirSync(parent, { recursive: true })
const output = fs.mkdtempSync(path.join(parent, 'p2-completion-'))
const netFile = path.join(output, 'network.jsonl')
process.env.NPC_P0_NETWORK_LOG = netFile
require('./helpers/partner-npc-p2/network-guard.cjs')
test.after(() => assert.deepEqual(fs.readFileSync(netFile, 'utf8').trim().split('\n').map(JSON.parse).filter(r => r.event !== 'guard-loaded'), []))
function world (t, id, options) {
  const f = fixture(path.join(output, id), options)
  t.after(() => f.close())
  return f
}
function capture (f, name) {
  const value = { activity: f.current(), calls: f.calls, completions: f.completions, delivered: f.delivered, logs: f.logs,
    memory: f.memory.get(f.role()).events, mood: f.self.getState(f.workspace()), plan: f.runner.status().lastPlan }
  f.save(name, value)
  return value
}

const actions = {
  'user-speaking': f => f.host.onUserSpoke('我想和你聊聊。', { channel: 'desktop' }),
  busy: f => f.setBusy(true),
  'role-switch': f => f.host.switchChar('role-b'),
  'role-aba': f => { f.host.switchChar('role-b'); f.host.switchChar('role-a') },
  workspace: f => { f.dirs['role-a'] = f.dirs['role-b']; f.host.syncInner({ id: 'role-a' }) },
  pause: f => f.host.patchCfg({ petPaused: true }),
  'pause-resume': f => { f.host.patchCfg({ petPaused: true }); f.host.patchCfg({ petPaused: false }) },
  stopped: f => f.runner.stop()
}
for (const kind of ['files','write','cook','bili','daze']) for (const [name, action] of Object.entries(actions)) {
  test(`${kind}: actual host ${name} rejects in-flight result`, async t => {
    const f = world(t, kind + '-' + name, { kind })
    const originalWs = f.workspace()
    f.hook(() => action(f))
    await f.run()
    const p = f.activity.current(originalWs)
    capture(f, 'after-interruption')
    assert.notEqual(p?.status, 'done')
    assert.equal(f.completions.length, 0)
    assert.equal(f.delivered.length, 0)
    if (name === 'user-speaking') assert.equal(p.pauseWhy,'user-talking')
    assert.equal(f.memory.get('role-b').events.length, 0)
    assert.equal(f.activity.current(f.dirs['role-b'])?.status === 'done', false)
    if (p?.workPlan?.phases) assert.equal(p.workPlan.phases.length, 0)
    // A legal new pass remains possible after the old request returns.
    f.setBusy(false)
    f.host.patchCfg({ petPaused: false })
    f.hook(null)
    await f.run()
    assert.equal(f.runner.status().running, false)
  })
}

for (const [kind, statement] of [['write','先别写手记了，换个事情。'], ['files','先别翻文件了，换个事情。'], ['cook','先别模拟做饭了，换个事情。']]) {
  test(`${kind}: explicit changed intention retires the attempt and changes next choice`, async t => {
    const f = world(t, kind + '-changed-mind', { kind })
    f.hook(() => f.host.onUserSpoke(statement, { channel: 'desktop' }))
    await f.run()
    const abandoned = f.current()
    capture(f, 'retired')
    assert.equal(abandoned.status, 'abandoned')
    assert.equal(abandoned.abandonWhy, 'user-changed-mind')
    assert.match(abandoned.progress.text, /用户明确改变主意/)
    assert.equal(f.completions.length, 0)
    const pick = require('../src/main/companion/activityPick').pick({ now: f.now(), current: abandoned, history: f.activity.recent({ dir: f.workspace() }), rand: () => 0.5 })
    assert.equal(pick.kind, 'daze')
    assert.equal(pick.why, 'user-changed-mind')
    // The normal planner consumes the same owner state, without a forced scene.
    const nextRunner = require('../src/main/companion/stageRunner').create({
      cfgGet: () => f.cfg, roleId: f.role, wsDir: f.workspace, spaceDir: () => path.join(f.workspace(),'her-space'),
      stage: new Proxy({}, { get: () => () => {} }), say: async () => null, now: f.now, sleep: async ms => f.advance(ms),
      spark: { readGates: () => ({}), release () {} }, rand: () => 0.5
    })
    await nextRunner.runSession()
    assert.equal(nextRunner.status().lastPlan.why, 'user-changed-mind')
    assert.equal(f.current().kind, 'daze')
    assert.notEqual(f.current().activityId, abandoned.activityId)
    f.save('next-plan', nextRunner.status())
    nextRunner.stop()
  })
}

test('quoted/hypothetical activity changes do not cancel the actual checkpoint', async t => {
  const f = world(t, 'quoted-intents', { kind: 'write' })
  await f.run()
  const id = f.current().activityId
  for (const text of ['故事里，人物说先别写手记了。','「先别写手记了」是故事台词。','如果先别写手记了会怎样？','不要取消写作。']) {
    f.host.onUserSpoke(text)
    await f.settle()
    assert.equal(f.current().activityId,id)
    assert.notEqual(f.current().status,'abandoned')
  }
  const pref = require('../src/main/companion/interactionPref')
  for (const text of ['故事里，人物说最近安静一点。','「以后少说话」是小说台词。','如果我说少说话会怎样？']) {
    assert.deepEqual(pref.extract(text),[])
    f.host.onUserSpoke(text)
    await f.settle()
  }
  assert.equal(pref.load(f.workspace()).items.length,0)
})

test('existing character taste changes natural activity choice and preserves its cause', async t => {
  const f = world(t, 'taste-choice', { natural: true })
  const file = path.join(f.workspace(), 'self/tastes.json')
  // Existing persisted owner, including a cause. No model proposal promotion.
  fs.writeFileSync(file, JSON.stringify([{ what: '写手记', polarity: 'like', reason: '重读了自己完成的手记，想继续琢磨表达。' }]))
  await f.run()
  assert.equal(f.current().kind, 'write')
  assert.equal(f.runner.status().lastPlan.why, 'own-preference')
  assert.match(f.current().reason,/重读了自己完成的手记/)
  assert.ok(f.calls.some(c => JSON.stringify(c.request.messages).includes('喜欢：写手记')))
  assert.ok(!f.calls.some(c => JSON.stringify(c.request.messages).includes('[object Object]')))
  capture(f, 'taste-consumed')
  f.host.switchChar('role-b')
  await f.run()
  assert.notEqual(f.runner.status().lastPlan.why, 'own-preference')
})

test('semantic interpretation changes relationship state consumed by the next real stage prompt', async t => {
  const f = world(t, 'semantic-self', { kind: 'files' })
  const understand = require('../src/main/companion/understand')
  let judgments = 0
  f.inner.setJudge(understand.createInterpreter({ cfgGet: () => ({ apiBaseUrl:'mock://fixed',apiModel:'fixed' }),
    chat: async () => { judgments++; return JSON.stringify({ leave:0,back:0,about:'her',tone:'criticize',weight:0.85,why:'明确不满当前交流方式' }) } }))
  f.host.onUserSpoke('这样的交流节奏让我很难受。')
  await f.settle()
  assert.equal(judgments,1)
  assert.ok(f.self.getState(f.workspace()).displeasure >= 0.4)
  await f.run()
  assert.ok(f.calls.some(c => JSON.stringify(c.request.messages).includes('少说一点')))
  capture(f, 'semantic-consumed')
  f.host.switchChar('role-b')
  await f.run()
  assert.ok(!JSON.stringify(f.calls.at(-1).request.messages).includes('被泼了冷水'))
})

test('explicit preference, correction and natural expiry change the actual next expression decision', async t => {
  const f = world(t, 'preference-lifecycle', { kind: 'files' })
  f.host.onUserSpoke('最近安静一点。')
  await f.settle()
  await f.run()
  assert.equal(f.delivered.length,0)
  f.host.onUserSpoke('其实你可以多说一点。')
  await f.settle()
  await f.run()
  assert.equal(f.delivered.length,1)
  f.host.onUserSpoke('最近安静一点。')
  await f.settle()
  f.advance(61*86400000)
  await f.run()
  assert.equal(f.delivered.length,2)
  capture(f, 'lifecycle')
  const pref = require('../src/main/companion/interactionPref')
  assert.equal(pref.allows(f.workspace(),'proactive',f.now(),{scene:'leisure'}).level,'normal')
})

test('remember expiry, correction and forgetting affect the next real writing input without touching another role', async t => {
  const f = world(t, 'memory-lifecycle', { kind:'write' })
  const expiry = f.now()+60000, text = '临时选题是蓝色灯塔。'
  assert.match(f.memory.execTool('role-a','remember',{ text, cat:'fact',expiresAt:expiry }),/^已记住/)
  await f.run()
  assert.ok(f.calls.some(c => JSON.stringify(c.request.messages).includes('蓝色灯塔')))
  const before = f.memory.get('role-a').events.find(r=>r.text===text)
  f.advance(60001)
  // New activity, so its planning does not inherit an earlier saved snapshot.
  f.activity.finish(f.current().activityId,{dir:f.workspace(),status:'abandoned',why:'user-changed-mind'})
  f.changeKind('write')
  let since = f.calls.length
  await f.run()
  assert.ok(f.calls.length > since)
  assert.ok(!JSON.stringify(f.calls.slice(since)).includes('蓝色灯塔'))
  assert.equal(f.memory.execTool('role-a','recall_memory',{query:'蓝色灯塔'}),'没有相关记忆')
  const after = f.memory.get('role-a').events.find(r=>r.text===text)
  assert.equal(after.expiresAt,expiry)
  assert.equal(after.hits,before.hits)
  assert.equal(after.strength,before.strength)
  assert.ok(f.memory.addEventResult('role-a',{text:'用户喜欢红茶',cat:'preference'}).ok)
  assert.ok(f.memory.observeUser('role-a','我不再喜欢红茶，现在喜欢绿茶',{source:'user:desktop'}))
  f.activity.finish(f.current().activityId,{dir:f.workspace(),status:'abandoned',why:'user-changed-mind'})
  since = f.calls.length
  await f.run()
  const corrected=JSON.stringify(f.calls.slice(since))
  assert.ok(corrected.includes('现在喜欢绿茶'))
  assert.ok(!f.memory.recall('role-a','红茶').some(r=>r.text==='用户喜欢红茶'))
  assert.match(f.memory.execTool('role-a','forget',{text:'现在喜欢绿茶'}),/^已删除/)
  f.activity.finish(f.current().activityId,{dir:f.workspace(),status:'abandoned',why:'user-changed-mind'})
  since = f.calls.length
  await f.run()
  assert.ok(!JSON.stringify(f.calls.slice(since)).includes('现在喜欢绿茶'))
  assert.equal(f.memory.get('role-b').events.length,0)
  capture(f, 'memory-lifecycle')
})

for (const kind of ['files','write','cook','bili','daze']) test(`${kind}: real leave/return and silence preserve own work without claiming user delivery`, async t => {
  const f = world(t, kind+'-leave-return', {kind})
  f.host.onUserSpoke('我出门了。', {channel:'desktop'})
  await f.settle()
  assert.equal(f.presence.get().declaredAway,true)
  const moodBefore = f.self.getState(f.workspace()).mood
  f.setIdle(360)
  await f.run()
  assert.equal(f.delivered.length,0)
  assert.ok(['done','paused'].includes(f.current().status))
  assert.equal(f.self.getState(f.workspace()).ignoreStreak,0)
  // Existing self recovery settles toward its neutral value as time passes.
  // Silence must not decrease mood or add autonomy's completion reward.
  assert.ok(f.self.getState(f.workspace()).mood >= moodBefore)
  assert.ok(f.self.getState(f.workspace()).mood <= 0.55)
  capture(f,'away-own-work')
  f.host.onUserSpoke('我回来了。',{channel:'desktop'})
  f.setIdle(0)
  await f.settle()
  assert.equal(f.presence.get().declaredAway,false)
  await f.dueRun()
  capture(f,'returned')
})

test('both existing memory owners persist explicit deadlines and reject invalid/expired strengthening', async t => {
  const f=world(t,'owner-expiry',{kind:'files'})
  const {pathToFileURL}=require('node:url')
  const corePath=p=>pathToFileURL(path.join(__dirname,'../src/assistant/core',p)).href
  const cfg=await import(corePath('config.js'))
  cfg.initDataDir(path.join(f.workspace(),'assistant'));cfg.loadConfig()
  const core=await import(corePath('memory/memoryStore.js'))
  const deadline=f.now()+10000
  const fact=core.addFact('role-a','临时蓝色灯塔主题',{expiresAt:deadline,keywords:['灯塔'],source:'user:task'})
  assert.equal(fact.expiresAt,deadline)
  assert.ok(core.memory.list('role-a').some(x=>x.id===fact.id))
  for(const bad of [-1,NaN,Infinity,'tomorrow',f.now()]){
    assert.equal(core.addFact('role-a','无效期限',{expiresAt:bad}),null)
    assert.equal(f.memory.addEventResult('role-a',{text:'无效期限',expiresAt:bad}).reason,'invalid-memory-expiry')
  }
  const before=structuredClone(core.memory.list('role-a').find(x=>x.id===fact.id))
  core.addFact('role-a','临时蓝色灯塔主题',{expiresAt:deadline+86400000,source:'user:task'})
  assert.equal(core.memory.list('role-a').find(x=>x.id===fact.id).expiresAt,deadline)
  f.advance(10001)
  assert.deepEqual(core.searchFacts(core.memory.list('role-a'),'灯塔'),[])
  assert.equal(f.memory.execTool('role-a','recall_memory',{query:'灯塔'}),'没有相关记忆')
  assert.ok(!f.memory.summaryText('role-a','灯塔'))
  assert.equal(core.memory.list('role-a').find(x=>x.id===fact.id).hits,(before.hits||0)+1)
  assert.equal(core.memory.list('role-b').length,0)
  f.save('core-expiry',{before,after:core.memory.list('role-a'),companion:f.memory.get('role-a')})
})

for (const kind of ['files','write','cook']) test(`${kind}: real abandoned history causes own change of mind rather than successful-interest replay`, async t => {
  const f=world(t,kind+'-own-change',{natural:true})
  const dir=f.workspace()
  for(let i=0;i<2;i++){
    const p=f.activity.begin({dir,roleId:'role-a',kind,now:f.now()})
    f.activity.step(p.activityId,{dir,depth:kind==='write'?'written':'skimmed',text:'仅保存未完成检查点',now:f.now()})
    f.activity.finish(p.activityId,{dir,status:'abandoned',why:'no-progress',now:f.now()})
    f.advance(1000)
  }
  const pending=f.activity.begin({dir,roleId:'role-a',kind,now:f.now()})
  f.activity.finish(pending.activityId,{dir,status:'paused',why:'checkpoint',text:'停在这个检查点，下次决定是否继续',now:f.now()})
  await f.run()
  assert.equal(f.runner.status().lastPlan.kind,'daze')
  assert.equal(f.runner.status().lastPlan.why,'interest-changed')
  const history=f.activity.recent({dir,limit:100})
  assert.ok(history.some(r=>r.activityId===pending.activityId&&r.status==='abandoned'&&r.abandonWhy==='interest-changed'))
  assert.equal(require('../src/main/companion/activityPick').interestCandidate(history,f.now()),null)
  capture(f,'own-change')
})

for (const [type, rand] of [['research',0.1],['collection',0.6],['organize',0.75],['writing',0.3],['conceive',0.9]]) {
for (const custom of (['research','collection','organize'].includes(type) ? [false,true] : [false])) {
test(`${type}: explicit changed intention retires the project owner in ${custom ? 'custom' : 'default'} space without declaring completion`, async t => {
  const f=world(t,`project-change-${type}-${custom ? 'custom' : 'default'}`,{kind:'write',projectRand:()=>rand})
  const space=path.join(f.workspace(),custom ? 'custom-space' : 'her-space')
  if(custom){
    fs.mkdirSync(space,{recursive:true})
    fs.writeFileSync(path.join(space,'合成材料.txt'),'仅供项目取消回放的合成材料。')
    f.host.patchCfg({autonomyDir:'  '+space+'  '})
  }
  const owner=f.host.getProjects()
  owner.block(['合成写作项目'])
  let project=owner.active()
  assert.ok(project)
  assert.equal(project.type,type)
  const materials=require('../src/main/companion/projectMaterials')
  if(materials.requires(type)){
    const captured=materials.capture({project,roleId:'role-a',workspace:f.workspace(),space,now:f.now()})
    assert.equal(captured.ok,true)
    const prepared=owner.prepareMaterials(captured.snapshot,{projectId:project.id,revision:project.revision,roleId:'role-a',spaceDir:space})
    assert.equal(prepared.ok,true)
    project=owner.active()
    assert.ok(project.revision>0)
  }
  const p=f.activity.begin({dir:f.workspace(),roleId:'role-a',kind:'write',goal:{type:'project',projectId:project.id},now:f.now()})
  f.host.onUserSpoke('先别写手记了。')
  await f.settle()
  assert.equal(f.current().activityId,p.activityId)
  assert.equal(f.current().status,'abandoned')
  assert.equal(f.current().abandonWhy,'user-changed-mind')
  assert.equal(owner.active(),null)
  assert.equal(f.completions.length,0)
  assert.equal(f.delivered.length,0)
  const persisted=require('../src/main/companion/projects').load(f.workspace())
  assert.equal(persisted.active,null)
  assert.equal(persisted.done.length,1)
  assert.equal(persisted.done[0].type,type)
  assert.equal(persisted.done[0].outcome,'abandoned')
  assert.deepEqual(persisted.done[0].artifacts,[])
  f.save('project-owner',{activity:f.current(),owner:persisted})
})
}
}
