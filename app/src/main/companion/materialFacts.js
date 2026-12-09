'use strict'
// Original source times only: reading, regeneration and suppression never renew a source.
const RECENT_MS = 90 * 60000, OBSERVE_MS = 10 * 60000
function recent (rows, {now=Date.now(),sleepAt=0,scene='chat',maxAge=RECENT_MS}={}) {
  return (Array.isArray(rows)?rows:[]).filter(e=>{
    if(!e||e.internal||e.role==='tool'||e.tool_call_id)return false
    const at=Number(e.at||e.t)
    return Number.isFinite(at)&&at>0&&at<=now&&now-at<=maxAge&&(!sleepAt||at>=sleepAt)&&
      (!e.sceneKey||e.sceneKey===scene)
  })
}
function historyBlock(rows,opts={}) {
  const selected=recent(rows,opts).slice(-6)
  if(!selected.length)return ''
  return '【带原始时间的最近对话，只证明当时说过，不证明当前活动】\n'+selected.map(e=>'['+new Date(Number(e.at||e.t)).toISOString()+'] '+(e.role==='user'?'他：':'她：')+String(e.content||e.text||'').replace(/\s+/g,' ').slice(0,110)).join('\n')
}
module.exports={recent,historyBlock,RECENT_MS,OBSERVE_MS}
