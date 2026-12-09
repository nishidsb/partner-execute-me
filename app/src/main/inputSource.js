'use strict'
/** 0.96.0 Device evidence, not a presence ledger. No key codes/text/window titles are retained.
 * Only OS-unflagged input advances humanSeq. Tagged/foreign injected events never do.
 * Each action captures a sequence; unknown/lost monitor yields, never invents a return.
 */
const { EventEmitter } = require('node:events')
const { fork } = require('node:child_process')
const path = require('node:path')
const { performance } = require('node:perf_hooks')
const { randomUUID } = require('node:crypto')
const INPUT_TAG = 0x52595a41
// Electron 32 Date.now vs Win32 FILETIME measured -1..+1ms on this machine.
// Permit only rounding skew; never map a human event into the future.
const CLOCK_SKEW_MS = 2
function failureOf(e, consumedAt=Date.now()) {
  const code=Number(e.reasonCode)
  const kind=({1:'lease-expired',2:'pump-stalled',3:'publisher-stalled',4:'emergency-detach',5:'requested-stop',6:'event-stale',7:'hotkey-install-failed',8:'hook-install-failed',9:'pump-wait-failed'})[code]||(/^native-start-failed:/.test(e.why||'')?'native-start-failed':'worker-ipc')
  return {at:e.at,kind,code:Number.isInteger(code)?code:null,nativeError:e.nativeError,
    eventAgeMs:e.finalEventAgeMs,maxEventAgeMs:e.maxEventAgeMs,sourceTick:e.finalSourceTick,receivedTick:e.finalReceivedTick,
    pumpAgeMs:e.finalPumpAgeMs,leaseAgeMs:e.finalLeaseAgeMs,publishAgeMs:e.finalPublishAgeMs,
    nativeToWorkerMs:Number.isFinite(e.workerReadAt)?e.workerReadAt-e.at:undefined,
    workerQueueMs:Number.isFinite(e.workerSentAt)&&Number.isFinite(e.workerReadAt)?e.workerSentAt-e.workerReadAt:undefined,
    consumeLagMs:Number.isFinite(e.workerSentAt)?consumedAt-e.workerSentAt:undefined,parentLeaseAgeMs:e.workerParentAgeMs}
}
function create ({ now = Date.now, mono = () => performance.now(), instanceId = randomUUID() } = {}) {
  const events = new EventEmitter()
  let ready = false, beat = -Infinity, humanMono = -Infinity, humanAt = 0, humanSeq = 0, unknownSeq = 0
  let workerId = '', source = 'unknown', injected = 0, own = 0, lastEvent = null, readyMono = mono(), humanKeySeq = 0, otherSeq = 0
  let native = null, health = {state:'stopped',reason:'not-started'}, counters = null
  const actions = new Map()
  function accept (e) {
    if (!e || !e.instanceId) return false
    if (e.type === 'ready') { workerId = e.instanceId; ready = true; beat = mono(); readyMono = mono(); counters=null;health={state:'ready',reason:'',protocol:e.protocol||1,pid:e.pid,emergencyHotkey:e.emergencyHotkey};events.emit('snapshot', snapshot()); return true }
    // Installation can fail before ready. The owning worker IPC is already
    // authenticated by the current proc identity in start(); keep that failure.
    if(!workerId && e.type==='unavailable')workerId=e.instanceId
    if (e.instanceId !== workerId) return false
    beat = mono()
    if (e.type === 'heartbeat') { sweep(); events.emit('snapshot', snapshot()); return true }
    if (e.type === 'unavailable') { ready = false; unknownSeq++; source = 'unknown';health={...health,state:'faulted',reason:e.why||'native-reason:'+e.reasonCode,
      failure: failureOf(e,now()) } }
    else if(e.type === 'sample') {
      const previous=counters||{humanSeq:0,humanKeySeq:0,ownSeq:0,otherSeq:0}
      const keys=['humanSeq','humanKeySeq','ownSeq','otherSeq']
      if(keys.some(k=>!Number.isSafeInteger(e[k])||e[k]<previous[k])){markUnavailable('non-monotonic-native-counter');return false}
      counters=Object.fromEntries(keys.map(k=>[k,e[k]]))
      const dh=e.humanSeq-previous.humanSeq,dk=e.humanKeySeq-previous.humanKeySeq,ownDelta=e.ownSeq-previous.ownSeq,otherDelta=e.otherSeq-previous.otherSeq
      const rawLag=now()-Number(e.at),lag=Math.max(0,rawLag),age=Number(e.humanAgeMs)
      native={...e};delete native.instanceId
      if(!Number.isFinite(rawLag)||rawLag < -CLOCK_SKEW_MS||rawLag>250){unknownSeq++;source='unknown';health={...health,state:'degraded',reason:'late-native-frame',clockLagMs:rawLag,
        maxWorkUs:e.maxWorkUs,maxAgeMs:e.maxAgeMs,pumpAgeMs:e.pumpAgeMs,
        nativeToWorkerMs:Number.isFinite(e.workerReadAt)?e.workerReadAt-e.at:undefined,
        workerQueueMs:Number.isFinite(e.workerSentAt)&&Number.isFinite(e.workerReadAt)?e.workerSentAt-e.workerReadAt:undefined,
        consumeLagMs:Number.isFinite(e.workerSentAt)?now()-e.workerSentAt:undefined};events.emit('snapshot',snapshot());return false}
      if(dh){
        if(!Number.isFinite(age)||age<0||age>2500){unknownSeq++;source='unknown'}
        else{humanSeq+=dh;humanKeySeq+=dk;humanMono=mono()-lag-age;humanAt=now()-lag-age;source='os-unflagged'}
      }
      own+=ownDelta;otherSeq+=otherDelta;injected+=ownDelta+otherDelta
      if(!dh&&(ownDelta||otherDelta))source=otherDelta?'other-injected':'role-injected'
      if(dh||ownDelta||otherDelta)lastEvent={id:instanceId+':'+(humanSeq+injected+unknownSeq),source,at:now(),sourceAt:Number(e.at),instanceId,workerId,grade:source}
      health={...health,state:'ready',reason:'',clockLagMs:rawLag,maxWorkUs:e.maxWorkUs,maxAgeMs:e.maxAgeMs,pumpAgeMs:e.pumpAgeMs,receivedAt:now(),
        nativeToWorkerMs:Number.isFinite(e.workerReadAt)?e.workerReadAt-e.at:undefined,
        workerQueueMs:Number.isFinite(e.workerSentAt)&&Number.isFinite(e.workerReadAt)?e.workerSentAt-e.workerReadAt:undefined,
        consumeLagMs:Number.isFinite(e.workerSentAt)?now()-e.workerSentAt:undefined}
      sweep()
    }
    else if (e.type === 'input') {
      source = e.injected ? (Number(e.tag) === INPUT_TAG ? 'role-injected' : 'other-injected') : 'os-unflagged'
      if (source === 'os-unflagged') {
        const lag = e.at == null ? 0 : now() - Number(e.at)
        const age = e.uptime == null || e.osTick == null ? 0 : ((Number(e.uptime) % 0x100000000) - Number(e.osTick) + 0x100000000) % 0x100000000
        if (!Number.isFinite(lag) || lag < 0 || lag > 2500 || age > 2500) { unknownSeq++; source = 'unknown' }
        else { humanSeq++; if (e.device === 'keyboard') humanKeySeq++; humanMono = mono() - lag - age; humanAt = now() - lag - age }
      }
      else { injected++; if (source === 'role-injected') own++; else otherSeq++ }
      lastEvent = { id: instanceId + ':' + (humanSeq + injected + unknownSeq), source, at: now(),
        sourceAt: Number(e.at) || now(), instanceId, workerId, grade: source === 'os-unflagged' ? 'os-unflagged' : 'injected' }
    } else return false
    events.emit('snapshot', snapshot())
    return true
  }
  function available () { return ready && health.state==='ready' && mono() >= beat && mono() - beat < (health.protocol>=2?300:2500) }
  function snapshot () {
    const ok = available()
    return { available: ok, instanceId, workerId, humanSeq, humanKeySeq, unknownSeq, otherSeq, humanAt,
      humanIdleMs: Number.isFinite(humanMono) ? Math.max(0, mono() - humanMono) : null,
      quietMs: Math.max(0, mono() - Math.max(readyMono, Number.isFinite(humanMono) ? humanMono : readyMono)),
      source: ok ? source : 'unknown', injected, own, lastEvent, actions: actions.size,health:{...health,state:ok?health.state:'unavailable'},native }
  }
  function markUnavailable (reason='source-unavailable') { ready = false; unknownSeq++;health={...health,state:'faulted',reason};events.emit('snapshot', snapshot()) }
  function checkpoint () { return { ...snapshot(), capturedMono: mono() } }
  function yieldSince (base) {
    const s = snapshot()
    if (!s.available || !base || base.instanceId !== instanceId || base.workerId !== s.workerId) return { yield: true, source: 'unknown' }
    if (s.humanSeq > base.humanSeq) return { yield: true, source: 'os-unflagged', event: s.lastEvent }
    if (s.unknownSeq !== base.unknownSeq) return { yield: true, source: 'unknown' }
    if (s.otherSeq > base.otherSeq) return { yield: true, source: 'other-injected' }
    return { yield: false, source: s.source }
  }
  function begin (op) {
    // The deadline is a leaked action watchdog, never an input suppression window.
    const id = randomUUID(), base = checkpoint()
    actions.set(id, { id, op, base, mono: mono() })
    events.emit('action', { id, op, phase: 'begin', at: now(), instanceId })
    return { id, base }
  }
  function end (id, phase) {
    const a = actions.get(id)
    if (!a) return false
    actions.delete(id)
    events.emit('action', { id, op: a.op, phase, at: now(), elapsedMs: Math.max(0, mono() - a.mono), instanceId })
    return true
  }
  function sweep () { for (const a of actions.values()) if (mono() - a.mono > 60000) end(a.id, 'timeout') }
  return { accept, snapshot, checkpoint, yieldSince, begin, end, sweep, markUnavailable,
    on: (ev, fn) => { events.on(ev, fn); return () => events.off(ev, fn) } }
}
const singleton = create()
let child = null, leaseTimer=null, latched=false, retired=null, restarting=null
function start ({manualReset=false}={}) {
  if (child || retired || process.platform !== 'win32' || (latched&&!manualReset)) return false
  latched=false
  const proc = fork(path.join(__dirname, 'inputSourceWorker.js'), [], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, windowsHide: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc']
  })
  child = proc
  leaseTimer=setInterval(()=>{try{if(proc.connected)proc.send({type:'lease'},error=>{if(error&&child===proc)stop('lease-send-failed')})}catch{if(child===proc)stop('lease-send-failed')}},250)
  leaseTimer.unref()
  proc.on('message', (e) => {
    if (child !== proc) return
    const accepted=singleton.accept(e)
    if(Number.isInteger(e.deliverySeq)&&proc.connected){try{proc.send({type:'ack',deliverySeq:e.deliverySeq},error=>{if(error&&child===proc)stop('ack-send-failed')})}catch{stop('ack-send-failed')}}
    if((!accepted&&singleton.snapshot().health.reason!=='late-native-frame')||e.type==='unavailable')stop(singleton.snapshot().health.reason)
  })
  proc.on('error', () => {if(child===proc)stop('worker-error')})
  proc.on('exit', () => {
    if (child !== proc) return
    retired = { worker: proc, nativePid: singleton.snapshot().health.pid }
    child = null;clearInterval(leaseTimer);latched=true;singleton.markUnavailable('worker-exited; recovery required')
  })
  return true
}
function stop (reason='stopped') {
  latched=true;clearInterval(leaseTimer)
  const p=child
  if(p)retired={worker:p,nativePid:singleton.snapshot().health.pid}
  child=null;singleton.markUnavailable(reason)
  if(p){try{p.send({type:'stop'},()=>{})}catch{};setTimeout(()=>{if(p.exitCode===null&&p.signalCode===null){try{p.kill()}catch{}}},400).unref()}
}
async function waitRetired () {
  const r=retired
  if(!r)return true
  const end=Date.now()+2600
  while(Date.now()<end){
    const workerExited=r.worker.exitCode!==null||r.worker.signalCode!==null
    let nativeExited=!r.nativePid
    if(r.nativePid){try{process.kill(r.nativePid,0)}catch(e){nativeExited=e.code==='ESRCH'}}
    if(workerExited&&nativeExited){if(retired===r)retired=null;return true}
    await new Promise(resolve=>setTimeout(resolve,40))
  }
  return false
}
function restart (reason='manual-reset') {
  if(restarting)return restarting
  restarting=(async()=>{
    stop(reason)
    const stopped=await waitRetired()
    return {stopped,started:stopped?start({manualReset:true}):false}
  })().finally(()=>{restarting=null})
  return restarting
}
function idleSec () { const s = singleton.snapshot(); return s.available ? (s.humanIdleMs == null ? s.quietMs : s.humanIdleMs) / 1000 : -1 }
module.exports = { INPUT_TAG, create, singleton, start, stop, restart, idleSec, failureOf }
