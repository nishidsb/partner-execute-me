'use strict'
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path'),{pathToFileURL}=require('node:url')
const source=require('../src/shared/memorySource.cjs'),root=path.resolve(__dirname,'..'),imp=p=>import(pathToFileURL(path.join(root,'src/assistant/core',p)).href)
async function setup(t){
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'ryza-core-source-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}))
 const cfg=await imp('config.js');cfg.initDataDir(dir)
 return{dir,cfg,...await imp('memory/memoryStore.js'),file:role=>path.join(dir,'memory',role+'.json')}
}
function envelope(dir,role,text,{origin='user-utterance',world='user-report',at=1700000000000,ref='actual-source-1'}={}){
 return source.create({roleId:role,workspace:path.join(dir,'workspaces',role),jobId:'isolated-core-job',policy:'reported-content',
  sources:[{id:'s1',origin,world,subject:origin==='user-utterance'?'user':role,at,recordRef:ref,text}]})
}
function seed(memory,role,at=Date.now()){
 for(let i=0;i<4;i++)memory.extractTurn(role,'这一轮聊天编号'+i,'故事里，我收到了一双不合脚的鞋。',at+i)
}

test('actual extractTurn stores an assistant story as attributed utterance; actual Session consumes that world',async t=>{
 const {memory,dir}=await setup(t),role='story',text='故事里，我收到了一双不合脚的鞋。'
 memory.extractTurn(role,'',text,Date.now())
 const list=memory.list(role);assert.equal(list.length,1)
 const f=list[0];assert.equal(f.cat,'source-memory');assert.equal(f.world,'utterance');assert.equal(f.contentFactVerified,false)
 assert.ok(f.memorySource.sources[0].revision.includes('delivery-unconfirmed'))
 assert.ok(f.text.includes('已生成/记录的角色回复（未证明送达）')&&f.text.includes(text));assert.notEqual(f.text,text.replace(/。$/,''))
 assert.equal(source.validate(f.memorySource,{roleId:role,workspace:path.join(dir,'workspaces',role)}).ok,true)
 const shown=memory.recallForPrompt(role,'鞋',8).map(f=>f.shown).join('\n');assert.ok(shown.includes('已生成/记录的角色回复（未证明送达）')&&shown.includes('故事里'))
 const {Session}=await imp('core/session.js');const session=new Session({id:role,name:'隔离角色',persona:'',worldInfo:[]})
 const actual=session.buildSystem('还记得那双鞋吗');assert.ok(actual.includes('已生成/记录的角色回复（未证明送达）')&&actual.includes('故事里'),actual)
 assert.ok(!list.some(f=>f.cat==='fact'))
})

test('full user context survives a selected phrase; user-report and character utterance do not merge',async t=>{
 const {memory}=await setup(t),role='worlds',text='如果是在故事里，我收到了一双鞋，但这不是真实经历。'
 memory.extractTurn(role,text,text,Date.now())
 const rows=memory.list(role);assert.equal(rows.length,2)
 assert.deepEqual(new Set(rows.map(f=>f.world)),new Set(['user-report','utterance']))
 for(const f of rows){assert.ok(f.text.includes('如果是在故事里')&&f.text.includes('这不是真实经历'));assert.equal(f.contentFactVerified,false)
  if(f.world==='utterance')assert.ok(f.memorySource.sources[0].revision.includes('delivery-unconfirmed'))
  else assert.equal(f.memorySource.sources[0].revision,'user-input')
 }
 const before=JSON.stringify(rows)
 // Exact replay is not a second independent source or reinforcement.
 memory.extractTurn(role,text,text,rows[0].at)
 assert.equal(JSON.stringify(memory.list(role)),before)
})

test('user quote keeps narrative context even when selection cleaning removes markup blocks',async t=>{
 const {memory}=await setup(t),role='raw-user',raw='<think>这是故事片段，不是我的现实经历。</think>我收到了一双不合脚的鞋。'
 memory.extractTurn(role,raw,'',Date.now())
 const f=memory.list(role)[0];assert.equal(f.world,'user-report');assert.ok(f.text.includes(raw));assert.equal(f.memorySource.sources[0].text,raw)
})

test('consolidated proposal can select source salience but cannot invent its literal quote or event date',async t=>{
 const {dir,memory,mergeCandidate}=await setup(t),role='bound'
 const original='如果以后有空，我想写一篇关于修鞋铺的故事；现在没有买鞋。',at=Date.parse('2026-10-31T12:00:00+08:00')
 const env=envelope(dir,role,original,{at})
 const added=mergeCandidate(role,[{category:'fact',importance:5,text:'用户刚买了一双鞋，已经放在桌上',date:'2099-01-01',sourceRefs:[{source:'s1',quote:'现在没有买鞋'}]}],Date.parse('2026-11-29T12:00:00+08:00'),{memorySource:env})
 assert.equal(added.length,1);assert.equal(added[0].cat,'source-memory');assert.equal(added[0].world,'user-report')
 assert.equal(added[0].date,'2026-10-31');assert.ok(added[0].text.includes(original));assert.ok(!added[0].text.includes('已经放在桌上'))
 assert.ok(added[0].modelInterpretation.includes('已经放在桌上'));assert.equal(added[0].contentFactVerified,false)
 const old=memory.list(role)[0]
 assert.equal(mergeCandidate(role,[{text:'换种说法：用户得到了鞋',sourceRefs:[{source:'s1',quote:original}]}],Date.now(),{memorySource:env}).length,0)
 assert.deepEqual(memory.list(role)[0],old,'same ancestry does not gain hits/strength from another summary')
})

test('missing, unknown, tampered and wrong-role source claims remain unverified insights, not fact/promise',async t=>{
 const {dir,memory,mergeCandidate}=await setup(t),role='invalid',env=envelope(dir,role,'用户说这只是故事。')
 const bad=JSON.parse(JSON.stringify(env));bad.sources[0].text='伪造后的来源'
 const entries=[
  {text:'无来源提案',category:'promise'},
  {text:'未知版本提案',category:'fact',memorySource:{...env,schema:'future'},sourceRefs:[{source:'s1',quote:'故事'}]},
  {text:'篡改来源提案',category:'fact',memorySource:bad,sourceRefs:[{source:'s1',quote:'来源'}]},
  {text:'缺失引用提案',category:'fact',memorySource:env},
  {text:'异角来源提案',category:'fact',memorySource:envelope(dir,'another','别的角色的原话'),sourceRefs:[{source:'s1',quote:'原话'}]}
 ]
 const rows=mergeCandidate(role,entries);assert.equal(rows.length,5);assert.ok(rows.every(f=>f.cat==='insight'&&f.contentFactVerified===false))
 const actual=memory.recallForPrompt(role,'提案',10).map(f=>f.shown).join('\n');assert.ok(actual.includes('模型回想，来源未证实'))
 assert.ok(!memory.list(role).some(f=>['fact','promise'].includes(f.cat)))
})

test('actual consolidation preserves original sources; invented summary is not an independent fact source',async t=>{
 const {memory,file}=await setup(t),role='consolidate';seed(memory,role)
 const before=memory.list(role),phantom='她的桌上有一双不合脚的鞋';let calls=0,lastInput
 const result=await memory.maybeConsolidate(role,{complete:async messages=>{
  if(++calls===1)return JSON.stringify({summary:phantom})
  const input=JSON.parse(messages[1].content)
  lastInput=input
  assert.ok(input.typed_sources.every(s=>!s.text.includes(phantom)))
  const s=input.typed_sources.find(s=>s.origin==='character-utterance')
  return JSON.stringify({entries:[{category:'fact',text:phantom,sourceRefs:[{source:s.id,quote:s.text}]}]})
 }})
 assert.ok(result)
 if(result.added!==0)fs.writeFileSync(path.join(root,'work/memory-09841-core-duplicate-diagnostic.json'),JSON.stringify({before,after:memory.list(role),lastInput,result},null,2))
 assert.equal(result.added,0,'the existing original utterance is not an independent new occurrence')
 assert.deepEqual(memory.list(role),before)
 const doc=JSON.parse(fs.readFileSync(file(role),'utf8'));assert.equal(doc.pending.length,0);assert.ok(doc.recent[0].memorySource)
 assert.equal(doc.recent[0].contentFactVerified,false)
 const recent=memory.recent(role,1)[0];assert.ok(recent.text.includes('未逐项证实')&&recent.text.includes(phantom))
 seed(memory,role,Date.now()+1000);calls=0
 await memory.maybeConsolidate(role,{complete:async messages=>{
  if(++calls===1)return JSON.stringify({summary:'再次整理了先前的故事讨论'})
  const input=JSON.parse(messages[1].content);assert.ok(input.typed_sources.every(s=>!s.text.includes(phantom)))
  return JSON.stringify({entries:[]})
 }})
})

test('source changes or data-directory switch during await refuse consolidation commit and retain original pending',async t=>{
 const {memory,file,cfg,dir}=await setup(t),role='scope';seed(memory,role)
 const before=JSON.parse(fs.readFileSync(file(role),'utf8'))
 let calls=0
 const result=await memory.maybeConsolidate(role,{complete:async()=>{
  calls++;const changed=JSON.parse(fs.readFileSync(file(role),'utf8'));changed.pending[0].u='被更改的待办';fs.writeFileSync(file(role),JSON.stringify(changed))
  return JSON.stringify({summary:'不应提交'})
 }})
 assert.equal(result,null);assert.equal(calls,1);assert.equal(JSON.parse(fs.readFileSync(file(role),'utf8')).recent.length,0)
 fs.writeFileSync(file(role),JSON.stringify(before))
 const other=fs.mkdtempSync(path.join(os.tmpdir(),'ryza-core-other-'));t.after(()=>fs.rmSync(other,{recursive:true,force:true}))
 const switched=await memory.maybeConsolidate(role,{complete:async()=>{cfg.initDataDir(other);return JSON.stringify({summary:'不能跨目录提交'})}})
 assert.equal(switched,null);assert.ok(!fs.existsSync(path.join(other,'memory',role+'.json')))
 cfg.initDataDir(dir);assert.equal(JSON.parse(fs.readFileSync(file(role),'utf8')).pending.length,4)
})

test('new binding markers fail closed after reload; legacy assistant/model entries remain visible with attribution',async t=>{
 const {memory,file,dir}=await setup(t),role='reload'
 memory.extractTurn(role,'','故事里，我收到了一双鞋。',Date.now())
 const doc=JSON.parse(fs.readFileSync(file(role),'utf8'));doc.facts[0].memorySource.schema='unknown-v2'
 doc.facts.push({id:'old-assistant',seq:100,cat:'fact',text:'旧角色说房间里有鞋',source:'ledger:assistant',at:Date.now(),importance:5})
 doc.facts.push({id:'old-summary',seq:101,cat:'fact',text:'旧模型说用户买了鞋',source:'consolidated',at:Date.now(),importance:5})
 fs.writeFileSync(file(role),JSON.stringify(doc))
 const text=memory.recallForPrompt(role,'鞋',8).map(f=>f.shown).join('\n')
 assert.ok(text.includes('来源绑定无效')&&text.includes('旧角色发言的提炼，未证实亲历')&&text.includes('旧模型整理，来源未绑定'),text)
 assert.equal(source.validate(doc.facts[0].memorySource,{roleId:role,workspace:path.join(dir,'workspaces',role)}).ok,false)
})

test('direct changed praise rule remains current after assistant fiction and unbound consolidation',async t=>{
 const {memory,mergeCandidate}=await setup(t),role='praise',old='夸奖前先通知我',fresh='以后夸奖不用提前通知，可以直接夸奖'
 memory.add(role,old,{cat:'promise',importance:5});memory.observeUser(role,fresh,{source:'user:chat'})
 memory.extractTurn(role,'“夸奖前先通知我”只是故事里的台词。','故事里，我答应夸奖前先通知我。')
 mergeCandidate(role,[{text:old,category:'promise',importance:5}])
 const shown=memory.recallForPrompt(role,'夸奖',12).map(f=>f.shown).join('\n')
 assert.ok(shown.includes(fresh));assert.ok(!memory.list(role).some(f=>f.text===old&&f.status!=='superseded'))
 assert.ok(!shown.split('\n').some(line=>line===old))
})
