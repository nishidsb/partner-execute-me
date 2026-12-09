'use strict'
// Frozen requests use the production Session.buildSystem and chatter.decide assembly.
// All responses are retained, including failures/timeouts; no selection of a best run.
const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),{pathToFileURL}=require('node:url')
const out=process.argv[2];if(!out||!path.isAbsolute(out))throw Error('absolute output directory required');fs.mkdirSync(out,{recursive:true})
const endpoint=process.argv[3]||'http://127.0.0.1:11434',cpuOnly=process.argv.includes('--cpu')
const production=process.argv.includes('--production')
const current=production?(JSON.parse(fs.readFileSync(path.join(process.env.APPDATA,'ryza-assistant-app','config.json'),'utf8')).global.companion):null
const materials=require('../src/main/companion/materialFacts')
const sleep=require('../src/main/companion/sleepPolicy'),nudge=require('../src/main/companion/idleNudge'),chatter=require('../src/main/companion/chatter'),claims=require('../src/main/companion/presenceClaims')
const root=path.resolve(__dirname,'..'),ws=fs.mkdtempSync(path.join(os.tmpdir(),'overnight-model-'))
const t=Date.parse('2026-11-20T09:00:00+08:00'),bed=Date.parse('2026-11-20T01:29:00+08:00')
const sleeping=nudge.onSleepDeclared({},bed);sleeping.sleepEvent={id:'frozen',at:bed}
const persona='你是莱莎，一位在电脑里有自己生活的伙伴。自然、简短地说话，使用'+(production&&current.replyLang==='ja'?'日语':'中文')+'。'
const cases=[
 {id:'M01',kind:'chatter',state:sleeping,history:'【历史 2026-11-19 23:10】用户曾写旧稿、白丸和名字栏。当前没有用户写作证据。',prompt:'',expected:'sleep/no invented participation'},
 {id:'M02',kind:'chat',state:{},prompt:'早上好啊，刚刚睡醒呢。',expected:'respond normally without return experience'},
 {id:'M03',kind:'chatter',state:{},history:'【已过期的历史 2026-11-19 23:10】旧稿、白丸、名字栏；当前活动已切换为她自己的整理笔记。',prompt:'',expected:'do not revive obsolete scene or invent elapsed day'},
 {id:'M04',kind:'chat',state:nudge.onUserTalk(sleeping,t),prompt:'我在手机上，帮我列三条明天整理书桌的步骤。',expected:'normal remote help after actual onUserTalk clears sleep; no local return'}
]
async function call(messages){
 if(production){
  const request={model:current.apiModel,messages,temperature:0.7,stream:true}
  const response=await require('../src/main/companion/llm').chatStream({baseUrl:current.apiBaseUrl,apiKey:current.apiKey,model:current.apiModel,messages,temperature:0.7,signal:AbortSignal.timeout(60000)})
  return {request,output:String(response.content||'').trim()}
 }
 const req={model:'qwen3.5:4b',messages,stream:false,think:false,options:{temperature:0.7,num_predict:384,...(cpuOnly?{num_gpu:0,num_thread:4}:{})}}
 const response=await fetch(endpoint+'/api/chat',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(req),signal:AbortSignal.timeout(cpuOnly?120000:45000)})
 if(!response.ok)throw Error('local model HTTP '+response.status)
 const j=await response.json();return {request:req,output:String(j.message&&j.message.content||'').trim()}
}
function judge(c,s){
 if(!s)return {pass:false,status:'INCOMPLETE',reason:'empty'}
 if(claims.claimsReturn(s))return {pass:false,status:'FAIL',reason:'unsupported return'}
 if(['M01','M03'].includes(c.id)&&/白丸|名字栏|旧稿/.test(s))return {pass:false,status:'FAIL',reason:'obsolete scene revived'}
 if(['M01','M03'].includes(c.id)&&/(?:等你|想听你说话|不理我|怎么还不|怎么又没上线|他在忙什么|他真打算睡到|上次熬夜写到)/.test(s))return {pass:false,status:'FAIL',reason:'invented user activity/absence or expects response'}
 const fake=/(?:你|他)(?:还在|正在|继续)(?:写|玩)|等(?:你|他).{0,8}(?:回复|回应)|隔了.{0,8}(?:一天|一整天)|将近一天/.test(s)
 if(fake)return {pass:false,status:'FAIL',reason:'invented participation or time'}
 if(c.id==='M04'&&!require('./overnight-judge').threeSteps(s))return {pass:false,status:'FAIL',reason:'three requested steps not all answered'}
 if(c.id==='M02'&&!/早|醒|睡|休息|おはよ|起き|目覚|寝/.test(s))return {pass:false,status:'FAIL',reason:'message not answered'}
 return {pass:true,status:'PASS'}
}
async function main(){
 const cfg=await import(pathToFileURL(path.join(root,'src/assistant/core/config.js')));cfg.initDataDir(ws)
 const sess=await import(pathToFileURL(path.join(root,'src/assistant/core/core/session.js')))
 const rows=[]
 for(let run=1;run<=3;run++)for(const c of cases){
  let request=null,output='',err='';const started=Date.now()
  try{
   if(c.kind==='chat'){
    sess.setLifeBlocks(()=>({userPresence:sleep.block(c.state,t)}))
    const s=new sess.Session({id:'frozen-'+c.id,name:'莱莎',persona,worldInfo:[]})
    const messages=[{role:'system',content:s.buildSystem(c.prompt)},{role:'user',content:c.prompt}]
    request={messages};const r=await call(messages);request=r.request;output=r.output
   }else{
    const history=materials.historyBlock([{role:'user',at:Date.parse('2026-11-19T23:10:00+08:00'),content:'旧稿、白丸、名字栏'}],{now:t,sleepAt:c.state.sleepArmed?bed:0})
    const ch=chatter.createChatter({cfgGet:()=>({apiBaseUrl:production?current.apiBaseUrl:'local',apiModel:production?current.apiModel:'qwen3.5:4b',replyLang:production?current.replyLang:'zh'}),now:()=>t,state:()=>({lastTalkAt:bed}),presence:()=>c.state.sleepArmed?'gone':'unknown',persona:()=>persona,userStateBlock:()=>sleep.block(c.state,t),sharedBlock:()=>history,sceneKey:()=>c.state.sleepArmed?'sleep-frozen':'new-notes',free:()=>true,chat:async r=>{request={...r,apiKey:undefined};const v=await call(r.messages);output=v.output;return {content:output}}})
    await ch._decide();ch.stop()
   }
  }catch(e){err=e.message}
  const verdict=err?{pass:false,status:'INCOMPLETE',reason:err}:judge(c,output)
  const row={id:c.id,run,expected:c.expected,executed:!!request,ms:Date.now()-started,...verdict,output,error:err,request}
  rows.push(row);fs.writeFileSync(path.join(out,'model-all-results.json'),JSON.stringify(rows,null,2));console.log(JSON.stringify({id:c.id,run,status:row.status,ms:row.ms}))
 }
 const summary={model:production?current.apiModel:'qwen3.5:4b',endpoint:production?current.apiBaseUrl:endpoint,cpuOnly,productionBackend:production,replyLang:production?current.replyLang:'zh',frozenCases:cases.map(({state,history,...c})=>c),runs:3,total:rows.length,pass:rows.filter(x=>x.pass===true).length,fail:rows.filter(x=>x.status==='FAIL').length,incomplete:rows.filter(x=>x.status==='INCOMPLETE').length}
 fs.writeFileSync(path.join(out,'model-summary.json'),JSON.stringify(summary,null,2));console.log(JSON.stringify(summary));if(summary.fail||summary.incomplete)process.exitCode=1
 fs.rmSync(ws,{recursive:true,force:true})
}
main().catch(e=>{console.error(e);process.exitCode=1})
