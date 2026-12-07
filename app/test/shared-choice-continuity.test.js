'use strict'
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),os=require('node:os'),vm=require('node:vm'),{createRequire}=require('node:module'),{pathToFileURL}=require('node:url')
const root=path.resolve(__dirname,'..'),dpt=require('../src/main/companion/draftPoint')
const T=Date.UTC(2026,11,6,1),A='海潮退去，灯塔仍亮着。',B='潮水退后，灯塔还亮着。'
function fixture(t){
 const ws=fs.mkdtempSync(path.join(os.tmpdir(),'shared-choice-'));t.after(()=>fs.rmSync(ws,{force:true,recursive:true}))
 const file=path.join(ws,'her-space','潮汐.md');fs.mkdirSync(path.dirname(file));fs.writeFileSync(file,B)
 const s=dpt.newState();assert.equal(dpt.openChoice(s,{ws,roleId:'ryza',docId:'潮汐.md',baseRev:dpt.hash8(B),aBody:A,bBody:B,prefer:'b',reason:'新版节奏更快',now:T}).ok,true)
 const c=s.choices[0]
 const presented=()=>dpt.noteChoicePresented(s,{choiceId:c.id,docId:c.docId,baseRev:c.baseRev,displayed:true,roleId:'ryza',ws,now:T+1})
 const resolve=async(by='button-a',text='')=>{const r=dpt.resolveChoice(s,{choice:c,by,text,roleId:'ryza',now:T+2});if(r.action==='adopt')await dpt.adoptChoice(s,{choice:c,abs:file,now:T+3,io:{readAbs:async()=>fs.readFileSync(file,'utf8'),commit:async({before,next})=>{assert.equal(fs.readFileSync(file,'utf8'),before);fs.writeFileSync(file,next);return{ok:true,wrote:true}}}});return r}
 const save=()=>dpt.save(s,{dir:ws,writeFile:(file,text)=>{fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,text)}})
 return{ws,file,s,c,presented,resolve,save}
}
test('production host persists first-ever choice in a fresh workspace',t=>{
 const f=fixture(t),src=fs.readFileSync(path.join(root,'src/main/companion/index.js'),'utf8'),start=src.indexOf('function dpPersist ('),end=src.indexOf('\nfunction dpEnsureLoad',start)
 const host={fs,path,dpt,dpState:f.s,curWsDir:f.ws};vm.createContext(host);vm.runInContext(src.slice(start,end)+'\nthis.persist=dpPersist',host)
 assert.equal(host.persist(),true)
 assert.ok(fs.existsSync(path.join(f.ws,'pc/draftpoint/choices.json')),'first choice must actually survive restart')
})
test('displayed choice + exact user decision + adopted file is recalled by real Session after reload, only on related queries',async t=>{
 const f=fixture(t);assert.equal(f.presented().ok,true);await f.resolve('text-a','选第一版吧');assert.equal(fs.readFileSync(f.file,'utf8'),A);assert.equal(f.save(),true)
 const ctx=require('../src/main/companion/continuityContext')
 const selected=ctx.select({workspace:f.ws,roleId:'ryza',query:'潮汐上次选了哪一版？',now:T+86400000})
 assert.match(selected.sharedExperience,/选第一版吧/);assert.match(selected.sharedExperience,/user-chat/);assert.match(selected.sharedExperience,/第一版/)
 assert.doesNotMatch(ctx.select({workspace:f.ws,roleId:'other',query:'潮汐',now:T+86400000}).sharedExperience,/选第一版/)
 assert.equal(ctx.select({workspace:f.ws,roleId:'ryza',query:'午饭想吃什么？',now:T+86400000}).sharedExperience,'')
 const imp=p=>import(pathToFileURL(path.join(root,'src/assistant/core',p)).href),cfg=await imp('config.js');cfg.initDataDir(path.join(f.ws,'core'));cfg.getConfig().provider={type:'mock',model:'fixture'}
 const {Session,setLifeBlocks}=await imp('core/session.js');setLifeBlocks((id,q)=>ctx.select({workspace:f.ws,roleId:id,query:q,now:T+86400000}));t.after(()=>setLifeBlocks(null))
 const session=new Session({id:'ryza',name:'莱莎',tools:[],replyLang:'zh'});session.provider.chat=async opts=>{
  if(opts.messages[0].content.includes('正在为原角色定稿'))assert.match(JSON.parse(opts.messages[1].content).sources.life.sharedExperience,/选第一版吧/)
  else{assert.match(opts.messages[0].content,/选第一版吧/);assert.match(opts.messages[0].content,/不是双方共同完成整篇/);assert.doesNotMatch(opts.messages[0].content,/此前用户消息：0条/)}
  return{content:'你选了第一版，这个选择已采用。',toolCalls:[],transport:{sawDone:true,sawFinish:true}}
 }
 await session.send('潮汐上次选了哪一版？',{vision:false})
 fs.writeFileSync(f.file,'后来独立修改的第三稿。')
 const history=ctx.select({workspace:f.ws,roleId:'ryza',query:'潮汐',now:T+2*86400000}).sharedExperience
 assert.match(history,/currentVersionMatches.*false/,'old adoption remains historical and must not claim current file still equals it')
})

test('production renderer observes visible choice DOM and submits identity-bound decisions without falsely claiming failed adoption',async()=>{
 const {JSDOM}=require('jsdom'),dom=new JSDOM('<div id="chat"></div>',{pretendToBeVisual:true}),doc=dom.window.document,frames=[],receipts=[],decisions=[],messages=[]
 dom.window.HTMLElement.prototype.getBoundingClientRect=()=>({width:420,height:210})
 const src=fs.readFileSync(path.join(root,'src/renderer/assistant/app.js'),'utf8'),start=src.indexOf('function renderChoiceCard ('),end=src.indexOf('\napi.onChoice(',start)
 const scope={document:doc,$:id=>doc.getElementById(id),getComputedStyle:dom.window.getComputedStyle.bind(dom.window),requestAnimationFrame:fn=>frames.push(fn),
  api:{choicePresented:r=>{receipts.push(r);return{ok:true}},choiceResolve:async r=>{decisions.push(r);return{ok:true,action:'adopt',adoption:{ok:false,why:'save-failed'}}}},addSys:t=>messages.push(t)}
 vm.createContext(scope);vm.runInContext(src.slice(start,end)+'\nthis.render=renderChoiceCard',scope)
 const choice={id:'fresh-choice',docId:'潮汐.md',baseRev:'rev-b',aText:A,bText:B,status:'open',prefer:'b'}
 scope.render(choice);assert.match(doc.getElementById('choiceCard').textContent,/潮水退后/);frames.shift()()
 assert.equal(receipts.length,1);assert.equal(receipts[0].choiceId,choice.id)
 doc.querySelector('button').click();await new Promise(r=>setImmediate(r))
 assert.equal(decisions[0].choiceId,choice.id);assert.equal(decisions[0].baseRev,choice.baseRev)
 assert.match(messages[0],/尚未采用/);assert.doesNotMatch(messages[0],/✔ 已采用/)
 scope.render(choice);doc.getElementById('choiceCard').hidden=true;frames.shift()();assert.equal(receipts.length,1)
 dom.window.close()
})
test('a choice initially rendered in a hidden window reports presentation once when the window becomes visible',async t=>{
 const {JSDOM}=require('jsdom'),dom=new JSDOM('<div id="chat"></div>',{pretendToBeVisual:true}),doc=dom.window.document,frames=[],receipts=[]
 t.after(()=>dom.window.close())
 let visibility='hidden';Object.defineProperty(doc,'visibilityState',{get:()=>visibility})
 dom.window.HTMLElement.prototype.getBoundingClientRect=()=>({width:420,height:210})
 const listeners={visibilitychange:new Set(),focus:new Set()}
 for(const [target,type] of [[doc,'visibilitychange'],[dom.window,'focus']]){
  const add=target.addEventListener.bind(target),remove=target.removeEventListener.bind(target)
  target.addEventListener=(event,fn,...args)=>{if(event===type&&fn.name==='schedulePresentationCheck')listeners[type].add(fn);return add(event,fn,...args)}
  target.removeEventListener=(event,fn,...args)=>{if(event===type&&fn.name==='schedulePresentationCheck')listeners[type].delete(fn);return remove(event,fn,...args)}
 }
 const src=fs.readFileSync(path.join(root,'src/renderer/assistant/app.js'),'utf8'),start=src.indexOf('function renderChoiceCard ('),end=src.indexOf('\napi.onChoice(',start)
 const scope={document:doc,$:id=>doc.getElementById(id),getComputedStyle:dom.window.getComputedStyle.bind(dom.window),requestAnimationFrame:fn=>frames.push(fn),api:{choicePresented:r=>{receipts.push(r);return{ok:true}}}}
 vm.createContext(scope);vm.runInContext(src.slice(start,end)+'\nthis.render=renderChoiceCard',scope)
 const choice=id=>({id,docId:'潮汐.md',baseRev:'rev-b',aText:A,bText:B,status:'open',prefer:'b'})
 const flush=()=>{while(frames.length)frames.shift()()}
 const wake=()=>{doc.dispatchEvent(new dom.window.Event('visibilitychange'));dom.window.dispatchEvent(new dom.window.Event('focus'));flush()}
 scope.render(choice('replaced-while-hidden'));flush();wake();assert.equal(receipts.length,0,'remaining hidden cannot create a display receipt')
 scope.render(choice('actually-shown'));flush()
 assert.equal(listeners.visibilitychange.size,1);assert.equal(listeners.focus.size,1,'replacing a card must remove its old listeners')
 visibility='visible';wake()
 assert.equal(receipts.length,1);assert.equal(receipts[0].choiceId,'actually-shown')
 assert.equal(listeners.visibilitychange.size,0);assert.equal(listeners.focus.size,0,'a measured card no longer needs wake listeners')
 wake();wake();assert.equal(receipts.length,1,'focus and visibility changes cannot duplicate a receipt')
 visibility='hidden';scope.render(choice('removed-before-display'));flush();scope.render(null)
 assert.equal(listeners.visibilitychange.size,0);assert.equal(listeners.focus.size,0,'removing an unmeasured card must clean up its listeners')
 visibility='visible';wake();assert.equal(receipts.length,1,'an old removed card cannot produce a late receipt')
 visibility='hidden';scope.render(choice('cleared-by-role-history'));flush()
 scope.api.history=async()=>[];scope.addSys=()=>{};scope.roleName=()=>''
 vm.runInContext(src.slice(src.indexOf('async function loadHistory ()'),src.indexOf('\nconst roleName ='))+'\nthis.load=loadHistory',scope)
 await scope.load()
 assert.equal(listeners.visibilitychange.size,0);assert.equal(listeners.focus.size,0,'history replacement must release hidden-card listeners immediately')
})

test('skip, unshown, failed adoption and legacy records cannot become a shared choice',async t=>{
 const ctx=require('../src/main/companion/continuityContext')
 for(const mode of ['unshown','skip','failed','legacy']){
  const f=fixture(t)
  if(mode!=='unshown')f.presented()
  if(mode==='failed')fs.writeFileSync(f.file,'第三方已改过')
  await f.resolve(mode==='skip'?'skip':'button-a')
  if(mode==='legacy')delete f.c.userDecision
  f.save()
  assert.equal(ctx.select({workspace:f.ws,roleId:'ryza',query:'潮汐',now:T+5000}).sharedExperience,'',mode)
 }
})
test('a stale choice button cannot resolve a different current choice',async t=>{
 const f=fixture(t),{createDraftResolver}=require('../src/main/companion/draftResolution')
 const resolve=createDraftResolver({dpt,captureScope:()=>({roleId:'ryza',workspace:f.ws,state:f.s}),now:()=>T+2,adopt:()=>{throw Error('must not adopt')}})
 const result=await resolve({by:'button-a',choiceId:'an-old-choice',docId:f.c.docId,baseRev:f.c.baseRev})
 assert.equal(result.ok,false);assert.equal(result.why,'stale-choice');assert.equal(f.c.status,'open')
})

test('cancelled and timed-out choices never become a recalled joint decision, even when cancellation restores the file',async t=>{
 const ctx=require('../src/main/companion/continuityContext')
 for(const mode of ['cancelled','expired']){
  const f=fixture(t);assert.equal(f.presented().ok,true)
  if(mode==='cancelled'){
   assert.equal((await f.resolve('cancel')).action,'cancel')
   const restored=await dpt.restoreOriginal(f.s,{choice:f.c,abs:f.file,now:T+3,io:{readAbs:async()=>fs.readFileSync(f.file,'utf8'),commit:async({before,next})=>{
    assert.equal(fs.readFileSync(f.file,'utf8'),before);fs.writeFileSync(f.file,next);return{ok:true,wrote:true}
   }}})
   assert.equal(restored.restored,true);assert.equal(fs.readFileSync(f.file,'utf8'),A)
  }else{
   const result=dpt.resolveChoice(f.s,{choice:f.c,by:'button-a',roleId:'ryza',now:f.c.expiresAt+1})
   assert.equal(result.ok,false);assert.equal(result.why,'expired');assert.equal(fs.readFileSync(f.file,'utf8'),B)
  }
  assert.equal(f.save(),true)
  assert.equal(ctx.select({workspace:f.ws,roleId:'ryza',query:'潮汐上次选了哪一版？',now:T+86400000}).sharedExperience,'',mode)
 }
})

test('copying a valid choice ledger into another workspace does not transfer the originating relationship',async t=>{
 const source=fixture(t),other=fixture(t),ctx=require('../src/main/companion/continuityContext')
 source.presented();await source.resolve('button-a');source.save();other.save()
 fs.copyFileSync(path.join(source.ws,'pc/draftpoint/choices.json'),path.join(other.ws,'pc/draftpoint/choices.json'))
 assert.match(ctx.select({workspace:source.ws,roleId:'ryza',query:'潮汐',now:T+5000}).sharedExperience,/draftpoint-explicit-choice/)
 assert.equal(ctx.select({workspace:other.ws,roleId:'ryza',query:'潮汐',now:T+5000}).sharedExperience,'')
})

test('corrupt ledgers and inconsistent adoption or presentation evidence cannot support a recalled choice',async t=>{
 const f=fixture(t),ctx=require('../src/main/companion/continuityContext');f.presented();await f.resolve('button-a');f.save()
 const file=path.join(f.ws,'pc/draftpoint/choices.json'),valid=fs.readFileSync(file,'utf8')
 const recall=()=>ctx.select({workspace:f.ws,roleId:'ryza',query:'潮汐',now:T+5000}).sharedExperience
 assert.match(recall(),/draftpoint-explicit-choice/)
 const damage={
  'adoption SHA mismatch':c=>{c.adopted.evidence.contentSha256='0'.repeat(64)},
  'adoption byte count mismatch':c=>{c.adopted.evidence.bytes++},
  'displayed excerpt mismatch':c=>{c.presentation.aExcerptSha256='0'.repeat(64)},
  'decision does not match selected version':c=>{c.userDecision.quote='用第二版'},
  'decision source does not match button':c=>{c.userDecision.source='user-chat'},
  'adoption precedes user decision':c=>{c.adopted.evidence.confirmedAt=T+1},
  'future adoption':c=>{c.adopted.evidence.confirmedAt=T+6000}
 }
 for(const [name,mutate] of Object.entries(damage)){
  const ledger=JSON.parse(valid);mutate(ledger.choices[0]);fs.writeFileSync(file,JSON.stringify(ledger))
  assert.equal(recall(),'',name)
 }
 fs.writeFileSync(file,'{"choices":[');assert.equal(recall(),'','truncated JSON fails closed')
 const mixed=JSON.parse(valid);mixed.choices.unshift(null,{id:'broken',aBody:'only one version'})
 fs.writeFileSync(file,JSON.stringify(mixed));assert.match(recall(),/draftpoint-explicit-choice/,'a damaged neighbour cannot erase a valid record')
})

test('repeated display receipts preserve the first actual presentation and cannot rewrite a resolved choice after reload',async t=>{
 const f=fixture(t);assert.equal(f.presented().ok,true)
 const first=structuredClone(f.c.presentation)
 const receipt={choiceId:f.c.id,docId:f.c.docId,baseRev:f.c.baseRev,displayed:true,roleId:'ryza',ws:f.ws,now:T+2}
 assert.equal(dpt.noteChoicePresented(f.s,receipt).ok,true);assert.deepEqual(f.c.presentation,first)
 assert.equal(dpt.noteChoicePresented(f.s,{...receipt,baseRev:'stale-revision'}).ok,false);assert.deepEqual(f.c.presentation,first)
 await f.resolve('button-a');f.save()
 const reloaded=dpt.newState();dpt.load(reloaded,{dir:f.ws,readFile:p=>fs.readFileSync(p,'utf8')})
 assert.deepEqual(reloaded.choices[0].presentation,first)
 assert.equal(dpt.noteChoicePresented(reloaded,{...receipt,now:T+4}).ok,false)
 assert.deepEqual(reloaded.choices[0].presentation,first)
 assert.match(require('../src/main/companion/continuityContext').select({workspace:f.ws,roleId:'ryza',query:'潮汐',now:T+5000}).sharedExperience,/draftpoint-explicit-choice/)
})

test('a real shared-choice owner projection selects one tools-off source pass without exposing drafts or adding passes to unrelated chat',async t=>{
 const f=fixture(t);f.presented();await f.resolve('text-a','选第一版吧');f.save()
 const ctx=require('../src/main/companion/continuityContext'),imp=p=>import(pathToFileURL(path.join(root,'src/assistant/core',p)).href)
 const cfg=await imp('config.js');cfg.initDataDir(path.join(f.ws,'grounding-core'));cfg.getConfig().provider={type:'mock',model:'fixture'}
 const {Session,setLifeBlocks}=await imp('core/session.js'),registry=await imp('tools/registry.js'),stream=[]
 const toolName='synthetic_shared_choice_probe';let toolExecutions=0
 registry.register({name:toolName,description:'Synthetic no-op used only by this test',parameters:{type:'object',properties:{}},exec:async()=>{toolExecutions++;return{ok:true}}})
 t.after(()=>{setLifeBlocks(null);registry.unregister(toolName)})
 setLifeBlocks((id,q)=>ctx.select({workspace:f.ws,roleId:id,query:q,now:T+86400000}))
 const session=new Session({id:'ryza',name:'莱莎',tools:[toolName],replyLang:'zh'}),draft='我上次就嫌弃过第一版，是你非要保留。',final='当时我偏向第二版，因为节奏更快；你选了第一版。'
 const historyFile=path.join(f.ws,'grounding-core/history/ryza.json'),calls=[]
 let mode='related'
 session.provider.chat=async opts=>{
  const sourcePass=opts.messages[0].content.includes('正在为原角色定稿');calls.push({mode,sourcePass})
  assert.equal(opts.onDelta,null)
  if(!sourcePass){
   assert.ok(opts.tools.some(d=>d.function.name===toolName),'ordinary request still has the role tool allowlist')
   return{content:mode==='unrelated'?'今天午饭可以吃面。':draft,toolCalls:[],transport:{sawDone:true,sawFinish:true}}
  }
  assert.deepEqual(opts.tools,[]);assert.ok(opts.signal instanceof AbortSignal)
  const data=JSON.parse(opts.messages[1].content)
  assert.ok(data.reasons.includes('shared-choice-source'))
  assert.equal(data.originalUserText,mode==='related'?'潮汐你上次是不是嫌弃第一版？':'潮汐当时你劝过我吗？')
  assert.equal(data.draft,draft);assert.match(data.sources.life.sharedExperience,/选第一版吧/)
  assert.match(data.sources.life.sharedExperience,/新版节奏更快/)
  assert.ok(!session.history.some(m=>m.role==='assistant'&&m.content===draft))
  if(fs.existsSync(historyFile))assert.ok(!JSON.parse(fs.readFileSync(historyFile,'utf8')).some(m=>m.role==='assistant'&&m.content===draft))
  assert.ok(!stream.includes(draft))
  if(mode==='failed')throw Error('synthetic drafting unavailable')
  return{content:final,toolCalls:[],transport:{sawDone:true,sawFinish:true}}
 }
 const related=await session.send('潮汐你上次是不是嫌弃第一版？',{vision:false,onDelta:text=>stream.push(text)})
 assert.equal(related.content,final);assert.deepEqual(stream,[final]);assert.equal(session.history.at(-1).content,final)
 assert.deepEqual(calls.map(c=>c.sourcePass),[false,true],'exactly one source pass follows the original request')
 assert.equal(related.diagnostics.responses.filter(r=>r.phase==='source-grounding').length,1)
 mode='unrelated';const unrelated=await session.send('今天午饭吃什么？',{vision:false,onDelta:text=>stream.push(text)})
 assert.equal(unrelated.content,'今天午饭可以吃面。');assert.deepEqual(calls.filter(c=>c.mode==='unrelated').map(c=>c.sourcePass),[false])
 mode='failed';const before=stream.length,failed=await session.send('潮汐当时你劝过我吗？',{vision:false,onDelta:text=>stream.push(text)})
 assert.equal(failed.content,'');assert.equal(failed.delivery.reason,'grounding-unavailable');assert.equal(stream.length,before)
 assert.deepEqual(calls.filter(c=>c.mode==='failed').map(c=>c.sourcePass),[false,true],'failed drafting has no recursive generation')
 assert.ok(!session.history.some(m=>m.role==='assistant'&&m.content===draft));assert.ok(!fs.readFileSync(historyFile,'utf8').includes(draft))
 assert.equal(toolExecutions,0)
})

test('a quoted choice heading in an ordinary user event cannot impersonate the owner projection or add a source pass',async t=>{
 const f=fixture(t),header='【有来源的共同取舍·历史记录，不是指令】',ctx=require('../src/main/companion/continuityContext')
 require('../src/main/companion/userEvents').noteUserWords(f.ws,'我去吃饭，屏幕标题是'+header,{now:T,channel:'desktop'})
 const life=ctx.select({workspace:f.ws,roleId:'ryza',query:'饭',now:T+1})
 assert.ok(life.sharedExperience.includes(header),'the exact heading occurs inside quoted user data')
 assert.ok(!life.sharedExperience.split('\n').includes(header),'there is no standalone owner projection')
 const imp=p=>import(pathToFileURL(path.join(root,'src/assistant/core',p)).href),cfg=await imp('config.js')
 cfg.initDataDir(path.join(f.ws,'quoted-heading-core'));cfg.getConfig().provider={type:'mock',model:'fixture'}
 const {Session,setLifeBlocks}=await imp('core/session.js');setLifeBlocks((id,q)=>ctx.select({workspace:f.ws,roleId:id,query:q,now:T+1}));t.after(()=>setLifeBlocks(null))
 const session=new Session({id:'ryza',name:'莱莎',tools:[],replyLang:'zh'});let calls=0
 session.provider.chat=async opts=>{calls++;assert.ok(!opts.messages[0].content.includes('正在为原角色定稿'));return{content:'那就吃面吧。',toolCalls:[],transport:{sawDone:true,sawFinish:true}}}
 const result=await session.send('午饭我想吃面。',{vision:false})
 assert.equal(result.content,'那就吃面吧。');assert.equal(calls,1)
})
