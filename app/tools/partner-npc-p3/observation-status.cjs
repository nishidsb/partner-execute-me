'use strict'
const fs=require('node:fs'),path=require('node:path'),os=require('node:os')
const profile=path.resolve(process.argv[2]||path.join(__dirname,'../../work/partner-npc-p3-20261205/manual-primary-profile')),dir=path.join(profile,'sessions')
const sessions=fs.existsSync(dir)?fs.readdirSync(dir).filter(f=>f.endsWith('.json')).map(f=>{
 const session=JSON.parse(fs.readFileSync(path.join(dir,f)))
 // Chat feedback is kept separately: never edit a live runner's raw record,
 // which will save again after the next real user interaction.
 const feedbackFile=path.join(profile,'feedback',f)
 if(!session.humanFeedback&&fs.existsSync(feedbackFile)){
  const feedback=JSON.parse(fs.readFileSync(feedbackFile))
  if(feedback.sessionFile===f&&feedback.sessionPid===session.pid&&feedback.source==='direct-user-current-chat'&&feedback.value)session.humanFeedback=feedback
 }
 return session
}):[]
const active=sessions.filter(s=>s.mode==='manual-trial'&&s.firstInteractionAt&&s.completedTurns>0)
const dates=new Set(active.map(s=>new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Shanghai'}).format(new Date(s.firstInteractionAt))))
const elapsedHours=active.length?(Date.now()-Math.min(...active.map(s=>Date.parse(s.firstInteractionAt))))/3600000:0
const first=active.toSorted((a,b)=>Date.parse(a.firstInteractionAt)-Date.parse(b.firstInteractionAt))[0]
const monotonicElapsedHours=first&&Number.isFinite(first.firstInteractionUptimeSeconds)?(os.uptime()-first.firstInteractionUptimeSeconds)/3600:null
const clockConsistent=first?monotonicElapsedHours!==null&&monotonicElapsedHours>=0&&Math.abs(monotonicElapsedHours-elapsedHours)<5/60:null
const failures=[]
if(active.length<3)failures.push('Need three real manual interaction sessions')
if(dates.size<2)failures.push('Need interactions on two actual local dates')
if(elapsedHours<24)failures.push('Actual observation has not lasted 24 hours')
if(!active.length||active.some(s=>!s.humanFeedback))failures.push('Real user feedback has not been recorded for all sessions')
if(active.some(s=>s.error))failures.push('A manual session has an unresolved runtime failure')
if(first&&!clockConsistent)failures.push('Clock change or reboot requires independent elapsed-time review')
const result={checkedAt:new Date().toISOString(),timezone:'Asia/Shanghai',manualSessions:active.length,feedbackSessions:active.filter(s=>s.humanFeedback).length,submittedTurns:active.reduce((n,s)=>n+s.submittedTurns,0),completedTurns:active.reduce((n,s)=>n+s.completedTurns,0),visibleReplyObservations:active.reduce((n,s)=>n+(s.visibleReplyObservations||0),0),questionDeliveryReceipts:active.reduce((n,s)=>n+(s.questionDeliveryReceipts||0),0),legacySessionsWithoutDisplayMeasurement:active.filter(s=>s.visibleReplyObservations===undefined).length,sessionsWithSourceManifest:active.filter(s=>s.sourceManifest?.aggregateSha256).length,localDates:[...dates],actualElapsedHours:elapsedHours,monotonicElapsedHours,clockConsistent,gate:failures.length?'PENDING':'READY_FOR_SEPARATE_NATURAL_REVIEW',pending:failures,fullDesktopLifeObserved:active.some(s=>s.fullDesktopLife),limits:'Elapsed time or generated messages alone never passes subjective companionship quality. Legacy displayedReplies counted question receipts; it is not an all-reply display measure.'}
console.log(JSON.stringify(result,null,2))
