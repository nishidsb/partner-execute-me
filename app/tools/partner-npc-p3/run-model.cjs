'use strict'
const fs=require('node:fs'),path=require('node:path'),{spawn}=require('node:child_process'),crypto=require('node:crypto')
const root=path.resolve(__dirname,'../..'),protocol=require('./protocol.json'),out=path.resolve(process.argv[2]||path.join(root,'work/partner-npc-p3-20261205/model-run03'))
const focused=process.argv.includes('--focused'),jobs=focused?require('./grounding-cases.json').cases.map(c=>({seed:c.seed,worldId:c.id})):protocol.runs.flatMap(seed=>protocol.worlds.map(world=>({seed,worldId:world.id})))
const limitArg=process.argv.find(a=>a.startsWith('--max-requests=')),requestLimit=limitArg?Number(limitArg.split('=')[1]):protocol.limits.maxRequests
if(!Number.isSafeInteger(requestLimit)||requestLimit<1||requestLimit>protocol.limits.maxRequests)throw Error('Request limit must be a positive integer within the protocol limit')
const relative=path.relative(path.join(root,'work'),out)
if(!relative||relative.startsWith('..')||path.isAbsolute(relative)||fs.existsSync(out))throw Error('Fresh isolated output under work required')
fs.mkdirSync(out,{recursive:true})
for(const name of ['protocol.json','transport.cjs','model-worker.cjs','run-model.cjs'])fs.copyFileSync(path.join(__dirname,name),path.join(out,name))
if(focused)for(const name of ['grounding-worker.cjs','grounding-cases.json'])fs.copyFileSync(path.join(__dirname,name),path.join(out,name))
fs.copyFileSync(path.join(root,'src/assistant/core/core/session.js'),path.join(out,'session-source.js'))
fs.copyFileSync(path.join(root,'src/shared/speech.js'),path.join(out,'speech-source.js'))
const binary=path.join(process.env.LOCALAPPDATA,'Programs/Ollama/ollama.exe'),log=fs.openSync(path.join(out,'ollama.log'),'wx'),rows=[]
let server,closed=false
const save=()=>fs.writeFileSync(path.join(out,'run.json'),JSON.stringify({startedAt,requestLimit,protocolSha256:crypto.createHash('sha256').update(fs.readFileSync(path.join(__dirname,'protocol.json'))).digest('hex'),endpoint:protocol.endpoint,model:protocol.model,serverPid:server?.pid,closed,rows},null,2)+'\n')
const startedAt=new Date().toISOString()
const wait=ms=>new Promise(r=>setTimeout(r,ms))
async function main(){
 try{await fetch(protocol.endpoint+'/api/version',{signal:AbortSignal.timeout(1000)});throw Error('Isolated port already in use')}catch(e){if(e.message==='Isolated port already in use')throw e}
 const before=await fetch('http://127.0.0.1:11434/api/ps').then(r=>r.json());fs.writeFileSync(path.join(out,'formal-models-before.json'),JSON.stringify(before,null,2))
 if(before.models?.length)throw Error('Formal model is in use; do not add evaluation load')
 server=spawn(binary,['serve'],{cwd:out,windowsHide:true,stdio:['ignore',log,log],env:{...process.env,OLLAMA_HOST:new URL(protocol.endpoint).host,OLLAMA_NUM_PARALLEL:'1',OLLAMA_MAX_LOADED_MODELS:'1',OLLAMA_MAX_QUEUE:'1',OLLAMA_NO_CLOUD:'1',CUDA_VISIBLE_DEVICES:'-1',HIP_VISIBLE_DEVICES:'-1',ROCR_VISIBLE_DEVICES:'-1',GGML_VK_VISIBLE_DEVICES:'-1'}})
 server.on('error',e=>{console.error(e);process.exitCode=1});save()
 for(let i=0;i<60;i++){if(server.exitCode!==null)throw Error('Isolated server exited');try{const r=await fetch(protocol.endpoint+'/api/version');if(r.ok)break}catch{}await wait(500);if(i===59)throw Error('Server startup timeout')}
 for(const {seed,worldId} of jobs){
  const used=rows.reduce((n,row)=>n+JSON.parse(fs.readFileSync(path.join(out,'seed-'+row.seed,row.worldId,'calls.json'))).length,0)
  if(used>=requestLimit)throw Error('Registered global request budget exhausted')
  const dest=path.join(out,'seed-'+seed,worldId);fs.mkdirSync(path.dirname(dest),{recursive:true})
  const child=spawn(process.execPath,[path.join(__dirname,focused?'grounding-worker.cjs':'model-worker.cjs'),dest,String(seed),worldId,String(requestLimit-used)],{cwd:root,windowsHide:true,stdio:['ignore','pipe','pipe']})
  const fd=fs.createWriteStream(path.join(out,seed+'-'+worldId+'.log'),{flags:'wx'});child.stdout.on('data',b=>{fd.write(b);process.stdout.write(b)});child.stderr.on('data',b=>{fd.write(b);process.stderr.write(b)})
  const exitCode=await new Promise((resolve,reject)=>{child.on('error',reject);child.on('exit',resolve)});fd.end();rows.push({seed,worldId,exitCode});save()
  if(exitCode!==0)throw Error('Stopped at failed model worker')
 }
} 
async function finish(){
 try{if(server?.pid&&server.exitCode===null){try{await fetch(protocol.endpoint+'/api/generate',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({model:protocol.model,keep_alive:0}),signal:AbortSignal.timeout(15000)})}catch{};server.kill();await Promise.race([new Promise(r=>server.once('exit',r)),wait(5000)])}}finally{closed=!!server&&(server.exitCode!==null||server.signalCode!==null);save();fs.closeSync(log)}
}
main().catch(e=>{fs.writeFileSync(path.join(out,'failure.json'),JSON.stringify({error:e.stack,at:new Date().toISOString()},null,2));console.error(e);process.exitCode=1}).finally(finish)
