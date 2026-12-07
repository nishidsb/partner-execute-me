'use strict'
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),os=require('node:os'),{pathToFileURL}=require('node:url')
const imp=p=>import(pathToFileURL(path.resolve(__dirname,'../src/assistant/core',p)).href)
async function setup(t,id){
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'ryza-tool-outcome-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}))
 const cfg=await imp('config.js');cfg.initDataDir(dir);cfg.getConfig().provider={type:'mock',model:'fixture'};cfg.getConfig().languageGuard=false
 const {Session}=await imp('core/session.js'),{memory}=await imp('memory/memoryStore.js'),registry=await imp('tools/registry.js')
 return{dir,memory,registry,session:new Session({id,name:'莱莎',persona:'只按来源回应。',tools:['forget','remember','open_app']})}
}
const stop=content=>({content,toolCalls:[],finishReason:'stop',transport:{sawDone:true,sawFinish:true,readError:false}})
test('real forget refusal is a failed turn receipt and cannot become a deletion completion',async t=>{
 const {memory,session}=await setup(t,'delete-refusal');memory.extractTurn(session.role.id,'我喜欢红茶。','')
 const calls=[];session.provider.chat=async opts=>{
  if(opts.messages[0].content.includes('正在为原角色定稿')){
   const frame=JSON.parse(opts.messages[1].content)
   assert.deepEqual(opts.tools,[]);assert.ok(frame.reasons.includes('business-failed-receipt'))
   assert.match(frame.sources.toolOutcome,/no-active-match/)
   return stop('这次没有删掉任何条目。')
  }
  calls.push(structuredClone(opts.messages))
  return calls.length===1?{...stop(''),toolCalls:[{id:'forget',name:'forget',arguments:'{"fragment":"不存在的旧条目"}'}]}:stop('这次没有删掉任何条目。')
 }
 const result=await session.send('忘记不存在的旧条目。',{vision:false})
 assert.equal(result.toolResults[0].ok,false)
 assert.equal(result.toolResults[0].result.removed,0)
 assert.match(calls[1][0].content,/【本轮未完成的工具操作】/)
 assert.match(calls[1][0].content,/forget：未完成/)
 assert.equal(session._toolFailStreak,1)
 assert.ok(memory.effective(session.role.id).some(f=>f.text.includes('红茶')))
 session.provider.chat=async opts=>{assert.doesNotMatch(opts.messages[0].content,/【本轮未完成的工具操作】/);return stop('这一轮先聊别的。')}
 await session.send('聊点别的。',{vision:false})
})
for(const receipt of [{ok:false,message:'实际操作未成功'},{ok:true,committed:false,message:'没有写入'}])test('action anchors use business completion: '+JSON.stringify(receipt),async t=>{
 const {registry,session}=await setup(t,'action-outcome'),original=registry.get('open_app')
 registry.register({name:'open_app',risk:'low',parameters:{},exec:()=>receipt})
 t.after(()=>original?registry.register(original):registry.unregister('open_app'))
 let requests=0;session.provider.chat=async opts=>{
  if(opts.messages[0].content.includes('正在为原角色定稿')){
   const frame=JSON.parse(opts.messages[1].content)
   assert.deepEqual(opts.tools,[]);assert.ok(frame.reasons.includes('business-failed-receipt'))
   assert.equal(frame.sources.toolResults[0].ok,false)
   return stop('没有打开。')
  }
  if(++requests===1)return{...stop(''),toolCalls:[{id:'action',name:'open_app',arguments:'{}'}]}
  const tool=opts.messages.findLast(m=>m.role==='tool')
  assert.match(tool.content,/亲手试过，没成/)
  assert.doesNotMatch(tool.content,/这是你亲手做的/)
  assert.match(opts.messages[0].content,/open_app：未完成/)
  return stop('没有打开。')
 }
 const result=await session.send('试一下打开程序。',{vision:false});assert.equal(result.toolResults[0].ok,false)
})
test('remember idempotently confirms the exact live user correction without reviving obsolete values',async t=>{
 const {memory,session}=await setup(t,'same-correction');memory.extractTurn(session.role.id,'我喜欢红茶。','')
 let requests=0;session.provider.chat=async opts=>{
  assert.match(opts.messages[0].content,/【本轮用户更正事件】/)
  assert.match(opts.messages[0].content,/不表示新值在此前就已成立/)
  if(++requests===1)return{...stop(''),toolCalls:[{id:'remember',name:'remember',arguments:'{"text":"用户喜欢绿茶"}'}]}
  assert.doesNotMatch(opts.messages[0].content,/【本轮未完成的工具操作】/)
  return stop('现在按绿茶记住了。')
 }
 const result=await session.send('我不再喜欢红茶，现在喜欢绿茶。',{vision:false})
 assert.equal(result.toolResults[0].ok,true)
 assert.equal(result.toolResults[0].result.operation,'already-current')
 const all=memory.list(session.role.id)
 assert.equal(all.filter(f=>f.revision).length,1)
 assert.ok(all.some(f=>f.status==='superseded'))
 assert.equal(memory.effective(session.role.id).length,1)
 // A later user correction invalidates the captured earlier source.
 const source={role:'user',content:'我不再喜欢红茶，现在喜欢绿茶。',at:Date.now()},token=memory.createToolSourceContext(session.role.id,source,()=>true)
 memory.observeUser(session.role.id,'我不再喜欢绿茶，现在喜欢白茶。',{source:'user:chat'})
 const late=memory.rememberToolProposal(session.role.id,'用户喜欢绿茶',{sourceContext:token})
 assert.equal(late.ok,false);assert.ok(memory.effective(session.role.id).some(f=>f.text.includes('白茶')))
 memory.releaseToolSourceContext(token)
})
test('successful real deletion stays a successful receipt',async t=>{
 const {registry,session,memory}=await setup(t,'delete-success')
 await registry.exec('remember',{text:'用户喜欢蓝色邮票'},{roleId:session.role.id})
 let requests=0;session.provider.chat=async opts=>{
  if(++requests===1)return{...stop(''),toolCalls:[{id:'delete',name:'forget',arguments:'{"fragment":"蓝色邮票"}'}]}
  assert.doesNotMatch(opts.messages[0].content,/【本轮未完成的工具操作】/)
  return stop('这次已撤销。')
 }
 const result=await session.send('忘记蓝色邮票。',{vision:false})
 assert.equal(result.toolResults[0].ok,true);assert.equal(result.toolResults[0].result.removed,1)
 assert.ok(!memory.effective(session.role.id).some(f=>f.text.includes('邮票')))
})
