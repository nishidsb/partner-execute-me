'use strict'
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),os=require('node:os'),vm=require('node:vm'),{pathToFileURL}=require('node:url')
const {sourceManifest,visibleReplyScript}=require('../tools/partner-npc-p3/trial-metadata.cjs')
const imp=p=>import(pathToFileURL(path.resolve(__dirname,'../src/assistant/core',p)).href)
test('real Session preserves each speaker original input and scopes input/output/quotation separately',async t=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'p3-reference-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}))
 const cfg=await imp('config.js');cfg.initDataDir(dir);cfg.getConfig().provider={type:'mock',model:'fixture'}
 const {Session}=await imp('core/session.js'),{memory}=await imp('memory/memoryStore.js')
 for(const [id,input] of [['question','你小时候学骑自行车，第一次摔倒是什么感觉？'],['reported','我去年坐过一次过山车，当时很害怕。'],['condition','如果以后我第一次上台紧张，这还没发生，你会怎么陪我？'],['quote','小说角色说：“我喜欢绿茶。”这是小说，不是我的经历。'],['statement','我喜欢绿茶，现在请只用一句短话回应。']]){
  const session=new Session({id,name:'莱莎',persona:'生活在电脑里的角色。',tools:[],replyLang:'zh'})
  const before=memory.list(id).length
  session.provider.chat=async opts=>{
   if(opts.messages[0].content.includes('正在为原角色定稿')){
    const frame=JSON.parse(opts.messages[1].content)
    assert.equal(frame.originalUserText,input)
    assert.deepEqual(opts.tools,[])
    return{content:'这次按来源回应。',toolCalls:[],finishReason:'stop',transport:{sawDone:true,sawFinish:true}}
   }
   assert.equal(opts.messages.filter(m=>m.role==='user').at(-1).content,input)
   const system=opts.messages[0].content
   assert.match(system,/当前用户发来的消息里，“我”是用户、“你”是角色/)
   assert.match(system,/你生成的回复里，“我”才是角色/)
   assert.match(system,/只有已有用户来源，才谈论/)
   assert.match(system,/未知时先问“你有过类似经历吗”/)
   assert.match(system,/转述对方的偏好或经历时说「你」/)
   assert.match(system,/屏幕内的移动与姿态，不代表现实身体或生理睡眠/)
   if(id==='question') assert.match(system,/提问对象=角色/)
   assert.doesNotMatch(system,/“我”指你自己，“你”指当前用户/)
   return{content:'这次按来源回应。',toolCalls:[],finishReason:'stop',transport:{sawDone:true,sawFinish:true}}
  }
  await session.send(input,{vision:false})
  assert.equal(memory.list(id).length,before,'reference interpretation must not create personal memories')
 }
})

test('source-sensitive draft never streams or persists before the bounded tools-off drafting pass',async t=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'p3-grounding-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}))
 const cfg=await imp('config.js');cfg.initDataDir(dir);cfg.getConfig().provider={type:'mock',model:'fixture'}
 const {Session}=await imp('core/session.js'),{memory}=await imp('memory/memoryStore.js')
 const session=new Session({id:'guarded',name:'莱莎',tools:[],replyLang:'zh'}),stream=[]
 let calls=0
 session.provider.chat=async opts=>{
  calls++
  assert.equal(opts.onDelta,null)
  if(calls===1)return{content:'我不知道。你想聊你第一次摔的时候吗？',toolCalls:[],transport:{sawDone:true,sawFinish:true}}
  assert.equal(calls,2)
  assert.deepEqual(opts.tools,[])
  const data=JSON.parse(opts.messages[1].content)
  assert.match(data.draft,/你第一次/)
  assert.equal(data.originalUserText,'你小时候学骑车是什么感觉？')
  assert.ok(!session.history.some(m=>m.role==='assistant'&&m.content===data.draft))
  assert.equal(stream.length,0)
  return{content:'我没有这方面的经历可以讲。你有过类似经历吗？',toolCalls:[],transport:{sawDone:true,sawFinish:true}}
 }
 const result=await session.send('你小时候学骑车是什么感觉？',{vision:false,onDelta:t=>stream.push(t)})
 assert.equal(calls,2);assert.deepEqual(stream,[result.content])
 assert.equal(session.history.at(-1).content,result.content)
 assert.equal(memory.list('guarded').length,0)
 session.provider.chat=async opts=>{if(opts.messages[0].content.includes('正在为原角色定稿'))throw Error('provider unavailable');return{content:'你第一次摔的时候呢？',toolCalls:[],transport:{sawDone:true,sawFinish:true}}}
 const failed=await session.send('你以前学过骑车吗？',{vision:false,onDelta:t=>stream.push(t)})
 assert.equal(failed.content,'');assert.equal(failed.delivery.reason,'grounding-unavailable')
 assert.equal(stream.length,1,'failed drafting cannot expose the unsupported draft')
})

test('reference frame identifies a direct role-life question without turning reports, fiction or conditions into that question',async()=>{
 const {buildReferenceFrame}=await imp('core/reference-frame.js')
 for(const text of ['你小时候住在哪里？','你以前第一次坐过船时害怕吗？','你曾经经历过搬家吗？']) assert.match(buildReferenceFrame(text),/提问对象=角色/)
 for(const text of ['我小时候住在海边。你呢？','如果你以前见过这种情景会怎么想？','小说里说：“你小时候住在哪里？”','“你曾经搬家吗？”这是小说。','你还记得我第一次搬家时的事吗？','我第一次坐船很紧张。现在可以问我相关问题。']) assert.equal(buildReferenceFrame(text),'')
})
test('trial display measurement reads the completed visible production DOM, without conflating completion with display',()=>{
 const node={isConnected:true,hidden:false,textContent:'莱莎绿茶我记住了。',classList:{contains:()=>false},getBoundingClientRect:()=>({width:200,height:45})}
 const ctx={document:{querySelectorAll:()=>[node],visibilityState:'visible'},getComputedStyle:()=>({display:'block',visibility:'visible'})}
 assert.equal(vm.runInNewContext(visibleReplyScript('绿茶我记住了。'),ctx),true)
 assert.equal(vm.runInNewContext(visibleReplyScript('尚未出现的最终正文'),ctx),false)
 ctx.document.visibilityState='hidden';assert.equal(vm.runInNewContext(visibleReplyScript('绿茶我记住了。'),ctx),false)
 ctx.document.visibilityState='visible';node.classList.contains=()=>true
 assert.equal(vm.runInNewContext(visibleReplyScript('绿茶我记住了。'),ctx),false)
})
test('trial manifest hashes production and observation source, excluding user profile and credentials',()=>{
 const manifest=sourceManifest(path.resolve(__dirname,'..'))
 assert.match(manifest.aggregateSha256,/^[a-f0-9]{64}$/)
 assert.ok(manifest.files.some(f=>f.file==='src/assistant/core/core/session.js'))
 assert.ok(manifest.files.every(f=>!f.file.includes('config.json')&&/^[a-f0-9]{64}$/.test(f.sha256)))
})
