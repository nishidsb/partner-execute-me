'use strict'
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path'),net=require('node:net'),{EventEmitter}=require('node:events')
async function fixture(){
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'exit-control-')),order=[],events=new EventEmitter()
 const safety=require('../src/main/inputSafety').create({app:{getVersion:()=> '0.96.2',quit:()=>order.push('quit')},input:{singleton:{snapshot:()=>({available:true,health:{state:'ready'}}),on:(e,fn)=>{events.on(e,fn);return()=>events.off(e,fn)}},stop:()=>order.push('detach')},cua:{stop:()=>order.push('cua-stop'),cancelInput:()=>order.push('cancel')},shortcuts:{register:()=>true},dir})
 safety.start();safety.register()
 let health
 for(let i=0;i<50;i++){health=JSON.parse(fs.readFileSync(safety.file));if(health.control.port)break;await new Promise(r=>setTimeout(r,10))}
 assert.ok(health.control.port);assert.equal(health.control.host,'127.0.0.1')
 async function request(value){return new Promise((resolve,reject)=>{
  const s=net.createConnection({host:'127.0.0.1',port:health.control.port});let raw=''
  s.setTimeout(2000,()=>{s.destroy();reject(Error('control timeout'))});s.on('connect',()=>s.write(JSON.stringify(value)+'\n'));s.on('data',b=>raw+=b);s.on('end',()=>resolve(raw?JSON.parse(raw):null));s.on('error',reject)
 })}
 return {safety,health,order,request,close(){safety.stop();fs.rmSync(dir,{recursive:true,force:true})}}
}
test('A41 exit｜loopback rejects missing/wrong capability and null; application remains alive',async()=>{
 const w=await fixture();try{
  for(const v of [null,{cmd:'quit'},{cmd:'quit',token:'wrong'}]){assert.equal((await w.request(v)).ok,false);assert.equal(w.order.length,0)}
  const s=await w.request({cmd:'status',token:w.health.control.token});assert.equal(s.version,'0.96.2');assert.equal('token' in s.control,false);assert.equal(w.order.length,0)
 }finally{w.close()}
})
test('A41 exit｜authenticated quit releases input before app.quit and never duplicates shutdown',async()=>{
 const w=await fixture();try{
  assert.equal((await w.request({cmd:'quit',token:w.health.control.token})).ok,true);assert.deepEqual(w.order,['detach','cua-stop','quit'])
  w.safety.quit();assert.equal(w.order.length,3)
 }finally{w.close()}
})
test('A41 exit｜old process capability cannot stop another instance',async()=>{
 const a=await fixture(),b=await fixture();try{
  assert.notEqual(a.health.control.token,b.health.control.token);assert.equal((await b.request({cmd:'quit',token:a.health.control.token})).reason,'unauthorized');assert.equal(b.order.length,0)
 }finally{a.close();b.close()}
})
