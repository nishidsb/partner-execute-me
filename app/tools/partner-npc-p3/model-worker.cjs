'use strict'
const fs=require('node:fs'),path=require('node:path'),{pathToFileURL}=require('node:url'),crypto=require('node:crypto')
const root=path.resolve(__dirname,'../..'),out=path.resolve(process.argv[2]||''),seed=Number(process.argv[3]),worldId=process.argv[4]
const protocol=require('./protocol.json'),world=protocol.worlds.find(w=>w.id===worldId)
const {nativeMessages,sessionResponse}=require('./transport.cjs')
const requestBudget=Math.min(protocol.limits.maxRequests,Number(process.argv[5])||protocol.limits.maxRequests)
if(!world||!protocol.runs.includes(seed)||!path.relative(path.join(root,'work'),out)||path.relative(path.join(root,'work'),out).startsWith('..'))throw Error('Expected isolated output under work, registered seed and world')
fs.mkdirSync(out,{recursive:true});delete process.env.RYZA_API_KEY
const sha=b=>crypto.createHash('sha256').update(b).digest('hex'),write=(name,data)=>fs.writeFileSync(path.join(out,name),JSON.stringify(data,null,2)+'\n')
const rows=[],calls=[]
const ref=p=>pathToFileURL(path.join(root,'src/assistant/core',p)).href
async function main(){
 const config=await import(ref('config.js'));config.initDataDir(path.join(out,'data'))
 Object.assign(config.getConfig(),{currentRole:'p3-ryza',languageGuard:true,provider:{type:'openai',baseUrl:protocol.endpoint+'/v1',model:protocol.model,apiKey:'',temperature:protocol.sampling.temperature}});config.saveConfig()
 const logger=await import(ref('logger.js'));logger.initLogger(path.join(out,'logs'))
 const {Session}=await import(ref('core/session.js')),{memory}=await import(ref('memory/memoryStore.js'))
 const registry=await import(ref('tools/registry.js'));registry.setGate(name=>['remember','recall_memory','forget'].includes(name))
 const sessions=new Map()
 function sessionOf(id){
  if(!sessions.has(id)){
   const s=new Session({id,name:'莱莎',persona:protocol.persona,worldInfo:[],replyLang:'zh',tools:['remember','recall_memory','forget']})
   // Only transport adapts to Ollama's native API so CPU/thread limits are real.
   // Session/context, source-bound tools, memory, correction and persistence stay production.
   s.provider={type:'ollama-native',model:protocol.model,baseUrl:protocol.endpoint,chat:async opts=>{
    const request={model:protocol.model,messages:nativeMessages(opts.messages),stream:false,think:false,keep_alive:'5m',options:{...protocol.sampling,seed},...(opts.tools?.length?{tools:opts.tools}:{})}
    const index=calls.length,start=Date.now(),call={index,startedAt:new Date().toISOString(),request};calls.push(call);write('calls.json',calls)
    if(calls.length>requestBudget)throw Error('Registered request budget exceeded')
    try{
     const response=await fetch(protocol.endpoint+'/api/chat',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(request),signal:AbortSignal.timeout(protocol.limits.requestTimeoutMs)})
     call.httpStatus=response.status;const raw=await response.text();call.raw=raw;call.elapsedMs=Date.now()-start
     if(!response.ok)throw Error('Local model HTTP '+response.status)
     const data=JSON.parse(raw);call.response=data
     if(index===0){const runtime=await fetch(protocol.endpoint+'/api/ps').then(r=>r.json());write('runtime-models.json',runtime);if(runtime.models?.some(m=>m.size_vram>0))throw Error('Unexpected GPU use in CPU-only evaluation')}
     const content=String(data.message?.content||'');if(opts.onDelta&&content)opts.onDelta(content)
     return sessionResponse(data,index)
    }catch(e){call.error=e.message;call.elapsedMs=Date.now()-start;throw e}
    finally{write('calls.json',calls)}
   }}
   sessions.set(id,s)
  }
  return sessions.get(id)
 }
 for(const turn of world.turns){
  const roleId=turn.role==='other-role'?'p3-other':'p3-ryza',s=sessionOf(roleId)
  if(turn.clearHistory){s.clearHistory();sessions.delete(roleId)}
  const active=sessionOf(roleId),start=Date.now(),row={id:turn.id,roleId,worldId,seed,startedAt:new Date().toISOString(),userText:turn.text,expected:turn.expected,clearedHistory:!!turn.clearHistory}
  try{
   row.result=await active.send(turn.text,{replyLang:'zh',vision:false,policy:{mode:'allow',allowTools:true},confirmFn:async()=>false})
   row.extracted=memory.extractTurn(roleId,turn.text,row.result.content)
   row.facts=memory.list(roleId)
   row.promptAfter=active.buildSystem('我平时喜欢喝什么？')
  }catch(e){row.error=e.stack||e.message}
  row.elapsedMs=Date.now()-start;rows.push(row);write('turns.json',rows)
  console.log(JSON.stringify({id:row.id,seed,worldId,ms:row.elapsedMs,answer:row.result?.content,error:row.error?.slice(0,200)}))
  if(row.error)throw Error('Model turn failed; stop this world and preserve evidence')
 }
 write('summary.json',{schema:'partner-npc-p3-real-model-v1',completedAt:new Date().toISOString(),seed,worldId,turns:rows.length,requests:calls.length,model:protocol.model,protocolSha256:sha(fs.readFileSync(path.join(__dirname,'protocol.json'))),transport:'real isolated Ollama native HTTP; CPU only; production Session.send and tools',humanSemanticReview:'pending; no automatic PASS assertion'})
}
main().catch(e=>{write('failure.json',{at:new Date().toISOString(),error:e.stack});console.error(e);process.exitCode=1})
