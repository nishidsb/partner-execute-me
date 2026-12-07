'use strict'
// Real autonomy/runSpace/space_read -> projects persistence, with synthetic roles
// and an in-process LLM fixture. No provider or formal application is contacted.
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),os=require('node:os')
const projects=require('../src/main/companion/projects'),materials=require('../src/main/companion/projectMaterials'),decisions=require('../src/main/companion/projectDecisions'),write=require('../src/main/companion/projectWrite'),autonomy=require('../src/main/companion/autonomy'),activity=require('../src/main/companion/activity'),returns=require('../src/main/companion/activityReturn')
const TYPES=['research','organize','collection']
function world(t,{type='research',stage=2,bound=true,twoSources=false}={}){
 const ws=fs.mkdtempSync(path.join(os.tmpdir(),'ryza-project-authority-')),space=path.join(ws,'owned'),now=1796097600000,roleId='synthetic-authority-'+type,events=[],deliveries=[],said=[]
 fs.mkdirSync(space);const source=path.join(space,'source.md');fs.writeFileSync(source,'合成材料原文：甲方案更看重可检索性，乙方案更看重保留原貌。')
 if(twoSources)fs.writeFileSync(path.join(space,'second.txt'),'合成材料乙：按时间归档能保留顺序，但主题检索需要额外索引。')
 const state=projects.load(ws);state.active=projects.newProject('比较记录的归置方式',now,type);state.active.stageIdx=stage
 const rel=write.fileRelOf(state.active),artifact=path.join(space,rel);fs.mkdirSync(path.dirname(artifact),{recursive:true});if(stage>1)fs.writeFileSync(artifact,'# 先前产物\n\n仍未完成比较、复核或最终选择。\n');state.active.artifacts=stage>1?[{path:rel,kind:'stage',at:now}]:[]
 if(bound){const captured=materials.capture({project:state.active,roleId,workspace:ws,space,exclude:rel,now});assert.equal(captured.ok,true);state.active.materialSnapshot=captured.snapshot}
 projects.save(ws,state)
 const pj=projects.create({wsDir:()=>ws,now:()=>now,verifyArtifact:(base,relative)=>{const abs=path.resolve(base,relative),r=path.relative(base,abs);return !!r&&!r.startsWith('..')&&!path.isAbsolute(r)&&fs.existsSync(abs)&&fs.statSync(abs).size>0},onEvent:(event,title)=>events.push({event,title}),onDeliver:finished=>deliveries.push(finished)})
 const opts=(extra={})=>({spaceDir:space,roleId,projectId:pj.active()?.id,revision:pj.active()?.revision,stage:write.stageOf(pj.active()),...extra})
 const decide=(stage,status='continue')=>{const p=pj.active(),s=p.materialSnapshot;return{version:1,inputSha256:s.inputSha256,type:p.type,stage,items:s.sources.map((x,i)=>({sourceId:x.id,quote:x.text,reason:'保留两种归置标准的差异，结论仍限本次材料。',category:i?'顺序依据':'检索依据',action:type==='collection'&&i?'reject':{research:'use',organize:'group',collection:'keep'}[type]})),comparisons:type==='research'&&s.sources.length>1?[{leftId:s.sources[0].id,rightId:s.sources[1].id,leftQuote:s.sources[0].text,rightQuote:s.sources[1].text,reason:'按主题与按时间的取舍不同，不能据此说其中之一普遍更好。'}]:[],status}}
 t.after(()=>fs.rmSync(ws,{recursive:true,force:true}));return{ws,space,source,artifact,rel,now,roleId,pj,events,deliveries,said,opts,decide}
}
async function generic(w,line,{during,role}={}){
 const llmPath=require.resolve('../src/main/companion/llm'),prior=require.cache[llmPath];let requests=0
 require.cache[llmPath]={id:llmPath,filename:llmPath,loaded:true,exports:{chatStream:async({toolExec})=>{requests++;await toolExec('space_read',{path:'source.md'});during?.();return{content:line}},chatOnce:async()=>'',listModels:async()=>[]}}
 const instance=autonomy.create({cfgGet:()=>({autonomyOn:true,autonomyLevel:2,autonomyDir:w.space,autonomyOffPeakOn:false}),wsDir:()=>w.ws,roleId:()=>role?.()||w.roleId,projects:w.pj,now:()=>w.now,rand:()=>0,idleSec:()=>9999,busy:()=>false,gameOn:()=>false,pool:()=>({}),llmCfg:()=>({model:'fixture'}),sleep:async()=>{},onDone:(_r,s)=>w.said.push(s)})
 try{return{result:await instance.tick({force:true}),requests}}finally{instance.stop();if(prior)require.cache[llmPath]=prior;else delete require.cache[llmPath]}
}
for(const type of TYPES)test(type+' generic material read cannot finish the project or emit completion/delivery',async t=>{
 const w=world(t,{type}),before=fs.readFileSync(path.join(w.ws,'projects.json')),source=fs.readFileSync(w.source),artifact=fs.readFileSync(w.artifact)
 const {result,requests}=await generic(w,'已经全部比较、归类并收尾。\n【状态】完成')
 assert.equal(result.ok,true,'ordinary reading remains available');assert.equal(requests,1);assert.deepEqual(fs.readFileSync(path.join(w.ws,'projects.json')),before,'no unverified project mutation');assert.deepEqual(w.events,[]);assert.deepEqual(w.deliveries,[]);assert.deepEqual(fs.readFileSync(w.source),source);assert.deepEqual(fs.readFileSync(w.artifact),artifact)
 const act=activity.current(w.ws);assert.equal(act.status,'done');assert.equal(act.depth,'skimmed');assert.ok(returns.raise(act,{now:w.now}),'the actual reading activity may return');assert.doesNotMatch(w.said.join(' '),/全部比较、归类并收尾/,'unverified project completion must not become delivered speech');assert.doesNotMatch(act.result?.text||'',/全部比较、归类并收尾/)
})
test('a generic reread is valid activity without advancing a bound research decision',async t=>{
 const w=world(t),before=fs.readFileSync(path.join(w.ws,'projects.json'));const {result}=await generic(w,'只重读了这段原文，项目判断仍待复核。');assert.equal(result.ok,true);assert.deepEqual(fs.readFileSync(path.join(w.ws,'projects.json')),before);assert.equal(activity.current(w.ws).depth,'skimmed')
})
for(const type of TYPES)test(type+' authority rejects omitted decisions even with a valid prior artifact',t=>{
 const w=world(t,{type}),before=fs.readFileSync(path.join(w.ws,'projects.json'));const r=w.pj.record('读过了。',null,w.opts());assert.ok(r.blocked);assert.deepEqual(fs.readFileSync(path.join(w.ws,'projects.json')),before)
})
for(const type of TYPES)test(type+' unbound legacy project cannot complete by a generic summary',t=>{
 const w=world(t,{type,bound:false,stage:0}),before=fs.readFileSync(path.join(w.ws,'projects.json'));const r=w.pj.record('都完成了。',projects.parseClose('都完成了。【状态】完成'),{spaceDir:w.space});assert.ok(r.blocked);assert.deepEqual(fs.readFileSync(path.join(w.ws,'projects.json')),before);assert.deepEqual(w.events,[])
})
for(const type of TYPES)test(type+' authority checks actual stage instead of trusting the supplied decision stage',t=>{
 const w=world(t,{type}),before=fs.readFileSync(path.join(w.ws,'projects.json')),admitted=w.pj.prepareStage(w.opts());assert.equal(admitted.ok,true);const d=w.decide('close','finished');const r=w.pj.record('完成。',projects.parseClose('完成。【状态】完成'),w.opts({materialDecision:d,stageAdmission:admitted.token}));assert.match(r.blocked,/binding/);assert.deepEqual(fs.readFileSync(path.join(w.ws,'projects.json')),before)
})
test('authority refuses close status conflicting with the verified decision',t=>{
 const w=world(t,{stage:4}),d=w.decide('close','continue');fs.writeFileSync(w.artifact,'# '+w.pj.active().title+'\n\n'+decisions.render(d,w.pj.active().materialSnapshot).trim()+'\n');const admitted=w.pj.prepareStage(w.opts()),before=fs.readFileSync(path.join(w.ws,'projects.json'));const r=w.pj.record('完成。',projects.parseClose('完成。【状态】完成'),w.opts({materialDecision:d,stageAdmission:admitted.token}));assert.match(r.blocked,/status/);assert.deepEqual(fs.readFileSync(path.join(w.ws,'projects.json')),before)
})
test('authority refuses a correct close decision over unrelated prior artifact bytes',t=>{
 const w=world(t,{stage:4}),before=fs.readFileSync(path.join(w.ws,'projects.json')),admitted=w.pj.prepareStage(w.opts());const r=w.pj.record('完成。',projects.parseClose('完成。【状态】完成'),w.opts({materialDecision:w.decide('close','finished'),stageAdmission:admitted.token}));assert.match(r.blocked,/uncommitted/);assert.deepEqual(fs.readFileSync(path.join(w.ws,'projects.json')),before);assert.deepEqual(w.deliveries,[])
})
for(const control of ['搁置','继续','放弃','改向：另一个问题'])test('explicit '+control+' remains available without pretending another work stage happened',t=>{
 const w=world(t),before=w.pj.active();fs.appendFileSync(w.source,'来源此时已变，仍应允许明确控制。');const text='明确改变当前安排。【状态】'+control,r=w.pj.record(text,null,w.opts({activityOnly:true}));assert.equal(r.blocked,'');const after=projects.load(w.ws),p=after.active||after.done[0];assert.equal(p.notes?.length??before.notes.length,before.notes.length,'control is not work');if(control.startsWith('改向')){assert.equal(p.stageIdx,0);assert.equal(p.materialSnapshot,undefined);assert.equal(p.materialHistory.length,1)}else if(control==='放弃'){assert.equal(p.outcome,'abandoned')}else{assert.equal(p.stageIdx,before.stageIdx);assert.equal(p.noteIdx,before.noteIdx)}assert.deepEqual(w.deliveries,[])
})
test('material-free explicit planning is allowed only at the actual plan stage',t=>{
 const w=world(t,{stage:0,bound:false}),admitted=w.pj.prepareStage(w.opts());assert.equal(admitted.ok,true);const r=w.pj.record('先提出比较标准，等实际材料。',null,w.opts({stageAdmission:admitted.token}));assert.equal(r.blocked,'');assert.equal(w.pj.active().stageIdx,1);const before=fs.readFileSync(path.join(w.ws,'projects.json'));const again=w.pj.record('再规划一次。',null,w.opts({stage:'plan',stageAdmission:admitted.token}));assert.ok(again.blocked);assert.deepEqual(fs.readFileSync(path.join(w.ws,'projects.json')),before)
})
for(const changed of [{roleId:'other-role'},{projectId:'other-project'},{revision:999}])test('explicit controls refuse mismatched scope '+JSON.stringify(changed),t=>{
 const w=world(t),before=fs.readFileSync(path.join(w.ws,'projects.json'));const r=w.pj.record('先搁置。【状态】搁置',null,w.opts(changed));assert.ok(r.blocked);assert.deepEqual(fs.readFileSync(path.join(w.ws,'projects.json')),before);assert.deepEqual(w.events,[])
})
test('a project revision changed during generic activity is never overwritten by its stale summary',async t=>{
 const w=world(t);let fresh;await generic(w,'先放着。【状态】搁置',{during:()=>{const state=projects.load(w.ws);state.active.revision++;state.active.notes.push('另一个合法消费者的新记录');projects.save(w.ws,state);fresh=fs.readFileSync(path.join(w.ws,'projects.json'))}});assert.deepEqual(fs.readFileSync(path.join(w.ws,'projects.json')),fresh);assert.deepEqual(w.events,[])
})
for(const type of TYPES)test(type+' admitted stages produce real different choices, an artifact and authoritative completion',t=>{
 const w=world(t,{type,stage:1,twoSources:true}),source=fs.readFileSync(w.source)
 for(const stage of ['draft','reread','revise','close']){
  const admitted=w.pj.prepareStage(w.opts());assert.equal(admitted.ok,true);assert.equal(admitted.stage,stage)
  const d=w.decide(stage,stage==='close'?'finished':'continue'),writes=stage==='draft'||stage==='revise'
  if(writes)fs.writeFileSync(w.artifact,'# '+w.pj.active().title+'\n\n'+decisions.render(d,w.pj.active().materialSnapshot).trim()+'\n')
  const result=w.pj.record('完成本次已核验动作。',{clean:'完成本次已核验动作。',status:stage==='close'?'完成':'',artifacts:writes?[w.rel]:[]},w.opts({materialDecision:d,stageAdmission:admitted.token}))
  assert.equal(result.blocked,'',stage);if(stage==='close'){assert.ok(result.finished?.completionRevision);const e=projects.completionEvidence(result.finished);assert.equal(projects.validCompletion({goal:{projectId:e.projectId},roleId:w.roleId,workspace:w.ws},e),true)}
 }
 const done=projects.load(w.ws).done[0];assert.equal(done.materialDecision.type,type);assert.deepEqual(done.materialDecisionHistory.map(h=>h.stage),['draft','reread','revise','close']);assert.deepEqual(fs.readFileSync(w.source),source);assert.equal(w.events.length,1);assert.equal(w.deliveries.length,1)
 if(type==='research')assert.equal(done.materialDecision.comparisons.length,1);if(type==='organize')assert.equal(new Set(done.materialDecision.items.map(i=>i.category)).size,2);if(type==='collection')assert.deepEqual(new Set(done.materialDecision.items.map(i=>i.action)),new Set(['keep','reject']))
})
test('a source changed after admission blocks adoption without any project mutation',t=>{
 const w=world(t),admitted=w.pj.prepareStage(w.opts()),decision=w.decide('reread'),before=fs.readFileSync(path.join(w.ws,'projects.json'));fs.appendFileSync(w.source,'新字节');const r=w.pj.record('比较。',null,w.opts({materialDecision:decision,stageAdmission:admitted.token}));assert.match(r.blocked,/stale/);assert.deepEqual(fs.readFileSync(path.join(w.ws,'projects.json')),before)
})
test('a same-revision external ledger edit cannot be overwritten by an explicit control',t=>{
 const w=world(t);w.pj.active();const state=projects.load(w.ws);state.active.notes.push('外部同版本的新内容');projects.save(w.ws,state);const before=fs.readFileSync(path.join(w.ws,'projects.json')),r=w.pj.record('先放着。【状态】搁置',null,w.opts());assert.match(r.blocked,/conflict/);assert.deepEqual(fs.readFileSync(path.join(w.ws,'projects.json')),before)
})
test('the real generic caller preserves explicit pause without increasing its project stage',async t=>{
 const w=world(t),before=w.pj.active();await generic(w,'想先放一放。【状态】搁置');const after=projects.load(w.ws).active;assert.equal(after.status,'paused');assert.equal(after.stageIdx,before.stageIdx);assert.equal(after.notes.length,before.notes.length);assert.equal(w.events[0]?.event,'搁置');assert.deepEqual(w.deliveries,[])
})
test('a role switch during generic reading cannot apply its explicit lifecycle choice',async t=>{
 const w=world(t),before=fs.readFileSync(path.join(w.ws,'projects.json'));let role=w.roleId;await generic(w,'先放着。【状态】搁置',{during:()=>{role='another-role'},role:()=>role});assert.deepEqual(fs.readFileSync(path.join(w.ws,'projects.json')),before);assert.deepEqual(w.events,[])
})
test('successful rename with a failed immediate confirmation adopts only exact independently read-back state',t=>{
 const w=world(t,{stage:1}),admitted=w.pj.prepareStage(w.opts()),d=w.decide('draft'),file=path.join(w.ws,'projects.json'),rename=fs.renameSync,read=fs.readFileSync;let fail=false
 fs.writeFileSync(w.artifact,'# '+w.pj.active().title+'\n\n'+decisions.render(d,w.pj.active().materialSnapshot).trim()+'\n')
 fs.renameSync=function(from,to,...rest){const r=rename.call(this,from,to,...rest);if(to===file)fail=true;return r};fs.readFileSync=function(target,...rest){if(target===file&&fail){fail=false;throw Object.assign(new Error('isolated confirmation failure'),{code:'EACCES'})}return read.call(this,target,...rest)}
 let result;try{result=w.pj.record('已核验起稿。',{clean:'已核验起稿。',status:'',artifacts:[w.rel]},w.opts({materialDecision:d,stageAdmission:admitted.token}))}finally{fs.renameSync=rename;fs.readFileSync=read}
 assert.equal(result.blocked,'');assert.equal(w.pj.active().stageIdx,2);assert.deepEqual(w.pj.active(),projects.load(w.ws).active)
})
test('an actually missing prior artifact is admitted as draft and returns to comparison after saving',t=>{
 const w=world(t,{stage:3});fs.unlinkSync(w.artifact);const admitted=w.pj.prepareStage(w.opts());assert.equal(admitted.ok,true);assert.equal(admitted.stage,'draft');const d=w.decide('draft');fs.writeFileSync(w.artifact,'# '+w.pj.active().title+'\n\n'+decisions.render(d,w.pj.active().materialSnapshot).trim()+'\n');const r=w.pj.record('重建材料稿。',{clean:'重建材料稿。',status:'',artifacts:[w.rel]},w.opts({materialDecision:d,stage:'draft',stageAdmission:admitted.token}));assert.equal(r.blocked,'');assert.equal(write.stageOf(w.pj.active()),'reread')
})
test('stage admission rejects an artifact directory link before reading any bytes through it',t=>{
 const w=world(t),dir=path.dirname(w.artifact),saved=dir+'-saved',outside=path.join(w.ws,'synthetic-outside');fs.mkdirSync(outside);fs.writeFileSync(path.join(outside,path.basename(w.artifact)),'OUTSIDE_SENTINEL');fs.renameSync(dir,saved);fs.symlinkSync(outside,dir,process.platform==='win32'?'junction':'dir')
 const read=fs.readFileSync;let touched=false,result;fs.readFileSync=function(file,...rest){if(path.resolve(String(file))===w.artifact){touched=true;throw Error('artifact link must be rejected before read')}return read.call(this,file,...rest)}
 try{result=w.pj.prepareStage(w.opts())}finally{fs.readFileSync=read}
 assert.equal(result.ok,false);assert.equal(touched,false,'reject path before touching linked bytes')
})
