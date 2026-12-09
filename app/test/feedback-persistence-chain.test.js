'use strict'
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path'),vm=require('node:vm')
const self=require('../src/main/companion/self'),inner=require('../src/main/companion/inner')
const hostSource=fs.readFileSync(path.join(__dirname,'../src/main/companion/index.js'),'utf8')
const panelSource=fs.readFileSync(path.join(__dirname,'../src/renderer/companion/app.js'),'utf8')
const hostStart=hostSource.indexOf("  ipcMain.handle('mind:feedback-reset'")
const hostEnd=hostSource.indexOf('  // 0.37.0',hostStart)
const panelStart=panelSource.indexOf('  const doRoll = async (hours, btn) => {')
const panelEnd=panelSource.indexOf("  $('cpFbSearch').onclick",panelStart)
assert.ok(hostStart>=0&&hostEnd>hostStart&&panelStart>=0&&panelEnd>panelStart)
function fixture(ws){
 const handlers=new Map(),logs=[],calls=[]
 vm.runInNewContext(hostSource.slice(hostStart,hostEnd),{ipcMain:{handle:(key,fn)=>handlers.set(key,fn)},inner,log:s=>logs.push(s),Date,Math,Number})
 const nodes=Object.fromEntries(['cpFbStat','cpFbRoll6','cpFbRoll24','cpFbRoll168','cpFbReset'].map(id=>[id,{textContent:'old',disabled:false}]))
 const adapter={mindFeedbackReset:'mind:feedback-reset',mindFeedbackRollback:'mind:feedback-rollback'}
 vm.runInNewContext(panelSource.slice(panelStart,panelEnd),{
  $:key=>nodes[key],t:key=>key,
  inv:async(key,...args)=>{const result=handlers.get(adapter[key])(null,...args);calls.push(result);return result},
  loadFb:async()=>{nodes.cpFbStat.textContent=String(inner.state().mood)}
 })
 return{nodes,logs,calls}
}
test('actual self → inner → IPC → settings failure preserves durable mood and exposes failure; retry commits once',async()=>{
 const ws=fs.mkdtempSync(path.join(os.tmpdir(),'ryza-feedback-chain-'))
 try{
  self.patchState(ws,{mood:0.2,moodAt:Date.now(),quiet:0.4,silenceMigratedAt:Date.now()})
  inner.setContext({roleId:'feedback-chain',wsDir:ws,feedback:'on',log:()=>{},llmCfg:null})
  const f=fixture(ws),file=path.join(ws,'self/state.json'),before=fs.readFileSync(file,'utf8'),snapshots=self.stateHistory(ws,100).length
  const rename=fs.renameSync
  fs.renameSync=(from,to)=>{if(path.resolve(to)===path.resolve(file))throw Object.assign(new Error('fixture EACCES'),{code:'EACCES'});return rename(from,to)}
  try{await f.nodes.cpFbReset.onclick()}finally{fs.renameSync=rename}
  assert.equal(f.calls[0].ok,false)
  assert.equal(f.calls[0].committed,false)
  assert.equal(f.nodes.cpFbStat.textContent,'fb.saveFail')
  assert.equal(fs.readFileSync(file,'utf8'),before)
  assert.equal(self.stateHistory(ws,100).length,snapshots)
  assert.equal(inner.state().mood<0.3,true)
  assert.doesNotMatch(f.logs.join('\n'),/情绪已清零/)
  await f.nodes.cpFbReset.onclick()
  assert.equal(f.calls[1].ok,true)
  assert.equal(f.calls[1].committed,true)
  assert.equal(Number(f.nodes.cpFbStat.textContent),0.5)
  assert.equal(JSON.parse(fs.readFileSync(file,'utf8')).mood,0.5)
  assert.equal(self.stateHistory(ws,100).length,snapshots+1)
  assert.equal(f.logs.filter(s=>s.includes('情绪已清零')).length,1)
 }finally{inner.setContext({wsDir:'',roleId:''});fs.rmSync(ws,{recursive:true,force:true})}
})
