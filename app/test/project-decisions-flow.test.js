'use strict'
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path')
const projects=require('../src/main/companion/projects'),runner=require('../src/main/companion/stageRunner'),write=require('../src/main/companion/projectWrite'),activity=require('../src/main/companion/activity')
function answer(args,change=x=>x){
 const input=JSON.parse(args.messages[1].content.split('\n').find(s=>s.startsWith('{"inputSha256"')))
 const stage=/"stage":"(draft|reread|revise|close)"/.exec(args.messages[1].content)?.[1]||'draft'
 const type=/"type":"(research|organize|collection)"/.exec(args.messages[1].content)?.[1]||'organize'
 return JSON.stringify(change({version:1,inputSha256:input.inputSha256,type,stage,items:input.sources.map(s=>({sourceId:s.sourceId,quote:s.quotedText.slice(0,60),reason:'这段记录给出了本次问题的比较依据。',category:'参考',action:type==='organize'?'group':type==='collection'?'keep':'use'})),comparisons:input.sources.length>1?[{leftId:input.sources[0].sourceId,rightId:input.sources[1].sourceId,leftQuote:input.sources[0].quotedText.slice(0,30),rightQuote:input.sources[1].quotedText.slice(0,30),reason:'两份记录的分类标准不同，暂时分开保留。'}]:[],status:stage==='close'?'finished':'continue'}))
}
function world(t,{type='organize',stage=1}={}){
 const ws=fs.mkdtempSync(path.join(os.tmpdir(),'ryza-decisions-')),space=path.join(ws,'own');fs.mkdirSync(path.join(space,'refs'),{recursive:true});const source=path.join(space,'refs/alpha.md');fs.writeFileSync(source,'SOURCE_ALPHA：按主题记录问题与比较依据。');fs.writeFileSync(path.join(space,'beta.txt'),'SOURCE_BETA：按时间记录问题与不同的分类依据。')
 let clock=1796097600000,respond=args=>answer(args),role='decision-role';const state=projects.load(ws);state.active=projects.newProject('分类比较',clock,type);state.active.stageIdx=stage;projects.save(ws,state)
 const pj=projects.create({wsDir:()=>ws,now:()=>clock,verifyArtifact:(sp,rel)=>{const r=path.relative(sp,path.resolve(sp,rel));return !r.startsWith('..')&&!path.isAbsolute(r)&&fs.existsSync(path.join(sp,rel))}}),requests=[],deltas=[],logs=[]
 const instance=runner.create({cfgGet:()=>({stageOn:true,stageVoiceOn:false}),stage:{start(){},done(){},scene(){},thinking(){},fileView(){},appendText:s=>deltas.push(s),line(){}},log:s=>logs.push(String(s)),llm:{chatStreamWriting:async args=>{requests.push(args);const content=await respond(args);args.onDelta?.(content);return{content}},chatOnce:async()=>''},wsDir:()=>ws,spaceDir:()=>space,projects:()=>pj,roleId:()=>role,now:()=>clock,sleep:async()=>{},pickScene:()=> 'write',wasInterrupted:()=>false,userBusy:()=>false,sharedBlock:()=>'',say:async()=>null,activity,spark:{claim:()=>({ok:true}),release(){},readGates:()=>({})}})
 t.after(()=>fs.rmSync(ws,{recursive:true,force:true}));return{ws,space,source,pj,requests,deltas,logs,run:()=>instance.runSession(),respond:fn=>{respond=fn},advance:()=>{clock+=3600000},setRole:s=>{role=s},output:path.join(space,write.fileRelOf(state.active))}
}
for(const type of ['organize','collection'])test(type+' refuses the original unsupported filename without writing, advancing or streaming it',async t=>{
 const w=world(t,{type});w.respond(()=> '分类收藏清单：凭空资料.md 应当保留，归到参考类。理由：我认为它有用。');await w.run();assert.equal(w.requests.length,1);assert.equal(fs.existsSync(w.output),false);assert.equal(w.pj.active().stageIdx,1);assert.equal(w.deltas.length,0);assert.equal(activity.current(w.ws).status,'paused')
})
for(const type of ['research','organize','collection'])test(type+' validates IDs and exact excerpts then renders and persists a separate source-bound decision',async t=>{
 const w=world(t,{type}),before=fs.readFileSync(w.source);await w.run();assert.equal(w.requests.length,1);assert.equal(w.requests[0].jsonMode,true);assert.equal(w.pj.active().stageIdx,2);const text=fs.readFileSync(w.output,'utf8');assert.match(text,/refs\/alpha\.md/);assert.match(text,/SOURCE(?:_|&#95;)ALPHA/);assert.match(text,/候选/);assert.equal(w.pj.active().materialDecision.type,type);assert.equal(w.pj.active().materialDecision.inputSha256,w.pj.active().materialSnapshot.inputSha256);assert.deepEqual(fs.readFileSync(w.source),before);assert.equal(w.deltas.length,1);assert.match(w.deltas[0],/候选/);assert.match(w.deltas[0],/SOURCE_ALPHA/);assert.ok(!w.deltas[0].includes('SHA256'));assert.ok(!w.deltas[0].includes('&#95;'));assert.ok(!w.deltas[0].includes('\"version\":1'))
})
for(const [name,mutate] of [
 ['unknown source ID',x=>{x.items[0].sourceId='file-ghost'}],['stale digest',x=>{x.inputSha256='0'.repeat(64)}],['wrong type',x=>{x.type='collection'}],['wrong stage',x=>{x.stage='close'}],['invented quote',x=>{x.items[0].quote='这句话不在任何文件里'}],['duplicate choice',x=>{x.items.push(x.items[0])}],['missing source decision',x=>{x.items.pop()}],['empty reason',x=>{x.items[0].reason=''}],['invented file in reason',x=>{x.items[0].reason='应该保留凭空资料.md'}],['unknown comparison',x=>{x.comparisons[0].leftId='file-ghost'}],['invented comparison evidence',x=>{x.comparisons[0].rightQuote='并不存在的引文'}],['unrequested body',x=>{x.body='保留凭空资料.md'}],['early finish',x=>{x.status='finished'}]
])test('host refuses '+name+' and permits a corrected retry on the same project',async t=>{
 const w=world(t);w.respond(args=>answer(args,x=>{mutate(x);return x}));await w.run();assert.equal(fs.existsSync(w.output),false);assert.equal(w.pj.active().stageIdx,1);assert.equal(w.pj.active().materialDecision,undefined);const snapshot=w.pj.active().materialSnapshot;w.respond(args=>answer(args));w.advance();await w.run();assert.equal(w.pj.active().stageIdx,2);assert.deepEqual(w.pj.active().materialSnapshot,snapshot)
})
test('post-request source drift refuses an otherwise valid decision; restoring bytes recovers the same snapshot',async t=>{
 const w=world(t),before=fs.readFileSync(w.source);w.respond(args=>{const text=answer(args);fs.appendFileSync(w.source,'changed');return text});await w.run();assert.equal(fs.existsSync(w.output),false);assert.equal(w.pj.active().stageIdx,1);fs.writeFileSync(w.source,before);w.respond(args=>answer(args));w.advance();await w.run();assert.equal(w.pj.active().stageIdx,2)
})
test('research comparison and close retain the same decisions in completed project evidence',async t=>{
 const w=world(t,{type:'research'});for(let i=0;i<4;i++){await w.run();w.advance()};const state=projects.load(w.ws);assert.equal(state.active,null);assert.equal(state.done.length,1);assert.equal(state.done[0].materialDecision.stage,'close');assert.equal(state.done[0].materialDecision.items.length,2);assert.equal(state.done[0].materialSnapshot.projectId,state.done[0].id)
})
test('research reread cannot claim a comparison without paired excerpt evidence',async t=>{
 const w=world(t,{type:'research'});await w.run();w.advance();w.respond(args=>answer(args,x=>({...x,comparisons:[]})));await w.run();assert.equal(w.pj.active().stageIdx,2)
})
for(const type of ['organize','collection'])test(type+' closes only the actually committed host-rendered choices',async t=>{
 const w=world(t,{type});for(let i=0;i<3;i++){await w.run();w.advance()};const before=fs.readFileSync(w.output);w.respond(args=>answer(args,x=>{x.items[0].reason='收尾时临时换了一项尚未提交的理由。';return x}));await w.run();assert.equal(w.pj.active().stageIdx,4);assert.equal(projects.load(w.ws).done.length,0);assert.deepEqual(fs.readFileSync(w.output),before);w.respond(args=>answer(args));w.advance();await w.run();assert.equal(projects.load(w.ws).done.length,1)
})
test('a manually altered candidate cannot be certified by a later close',async t=>{
 const w=world(t);for(let i=0;i<3;i++){await w.run();w.advance()};fs.appendFileSync(w.output,'外部加入凭空资料.md');const before=fs.readFileSync(w.output);await w.run();assert.equal(w.pj.active().stageIdx,4);assert.equal(projects.load(w.ws).done.length,0);assert.deepEqual(fs.readFileSync(w.output),before)
})
test('a deferred or rejected collection is a valid saved choice but not a fabricated completion',async t=>{
 const w=world(t,{type:'collection'});w.respond(args=>answer(args,x=>{x.items.forEach(i=>i.action='reject');return x}));for(let i=0;i<3;i++){await w.run();w.advance()};const before=fs.readFileSync(w.output);await w.run();assert.equal(w.pj.active().stageIdx,4);assert.equal(projects.load(w.ws).done.length,0);assert.deepEqual(fs.readFileSync(w.output),before);assert.ok(w.pj.active().materialDecision.items.every(i=>i.action==='reject'))
})
test('a failed artifact replacement preserves prior bytes and decision, then the same stage can recover',async t=>{
 const w=world(t);await w.run();w.advance();await w.run();w.advance();const before=fs.readFileSync(w.output),decision=w.pj.active().materialDecision,rename=fs.renameSync
 fs.renameSync=function(from,to,...rest){if(to===w.output)throw Object.assign(new Error('isolated output EACCES'),{code:'EACCES'});return rename.call(this,from,to,...rest)}
 w.respond(args=>answer(args,x=>{x.items[0].reason='修订采用更清楚的分组依据。';return x}));try{await w.run()}finally{fs.renameSync=rename};assert.deepEqual(fs.readFileSync(w.output),before);assert.equal(w.pj.active().stageIdx,3);assert.deepEqual(w.pj.active().materialDecision,decision);w.advance();await w.run();assert.equal(w.pj.active().stageIdx,4)
})
test('an artifact saved before project commit failure is recoverable without advancing the failed revision',async t=>{
 const w=world(t);await w.run();w.advance();await w.run();w.advance();const rename=fs.renameSync,file=path.join(w.ws,'projects.json');let fail=true
 w.respond(args=>answer(args,x=>{x.items[0].reason='修改为另一项可核对的取舍理由。';return x}));fs.renameSync=function(from,to,...rest){if(to===file&&fail){fail=false;throw Object.assign(new Error('isolated ledger ENOSPC'),{code:'ENOSPC'})};return rename.call(this,from,to,...rest)}
 try{await w.run()}finally{fs.renameSync=rename};assert.equal(projects.load(w.ws).active.stageIdx,3);assert.equal(w.pj.active().stageIdx,3);w.advance();await w.run();assert.equal(w.pj.active().stageIdx,4);assert.equal((fs.readFileSync(w.output,'utf8').match(/修改为另一项可核对的取舍理由/g)||[]).length,1)
})
