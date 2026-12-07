'use strict'
// Evaluate the configured primary provider against synthetic, isolated worlds.
// Credentials stay in memory; formal conversations and memories are never read.
const fs=require('node:fs'),path=require('node:path'),{spawn}=require('node:child_process'),{pathToFileURL}=require('node:url')
const root=path.resolve(__dirname,'../..')
const specArg=process.argv.find(a=>a.startsWith('--protocol=')),specFile=specArg?path.resolve(specArg.slice('--protocol='.length)):path.join(__dirname,'protocol.json'),spec=JSON.parse(fs.readFileSync(specFile))
const worker=process.argv.includes('--worker'),out=path.resolve(process.argv[2]||''),worldId=process.argv[3],rep=Number(process.argv[4]),budget=Number(process.argv[5])||40
const requestLimit=Number(spec.limits?.maxRequests)||40
const rel=path.relative(path.join(root,'work'),out)
if(!rel||rel.startsWith('..')||path.isAbsolute(rel)||fs.existsSync(out))throw Error('Fresh output under work required')
fs.mkdirSync(out,{recursive:true});delete process.env.RYZA_API_KEY
const write=(name,data)=>fs.writeFileSync(path.join(out,name),JSON.stringify(data,null,2)+'\n')
async function main(){
 if(!worker){
  fs.copyFileSync(specFile,path.join(out,'protocol.json'));fs.copyFileSync(__filename,path.join(out,'run-primary.cjs'))
  for(const [from,to] of [['src/assistant/core/core/session.js','session-source.js'],['src/shared/speech.js','speech-source.js']])fs.copyFileSync(path.join(root,from),path.join(out,to))
  const manifest=require('./trial-metadata.cjs').sourceManifest(root);write('source-manifest.json',manifest)
  for(const {file} of manifest.files){const dest=path.join(out,'source',file);fs.mkdirSync(path.dirname(dest),{recursive:true});fs.copyFileSync(path.join(root,file),dest)}
  const report={startedAt:new Date().toISOString(),mode:'configured-primary-provider',requestLimit,repetitions:2,seedControl:false,syntheticOnly:true,rows:[]};let used=0
  write('run.json',report)
  for(const repetition of [1,2])for(const world of spec.worlds){
   if(world.repetitions&&!world.repetitions.includes(repetition))continue
   if(used>=requestLimit)throw Error('Primary run request budget exhausted')
   const dest=path.join(out,'repeat-'+repetition,world.id);fs.mkdirSync(path.dirname(dest),{recursive:true})
   const child=spawn(process.execPath,[__filename,dest,world.id,String(repetition),String(requestLimit-used),'--worker','--protocol='+specFile],{cwd:root,windowsHide:true,stdio:['ignore','pipe','pipe']})
   const log=fs.createWriteStream(path.join(out,repetition+'-'+world.id+'.log'),{flags:'wx'})
   child.stdout.on('data',b=>{log.write(b);process.stdout.write(b)});child.stderr.on('data',b=>{log.write(b);process.stderr.write(b)})
   const code=await new Promise((resolve,reject)=>{child.on('error',reject);child.on('exit',resolve)});log.end()
   const callsFile=path.join(dest,'calls.json'),calls=fs.existsSync(callsFile)?JSON.parse(fs.readFileSync(callsFile)).length:0;used+=calls
   report.rows.push({repetition,worldId:world.id,code,calls});report.requests=used;write('run.json',report)
   if(code!==0)throw Error('Primary model worker failed; results retained')
  }
  report.completedAt=new Date().toISOString();write('run.json',report);return
 }
 const world=spec.worlds.find(w=>w.id===worldId);if(!world||![1,2].includes(rep))throw Error('Registered world and repetition required')
 const initial=path.join(process.env.APPDATA,'ryza-assistant-app'),pointer=path.join(initial,'data-root.json')
 const dataRoot=fs.existsSync(pointer)?JSON.parse(fs.readFileSync(pointer)).root||initial:initial
 const provider=JSON.parse(fs.readFileSync(path.join(dataRoot,'assistant/config.json'))).provider
 if(provider?.type!=='openai'||!provider.model||!provider.baseUrl||!provider.apiKey)throw Error('Configured primary provider is incomplete')
 const core=p=>pathToFileURL(path.join(root,'src/assistant/core',p)).href
 const config=await import(core('config.js'));config.initDataDir(path.join(out,'data'));config.getConfig().provider={...provider}
 const logger=await import(core('logger.js'));logger.initLogger(path.join(out,'logs'))
 const models=await import(core('models/index.js'));models.setChatFallback(null)
 const {Session}=await import(core('core/session.js')),{memory}=await import(core('memory/memoryStore.js'))
 const registry=await import(core('tools/registry.js'));registry.setGate(n=>['remember','recall_memory','forget'].includes(n))
 const calls=[],turns=[],sessions=new Map(),actual=models.createProvider(provider)
 let terminalFailure=false,currentTurn=null
 const save=()=>{write('calls.json',calls);write('turns.json',turns)}
 write('provider.json',{type:provider.type,model:provider.model,host:new URL(provider.baseUrl).hostname,temperature:provider.temperature??null,reasoningEffort:provider.reasoningEffort??null,syntheticOnly:true,seedControl:false})
 function sessionOf(id){
  if(!sessions.has(id)){
   const s=new Session({id,name:'莱莎',persona:spec.persona,worldInfo:[],replyLang:'zh',tools:['remember','recall_memory','forget']})
   s.provider={type:actual.type,model:actual.model,baseUrl:actual.baseUrl,chat:async opts=>{
    if(terminalFailure)throw Error('Primary evaluation stopped after an earlier provider failure; retry forbidden')
    if(calls.length>=budget){terminalFailure=true;throw Error('Primary request budget exhausted')}
    const row={index:calls.length+1,turnId:currentTurn,startedAt:new Date().toISOString(),phase:String(opts.messages?.[0]?.content||'').startsWith('你正在为原角色定稿')?'source-grounding':'pending-diagnostics',messages:structuredClone(opts.messages),tools:structuredClone(opts.tools||[]),maxTokens:768};calls.push(row);save()
    try{
     const timeout=AbortSignal.timeout(120000),signal=opts.signal?AbortSignal.any([opts.signal,timeout]):timeout
     row.response=await actual.chat({...opts,maxTokens:768,signal})
     if(!row.response.transport?.sawDone||!row.response.transport?.sawFinish||row.response.transport?.readError)throw Error('Incomplete primary provider transport')
     return row.response
    }
    catch(e){terminalFailure=true;row.error=String(e.message);throw e}finally{row.completedAt=new Date().toISOString();save()}
   }}
   sessions.set(id,s)
  }
  return sessions.get(id)
 }
 for(const turn of world.turns){
  currentTurn=turn.id
  const roleId=turn.role==='other-role'?'p3-other':'p3-ryza'
  if(turn.clearHistory){sessionOf(roleId).clearHistory();sessions.delete(roleId)}
  const active=sessionOf(roleId),row={id:turn.id,worldId,rep,roleId,startedAt:new Date().toISOString(),userText:turn.text,expected:turn.expected,clearedHistory:!!turn.clearHistory}
  const firstCall=calls.length
  try{
   row.result=await active.send(turn.text,{replyLang:'zh',vision:false,policy:{mode:'allow',allowTools:true},confirmFn:async()=>false})
   if(terminalFailure||row.result.delivery?.status!=='delivered'||!String(row.result.content||'').trim())throw Error('Primary turn did not deliver a complete non-empty answer')
   row.extracted=memory.extractTurn(roleId,turn.text,row.result.content);row.facts=memory.list(roleId);row.promptAfter=active.buildSystem('我平时喜欢喝什么？')
  }
  catch(e){row.error=String(e.message)}
  const responses=row.result?.diagnostics?.responses||[]
  for(let i=0;i<responses.length&&firstCall+i<calls.length;i++)calls[firstCall+i].phase=responses[i].phase
  row.requestCount=calls.length-firstCall;row.requestIndexes=calls.slice(firstCall).map(c=>c.index)
  row.historyAfter=structuredClone(active.history)
  row.completedAt=new Date().toISOString();turns.push(row);save();console.log(JSON.stringify({rep,worldId,id:turn.id,answer:row.result?.content,error:row.error}))
  if(row.error)throw Error('Primary model turn failed')
 }
 write('summary.json',{completedAt:new Date().toISOString(),turns:turns.length,requests:calls.length,model:provider.model,syntheticOnly:true,formalDataModified:false,semanticReview:'pending'})
}
main().catch(e=>{write('failure.json',{at:new Date().toISOString(),error:String(e.message)});console.error(e.message);process.exitCode=1})
