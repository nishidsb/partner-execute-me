'use strict'
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path')
const projects=require('../src/main/companion/projects'),materials=require('../src/main/companion/projectMaterials'),decisions=require('../src/main/companion/projectDecisions'),runner=require('../src/main/companion/stageRunner'),write=require('../src/main/companion/projectWrite'),activity=require('../src/main/companion/activity')
function world(t,{type='organize',selection='reselect'}={}){
 const ws=fs.mkdtempSync(path.join(os.tmpdir(),'ryza-reselection-')),space=path.join(ws,'own');fs.mkdirSync(path.join(space,'refs'),{recursive:true})
 const source=path.join(space,'refs/alpha.md'),other=path.join(space,'beta.txt'),original='SOURCE_ALPHA：旧版本依据旧主题进行归类。';fs.writeFileSync(source,original);fs.writeFileSync(other,'SOURCE_BETA：稳定的另一份材料，仍需结合主题判断。')
 let clock=1796097600000,role='reselect-role',replyMode=selection,externalChange=null,holdResponse=false;const state=projects.load(ws);state.active=projects.newProject('同题重新看材料',clock,type);state.active.stageIdx=2
 const outRel=write.fileRelOf(state.active),previousBody='# 原先归类\n\n旧材料下形成的清单。\n';fs.mkdirSync(path.dirname(path.join(space,outRel)),{recursive:true});fs.writeFileSync(path.join(space,outRel),previousBody)
 const scope={project:state.active,roleId:role,workspace:ws,space},captured=materials.capture({...scope,exclude:outRel,now:clock});assert.equal(captured.ok,true);state.active.materialSnapshot=captured.snapshot;state.active.materialOutputId='old-output-00000000-0000-4000-8000-000000000000';state.active.artifacts=[{path:outRel,kind:'stage',at:clock}]
 const previousDecision={version:1,inputSha256:captured.snapshot.inputSha256,type,stage:'draft',items:captured.snapshot.sources.map(s=>({sourceId:s.id,quote:s.text.slice(0,35),reason:'旧材料提供了当时的分组依据。',category:'旧候选',action:type==='organize'?'group':type==='collection'?'keep':'use'})),comparisons:[],status:'continue'};state.active.materialDecision=previousDecision;state.active.materialDecisionHistory=[{stage:'draft',decision:previousDecision}];projects.save(ws,state)
 const pj=projects.create({wsDir:()=>ws,now:()=>clock,verifyArtifact:(sp,rel)=>{const f=path.resolve(sp,rel),r=path.relative(path.resolve(sp),f);return !path.isAbsolute(r)&&r!=='..'&&!r.startsWith('..'+path.sep)&&fs.existsSync(f)&&fs.statSync(f).size>0}})
 const requests=[],posts=[],logs=[],deltas=[];const stage= {start(){},done(){},scene(){},thinking(){},fileView(){},appendText:s=>deltas.push(String(s)),line(){}}
 function response(args){
  if(args.messages[1].content.includes('【同题重新选材】')){
   const lines=args.messages[1].content.split('\n'),metadata=JSON.parse(lines.find(s=>s.startsWith('{"version":1,"action":"reselect"'))),current=JSON.parse(lines.find(s=>s.startsWith('CURRENT_MATERIALS=')).slice('CURRENT_MATERIALS='.length))
   if(replyMode==='hold')return JSON.stringify({...metadata,action:'stay-paused',reason:'新出现的材料尚不能解决这次问题。',sources:[]})
   if(replyMode==='unknown')return JSON.stringify({...metadata,action:'reselect',sources:[{sourceId:'file-unknown',quote:'虚构摘录。',reason:'据此换用新来源。'}]})
   const selected=current.sources.map(s=>({sourceId:s.sourceId,quote:s.quotedText.slice(0,42),reason:'这份当前摘录直接支持继续研究同一主题。'}))
   if(replyMode==='duplicate'&&selected.length)selected.push({...selected[0]})
   if(replyMode==='wrong-stage')metadata.stage=metadata.stage==='close'?'draft':'close'
   const reply=JSON.stringify({...metadata,action:'reselect',reason:'原材料内容已经更新，改用目前读到的同题依据。',sources:selected})
   if(externalChange==='after-response')fs.appendFileSync(source,'\n生成返回后又发生改变。')
   if(externalChange==='artifact-after-response')fs.appendFileSync(path.join(space,outRel),'\n等待期间产物被外部修改。')
   if(externalChange==='role-switch')role='other-role'
   return reply
  }
  const snapshot=JSON.parse(args.messages[1].content.split('\n').find(s=>s.startsWith('{"inputSha256"'))),meta=JSON.parse(args.messages[1].content.split('\n').findLast(s=>s.startsWith('{"version":1,"inputSha256"')))
  return JSON.stringify({...meta,items:snapshot.sources.map(s=>({sourceId:s.sourceId,quote:s.quotedText.slice(0,42),reason:'当前摘录支持这项候选判断。',category:'当前材料',action:type==='organize'?'group':type==='collection'?'keep':'use'})),comparisons:[],status:'continue'})
 }
 const instance=runner.create({cfgGet:()=>({stageOn:true,stageVoiceOn:false}),stage,log:s=>logs.push(String(s)),llm:{chatStreamWriting:async args=>{requests.push(args);if(externalChange==='before-admission-source'){fs.appendFileSync(source,'\n准入前发生变化。');externalChange=null}else if(externalChange==='before-admission-role'){role='other-role';externalChange=null}const gate=args.runtimeAdmission?.()||{ok:true};if(!gate.ok)return{content:'',reason:gate.why};posts.push(args);if(holdResponse)await new Promise((resolve,reject)=>args.signal.addEventListener('abort',()=>reject(Error('aborted')),{once:true}));return{content:response(args),localTask:{stopConfirmed:true,finishReason:'stop'}}},chatOnce:async()=>''},wsDir:()=>ws,spaceDir:()=>space,projects:()=>pj,roleId:()=>role,now:()=>clock,sleep:async()=>{},pickScene:()=> 'write',wasInterrupted:()=>false,userBusy:()=>false,sharedBlock:()=>'',say:async()=>null,activity,spark:{claim:()=>({ok:true}),release(){},readGates:()=>({})}})
 fs.appendFileSync(source,'\nSOURCE_ALPHA_UPDATED：新的主题依据要求重新比较。');
 t.after(()=>fs.rmSync(ws,{recursive:true,force:true}));return{ws,space,source,other,original,previousBody,oldSnapshot:captured.snapshot,oldPath:path.join(space,outRel),oldRel:outRel,oldDecision:previousDecision,pj,instance,requests,posts,logs,deltas,run:()=>instance.runSession(),setReply:m=>{replyMode=m},changeOnReply:m=>{externalChange=m},setRole:r=>{role=r},hold:()=>{holdResponse=true},advance:()=>{clock+=3600000}}
}
for(const type of ['research','organize','collection'])test(type+' same-topic reselection explicitly binds changed evidence while preserving prior snapshot, decisions, and output',async t=>{
 const w=world(t,{type});await w.run();assert.equal(w.posts.length,1);const p=w.pj.active();assert.equal(p.type,type);assert.equal(p.title,w.oldSnapshot.title);assert.equal(p.stageIdx,1);assert.notEqual(p.materialSnapshot.inputSha256,w.oldSnapshot.inputSha256);assert.equal(p.materialOutputId,w.pj.active().materialOutputId);assert.match(p.materialOutputId,/^[a-f0-9-]{36}$/i);assert.equal(p.materialHistory.length,1);assert.equal(p.materialHistory[0].snapshot.inputSha256,w.oldSnapshot.inputSha256);assert.deepEqual(p.materialHistory[0].decisionHistory[0].decision,w.oldDecision);assert.equal(p.materialHistory[0].artifact.path,w.oldRel);assert.equal(p.materialHistory[0].artifact.sha256,require('node:crypto').createHash('sha256').update(w.previousBody).digest('hex'));assert.deepEqual(fs.readFileSync(w.oldPath),Buffer.from(w.previousBody));assert.deepEqual(p.artifacts,[]);assert.deepEqual(p.materialDecisionHistory,[]);assert.equal(w.deltas.length,1);assert.match(w.deltas[0],/重新选材/);assert.ok(!w.deltas[0].includes('file-'));assert.equal(p.materialSnapshot.sources.length,2);assert.equal(p.materialSnapshot.sourceSelection.selectedSourceIds.length,2)
})
test('a deliberate stay-paused response changes no source binding, artifact, or project revision',async t=>{
 const w=world(t,{selection:'hold'}),before=projects.load(w.ws),artifact=fs.readFileSync(w.oldPath);await w.run();const after=projects.load(w.ws);assert.equal(w.posts.length,1);assert.deepEqual(after,before);assert.deepEqual(fs.readFileSync(w.oldPath),artifact);assert.equal(w.deltas.length,0);assert.equal(activity.current(w.ws).status,'paused')
})
for(const response of ['unknown','duplicate','wrong-stage'])test('invalid reselection '+response+' cannot replace old binding or expose model output',async t=>{
 const w=world(t,{selection:response}),before=projects.load(w.ws),artifact=fs.readFileSync(w.oldPath);await w.run();assert.deepEqual(projects.load(w.ws),before);assert.deepEqual(fs.readFileSync(w.oldPath),artifact);assert.equal(w.deltas.length,0);assert.equal(activity.current(w.ws).status,'paused')
})
test('source drift after the reselection response refuses new binding and leaves old evidence intact',async t=>{
 const w=world(t);w.changeOnReply('after-response');const before=projects.load(w.ws),artifact=fs.readFileSync(w.oldPath);await w.run();assert.deepEqual(projects.load(w.ws),before);assert.deepEqual(fs.readFileSync(w.oldPath),artifact);assert.equal(w.deltas.length,0);assert.ok(w.logs.some(x=>String(x).includes('project-materials-stale')))
})
test('old output drift during reselection prevents the new binding from being committed',async t=>{
 const w=world(t);w.changeOnReply('artifact-after-response');const before=projects.load(w.ws),artifact=fs.readFileSync(w.oldPath);await w.run();assert.deepEqual(projects.load(w.ws),before);assert.notDeepEqual(fs.readFileSync(w.oldPath),artifact);assert.equal(w.deltas.length,0);assert.ok(w.logs.some(x=>String(x).includes('project-material-artifact-conflict')))
})
test('a role switch at the provider admission boundary prevents a reselection POST',async t=>{
 const w=world(t);w.changeOnReply('before-admission-role');await w.run();assert.equal(w.posts.length,0);assert.deepEqual(w.pj.active().materialSnapshot,w.oldSnapshot);assert.deepEqual(fs.readFileSync(w.oldPath),Buffer.from(w.previousBody));assert.equal(w.deltas.length,0)
})
test('source drift before provider admission prevents a reselection POST',async t=>{
 const w=world(t),before=projects.load(w.ws),artifact=fs.readFileSync(w.oldPath);w.changeOnReply('before-admission-source');await w.run();assert.equal(w.posts.length,0);assert.deepEqual(projects.load(w.ws),before);assert.deepEqual(fs.readFileSync(w.oldPath),artifact);assert.equal(w.deltas.length,0)
})
test('scope loss while the reselection model is waiting aborts the request without rebinding',async t=>{
 const w=world(t),before=projects.load(w.ws),artifact=fs.readFileSync(w.oldPath);w.hold();const run=w.run();setTimeout(()=>w.setRole('other-role'),50);await run;assert.equal(w.posts.length,1);assert.deepEqual(projects.load(w.ws),before);assert.deepEqual(fs.readFileSync(w.oldPath),artifact);assert.equal(w.deltas.length,0);assert.equal(activity.current(w.ws).status,'paused')
})
test('project ledger save failure does not switch bindings or change the old artifact',async t=>{
 const w=world(t),before=projects.load(w.ws),artifact=fs.readFileSync(w.oldPath),rename=fs.renameSync;fs.renameSync=function(from,to,...rest){if(to===path.join(w.ws,'projects.json'))throw Object.assign(new Error('isolated project ledger full'),{code:'ENOSPC'});return rename.call(this,from,to,...rest)};try{await w.run()}finally{fs.renameSync=rename}assert.deepEqual(projects.load(w.ws),before);assert.deepEqual(fs.readFileSync(w.oldPath),artifact);assert.equal(w.deltas.length,0);assert.ok(w.logs.some(x=>String(x).includes('project-reselection-save-failed')))
})
test('a successful rebind survives reload and subsequent draft uses a distinct output path',async t=>{
 const w=world(t);await w.run();const rebound=w.pj.active(),newPath=path.join(w.space,write.fileRelOf(rebound));assert.notEqual(newPath,w.oldPath);assert.ok(!fs.existsSync(newPath));assert.ok(fs.existsSync(w.oldPath));w.pj.reset();w.advance();await w.run();const after=w.pj.active();assert.equal(after.stageIdx,2);assert.equal(after.materialSnapshot.inputSha256,rebound.materialSnapshot.inputSha256);assert.equal(after.materialDecisionHistory.length,1);assert.ok(fs.existsSync(newPath));assert.deepEqual(fs.readFileSync(w.oldPath),Buffer.from(w.previousBody))
})
test('the material history cap refuses another rebind without discarding retained revisions',async t=>{
 const w=world(t),state=projects.load(w.ws);state.active.materialHistory=Array.from({length:16},(_,i)=>({version:1,kind:'retained-fixture',index:i}));projects.save(w.ws,state);w.pj.reset();const before=projects.load(w.ws),artifact=fs.readFileSync(w.oldPath);await w.run();assert.deepEqual(projects.load(w.ws),before);assert.deepEqual(fs.readFileSync(w.oldPath),artifact);assert.equal(w.deltas.length,0);assert.ok(w.logs.some(x=>String(x).includes('project-material-history-full')))
})
test('same-project reselections preserve a bounded full source and artifact history without overwriting an older revision',async t=>{
 const w=world(t);await w.run();w.pj.reset();w.advance();await w.run();const first=w.pj.active(),firstNewPath=path.join(w.space,write.fileRelOf(first));assert.ok(fs.existsSync(firstNewPath));w.pj.reset();w.advance();fs.appendFileSync(w.source,'\n第三次来源变化。');await w.run();const second=w.pj.active();assert.deepEqual(second.materialSnapshot.sources.map(s=>s.path).sort(),['beta.txt','refs/alpha.md']);assert.equal(second.materialHistory.length,2);assert.equal(second.materialHistory[0].snapshot.inputSha256,w.oldSnapshot.inputSha256);assert.equal(second.materialHistory[1].snapshot.inputSha256,first.materialSnapshot.inputSha256);assert.deepEqual(fs.readFileSync(w.oldPath),Buffer.from(w.previousBody));assert.ok(fs.existsSync(firstNewPath));assert.notEqual(write.fileRelOf(second),path.relative(w.space,w.oldPath))
})
test('a frozen planning input can be reselected before a first artifact exists',async t=>{
 const w=world(t),state=projects.load(w.ws);state.active.stageIdx=0;state.active.artifacts=[];delete state.active.materialDecision;state.active.materialDecisionHistory=[];fs.unlinkSync(w.oldPath);projects.save(w.ws,state);w.pj.reset();await w.run();const p=w.pj.active();assert.equal(p.stageIdx,1);assert.equal(p.materialHistory.length,1);assert.equal(p.materialHistory[0].artifact.exists,false);assert.notEqual(p.materialSnapshot.inputSha256,w.oldSnapshot.inputSha256);assert.equal(w.deltas.length,1)
})
test('rename success with one failed ledger confirmation is exactly verified before publishing the new binding',async t=>{
 const w=world(t),rename=fs.renameSync,read=fs.readFileSync,ledger=path.join(w.ws,'projects.json');let committed=false,failed=false
 fs.renameSync=function(from,to,...rest){const result=rename.call(this,from,to,...rest);if(to===ledger)committed=true;return result}
 fs.readFileSync=function(file,...rest){if(committed&&!failed&&file===ledger){failed=true;throw Object.assign(Error('one failed post-rename confirmation'),{code:'EIO'})}return read.call(this,file,...rest)}
 try{await w.run()}finally{fs.renameSync=rename;fs.readFileSync=read}
 assert.equal(failed,true);assert.equal(w.posts.length,1);assert.equal(w.pj.active().stageIdx,1);assert.equal(w.pj.active().materialHistory.length,1);assert.deepEqual(w.pj.active(),projects.load(w.ws).active);assert.equal(w.deltas.length,1);w.advance();await w.run();assert.equal(w.posts.length,2);assert.ok(!w.posts[1].messages[1].content.includes('【同题重新选材】'));assert.deepEqual(fs.readFileSync(w.oldPath),Buffer.from(w.previousBody))
})
