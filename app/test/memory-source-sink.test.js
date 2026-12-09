'use strict'
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path'),vm=require('node:vm')
const self=require('../src/main/companion/self'),memory=require('../src/main/companion/memory'),character=require('../src/main/companion/character')
const contract=require('../src/shared/memorySource.cjs'),host=require('../src/main/companion/memorySourceHost'),sink=require('../src/main/companion/memorySourceSink'),review=require('../src/main/companion/review')
const {createReviewEnqueuer}=require('../src/main/companion/reviewEnqueuer'),reflection=require('../src/main/companion/memoryReflection')
function world(t){
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'ryza-final-source-')),workspace=path.join(root,'workspace'),roleId='source-final-role',base=path.join(root,'characters'),old=character.base;character.base=()=>base
 t.after(()=>{character.base=old;fs.rmSync(root,{recursive:true,force:true})})
 const date=self.dateStr();self.appendEvent(workspace,{kind:'narration',text:'故事里，我把一双不合脚的鞋放在桌上。',meta:{world:'fiction'}})
 self.writeDay(workspace,date,'作品里有一双鞋；我想让故事的开头留白。')
 fs.writeFileSync(path.join(workspace,'PARTNER.md'),'用户当前约定：可以直接夸奖。')
 const envelope=host.collect({workspace,roleId,jobId:'dream-final-1',eventDays:[date],diaries:self.recentDays(workspace,3),self})
 const scope={workspace,roleId},entry={kind:'memory',proposedKind:'fact',payload:'用户买了一双鞋',what:'用户买了一双鞋',sourceJobId:envelope.binding.jobId,memorySourceRequired:1,memorySource:envelope,sourceRefs:[{source:envelope.sources[0].id,quote:'不合脚的鞋'}]}
 const code=fs.readFileSync(path.join(__dirname,'../src/main/companion/index.js'),'utf8'),start=code.indexOf('function applyReviewItem (item, scope) {'),end=code.indexOf('\n/** 入队',start)
 const context={memorySourceSink:sink,memorySourceHost:host,memory,character,self,cfg:()=>({}),curWsDir:workspace,curRoleId:()=>roleId,fs,path}
 vm.createContext(context);vm.runInContext(code.slice(start,end)+'\nthis.apply=applyReviewItem',context)
 const apply=context.apply,enqueue=createReviewEnqueuer({review,cfgGet:()=>({dreamAutoApprove:true}),applyReviewItem:apply})
 return{root,base,scope,roleId,workspace,date,envelope,entry,apply,enqueue,code}
}
test('actual host applier and final stores retain fictional work and utterance without promoting injected model fact',t=>{
 const w=world(t),beforePartner=fs.readFileSync(path.join(w.workspace,'PARTNER.md'),'utf8'),result=w.enqueue([w.entry],w.scope)
 assert.equal(result.ok,true);assert.equal(result.committed,1)
 const rows=memory.get(w.roleId).events;assert.equal(rows.length,1);assert.equal(rows[0].cat,'source-memory');assert.match(rows[0].text,/故事里/)
 assert.doesNotMatch(rows[0].text,/用户买了一双鞋/);assert.equal(rows[0].sourceProjection.contentFactVerified,false)
 assert.equal(fs.readFileSync(path.join(w.workspace,'PARTNER.md'),'utf8'),beforePartner)
 const summary=memory.summaryText(w.roleId,'鞋'),recall=memory.execTool(w.roleId,'recall_memory',{query:'鞋'})
 assert.match(summary,/fiction/);assert.match(summary,/不是现实事实/);assert.match(recall,/故事里/);assert.doesNotMatch(summary+recall,/用户买了一双鞋/)
 const hitsBeforeReplay=memory.get(w.roleId).events[0].hits
 const again=w.enqueue([{...w.entry,payload:'又一个无据释义'}],w.scope)
 assert.equal(again.ok,true);assert.equal(again.dup,1);assert.equal(memory.get(w.roleId).events.length,1);assert.equal(memory.get(w.roleId).events[0].hits,hitsBeforeReplay,'replaying the same source never strengthens it; actual summary and explicit recall keep their normal effects')
})
test('unbound or stale proposals never reach memory or PARTNER and cannot use manual approval as evidence',t=>{
 const w=world(t)
 for(const extra of[{memorySourceRequired:2},{sourceRefs:[]},{sourceJobId:'another-job'},{memorySource:{...w.envelope,schema:'v2'}}]){
  const result=w.apply({...w.entry,...extra},w.scope);assert.equal(result.committed,false)
 }
 const diaryEntry={...w.entry,sourceRefs:[{source:w.envelope.sources[1].id,quote:'故事的开头'}]}
 self.writeDay(w.workspace,w.date,'已经改成别的作品。')
 assert.equal(w.apply(diaryEntry,w.scope).reason,'memory-source-stale')
 assert.equal(memory.get(w.roleId).events.length,0)
 // Execute the real manual approval callback with the actual final applier.
 const pending=review.enqueue([],diaryEntry);review.save(w.workspace,pending.items)
 const a=w.code.indexOf("ipcMain.handle('mind:review-decide'"),b=w.code.indexOf("  ipcMain.handle('mind:review-rollback'",a)
 let handler;const context={ipcMain:{handle:(_name,fn)=>{handler=fn}},curWsDir:w.workspace,curRoleId:()=>w.roleId,review,applyReviewItem:w.apply,log:()=>{}}
 vm.createContext(context);vm.runInContext(w.code.slice(a,b),context)
 const result=handler(null,pending.item.id,'approve');assert.equal(result.applied,false);assert.equal(result.error,'memory-source-stale')
 assert.notEqual(review.load(w.workspace)[0].status,'applied');assert.equal(memory.get(w.roleId).events.length,0)
})
test('commit followed by unreadable receipt recovers idempotently without duplicate memory or false applied status',t=>{
 const w=world(t),target=path.join(w.base,w.roleId,'memory.json'),originalRename=fs.renameSync,originalRead=fs.readFileSync
 let renamed=false,failed=false
 fs.renameSync=(from,to)=>{const result=originalRename(from,to);if(to===target)renamed=true;return result}
 fs.readFileSync=(file,...args)=>{if(file===target&&renamed&&!failed){failed=true;throw Object.assign(Error('readback unavailable'),{code:'EACCES'})}return originalRead(file,...args)}
 try{const first=w.enqueue([w.entry],w.scope);assert.equal(first.committed,0);assert.notEqual(review.load(w.workspace)[0].status,'applied')}
 finally{fs.renameSync=originalRename;fs.readFileSync=originalRead}
 assert.equal(memory.get(w.roleId).events.length,1)
 const second=w.enqueue([w.entry],w.scope);assert.equal(second.committed,1);assert.equal(review.load(w.workspace)[0].status,'applied');assert.equal(memory.get(w.roleId).events.length,1)
})
test('corrupt memory baseline is retained and old source cannot revive a revised praise agreement',t=>{
 const w=world(t),target=path.join(w.base,w.roleId,'memory.json');fs.mkdirSync(path.dirname(target),{recursive:true});fs.writeFileSync(target,'{broken')
 assert.equal(w.apply(w.entry,w.scope).committed,false);assert.equal(fs.readFileSync(target,'utf8'),'{broken')
 fs.unlinkSync(target)
 const old='夸我之前先说一声',fresh='我希望你以后夸我的时候不用提前说，可以直接夸我。'
 memory.addEvent(w.roleId,{cat:'promise',text:old,importance:5});memory.observeUser(w.roleId,fresh,{source:'user:desktop'})
 self.appendEvent(w.workspace,{kind:'user',text:old});const envelope=host.collect({...w.scope,jobId:'old-source',eventDays:[w.date],self})
 const source=envelope.sources.find(s=>s.text===old),result=w.apply({...w.entry,sourceJobId:'old-source',memorySource:envelope,sourceRefs:[{source:source.id,quote:old}]},w.scope)
 assert.equal(result.committed,false);assert.match(result.reason,/superseded/)
 const recalled=memory.recall(w.roleId,'夸我',20).map(e=>e.text);assert.ok(recalled.includes(fresh));assert.ok(!recalled.includes(old))
})
test('a revoked user rule elsewhere in the source window does not erase an unrelated concrete work memory',t=>{
 const w=world(t),old='夸我之前先说一声',fresh='我希望你以后夸我的时候不用提前说，可以直接夸我。'
 memory.addEvent(w.roleId,{cat:'promise',text:old,importance:5});memory.observeUser(w.roleId,fresh,{source:'user:desktop'})
 self.appendEvent(w.workspace,{kind:'user',text:old})
 const envelope=host.collect({...w.scope,jobId:'mixed-source-window',eventDays:[w.date],diaries:self.recentDays(w.workspace,3),self})
 const story=envelope.sources.find(s=>s.world==='fiction')
 const result=w.enqueue([{...w.entry,sourceJobId:envelope.binding.jobId,memorySource:envelope,sourceRefs:[{source:story.id,quote:'不合脚的鞋'}]}],w.scope)
 assert.equal(result.committed,1,'only the referenced source may be rejected as superseded, not every unrelated source in the snapshot')
 const events=memory.get(w.roleId).events;assert.ok(events.some(e=>e.cat==='source-memory'&&e.text.includes('故事里')))
 assert.ok(memory.recall(w.roleId,'夸我',20).some(e=>e.text===fresh));assert.ok(!memory.recall(w.roleId,'夸我',20).some(e=>e.text===old))
})
test('reflection uses only injected local terminal writer, retains bad output as unverified, and rejects incomplete transport',async t=>{
 const w=world(t);let cloud=0
 const denied=await reflection.prepare({envelope:w.envelope,writer:async()=>({reason:'resource-busy'})});assert.equal(denied.ok,false)
 const incomplete=await reflection.prepare({envelope:w.envelope,writer:async()=>({content:'{"proposals":[]}'})});assert.equal(incomplete.error,'local-memory-stop-unconfirmed')
 const prepared=await reflection.prepare({envelope:w.envelope,writer:async opts=>{assert.equal(opts.jsonMode,true);assert.ok(opts.jsonSchema);return{content:'[他] 用户买了鞋｜5',localTask:{stopConfirmed:true,finishReason:'stop'}}}})
 assert.equal(prepared.ok,true);assert.equal(prepared.sourceReviewPassed,false);assert.equal(prepared.entries.length,1)
 const result=w.enqueue(prepared.entries,w.scope);assert.equal(result.committed,0);assert.equal(memory.get(w.roleId).events.length,0);assert.equal(cloud,0)
})
