'use strict'
// No GUI, account, message sending or production workspace. Real-time OS source + production host boundary.
const fs=require('node:fs'),path=require('node:path'),{performance}=require('node:perf_hooks'),crypto=require('node:crypto')
const out=process.argv[2],seconds=Number(process.argv[3])||600
if(!out||!path.isAbsolute(out))throw Error('absolute observation directory required');fs.mkdirSync(out,{recursive:true})
const source=require('../src/main/inputSource'),nudge=require('../src/main/companion/idleNudge'),presence=require('../src/main/companion/presence'),ret=require('../src/main/companion/returnEvents'),expr=require('../src/main/companion/expression'),game=require('../src/main/gameAuto')
const ws=path.join(out,'isolated-workspace');fs.mkdirSync(ws,{recursive:true})
const start=Date.now(),startMono=performance.now(),sleep=nudge.onSleepDeclared({},start);sleep.sleepEvent={id:crypto.randomUUID(),at:start}
const p=presence.createPresence({inputFacts:source.singleton.snapshot,sleepState:()=>sleep,idleSec:source.idleSec});p.setContext({dir:ws,roleId:'observation'});expr.setWsDir(()=>ws)
let back=0,ticks=0,gameStarts=0,st=game.freshState(start),sourceLost=0
const m=ret.create({getFacts:p.get,onBack:e=>{back++;ret.raiseBack(expr,e)}})
const files=['inputSource.js','inputSourceWorker.js','gameAuto.js','windowIdentity.js','companion/presence.js','companion/returnEvents.js','companion/missing.js','companion/sleepPolicy.js']
const build=Object.fromEntries(files.map(f=>[f,crypto.createHash('sha256').update(fs.readFileSync(path.join(__dirname,'../src/main',f))).digest('hex')]))
source.start();fs.writeFileSync(path.join(out,'observation-build.json'),JSON.stringify({start,seconds,pid:process.pid,build},null,2))
const timer=setInterval(()=>{
 ticks++;const input=source.singleton.snapshot(),facts=p.get();m.tick()
 const r=game.tick(st,{now:Date.now(),mono:performance.now(),full:true,pname:'explorer',windowId:'shell',enabled:true,evidence:input,sleeping:facts.sleeping});st=r.st;if(r.action==='enter')gameStarts++;if(!input.available)sourceLost++
 const row={at:new Date().toISOString(),elapsedMs:performance.now()-startMono,input:{available:input.available,humanSeq:input.humanSeq,own:input.own,other:input.otherSeq,unknown:input.unknownSeq},sleep:facts.sleeping,presence:facts.state,returnSignal:facts.returnSignal,back,candidates:expr.list({dir:ws}).length,gameStarts,spoken:0,ledgerFalseParticipation:0,userMessages:0}
 fs.appendFileSync(path.join(out,'observation-timeline.jsonl'),JSON.stringify(row)+'\n')
 if(performance.now()-startMono>=seconds*1000){
  clearInterval(timer);source.stop()
  const unchanged=files.every(f=>crypto.createHash('sha256').update(fs.readFileSync(path.join(__dirname,'../src/main',f))).digest('hex')===build[f])
  const result={executed:true,pass:back===0&&gameStarts===0&&facts.sleeping&&unchanged,start,end:Date.now(),elapsedMs:performance.now()-startMono,ticks,sourceLost,back,gameStarts,spoken:0,userMessages:0,buildUnchanged:unchanged,scope:'isolated real-time production source/presence/missing/gameAuto; no production account or model output; not overnight'}
  fs.writeFileSync(path.join(out,'observation-result.json'),JSON.stringify(result,null,2));console.log(JSON.stringify(result))
 }
},1000)
