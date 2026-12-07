'use strict'
const fs=require('node:fs'),path=require('node:path')
const source=require('../../shared/memorySource.cjs')
const review=require('./review')
const {createHash}=require('node:crypto')
const sha=value=>createHash('sha256').update(typeof value==='string'?value:JSON.stringify(value)).digest('hex')
function baseline(file){try{return{exists:true,content:fs.readFileSync(file,'utf8')}}catch(error){if(error.code==='ENOENT')return{exists:false,content:''};throw error}}
function prepare(item,scope,checked,file){
 const loaded=review.loadReceipt(scope.workspace)
 if(!loaded.ok)return{ok:false,reason:loaded.reason}
 const row=loaded.items.find(row=>row.id===item.id&&row.status==='approved')
 if(!row)return{ok:false,reason:'source-review-not-approved'}
 const authoritative=source.projectProposal(row,{...scope,...(row.sourceJobId?{jobId:row.sourceJobId}:{})})
 if(!authoritative.ok||row.key!=='source-memory|'+checked.key||authoritative.key!==checked.key||sha(authoritative.projection)!==sha(checked.projection))return{ok:false,reason:'source-review-binding'}
 let commit=row.sourceCommit
 if(commit){
  if(!review.validSourceCommit(row,commit,file))return{ok:false,reason:'source-commit-invalid'}
 }else{
  let before,doc
  try{before=baseline(file);doc=before.exists?JSON.parse(before.content):{events:[]}}catch{return{ok:false,reason:'memory-baseline-unreadable'}}
  if(!doc||!Array.isArray(doc.events))return{ok:false,reason:'memory-baseline-invalid'}
  // A pre-contract interrupted approval may already have written its source.
  // Without a durable original preimage there is no honest rollback receipt.
  if(doc.events.some(event=>event.sourceKey===checked.key))return{ok:false,reason:'source-preimage-unavailable'}
  commit={schema:'ryza-source-memory-commit-v1',reviewId:row.id,sourceKey:checked.key,sourceBinding:checked.projection.sourceBinding,target:file,
   projectionSha256:sha(checked.projection),before:{...before,sha256:sha(before.content)},existingSource:false}
  row.sourceCommit=commit
  // Even an uncertain preparation save must remain on the caller's row; its
  // failure receipt must not subsequently erase an already durable preimage.
  item.sourceCommit=JSON.parse(JSON.stringify(commit))
  try{
   review.save(scope.workspace,loaded.items)
   const readback=review.loadReceipt(scope.workspace),saved=readback.ok&&readback.items.find(candidate=>candidate.id===row.id)
   if(!saved||sha(saved.sourceCommit)!==sha(commit))return{ok:false,reason:'source-prepare-readback-failed'}
  }catch{return{ok:false,reason:'source-prepare-save-failed'}}
 }
 item.sourceCommit=JSON.parse(JSON.stringify(commit))
 return{ok:true,commit}
}
function apply(item,scope,{memory,characterBase,revalidate}={}){
  const checked=source.projectProposal(item,{...scope,...(item?.sourceJobId?{jobId:item.sourceJobId}:{})},{revalidate})
 if(!checked.ok)return{ok:false,committed:false,before:[],reason:checked.reason}
 const p=checked.projection,roleId=String(scope.roleId||'')
 try { memory.projectText(roleId,'') } catch(error) { return {ok:false,committed:false,before:[],reason:error.code||'memory-read-failed'} }
 // A historical source cannot restore a directly superseded user agreement.
 for(const ref of p.sourceRefs){
  const record=p.memorySource.sources.find(s=>s.id===ref.source)
  if(record?.origin==='user-utterance'&&memory.projectText(roleId,record.text)!==record.text)return{ok:false,committed:false,before:[],reason:'superseded-user-source'}
 }
 const file=path.resolve(characterBase,roleId,'memory.json')
 const prepared=prepare(item,scope,checked,file)
 if(!prepared.ok)return{ok:false,committed:false,before:[],reason:prepared.reason}
 const commit=prepared.commit
 // Preparation can run filesystem callbacks; current sources must still be valid
 // immediately before the target operation, including on recovery after restart.
 const current=source.projectProposal(item,{...scope,...(item?.sourceJobId?{jobId:item.sourceJobId}:{})},{revalidate})
 if(!current.ok)return{ok:false,committed:false,before:[],reason:current.reason}
 try{
  const now=baseline(file),doc=now.exists?JSON.parse(now.content):{events:[]}
  if(!doc||!Array.isArray(doc.events))throw Error('memory-baseline-invalid')
  const matches=doc.events.filter(event=>event.sourceKey===checked.key)
  if(matches.some(event=>event.status==='revoked'||event.status==='superseded')||matches.length>1)return{ok:false,committed:false,before:[],reason:'source-commit-target-conflict'}
  if(!commit.existingSource&&matches.some(event=>event.text!==p.text||sha(event.sourceProjection)!==commit.projectionSha256))return{ok:false,committed:false,before:[],reason:'source-commit-target-conflict'}
  if(commit.existingSource&&!matches.length)return{ok:false,committed:false,before:[],reason:'source-commit-target-conflict'}
 }catch(error){return{ok:false,committed:false,before:[],reason:error.message||'memory-baseline-unreadable'}}
 try{
  const result=memory.addAttributedEvent(roleId,{projection:p,key:checked.key})
  if(!result?.ok)return{ok:false,committed:false,before:[],reason:result?.reason||'memory-write-failed',uncertain:result?.uncertain===true}
  return{ok:true,committed:true,duplicate:result.duplicate===true,before:[{path:file,content:commit.before.content}],projectionKind:'source-memory',sourceBinding:p.sourceBinding}
 }catch(error){return{ok:false,committed:false,before:[],reason:error.code||'memory-write-failed'}}
}
module.exports={apply}
