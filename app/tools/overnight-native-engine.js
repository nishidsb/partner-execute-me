'use strict'
// Real Win32 SendInput at the existing pointer position. No click, typing or account action.
const fs=require('node:fs'),path=require('node:path'),{fork}=require('node:child_process'),{performance}=require('node:perf_hooks')
const out=process.argv[2];if(!out||!path.isAbsolute(out))throw Error('absolute evidence directory required');fs.mkdirSync(out,{recursive:true})
const source=require('../src/main/inputSource');source.start()
const records=[],record=(type,data={})=>{const row={at:Date.now(),mono:performance.now(),type,...data};records.push(row);fs.appendFileSync(path.join(out,'engine-timeline.jsonl'),JSON.stringify(row)+'\n')}
const child=fork(path.join(__dirname,'../src/main/cua/engine.js'),[],{stdio:['ignore','ignore','ignore','ipc'],windowsHide:true,serialization:'advanced'})
const pending=new Map();let seq=0,readyResolve;const ready=new Promise(r=>{readyResolve=r})
child.on('message',m=>{if(m.event==='ready')readyResolve();else if(pending.has(m.id)){const p=pending.get(m.id);pending.delete(m.id);clearTimeout(p.timer);source.singleton.end(p.act.id,m.ok?'completed':'failed');m.ok?p.resolve(m.result):p.reject(Error(m.error))}})
source.singleton.on('snapshot',s=>{try{if(child.connected)child.send({event:'input-status',snapshot:s})}catch{}})
source.singleton.on('action',a=>record('action',a))
function call(op,args={},base){return new Promise((resolve,reject)=>{const id=++seq,act=source.singleton.begin(op);const timer=setTimeout(()=>{pending.delete(id);source.singleton.end(act.id,'timeout');reject(Error('timeout'))},5000);pending.set(id,{resolve,reject,timer,act});child.send({id,op,args,inputContext:['move','key'].includes(op)?(base||act.base):undefined})})}
const wait=ms=>new Promise(r=>setTimeout(r,ms))
async function main(){
 try{
  await ready;for(let i=0;i<30&&!source.singleton.snapshot().available;i++)await wait(100)
  if(!source.singleton.snapshot().available)throw Error('monitor-unavailable')
  const before={source:source.singleton.snapshot(),idle:await call('idle')},point=await call('cursor');record('before',before)
  const base=source.singleton.checkpoint();await call('move',{x:point.x,y:point.y});await wait(200)
  const after={source:source.singleton.snapshot(),idle:await call('idle')};record('after-tagged-input',after)
  let failure='';try{await call('key',{keys:'NONEXISTENT_PROBE_KEY'})}catch(e){failure=e.message}record('invalid-input-failed',{error:failure,actions:source.singleton.snapshot().actions})
  source.stop();await wait(30);let unknown='';try{await call('move',{x:point.x,y:point.y})}catch(e){unknown=e.message}record('source-unavailable',{error:unknown,source:source.singleton.snapshot()})
  source.start();for(let i=0;i<30&&!source.singleton.snapshot().available;i++)await wait(100)
  let stale='';try{await call('move',{x:point.x,y:point.y},base)}catch(e){stale=e.message}record('restart-old-context',{error:stale,source:source.singleton.snapshot()})
  const result={executed:true,taggedInputObserved:after.source.own>before.source.own,humanSeqDelta:after.source.humanSeq-before.source.humanSeq,osIdleBeforeMs:before.idle.idleMs,osIdleAfterMs:after.idle.idleMs,invalidInputRejected:!!failure,unknownYielded:/让位/.test(unknown),newWorkerReady:source.singleton.snapshot().available,oldContextYielded:/让位/.test(stale),actionsCleaned:source.singleton.snapshot().actions===0,metadataOnly:true}
  result.pass=result.taggedInputObserved&&result.invalidInputRejected&&result.unknownYielded&&result.newWorkerReady&&result.oldContextYielded&&result.actionsCleaned
  fs.writeFileSync(path.join(out,'engine-result.json'),JSON.stringify(result,null,2));console.log(JSON.stringify(result));if(!result.pass)process.exitCode=1
 }finally{source.stop();child.kill()}
}
main().catch(e=>{console.error(e);process.exitCode=1})
