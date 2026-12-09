'use strict'
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),vm=require('node:vm')
const source=fs.readFileSync(path.join(__dirname,'../src/main/companion/index.js'),'utf8')
const start=source.indexOf('function writeMemoSources ()'),end=source.indexOf('\n}',start)+2
const facts=require('../src/main/companion/materialFacts')
function fixture(){
 const now=Date.now(),state={sleep:false,sleepAt:now-2000,memory:'用户的故事写了窗外雨滴。',role:'role-a',rows:[{role:'user',at:now-1000,content:'取消夸奖前预告。'},{role:'assistant',at:now-500,content:'故事原文：“窗外雨滴。”'}]}
 const sandbox={require:name=>name==='node:crypto'?require('node:crypto'):name==='./materialFacts'?facts:{getSession:()=>({session:{history:state.rows}})},memory:{projectText:(roleId,text)=>{assert.equal(roleId,state.role);assert.equal(text,'');return text},summaryText:()=>state.memory},curRoleId:()=>state.role,curWsDir:'workspace-a',Date,nudgeRec:{sleepEvent:{at:state.sleepAt}},sleepQuietNow:()=>state.sleep}
 vm.createContext(sandbox);vm.runInContext(source.slice(start,end),sandbox)
 return{state,now,read:()=>sandbox.writeMemoSources()}
}
test('host keeps memory reports and dialogue quoted with original scope, time and full-content reference',()=>{
 const h=fixture(),r=h.read();assert.equal(r.sources.length,3)
 assert.equal(r.sources[0].kind,'memory-report');assert.equal(r.sources[0].sourceAt,null)
 assert.equal(r.sources[1].kind,'user-utterance');assert.equal(r.sources[1].sourceAt,h.state.rows[0].at)
 assert.equal(r.sources[2].kind,'character-utterance');assert.equal(r.sources[2].domain,'reported')
 for(const s of r.sources){assert.equal(s.roleId,'role-a');assert.equal(s.workspace,'workspace-a');assert.match(s.ref,/sha256=/);assert.ok(s.sourceId)}
})
test('host source selection drops expired, future, sleep-preceding, tool and internal dialogue',()=>{
 const h=fixture();h.state.sleep=true
 h.state.rows.push(...[{role:'user',at:h.now-3000,content:'睡前旧话'},{role:'user',at:h.now-91*60000,content:'过期'},{role:'user',at:h.now+60000,content:'未来'},{role:'tool',at:h.now-500,content:'工具'},{role:'assistant',at:h.now-500,internal:true,content:'内部'}])
 assert.equal(h.read().sources.length,3)
})
test('host excerpts label their ranges and retain full-source identity without manufacturing a fresh event time',()=>{
 const h=fixture();h.state.memory='记'.repeat(50000);h.state.rows=[{role:'user',at:h.now-1000,content:'话'.repeat(50000)}]
 const a=h.read(),b=h.read();assert.equal(a.sources[0].content.length,4000);assert.equal(a.sources[1].content.length,1200)
 assert.equal(a.sources[0].sourceAt,null);assert.equal(a.sources[1].sourceAt,h.now-1000);assert.equal(a.sources[0].sourceId,b.sources[0].sourceId)
 assert.match(a.sources[0].ref,/excerpt=0:4000/);assert.match(a.sources[1].ref,/excerpt=0:1200/)
 h.state.memory+='变化';assert.notEqual(h.read().sources[0].sourceId,a.sources[0].sourceId)
})
