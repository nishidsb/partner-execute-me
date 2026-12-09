'use strict'
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path'),crypto=require('node:crypto')
const activity=require('../src/main/companion/activity'),returns=require('../src/main/companion/activityReturn'),runner=require('../src/main/companion/stageRunner'),workfile=require('../src/main/companion/workfile')
const hash=s=>crypto.createHash('sha256').update(s).digest('hex')
const claimReview=require('../src/main/companion/writingClaimReview'),{claimReply}=require('./helpers/writing-claim-reply')
function savedReview(p,body,revision=0){
 const sourceBundle=require('../src/main/companion/writingProvenance').read(p.workPlan.grounding.evidence).bundle
 const context=claimReview.createContext({body,sourceBundle,roleId:p.roleId,workspace:p.workspace,activityId:p.activityId,revision})
 return claimReview.aggregate(context,claimReview.windows(context,{maxChars:1000}).map(window=>claimReview.parseReview(claimReply({messages:claimReview.renderCompactPrompt(window)}).content,window))).receipt
}
function world({kind='write',target=100,issue=false}={}){
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'ryza-phase-')),space=path.join(dir,'space');fs.mkdirSync(space)
 let time=1795838400000,mono=0,calls=0,role='r',hook=()=>{},gate={ok:true},releases=0
 const old='## 以前的手记\n以前的内容不属于本次活动。\n',file=path.join(space,runner.NOTE_FILE)
 fs.writeFileSync(file,old)
 if(kind==='cook')fs.writeFileSync(path.join(space,'模拟食谱.md'),'准备：模拟材料\n烹饪：模拟流程\n完成：模拟收尾')
 const deps={cfgGet:()=>({talkFreeOn:true}),stage:new Proxy({},{get:()=>()=>{}}),roleId:()=>role,wsDir:()=>dir,spaceDir:()=>space,now:()=>time,monotonicNow:()=>mono,rand:()=>.5,writeTargetChars:target,pickScene:()=>kind,workGate:()=>gate,
  sleep:async ms=>{time+=ms;mono+=ms},spark:{release:()=>{releases++},readGates:()=>({})},llm:{chatStreamWriting:async a=>{
   calls++;time+=1000;mono+=1000;hook(a)
   const reviewed=claimReply(a,{issueQuote:issue?'最初':''});if(reviewed)return reviewed
   if(a.messages[0].content.includes('修改完整正文'))return{content:'随后'+'文'.repeat(target-2)}
   return{content:kind==='cook'?'这是桌宠模拟。'+'核对本阶段记录。'.repeat(12):'最初'+'文'.repeat(target-2)}
  },chatStreamAuto:async()=>{throw Error('cloud trap')}}}
 let inst=runner.create(deps)
 return{dir,space,file,old,deps,run:()=>inst.runSession(),cur:()=>activity.current(dir),calls:()=>calls,releases:()=>releases,hook:f=>{hook=f},role:r=>{role=r},gate:g=>{gate=g},stop:()=>inst.stop(),time:()=>time,
  due:()=>{time=Math.max(time,activity.current(dir)?.workPlan?.nextAt||time);mono+=1},advance:ms=>{time+=ms;mono+=ms},restart:()=>{inst.stop();activity.reconcile({dir,bootAt:time,now:time});inst=runner.create(deps)}}
}
async function finish(w){for(let i=0;i<8&&w.cur()?.status!=='done';i++){w.due();await w.run()}assert.equal(w.cur().status,'done')}
test('production note phases release resources and pace 50min/1000 chars without scans, clock-only completion or repeated calls',async()=>{
 const w=world({target:1000});await w.run();const id=w.cur().activityId,start=w.time(),first=w.cur()
 assert.equal(first.workPlan.phases[0].phase,'draft');assert.equal(w.calls(),1);assert.equal(first.workedMs,0)
 for(let i=0;i<12;i++)await w.run()
 assert.equal(w.calls(),1);assert.equal(w.cur().status,'paused');assert.ok(w.releases()>0)
 w.advance(24*3600000);w.restart();assert.equal(w.cur().workedMs,0)
 await w.run();assert.equal(w.calls(),2);assert.equal(w.cur().activityId,id)
 w.restart();for(let i=0;i<8;i++)await w.run();assert.equal(w.calls(),2)
 await finish(w)
 const p=w.cur();assert.deepEqual(p.workPlan.phases.map(x=>x.phase),['draft','reread','revise','close']);assert.ok(p.workedMs<1000);assert.ok(returns.verified(p));assert.equal(w.calls(),2)
 assert.ok(p.finishedAt-start>=50*60000*.4);assert.ok(fs.readFileSync(w.file,'utf8').startsWith(w.old))
})
test('actual scoped revision preserves every prior notebook byte and invalidates stale review evidence',async()=>{
 const w=world({issue:true});await w.run();w.due();await w.run();w.due();await w.run()
 const body=fs.readFileSync(w.file,'utf8');assert.ok(body.startsWith(w.old));assert.ok(body.includes('随后'));assert.ok(w.cur().workPlan.phases.at(-1).changed)
 await finish(w);assert.ok(returns.verified(w.cur()))
 fs.appendFileSync(w.file,'外部新增内容');assert.equal(returns.verified(w.cur()),false)
})
test('scoped ranges reject overlap, altered content and cannot remove unrelated notebook fragments',()=>{
 const a='首段',b='次段',text='旧内容\n'+a+'\n中间别的记录\n'+b+'\n最后记录',chunks=[a,b].map(t=>({from:text.indexOf(t),to:text.indexOf(t)+t.length,sha256:hash(t),chars:t.length}))
 const changed=workfile.replaceScoped(text,chunks,'新正文');assert.ok(changed.ok);assert.equal(changed.next,'旧内容\n新正文\n中间别的记录\n\n最后记录');assert.equal(workfile.scopedBody(changed.next,changed.chunks),'新正文')
 assert.equal(workfile.scopedBody(text+'',chunks.slice().reverse()),null)
 assert.equal(workfile.scopedBody(text.replace('首','坏'),chunks),null)
})
test('model-side role switch, stop, conflict and false review never save or manufacture completed work',async()=>{
 for(const mode of ['role','stop','conflict','bad-review']){
  const w=world();if(mode==='bad-review'){await w.run();w.due()}
  const before=fs.readFileSync(w.file,'utf8')
  w.hook(a=>{if(mode==='role')w.role('other');if(mode==='stop')w.stop();if(mode==='conflict')fs.appendFileSync(w.file,'其他写入');if(mode==='bad-review')a.messages[1].content='invalid'})
  await w.run();assert.notEqual(w.cur().status,'done',mode)
  if(mode==='role'||mode==='stop')assert.equal(fs.readFileSync(w.file,'utf8'),before,mode)
  if(mode==='conflict')assert.equal(fs.readFileSync(w.file,'utf8'),before+'其他写入','refused commit cannot truncate an external edit')
  if(mode==='bad-review')assert.equal(w.cur().workPlan.phases.length,1)
 }
})
test('clock-only cook cannot complete; three saved phases span one 30–60min simulation, never labor',async()=>{
 const w=world({kind:'cook'});await w.run();const first=w.cur(),id=first.activityId,sampled=first.workPlan.sampledDurationMs
 assert.equal(sampled,45*60000);for(let i=0;i<10;i++)await w.run();assert.equal(w.calls(),1)
 w.advance(4*3600000);assert.equal(returns.verified(w.cur()),false);w.restart();await finish(w)
 const p=w.cur();assert.equal(p.activityId,id);assert.equal(w.calls(),3);assert.equal(p.workedMs,0);assert.equal(p.workPlan.simulationMs,sampled);assert.ok(returns.verified(p));assert.deepEqual(p.workPlan.phases.map(x=>x.phase),['prepare','cook','complete'])
})
test('legacy supervised scans cannot migrate into phase receipts or auto-complete',()=>{
 const w=world(),p=activity.begin({dir:w.dir,kind:'write',roleId:'r',supervised:true,now:w.time()})
 const f=path.join(w.dir,'pc/activity/current.json');p.workPlan={supervised:true,expectedActiveMs:3000000,writtenChars:1000,inspection:{fullStructure:{}}};p.workedMs=3000000;p.status='paused';fs.writeFileSync(f,JSON.stringify(p))
 const migrated=activity.prepareWork(p.activityId,{dir:w.dir,now:w.time()});assert.equal(migrated.workPlan.version,2);assert.deepEqual(migrated.workPlan.phases,[]);assert.equal(migrated.workedMs,0);assert.equal(migrated.workPlan.legacyWorkedMs,3000000);assert.equal(activity.completeEvidence(migrated,w.time()+86400000),false)
})
test('saved phase chain refuses stale source, missing checks, duplicate receipts and persistence failure',async()=>{
 const w=world();await w.run();const p=w.cur(),row=p.workPlan.phases[0];activity.resume(p.activityId,{dir:w.dir,now:w.time()})
 const args={dir:w.dir,phase:'reread',now:p.workPlan.nextAt,noIssues:true,reason:'表达明确',inputSha256:row.outputSha256,outputSha256:row.outputSha256,sourceReviewVersion:1,claimReview:savedReview(p,workfile.scopedBody(fs.readFileSync(w.file,'utf8'),p.workPlan.chunks)),claimRevision:p.workPlan.claimRevision}
 assert.equal(activity.notePhase(p.activityId,{...args,inputSha256:hash('错误版本')}),null)
 assert.equal(activity.notePhase(p.activityId,{...args,noIssues:false,finding:'正文不存在的词'}),null)
 const f=path.join(w.dir,'pc/activity/current.json'),bytes=fs.readFileSync(f),write=fs.writeFileSync
 fs.writeFileSync=(target,...rest)=>{if(String(target)===f+'.tmp')throw Error('disk full');return write(target,...rest)}
 try{assert.equal(activity.notePhase(p.activityId,args),null);assert.deepEqual(fs.readFileSync(f),bytes)}finally{fs.writeFileSync=write}
 assert.ok(activity.notePhase(p.activityId,args));assert.equal(activity.notePhase(p.activityId,args),null)
})
test('throwing provider wait is not labor or a stalled creative attempt',async()=>{
 const w=world(),vitality=require('../src/main/companion/vitality');vitality.save(w.dir,vitality.blank(w.time()))
 w.hook(()=>{w.advance(90000);throw Error('provider interrupted')});await w.run()
 const v=vitality.load(w.dir);assert.equal(v.engagedMs,0);assert.equal(v.stall,0);assert.equal(fs.readFileSync(w.file,'utf8'),w.old)
})
test('cook recipe changes after complete phase prevent final completion',async()=>{
 const w=world({kind:'cook'});for(let i=0;i<3;i++){w.due();await w.run()}
 assert.equal(w.cur().workPlan.phases.length,3);fs.appendFileSync(path.join(w.space,'模拟食谱.md'),'新的模拟步骤')
 w.due();await w.run();assert.equal(w.cur().pauseWhy,'recipe-changed');assert.equal(returns.verified(w.cur()),false);assert.equal(w.calls(),3)
})
test('revision receipt save failure resumes its exact persisted candidate without another model call',async()=>{
 const w=world({issue:true});await w.run();w.due();await w.run();w.due()
 const current=path.join(w.dir,'pc/activity/current.json'),write=fs.writeFileSync
 fs.writeFileSync=(file,data,...rest)=>{if(String(file)===current+'.tmp'&&JSON.parse(String(data)).workPlan?.phases?.at(-1)?.phase==='revise')throw Error('receipt save failed');return write(file,data,...rest)}
 try{await w.run()}finally{fs.writeFileSync=write}
 assert.equal(w.cur().workPlan.phases.at(-1).phase,'reread');assert.ok(w.cur().workPlan.pendingPhase);assert.ok(fs.readFileSync(w.file,'utf8').includes('随后'));const calls=w.calls(),id=w.cur().activityId
 w.restart();await finish(w);assert.equal(w.cur().activityId,id);assert.equal(w.calls(),calls);assert.ok(returns.verified(w.cur()))
})
test('crash after artifact rename and before projection update recovers only the pending SHA',async()=>{
 const w=world({issue:true});await w.run();w.due();await w.run();w.due()
 const p=w.cur(),before=fs.readFileSync(w.file,'utf8'),unit=workfile.scopedBody(before,p.workPlan.chunks),scoped=workfile.replaceScoped(before,p.workPlan.chunks,unit.replace('最初','随后'))
 activity.resume(p.activityId,{dir:w.dir,now:w.time()});assert.ok(activity.stageRevision(p.activityId,{dir:w.dir,next:scoped.next,chunks:scoped.chunks,reason:'按重读发现调整开头',now:w.time(),sourceReviewVersion:1,claimRevision:p.workPlan.claimRevision+1,claimReview:savedReview(p,workfile.scopedBody(scoped.next,scoped.chunks),p.workPlan.claimRevision+1)}))
 assert.ok(require('../src/main/companion/workCommit').commit({abs:w.file,before,next:scoped.next}).ok)
 const recovered=activity.reconcile({dir:w.dir,bootAt:w.time()+1,now:w.time()+1});assert.equal(recovered.proj.artifactRef.sha256,hash(scoped.next));assert.ok(recovered.proj.workPlan.pendingPhase)
 const calls=w.calls();w.restart();await finish(w);assert.equal(w.calls(),calls);assert.equal(w.cur().activityId,p.activityId)
})
test('failed final persistence neither journals completion nor replaces the same finished unit on retry',async()=>{
 const w=world();for(let i=0;i<4;i++){w.due();await w.run()};assert.equal(w.cur().workPlan.phases.length,4);w.due()
 const id=w.cur().activityId,current=path.join(w.dir,'pc/activity/current.json'),write=fs.writeFileSync
 fs.writeFileSync=(file,data,...rest)=>{if(String(file)===current+'.tmp'&&JSON.parse(String(data)).status==='done')throw Error('final save failed');return write(file,data,...rest)}
 try{await w.run()}finally{fs.writeFileSync=write}
 const journal=path.join(w.dir,'pc/autonomy/journal.jsonl');assert.equal(fs.existsSync(journal),false);assert.notEqual(w.cur().status,'done')
 await w.run();assert.equal(w.cur().activityId,id);assert.equal(w.cur().status,'done');assert.equal(w.calls(),2);assert.equal(fs.readFileSync(journal,'utf8').trim().split('\n').length,1)
})

test('original host evidence survives restart and new shared material cannot validate an old draft',async()=>{
 const w=world({issue:true}),messages=[],original=w.deps.llm.chatStreamWriting
 let material='共同约定：这次先整理目录，暂时不改正文。'
 w.deps.sharedBlock=()=>material;w.deps.llm.chatStreamWriting=async a=>{messages.push(a.messages);return original(a)}
 w.restart();await w.run();const evidence=w.cur().workPlan.grounding
 assert.ok(evidence.evidence.includes('先整理目录'));assert.equal(evidence.sha256,hash(evidence.evidence))
 material='新来的材料：窗外有真实雨滴。'
 w.restart();w.due();await w.run();w.due();await w.run()
 assert.equal(w.cur().workPlan.grounding.sha256,evidence.sha256)
 const sourceBundle=require('../src/main/companion/writingProvenance').read(evidence.evidence).bundle
 for(const entry of messages.slice(1)){
  if(entry[0].content.startsWith('核对数字手记'))assert.deepEqual(JSON.parse(entry[1].content).sources.map(s=>s.content),[...sourceBundle.actorEvidence,...sourceBundle.quotedMaterials].map(s=>s.content))
  else assert.ok(entry[1].content.includes(sourceBundle.bundleSha256))
  assert.ok(entry[1].content.includes('先整理目录'))
  assert.ok(!entry[1].content.includes('窗外有真实雨滴'))
 }
 assert.equal(w.cur().workPlan.phases.at(-1).phase,'revise')
})

test('a revision cannot introduce unsupported autobiography through a writer that ignores its spec',async()=>{
 const w=world({issue:true}),original=w.deps.llm.chatStreamWriting
 w.deps.llm.chatStreamWriting=async a=>a.messages[0].content.includes('修改完整正文')?{content:'昨天写了三篇手记。'+'文'.repeat(90)}:original(a)
 await w.run();const before=fs.readFileSync(w.file,'utf8');w.due();await w.run();w.due();await w.run()
 assert.equal(w.cur().pauseWhy,'source-review-unresolved');assert.equal(w.cur().workPlan.phases.length,2)
 assert.equal(w.cur().workPlan.reviewCandidate.reason,'unsupported-detail');assert.match(w.cur().workPlan.reviewCandidate.next,/昨天写了三篇手记/)
 const calls=w.calls();w.restart();w.due();await w.run();assert.equal(w.calls(),calls,'saved unsupported candidate is not regenerated on retry')
 assert.equal(fs.readFileSync(w.file,'utf8'),before);assert.ok(!w.cur().workPlan.pendingPhase);assert.equal(returns.verified(w.cur()),false)
})

test('changed original evidence is refused before another model call or completion',async()=>{
 const w=world();await w.run();const file=path.join(w.dir,'pc/activity/current.json'),saved=JSON.parse(fs.readFileSync(file,'utf8'))
 saved.workPlan.grounding.evidence+='后来补写的来源';fs.writeFileSync(file,JSON.stringify(saved))
 const calls=w.calls();w.restart();w.due();await w.run()
 assert.equal(w.calls(),calls);assert.equal(w.cur().pauseWhy,'grounding-snapshot-invalid');assert.equal(w.cur().workPlan.phases.length,1)
 assert.equal(returns.verified(w.cur()),false)
})

test('unsupported draft from an adapter cannot bypass the host publication guard',async()=>{
 const w=world();w.deps.llm.chatStreamWriting=async()=>({content:'我已经写了三千字。'+'文'.repeat(100)})
 await w.run();assert.equal(fs.readFileSync(w.file,'utf8'),w.old);assert.equal(w.cur().pauseWhy,'unsupported-detail')
 assert.equal(w.cur().workPlan.phases.length,0);assert.equal(returns.verified(w.cur()),false)
})

test('exact historical noIssues-only review cannot settle a saved current shoe draft',async()=>{
 const w=world({target:10}),shoe='现在只有小屏幕映着我的倒影，和桌上那对还没穿上的不合脚的鞋。'
 let calls=0
 w.deps.llm.chatStreamWriting=async a=>{calls++;return{content:claimReply(a)?JSON.stringify({quote:'',reason:'表达与经历均有材料支持',noIssues:true}):shoe}}
 await w.run();const body=fs.readFileSync(w.file,'utf8');w.due();await w.run()
 assert.equal(w.cur().workPlan.phases.length,1);assert.equal(w.cur().pauseWhy,'review-contract-missing')
 assert.equal(w.cur().workPlan.claimReview,null);assert.equal(returns.verified(w.cur()),false)
 assert.equal(fs.readFileSync(w.file,'utf8'),body);assert.equal(calls,2)
 assert.doesNotMatch(activity.blockOf(w.cur(),w.time()),/桌上那对|不合脚的鞋/)
})

function claimRevisionWorld({rejectCorrection=false}={}){
 const w=world({target:10}),shoe='现在只有小屏幕映着我的倒影，和桌上那对还没穿上的不合脚的鞋。',corrected='故事里，那双不合脚的鞋放在修鞋铺门口，人物还没决定往哪走。'
 let calls=0,requests=[]
 w.deps.llm.chatStreamWriting=async a=>{
  calls++;requests.push(a)
  let input;try{input=JSON.parse(a.messages[1].content)}catch{}
  if(input?.units){
   const good=!rejectCorrection&&input.units.every(u=>u.text.startsWith('故事里'))
   return{content:JSON.stringify({rows:input.units.map(u=>good?[u.id,'','fiction','','','故事里',[],'明确的故事场景']:[u.id,'','author-fact','physical-observation','unsupported','',[],'宿主没有身体或环境观察']),edit:['','没有额外编辑建议',true]})}
  }
  if(a.messages[0].content.includes('修改完整正文'))return{content:corrected}
  return{content:shoe}
 }
 return{...w,shoe,corrected,models:()=>calls,requests}
}

test('actual stage revises an unsupported author-world shoe claim once and returns digital work plus a bound document topic',async()=>{
 const w=claimRevisionWorld();await w.run();const before=fs.readFileSync(w.file,'utf8')
 w.due();await w.run();assert.equal(w.cur().workPlan.phases.at(-1).noIssues,false)
 assert.equal(w.cur().workPlan.claimReview.issues[0].quote,w.shoe)
 w.due();await w.run();assert.equal(w.models(),4,'draft, source reread, targeted revision and one fresh source review')
 assert.equal(w.requests[0].jsonMode,undefined,'natural draft stays prose')
 assert.equal(w.requests[0].jsonSchema,undefined,'natural draft never receives review schema')
 assert.equal(w.requests[1].jsonMode,true,'only the source review requests JSON decoding')
 assert.equal(w.requests[2].jsonMode,undefined,'targeted correction stays prose')
 assert.equal(w.requests[2].jsonSchema,undefined,'natural correction never receives review schema')
 assert.equal(w.requests[3].jsonMode,true,'fresh source review also requests JSON decoding')
 for(const request of [w.requests[1],w.requests[3]]){
  const input=JSON.parse(request.messages[1].content),schema=request.jsonSchema,unit=schema.properties.units
  assert.deepEqual(unit.items.properties.id.enum,input.units.map(unit=>unit.id),'schema owns this exact captured window')
  assert.equal(unit.minItems,input.units.length);assert.equal(unit.maxItems,input.units.length)
  assert.deepEqual(unit.items.required,['id','parts']);assert.equal(unit.items.properties.parts.items.properties.reason.maxLength,160)
  assert.deepEqual(unit.items.properties.parts.items.properties.refs.items.properties.source.enum,input.sources.map(source=>source.id))
  assert.match(request.messages[0].content,/禁止整句空span/)
 }
 assert.equal(w.cur().workPlan.claimRevision,1);assert.equal(w.cur().workPlan.phases.at(-1).phase,'revise')
 assert.ok(fs.readFileSync(w.file,'utf8').includes(w.corrected));assert.ok(fs.readFileSync(w.file,'utf8').startsWith(w.old));assert.notEqual(fs.readFileSync(w.file,'utf8'),before)
 await finish(w);assert.equal(w.models(),4);assert.equal(returns.verified(w.cur()),true)
 const candidate=returns.pending({dir:w.dir,roleId:'r',now:w.time()})
 assert.ok(candidate);assert.doesNotMatch(candidate.block.split('【作品话题材料')[0],/不合脚|修鞋铺|倒影/)
 assert.doesNotMatch(JSON.stringify(candidate.evidence),/不合脚|修鞋铺|倒影/)
 assert.match(candidate.block,/document世界，不是作者现实经历/);assert.ok(candidate.block.includes(w.corrected));assert.ok(!candidate.block.includes(w.shoe))
 assert.equal(w.cur().workPlan.claimReview.receipts[0].units[0].parts[0].world,'imagined')
})

test('a failed fresh source review preserves the exact corrective candidate and never regenerates it on restart',async()=>{
 const w=claimRevisionWorld({rejectCorrection:true});await w.run();const before=fs.readFileSync(w.file,'utf8')
 w.due();await w.run();w.due();await w.run()
 const p=w.cur();assert.equal(p.pauseWhy,'source-review-unresolved');assert.equal(p.workPlan.phases.length,2)
 assert.equal(p.workPlan.reviewCandidate.status,'needs-review');assert.ok(p.workPlan.reviewCandidate.next.includes(w.corrected))
 assert.equal(p.workPlan.reviewCandidate.claimRevision,1);assert.equal(p.workPlan.reviewCandidate.claimReview.disposition,'needs-revision')
 assert.equal(fs.readFileSync(w.file,'utf8'),before);assert.equal(w.models(),4)
 w.restart();for(let i=0;i<3;i++){w.due();await w.run()}
 assert.equal(w.models(),4);assert.equal(fs.readFileSync(w.file,'utf8'),before);assert.equal(returns.verified(w.cur()),false)
})

test('invalid full rewrite, invalid patch and no-change correction persist one attempt and never regenerate on restart',async()=>{
 for(const mode of ['full-invalid','patch-invalid','no-change']){
  const w=world({target:mode==='patch-invalid'?2500:100,issue:true}),original=w.deps.llm.chatStreamWriting
  let correctionCalls=0,raw=''
  w.deps.llm.chatStreamWriting=async args=>{
   if(args.messages[0].content.includes('修改完整正文')||args.messages[0].content.includes('只输出【找】')){
    correctionCalls++
    raw=mode==='full-invalid'?'```json\n{}\n```':mode==='patch-invalid'?'【找】最初':workfile.scopedBody(fs.readFileSync(w.file,'utf8'),w.cur().workPlan.chunks)
    return{content:raw}
   }
   return original(args)
  }
  await w.run();w.due();await w.run();const before=fs.readFileSync(w.file,'utf8')
  w.due();await w.run();const attempt=w.cur().workPlan.correctionAttempt
  assert.equal(correctionCalls,1,mode);assert.equal(attempt.status,'invalid-output',mode)
  assert.equal(attempt.raw,raw,mode);assert.equal(attempt.beforeSha256,hash(before),mode);assert.equal(attempt.claimRevision,1,mode)
  assert.equal(w.cur().pauseWhy,mode==='no-change'?'revision-no-change':'revision-invalid',mode)
  const calls=w.calls();w.restart();for(let i=0;i<3;i++){w.due();await w.run()}
  assert.equal(w.calls(),calls,mode);assert.equal(correctionCalls,1,mode);assert.equal(w.cur().pauseWhy,'correction-attempt-unresolved',mode)
  assert.equal(fs.readFileSync(w.file,'utf8'),before,mode);assert.equal(w.cur().workPlan.phases.length,2,mode)
  assert.equal(returns.verified(w.cur()),false,mode)
 }
})

test('corrective generation reservation must save before model call and survives provider interruption',async()=>{
 for(const mode of ['reserve-save-failed','provider-interrupted','crashed-started']){
  const w=world({issue:true});await w.run();w.due();await w.run();w.due()
  const before=fs.readFileSync(w.file,'utf8'),calls=w.calls(),current=path.join(w.dir,'pc/activity/current.json'),write=fs.writeFileSync
  if(mode==='reserve-save-failed'){
   fs.writeFileSync=(file,data,...rest)=>{if(String(file)===current+'.tmp'&&JSON.parse(String(data)).workPlan?.correctionAttempt?.status==='started')throw Error('reservation save failed');return write(file,data,...rest)}
   try{await w.run()}finally{fs.writeFileSync=write}
   assert.equal(w.calls(),calls);assert.equal(w.cur().workPlan.correctionAttempt,undefined);assert.equal(w.cur().pauseWhy,'correction-attempt-save-failed')
  }else{
   if(mode==='provider-interrupted'){
    w.hook(args=>{if(args.messages[0].content.includes('修改完整正文'))throw Error('provider interrupted')})
    await w.run();assert.equal(w.calls(),calls+1);assert.equal(w.cur().workPlan.correctionAttempt.status,'started')
   }else{
    activity.resume(w.cur().activityId,{dir:w.dir,now:w.time()})
    assert.ok(activity.noteCorrectionAttempt(w.cur().activityId,{dir:w.dir,status:'started',now:w.time()}))
   }
   const afterCalls=w.calls();w.restart();for(let i=0;i<3;i++){w.due();await w.run()}
   assert.equal(w.calls(),afterCalls,mode);assert.equal(w.cur().pauseWhy,'correction-attempt-unresolved',mode)
   assert.equal(w.cur().workPlan.correctionAttempt.beforeSha256,hash(before));assert.equal(w.cur().workPlan.phases.length,2)
  }
  assert.equal(fs.readFileSync(w.file,'utf8'),before,mode);assert.equal(returns.verified(w.cur()),false,mode)
 }
})

test('files scene treats a saved shoe passage as document content in actual narration input and activity state',async()=>{
 const w=world({kind:'files'}),shoe='现在只有小屏幕映着我的倒影，和桌上那对还没穿上的不合脚的鞋。',requests=[]
 fs.writeFileSync(w.file,shoe)
 w.deps.llm.chatOnce=async args=>{requests.push(args);return'这段故事还可以留一点余地。'}
 await w.run();assert.equal(requests.length,1)
 const input=requests[0].messages[1].content
 assert.match(input,/作品正文摘录（不是作者亲历）/);assert.match(input,/不把虚构故事变成自己的经历/)
 assert.ok(input.includes(shoe),'the prose remains available for natural literary discussion')
 assert.match(w.cur().progress.text,/打开并读了/);assert.doesNotMatch(w.cur().progress.text,/不合脚|倒影/)
 assert.doesNotMatch(activity.blockOf(w.cur(),w.time()),/不合脚|倒影/)
})

async function legacyPending(w,{afterRename=false}={}){
 await w.run();w.due();await w.run();w.due()
 const p=w.cur(),before=fs.readFileSync(w.file,'utf8'),unit=workfile.scopedBody(before,p.workPlan.chunks),scoped=workfile.replaceScoped(before,p.workPlan.chunks,unit.replace('最初','随后'))
 activity.resume(p.activityId,{dir:w.dir,now:w.time()})
 assert.ok(activity.stageRevision(p.activityId,{dir:w.dir,next:scoped.next,chunks:scoped.chunks,reason:'旧重读要求调整开头',now:w.time(),sourceReviewVersion:1,
  claimRevision:p.workPlan.claimRevision+1,claimReview:savedReview(p,workfile.scopedBody(scoped.next,scoped.chunks),p.workPlan.claimRevision+1)}))
 if(afterRename)assert.ok(require('../src/main/companion/workCommit').commit({abs:w.file,before,next:scoped.next}).ok)
 const file=path.join(w.dir,'pc/activity/current.json'),legacy=JSON.parse(fs.readFileSync(file,'utf8'))
 function strip(value){if(!value||typeof value!=='object')return;for(const key of ['sourceReviewVersion','claimReview','claimRevision','claimReviewAttempted'])delete value[key];for(const child of Object.values(value))strip(child)}
 strip(legacy.workPlan);fs.writeFileSync(file,JSON.stringify(legacy));w.restart()
 return{before,next:scoped.next,id:p.activityId,calls:w.calls()}
}

test('legacy exact pending revision is reviewed once and resumes before or after artifact rename without regeneration',async()=>{
 for(const afterRename of [false,true]){
  const w=world({issue:true}),pending=await legacyPending(w,{afterRename}),old=w.deps.llm.chatStreamWriting,requests=[]
  w.deps.llm.chatStreamWriting=async args=>{requests.push(args);const reply=claimReply(args);assert.ok(reply,'recovery must only review the persisted candidate');return old(args)}
  w.due();await w.run();assert.equal(w.cur().workPlan.phases.at(-1).phase,'revise')
  assert.equal(w.cur().workPlan.claimRevision,1);assert.equal(fs.readFileSync(w.file,'utf8'),pending.next)
  assert.equal(w.calls(),pending.calls+1);assert.equal(requests.length,1);assert.equal(requests[0].jsonMode,true)
  await finish(w);assert.equal(w.cur().activityId,pending.id);assert.equal(w.calls(),pending.calls+1);assert.ok(returns.verified(w.cur()))
 }
})

test('failed legacy pending review retains the exact candidate and attempt marker without another request on restart',async()=>{
 for(const mode of ['malformed','unsupported']){
  const w=world({issue:true}),pending=await legacyPending(w,{afterRename:mode==='unsupported'})
  let reviews=0
  w.deps.llm.chatStreamWriting=async args=>{
   reviews++;const input=JSON.parse(args.messages[1].content)
   assert.ok(input.units,'only source review is allowed for legacy recovery')
   return{content:mode==='malformed'?'\{"rows":[':JSON.stringify({rows:input.units.map(u=>[u.id,'','author-fact','physical-observation','unsupported','',[],'没有作者身体观察']),edit:['','没有编辑意见',true]})}
  }
  w.due();await w.run();const saved=w.cur().workPlan.pendingPhase
  assert.equal(saved.status,'needs-review');assert.equal(saved.claimReviewAttempted,true);assert.equal(saved.next,pending.next)
  assert.equal(saved.afterSha256,hash(pending.next));assert.equal(w.cur().pauseWhy,'source-review-unresolved');assert.equal(reviews,1)
  const actual=fs.readFileSync(w.file,'utf8');w.restart();for(let i=0;i<3;i++){w.due();await w.run()}
  assert.equal(reviews,1);assert.equal(fs.readFileSync(w.file,'utf8'),actual);assert.equal(w.cur().workPlan.pendingPhase.next,pending.next)
  assert.equal(returns.verified(w.cur()),false)
 }
})

test('unknown or downgraded pending source-review metadata is refused before contacting the reviewer',async()=>{
 for(const mode of ['unknown-version','receipt-with-deleted-version','old-attempt']){
  const w=world({issue:true}),pending=await legacyPending(w),file=path.join(w.dir,'pc/activity/current.json'),p=JSON.parse(fs.readFileSync(file,'utf8'))
  if(mode==='unknown-version')p.workPlan.pendingPhase.sourceReviewVersion=2
  if(mode==='receipt-with-deleted-version')p.workPlan.pendingPhase.claimReview={receiptSha256:'not-a-valid-receipt'}
  if(mode==='old-attempt')p.workPlan.pendingPhase.claimReviewAttempted=true
  fs.writeFileSync(file,JSON.stringify(p));w.restart();w.due();await w.run()
  assert.equal(w.calls(),pending.calls,mode);assert.equal(w.cur().pauseWhy,'source-review-required',mode)
  assert.equal(w.cur().workPlan.pendingPhase.next,pending.next);assert.equal(fs.readFileSync(w.file,'utf8'),pending.before)
 }
})

test('unknown source-review versions in ordinary inflight work are refused before any additional model call',async()=>{
 for(const location of ['plan','phase']){
  const w=world({issue:true});await w.run();const calls=w.calls(),file=path.join(w.dir,'pc/activity/current.json'),p=JSON.parse(fs.readFileSync(file,'utf8'))
  if(location==='plan')p.workPlan.sourceReviewVersion=2
  else p.workPlan.phases[0].sourceReviewVersion=2
  fs.writeFileSync(file,JSON.stringify(p));w.restart();const before=fs.readFileSync(w.file,'utf8')
  for(let i=0;i<3;i++){w.due();await w.run()}
  assert.equal(w.calls(),calls,location);assert.equal(w.cur().pauseWhy,'source-review-required',location)
  assert.equal(w.cur().workPlan.phases.length,1,location);assert.equal(fs.readFileSync(w.file,'utf8'),before,location)
  assert.equal(returns.verified(w.cur()),false,location)
 }
})
