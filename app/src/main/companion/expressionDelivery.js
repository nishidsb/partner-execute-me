'use strict'
// Metadata only: never retain text, private context, image, window title or keys.
const crypto=require('node:crypto')
const PHASES=new Set(['material','generated','suppressed','displayed','speech-requested','playback-started','playback-finished','failed','interrupted','provider-started','provider-stopped'])
const REASONS=new Set(['generated','delivered','user-sleep','explicit-quiet','presence-unknown','resource-busy','focused','busy','no-material','repeat','provider-unavailable','transport-failed','paused','quiet','low-mood','min-gap','stale','cancelled','timeout','voice-off','tts-failed','ended','error','interrupt','cloud-budget','cloud-hour-policy','free','local-complete','stop-unconfirmed'])
function create({now=Date.now,limit=128}={}){
  const rows=[],counts={};let seq=0
  function record(e={}){
    if(!PHASES.has(e.phase))return null
    const extraReasons=new Set(['outlet-failed','provider-refused','output-overflow','output-incomplete','unsupported-detail'])
    const reason=REASONS.has(e.reason)||extraReasons.has(e.reason)?e.reason:undefined
    const row={id:++seq,at:now(),phase:e.phase,source:['chatter','stage','autonomy','pet','local4b','diagnostic'].includes(e.source)?e.source:'pet'}
    if(reason)row.reason=reason
    if(['chat','writing'].includes(e.taskKind))row.taskKind=e.taskKind
    if(['activity-done','own-work','unfinished-topic','desktop-fact','agreement','memory','none'].includes(e.material))row.material=e.material
    if(Array.isArray(e.reasons))row.reasons=e.reasons.filter(x=>REASONS.has(x)).slice(0,8)
    if(typeof e.traceId==='string'&&/^[\w:.-]{1,140}$/.test(e.traceId))row.traceId=e.traceId
    if(e.role)row.role=crypto.createHash('sha256').update(String(e.role)).digest('hex').slice(0,12)
    for(const k of ['seq','lines','elapsedMs','outputTokens','cpuLoad','gpuLoad','freeBytes'])if(Number.isFinite(e[k]))row[k]=e[k]
    for(const k of ['stopConfirmed','discarded','residentBefore','residentAfter'])if(typeof e[k]==='boolean')row[k]=e[k]
    rows.push(row);if(rows.length>limit)rows.shift();counts[e.phase]=(counts[e.phase]||0)+1
    return row
  }
  return{record,status:()=>({lastSeq:seq,counts:{...counts},events:rows.map(x=>({...x}))})}
}
const singleton=create()
module.exports={create,singleton}
