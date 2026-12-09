'use strict'
// 0.96.1: JS is outside the OS hook chain. Native callback only updates counters;
// stdio/IPC and JSON run on separate threads/processes with a fail-closed lease.
const { spawn } = require('node:child_process')
const { randomUUID } = require('node:crypto')
const path = require('node:path')
const readline = require('node:readline')
const workerId = randomUUID()
const exe = path.join(__dirname,'resources','input-source-win.exe').replace(/app\.asar([\\/])/,'app.asar.unpacked$1')
let stopping=false, lastParent=Date.now(), pending=null, sending=0, deliverySeq=0, nativeFailure=null
const child=spawn(exe,[workerId],{windowsHide:true,stdio:['pipe','pipe','ignore']})
function flush(){
  if(sending||!pending||!process.connected)return
  const event={...pending,workerSentAt:Date.now(),workerParentAgeMs:Date.now()-lastParent,deliverySeq:++deliverySeq};pending=null;sending=deliverySeq
  // OS-pipe write completion is not proof the main thread consumed a frame.
  // One outstanding delivery plus one newest sample bounds consumer backlog.
  process.send(event,error=>{if(error)stop('parent-send-failed')})
}
function report(event){pending=event;flush()}
const lines=readline.createInterface({input:child.stdout})
lines.on('line',line=>{
  if(line.length>4096)return stop('invalid-native-frame')
  try{const e={...JSON.parse(line),workerReadAt:Date.now()};if(e.instanceId!==workerId)return stop('invalid-native-identity');if(e.type==='unavailable')nativeFailure=e;report(e)}catch{stop('invalid-native-frame')}
})
function stop(why){
  if(stopping)return;stopping=true
  clearInterval(lease)
  try{child.stdin.end('q\n')}catch{}
  report({type:'unavailable',instanceId:workerId,why,at:Date.now()})
  const end=setTimeout(()=>{try{child.kill()}catch{};process.exit(0)},200);end.unref()
}
process.on('message',m=>{
 if(m&&m.type==='lease')lastParent=Date.now()
 if(m&&m.type==='ack'&&m.deliverySeq===sending){lastParent=Date.now();sending=0;flush()}
 if(m&&m.type==='stop')stop('requested')
})
const lease=setInterval(()=>{
  // A healthy native observer does not stall OS dispatch when its consumer is
  // briefly busy. Input actions independently expire after 300ms. Ten seconds
  // without parent consumption detaches; IPC disconnect detaches immediately.
  if(!process.connected||Date.now()-lastParent>10000)return stop('parent-lease-expired')
  if(child.stdin.writableLength>128)return stop('native-lease-backpressure')
  try{child.stdin.write('h\n')}catch{stop('native-lease-failed')}
},250)
child.stdin.on('error',()=>stop('native-pipe-failed'))
child.on('error',e=>stop('native-start-failed:'+e.code))
child.on('exit',(code)=>{
  clearInterval(lease)
  report({type:'unavailable',instanceId:workerId,at:Date.now(),why:'native-exit:'+code,reasonCode:code,...(nativeFailure||{})})
  // Preserve the final diagnostic through a briefly busy consumer, boundedly.
  const deadline=Date.now()+1200
  const finish=setInterval(()=>{if((!pending&&!sending)||!process.connected||Date.now()>=deadline){clearInterval(finish);process.exit(0)}},25)
})
process.on('disconnect',()=>stop('parent-disconnected'))
process.on('SIGTERM',()=>stop('terminated'))
