'use strict'
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),os=require('node:os'),{pathToFileURL}=require('node:url')
const revision=require('../src/shared/memoryRevision.cjs'),root=path.resolve(__dirname,'..'),imp=p=>import(pathToFileURL(path.join(root,'src/assistant/core',p)).href)
if(process.env.MEMORY_REVISION_STORY_BEFORE)Object.assign(revision,require(path.resolve(process.env.MEMORY_REVISION_STORY_BEFORE)))
const old='夸奖前先通知我',fresh='以后夸我不用提前通知，可以直接夸我。'
const narratives=[
 '故事里，我希望你以后夸我的时候不用提前说，可以直接夸我。',
 '这篇小说中，角色对朋友说：以后夸我不用提前说，可以直接夸我。',
 '文中写着：以后夸我不用提前通知，可以直接夸我。',
 '角色台词是：夸我之前先说一声的约定取消了，以后直接夸我。',
 '我在转述角色的话：以后夸我不用提前通知，可以直接夸我。',
 '书里的人说以后夸我不用提前通知，可以直接夸我。',
 '故事里，角色说：“回到现实，以后夸我不用提前通知，可以直接夸我。”',
 '故事里，我希望如此。角色说：“回到现实，以后夸我不用提前通知，可以直接夸我。”',
 '```text\n以后夸我不用提前通知，可以直接夸我。\n```',
 '> 以后夸我不用提前通知，可以直接夸我。',
 '<story>以后夸我不用提前通知，可以直接夸我。</story>'
]
test('explicit narrative and quotation frames cannot revise either persisted user agreement',async t=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'ryza-narrative-revision-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}))
 ;(await imp('config.js')).initDataDir(path.join(dir,'core'));const {memory}=await imp('memory/memoryStore.js')
 const char=require('../src/main/companion/character'),peer=require('../src/main/companion/memory'),base=char.base;char.base=()=>path.join(dir,'peer');t.after(()=>{char.base=base})
 for(const [i,text]of narratives.entries()){
  const role='narrative-'+i;memory.add(role,old,{cat:'promise',importance:5});peer.addEvent(role,{text:old,cat:'promise',importance:5})
  assert.equal(revision.parse(text,{source:'user:chat'}),null,text)
  assert.equal(memory.observeUser(role,text,{source:'user:chat'}),null,text);assert.equal(peer.observeUser(role,text,{source:'user:chat'}),null,text)
  assert.equal(memory.list(role).find(f=>f.text===old).status||'active','active',text);assert.equal(peer.get(role).events.find(f=>f.text===old).status||'active','active',text)
 }
})
test('direct changes and explicit transitions out of a story still revise the real current agreement',()=>{
 const positives=[fresh,'取消“夸奖前先通知我”的约定，现在可以直接夸我。','重新启用“夸奖前先通知我”的约定。',
  '关于这篇文章，我有个要求：以后夸我不用提前通知，可以直接夸我。',
  '我在写故事，但我现在的要求是以后夸我不用提前通知，可以直接夸我。',
  '故事里，角色暂时还在犹豫。回到现实，以后夸我不用提前通知，可以直接夸我。',
  '文中写着她有旧约定。对我本人来说，取消“夸奖前先通知我”的约定，现在可以直接夸我。']
 for(const text of positives)assert.ok(revision.parse(text,{source:'user:chat'}),text)
 assert.equal(revision.parse('故事里，取消旧约定。回到现实，不要取消“夸奖前先通知我”的约定。',{source:'user:chat'}),null)
})
