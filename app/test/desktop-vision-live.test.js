'use strict'
const test=require('node:test'),assert=require('node:assert/strict')
test('live telemetry is bounded and never retains image/OCR/title/prompt/reply or tokens',()=>{
 const a=require('../src/main/companion/desktopVisionLive').create();for(let i=0;i<120;i++)a.record({event:'capture-ready',at:i,traceId:'trace'+i,imageSha256:'a'.repeat(64),width:384,height:216,image:'PRIVATE',ocr:'PRIVATE',title:'PRIVATE',prompt:'PRIVATE',token:'SECRET',reply:'PRIVATE'})
 const s=a.snapshot();assert.equal(s.events.length,96);assert.equal(s.lastSeq,120);assert.ok(!JSON.stringify(s).includes('PRIVATE'));assert.ok(!JSON.stringify(s).includes('SECRET'));assert.equal(s.events.at(-1).width,384)
})
test('native failure timing diagnostic is retained without fabricating fresh presence',()=>{
 const a=require('../src/main/inputSource').create({now:()=>10000,mono:()=>10000});a.accept({type:'ready',instanceId:'test',at:10000,protocol:2,pid:123});a.accept({type:'unavailable',instanceId:'test',at:10000,reasonCode:6,finalEventAgeMs:4294967295,finalSourceTick:100,finalReceivedTick:99,finalPumpAgeMs:0});const s=a.snapshot();assert.equal(s.available,false);assert.equal(s.humanSeq,0);assert.equal(s.health.failure.eventAgeMs,4294967295)
})
test('CPU trial skips unused legacy OCR and budgets actual POST time after cold startup',async()=>{
 const {create}=require('../src/main/companion/desktopAwareness');let t=1000000,seq=1,ocr=0,posts=0,finish,submit,captures=0
 const c={desktopAwarenessOn:true,watchEnabled:true,desktopAwarenessVisual:true,screenTextOn:true,screenTextRect:{x:0,y:0,w:10,h:10}}
 const a=create({cfgGet:()=>c,role:()=> 'r',now:()=>t,approval:()=>({ok:true,trial:true,model:'fixture',longEdge:384,minIntervalMs:30000,perMinute:2}),readOcr:async()=>{ocr++;return'private'},
 capture:async()=>({image:'data:image/png;base64,AA==',hash:++captures%2?'00000000ffffffff':'ffffffff00000000'}),visual:async(image,o)=>{if(!posts){submit=()=>{posts++;o.onRequest()};return new Promise(resolve=>{finish=()=>resolve({ok:true,value:{scene:'browser'},backendStopped:true})})}posts++;o.onRequest();return{ok:true,value:{scene:'browser'},backendStopped:true}}})
 const tick=ms=>{t+=ms;seq++;a.sample({at:t,fg:{name:'chrome',hwnd:'1'},input:{available:true,humanIdleMs:1,humanSeq:seq}})}
 tick(1000);tick(1000);const first=a.drain();while(!submit)await new Promise(resolve=>setImmediate(resolve));t+=5000;submit();finish();await first;assert.equal(ocr,0)
 tick(26000);await a.drain();assert.equal(posts,1);tick(4000);await a.drain();assert.equal(posts,2);assert.equal(ocr,0);a.stop()
})
test('pause checkbox immediately patches one key without saving provider credentials',async()=>{
 const fs=require('fs'),path=require('path'),vm=require('vm'),src=fs.readFileSync(path.resolve(__dirname,'../src/renderer/companion/app.js'),'utf8'),start=src.indexOf('async function desktopAwarenessPauseChanged ()'),end=src.indexOf("$('cpDesktopPaused')?.addEventListener",start),el={checked:true,disabled:false},calls=[];let refresh=0
 assert.ok(start>0&&end>start)
 const run=vm.runInNewContext(src.slice(start,end)+'\ndesktopAwarenessPauseChanged',{$:()=>el,window:{companion:{patchSettings:async p=>calls.push(JSON.parse(JSON.stringify(p)))}},desktopAwarenessRefresh:async()=>{refresh++}})
 await run();assert.deepEqual(calls,[{desktopAwarenessPaused:true}]);assert.equal(el.disabled,false);assert.equal(refresh,1)
})
test('owned launch metadata preserves exact CPU argv but redacts its private API capability',async()=>{
 // Metadata/transport test: substitute files together with the owned process.
 // This must not require a user's installed model directory or load a model.
 const original=require('../src/main/companion/desktopVisionTrial').approved({desktopAwarenessTrialOn:true})
 const sha=require('node:crypto').createHash('sha256').update(require('node:fs').readFileSync(process.execPath)).digest('hex')
 const entry={...original,runtime:process.execPath,artifacts:['runtime','model','projector'].map(role=>({role,path:process.execPath,sha256:sha}))};let capability
 const backend=require('../src/main/companion/desktopVisionTrialBackend').create({createOwned:options=>{capability=options.args[options.args.indexOf('--api-key')+1];return{started:Promise.resolve({rootPid:123,verifiedArtifacts:[]}),metrics:async()=>({activeProcesses:2,availableMemoryBytes:8*1024**3}),stop:async()=>({backendStopped:true,activeProcesses:0,rootExited:true})}},fetchImpl:async(url,o={})=>o.method?{ok:true,json:async()=>({model:entry.modelId,choices:[{finish_reason:'stop',message:{content:'"game"'}}]})}:{ok:true}})
 try{assert.equal((await backend.describe('data:image/png;base64,AA==',{allowed:()=>true},entry)).ok,true);const m=await backend.metrics();assert.equal(m.launch.exe,entry.runtime);assert.ok(m.launch.args.includes('--no-mmproj-offload'));assert.equal(m.launch.args[m.launch.args.indexOf('-ngl')+1],'0');assert.equal(m.launch.args[m.launch.args.indexOf('-t')+1],'2');assert.ok(m.launch.args.includes('[redacted]'));assert.ok(!JSON.stringify(m).includes(capability))}finally{await backend.dispose()}
})
