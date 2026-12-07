'use strict'
const test=require('node:test'),assert=require('node:assert/strict'),http=require('node:http'),fs=require('node:fs'),path=require('node:path'),os=require('node:os'),{pathToFileURL}=require('node:url')
const {nativeMessages,sessionResponse}=require('../tools/partner-npc-p3/transport.cjs')
test('real Session tool loop crosses native Ollama wire format and commits only attributed user evidence',async t=>{
 const out=fs.mkdtempSync(path.join(os.tmpdir(),'p3-native-transport-')),requests=[]
 const server=http.createServer(async(req,res)=>{
  let body='';for await(const b of req)body+=b
  const request=JSON.parse(body);requests.push(request)
  if(requests.length===1){
   res.setHeader('content-type','application/json');res.end(JSON.stringify({message:{role:'assistant',content:'',tool_calls:[{function:{name:'remember',arguments:{text:'莱莎喜欢红茶',section:'about'}}}]},done:true,done_reason:'stop'}))
  }else{
   try{
    assert.deepEqual(request.messages.find(m=>m.tool_calls).tool_calls[0].function.arguments,{text:'莱莎喜欢红茶',section:'about'})
    const result=request.messages.find(m=>m.role==='tool');assert.equal(result.tool_name,'remember');assert.equal(JSON.parse(result.content).sourceState,'user-report')
    assert.match(request.messages[0].content,/我喜欢红茶，请记住/)
    assert.doesNotMatch(request.messages[0].content,/【刚刚想起】/,'new evidence from this very turn must not be introduced as an old episode')
    res.end(JSON.stringify({message:{role:'assistant',content:'记住了，你喜欢红茶。'},done:true,done_reason:'stop'}))
   }catch(e){res.statusCode=400;res.end(JSON.stringify({error:e.message}))}
  }
 })
 await new Promise(r=>server.listen(0,'127.0.0.1',r));t.after(()=>server.close())
 const core=p=>pathToFileURL(path.resolve(__dirname,'../src/assistant/core',p)).href
 const cfg=await import(core('config.js'));cfg.initDataDir(out);cfg.getConfig().provider={type:'openai',baseUrl:'http://127.0.0.1:'+server.address().port,apiKey:'',model:'controlled-wire-fixture'}
 const {Session}=await import(core('core/session.js')),{memory}=await import(core('memory/memoryStore.js'))
 const registry=await import(core('tools/registry.js'));registry.setGate(name=>name==='remember');t.after(()=>registry.setGate(null))
 const session=new Session({id:'wire-test',name:'莱莎',persona:'只依据来源作答。',tools:['remember']})
 session.provider={model:'controlled-wire-fixture',baseUrl:cfg.getConfig().provider.baseUrl,chat:async opts=>{
  const response=await fetch(cfg.getConfig().provider.baseUrl,{method:'POST',body:JSON.stringify({messages:nativeMessages(opts.messages)})});assert.equal(response.status,200);return sessionResponse(await response.json())
 }}
 const result=await session.send('我喜欢红茶，请记住。',{vision:false})
 assert.equal(result.content,'记住了，你喜欢红茶。');assert.equal(requests.length,2);assert.equal(result.toolResults.length,1)
 assert.equal(result.toolResults[0].result.sourceState,'user-report')
 assert.equal(session._recallCoolUntil,0,'new evidence does not consume the old-memory recall cooldown')
 assert.equal(session._recallSourceBeforeAt,null,'the turn boundary is released after the send finishes')
 const facts=memory.list('wire-test');assert.ok(facts.some(f=>f.text.includes('我喜欢红茶，请记住。')));assert.ok(!facts.some(f=>f.text==='莱莎喜欢红茶'))
})

test('one recalled user source remains evidence after recall spark moves it out of the regular list',async()=>{
 const out=fs.mkdtempSync(path.join(os.tmpdir(),'p3-spark-evidence-'))
 const core=p=>pathToFileURL(path.resolve(__dirname,'../src/assistant/core',p)).href
 const cfg=await import(core('config.js'));cfg.initDataDir(out)
 const {Session}=await import(core('core/session.js')),{memory}=await import(core('memory/memoryStore.js'))
 memory.extractTurn('known-user','我喜欢红茶，请记住。','')
 for(const layout of ['legacy','stable-prefix']){
  const session=new Session({id:'known-user',name:'莱莎',persona:'自然回应用户。',tools:[]})
  const prompt=session.buildSystem('我平时喜欢喝什么？',undefined,{layout})
  assert.match(prompt,/用户原话/);assert.match(prompt,/我喜欢红茶/)
  assert.doesNotMatch(prompt,/本轮没有读到可用的持久记忆|此前用户消息：0条/)
 }
 const unknown=new Session({id:'unknown-user',name:'莱莎',persona:'自然回应用户。',tools:[]})
 assert.match(unknown.buildSystem('你还记得我平时喜欢喝什么吗？'),/此前用户消息：0条/)
 unknown.history.push({role:'user',content:'我平时喜欢喝咖啡。',at:Date.now()})
 assert.doesNotMatch(unknown.buildSystem('我平时喝什么？'),/此前用户消息：0条/)
 assert.equal(memory.list('unknown-user').length,0)
})
