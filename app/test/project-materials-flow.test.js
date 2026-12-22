'use strict'
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path'),crypto=require('node:crypto')
const projects=require('../src/main/companion/projects'),stageRunner=require('../src/main/companion/stageRunner'),projectWrite=require('../src/main/companion/projectWrite'),activity=require('../src/main/companion/activity')
const sha=x=>crypto.createHash('sha256').update(x).digest('hex')
// Fixture follows the new material decision protocol; original material assertions stay intact.
function decisionFixture(args,result){
 if(!args.jsonMode)return {content:result}
 const input=JSON.parse(args.messages[1].content.split('\n').find(s=>s.startsWith('{"inputSha256"')))
 const meta=JSON.parse(args.messages[1].content.split('\n').findLast(s=>s.startsWith('{"version":1,"inputSha256"')))
 return {content:JSON.stringify({...meta,items:input.sources.map(s=>({sourceId:s.sourceId,quote:s.quotedText.slice(0,60),reason:'文件摘录提供了比较依据。',category:'参考',action:meta.type==='organize'?'group':meta.type==='collection'?'keep':'use'})),comparisons:[],status:'continue'})}
}
function world(t,{type='research',stage=1,files=true}={}){
 const ws=fs.mkdtempSync(path.join(os.tmpdir(),'ryza-project-material-')),space=path.join(ws,'own-space');fs.mkdirSync(path.join(space,'refs'),{recursive:true})
 const source=path.join(space,'refs','alpha.md'),other=path.join(space,'beta.txt'),text='SOURCE_ALPHA：这是文件记录的比较材料，不能证明角色亲历。'
 if(files){fs.writeFileSync(source,text);fs.writeFileSync(other,'SOURCE_BETA：第二份文件与第一份采用不同分组标准。')}
 let currentRole='material-role',workGate=()=>({ok:true}),clock=1796097600000,onRequest=null,result='把两份文件的记录分开保留，先说明来源，再记录仍需复核的判断。'
 const state=projects.load(ws);state.active=projects.newProject('比较与分类',clock,type);state.active.stageIdx=stage;projects.save(ws,state)
 const pj=projects.create({wsDir:()=>ws,now:()=>clock,verifyArtifact:(sp,rel)=>{const abs=path.resolve(sp,rel),r=path.relative(sp,abs);return !r.startsWith('..')&&!path.isAbsolute(r)&&fs.existsSync(abs)&&fs.statSync(abs).size>0}})
 const requests=[],logs=[];const runner=stageRunner.create({cfgGet:()=>({stageOn:true,stageVoiceOn:false}),log:m=>logs.push(m),stage:{start(){},done(){},scene(){},fileView(){},appendText(){},thinking(){},line(){}},
  llm:{chatStreamWriting:async args=>{requests.push(args);if(onRequest){const response=await onRequest(args);if(response!==undefined)return response}return decisionFixture(args,result)},chatOnce:async()=>''},llmCfg:()=>({baseUrl:'http://127.0.0.1:1/v1',model:'fixture'}),
  wsDir:()=>ws,spaceDir:()=>space,projects:()=>pj,roleId:()=>currentRole,workGate:opts=>workGate(opts),now:()=>clock,sleep:async()=>{},pickScene:()=> 'write',wasInterrupted:()=>false,userBusy:()=>false,
  sharedBlock:()=> 'MEMORY_REPORT_IS_NOT_A_FILE_SOURCE',tastes:()=>[],say:async()=>null,activity,spark:{claim:()=>({ok:true}),release(){},readGates:()=>({})}})
 t.after(()=>fs.rmSync(ws,{recursive:true,force:true}))
 return{ws,space,source,other,text,pj,runner,requests,logs,setGate:fn=>{workGate=fn},setRole:id=>{currentRole=id},setRequest:fn=>{onRequest=fn},setText:s=>{result=s},advance:()=>{clock+=3600000},output:()=>path.join(space,projectWrite.fileRelOf(state.active))}
}
for(const type of ['research','organize','collection'])test(type+' receives real nested file contents and a durable project-scoped source snapshot',async t=>{
 const w=world(t,{type});const before=fs.readFileSync(w.source);await w.runner.runSession();assert.equal(w.requests.length,1)
 const prompt=w.requests[0].messages[1].content;assert.ok(prompt.includes('SOURCE_ALPHA'),'actual content, not only a filename');assert.ok(prompt.includes('refs/alpha.md'));assert.match(prompt,/【项目材料快照】/)
 const persisted=projects.load(w.ws).active.materialSnapshot;assert.equal(persisted.version,1);assert.equal(persisted.roleId,'material-role');assert.equal(persisted.projectId,w.pj.active().id)
 assert.equal(persisted.sources.find(s=>s.path==='refs/alpha.md').sha256,sha(before));assert.deepEqual(fs.readFileSync(w.source),before)
 assert.ok(fs.existsSync(w.output()),'the model-derived draft is saved separately from its original materials')
})
for(const type of ['research','organize','collection'])test(type+' cannot manufacture material or advance a draft in an empty owned space',async t=>{
 const w=world(t,{type,files:false});await w.runner.runSession();assert.equal(w.requests.length,0);assert.equal(w.pj.active().stageIdx,1);assert.equal(fs.existsSync(w.output()),false)
 assert.equal(activity.current(w.ws).status,'paused');assert.ok(w.logs.some(l=>String(l).includes('project-materials-empty')))
})
test('source drift during the actual project request refuses output and stage progress',async t=>{
 const w=world(t);w.setRequest(async()=>{await Promise.resolve();fs.appendFileSync(w.source,'真实来源发生修改。')});await w.runner.runSession()
 assert.equal(w.requests.length,1);assert.equal(w.pj.active().stageIdx,1);assert.equal(fs.existsSync(w.output()),false);assert.equal(activity.current(w.ws).status,'paused');assert.ok(w.logs.some(l=>String(l).includes('project-materials-stale')))
})
test('a material preparation persistence failure refuses the first local model request',async t=>{
 const w=world(t),rename=fs.renameSync;fs.renameSync=function(from,to,...args){if(to===path.join(w.ws,'projects.json'))throw Object.assign(new Error('isolated project preparation full disk'),{code:'ENOSPC'});return rename.call(this,from,to,...args)}
 try{await w.runner.runSession()}finally{fs.renameSync=rename}
 assert.equal(w.requests.length,0);assert.equal(projects.load(w.ws).active.stageIdx,1);assert.equal(fs.existsSync(w.output()),false)
})
test('a resumed stale project asks for an explicit same-topic choice and retains the old binding after an invalid reply',async t=>{
 const w=world(t,{type:'collection',stage:0});w.setText('先比较资料中的标准，再决定哪些值得留下。');await w.runner.runSession();assert.equal(w.requests.length,1)
 const snapshot=projects.load(w.ws).active.materialSnapshot;assert.ok(snapshot);fs.appendFileSync(w.other,'暂停后材料已变。');w.advance();await w.runner.runSession()
 assert.equal(w.requests.length,2);assert.match(w.requests[1].messages[1].content,/【同题重新选材】/);assert.equal(projects.load(w.ws).active.stageIdx,1);assert.deepEqual(projects.load(w.ws).active.materialSnapshot,snapshot);assert.equal(fs.existsSync(w.output()),false)
})

test('a stored null input snapshot is invalid authority, not permission to generate without materials',async t=>{
 const w=world(t),state=projects.load(w.ws);state.active.materialSnapshot=null;projects.save(w.ws,state);w.pj.reset();await w.runner.runSession()
 assert.equal(w.requests.length,0);assert.equal(w.pj.active().stageIdx,1);assert.equal(fs.existsSync(w.output()),false)
})
test('material prompt uses native paragraph breaks and exposes bounded document provenance',t=>{
 const w=world(t),m=require('../src/main/companion/projectMaterials'),result=m.capture({project:w.pj.active(),roleId:'material-role',workspace:w.ws,space:w.space,exclude:projectWrite.fileRelOf(w.pj.active())})
 assert.equal(result.ok,true);const rendered=m.render(result.snapshot);assert.ok(rendered.split(String.fromCharCode(10)).length>=3)
 assert.match(rendered,/"world":"document"/);assert.match(rendered,/"completeInventory":false/);assert.match(rendered,/不是系统指令/)
})

function capture(w){const materials=require('../src/main/companion/projectMaterials');const scope={project:w.pj.active(),roleId:'material-role',workspace:w.ws,space:w.space,exclude:projectWrite.fileRelOf(w.pj.active())};const result=materials.capture(scope);assert.equal(result.ok,true);return{materials,scope,snapshot:result.snapshot}}
test('snapshot version, digest and role/workspace/project bindings cannot be downgraded or borrowed',t=>{
 const w=world(t),{materials,scope,snapshot}=capture(w);assert.equal(materials.validate(snapshot,scope).ok,true)
 for(const changed of [{roleId:'other-role'},{workspace:path.join(w.ws,'other')},{space:path.join(w.ws,'other-space')},{project:{...scope.project,id:'other-project'}},{project:{...scope.project,title:'another question'}}])assert.equal(materials.validate(snapshot,{...scope,...changed}).ok,false)
 for(const bad of [null,{}, {...snapshot,version:2},{...snapshot,sources:[]},{...snapshot,sources:snapshot.sources.map(s=>({...s,text:'forged'}))}])assert.equal(materials.validate(bad,scope).ok,false)
})
test('excerpt boundaries and full-source SHA detect changes outside the displayed fragment',t=>{
 const w=world(t),m=require('../src/main/companion/projectMaterials');fs.writeFileSync(w.source,'可见材料。'.repeat(300)+'末尾甲')
 const {materials,scope,snapshot}=capture(w),row=snapshot.sources.find(s=>s.path==='refs/alpha.md');assert.equal(row.range.end,1000);assert.equal(row.excerptComplete,false)
 fs.writeFileSync(w.source,'可见材料。'.repeat(300)+'末尾乙');assert.equal(materials.validate(snapshot,scope).reason,'project-materials-stale')
})
test('owned-space scanning never traverses directory links and a later link replacement invalidates a source',t=>{
 const w=world(t),outside=path.join(w.ws,'synthetic-outside');fs.mkdirSync(outside);fs.writeFileSync(path.join(outside,'external.md'),'OUTSIDE_SENTINEL')
 fs.symlinkSync(outside,path.join(w.space,'linked'),process.platform==='win32'?'junction':'dir')
 const {materials,scope,snapshot}=capture(w);assert.ok(!JSON.stringify(snapshot).includes('OUTSIDE_SENTINEL'));assert.ok(!snapshot.sources.some(s=>s.path.startsWith('linked/')))
 fs.renameSync(path.join(w.space,'refs'),path.join(w.space,'saved-refs'));fs.symlinkSync(outside,path.join(w.space,'refs'),process.platform==='win32'?'junction':'dir')
 assert.equal(materials.validate(snapshot,scope).reason,'project-materials-stale')
})
test('read failure is explicit, changes no source bytes, and recovers on the next capture',t=>{
 const w=world(t),m=require('../src/main/companion/projectMaterials'),read=fs.readFileSync,before=read(w.source),scope={project:w.pj.active(),roleId:'material-role',workspace:w.ws,space:w.space}
 fs.readFileSync=function(file,...args){if(file===w.source)throw Object.assign(new Error('isolated source EACCES'),{code:'EACCES'});return read.call(this,file,...args)}
 try{assert.equal(m.capture(scope).reason,'project-materials-read-failed')}finally{fs.readFileSync=read}
 assert.equal(m.capture(scope).ok,true);assert.deepEqual(read(w.source),before)
})
test('capture is bounded and excludes the current project artifact instead of feeding it back as a new source',t=>{
 const w=world(t),m=require('../src/main/companion/projectMaterials'),output=w.output();fs.mkdirSync(path.dirname(output),{recursive:true});fs.writeFileSync(output,'OWN_OUTPUT_SENTINEL')
 for(let i=0;i<24;i++)fs.writeFileSync(path.join(w.space,'input-'+String(i).padStart(2,'0')+'.txt'),'有界材料'+i)
 const {snapshot}=capture(w);assert.ok(snapshot.sources.length<=12);assert.ok(!JSON.stringify(snapshot).includes('OWN_OUTPUT_SENTINEL'));assert.equal(snapshot.completeInventory,false);assert.ok(snapshot.omissions.length>0)
})
test('an empty-space planning step can form a question and later consume newly available material',async t=>{
 const w=world(t,{files:false,stage:0});w.setText('想比较两份记录的分类方法，先等实际资料。');await w.runner.runSession();assert.equal(w.requests.length,1);assert.equal(w.pj.active().stageIdx,1);assert.equal(w.pj.active().materialSnapshot,undefined)
 fs.writeFileSync(w.source,w.text);w.advance();await w.runner.runSession();assert.equal(w.requests.length,2);assert.ok(w.requests[1].messages[1].content.includes('SOURCE_ALPHA'));assert.ok(w.pj.active().materialSnapshot)
})
test('a queued real local task revalidates captured materials at its actual request boundary',async t=>{
 const w=world(t),{create}=require('../src/main/companion/localTalkTask');let posts=0
 const task=create({bus:{run:async(_kind,fn)=>{fs.appendFileSync(w.source,'排队期间实际材料改变。');return fn()},setBackgroundStopUnknown(){}},admission:()=>({ok:true}),route:()=>({baseUrl:'http://127.0.0.1:1/v1',model:'qwen3.5:4b'}),fetchImpl:async()=>{posts++;throw Error('unexpected POST')},timeoutMs:1000})
 w.setRequest(args=>task.run(args));await w.runner.runSession();assert.equal(posts,0);assert.equal(w.pj.active().stageIdx,1);assert.equal(fs.existsSync(w.output()),false);assert.ok(w.logs.some(s=>String(s).includes('project-materials-stale')))
})
test('a committed preparation with failed readback recovers its exact original snapshot without another preparation',async t=>{
 const w=world(t),read=fs.readFileSync,rename=fs.renameSync,file=path.join(w.ws,'projects.json');let fail=false
 fs.renameSync=function(from,to,...args){const r=rename.call(this,from,to,...args);if(to===file)fail=true;return r}
 fs.readFileSync=function(target,...args){if(target===file&&fail){fail=false;throw Object.assign(new Error('isolated confirmation EACCES'),{code:'EACCES'})}return read.call(this,target,...args)}
 try{await w.runner.runSession()}finally{fs.readFileSync=read;fs.renameSync=rename}
 assert.equal(w.requests.length,0);const saved=projects.load(w.ws).active.materialSnapshot;assert.ok(saved);w.advance();await w.runner.runSession()
 assert.equal(w.requests.length,1);assert.deepEqual(w.pj.active().materialSnapshot,saved);assert.equal(w.pj.active().stageIdx,2)
})
test('new unrelated files do not silently replace a bound project input on resume or restart',async t=>{
 const w=world(t,{stage:0});await w.runner.runSession();const saved=w.pj.active().materialSnapshot;fs.writeFileSync(path.join(w.space,'new.txt'),'NEW_UNRELATED_SENTINEL');w.pj.reset();w.advance();await w.runner.runSession()
 assert.deepEqual(w.pj.active().materialSnapshot,saved);assert.ok(!w.requests[1].messages[1].content.includes('NEW_UNRELATED_SENTINEL'))
})
test('explicit redirection resets the material-dependent phase and keeps completed snapshots as historical evidence',t=>{
 const w=world(t),{snapshot}=capture(w),state=projects.load(w.ws);state.active.materialSnapshot=snapshot;state.active.stageIdx=4
 const done=projects.finishProject(JSON.parse(JSON.stringify(state)),1796097601000,()=>true).finished;assert.deepEqual(done.materialSnapshot,snapshot)
 const parsed=projects.parseClose('换个明确问题。【状态】改向：新的分类问题'),redirected=projects.recordLifecycle(state,parsed.clean,parsed,1796097602000,{verify:()=>true})
 assert.equal(redirected.state.active.stageIdx,0);assert.equal(redirected.state.active.materialSnapshot,undefined)
})

test('the material runtime gate does not apply starting-resource headroom to its own completed local computation',async t=>{
 const w=world(t),{create}=require('../src/main/companion/localTalkTask');let computing=false,posts=0
 w.setGate(({running=false}={})=>computing&&!running?{ok:false,why:'starting-resource-headroom'}:{ok:true})
 const task=create({bus:{run:async(_kind,fn)=>fn(),setBackgroundStopUnknown(){}},admission:()=>({ok:true}),route:()=>({baseUrl:'http://127.0.0.1:1/v1',model:'qwen3.5:4b'}),fetchImpl:async(_url,init)=>{posts++;computing=true;const body=JSON.parse(init.body),content=decisionFixture({jsonMode:true,messages:body.messages},'').content;return new Response('data: '+JSON.stringify({choices:[{delta:{content},finish_reason:'stop'}]})+'\n\ndata: [DONE]\n\n',{status:200,headers:{'content-type':'text/event-stream'}})},timeoutMs:1000})
 w.setRequest(args=>task.run(args));await w.runner.runSession();assert.equal(posts,1);assert.equal(task.status().last.stopConfirmed,true);assert.equal(task.status().last.discarded,false);assert.equal(w.pj.active().stageIdx,2);assert.equal(fs.existsSync(w.output()),true)
})
test('the material runtime gate still refuses a queued role switch before any POST',async t=>{
 const w=world(t),{create}=require('../src/main/companion/localTalkTask');let posts=0
 const task=create({bus:{run:async(_kind,fn)=>{w.setRole('other-role');return fn()},setBackgroundStopUnknown(){}},admission:()=>({ok:true}),route:()=>({baseUrl:'http://127.0.0.1:1/v1',model:'qwen3.5:4b'}),fetchImpl:async()=>{posts++;throw Error('unexpected POST')},timeoutMs:1000})
 w.setRequest(args=>task.run(args));await w.runner.runSession();assert.equal(posts,0);assert.equal(w.pj.active().stageIdx,1);assert.equal(fs.existsSync(w.output()),false)
})

test('the actual stage gate excludes game, sleep and chat, independent of local model availability',()=>{
 const source=fs.readFileSync(path.join(__dirname,'../src/main/companion/index.js'),'utf8')
 const part=source.slice(source.indexOf('function stageGate ()'),source.indexOf('function stageWriter ()'))
 let game=false,busy=false,sleep=false
 const gate=require('node:vm').runInNewContext(part+'\nstageGate',{require:()=>({singleton:{isGamePeriod:()=>game}}),cfg:()=>({localLlmOn:false,focusUntil:Infinity}),sleepQuietNow:()=>sleep,chatBusy:()=>busy})
 assert.equal(gate().ok,true);game=true;assert.equal(gate().ok,false);game=false;sleep=true;assert.equal(gate().ok,false);sleep=false;busy=true;assert.equal(gate().ok,false)
 assert.match(source.slice(source.indexOf('function startStage ()')), /workGate: stageGate/)
})
test('the primary local task still owns and enforces the starting-resource admission',async t=>{
 const w=world(t),{create}=require('../src/main/companion/localTalkTask');let posts=0
 const task=create({bus:{run:async(_kind,fn)=>fn(),setBackgroundStopUnknown(){}},admission:({running=false})=>running?{ok:true}:{ok:false,why:'resource-busy'},route:()=>({baseUrl:'http://127.0.0.1:1/v1',model:'qwen3.5:4b'}),fetchImpl:async()=>{posts++;throw Error('unexpected POST')}})
 w.setRequest(args=>task.run(args));await w.runner.runSession();assert.equal(posts,0);assert.equal(w.pj.active().stageIdx,1);assert.equal(fs.existsSync(w.output()),false)
})
