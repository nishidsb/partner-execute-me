'use strict'
const test=require('node:test'),assert=require('node:assert/strict'),{create}=require('../src/main/inputSourceRecovery')
const flush=()=>new Promise(resolve=>setImmediate(resolve))
test('bounded input recovery: transient only, backoff, single-flight, two per ten minutes',async()=>{
 let t=1000000,n=0,finish,reason='native-reason:6',available=false
 const r=create({snapshot:()=>({available,health:{reason}}),restart:()=>{n++;return new Promise(resolve=>{finish=()=>resolve({stopped:true,started:true})})},enabled:()=>true,now:()=>t})
 r.tick();t+=1999;r.tick();assert.equal(n,0);t++;r.tick();await flush();assert.equal(n,1)
 t+=10000;r.tick();assert.equal(n,1);finish();await flush();r.tick();t+=29999;r.tick();assert.equal(n,1);t++;r.tick();await flush();assert.equal(n,2);finish();await flush();t+=60000;r.tick();assert.equal(n,2);assert.equal(r.status().exhausted,true)
 available=true;r.tick();t+=300000;r.tick();assert.equal(r.status().attempts,0)
})
test('emergency F11/manual stop and disabled trial are never restarted',async()=>{
 for(const reason of ['native-reason:4','native-reason:5','requested','emergency-quit','stopped','not-started']){let t=1000000,n=0;const r=create({snapshot:()=>({available:false,health:{reason}}),restart:async()=>{n++},enabled:()=>true,now:()=>t});r.tick();t+=60000;r.tick();await flush();assert.equal(n,0,reason)}
 let t=1000000,n=0;const r=create({snapshot:()=>({available:false,health:{reason:'native-reason:6'}}),restart:async()=>{n++},enabled:()=>false,now:()=>t});r.tick();t+=60000;r.tick();await flush();assert.equal(n,0)
})
test('recovery does not restart a transiently delayed source that recovers itself',async()=>{
 let t=1000000,n=0,available=false;const r=create({snapshot:()=>({available,health:{reason:'late-native-frame'}}),restart:async()=>{n++},enabled:()=>true,now:()=>t});r.tick();available=true;t+=3000;r.tick();await flush();assert.equal(n,0)
})
