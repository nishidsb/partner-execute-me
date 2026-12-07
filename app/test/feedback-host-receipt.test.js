'use strict'
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),vm=require('node:vm')
const source=fs.readFileSync(process.env.FEEDBACK_HOST_BEFORE||path.join(__dirname,'../src/main/companion/index.js'),'utf8')
const start=source.indexOf("  ipcMain.handle('mind:feedback-reset'")
const end=source.indexOf('  // 0.37.0',start)
assert.ok(start>=0&&end>start)
const fragment=source.slice(start,end)
function fixture(receipt){
 const handlers=new Map(),logs=[]
 vm.runInNewContext(fragment,{ipcMain:{handle:(channel,fn)=>handlers.set(channel,fn)},inner:{resetFeedback:()=>receipt,rollbackFeedback:()=>receipt},log:s=>logs.push(s),Date,Math,Number})
 return{handlers,logs}
}
for(const channel of ['mind:feedback-reset','mind:feedback-rollback']){
 test(channel+' forwards failure and logs no completed change on rejected persistence',()=>{
  const receipt={ok:false,committed:false,error:'state-write-failed'},f=fixture(receipt)
  assert.equal(f.handlers.get(channel)(null,1),receipt)
  assert.equal(f.logs.length,1)
  assert.doesNotMatch(f.logs[0],/情绪已清零|状态已回滚到/)
  assert.match(f.logs[0],/state-write-failed/)
 })
 test(channel+' requires an explicit committed receipt instead of an unconfirmed success object',()=>{
  const receipt={ok:true,at:Date.now(),state:{quiet:0,cold:0}},f=fixture(receipt)
  f.handlers.get(channel)(null,1)
  assert.doesNotMatch(f.logs.join('\n'),/情绪已清零|状态已回滚到/)
  assert.match(f.logs.join('\n'),/提交未确认/)
 })
 test(channel+' reports committed main state separately from a failed snapshot',()=>{
  const receipt={ok:true,committed:true,snapshotCommitted:false,at:Date.now(),state:{quiet:0,cold:0}},f=fixture(receipt)
  assert.equal(f.handlers.get(channel)(null,1),receipt)
  assert.match(f.logs.join('\n'),/情绪已清零|状态已回滚到/)
  assert.match(f.logs.join('\n'),/状态快照未保存/)
 })
}
test('rollback keeps no-snapshot distinct from a failed durable write',()=>{
 const f=fixture({ok:false,error:'no-snapshot'})
 f.handlers.get('mind:feedback-rollback')(null,1)
 assert.match(f.logs[0],/那个时间点没有快照/)
})

const panelSource=fs.readFileSync(process.env.FEEDBACK_PANEL_BEFORE||path.join(__dirname,'../src/renderer/companion/app.js'),'utf8')
const panelStart=panelSource.indexOf('  const doRoll = async (hours, btn) => {')
const panelEnd=panelSource.indexOf("  $('cpFbSearch').onclick",panelStart)
assert.ok(panelStart>=0&&panelEnd>panelStart)
function panelFixture(receipt){
 const nodes=Object.fromEntries(['cpFbStat','cpFbRoll6','cpFbRoll24','cpFbRoll168','cpFbReset'].map(id=>[id,{textContent:'old',disabled:false}]))
 let reads=0
 vm.runInNewContext(panelSource.slice(panelStart,panelEnd),{$:id=>nodes[id],inv:async()=>receipt,t:key=>key,loadFb:async()=>{reads++;nodes.cpFbStat.textContent='fresh committed state'}})
 return{nodes,reads:()=>reads}
}
for(const button of ['cpFbReset','cpFbRoll6']){
 test('settings '+button+' shows a save failure without refreshing a false success',async()=>{
  const f=panelFixture({ok:false,committed:false,error:'EACCES'})
  await f.nodes[button].onclick()
  assert.equal(f.reads(),0)
  assert.equal(f.nodes.cpFbStat.textContent,'fb.saveFail')
 })
 test('settings '+button+' displays a committed update and a separate snapshot warning',async()=>{
  const f=panelFixture({ok:true,committed:true,snapshotCommitted:false})
  await f.nodes[button].onclick()
  assert.equal(f.reads(),1)
  assert.equal(f.nodes.cpFbStat.textContent,'fresh committed state\nfb.snapshotFail')
 })
}
test('settings rollback keeps missing snapshot distinct from a write failure',async()=>{
 const f=panelFixture({ok:false,error:'no-snapshot'})
 await f.nodes.cpFbRoll24.onclick()
 assert.equal(f.nodes.cpFbStat.textContent,'fb.rollFail')
})
