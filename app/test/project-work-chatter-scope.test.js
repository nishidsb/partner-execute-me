'use strict'
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),vm=require('node:vm')
const {setup}=require('./helpers/project-work-host-fixture.cjs')
const {createChatter}=require('../src/main/companion/chatter')
const activity=require('../src/main/companion/activity'),expression=require('../src/main/companion/expression'),projects=require('../src/main/companion/projects')
const source=fs.readFileSync(path.join(__dirname,'../src/main/companion/index.js'),'utf8')

function actualHostCallbacks(w){
 const topicStart=source.indexOf('    topicMaterial: () => {'),topicEnd=source.indexOf('    proactivePreference:',topicStart)
 const deliveredStart=source.indexOf('    onDelivered: delivery => {'),deliveredEnd=source.indexOf('    state:',deliveredStart)
 assert.ok(topicStart>=0&&topicEnd>topicStart&&deliveredStart>=0&&deliveredEnd>deliveredStart)
 w.ctx.activity=activity;w.ctx.expression=expression;w.ctx.getDesktopAwareness=()=>({markExpressed(){}})
 // Parse the actual host properties together: a production topicCurrent added
 // beside topicMaterial is exercised here instead of a test-only validator.
 vm.runInContext('this.topicCallbacks=({'+source.slice(topicStart,topicEnd)+'});this.onTopicDelivered=({'+source.slice(deliveredStart,deliveredEnd)+'}).onDelivered',w.ctx)
 return{...w.ctx.topicCallbacks,onDelivered:w.ctx.onTopicDelivered}
}
function change(w,target){
 if(target==='source')fs.appendFileSync(w.sourceFile,'\n模型等待期间来源已修改。')
 else if(target==='artifact')fs.appendFileSync(w.artifact(),'\n外部产物改动。')
 else if(target==='project'){const s=projects.load(w.ws);s.done[0].materialDecision.items[0].reason='未经原完成revision确认的新理由';assert.equal(projects.save(w.ws,s),true)}
 else if(target==='activity')fs.writeFileSync(activity.currentFile(w.ws),'{broken-authority')
 else throw Error('Unknown drift target '+target)
}
async function run(t,{type,target,timing,beforeModelReturn}){
 const w=setup(t,{type});await w.finish();const callbacks=actualHostCallbacks(w),sent=[],noted=[],delivered=[];let clock=w.now(),changed=false,modelCalls=0,capturedTopic
 const hostTopic=callbacks.topicMaterial;callbacks.topicMaterial=()=>{capturedTopic=hostTopic();return capturedTopic}
 const drift=()=>{if(!changed&&target){changed=true;change(w,target)}}
 const chatter=createChatter({
  ...callbacks,now:()=>clock,rand:()=>0.5,setTimeout:()=>({unref(){}}),clearTimeout(){},free:()=>true,
  cfgGet:()=>({chatterVoiceOn:true,chatterVoiceChance:1}),state:()=>({lastTalkAt:0,quiet:0}),presence:()=> 'here',eligibility:()=>({ok:true,why:'free'}),sceneKey:()=> 'unchanged-project-scene',
  chat:async args=>{modelCalls++;assert.ok(JSON.stringify(args.messages).includes('故事里的雨'));if(timing==='model')drift();if(beforeModelReturn)beforeModelReturn({w,topic:capturedTopic});return{content:'材料里的主题检索便于查找，我保留了相应引文。\n时间顺序保住了记录脉络，这次先不判断普遍优劣。'}},
  say:async(text,options)=>{const receipt={seq:sent.length+1,displayed:true,playbackStarted:true,speechRequested:true,speech:true,traceId:options.traceId};sent.push({text,receipt});return receipt},
  note:(text,metadata)=>noted.push({text,metadata}),
  onDelivered:delivery=>{callbacks.onDelivered(delivery);delivered.push({delivery,returnStatus:activity.current(w.ws)?.returnEvent?.status})},
  waitVoiceDone:async()=>{if(timing==='after-first')drift();return true},voiceOutcome:()=>({status:'ended'})
 })
 chatter.start();clock+=75000;try{await chatter._tick()}finally{chatter.stop()}
 assert.equal(modelCalls,1);if(target)assert.equal(changed,true)
 return{w,sent,noted,delivered}
}
for(const type of ['research','organize','collection']){
 for(const target of ['source','artifact','project','activity'])test(type+' chatter refuses '+target+' drift while the model is generating before any outlet call',async t=>{
  const r=await run(t,{type,target,timing:'model'});assert.equal(r.sent.length,0,'stale source-bound model output must never reach say');assert.equal(r.noted.length,0);assert.equal(r.delivered.length,0)
 })
 for(const target of ['source','artifact','project','activity'])test(type+' chatter retires later sentences after first receipt and '+target+' drift without erasing delivered facts',async t=>{
  const r=await run(t,{type,target,timing:'after-first'});assert.equal(r.sent.length,1,'only the sentence sent before the drift may reach say');assert.equal(r.noted.length,1);assert.equal(r.delivered.length,1);assert.equal(r.delivered[0].returnStatus,'said');assert.equal(r.noted[0].metadata.delivery.confirmed,true);assert.equal(r.noted[0].metadata.delivery.seq,1);assert.equal(r.noted[0].metadata.delivery.playbackStarted,true);assert.equal(r.noted[0].metadata.sourceKind,'character-utterance');assert.equal(r.noted[0].metadata.world,'utterance');assert.equal(r.sent[0].receipt.playbackStarted,true)
 })
 test(type+' a healthy completed candidate can finish a second sentence after its first receipt marks it said',async t=>{
  const r=await run(t,{type,timing:'healthy'});assert.equal(r.sent.length,2);assert.equal(r.noted.length,2);assert.equal(r.delivered.length,2);assert.equal(r.delivered[0].returnStatus,'said');assert.equal(r.delivered[1].returnStatus,'said');assert.deepEqual(r.noted.map(row=>row.metadata.delivery.seq),[1,2])
 })
 for(const field of ['workspace','kind','sourceAt','expiresAt','missing-expiresAt'])test(type+' chatter rejects forged captured candidate '+field+' before any outlet call',async t=>{
  const r=await run(t,{type,beforeModelReturn:({w,topic})=>{
   assert.ok(topic?.returnCandidate);const c=topic.returnCandidate
   if(field==='workspace')c.workspace=path.join(w.ws,'another-workspace')
   else if(field==='kind')c.kind='local-ready'
   else if(field==='sourceAt')c.sourceAt+=1
   else if(field==='expiresAt')c.expiresAt=Number.POSITIVE_INFINITY
   else delete c.expiresAt
  }})
  assert.equal(r.sent.length,0,'forged candidate identity or timing must not reach say');assert.equal(r.noted.length,0);assert.equal(r.delivered.length,0)
 })
 for(const status of ['dropped','expired'])test(type+' chatter respects explicit '+status+' during generation instead of reviving a captured pending topic',async t=>{
  const r=await run(t,{type,beforeModelReturn:({w,topic})=>{assert.ok(topic?.returnCandidate);const result=expression.settle({dir:w.ws,id:topic.returnCandidate.id,status,why:'explicit-fixture-retirement',now:w.now()});assert.equal(result.ok,true)}})
  assert.equal(r.sent.length,0,'retired expression authority must stop a captured topic');assert.equal(r.noted.length,0);assert.equal(r.delivered.length,0)
 })
 test(type+' another channel delivery during generation cannot lend its said status to this chatter trace',async t=>{
  const r=await run(t,{type,beforeModelReturn:({w,topic})=>{assert.equal(require('../src/main/companion/activityReturn').delivered({dir:w.ws,roleId:w.roleId,candidate:topic.returnCandidate,receipt:{displayed:true,traceId:'another-channel-fixture'},text:'另一通道已显示这次项目取舍。',now:w.now()}),true);assert.equal(activity.current(w.ws).returnEvent.traceId,'another-channel-fixture')}})
  assert.equal(r.sent.length,0,'a separate delivered trace must prevent a duplicate first sentence');assert.equal(r.noted.length,0);assert.equal(r.delivered.length,0)
 })
 test(type+' another channel claim during generation owns the pending candidate before chatter can send',async t=>{
  const r=await run(t,{type,beforeModelReturn:({w,topic})=>{const claimed=expression.claim({dir:w.ws,id:topic.returnCandidate.id,by:'desktop',roleId:w.roleId,workspace:w.ws,genId:'another-channel-generation',now:w.now()});assert.equal(claimed.ok,true);assert.equal(claimed.item.status,'claimed');assert.equal(claimed.item.claimedBy,'desktop')}})
  assert.equal(r.sent.length,0,'a separate channel claim must prevent chatter from displaying an unowned candidate');assert.equal(r.noted.length,0);assert.equal(r.delivered.length,0)
 })
 test(type+' chatter rejects a role switch while a source-bound topic is generating',async t=>{
  const r=await run(t,{type,beforeModelReturn:({w})=>w.setRole('another-role')});assert.equal(r.sent.length,0);assert.equal(r.noted.length,0);assert.equal(r.delivered.length,0)
 })
}
