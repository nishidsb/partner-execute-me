'use strict'
// Read-only adapters for existing event/diary records. Generated documents and
// utterances retain their world; a self 'verified' string cannot mint an action.
const crypto=require('node:crypto')
const sources=require('../../shared/memorySource.cjs')
const sha=value=>crypto.createHash('sha256').update(typeof value==='string'?value:JSON.stringify(value)).digest('hex')
function eventRecord(ev,date,index,roleId){
 const text=String(ev?.text||'');if(!text.trim()||text.length>24000)return null
 let origin='derived-record',world='derived-expression',subject=roleId
 if(ev.kind==='user'){origin='user-utterance';world='user-report';subject='user'}
 else if(['reply','say','narration'].includes(ev.kind)){origin='character-utterance';world=ev.meta?.world==='fiction'?'fiction':'utterance'}
 else if(ev.kind==='observe'){origin='host-observation';world='perception-inference';subject='user'}
 return{origin,world,subject,at:Math.max(0,Number(ev.t)||0),recordRef:JSON.stringify({type:'self-event',date,index}),revision:sha(ev),text,parents:[]}
}
function dayRecord(day){
 const text=String(day?.text||'');if(!text.trim()||text.length>24000)return null
 return{origin:'authored-document',world:'document',subject:'author',at:Math.max(0,new Date(day.date+'T00:00:00').getTime()||0),
  recordRef:JSON.stringify({type:'self-day',date:day.date}),revision:sha(text),text,parents:[]}
}
function collect({workspace,roleId,jobId,eventDays=[],diaries=[],profile='',self}={}){
 const records=[]
 for(const date of eventDays){const events=self.readEvents(workspace,date);for(let i=0;i<events.length;i++){const r=eventRecord(events[i],date,i,roleId);if(r)records.push(r)}}
 for(const day of diaries){const r=dayRecord(day);if(r)records.push({...r,subject:roleId})}
 if(profile&&String(profile).length<=24000)records.push({origin:'host-observation',world:'perception-inference',subject:'user',at:0,
  recordRef:JSON.stringify({type:'pc-profile'}),revision:sha(String(profile)),text:String(profile),parents:[]})
 const selected=[];let chars=0
 for(const r of records.slice(-80).reverse()){if(chars+r.text.length>90000)continue;selected.unshift(r);chars+=r.text.length}
 if(!selected.length)return null
 return sources.create({workspace,roleId,jobId,policy:'derived-expression',sources:selected})
}
function current(source,envelope,{self,readProfile}={}){
 if(!sources.validate(envelope).ok)return false
 let ref;try{ref=JSON.parse(source.recordRef)}catch{return false}
 const ws=envelope.binding.workspace,roleId=envelope.binding.roleId
 let fresh
 if(ref.type==='activity-work')return require('./activityWorkMemory').current(source,envelope)
 if(ref.type==='self-event'&&/^\d{4}-\d{2}-\d{2}$/.test(ref.date)&&Number.isSafeInteger(ref.index)&&ref.index>=0){
  const ev=self.readEvents(ws,ref.date)[ref.index];if(!ev)return false
  fresh=eventRecord(ev,ref.date,ref.index,roleId)
 }else if(ref.type==='self-day'&&/^\d{4}-\d{2}-\d{2}$/.test(ref.date)){
  fresh=dayRecord({date:ref.date,text:self.readDay(ws,ref.date)});if(fresh)fresh.subject=roleId
 }else if(ref.type==='pc-profile'&&typeof readProfile==='function'){
  const text=String(readProfile()||'');fresh={origin:'host-observation',world:'perception-inference',subject:'user',text,revision:sha(text)}
 }else if(ref.type==='immutable-job'&&ref.id===envelope.binding.jobId){
  // The durable queue captured this complete text. It remains a reported or
  // derived snapshot, never host-action evidence created by a model summary.
  return source.origin==='derived-record'&&source.world==='derived-expression'
 }else return false
 return!!fresh&&['origin','world','subject','text','revision'].every(key=>fresh[key]===source[key])
}
module.exports={collect,current,eventRecord,dayRecord}
