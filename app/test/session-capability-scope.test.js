'use strict'
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path'),{pathToFileURL}=require('node:url')
const imp=p=>import(pathToFileURL(path.resolve(__dirname,'../src/assistant/core',p)).href)
const stop=content=>({content,toolCalls:[],finishReason:'stop',transport:{sawDone:true,sawFinish:true}})
function capabilitySnapshot(messages){
 const system=String(messages[0]?.content||''),marker='【本轮实际工具能力】\n',start=system.indexOf(marker)
 assert.ok(start>=0,'ordinary generation receives a bounded actual-tool capability block')
 return JSON.parse(system.slice(start+marker.length).split('\n')[0])
}
async function setup(t,id,toolNames){
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'ryza-capability-scope-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}))
 const cfg=await imp('config.js');cfg.initDataDir(dir);cfg.getConfig().provider={type:'mock',model:'fixture'};cfg.getConfig().languageGuard=false
 const {Session}=await imp('core/session.js'),registry=await imp('tools/registry.js'),rules=await imp('core/reply-grounding.js')
 registry.setGate(name=>toolNames.includes(name));t.after(()=>registry.setGate(null))
 const session=new Session({id,name:'合成角色',replyLang:'zh',tools:toolNames})
 return{dir,session,registry,rules}
}
function assertSnapshot(snapshot,names,confirmation=[]){
 assert.deepEqual([...snapshot.toolNames].sort(),[...names].sort())
 assert.deepEqual([...snapshot.confirmationRequired].sort(),[...confirmation].sort())
 assert.equal(typeof snapshot.computerControlEnabled,'boolean');assert.equal(typeof snapshot.independentInputEnabled,'boolean')
}

// These verify production request facts, single-pass routing and real local
// tool boundaries. Scripted final lines do not certify model semantics.
test('an empty role tool list stays empty through a proposed local lookup and its single source pass',async t=>{
 const f=await setup(t,'empty-capabilities',[]),requests=[],visible=[]
 f.session.provider.chat=async opts=>{
  requests.push(structuredClone(opts.messages));assert.ok(opts.messages[0].content.includes(f.rules.TOOL_CAPABILITY_RULES))
  if(requests.length===1){const caps=capabilitySnapshot(opts.messages);assertSnapshot(caps,[]);assert.equal(caps.computerControlEnabled,false);assert.deepEqual(opts.tools,[]);return stop('你发一下项目说明的路径，我可以去翻翻看。')}
  assert.equal(requests.length,2);assert.deepEqual(opts.tools,[])
  const frame=JSON.parse(opts.messages[1].content)
  assert.ok(frame.reasons.includes('capability-proposal'));assertSnapshot(frame.sources.capabilities,[])
  assert.ok(frame.sources.conversation.every(m=>m.role!=='assistant'));assert.deepEqual(visible,[])
  return stop('请贴出你想讨论的相关文字。')
 }
 const result=await f.session.send('那份项目说明应该接着写什么？',{vision:false,onDelta:s=>visible.push(s)})
 assert.equal(result.delivery.status,'delivered')
 assert.equal(requests.length,2);assert.equal(result.toolResults.length,0);assert.deepEqual(visible,[result.content])
 assert.ok(!f.session.history.some(m=>m.content==='你发一下项目说明的路径，我可以去翻翻看。'))
})

test('a successful memory recall is not an arbitrary-file capability and is never repeated by source drafting',async t=>{
 const f=await setup(t,'memory-only-capabilities',['recall_memory']),original=f.registry.get('recall_memory');let executions=0,calls=0,initialCaps
 f.registry.register({...original,exec:async(...args)=>{executions++;return original.exec(...args)}});t.after(()=>f.registry.register(original))
 f.session.provider.chat=async opts=>{
  calls++
  if(calls===1){initialCaps=capabilitySnapshot(opts.messages);assertSnapshot(initialCaps,['recall_memory']);return{...stop('先看看记录。'),toolCalls:[{id:'capability-recall',name:'recall_memory',arguments:'{"query":"项目清单"}'}]}}
  if(calls===2){assert.deepEqual(capabilitySnapshot(opts.messages),initialCaps);assert.deepEqual(opts.tools.map(d=>d.function.name),['recall_memory']);return stop('你把文件路径给我，我可以去读取里面的清单。')}
  assert.equal(calls,3);assert.deepEqual(opts.tools,[])
  const frame=JSON.parse(opts.messages[1].content);assert.deepEqual(frame.sources.capabilities,initialCaps)
  assert.ok(frame.reasons.includes('capability-proposal'));assert.equal(frame.sources.toolResults[0].ok,true)
  assert.equal(frame.sources.toolResults[0].result.hits.length,0);assert.equal(executions,1)
  return stop('记录里没查到，请贴出清单内容。')
 }
 const result=await f.session.send('你还保留着项目清单吗？',{vision:false})
 assert.equal(result.delivery.status,'delivered')
 assert.equal(calls,3);assert.equal(executions,1);assert.equal(result.toolResults.length,1)
})

test('a real file_read works independently of the computer-control switch and retains its capability in tools-off drafting',async t=>{
 const f=await setup(t,'local-read-capabilities',['file_read']),file=path.join(f.dir,'synthetic-note.txt'),body='合成项目记录：保留蓝色封面。'
 fs.writeFileSync(file,body,'utf8')
 const original=f.registry.get('file_read');assert.ok(original,'real production local-read tool is registered')
 let executions=0,calls=0,initialCaps,confirmations=0
 f.registry.register({...original,exec:async(...args)=>{executions++;return original.exec(...args)}});t.after(()=>f.registry.register(original))
 f.session.provider.chat=async opts=>{
  calls++
  if(calls===1){initialCaps=capabilitySnapshot(opts.messages);assertSnapshot(initialCaps,['file_read']);assert.equal(initialCaps.computerControlEnabled,false);return{...stop('先读这份合成记录。'),toolCalls:[{id:'read-synthetic',name:'file_read',arguments:JSON.stringify({path:file})}]}}
  if(calls===2){assert.deepEqual(capabilitySnapshot(opts.messages),initialCaps);const receipt=JSON.parse(opts.messages.findLast(m=>m.role==='tool').content);assert.equal(receipt.file,file);assert.ok(receipt.content.includes(body));return stop('合成记录写着保留蓝色封面。')}
  assert.equal(calls,3);assert.deepEqual(opts.tools,[])
  const frame=JSON.parse(opts.messages[1].content);assert.deepEqual(frame.sources.capabilities,initialCaps)
  assert.equal(frame.sources.toolResults[0].result.file,file);assert.ok(frame.sources.toolResults[0].result.content.includes(body));assert.equal(executions,1)
  return stop('记录写着保留蓝色封面。')
 }
 const result=await f.session.send('复述这份记录，别添加细节。',{vision:false,confirmFn:async()=>{confirmations++;return false}})
 assert.equal(result.delivery.status,'delivered');assert.equal(calls,3);assert.equal(executions,1);assert.equal(confirmations,0,'low-risk file_read must not be disabled merely because CUA is off')
})

test('gate and role filtering define the snapshot, while policy allowTools only affects confirmation and the next send rebuilds',async t=>{
 const action='offline_capability_action',f=await setup(t,'filtered-capabilities',['file_read',action]),original=f.registry.get(action)
 let executions=0;f.registry.register({name:action,risk:'medium',description:'合成动作；本测试不执行。',parameters:{},exec:()=>{executions++;return{ok:true}}})
 t.after(()=>original?f.registry.register(original):f.registry.unregister(action))
 const enabled=new Set(['file_read',action,'recall_memory']);f.registry.setGate(name=>enabled.has(name))
 const observed=[];f.session.provider.chat=async opts=>{
  const caps=capabilitySnapshot(opts.messages);observed.push(caps)
  assert.deepEqual([...opts.tools.map(d=>d.function.name)].sort(),[...caps.toolNames].sort())
  return stop('这轮先只讨论。')
 }
 await f.session.send('先看当前有哪些手段。',{vision:false,policy:{mode:'ask-before-acting',allowTools:['file_read']}})
 assertSnapshot(observed[0],['file_read',action],[action]);assert.ok(!observed[0].toolNames.includes('recall_memory'),'role filtering still applies even when the global gate permits a tool')
 enabled.delete('file_read')
 await f.session.send('再看一轮。',{vision:false,policy:{mode:'ask-before-acting',allowTools:[action]}})
 assertSnapshot(observed[1],[action],[]);assert.equal(executions,0)
})

test('a listed action still requires actual confirmation and a denial cannot execute or become a completed receipt',async t=>{
 const action='offline_confirmed_action',f=await setup(t,'confirmed-capabilities',[action]),original=f.registry.get(action)
 let executions=0,confirmations=0,calls=0,initialCaps
 f.registry.register({name:action,risk:'medium',description:'只用于合成确认拒绝。',parameters:{},exec:()=>{executions++;return{ok:true}}})
 t.after(()=>original?f.registry.register(original):f.registry.unregister(action))
 f.session.provider.chat=async opts=>{
  calls++
  if(calls===1){initialCaps=capabilitySnapshot(opts.messages);assertSnapshot(initialCaps,[action],[action]);return{...stop('试一次。'),toolCalls:[{id:'requires-confirmation',name:action,arguments:'{}'}]}}
  if(calls===2){assert.deepEqual(capabilitySnapshot(opts.messages),initialCaps);assert.match(opts.messages.findLast(m=>m.role==='tool').content,/用户没有允许执行工具/);return stop('这次操作没有执行。')}
  assert.equal(calls,3);assert.deepEqual(opts.tools,[])
  const frame=JSON.parse(opts.messages[1].content);assert.deepEqual(frame.sources.capabilities,initialCaps)
  assert.ok(frame.reasons.includes('business-failed-receipt'));assert.equal(frame.sources.toolResults[0].ok,false);assert.match(frame.sources.toolResults[0].error,/用户没有允许执行工具/)
  return stop('这次没有执行。')
 }
 const result=await f.session.send('尝试这个合成动作。',{vision:false,policy:{mode:'ask-each-turn'},confirmFn:async name=>{assert.equal(name,action);confirmations++;return false}})
 assert.equal(result.delivery.status,'delivered')
 assert.equal(executions,0);assert.equal(confirmations,1);assert.equal(calls,3);assert.equal(result.toolResults[0].ok,false)
})
