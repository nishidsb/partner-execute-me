'use strict'
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path')
const presence=require('../src/main/companion/presence'),ret=require('../src/main/companion/returnEvents'),expression=require('../src/main/companion/expression'),input=require('../src/main/inputSource')
const M=60000,T=Date.parse('2026-11-20T19:00:00+08:00')
function world(){
 let t=T,mono=0;const dir=fs.mkdtempSync(path.join(os.tmpdir(),'rework-state-')),source=input.create({now:()=>t,mono:()=>mono})
 source.accept({type:'ready',instanceId:'test'});const p=presence.createPresence({now:()=>t,inputFacts:source.snapshot,idleSec:()=>0});p.setContext({dir,roleId:'r'});expression.setWsDir(()=>dir)
 const left=[],back=[],events=ret.create({now:()=>t,getFacts:p.get,onLeave:e=>left.push(e),onBack:e=>{back.push(e);ret.raiseBack(expression,e)}})
 return {p,dir,source,events,left,back,advance(ms){t+=ms;mono+=ms;source.accept({type:'heartbeat',instanceId:'test'})},human(){source.accept({type:'input',instanceId:'test',at:t,injected:false})},close(){fs.rmSync(dir,{recursive:true,force:true})},candidates(){return expression.list({dir}).filter(e=>e.kind==='back')}}
}
const badLeaves=['我一直在电脑前，没有离开','昨天我出门了','明天我要出门','她出门了','如果我出门了再通知你']
for(const text of badLeaves)test('R1 frozen｜'+text,()=>{
 const w=world();try{w.human();assert.notEqual(w.p.noteUserMessage(text),'leave');w.events.tick();w.advance(30000);w.events.tick();w.advance(11*M);w.human();w.events.tick();w.advance(30000);w.events.tick();assert.equal(w.p.get().declaredAway,false);assert.equal(w.left.length,0);assert.equal(w.back.length,0);assert.equal(w.candidates().length,0)}finally{w.close()}
})
for(const text of ['我还没到家','等我回来了再说','我回来的时候再聊'])test('R2 frozen｜'+text,()=>{
 const w=world();try{w.p.noteUserMessage('我出门了');w.events.tick();w.advance(30000);w.events.tick();w.advance(11*M);w.human();assert.notEqual(w.p.noteUserMessage(text),'return');assert.equal(w.events.noteDeclaredReturn().ok,false);assert.equal(w.p.get().declaredAway,true);assert.notEqual(w.p.get().leaveEvidence.status,'returned');assert.equal(w.back.length,0);assert.equal(w.p.noteUserMessage('我回来了'),'return');assert.equal(w.events.noteDeclaredReturn().ok,true);assert.equal(w.back.length,1)}finally{w.close()}
})
test('R1/R2｜positive leave/local return is single event; remote is interaction only',()=>{
 const w=world();try{assert.equal(w.p.noteUserMessage('我出门了'),'leave');w.events.tick();w.advance(30000);w.events.tick();w.advance(11*M);assert.equal(w.p.noteUserMessage('我回来了',{channel:'im'}),'');assert.equal(w.p.get().declaredAway,true);assert.equal(w.p.noteUserMessage('我回来了'),'return');w.events.noteDeclaredReturn();w.events.noteDeclaredReturn();assert.equal(w.left.length,1);assert.equal(w.back.length,1);assert.equal(w.candidates().length,1);ret.cancel(expression);assert.notEqual(w.candidates()[0].status,'pending')}finally{w.close()}
})
test('R1/R2｜current speaker vs negation/tense/conditional/quotation in three languages',()=>{
 const noLeave=['我没离开','我不出门了','我出门前问的那个','她说“我出门了”','“我出门了”这句话','我说过我出门了','彼女は出かけた','昨日出かけた','明日出かける','もし出かけたら連絡する','まだ出かけていない',"I did not leave",'She is going out',"Yesterday I went out","If I leave I will tell you",'I said "I am leaving"','I will leave tomorrow']
 const noReturn=['我没有回来','我还没回来','等我回来','我回来的时候再聊','她说我回来了','明天我会回来','まだ帰っていない','戻ったら話そう','彼女が帰ってきた','I am not back yet','When I get back we can talk','She came back',"I'll be back later"]
 for(const s of noLeave)assert.equal(presence.didDeclareLeave(s),false,s)
 for(const s of noReturn)assert.equal(presence.didDeclareReturn(s),false,s)
 for(const s of ['我出门了','我现在不在电脑前','我先走了，晚点回来','出かけてくる','今から出かける',"I'm going out now",'brb'])assert.equal(presence.didDeclareLeave(s),true,s)
 for(const s of ['我回来了','我到家了，你刚才在干什么？','ただいま','今戻った',"I'm back now"])assert.equal(presence.didDeclareReturn(s),true,s)
})
test('R2｜retracting mistaken departure never becomes real return; persistence cannot revive it',()=>{
 const w=world();try{w.p.noteUserMessage('我出门了');w.events.tick();w.advance(30000);w.events.tick();const original=w.p.get().leaveEvidence.id;assert.equal(w.p.noteUserMessage('我一直在电脑前，没有离开'),'correction');w.events.tick();w.advance(11*M);w.human();w.events.tick();w.events.tick();assert.equal(w.back.length,0);assert.equal(w.p.get().leaveEvidence.status,'retracted');assert.equal(w.p.get().leaveEvidence.id,original);const p=presence.createPresence({now:()=>T+12*M,idleSec:()=>0});p.setContext({dir:w.dir,roleId:'r'});assert.equal(p.get().declaredAway,false)}finally{w.close()}
})
test('P0 protocol｜batched own input never moves human anchor; interleaved human survives aggregation',()=>{
 let t=T,mono=0;const s=input.create({now:()=>t,mono:()=>mono});s.accept({type:'ready',instanceId:'native',protocol:2})
 const sample={type:'sample',instanceId:'native',at:t,humanSeq:0,humanKeySeq:0,ownSeq:100,otherSeq:0,humanAgeMs:0,maxWorkUs:4,maxAgeMs:0,pumpAgeMs:1}
 assert.equal(s.accept(sample),true);assert.equal(s.snapshot().own,100);assert.equal(s.snapshot().humanSeq,0);const a=s.checkpoint();t+=50;mono+=50;s.accept({...sample,at:t,humanSeq:2,ownSeq:110,humanAgeMs:10});assert.equal(s.yieldSince(a).source,'os-unflagged');assert.equal(s.snapshot().humanAt,t-10)
 t+=500;mono+=500;s.accept({...sample,at:t-500,humanSeq:3,ownSeq:110,humanAgeMs:5});assert.equal(s.snapshot().humanSeq,2);assert.equal(s.snapshot().source,'unknown')
 assert.equal(s.snapshot().available,false);assert.equal(s.yieldSince(a).yield,true)
 t+=50;mono+=50;s.accept({...sample,at:t,humanSeq:3,ownSeq:110,humanAgeMs:55});assert.equal(s.snapshot().available,true);assert.equal(s.snapshot().humanSeq,2);assert.equal(s.yieldSince(a).yield,true,'old action remains invalid after a fresh frame; no worker restart')
})
test('R1/R2｜late judges cannot cross newer message, role, workspace or disabled judge',async()=>{
 const inner=require('../src/main/companion/inner'),w=world(),other=fs.mkdtempSync(path.join(os.tmpdir(),'rework-role-'))
 let finish;const judge={interpret:()=>new Promise(r=>{finish=r})},result={leave:2,back:2,about:'her',tone:'stop',weight:1}
 try{
  for(const change of ['new-message','role','workspace','disabled']){
   inner.setContext({wsDir:w.dir,feedback:'on',judgeOn:()=>true});w.p.setContext({dir:w.dir,roleId:'r'});w.p.noteUserMessage('我出门了');inner.noteUser('我出门了');inner.setJudge(judge)
   const old=inner.judgeUser('我出门了',{presence:w.p})
   if(change==='new-message'){w.p.noteUserMessage('我一直在电脑前，没有离开');inner.noteUser('我一直在电脑前，没有离开')}
   if(change==='role')w.p.setContext({dir:w.dir,roleId:'another'})
   if(change==='workspace'){w.p.setContext({dir:other,roleId:'r'});inner.setContext({wsDir:other})}
   if(change==='disabled'){inner.noteUser('新消息照常回应');inner.setContext({judgeOn:()=>false})}
   const before=w.p.get(),tone=inner.displeasure();finish(result);assert.equal(await old,null,change);assert.equal(w.p.get().declaredAway,before.declaredAway,change);assert.ok(Math.abs(inner.displeasure()-tone)<0.001,change)
  }
  w.p.reset()
  for(const value of [null,undefined]){inner.setContext({wsDir:w.dir,judgeOn:()=>true});w.p.noteUserMessage('昨天我出门了');inner.setJudge({interpret:async()=>value});await inner.judgeUser('昨天我出门了',{presence:w.p});assert.equal(w.p.get().declaredAway,false)}
  inner.setJudge({interpret:async()=>{throw Error('timeout')}});assert.equal(await inner.judgeUser('未知',{presence:w.p}),null)
 }finally{inner.setJudge(null);inner.setContext({wsDir:'',judgeOn:()=>true});w.close();fs.rmSync(other,{recursive:true,force:true})}
})
test('R1/R2｜confirmed departure survives restart; returned/retracted/cross-role cannot revive',()=>{
 const w=world();try{
  w.p.noteUserMessage('我出门了');const p=presence.createPresence({now:()=>T+M,idleSec:()=>0});p.setContext({dir:w.dir,roleId:'r'});assert.equal(p.get().declaredAway,true)
  p.setContext({dir:w.dir,roleId:'other'});assert.equal(p.get().declaredAway,false);p.setContext({dir:w.dir,roleId:'r'});assert.equal(p.get().declaredAway,true)
  p.noteUserMessage('我回来了');const restarted=presence.createPresence({now:()=>T+2*M,idleSec:()=>0});restarted.setContext({dir:w.dir,roleId:'r'});assert.equal(restarted.get().declaredAway,false)
 }finally{w.close()}
})
test('R1/R2｜legacy declaration without verifiable original is retained as unknown, never revived',()=>{
 const w=world();try{
  w.p.noteUserMessage('我出门了');const file=path.join(w.dir,'pc','presence-declaration.json'),legacy=JSON.parse(fs.readFileSync(file));delete legacy.text;delete legacy.declarationVersion;fs.writeFileSync(file,JSON.stringify(legacy))
  const p=presence.createPresence({now:()=>T+M,idleSec:()=>0});p.setContext({dir:w.dir,roleId:'r'});assert.equal(p.get().declaredAway,false);assert.equal(p.get().leaveEvidence.id,legacy.id);assert.equal(p.get().leaveEvidence.status,'unverified')
 }finally{w.close()}
})
test('A41｜measured Electron/Win32 1ms skew is fresh; real backward clock remains unknown',()=>{
 let t=T,mono=0;const s=input.create({now:()=>t,mono:()=>mono});s.accept({type:'ready',instanceId:'clock',protocol:2})
 const e={type:'sample',instanceId:'clock',at:t+1,humanSeq:1,humanKeySeq:0,ownSeq:0,otherSeq:0,humanAgeMs:5}
 assert.equal(s.accept(e),true);assert.equal(s.snapshot().available,true);assert.equal(s.snapshot().humanAt,t-5);assert.ok(s.snapshot().humanAt<=t)
 t-=500;mono+=50;assert.equal(s.accept({...e,humanSeq:2}),false);assert.equal(s.snapshot().available,false);assert.equal(s.snapshot().humanSeq,1)
})
