'use strict'
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),os=require('node:os'),vm=require('node:vm')
const activity=require('../src/main/companion/activity')
const {createPreparation}=require('../src/main/companion/narrationPreparation')
const source=fs.readFileSync(path.join(__dirname,'../src/main/companion/index.js'),'utf8')
function fn(name){const m=new RegExp('^function '+name+' \\(', 'm').exec(source);assert.ok(m);return source.slice(m.index,source.indexOf('\n}',m.index)+2)}
function stageFixture(){
 const sandbox={module:{exports:{}},__dirname:path.join(__dirname,'../src/main'),require:id=>id==='electron'?{}:id==='./store'?{get:()=>({global:{companion:{}}})}:id==='./logger'?{log:()=>{}}:require(id)}
 vm.createContext(sandbox);vm.runInContext(fs.readFileSync(path.join(__dirname,'../src/main/stage.js'),'utf8'),sandbox)
 return sandbox.module.exports
}
test('activity transitions have directory-scoped generations; reads, ordinary steps and failed writes do not change them',()=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'activity-generation-')),a=path.join(root,'a'),b=path.join(root,'b')
 try{
  const p=activity.begin({dir:a,kind:'write'}),first=activity.generation(a);assert.ok(first>0);assert.equal(activity.generation(b),0)
  activity.current(a);activity.step(p.activityId,{dir:a,step:'draft'});assert.equal(activity.generation(a),first)
  activity.pause(p.activityId,{dir:a,why:'pending'});const paused=activity.generation(a);assert.equal(paused,first+1)
  const tmp=activity.currentFile(a)+'.tmp';fs.mkdirSync(tmp)
  assert.equal(activity.resume(p.activityId,{dir:a}),null);assert.equal(activity.generation(a),paused)
  fs.rmdirSync(tmp);activity.resume(p.activityId,{dir:a});activity.pause(p.activityId,{dir:a,why:'pending'})
  assert.equal(activity.generation(a),paused+2)
  activity.begin({dir:b,kind:'cook'});assert.equal(activity.generation(a),paused+2);assert.equal(activity.generation(b),1)
 }finally{fs.rmSync(root,{recursive:true,force:true})}
})
test('stage scene kind A -> B -> A advances generation, while text and same-kind details do not',()=>{
 const stage=stageFixture();stage.scene({kind:'write'});const first=stage.status().generation
 stage.scene({kind:'write',title:'new heading'});stage.appendText('text');assert.equal(stage.status().generation,first)
 stage.scene({kind:'files'});stage.scene({kind:'write'});assert.equal(stage.status().generation,first+2)
})
for(const transition of ['activity','stage'])test('production scene context rejects '+transition+' ABA while a claimed successor is awaiting audio',async()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'narration-scene-')),stage=stageFixture()
 try{
  const p=activity.begin({dir,kind:'write'});activity.pause(p.activityId,{dir});stage.scene({kind:'write'})
  const sandbox={activity,curWsDir:dir,curRoleId:()=> 'role-a',getDesktopAwareness:()=>({status:()=>({activity:{id:'desk'},generation:1})}),getRoleAway:()=>({keyNow:()=>''}),autonomyInst:null,sleepQuietNow:()=>false,nudgeRec:{},require:id=>id==='../stage'?stage:{state:()=>({on:false})}}
  vm.createContext(sandbox);vm.runInContext(fn('chatterSceneKey'),sandbox)
  let resolve,parent='playing';const pool=createPreparation({context:()=>sandbox.chatterSceneKey(),eligible:()=>({ok:true}),parentOutcome:()=>({status:parent}),synthesize:()=>new Promise(r=>{resolve=r})})
  const token=pool.prepare('次の話。',{parentSeq:1});await new Promise(r=>setImmediate(r));parent='ended';const result=pool.claim(token,'次の話。')
  if(transition==='activity'){activity.resume(p.activityId,{dir});activity.pause(p.activityId,{dir})}
  else{stage.scene({kind:'files'});stage.scene({kind:'write'})}
  resolve({ok:true,url:'old.wav'});assert.equal((await result).reason,'context-changed')
 }finally{fs.rmSync(dir,{recursive:true,force:true})}
})
test('production role-away change callback revokes prepared audio before any return announcement',()=>{
 let captured,invalidated=0
 const sandbox={require:()=>({create:opts=>{captured=opts;return{}}}),log:()=>{},narrationPreparation:{invalidate:()=>{invalidated++}},inner:{noteSelf:()=>{}},setImmediate:()=>{},}
 vm.createContext(sandbox);vm.runInContext('let roleAwayInst=null;\n'+fn('getRoleAway'),sandbox);sandbox.getRoleAway()
 for(const event of ['begin','end','expire','resume-consumed'])captured.onChange(event,{})
 assert.equal(invalidated,4)
})
