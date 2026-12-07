'use strict'
// Isolated actual production composition. Frozen expectations live below, not in classifiers.
const fs=require('node:fs'),path=require('node:path'),os=require('node:os')
const root=path.resolve(__dirname,'..'),out=process.argv[2]
if(!out||!path.isAbsolute(out))throw Error('explicit absolute output directory required')
fs.mkdirSync(out,{recursive:true})
const input=require('../src/main/inputSource'),nudge=require('../src/main/companion/idleNudge')
const presence=require('../src/main/companion/presence'),returns=require('../src/main/companion/returnEvents')
const expr=require('../src/main/companion/expression'),game=require('../src/main/gameAuto'),self=require('../src/main/companion/self')
const assert=require('node:assert/strict')
const ws=fs.mkdtempSync(path.join(os.tmpdir(),'overnight-host-'))
let t=Date.parse('2026-11-20T01:29:00+08:00'),mono=1000,sleep=nudge.onSleepDeclared({},t),device='explorer',role='r1'
sleep.sleepEvent={id:'sleep-fixed',at:t,source:'user-declaration'}
const src=input.create({now:()=>t,mono:()=>mono,instanceId:'replay'})
src.accept({type:'ready',instanceId:'worker'})
const p=presence.createPresence({now:()=>t,inputFacts:src.snapshot,sleepState:()=>sleep,idleSec:()=>src.snapshot().humanIdleMs==null?-1:src.snapshot().humanIdleMs/1000})
p.setContext({dir:ws,roleId:role});expr.setWsDir(()=>ws)
let backs=0,gs=game.freshState(t),lastPhase=''
const m=returns.create({now:()=>t,getFacts:p.get,onLeave:()=>{},onBack:e=>{backs++;returns.raiseBack(expr,e)}})
const rows=[],actualSpeech=[],writes=[]
function record(event,action='none'){
  const f=p.get(),s=src.snapshot(),row={at:new Date(t).toISOString(),event,input:{humanSeq:s.humanSeq,own:s.own,other:s.otherSeq,available:s.available},sleep:f.sleeping,userState:f.state,returnSignal:f.returnSignal,device,role,backEvents:backs,candidates:expr.list({dir:ws}).filter(x=>x.kind==='back'&&x.status==='pending').length,gameAction:action,spoken:actualSpeech.slice(),ledgerWrites:writes.slice()}
  const phase=JSON.stringify([f.sleeping,f.state,backs,s.available,s.own,device,role,action])
  if(phase!==lastPhase||event!=='tick'){rows.push(row);lastPhase=phase}
}
function step(event,ms=30000,injected=null){t+=ms;mono+=ms;src.accept({type:'heartbeat',instanceId:'worker'});if(injected!=null)src.accept({type:'input',instanceId:'worker',at:t,injected,tag:input.INPUT_TAG});m.tick();const r=game.tick(gs,{now:t,mono,enabled:true,full:true,pname:device,windowId:'shell',sleeping:p.get().sleeping,evidence:src.snapshot()});gs=r.st;record(event,r.action);assert.equal(r.action,'none','shell/unknown full screen must never create game mode');assert.equal(backs,0,'no back without matched departure')}
const llmPath=require.resolve('../src/main/companion/llm'),old=require.cache[llmPath]
require.cache[llmPath]={id:llmPath,filename:llmPath,loaded:true,exports:{chatStream:async({toolExec,messages})=>{fs.writeFileSync(path.join(out,'autonomy-final-request.json'),JSON.stringify({messages},null,2));await toolExec('space_write',{path:'own-notes.md',content:'这是角色自己的独立活动，未声称用户参与。'});return {content:'整理了自己的笔记。'}}}}
async function main(){
  try{
    record('01:29-sleep')
    const autonomy=require('../src/main/companion/autonomy').create({cfgGet:()=>({autonomyOn:true,autonomyLevel:2,autonomyDir:path.join(ws,'her-space'),autonomyOffPeakOn:false}),inputSource:src,idleSec:()=>900,now:()=>t,rand:()=>0,gameOn:()=>false,wsDir:()=>ws,pool:()=>({}),llmCfg:()=>({model:'fixture'}),userStateBlock:()=>require('../src/main/companion/sleepPolicy').block(sleep,t),onDone:r=>writes.push({kind:'independent-activity',ok:!!r.ok}),onSoliloquy:()=>{throw Error('no unsolicited speech during user sleep')}})
    fs.mkdirSync(path.join(ws,'her-space'),{recursive:true});const ar=await autonomy.tick({force:true});autonomy.stop()
    assert.ok(fs.existsSync(path.join(ws,'her-space','own-notes.md')),'own life continues while user sleeping');assert.ok(ar&&ar.ok)
    record('independent-activity')
    for(let i=0;i<1440;i++){if(i%30===0)device=['explorer','unknown-app','vlc','StartMenuExperienceHost'][Math.floor(i/30)%4];step(i===100?'dream-finished':i===900?'quiet-expired':'tick',30000,true)}
    assert.equal(p.get().sleeping,true);assert.equal(backs,0)
    // Same build, 14:53 message: state is cleared by an actual user message, not an idle edge.
    step('14:53-before-message',Date.parse('2026-11-20T14:53:00+08:00')-t)
    sleep=nudge.onUserTalk(sleep,t);p.noteUserMessage('早上好啊',{channel:'desktop'});returns.cancel(expr);m.tick();record('14:53-user-message')
    assert.equal(p.get().sleeping,false);assert.equal(backs,0)
    p.noteUserMessage('我出门了');m.tick();m.tick();record('confirmed-leave');step('leave-wait',11*60000)
    src.accept({type:'input',instanceId:'worker',at:t,injected:false});m.tick();m.tick();m.tick();record('confirmed-local-return')
    assert.equal(backs,1);const c=expr.list({dir:ws}).find(x=>x.kind==='back');assert.ok(c)
    const got=expr.claim({dir:ws,id:c.id,by:'desktop',now:t,roleId:'r1',workspace:ws,genId:'fixed'});assert.equal(got.ok,true)
    p.noteUserMessage('现在帮我看一下笔记');returns.cancel(expr);assert.equal(expr.stillValid({dir:ws,id:c.id,by:'desktop',now:t}).ok,false);record('generation-cancelled-by-user')
    const result={executed:true,pass:true,simulatedHours:12,rows:rows.length,unsourcedReturns:0,automaticGameStarts:0,ownActivityFile:true,speech:actualSpeech,source:'actual production modules and autonomy scheduler; injected clock/LLM only; isolated workspace'}
    fs.writeFileSync(path.join(out,'accelerated-timeline.jsonl'),rows.map(x=>JSON.stringify(x)).join('\n')+'\n');fs.writeFileSync(path.join(out,'host-result.json'),JSON.stringify(result,null,2));console.log(JSON.stringify(result))
  }finally{if(old)require.cache[llmPath]=old;else delete require.cache[llmPath];fs.rmSync(ws,{recursive:true,force:true})}
}
main().catch(e=>{fs.writeFileSync(path.join(out,'host-result.json'),JSON.stringify({executed:true,pass:false,error:e.stack},null,2));console.error(e);process.exitCode=1})
