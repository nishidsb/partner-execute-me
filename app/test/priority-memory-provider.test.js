'use strict'
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path'),http=require('node:http'),crypto=require('node:crypto'),{pathToFileURL}=require('node:url'),{promisify}=require('node:util')
const execFile=promisify(require('node:child_process').execFile)
const imp=p=>import(pathToFileURL(path.resolve(__dirname,'../src/assistant/core',p)).href)
const old='夸奖前先通知我',fresh='以后夸奖不用提前通知，可以直接夸奖'
test('priority correction crosses desktop/core stores and real provider HTTP prompt over independent process restarts',async t=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'priority-mem-')),core=path.join(root,'assistant'),role='synthetic-role'
 const cfg=await imp('config.js');cfg.initDataDir(core)
 const {memory}=await imp('memory/memoryStore.js');memory.add(role,old,{cat:'promise',importance:5})
 const char=require('../src/main/companion/character'),base=char.base;char.base=()=>path.join(root,'companion')
 const cm=require('../src/main/companion/memory')
 try{cm.addEvent(role,{text:old,cat:'promise',importance:5});cm.observeUser(role,fresh,{source:'user:desktop'})}finally{char.base=base}
 for(let i=0;i<16;i++)memory.add(role,crypto.randomUUID(),{importance:3})
 const peerFile=path.join(root,'companion',role,'memory.json'),peerBefore=fs.readFileSync(peerFile),events=JSON.parse(peerBefore).events
 assert.equal(events.find(e=>e.text===old).status,'superseded')
 let restore=false;const proof=[]
 const server=http.createServer(async(req,res)=>{
  let body='';for await(const chunk of req)body+=chunk
  const data=JSON.parse(body),system=data.messages[0].content,all=data.messages.map(m=>m.content).join('\n')
  try{
   assert.ok(system.includes(restore?old:fresh),'current rule is injected into the actual provider request')
   assert.ok(!all.includes(restore?fresh:old),'conflicting system and historical text are projected out before the provider')
   proof.push({request:proof.length+1,systemSha256:crypto.createHash('sha256').update(system).digest('hex'),currentRevisionOnly:true,restored:restore})
   res.writeHead(200,{'Content-Type':'text/event-stream'})
   res.end('data: '+JSON.stringify({choices:[{delta:{content:restore?'我会遵守现在的约定。':'你把这件事做得很细致，值得直接夸奖。'},finish_reason:'stop'}]})+'\n\ndata: [DONE]\n\n')
  }catch(e){res.writeHead(500);res.end('fixture assertion');proof.push({error:e.message})}
 })
 await new Promise(r=>server.listen(0,'127.0.0.1',r));t.after(()=>{server.closeAllConnections();server.close()})
 const worker=path.join(root,'worker.cjs'),configUrl=pathToFileURL(path.resolve(__dirname,'../src/assistant/core/config.js')).href,sessionUrl=pathToFileURL(path.resolve(__dirname,'../src/assistant/core/core/session.js')).href
 fs.writeFileSync(worker,`(async()=>{
  const c=await import(${JSON.stringify(configUrl)});c.initDataDir(${JSON.stringify(core)});Object.assign(c.getConfig(),{provider:{type:'openai',baseUrl:${JSON.stringify('http://127.0.0.1:'+server.address().port+'/v1')},apiKey:'',model:'controlled-provider'},languageGuard:false});
  const {Session}=await import(${JSON.stringify(sessionUrl)});const s=new Session({id:${JSON.stringify(role)},name:'合成角色',persona:'',worldInfo:[]});
  s.history=[{role:'assistant',content:${JSON.stringify(old)}},{role:'user',content:'继续刚才的话题'}];
  const result=await s.send(process.argv[2]);if(!result.content)throw Error('empty final response');
  console.log(JSON.stringify({finalResponse:true,requiresAdvanceNotice:/提前通知|先通知/.test(result.content)}));
 })().catch(e=>{console.error(e.message);process.exitCode=1})`)
 for(const input of ['请自然回应一下','还有呢']){
  const r=await execFile(process.execPath,[worker,input],{windowsHide:true});assert.ok(r.stdout.includes('"finalResponse":true'));assert.ok(r.stdout.includes('"requiresAdvanceNotice":false'))
 }
 assert.deepEqual(fs.readFileSync(peerFile),peerBefore,'core prompt reads must not mutate the companion audit file')
 restore=true
 // A later trusted QQ correction restores the old preference as a NEW version.
 memory.observeUser(role,'重新启用“'+old+'”的约定',{source:'user:qq'})
 await execFile(process.execPath,[worker,'继续'],{windowsHide:true})
 assert.equal(proof.length,3);assert.ok(proof.every(r=>r.currentRevisionOnly))
 if(process.env.RYZA_PRIORITY_EVIDENCE)for(const row of proof)fs.appendFileSync(process.env.RYZA_PRIORITY_EVIDENCE,JSON.stringify({case:'memory-provider',...row,roleHash:crypto.createHash('sha256').update(role).digest('hex').slice(0,12)})+'\n')
})
