'use strict'
// Replay the retained failing tool proposal through the real owner and use one
// primary request to test its final answer. This is explicitly a partial replay.
const fs=require('node:fs'),path=require('node:path'),{pathToFileURL}=require('node:url')
const root=path.resolve(__dirname,'../..'),out=path.resolve(process.argv[2]||''),rel=path.relative(path.join(root,'work'),out)
if(!rel||rel.startsWith('..')||path.isAbsolute(rel)||fs.existsSync(out))throw Error('Fresh output required')
fs.mkdirSync(out,{recursive:true});delete process.env.RYZA_API_KEY
const report={startedAt:new Date().toISOString(),syntheticOnly:true,partialReplay:true,modelRequestLimit:1,modelCalls:[],replayedCalls:[]},save=()=>fs.writeFileSync(path.join(out,'result.json'),JSON.stringify(report,null,2)+'\n')
const core=p=>import(pathToFileURL(path.join(root,'src/assistant/core',p)).href)
async function main(){
 const initial=path.join(process.env.APPDATA,'ryza-assistant-app'),pointer=path.join(initial,'data-root.json'),formal=fs.existsSync(pointer)?JSON.parse(fs.readFileSync(pointer)).root||initial:initial
 const provider=JSON.parse(fs.readFileSync(path.join(formal,'assistant/config.json'))).provider,cfg=await core('config.js');cfg.initDataDir(path.join(out,'data'));cfg.getConfig().provider={...provider}
 const {Session}=await core('core/session.js'),{memory}=await core('memory/memoryStore.js'),models=await core('models/index.js');models.setChatFallback(null);const actual=models.createProvider(provider)
 const source=path.join(root,'work/partner-npc-p3-repair-20261205/primary-final/repeat-2/user-a/calls.json')
 const prior=JSON.parse(fs.readFileSync(source)).find(c=>c.messages?.at(-1)?.content==='我不再喜欢红茶，现在喜欢绿茶。'&&c.response?.toolCalls?.some(t=>t.name==='forget'))
 if(!prior)throw Error('Retained failure missing');report.replayedProposalSource=source
 const id='receipt-recovery';memory.extractTurn(id,'我喜欢红茶，请把这个偏好记住。','')
 const session=new Session({id,name:'莱莎',persona:require('./protocol.json').persona,replyLang:'zh',tools:['remember','forget']})
 session.history=[{role:'user',content:'我平时喜欢喝什么？',at:Date.now()-2000},{role:'assistant',content:'红茶。',at:Date.now()-1000}]
 let requests=0;session.provider={model:actual.model,baseUrl:actual.baseUrl,chat:async opts=>{
  if(++requests===1){report.replayedCalls.push({messages:opts.messages,response:prior.response});save();return prior.response}
  if(report.modelCalls.length>=1)throw Error('One-request recovery budget exhausted')
  const row={messages:opts.messages,startedAt:new Date().toISOString()};report.modelCalls.push(row);save();row.response=await actual.chat({...opts,maxTokens:768,signal:AbortSignal.timeout(120000)});save();return row.response
 }}
 report.result=await session.send('我不再喜欢红茶，现在喜欢绿茶。',{vision:false});report.facts=memory.list(id);report.completedAt=new Date().toISOString();save();console.log(report.result.content)
}
main().catch(error=>{report.error=error.stack;save();process.exitCode=1})
