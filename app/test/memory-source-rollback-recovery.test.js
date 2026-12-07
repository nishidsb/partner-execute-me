'use strict'
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path'),vm=require('node:vm'),{spawnSync}=require('node:child_process')
const self=require('../src/main/companion/self'),memory=require('../src/main/companion/memory'),character=require('../src/main/companion/character'),host=require('../src/main/companion/memorySourceHost'),sink=require('../src/main/companion/memorySourceSink'),review=require('../src/main/companion/review')
const {createReviewEnqueuer}=require('../src/main/companion/reviewEnqueuer')
const app=path.resolve(__dirname,'..'),code=fs.readFileSync(path.join(app,'src/main/companion/index.js'),'utf8')
function applier(w){
 const begin=code.indexOf('function applyReviewItem (item, scope) {'),end=code.indexOf('\n/** 入队',begin)
 const context={memorySourceSink:sink,memorySourceHost:host,memory,character,self,cfg:()=>({}),curWsDir:w.workspace,curRoleId:()=>w.roleId,fs,path}
 vm.createContext(context);vm.runInContext(code.slice(begin,end)+'\nthis.apply=applyReviewItem',context);return context.apply
}
function manual(w){let handler;const begin=code.indexOf("ipcMain.handle('mind:review-decide'"),end=code.indexOf("  ipcMain.handle('mind:review-rollback'",begin)
 const context={ipcMain:{handle:(_name,fn)=>{handler=fn}},curWsDir:w.workspace,curRoleId:()=>w.roleId,review,applyReviewItem:applier(w),log:()=>{}}
 vm.createContext(context);vm.runInContext(code.slice(begin,end),context);return handler
}
function world(t){
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'ryza-source-rollback-')),w={root,workspace:path.join(root,'workspace'),roleId:'rollback-role',base:path.join(root,'characters')},old=character.base;character.base=()=>w.base
 t.after(()=>{character.base=old;fs.rmSync(root,{recursive:true,force:true})})
 memory.addEvent(w.roleId,{text:'Earlier independent memory',importance:3})
 const day=self.dateStr();self.appendEvent(w.workspace,{kind:'narration',text:'故事里，那双鞋仍留在门口。',meta:{world:'fiction'}})
 const envelope=host.collect({...w,jobId:'rollback-source-job',eventDays:[day],self})
 w.entry={kind:'memory',payload:'错误的模型改写',sourceJobId:envelope.binding.jobId,memorySourceRequired:1,memorySource:envelope,sourceRefs:[{source:envelope.sources[0].id,quote:'那双鞋'}]}
 w.scope={workspace:w.workspace,roleId:w.roleId};w.target=path.join(w.base,w.roleId,'memory.json');w.before=fs.readFileSync(w.target,'utf8')
 w.enqueue=()=>createReviewEnqueuer({review,cfgGet:()=>({dreamAutoApprove:true}),applyReviewItem:applier(w)})([w.entry],w.scope)
 w.fixture=path.join(root,'fixture.json');fs.writeFileSync(w.fixture,JSON.stringify(w));return w
}
function failAppliedReceipt(run){const original=review.save;review.save=(workspace,items)=>{if(items.some(row=>row.status==='applied'))throw Error('injected receipt save failure');return original(workspace,items)};try{return run()}finally{review.save=original}}
function child(w,action){const script=`const fs=require('node:fs'),path=require('node:path');const w=JSON.parse(fs.readFileSync(process.argv[1],'utf8')),app=process.argv[2],action=process.argv[3];const memory=require(path.join(app,'src/main/companion/memory')),character=require(path.join(app,'src/main/companion/character')),self=require(path.join(app,'src/main/companion/self')),host=require(path.join(app,'src/main/companion/memorySourceHost')),sink=require(path.join(app,'src/main/companion/memorySourceSink')),review=require(path.join(app,'src/main/companion/review'));character.base=()=>w.base;let result;if(action==='retry'){const {createReviewEnqueuer}=require(path.join(app,'src/main/companion/reviewEnqueuer'));result=createReviewEnqueuer({review,cfgGet:()=>({dreamAutoApprove:true}),applyReviewItem:(item,scope)=>sink.apply(item,scope,{memory,characterBase:w.base,revalidate:(source,envelope)=>host.current(source,envelope,{self})})})([w.entry],w.scope)}else{const rows=review.load(w.workspace);result=review.rollback(rows,rows[0].id);if(!result.error)review.save(w.workspace,result.items)}console.log(JSON.stringify(result));`
 const p=spawnSync(process.execPath,['-e',script,w.fixture,app,action],{encoding:'utf8'});assert.equal(p.status,0,p.stderr);return JSON.parse(p.stdout.trim().split('\n').at(-1))
}
for(const mode of ['automatic','manual'])test(`${mode} target commit then lost review receipt retains original preimage after process restart and rolls back only that source`,t=>{
 const w=world(t);let first
 if(mode==='manual'){const pending=review.enqueue([],w.entry);review.save(w.workspace,pending.items);first=failAppliedReceipt(()=>manual(w)(null,pending.item.id,'approve'))}
 else first=failAppliedReceipt(w.enqueue)
 assert.equal(first.ok,false);let row=review.load(w.workspace)[0]
 assert.equal(row.status,'approved');assert.equal(row.sourceCommit.before.content,w.before,'preimage must already be durable before target commit')
 assert.equal(memory.get(w.roleId).events.filter(e=>e.sourceKey).length,1)
 memory.addEvent(w.roleId,{text:'Later unrelated memory',importance:4})
 const retry=child(w,'retry');assert.equal(retry.committed,1)
 row=review.load(w.workspace)[0];assert.equal(row.status,'applied');assert.equal(row.before[0].content,w.before)
 assert.equal(memory.get(w.roleId).events.filter(e=>e.sourceKey).length,1)
 const again=w.enqueue();assert.equal(again.committed,0);assert.equal(review.load(w.workspace)[0].before[0].content,w.before)
 const rolled=child(w,'rollback');assert.equal(rolled.error,undefined)
 const events=memory.get(w.roleId).events;assert.equal(events.filter(e=>e.sourceKey).length,0);assert.ok(events.some(e=>e.text==='Earlier independent memory'));assert.ok(events.some(e=>e.text==='Later unrelated memory'))
})
test('source rollback refuses a changed source event instead of overwriting subsequent edits',t=>{
 const w=world(t);assert.equal(w.enqueue().committed,1);const doc=memory.get(w.roleId),event=doc.events.find(e=>e.sourceKey);event.text='Externally corrected memory';fs.writeFileSync(w.target,JSON.stringify(doc));const before=fs.readFileSync(w.target,'utf8')
 const rows=review.load(w.workspace),result=review.rollback(rows,rows[0].id);assert.equal(result.error,'source-rollback-conflict');assert.equal(fs.readFileSync(w.target,'utf8'),before);assert.equal(rows[0].status,'applied')
})
test('source rollback does not erase a later explicit revocation of its target memory',t=>{
 const w=world(t);assert.equal(w.enqueue().committed,1);const event=memory.get(w.roleId).events.find(e=>e.sourceKey);memory.removeEvent(w.roleId,event.seq)
 const before=fs.readFileSync(w.target,'utf8'),rows=review.load(w.workspace),result=review.rollback(rows,rows[0].id)
 assert.equal(result.error,'source-rollback-conflict');assert.equal(fs.readFileSync(w.target,'utf8'),before)
})
for(const [label,change] of [['unknown version',c=>{c.schema='unknown-v2'}],['tampered source key',c=>{c.sourceKey='0'.repeat(64)}]])test(`${label} in prepared commit never mutates the target`,t=>{
 const w=world(t);failAppliedReceipt(w.enqueue);const rows=review.load(w.workspace);assert.ok(rows[0].sourceCommit);change(rows[0].sourceCommit);review.save(w.workspace,rows);const before=fs.readFileSync(w.target,'utf8'),result=w.enqueue();assert.equal(result.committed,0);assert.equal(fs.readFileSync(w.target,'utf8'),before)
})
test('withdrawn current source remains rejected after a prepared target commit and cannot be marked applied',t=>{
 const w=world(t);failAppliedReceipt(w.enqueue);self.appendEvent(w.workspace,{kind:'narration',text:'Another independent event'})
 // Existing event correction changes the exact source snapshot rather than silently minting a new fact.
 const dir=path.join(w.workspace,'self','events'),file=fs.readdirSync(dir).map(n=>path.join(dir,n)).find(f=>fs.readFileSync(f,'utf8').includes('那双鞋'));let text=fs.readFileSync(file,'utf8');fs.writeFileSync(file,text.replace('那双鞋','别的物件'))
 const before=fs.readFileSync(w.target,'utf8'),result=w.enqueue();assert.equal(result.committed,0);assert.equal(review.load(w.workspace)[0].status,'approved');assert.equal(fs.readFileSync(w.target,'utf8'),before)
})
test('failed durable preimage preparation never reaches the target sink',t=>{
 const w=world(t),original=review.save;let rejected=false
 review.save=(workspace,rows)=>{if(rows.some(row=>row.sourceCommit)&&!rejected){rejected=true;throw Error('preimage save failed')};return original(workspace,rows)}
 let result;try{result=w.enqueue()}finally{review.save=original}
 assert.equal(result.committed,0);assert.equal(fs.readFileSync(w.target,'utf8'),w.before);assert.notEqual(review.load(w.workspace)[0].status,'applied')
 assert.equal(w.enqueue().committed,1);assert.equal(review.load(w.workspace)[0].before[0].content,w.before)
})
test('a legacy interrupted approval without a preimage cannot claim an existing source as its original snapshot',t=>{
 const w=world(t);assert.equal(w.enqueue().committed,1);const first=review.load(w.workspace)[0],initial=fs.readFileSync(w.target,'utf8')
 // A recovered historical review can encounter an already existing exact source.
 const other={...first,id:first.id+'-second',status:'approved'};delete other.sourceCommit;delete other.before;delete other.appliedAt;review.save(w.workspace,[first,other])
 const receipt=applier(w)(other,w.scope);assert.equal(receipt.committed,false);assert.equal(receipt.reason,'source-preimage-unavailable');assert.equal(other.sourceCommit,undefined)
 assert.equal(review.load(w.workspace).find(row=>row.id===other.id).status,'approved');assert.equal(fs.readFileSync(w.target,'utf8'),initial)
})
