'use strict'
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path'),{pathToFileURL}=require('node:url')
const imp=p=>import(pathToFileURL(path.resolve(__dirname,'../src/assistant/core',p)).href)
const stop=content=>({content,toolCalls:[],finishReason:'stop',transport:{sawDone:true,sawFinish:true}})
async function setup(t,id){
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'ryza-source-scope-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}))
 const cfg=await imp('config.js');cfg.initDataDir(dir);cfg.getConfig().provider={type:'mock',model:'fixture'};cfg.getConfig().languageGuard=false
 const {Session}=await imp('core/session.js'),{memory}=await imp('memory/memoryStore.js'),registry=await imp('tools/registry.js')
 registry.setGate(name=>name==='recall_memory');t.after(()=>registry.setGate(null))
 const session=new Session({id,name:'合成角色',tools:['recall_memory'],replyLang:'zh'})
 const module=await imp('core/reply-grounding.js')
 return{dir,session,memory,rules:module.SOURCE_SCOPE_RULES,registry}
}
// These are payload/routing tests. The provider is deliberately scripted; a
// scripted final answer does not demonstrate real-model semantic correctness.
for(const fixture of [
 {id:'preference',source:'我不再喜欢果汁，现在喜欢气泡水。',evidence:'用户现在喜欢气泡水，不再喜欢果汁',input:'还记得我说的饮品偏好吗？',draft:'你之前说过果汁不喝了。',final:'你之前说的是不再喜欢果汁，现在喜欢气泡水。'},
 {id:'ordinal',source:'去年我去过一次展览，当时很紧张。',input:'如果以后再去会紧张，你会怎么陪我？',draft:'你以前提过第一次看展很紧张。',final:'你说过去年去过一次展览，当时很紧张。'},
 {id:'frequency-positive',source:'那是我第一次看展，只待了两分钟，因为太吵。',input:'你记得我刚说的看展经历吗？',draft:'你之前说那是第一次，待了两分钟，因为太吵。',final:'你之前说那是第一次，待了两分钟，因为太吵。'}
])test('ordinary attributed reply retains source predicate, modality and exact evidence: '+fixture.id,async t=>{
 const f=await setup(t,'source-'+fixture.id)
 f.memory.observeUser(f.session.role.id,fixture.source,{source:'user:chat'})
 f.memory.extractTurn(f.session.role.id,fixture.source,'')
 f.session.history=[{role:'user',content:fixture.source,at:Date.now()-500}]
 let calls=0,providerError;const visible=[]
 f.session.provider.chat=async opts=>{
  try {
  calls++
  assert.equal(typeof f.rules,'string');assert.ok(f.rules.length>0)
  assert.ok(opts.messages[0].content.includes(f.rules),'same source-scope policy must reach ordinary and final requests')
  if(calls===1){assert.ok(opts.messages.filter(m=>m.role==='user').at(-1).content.endsWith(fixture.input));return stop(fixture.draft)}
  assert.equal(calls,2,'a final sourced statement never recursively asks for another review')
  const frame=JSON.parse(opts.messages[1].content)
  assert.ok(frame.reasons.includes('attributed-source-claim'))
  assert.equal(frame.draft,fixture.draft);assert.equal(frame.originalUserText,fixture.input)
  assert.ok(JSON.stringify(frame.sources).includes(fixture.evidence||fixture.source),'the original report or existing owner correction remains evidence without adding behavior, first or quantities')
  assert.ok(frame.sources.conversation.every(m=>m.role!=='assistant'))
  assert.deepEqual(opts.tools,[]);assert.deepEqual(visible,[])
  return stop(fixture.final)
  } catch(error) { providerError=error;throw error }
 }
 const result=await f.session.send(fixture.input,{vision:false,onDelta:s=>visible.push(s)})
 if(providerError)throw providerError
 assert.equal(calls,2);assert.equal(result.content,fixture.final);assert.deepEqual(visible,[fixture.final])
 assert.ok(!f.memory.effective(f.session.role.id).some(row=>row.text.includes(fixture.draft)&&!row.text.includes(fixture.source)),'a reply cannot promote extra details into a user fact')
 assert.equal(f.session.history.at(-1).content,fixture.final)
})
test('a successful empty recall and an existing reason share one tools-off pass with the unchanged tool receipt',async t=>{
 const f=await setup(t,'source-tool'),source='我偏爱酸的水果，不太喜欢甜的。'
 f.session.history=[{role:'user',content:source,at:Date.now()-500}]
 const original=f.registry.get('recall_memory');let executions=0,calls=0
 f.registry.register({...original,exec:async(...args)=>{executions++;return original.exec(...args)}});t.after(()=>f.registry.register(original))
 const draft='按听你说的感觉，甜的两个就够了。',input='复述我对水果的偏好，别添加细节。'
 f.session.provider.chat=async opts=>{
  calls++
  assert.equal(typeof f.rules,'string');assert.ok(opts.messages[0].content.includes(f.rules))
  if(calls===1)return{...stop('先查记录。'),toolCalls:[{id:'scope-recall',name:'recall_memory',arguments:'{"query":"水果"}'}]}
  if(calls===2){const receipt=JSON.parse(opts.messages.findLast(m=>m.role==='tool').content);assert.equal(receipt.hits.length,0);return stop(draft)}
  assert.equal(calls,3);assert.deepEqual(opts.tools,[])
  const frame=JSON.parse(opts.messages[1].content)
  assert.ok(frame.reasons.includes('source-limited-retelling'));assert.ok(frame.reasons.includes('attributed-source-claim'))
  assert.equal(frame.sources.toolResults[0].ok,true);assert.equal(frame.sources.toolResults[0].result.hits.length,0)
  assert.ok(frame.sources.conversation.some(m=>m.role==='user'&&m.content.includes(source)))
  assert.ok(frame.sources.conversation.every(m=>m.role!=='assistant'))
  assert.equal(executions,1);return stop('你说偏爱酸的水果，不太喜欢甜的。')
 }
 const result=await f.session.send(input,{vision:false})
 assert.equal(result.delivery.status,'delivered');assert.equal(calls,3);assert.equal(executions,1)
 assert.ok(!f.session.history.some(m=>m.content===draft))
})
test('source policy is present without adding a pass or rewriting an unrelated answer',async t=>{
 const f=await setup(t,'source-unrelated');let calls=0
 f.session.provider.chat=async opts=>{calls++;assert.equal(typeof f.rules,'string');assert.ok(opts.messages[0].content.includes(f.rules));return stop('现在选左边这张。')}
 const result=await f.session.send('你现在选哪张？',{vision:false})
 assert.equal(calls,1);assert.equal(result.content,'现在选左边这张。')
})
