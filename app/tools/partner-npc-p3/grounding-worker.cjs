'use strict'
const fs=require('node:fs'),path=require('node:path'),{pathToFileURL}=require('node:url')
const root=path.resolve(__dirname,'../..'),out=path.resolve(process.argv[2]),seed=Number(process.argv[3]),id=process.argv[4],cases=require('./grounding-cases.json'),protocol=require('./protocol.json')
const selected=cases.cases.find(c=>c.id===id&&c.seed===seed),{nativeMessages,sessionResponse}=require('./transport.cjs')
const requestBudget=Math.min(5,Number(process.argv[5])||5)
const relative=path.relative(path.join(root,'work'),out)
if(!selected||!relative||relative.startsWith('..')||path.isAbsolute(relative)||fs.existsSync(out))throw Error('Registered case and fresh isolated output required')
fs.mkdirSync(out,{recursive:true});delete process.env.RYZA_API_KEY
const result={case:selected,startedAt:new Date().toISOString(),calls:[],transport:'real local CPU Ollama',setupKind:'synthetic utterances applied through production memory.extractTurn; no fake model completion'}
const save=()=>{fs.writeFileSync(path.join(out,'result.json'),JSON.stringify(result,null,2)+'\n');fs.writeFileSync(path.join(out,'calls.json'),JSON.stringify(result.calls,null,2)+'\n')},core=p=>pathToFileURL(path.join(root,'src/assistant/core',p)).href
async function main(){
 const config=await import(core('config.js'));config.initDataDir(path.join(out,'data'));config.getConfig().provider={type:'openai',baseUrl:protocol.endpoint+'/v1',apiKey:'',model:protocol.model}
 const logger=await import(core('logger.js'));logger.initLogger(path.join(out,'logs'))
 const {Session}=await import(core('core/session.js')),{memory}=await import(core('memory/memoryStore.js'))
 const registry=await import(core('tools/registry.js'));registry.setGate(name=>['remember','recall_memory','forget'].includes(name))
 for(const [index,text] of selected.setup.entries())memory.extractTurn(selected.roleId,text,selected.assistantSetup?.[index]||'')
 result.initialFacts=memory.list(selected.roleId)
 const session=new Session({id:selected.roleId,name:'莱莎',persona:protocol.persona,worldInfo:[],replyLang:'zh',tools:['remember','recall_memory','forget']})
 session.provider={model:protocol.model,baseUrl:protocol.endpoint,chat:async opts=>{
  if(result.calls.length>=requestBudget)throw Error('Focused request limit reached')
  const row={startedAt:new Date().toISOString(),request:{model:protocol.model,messages:nativeMessages(opts.messages),stream:false,think:false,keep_alive:'2m',options:{...protocol.sampling,seed},...(opts.tools?.length?{tools:opts.tools}:{})}}
  result.calls.push(row);save();const start=Date.now()
  try{const response=await fetch(protocol.endpoint+'/api/chat',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(row.request),signal:AbortSignal.timeout(protocol.limits.requestTimeoutMs)});row.httpStatus=response.status;row.response=await response.json();if(!response.ok)throw Error('HTTP '+response.status);return sessionResponse(row.response,result.calls.length)}finally{row.ms=Date.now()-start;save()}
 }}
 result.response=await session.send(selected.text,{replyLang:'zh',vision:false});result.finalFacts=memory.list(selected.roleId);result.completedAt=new Date().toISOString();save()
 console.log(JSON.stringify({id,seed,answer:result.response.content,requests:result.calls.length}))
}
main().catch(e=>{result.error=e.stack;save();console.error(e);process.exitCode=1})
