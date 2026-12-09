'use strict'
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),os=require('node:os'),{pathToFileURL}=require('node:url')
const imp=p=>import(pathToFileURL(path.resolve(__dirname,'../src/assistant/core',p)).href)
async function setup(){const dir=fs.mkdtempSync(path.join(os.tmpdir(),'ryza-revision-'));fs.mkdirSync(path.join(dir,'workspaces','r'),{recursive:true});(await imp('config.js')).initDataDir(dir);return{dir,...await imp('memory/memoryStore.js')}}
const old='夸奖前先通知我',fresh='以后夸奖不用提前通知，可以直接夸奖'

test('AC07 changed preference, cross-store revisions and long correction survive prompt budget and retained audit',async()=>{
 const {memory}=await setup();memory.add('r','用户喜欢红茶',{cat:'preference'});memory.observeUser('r','我不再喜欢红茶，现在喜欢绿茶',{source:'user:desktop'})
 assert.ok(!memory.search('r','红茶',8).some(f=>f.text==='用户喜欢红茶'));assert.ok(memory.search('r','绿茶',8).some(f=>f.text.includes('绿茶')))
 const revision=require('../src/shared/memoryRevision.cjs'),t=Date.now(),rs=[{id:'a',text:'叫我小名',at:t-10,revision:{key:'name',scope:'global',references:['叫我全名']}},{id:'b',text:'叫我全名',at:t,revision:{key:'name',scope:'global',references:['叫我小名']}}]
 assert.deepEqual(revision.effective(rs).map(r=>r.id),['b'])
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'ryza-audit-')),char=require('../src/main/companion/character'),base=char.base,m=require('../src/main/companion/memory');char.base=()=>dir
 try{fs.mkdirSync(path.join(dir,'r'));fs.writeFileSync(path.join(dir,'r/memory.json'),JSON.stringify({seq:401,events:Array.from({length:401},(_,i)=>({seq:i+1,id:'audit'+i,text:'历史'+i,at:t-100,importance:1}))}));m.addEvent('r',{text:old});const long=fresh+'。补充说明：'+ '请遵守现在的明确偏好。'.repeat(8);m.observeUser('r',long);for(let i=0;i<10;i++)m.addEvent('r',{text:'新近独立事实'+i});assert.ok(m.get('r').events.length>400);assert.ok(m.summaryText('r','').includes(long));assert.ok(m.projectText('r','他：'+old+'。\n她：喜欢看星星。').includes('星星'));assert.ok(!m.projectText('r','他：'+old).includes(old))}finally{char.base=base}
})
test('AC07 trusted correction supersedes old promise, survives reload, cannot be resurrected by assistant/consolidation',async()=>{
 const {memory,mergeCandidate}=await setup();memory.add('r',old,{cat:'promise',importance:5})
 memory.observeUser('r',fresh,{source:'user:desktop'});const rows=memory.list('r');assert.equal(rows.find(f=>f.text===old).status,'superseded')
 assert.ok(memory.recallForPrompt('r','夸奖',8).some(f=>f.text.includes('直接夸奖')));assert.ok(!memory.recallForPrompt('r','夸奖',8).some(f=>f.text===old))
 memory.extractTurn('r','你好','我们约定夸奖前先通知我');mergeCandidate('r',[{text:old,category:'promise',importance:5}])
 assert.ok(!memory.recallForPrompt('r','夸奖',8).some(f=>f.text===old));memory.observeUser('r','重新启用“夸奖前先通知我”的约定',{source:'user:qq'})
 assert.ok(memory.recallForPrompt('r','夸奖',8).some(f=>f.text===old));assert.ok(!memory.recallForPrompt('other','夸奖',8).length)
})
test('AC07 real send observes correction before provider request; archive/PARTNER remain intact and recall cannot expose revoked rule',async()=>{
 const {dir,memory}=await setup(),{partner,workspaceDir}=await imp('memory/partner.js'),{Session}=await imp('core/session.js'),cfg=await imp('config.js')
 cfg.getConfig().provider={type:'mock',model:'mock'};cfg.getConfig().languageGuard=false;partner.writeDoc('# 约定\n- '+old,{scope:'r'});const before=partner.readDoc('r')
 fs.mkdirSync(path.join(workspaceDir('r'),'partner'),{recursive:true});fs.writeFileSync(path.join(workspaceDir('r'),'partner','archive.md'),old)
 memory.add('r',old,{cat:'promise',importance:5});const s=new Session({id:'r',name:'测试',persona:'',worldInfo:[]});let requests=0
 s.provider.chat=async opts=>{requests++;const sys=opts.messages[0].content;assert.ok(sys.includes('直接夸奖'));assert.ok(!sys.includes('- '+old));return{content:'好，可以直接夸，不用预先通知。',toolCalls:[]}}
 assert.match((await s.send(fresh)).content,/直接夸/);assert.ok(requests>0);assert.equal(partner.readDoc('r'),before);assert.equal(partner.recall('夸奖',6,'r').length,0)
 const file=path.join(dir,'memory','r.json'),stored=JSON.parse(fs.readFileSync(file));assert.ok(stored.facts.some(f=>f.status==='superseded'))
})
test('AC07 scoped exceptions do not cancel a global rule; revoked/expired entries never reinforce or recall',async()=>{
 const {dir,memory}=await setup();memory.add('r',old,{cat:'promise',importance:5});memory.observeUser('r','仅在周末夸奖不用提前通知，可以直接夸奖',{source:'user:chat'})
 assert.equal(memory.list('r').find(f=>f.text===old).status||'active','active');assert.ok(memory.list('r').some(f=>f.scope==='周末'))
 const doc=JSON.parse(fs.readFileSync(path.join(dir,'memory/r.json')));doc.facts.push({id:'expired',text:'到期后不应召回',at:1,seq:100,importance:5,expiresAt:2});fs.writeFileSync(path.join(dir,'memory/r.json'),JSON.stringify(doc))
 assert.ok(!memory.search('r','到期',20).some(f=>f.id==='expired'))
})
test('AC07 companion memory uses same revision semantics after reload and resists model re-add',()=>{
 const m=require('../src/main/companion/memory'),char=require('../src/main/companion/character'),dir=fs.mkdtempSync(path.join(os.tmpdir(),'ryza-comp-rev-')),base=char.base;char.base=()=>dir
 try{m.addEvent('r',{text:old,cat:'promise',importance:5});m.observeUser('r',fresh);assert.ok(!m.recall('r','夸奖',8).some(f=>f.text===old));assert.equal(m.addEvent('r',{text:old,source:'model'}),null);assert.ok(!m.summaryText('r','').includes(old));assert.ok(m.get('r').events.some(f=>f.status==='superseded'))}finally{char.base=base}
})
test('AC07 negative/hypothetical/third person/quoted/assistant statements cannot revise user agreement',async()=>{
 for(const text of ['不要取消“夸奖前先通知我”的约定','如果取消“夸奖前先通知我”的约定呢','她说取消“夸奖前先通知我”的约定','他说：“以后夸奖不用提前通知，可以直接夸奖”','“以后夸奖不用提前通知，可以直接夸奖”']){
  const {memory}=await setup();memory.add('r',old,{cat:'promise'});memory.observeUser('r',text,{source:'user:desktop'});assert.equal(memory.list('r').find(f=>f.text===old).status||'active','active',text)
 }
})
test('AC07 generic explicit replacement, scope, expiry, revoked audit and prompt projection',async()=>{
 const {memory}=await setup();memory.add('r','周末叫我小名',{cat:'preference'});memory.observeUser('r','取消“周末叫我小名”的约定，现在周末叫我全名',{source:'user:desktop'})
 assert.ok(!memory.search('r','小名',8).some(f=>f.text==='周末叫我小名'))
 assert.ok(!memory.projectText('r','## 约定\n- 周末叫我小名\n- 喜欢看星星').includes('周末叫我小名'));assert.ok(memory.projectText('r','喜欢看星星').includes('星星'))
 const hit=memory.search('r','全名',8)[0];memory.remove('r',hit.id);assert.equal(memory.list('r').find(f=>f.id===hit.id).status,'revoked')
})
test('AC07 actual Session system projects PARTNER/recent and recalls effective rule before final response',async()=>{
 const {dir,memory}=await setup();const {partner}=await imp('memory/partner.js');partner.writeDoc('# 关系\n- '+old+'\n',{scope:'r'})
 memory.add('r',old,{cat:'promise',importance:5});memory.observeUser('r',fresh,{source:'user:desktop'})
 const {Session}=await imp('core/session.js');const session=new Session({id:'r',name:'测试',persona:'',worldInfo:[]})
 const system=session.buildSystem('现在可以直接夸吗');assert.ok(system.includes('直接夸奖'));assert.ok(!system.includes('- '+old));assert.ok(fs.existsSync(dir))
})
