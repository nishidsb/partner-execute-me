'use strict'
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path'),crypto=require('node:crypto')
const provenance=require('../src/main/companion/writingProvenance'),grounding=require('../src/main/companion/localGrounding')
const now=1795838400000,scope={roleId:'r',workspace:'fixture',capturedAt:now}
const quote=(kind,content,extra={})=>({kind,subject:'user',domain:'reported',sourceAt:now-1000,content,...extra})
const actor=(kind,domain,content,extra={})=>({kind,domain,subject:'r',sourceAt:now,content,...extra})
const verdict=(body,bundle)=>grounding.validate(body,{mode:'personal-note',roleId:'r',workspace:'fixture',sourceBundle:bundle})
const clone=value=>JSON.parse(JSON.stringify(value))
const {claimReply}=require('./helpers/writing-claim-reply')

test('source bundle is an immutable copy and its serialized snapshot preserves original metadata',()=>{
 const raw=quote('user-utterance','想写一个下雨的小镇。',{sourceId:'message:12',ref:'history:12',sourceAt:now-5000})
 const b=provenance.createBundle({...scope,quotedMaterials:[raw]});raw.content='改写后的材料'
 assert.ok(Object.isFrozen(b));assert.ok(Object.isFrozen(b.quotedMaterials));assert.ok(Object.isFrozen(b.quotedMaterials[0]))
 assert.equal(b.quotedMaterials[0].content,'想写一个下雨的小镇。');assert.equal(b.quotedMaterials[0].sourceAt,now-5000)
 assert.deepEqual(provenance.read(provenance.serialize(b),scope).bundle,b)
 assert.match(b.quotedMaterials[0].hash,/^[a-f0-9]{64}$/);assert.match(b.bundleSha256,/^[a-f0-9]{64}$/)
})

for(const key of ['kind','subject','domain','roleId','workspace','sourceAt','content','ref','sourceId'])test('source change cannot reuse the frozen hash: '+key,()=>{
 const b=clone(provenance.createBundle({...scope,quotedMaterials:[quote('user-document','窗外雨滴打湿纸页。')]}))
 b.quotedMaterials[0][key]=key==='sourceAt'?now-2000:'changed'
 assert.equal(provenance.read(b).ok,false)
 assert.equal(verdict('普通想法。',b).reason,'grounding-source-invalid')
})

test('snapshot scope is checked for role and workspace, not inferred from quote metadata',()=>{
 const b=provenance.createBundle({...scope,quotedMaterials:[quote('user-document','原文')]})
 assert.equal(provenance.read(b,{roleId:'other'}).reason,'writing-source-scope')
 assert.equal(provenance.read(b,{workspace:'other'}).reason,'writing-source-scope')
 assert.equal(grounding.validate('普通想法。',{mode:'personal-note',sourceBundle:b,roleId:'other'}).reason,'grounding-source-invalid')
})

test('unknown original time stays unknown; read time cannot renew it',()=>{
 const b=provenance.createBundle({...scope,quotedMaterials:[quote('memory-report','旧记忆陈述',{sourceAt:null})]})
 assert.equal(b.quotedMaterials[0].sourceAt,null)
 assert.ok(provenance.render(b).includes('原时间不明'))
 assert.equal(provenance.read(b).bundle.quotedMaterials[0].sourceAt,null)
})

for(const p of [
 {kind:'user-utterance',domain:'physical-observation'},
 {kind:'host-operation',domain:'physical-observation'},
 {kind:'verified-observation',domain:'physical-observation',subject:'user'},
 {kind:'verified-observation',domain:'physical-observation',sourceAt:now+1},
 {kind:'verified-observation',domain:'physical-observation',sourceAt:now-11*60000},
 {kind:'host-time',domain:'time',sourceAt:null}
])test('actor evidence needs a recognized adapter, author, domain and original fresh time: '+JSON.stringify(p),()=>{
 assert.throws(()=>provenance.createBundle({...scope,actorEvidence:[actor('verified-observation','physical-observation','窗外雨滴打湿纸页。',p)]}))
})

for(const kind of ['user-utterance','character-utterance','user-document','character-work','memory-report','legacy-mixed','simulation','verified-observation'])test(kind+' in quoted materials cannot authorize the author physical scene',()=>{
 const b=provenance.createBundle({...scope,quotedMaterials:[quote(kind,'窗外雨滴打湿纸页。')]})
 assert.equal(verdict('窗外雨滴打湿纸页。',b).ok,false)
})

test('actor permission remains in its domain and source scope',()=>{
 const b=provenance.createBundle({...scope,actorEvidence:[actor('host-operation','digital-operation','窗外雨滴打湿纸页。昨天写了三篇手记。')]})
 assert.equal(verdict('窗外雨滴打湿纸页。',b).ok,false)
 assert.equal(verdict('昨天写了三篇手记。',b).ok,true)
 const observed=provenance.createBundle({...scope,actorEvidence:[actor('verified-observation','physical-observation','窗外雨滴打湿纸页。昨天写了三篇手记。')]})
 assert.equal(verdict('窗外雨滴打湿纸页。',observed).ok,true)
 assert.equal(verdict('昨天写了三篇手记。',observed).ok,false)
})

test('explicit supported story citation survives, and a later real assertion is still refused',()=>{
 const b=provenance.createBundle({...scope,quotedMaterials:[quote('user-document','窗外雨滴打湿纸页。')]})
 assert.equal(verdict('原文写着：“窗外雨滴打湿纸页。”我想讨论这一段的节奏。',b).ok,true)
 assert.equal(verdict('原文写着：“窗外雨滴打湿纸页。”现在窗外雨滴打湿纸页。',b).ok,false)
 assert.equal(verdict('原文写着：“房间里飘着桂花。”',b).ok,false,'a different quote is not licensed')
})

test('legacy evidence remains references even when its prose calls itself trusted or verified',()=>{
 for(const prefix of ['真实观察：','已经核实：','作者亲历：','用户共享的虚构故事原稿写着：']){
  assert.equal(grounding.validate('窗外雨滴打湿纸页。',{mode:'personal-note',evidence:prefix+'窗外雨滴打湿纸页。'}).ok,false)
 }
 const b=provenance.legacyBundle('窗外雨滴打湿纸页。',scope)
 assert.deepEqual(b.actorEvidence,[]);assert.equal(verdict('窗外雨滴打湿纸页。',b).ok,false)
})

test('both retained production counterexamples now fail without altering historical evidence',{
 skip:fs.existsSync(path.join(__dirname,'../work/grounding-09836-counterexamples.json'))?false:'Private production evidence remains local; public synthetic coverage runs separately.'
},()=>{
 const evidence=JSON.parse(fs.readFileSync(path.join(__dirname,'../work/grounding-09836-counterexamples.json'),'utf8'))
 for(const row of evidence.counterexamples){
  const result=grounding.validate(row.input.content,row.input.spec)
  assert.equal(result.ok,false,row.id);assert.equal(result.reason,'unsupported-detail',row.id)
 }
})

test('a passing finite guard never claims complete semantic truth verification',()=>{
 const b=provenance.createBundle(scope),r=verdict('我想保留这份尚未决定的想法。',b)
 assert.equal(r.ok,true);assert.equal(r.checked,true);assert.equal(r.contentFactVerified,false)
})

test('source input is bounded explicitly instead of silently dropping a tail or upgrading a truncated source',()=>{
 assert.throws(()=>provenance.createBundle({...scope,quotedMaterials:[quote('user-document','字'.repeat(20001))]}))
 assert.throws(()=>provenance.createBundle({...scope,quotedMaterials:[quote('user-document','字'.repeat(17000)),quote('user-document','文'.repeat(17000))]}))
 assert.throws(()=>provenance.createBundle({...scope,quotedMaterials:[quote('user-document','原文',{sourceId:'id'.repeat(200)})]}))
})

function productionWorld ({target=100}={}) {
 const runner=require('../src/main/companion/stageRunner'),activity=require('../src/main/companion/activity')
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'writing-source-chain-')),space=path.join(dir,'space');fs.mkdirSync(space)
 const file=path.join(space,runner.NOTE_FILE);fs.writeFileSync(file,'## 旧稿\n旧故事写着窗外雨滴打湿纸页。\n')
 let clock=now,mono=0,sourceCalls=0,requests=[],draftText='我决定先把这个念头放在这里，下一次再从尚未决定的地方继续。'.repeat(5)
 const supplied={sources:[quote('user-utterance','想写一个雨后小镇的虚构故事。',{sourceId:'history:original',roleId:'r',workspace:dir,sourceAt:now-30000,ref:'history:7'})]}
 const deps={cfgGet:()=>({talkFreeOn:true}),stage:new Proxy({},{get:()=>()=>{}}),roleId:()=> 'r',wsDir:()=>dir,spaceDir:()=>space,now:()=>clock,monotonicNow:()=>mono,rand:()=>.5,pickScene:()=> 'write',writeTargetChars:target,workSliceMs:500,workGate:()=>({ok:true}),
  writingSources:()=>{sourceCalls++;return supplied},sharedBlock:()=> '旧混合入口不应重获信任。',sleep:async ms=>{clock+=ms;mono+=ms},spark:{release:()=>{},readGates:()=>({})},
  llm:{chatStreamWriting:async a=>{requests.push(a);clock+=100;mono+=100;return claimReply(a)||{content:draftText}}}}
 let inst=runner.create(deps)
 return{dir,file,supplied,requests,draft:text=>{draftText=text},sourceCalls:()=>sourceCalls,cur:()=>activity.current(dir),run:()=>inst.runSession(),due:()=>{clock=Math.max(clock,activity.current(dir)?.workPlan?.nextAt||clock)},restart:()=>{inst.stop();activity.reconcile({dir,bootAt:clock,now:clock});inst=runner.create(deps)}}
}

test('real stage consumer freezes actor and quoted sources through saved draft, restart, reread, revision and close',async()=>{
 const w=productionWorld();await w.run();const first=w.cur(),saved=first.workPlan.grounding,loaded=provenance.read(saved.evidence,{roleId:'r',workspace:w.dir})
 assert.ok(loaded.ok);assert.equal(w.sourceCalls(),1);assert.equal(loaded.bundle.actorEvidence.length,2)
 assert.equal(loaded.bundle.quotedMaterials.find(s=>s.sourceId==='history:original').sourceAt,now-30000)
 assert.ok(loaded.bundle.quotedMaterials.some(s=>s.kind==='character-work'))
 assert.ok(!loaded.bundle.actorEvidence.some(s=>s.content.includes('雨滴')))
 w.supplied.sources[0].content='新故事：我已经写了三千字。'
 for(let i=0;i<5&&w.cur().status!=='done';i++){w.restart();w.due();await w.run()}
 assert.equal(w.cur().status,'done');assert.equal(w.cur().activityId,first.activityId)
 assert.equal(w.cur().workPlan.grounding.evidence,saved.evidence);assert.equal(w.sourceCalls(),1)
 for(const request of w.requests){
  if(request.messages[0].content.startsWith('核对数字手记'))assert.deepEqual(JSON.parse(request.messages[1].content).sources.map(s=>s.content),[...loaded.bundle.actorEvidence,...loaded.bundle.quotedMaterials].map(s=>s.content))
  else assert.ok(request.messages[1].content.includes(loaded.bundle.bundleSha256))
  assert.ok(!request.messages[1].content.includes('新故事'))
 }
 assert.equal(w.cur().workPlan.phases.length,4)
})

test('stage rejects metadata tampering even when an external actor recomputes the old outer string hash',async()=>{
 const w=productionWorld();await w.run();const file=path.join(w.dir,'pc/activity/current.json'),state=JSON.parse(fs.readFileSync(file,'utf8'))
 const b=JSON.parse(state.workPlan.grounding.evidence);b.quotedMaterials[0].domain='physical-observation'
 state.workPlan.grounding.evidence=JSON.stringify(b);state.workPlan.grounding.sha256=crypto.createHash('sha256').update(state.workPlan.grounding.evidence).digest('hex');fs.writeFileSync(file,JSON.stringify(state))
 const calls=w.requests.length;w.restart();w.due();await w.run()
 assert.equal(w.cur().pauseWhy,'grounding-snapshot-invalid');assert.equal(w.requests.length,calls);assert.equal(w.cur().workPlan.phases.length,1)
})

test('unfinished draft continuation uses the first snapshot instead of current shared sources or its new notebook prose',async()=>{
 const w=productionWorld({target:1000});await w.run();const first=w.cur(),saved=first.workPlan.grounding,original=provenance.read(saved.evidence).bundle
 assert.equal(first.workPlan.phases.length,0)
 w.supplied.sources[0].content='后来才出现的新来源。'
 w.draft('我仍想把这个选择慢慢理清，接下来的段落先留出继续思考的余地。'.repeat(6))
 w.restart();w.due();await w.run()
 assert.equal(w.cur().activityId,first.activityId);assert.equal(w.cur().workPlan.chunks.length,2)
 assert.equal(w.cur().workPlan.grounding.evidence,saved.evidence);assert.equal(w.sourceCalls(),1)
 assert.ok(w.requests[1].messages[1].content.includes(original.bundleSha256))
 assert.ok(!w.requests[1].messages[1].content.includes('后来才出现'))
 assert.ok(!provenance.read(w.cur().workPlan.grounding.evidence).bundle.quotedMaterials.some(s=>s.content.includes('我决定先把这个念头')))
})

test('legacy saved evidence survives as quotes only and is not replaced with fresh shared material on restore',async()=>{
 const w=productionWorld();await w.run();const file=path.join(w.dir,'pc/activity/current.json'),state=JSON.parse(fs.readFileSync(file,'utf8'))
 const legacy='用户故事里写着：窗外雨滴打湿纸页。'
 state.workPlan.grounding.evidence=legacy;state.workPlan.grounding.sha256=crypto.createHash('sha256').update(legacy).digest('hex');fs.writeFileSync(file,JSON.stringify(state))
 w.supplied.sources[0].content='恢复之后才来的新观察。'
 w.restart();w.due();await w.run()
 const prompt=w.requests.at(-1).messages[1].content
 const sourceInput=JSON.parse(prompt)
 assert.ok(sourceInput.sources.some(s=>s.content===legacy&&s.subject==='unknown'&&s.domain==='reported'))
 assert.ok(sourceInput.sources.every(s=>s.lane==='quoted'),'legacy material gains no actor observation')
 assert.ok(!prompt.includes('恢复之后才来的'));assert.equal(w.sourceCalls(),1)
 assert.equal(w.cur().workPlan.grounding.evidence,legacy,'legacy snapshot bytes are preserved, not silently rewritten as new evidence')
})
