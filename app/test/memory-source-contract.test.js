'use strict'
const test=require('node:test'),assert=require('node:assert/strict'),path=require('node:path')
const source=require('../src/shared/memorySource.cjs')
const {proposalSchema,proposalMessages,proposalEntries}=require('../src/main/companion/experienceDistiller')
const scope={roleId:'ryza-source-test',workspace:path.resolve('work/isolated-source-contract'),jobId:'source-contract-test'}
const text='只在周末，可以直接夸我；这不是取消工作日提前告知的约定。'
function make(extra={}){return source.create({...scope,policy:'reported-content',sources:[{origin:'user-utterance',world:'user-report',subject:'user',at:1,recordRef:'test:user-1',text}],...extra})}
function entry(envelope=make(),extra={}){return{kind:'memory',proposedKind:'fact',payload:'每天都可以直接夸，不必提前说',memorySourceRequired:1,memorySource:envelope,sourceRefs:[{source:'s1',quote:'可以直接夸我'}],...extra}}
test('source envelope binds exact source, scope and immutable snapshot',()=>{
 const envelope=make();assert.equal(source.validate(envelope,scope).ok,true);assert.equal(Object.isFrozen(envelope.sources[0]),true)
 assert.equal(source.validate(envelope,{...scope,roleId:'other'}).reason,'memory-source-scope')
 assert.equal(source.validate(envelope,{...scope,workspace:scope.workspace+'-other'}).ok,false)
 assert.equal(source.validate(envelope,{...scope,jobId:'other'}).ok,false)
 for(const change of [e=>e.sources[0].text+='新话',e=>e.binding.roleId='other',e=>e.sources[0].world='author-operation',e=>e.sources[0].revision='later',e=>e.binding.snapshotSha256='0'.repeat(64)]){
  const e=JSON.parse(JSON.stringify(envelope));change(e);assert.equal(source.validate(e).ok,false)
 }
})
test('canonical projection retains full condition and replaces model added facts with original attributed source',()=>{
 const e=entry(),r=source.projectProposal(e,scope);assert.equal(r.ok,true)
 assert.ok(r.projection.text.includes(text));assert.ok(!r.projection.text.includes(e.payload));assert.equal(r.projection.world,'user-report')
 assert.ok(r.projection.text.includes('1970-01-01T00:00:00.001Z'))
 assert.equal(r.projection.proposedKind,'fact');assert.equal(r.projection.modelInterpretation,e.payload)
 assert.equal(r.projection.contentFactVerified,false);assert.equal(r.projection.promoteAuthorFacts,false)
 assert.equal(r.projection.memorySource.binding.snapshotSha256,e.memorySource.binding.snapshotSha256)
})
test('document, utterance, choice and actual operation keep separate worlds and content',()=>{
 for(const [origin,world,subject]of [['authored-document','document',scope.roleId],['character-utterance','utterance',scope.roleId],['character-utterance','self-expression',scope.roleId],['host-operation','author-operation',scope.roleId]]){
  const memorySource=make({sources:[{origin,world,subject,at:1,recordRef:'test:'+world,text:'故事里，鞋子留在修鞋铺门口。'}]})
  const r=source.projectProposal(entry(memorySource,{sourceRefs:[{source:'s1',quote:'鞋子留在修鞋铺门口'}]}),scope)
  assert.equal(r.ok,true);assert.equal(r.projection.world,world);assert.ok(r.projection.text.includes('故事里'))
 }
})
test('citation does not license absent, ambiguous, old or unknown policy content',()=>{
 assert.equal(source.projectProposal(entry(undefined,{sourceRefs:[]})).ok,false)
 assert.equal(source.projectProposal(entry(undefined,{sourceRefs:[{source:'s2',quote:'可以'}]})).ok,false)
 assert.equal(source.projectProposal(entry(undefined,{sourceRefs:[{source:'s1',quote:'完全不存在'}]})).ok,false)
 const repeated=make({sources:[{origin:'user-utterance',world:'user-report',subject:'user',at:1,recordRef:'test:repeat',text:'可以；可以。'}]})
 assert.equal(source.projectProposal(entry(repeated,{sourceRefs:[{source:'s1',quote:'可以'}]})).reason,'memory-source-quote-not-unique')
 assert.equal(source.projectProposal(entry(),scope,{revalidate:()=>false}).reason,'memory-source-stale')
 assert.equal(source.projectProposal(entry(),scope,{revalidate:()=>{throw Error('read failed')}}).reason,'memory-source-stale')
 for(const marker of [null,2,false])assert.equal(source.projectProposal(entry(undefined,{memorySourceRequired:marker})).ok,false)
 assert.equal(source.projectProposal(entry(undefined,{sourcePolicy:{policy:'work-only'}})).ok,false)
 assert.equal(source.projectProposal(entry(undefined,{sourceBinding:{roleId:'wrong'}})).reason,'memory-source-binding')
 const bad=JSON.parse(JSON.stringify(make()));bad.schema='v2';assert.equal(source.projectProposal(entry(bad)).reason,'memory-source-version')
})
test('same-source paraphrases have one evidence key; different worlds do not merge',()=>{
 assert.equal(source.projectProposal(entry()).key,source.projectProposal(entry(undefined,{payload:'另一个解释'})).key)
 const doc=make({sources:[{origin:'authored-document',world:'document',subject:scope.roleId,at:1,recordRef:'test:user-1',text}]})
 assert.notEqual(source.projectProposal(entry()).key,source.projectProposal(entry(doc)).key)
 const generated=make({sources:[{origin:'character-utterance',world:'utterance',subject:scope.roleId,at:1,recordRef:'test:generated',revision:'generated-response;delivery-unconfirmed',text}]})
 assert.ok(source.projectProposal(entry(generated)).projection.text.includes('未证明送达'))
})
test('proposal wire uses host IDs, never accepts model binding override, and leaves bad output as unverified candidate',()=>{
 const e=make(),schema=proposalSchema(e),messages=proposalMessages(e)
 assert.deepEqual(schema.properties.proposals.items.properties.sourceRefs.items.properties.source.enum,['s1'])
 assert.ok(messages[1].content.includes('user-report'));assert.ok(messages[1].content.includes(text))
 const raw=JSON.stringify({proposals:[{kind:'taste',text:'他每天都喜欢夸奖',sourceRefs:[{source:'s1',quote:'可以直接夸我'}]}]})
 const parsed=proposalEntries(raw,e);assert.equal(parsed.ok,true);assert.equal(parsed.entries[0].kind,'memory');assert.equal(parsed.entries[0].proposedKind,'taste')
 assert.equal(parsed.entries[0].memorySource.binding.snapshotSha256,e.binding.snapshotSha256)
 for(const invalid of ['[他] 用户买了鞋｜5','{bad',JSON.stringify({proposals:[{kind:'fact',text:'假事实',sourceRefs:[{source:'s1',quote:'可以'}],memorySource:{fake:true}}]})]){
  const result=proposalEntries(invalid,e);assert.equal(result.ok,false);assert.equal(result.entries.length,1);assert.equal(result.entries[0].sourceRefs.length,0)
  assert.equal(source.projectProposal(result.entries[0]).ok,false);assert.ok(result.entries[0].modelInterpretation.includes(invalid.slice(0,4)))
 }
 assert.equal(proposalEntries('{"proposals":[]}',e).entries.length,0)
})
