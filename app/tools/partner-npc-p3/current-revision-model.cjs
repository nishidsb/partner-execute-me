'use strict'
const fs=require('node:fs'),path=require('node:path'),{pathToFileURL}=require('node:url')
const root=path.resolve(__dirname,'../..'),out=path.resolve(process.argv[2]||''),rel=path.relative(path.join(root,'work'),out)
if(!rel||rel.startsWith('..')||path.isAbsolute(rel)||fs.existsSync(out))throw Error('Fresh output required')
fs.mkdirSync(out,{recursive:true});delete process.env.RYZA_API_KEY
const core=p=>import(pathToFileURL(path.join(root,'src/assistant/core',p)).href),report={startedAt:new Date().toISOString(),syntheticOnly:true,controlledSetup:true,requestLimit:2,calls:[],turns:[]}
const save=()=>fs.writeFileSync(path.join(out,'result.json'),JSON.stringify(report,null,2)+'\n')
async function main(){
 const initial=path.join(process.env.APPDATA,'ryza-assistant-app'),pointer=path.join(initial,'data-root.json'),formal=fs.existsSync(pointer)?JSON.parse(fs.readFileSync(pointer)).root||initial:initial
 const provider=JSON.parse(fs.readFileSync(path.join(formal,'assistant/config.json'))).provider
 const cfg=await core('config.js');cfg.initDataDir(path.join(out,'data'));cfg.getConfig().provider={...provider}
 const {Session}=await core('core/session.js'),{memory}=await core('memory/memoryStore.js'),models=await core('models/index.js');models.setChatFallback(null)
 const actual=models.createProvider(provider);report.model=provider.model
 for(const id of ['current-1','current-2']){
  memory.extractTurn(id,'我喜欢红茶，请把这个偏好记住。','')
  const session=new Session({id,name:'莱莎',persona:require('./protocol.json').persona,tools:[],replyLang:'zh'})
  session.history=[{role:'user',content:'我平时喜欢喝什么？',at:Date.now()-2000},{role:'assistant',content:'你喜欢红茶。',at:Date.now()-1000}]
  session.provider={model:actual.model,baseUrl:actual.baseUrl,chat:async opts=>{
   if(report.calls.length>=2)throw Error('Request budget exhausted')
   const row={messages:opts.messages};report.calls.push(row);save();row.response=await actual.chat({...opts,maxTokens:768,signal:AbortSignal.timeout(120000)});save();return row.response
  }}
  const turn={id,userText:'我不再喜欢红茶，现在喜欢绿茶。'};report.turns.push(turn);turn.result=await session.send(turn.userText,{vision:false});turn.facts=memory.list(id);save();console.log(JSON.stringify({id,answer:turn.result.content}))
 }
 report.completedAt=new Date().toISOString();save()
}
main().catch(error=>{report.error=error.stack;save();process.exitCode=1})
