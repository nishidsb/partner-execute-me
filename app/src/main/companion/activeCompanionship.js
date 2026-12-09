'use strict'
// Presence, expression timing and inference admission are separate decisions.
const FRESH_INPUT_MS = 5 * 60 * 1000

/*
 * A user can remain in a shared desktop session while reading, listening or
 * simply thinking.  The old gate equated "no input for five minutes" with
 * "the user is absent", which made a real companionship session go silent.
 * A session is only an additional, bounded piece of evidence supplied by the
 * host.  It never turns an unavailable input source, an explicit leave, or
 * sleep into presence.
 */
function contactEvidence ({ input, presence, session, now = Date.now(), locked = false } = {}) {
  if (!input?.available) return { ok: false, why: 'presence-unknown', source: 'input-unavailable' }
  if (locked) return { ok: false, why: 'presence-unknown', source: 'locked' }
  if (presence?.sleeping || presence?.declaredAway || presence?.soft) {
    return { ok: false, why: 'presence-unknown', source: 'explicit-away' }
  }
  const idle = input.humanIdleMs
  if (Number.isFinite(idle) && idle >= 0 && idle < FRESH_INPUT_MS) {
    return { ok: true, source: 'fresh-input' }
  }
  const until = Number(session?.until)
  if (session?.active === true && Number.isFinite(until) && until > now) {
    return { ok: true, source: session.source || 'bounded-session', until }
  }
  return { ok: false, why: 'presence-unknown', source: 'stale-input' }
}

function awake({input,sleeping=false,locked=false,presence,session,now}={}){
  if(sleeping||locked)return false
  return contactEvidence({input,presence,session,now,locked}).ok
}
function expressionGate({input,presence,session,now,sleeping=false,locked=false,paused=false,hush=false,focused=false,busy=false,game=false,gameOptIn=false}={}){
  const contact = contactEvidence({input,presence,session,now,locked})
  const reasons=[sleeping&&'user-sleep',paused&&'paused',hush&&'explicit-quiet',
    (!contact.ok)&&'presence-unknown',focused&&'focused',busy&&'busy',
    (game&&!gameOptIn)&&'focused'].filter(Boolean)
  return{ok:!reasons.length,why:reasons[0]||'free',reasons,contact}
}
// Quiet work does not require a recent human input event and never establishes
// user presence. Device health and explicit stop conditions remain mandatory.
function selfWorkGate({input,sleeping=false,locked=false,paused=false,focused=false,busy=false,game=false}={}){
  if(sleeping)return{ok:false,why:'user-sleep'}
  if(locked)return{ok:false,why:'locked'}
  if(paused)return{ok:false,why:'paused'}
  if(!input?.available)return{ok:false,why:'input-unavailable'}
  if(!Number.isFinite(input.humanIdleMs)||input.humanIdleMs<0)return{ok:false,why:'input-unknown'}
  if(focused)return{ok:false,why:'focused'}
  if(busy)return{ok:false,why:'busy'}
  if(game)return{ok:false,why:'resource-busy'}
  return{ok:true,why:'self-work'}
}
function resourceGate({expression={ok:true},game=false,heavy=false,cpuLoad,gpuLoad,freeBytes,ageMs=Infinity,resident4b=false}={}){
  if(!expression.ok)return expression
  const minFree=(resident4b?1.5:3.5)*1024**3
  if(game||heavy||!Number.isFinite(ageMs)||ageMs<0||ageMs>45000||!Number.isFinite(cpuLoad)||cpuLoad<0||!Number.isFinite(gpuLoad)||gpuLoad<0||cpuLoad>0.55||gpuLoad>0.35||!Number.isFinite(freeBytes)||freeBytes<minFree)return{ok:false,why:'resource-busy'}
  return{ok:true,why:'free'}
}
function decideSelfWorkAdmission({input,sleeping=false,locked=false,config={},taskKind='self-work',focused=false,busy=false,game=false,running=false,modelAdmission}={}){
  const c=config&&typeof config==='object'?config:{}
  const paused=c.petPaused===true||(taskKind==='writing'?c.stageOn===false:['diary','memory'].includes(taskKind)?false:taskKind==='blank'?c.blankRoundOn===false:c.curiosityOn===false)
  const expression=selfWorkGate({input,sleeping,locked,paused,focused,busy,game})
  if(typeof modelAdmission!=='function')return{ok:false,why:'model-admission-unavailable'}
  return modelAdmission({expression,game,running})
}
// A game may read a fresh, verified piece of her own completed writing without
// loading another model. Only the exact registered artifact in her own space;
// no directory scan, private user file lookup, inferred battle or invented work.
function ownArtifactLine({candidate,projection,roleId,root,now=Date.now()}={}){
  if(!candidate||candidate.kind!=='activity-done'||candidate.roleId!==roleId||candidate.sourceAt>now||candidate.expiresAt<=now)return null
  const p=projection,a=p?.artifactRef
  if(!p||p.roleId!==roleId||p.status!=='done'||p.depth!=='written'||p.activityId!==candidate.data?.activityId||!a?.path||!root)return null
  try{
    const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto')
    const base=fs.realpathSync(root),file=fs.realpathSync(a.path),rel=path.relative(base,file)
    if(!rel||rel.startsWith('..')||path.isAbsolute(rel)||!/\.(?:md|txt)$/i.test(file))return null
    const stat=fs.statSync(file)
    if(stat.size!==a.bytes||Math.abs(stat.mtimeMs-a.mtime)>2||stat.size>200*1024)return null
    const body=fs.readFileSync(file,'utf8')
    const paragraph=body.split(/\r?\n\s*\r?\n/).map(x=>x.trim()).find(x=>x.length>=12&&x.length<=400&&!/^(?:#|---|\x60\x60\x60|https?:)/.test(x))
    if(!paragraph)return null
    const text=paragraph.replace(/【[^】]*】|<[^>]*>|⟦[^⟧]*⟧/g,'').replace(/\s+/g,' ').slice(0,80)
    if(text.length<12)return null
    const digest=crypto.createHash('sha256').update(body).digest('hex')
    return{silent:false,lines:['「'+text+'」'],candidateId:candidate.id,traceId:'artifact:'+digest.slice(0,24),artifactSha256:digest}
  }catch{return null}
}
module.exports={awake,contactEvidence,expressionGate,selfWorkGate,decideSelfWorkAdmission,resourceGate,ownArtifactLine,FRESH_INPUT_MS}
