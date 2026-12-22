'use strict'
// Projection over activity + the existing expression ledger, never a scheduler.
const fs=require('node:fs'),path=require('node:path'),activity=require('./activity'),expression=require('./expression')
const TTL=12*3600000
function verified(p){
 if(!p||p.status!=='done'||!p.activityId||!p.roleId||!p.workspace||p.depth==='listed')return false
 if(p.goal?.type==='project'){
  if(!require('./projects').validCompletion(p,p.completionEvidence))return false
  const done=require('./projects').load(p.workspace).done.find(row=>row.id===p.goal.projectId)
  return !require('./projectMaterials').requires(done?.type)||!!require('./projectWork').discussion(p)
 }
 if(p.kind==='write'||p.kind==='cook')return p.completionEvidence?.type===(p.kind==='write'?'work-unit-complete':'simulation-complete')&&activity.completeEvidence(p)
 if(p.kind==='autonomy-space'||p.kind==='autonomy-quiet')return p.completionEvidence?.type==='space-material-consumed'&&p.completionEvidence.verified===true&&Number(p.completionEvidence.materialBytes)>0&&['skimmed','watched'].includes(p.depth)&&!!p.progress?.text
 if(p.depth==='written')try{const a=p.artifactRef,s=fs.statSync(a.path);return s.size===a.bytes&&Math.abs(s.mtimeMs-a.mtime)<=2&&s.size>0}catch{return false}
 return !!p.progress?.text&&['skimmed','watched','rested'].includes(p.depth)
}
const candidateId=p=>p.goal?.type==='project'?'project:'+p.goal.projectId+':'+p.completionEvidence.projectRevision:'act:'+p.activityId
function returnProjection(p){
 const work=activity.workProjection(p),discussion=work?activity.workDiscussion(p):null
 return{work,evidence:[{label:work?'数字作品活动完成':'实际活动完成',value:String(work?work.text:p.progress?.text||'').slice(0,160),at:p.finishedAt,source:work?'activity/数字作品操作':p.kind==='cook'?'桌宠模拟活动':'activity/产物'}],
  data:{activityId:p.activityId,kind:p.kind,depth:p.depth,completion:true,projectId:p.goal?.projectId,projectRevision:p.completionEvidence?.projectRevision,
   ...(work?{factScope:work.factScope,sourceReviewStatus:work.sourceReviewStatus,contentFactVerified:false,promoteAuthorFacts:false,workDiscussionVersion:1,workDiscussion:discussion}:{})}}
}
function raise(p,{now=Date.now()}={}){
 if(!verified(p))return null
 const projected=returnProjection(p),item=expression.raise({dir:p.workspace,workspace:p.workspace,roleId:p.roleId,id:candidateId(p),kind:'activity-done',sourceAt:p.finishedAt,ttlMs:TTL,now,
  evidence:projected.evidence,data:projected.data}).item
 if(item&&projected.work&&typeof expression.refreshEvidence==='function')expression.refreshEvidence({dir:p.workspace,workspace:p.workspace,roleId:p.roleId,id:item.id,evidence:projected.evidence,workDiscussion:projected.data.workDiscussion,now})
 // Old pending candidates may still contain a draft excerpt. Preserve their
 // lifecycle while returning only the host projection at this consumer.
 return item&&projected.work?{...item,evidence:projected.evidence,data:{...item.data,...projected.data,
  ...(Object.hasOwn(item.data||{},'workDiscussionVersion')&&item.data.workDiscussionVersion!==1?{workDiscussionVersion:item.data.workDiscussionVersion,workDiscussion:null}:{})}}:item
}
function cancel({project,dir,now=Date.now(),why='activity-replaced'}={}){
 if(!project||project.status!=='done'||project.returnEvent?.status!=='pending'||!project.activityId||!project.roleId||!project.workspace)return false
 const result=expression.settle({dir:dir||project.workspace,id:candidateId(project),status:'dropped',why,now})
 return result.ok===true
}
function pending({dir,roleId,now=Date.now()}={}){
 const p=activity.current(dir);if(!verified(p)||p.roleId!==roleId||path.resolve(p.workspace)!==path.resolve(dir))return null
 if(now-p.finishedAt>TTL){
  expression.settle({dir,id:candidateId(p),status:'expired',why:'ttl',now})
  if(p.returnEvent?.status!=='expired')activity.noteReturn(p.activityId,{dir,status:'expired',now})
  return null
 }
 const c=raise(p,{now});if(!c||c.status!=='pending'||c.expiresAt<=now)return null
 const work=activity.workProjection(p),discussion=work?require('./workDiscussion').render(c.data?.workDiscussion):''
 return{...c,block:'【自己的活动确实完成，尚未回来接话】'+(work?work.text:p.progress?.text||'')+'。'+(work?work.boundary:p.kind==='cook'?'这是桌宠角色的模拟做饭，没有现实厨房经历。':'')+'有自然接点时简短说实际做了什么，再接一个与成果相关的话题；可以沉默，不连续催问。'+(discussion?'\n'+discussion:'')}
}
function current({dir,roleId,candidate,traceId,now=Date.now()}={}){
 try{
  const p=activity.current(dir)
  if(!verified(p)||p.roleId!==roleId||path.resolve(p.workspace)!==path.resolve(dir)||candidate?.roleId!==roleId||candidate.kind!=='activity-done'||typeof candidate.workspace!=='string'||path.resolve(candidate.workspace)!==path.resolve(dir)||candidate.id!==candidateId(p)||!Number.isFinite(candidate.expiresAt)||candidate.expiresAt<=now||now-p.finishedAt>TTL)return false
  const item=expression.list({dir}).find(row=>row.id===candidate.id)
  // Chatter does not claim this ledger. A concurrent channel's claim retires
  // this captured attempt; it cannot borrow that channel's exclusive outlet.
  if(!item||!['pending','said'].includes(item.status)||['roleId','workspace','kind','sourceAt','expiresAt'].some(key=>item[key]!==candidate[key]))return false
  if(item.status==='said'&&(!traceId||p.returnEvent?.status!=='said'||p.returnEvent.traceId!==traceId))return false
  // Delivery changes pending to said without changing the underlying work.
  // Revalidate the captured topic, so healthy later sentences may continue but
  // changed sources, artifacts or decisions can never reuse the old text.
  const projected=returnProjection(p)
  return JSON.stringify(candidate.evidence)===JSON.stringify(projected.evidence)&&JSON.stringify(item.evidence)===JSON.stringify(projected.evidence)&&Object.entries(projected.data).every(([key,value])=>JSON.stringify(candidate.data?.[key])===JSON.stringify(value)&&JSON.stringify(item.data?.[key])===JSON.stringify(value))
 }catch{return false}
}
function delivered({dir,candidate,roleId,receipt,text,now=Date.now()}={}){
 if(!receipt||(receipt.displayed!==true&&receipt.playbackStarted!==true))return false
 const current=pending({dir,roleId,now});if(!current||current.id!==candidate?.id)return false
 const r=expression.settle({dir,id:current.id,status:'said',by:'chatter',via:receipt.playbackStarted?'spoken':'displayed',text,now})
 if(r.ok)activity.noteReturn(current.data.activityId,{dir,status:'said',traceId:receipt.traceId,now})
 return r.ok===true
}

/* H1.6-trouble：一次真实写作失败留下检查点后，登记最多一条 45 分钟内的「可提困难」候选。
   每角色每本地日至多一条（id 按角色+本地日），只写既有 expression 台账；不 poke、不催问、
   不引用旧 progress 正文；成功/明确放下时由 clearTrouble 收起，未说就到期自然咽回去。 */
const TROUBLE_TTL=45*60*1000
function localDay(t){const d=new Date(t);return d.getFullYear()+'-'+String(d.getMonth()+1).padStart(2,'0')+'-'+String(d.getDate()).padStart(2,'0')}
function troubleId(roleId,at){return 'trouble:'+String(roleId)+':'+localDay(at)}
function raiseTrouble(proj,{now=Date.now()}={}){
 if(!proj||typeof proj.roleId!=='string'||!proj.roleId||typeof proj.workspace!=='string'||!proj.workspace)return null
 if(proj.kind!=='write'||proj.status!=='paused'||proj.goal?.type==='project')return null
 const at=Number(proj.finishedAt)||Number(proj.updatedAt)||0
 if(!at||!Number.isFinite(Number(now))||at>Number(now))return null
 const why=String(proj.pauseWhy||'')
 const fb=require('./attemptFeedback')
 if(!fb.RETRYABLE_FAILURES.has(why))return null
 const reason=activity.FAILURE_WHY_LABEL[why]||'这次没写成'
 const note='这份稿子刚才没写成：'+reason+'；写下的还在原处，不代表写完了'
 let r=null
 try{
   r=expression.raise({dir:proj.workspace,roleId:proj.roleId,workspace:proj.workspace,
     id:troubleId(proj.roleId,at),kind:'activity-trouble',sourceAt:at,ttlMs:TROUBLE_TTL,
     evidence:[{label:'刚才那次尝试没做成',value:'这次没写成：'+reason,at,source:'activity/attempt-feedback'}],
     data:{activityId:String(proj.activityId||''),why,note}})
 }catch{return null}
 return r&&r.created?r.item:null
}
function clearTrouble(proj,{now=Date.now()}={}){
 if(!proj||typeof proj.roleId!=='string'||!proj.roleId||typeof proj.workspace!=='string'||!proj.workspace||!proj.activityId)return 0
 let n=0
 try{
   for(const it of expression.list({dir:proj.workspace})){
     if(it.kind!=='activity-trouble'||it.status!=='pending'||it.roleId!==proj.roleId||it.data?.activityId!==proj.activityId)continue
     const r=expression.settle({dir:proj.workspace,id:it.id,status:'dropped',why:'activity-resolved',now})
     if(r&&r.ok)n++
   }
 }catch{}
 return n
}
/* A direct user refusal is an owner settlement, not a second queue.  Only
   current workspace/role candidates are touched, and the underlying activity
   receives the same return receipt used by the normal outlet. */
function dropUserDeclined({dir,roleId,activityId='',now=Date.now(),why='user-declined'}={}){
 if(typeof dir!=='string'||!dir||typeof roleId!=='string'||!roleId)return 0
 let n=0
 try{
  for(const item of expression.list({dir})){
   if(!['activity-done','activity-trouble'].includes(item.kind)||!['pending','claimed'].includes(item.status))continue
   if(item.roleId!==roleId||path.resolve(item.workspace||'')!==path.resolve(dir))continue
   const id=String(item.data?.activityId||'')
   if(activityId&&id!==String(activityId))continue
   const settled=expression.settle({dir,id:item.id,status:'dropped',why,by:'user',now})
   if(settled?.ok){
    if(id)activity.noteReturn(id,{dir,status:'dropped',why,now})
    n++
   }
  }
 }catch{}
 return n
}
// Both the direct Session focus path and non-Session user ingress use this
// owner command. A refusal about somebody else's work never borrows a focus.
function userDeclined({dir,roleId,text,focus,now=Date.now()}={}){
 const topic=require('../../shared/conversationFocus.cjs')
 if(!topic.directDrop(text))return 0
 const bound=focus?.mode==='drop'&&focus.roleId===roleId&&focus.workspace===dir&&focus.previous
 if(!bound&&!topic.activityDrop(text))return 0
 return dropUserDeclined({dir,roleId,activityId:bound||'',now,why:'user-declined'})
}
module.exports={verified,raise,cancel,pending,current,delivered,TTL,raiseTrouble,clearTrouble,dropUserDeclined,userDeclined}
