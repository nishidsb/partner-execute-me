'use strict'
// Executes the production engine against a fake Win32 boundary: no global hook,
// OS input, application launch or model request. Assertions concern emitted input.
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path'),vm=require('node:vm'),{EventEmitter}=require('node:events'),{performance}=require('node:perf_hooks')
function engine(){
 const p=new EventEmitter(),sent=[],inputs=[],exits=[];p.send=(m,fn)=>{sent.push(m);if(fn)fn()};p.exit=code=>exits.push(code);p.pid=1
 const ffi={struct:()=>({}),union:()=>({}),array:()=>({}),proto:()=>({}),pointer:x=>x,register:x=>x,unregister(){},address:x=>x,load:()=>({func:decl=>(...args)=>{
  if(decl.includes('SendInput(')){inputs.push(...args[1].map(x=>structuredClone(x)));return args[0]}
  if(decl.includes('GetSystemMetrics'))return 1920
  if(decl.includes('GetForegroundWindow'))return 42
  if(decl.includes('GetCursorPos')){Object.assign(args[0],{x:20,y:20});return true}
  return true
 }})}
 vm.runInNewContext(fs.readFileSync(path.join(__dirname,'../src/main/cua/engine.js'),'utf8'),{require:n=>n==='koffi'?ffi:n==='../inputSource'?{INPUT_TAG:0x52595a41}:n==='./geometry'?require('../src/main/cua/geometry'):require(n),process:p,Buffer,console,setTimeout,clearTimeout,Set,Map,performance})
 const base={available:true,instanceId:'a',workerId:'w',humanSeq:0,otherSeq:0,unknownSeq:0,native:{humanButtons:0,humanModifiers:0}}
 function status(extra={}){p.emit('message',{event:'input-status',snapshot:{...base,...extra}})}status()
 let seq=0;function call(op,args={}){const id=++seq;p.emit('message',{id,op,args,inputContext:base});return id}
 const wait=ms=>new Promise(r=>setTimeout(r,ms))
 async function done(id){for(let i=0;i<100;i++){const m=sent.find(x=>x.id===id);if(m)return m;await wait(10)}throw Error('engine did not finish')}
 return {p,inputs,status,call,done,wait,exits,sent}
}
test('A41｜cancel between down/up emits one release and never retries click',async()=>{
 const e=engine(),id=e.call('click',{x:20,y:20,delay:100});for(let i=0;i<150&&!e.inputs.some(x=>x.type===0&&(x.u.mi.dwFlags&2));i++)await e.wait(2);e.p.emit('message',{event:'cancel',id});assert.equal((await e.done(id)).ok,false)
 const mouse=e.inputs.filter(x=>x.type===0).map(x=>x.u.mi.dwFlags);assert.equal(mouse.filter(x=>x&2).length,1);assert.equal(mouse.filter(x=>x&4).length,1)
 const n=e.inputs.length;await e.wait(120);assert.equal(e.inputs.length,n)
})
test('ON02｜takeover during continuous drag stops moves; physical held button is not released',async()=>{
 const e=engine(),id=e.call('drag',{x1:20,y1:20,x2:120,y2:20,durationMs:350});await e.wait(105)
 const n=e.inputs.length;e.status({humanSeq:1,native:{humanButtons:1,humanModifiers:0}});assert.equal((await e.done(id)).ok,false)
 assert.equal(e.inputs.length,n);assert.equal(e.inputs.filter(x=>x.type===0&&x.u.mi.dwFlags&4).length,0)
})
test('A41｜source loss releases own drag once; concurrent input is rejected without a queue',async()=>{
 const e=engine(),id=e.call('drag',{x1:20,y1:20,x2:120,y2:20,durationMs:350});await e.wait(85)
 const concurrent=e.call('click',{x:20,y:20});assert.equal((await e.done(concurrent)).ok,false)
 const n=e.inputs.length;e.status({available:false});assert.equal((await e.done(id)).ok,false);assert.equal(e.inputs.length,n+1);assert.equal(e.inputs.at(-1).u.mi.dwFlags,4)
})
test('A41｜cancel after completion cannot emit another release/click',async()=>{
 const e=engine(),id=e.call('click',{x:20,y:20,delay:5});assert.equal((await e.done(id)).ok,true);const n=e.inputs.length;e.p.emit('message',{event:'cancel',id});await e.wait(30);assert.equal(e.inputs.length,n)
})
test('A41｜stale health yields before another move and releases owned button',async()=>{
 const e=engine(),id=e.call('drag',{x1:20,y1:20,x2:120,y2:20,durationMs:800});assert.equal((await e.done(id)).ok,false);assert.equal(e.inputs.at(-1).u.mi.dwFlags,4)
 const n=e.inputs.length;await e.wait(100);assert.equal(e.inputs.length,n)
})
test('A41｜engine shutdown releases held modifier immediately before acknowledging exit',async()=>{
 const e=engine();e.call('key',{keys:'CTRL+A',delay:1000});await e.wait(15)
 assert.ok(e.inputs.some(x=>x.type===1&&!(x.u.ki.dwFlags&2)))
 e.p.emit('message',{event:'shutdown'});await e.wait(30)
 assert.deepEqual(e.exits,[0]);assert.ok(e.sent.some(x=>x.event==='stopped'))
 const keys=e.inputs.filter(x=>x.type===1);assert.equal(keys.filter(x=>!(x.u.ki.dwFlags&2)).length,2);assert.equal(keys.filter(x=>x.u.ki.dwFlags&2).length,2)
 const n=e.inputs.length;await e.wait(1100);assert.equal(e.inputs.length,n,'late operation callback cannot inject after shutdown')
})
test('A41｜named pipe and keyboard quit run input cleanup before app.quit',async()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'input-safety-')),order=[],shortcuts=new Map(),events=new EventEmitter()
 const safety=require('../src/main/inputSafety').create({app:{getVersion:()=> 'candidate',quit:()=>order.push('quit')},input:{singleton:{snapshot:()=>({available:false,health:{reason:'test'}}),on:(e,fn)=>{events.on(e,fn);return()=>events.off(e,fn)}},stop:()=>order.push('detach')},cua:{stop:()=>order.push('cua-stop'),cancelInput:()=>order.push('cancel')},shortcuts:{register:(k,fn)=>{shortcuts.set(k,fn);return true}},dir})
 try{
  safety.start();assert.equal(safety.register(),true)
  const net=require('node:net');const response=await new Promise((resolve,reject)=>{const s=net.createConnection(safety.status().pipe);let raw='';s.on('connect',()=>s.write('quit\n'));s.on('data',b=>raw+=b);s.on('end',()=>resolve(JSON.parse(raw)));s.on('error',reject)})
  assert.equal(response.ok,true);assert.deepEqual(order,['detach','cua-stop','quit']);shortcuts.get('Control+Alt+Shift+F12')();assert.equal(order.length,3)
 }finally{safety.stop();fs.rmSync(dir,{recursive:true,force:true})}
})
test('Spine｜actual installed 4.3 getTrack and legacy API support idle rotation',async()=>{
 const compat=require('../src/renderer/shared/spine-runtime-compat'),core=await import('@esotericsoftware/spine-core')
 const data=new core.SkeletonData();data.animations.push(new core.Animation('idle-a',[],1),new core.Animation('idle-b',[],1));const state=new core.AnimationState(new core.AnimationStateData(data));state.setAnimation(0,'idle-a',true)
 assert.equal(typeof state.getCurrent,'undefined');assert.equal(compat.currentTrack(state,0).animation.name,'idle-a')
 const pet=fs.readFileSync(path.join(__dirname,'../src/renderer/overlay/pet.js'),'utf8'),start=pet.indexOf('function idleRotateTick ()'),end=pet.indexOf('setInterval(idleRotateTick',start)
 const context={spineAnimCtx:{state,idlePool:data.animations},idleRotateAt:0,scheduleIdleRotate(){},applyMoodFace(){},window:{SPINE_RUNTIME_COMPAT:compat},document:{getElementById:()=>null},console:{warn(){}},spontaneousFidget(){}}
 vm.runInNewContext(pet.slice(start,end)+';idleRotateTick()',context)
 assert.equal(compat.currentTrack(state,0).animation.name,'idle-b');assert.equal(compat.currentTrack(state,0).mixDuration,0.45)
 const legacy={getCurrent:index=>index===0?'legacy':null};assert.equal(compat.currentTrack(legacy,0),'legacy');assert.equal(compat.currentTrack({tracks:['fallback']},0),'fallback')
})
