'use strict'
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),os=require('node:os'),{pathToFileURL}=require('node:url'),{execFileSync}=require('node:child_process')
const core=path.resolve(__dirname,'../src/assistant/core'),imp=p=>import(pathToFileURL(path.join(core,p)).href)
const phantom='用户买了一双不合脚的鞋，已放在桌上',old='夸奖前先通知我',fresh='以后夸奖不用提前通知，可以直接夸奖'
async function setup(t,role='tool-source'){
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'ryza-memory-tool-source-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}))
 const cfg=await imp('config.js');cfg.initDataDir(dir);cfg.getConfig().provider={type:'mock',model:'mock'};cfg.getConfig().languageGuard=false
 const {partner,resetCache}=await imp('memory/partner.js');resetCache();partner.ensureWorkspace({scope:role,migrateDir:false})
 const {memory}=await imp('memory/memoryStore.js'),registry=await imp('tools/registry.js');await imp('tools/memory.js')
 const {Session}=await imp('core/session.js');return{dir,role,cfg,memory,partner,registry,Session}
}
function providerWithRemember(session,args,inspect){let calls=0;session.provider.chat=async opts=>{
 if(inspect)inspect(opts,++calls);else calls++
 return calls===1?{content:'',toolCalls:[{id:'source-remember-1',name:'remember',arguments:JSON.stringify(args)}]}:{content:'这次的内容已按来源记下。',toolCalls:[]}
};return()=>calls}

test('actual registry remember cannot turn a known story into a plain PARTNER fact; unbound proposal stays recallable',async t=>{
 const {role,memory,partner,registry}=await setup(t)
 memory.extractTurn(role,'我们在编一个修鞋铺故事。','故事里，我收到了一双不合脚的鞋。')
 assert.ok(memory.list(role).some(f=>f.world==='utterance'&&f.text.includes('故事里，我收到了一双不合脚的鞋。')),'原故事确实已进入带归属的现有账本')
 const result=await registry.exec('remember',{text:phantom,section:'fact'},{roleId:role})
 assert.equal(result.result.ok,true);assert.ok(!partner.readDoc(role).includes(phantom))
 const stored=memory.list(role).find(f=>f.cat==='insight'&&f.text===phantom)
 assert.ok(stored);assert.equal(stored.contentFactVerified,false)
 const recalled=await registry.exec('recall_memory',{query:'鞋'},{roleId:role})
 assert.ok(recalled.result.hits.some(hit=>hit.text.includes('模型回想，来源未证实')&&hit.text.includes(phantom)))
})

test('actual Session binds current complete user quote, not the model rewrite, into the final ledger and provider prompt',async t=>{
 const {role,memory,partner,registry,Session}=await setup(t),original='我在准备黑曜石插画展；如果下周有空，想先完成两张海报。'
 const session=new Session({id:role,name:'隔离角色',persona:'',worldInfo:[]})
 providerWithRemember(session,{text:'用户已在黑曜石插画展获奖，并买了一双鞋',section:'fact'})
 const sent=await session.send(original);assert.ok(sent.toolResults.some(row=>row.name==='remember'&&row.result.ok===true))
 const rows=memory.list(role);assert.ok(rows.some(row=>row.world==='user-report'&&row.text.includes(original)))
 assert.ok(rows.every(row=>row.contentFactVerified===false||row.revision))
 assert.ok(!partner.readDoc(role).includes('插画展获奖'))
 const recalled=await registry.exec('recall_memory',{query:'黑曜石插画展'},{roleId:role})
 assert.ok(recalled.result.hits.some(hit=>hit.text.includes('用户原话')&&hit.text.includes(original)))
 assert.ok(!recalled.result.hits.some(hit=>hit.text.includes('已在黑曜石插画展获奖')))
 const next=new Session({id:role,name:'隔离角色',persona:'',worldInfo:[]});let checked=false
 next.provider.chat=async opts=>{const sys=opts.messages[0].content;assert.ok(sys.includes('用户原话')&&sys.includes(original));assert.ok(!sys.includes('已在黑曜石插画展获奖'));checked=true;return{content:'我记得你说正在准备，还要看下周是否有空。',toolCalls:[]}}
 await next.send('还记得插画展的计划吗');assert.equal(checked,true)
})

test('current narrative user wording remains a narrative user report after remember, not an observed physical fact',async t=>{
 const {role,memory,partner,Session}=await setup(t),raw='故事里，用户买了一双不合脚的鞋，已放在桌上。这不是我的现实经历。'
 const session=new Session({id:role,name:'隔离角色',persona:'',worldInfo:[]});providerWithRemember(session,{text:phantom,section:'about'})
 await session.send(raw)
 assert.ok(!partner.readDoc(role).includes(phantom))
 const typed=memory.list(role).filter(f=>f.world==='user-report');assert.ok(typed.length)
 assert.ok(typed.every(f=>f.text.includes(raw)&&f.contentFactVerified===false))
 assert.ok(!memory.list(role).some(f=>f.text===phantom&&f.cat==='fact'))
})

test('model-supplied envelopes and plain fake tool context do not manufacture a trusted current user source',async t=>{
 const {role,memory,registry,partner}=await setup(t)
 const fake={roleId:role,text:'用户确认'+phantom,at:Date.now(),memorySource:{binding:{roleId:role}}}
 await registry.exec('remember',{text:phantom,section:'fact',memorySource:fake,sourceRefs:[{source:'s1',quote:phantom}]},{roleId:role,memorySourceContext:fake,userText:fake.text})
 const rows=memory.list(role);assert.equal(rows.length,1);assert.equal(rows[0].cat,'insight');assert.equal(rows[0].contentFactVerified,false)
 assert.ok(!partner.readDoc(role).includes(phantom))
})

test('current user correction survives a model attempt to remember the obsolete rule and a later story',async t=>{
 const {role,memory,registry,Session}=await setup(t);memory.add(role,old,{cat:'promise',importance:5})
 const session=new Session({id:role,name:'隔离角色',persona:'',worldInfo:[]});providerWithRemember(session,{text:old,section:'relation'})
 const reply=await session.send(fresh);assert.ok(reply.toolResults.some(row=>row.name==='remember'&&row.result.ok===false))
 const narrated=new Session({id:role,name:'隔离角色',persona:'',worldInfo:[]});providerWithRemember(narrated,{text:old})
 await narrated.send('故事里，我希望夸奖前先通知我。')
 const current=memory.effective(role);assert.ok(current.some(f=>f.text===fresh));assert.ok(!current.some(f=>f.text===old))
 await registry.exec('forget',{fragment:'直接夸奖'},{roleId:role});assert.ok(memory.effective(role).some(f=>f.text===fresh),'model forget cannot revoke an authoritative user revision')
})

test('recall and forget preserve existing PARTNER behavior and can revoke an unverified tool proposal',async t=>{
 const {role,memory,registry,partner}=await setup(t);partner.remember('用户收藏蓝色邮票',{scope:role})
 await registry.exec('remember',{text:'用户喜欢雨天散步',section:'fact'},{roleId:role})
 assert.ok((await registry.exec('recall_memory',{query:'雨天散步'},{roleId:role})).result.hits.some(h=>h.text.includes('未证实')))
 const forgotten=await registry.exec('forget',{fragment:'雨天散步'},{roleId:role});assert.equal(forgotten.result.ok,true)
 assert.ok(!memory.effective(role).some(f=>f.text.includes('雨天散步')))
 assert.ok((await registry.exec('recall_memory',{query:'蓝色邮票'},{roleId:role})).result.hits.some(h=>h.text.includes('蓝色邮票')))
 assert.equal((await registry.exec('forget',{fragment:'蓝色邮票'},{roleId:role})).result.ok,true)
 assert.ok(!partner.readDoc(role).includes('蓝色邮票'))
 await assert.rejects(()=>registry.exec('forget',{fragment:'雨'},{roleId:role}),/至少 2 个字符/)
})

test('true process restart preserves source attribution in actual Session provider consumption',async t=>{
 const {dir,role,registry,Session}=await setup(t),raw='我在准备赤铜展；这只是目前的计划，还没有参加。'
 const session=new Session({id:role,name:'隔离角色',persona:'',worldInfo:[]});providerWithRemember(session,{text:'用户已经参加赤铜展并获奖'})
 await session.send(raw);await registry.exec('remember',{text:phantom},{roleId:role})
 const script=`const core=${JSON.stringify(core)};const {pathToFileURL}=await import('node:url');const path=await import('node:path');const imp=p=>import(pathToFileURL(path.join(core,p)).href);const cfg=await imp('config.js');cfg.initDataDir(process.argv[1]);cfg.getConfig().provider={type:'mock',model:'mock'};cfg.getConfig().languageGuard=false;const {Session}=await imp('core/session.js');const session=new Session({id:process.argv[2],name:'隔离角色',persona:'',worldInfo:[]});let system='';session.provider.chat=async opts=>{system=opts.messages[0].content;return{content:'我记得你说的计划，还没有参加。',toolCalls:[]}};await session.send('还记得赤铜展和鞋吗');console.log('AUDIT_RESULT:'+JSON.stringify({system}));`
 const out=execFileSync(process.execPath,['--input-type=module','-e',script,dir,role],{encoding:'utf8',timeout:10000})
 const result=JSON.parse(out.split(/\r?\n/).find(line=>line.startsWith('AUDIT_RESULT:')).slice('AUDIT_RESULT:'.length))
 assert.ok(result.system.includes('用户原话')&&result.system.includes(raw));assert.ok(!result.system.includes('用户已经参加赤铜展并获奖'))
 assert.ok(result.system.includes('模型回想，来源未证实')&&result.system.includes(phantom))
})

test('a changed current user history record cannot lend its prior source authority to a later model tool call',async t=>{
 const {role,memory,partner,Session}=await setup(t),session=new Session({id:role,name:'隔离角色',persona:'',worldInfo:[]})
 providerWithRemember(session,{text:phantom},(_opts,calls)=>{if(calls===1)session.history[session.history.length-1].content='被后续宿主记录替换的原话'})
 await session.send('我在考虑一个故事，不是现实买鞋。')
 assert.ok(!partner.readDoc(role).includes(phantom));assert.ok(memory.list(role).some(f=>f.cat==='insight'&&f.text===phantom))
 assert.ok(!memory.list(role).some(f=>f.cat==='source-memory'&&f.modelInterpretation===phantom))
})

test('a retained actual Session tool context loses its user authority when that send has ended',async t=>{
 const {role,memory,registry,Session}=await setup(t);let retained
 registry.register({name:'capture_memory_context_for_test',parameters:{},exec:(_args,ctx)=>{retained=ctx;return{ok:true}}})
 t.after(()=>registry.unregister('capture_memory_context_for_test'))
 const session=new Session({id:role,name:'隔离角色',persona:'',worldInfo:[]});let calls=0
 session.provider.chat=async()=>++calls===1?{content:'',toolCalls:[{id:'capture-1',name:'capture_memory_context_for_test',arguments:'{}'}]}:{content:'先把故事放在这里。',toolCalls:[]}
 await session.send('我在考虑修鞋铺故事，还没有买鞋。');assert.ok(retained.memorySourceContext)
 await registry.exec('remember',{text:phantom},retained)
 const stored=memory.list(role).find(f=>f.text===phantom)
 assert.ok(stored&&stored.cat==='insight'&&stored.contentFactVerified===false)
})
