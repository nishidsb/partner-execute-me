'use strict'
// Keep the proven /v1 recipe. A closed HTTP request alone is never stop proof.
const {randomUUID}=require('node:crypto')
const localGrounding=require('./localGrounding')
function create({bus,admission,route,stageAdmission,structuredChat,fetchImpl=globalThis.fetch,now=Date.now,audit=()=>{},timeoutMs=90000,persist,stopProof}={}){
  let active=null,last=null,quarantined=false,requests=0,unknown=null,verifying=null,activeAbort=null
  try{const v=persist?.load?.();if(v&&/^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):\d+\/v1\/?$/.test(v.url)){unknown=v;quarantined=true;last={traceId:v.traceId,stopConfirmed:false,reason:'stop-unconfirmed'};bus.setBackgroundStopUnknown?.(true)}}catch{}
  const emit=e=>{try{audit({source:'local4b',...e})}catch{}}
  async function proof(p, signal){
    if(bus?.isGamePeriod?.() || signal?.aborted)return{stopped:false,method:'deferred'}
    if(stopProof)return stopProof({url:p.baseUrl,model:p.model,signal})
    try{const r=await fetchImpl(p.baseUrl.replace(/\/v1\/?$/,'')+'/api/ps',{signal:AbortSignal.any([signal,AbortSignal.timeout(2000)].filter(Boolean))});const d=await r.json();if(Array.isArray(d.models)&&!d.models.some(m=>m.name===p.model))return{stopped:true,method:'model-absent'}}catch{}
    return{stopped:false,method:'unconfirmed'}
  }
  function quarantine(p,traceId){quarantined=true;unknown={at:now(),url:p.baseUrl,model:p.model,traceId};persist?.save?.(unknown);bus.setBackgroundStopUnknown?.(true)}
  async function run(args={}){
    // Transient classification for the writing host, never a second ledger.
    // Stop proof remains independent: a courtesy yield can still quarantine an
    // unconfirmed provider, while a real failed request stays a failed attempt.
    const yieldMeta=why=>args.taskKind==='writing'&&why?{yielded:true,yieldWhy:String(why)}:{}
    let admissionYield=''
    if(bus?.isGamePeriod?.())return{content:'',reason:'game-yield',...yieldMeta('game-yield')}
    if(active||quarantined){const why=quarantined?'stop-unconfirmed':'resource-busy';return{content:'',reason:why,...yieldMeta(why)}}
    const taskKind=args.taskKind==='writing'?'writing':args.taskKind==='self-work'?'self-work':'chat'
    const writingSource=taskKind==='writing'&&['diary','memory'].includes(args.writingSource)?args.writingSource:''
    const selfWorkSource=taskKind==='self-work'&&args.selfWorkSource==='blank'?'blank':''
    const structured=Array.isArray(args.tools)&&args.tools.length>0&&typeof structuredChat==='function'
    // Only the stage host can qualify another verified loopback model. All
    // ordinary talk, diary and memory routes retain their 4B restriction.
    const stageModel = taskKind === 'writing' && !writingSource && stageAdmission && args.stageModel
    const readAdmission=(running=false)=>{
      if(bus?.isGamePeriod?.())return{ok:false,why:'game-yield'}
      const shared=stageModel ? stageAdmission(stageModel, running) : admission({running,taskKind,...(writingSource?{writingSource}:{}),...(selfWorkSource?{selfWorkSource}:{})})
      if(!shared.ok)return shared
      if(typeof args.runtimeAdmission==='function'){
        try{const current=args.runtimeAdmission();return current?.ok===true?shared:{ok:false,why:current?.why||'runtime-unavailable'}}
        catch{return{ok:false,why:'runtime-unavailable'}}
      }
      return shared
    }
    const checkAdmission=(running=false)=>{
      const gate=readAdmission(running)
      if(!gate?.ok)admissionYield=admissionYield||gate?.why||'runtime-unavailable'
      return gate||{ok:false,why:'runtime-unavailable'}
    }
    const gate=checkAdmission();if(!gate.ok)return{content:'',reason:gate.why,...yieldMeta(admissionYield)}
    const p=stageModel||route()
    if(!p?.model||(!stageModel&&!/^qwen3\.5:4b(?:$|[-:])/i.test(p.model))||!/^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):\d+\/v1\/?$/.test(p.baseUrl))return{content:'',reason:'provider-unavailable',...yieldMeta('provider-unavailable')}
    // Keep one bounded metadata identifier from decision through delivery.
    const traceId=typeof args.traceId==='string'&&/^[\w:.-]{1,140}$/.test(args.traceId)?args.traceId:randomUUID(),start=now(),ctrl=new AbortController()
    const requestedTokens=Number(args.maxTokens)
    const maxTokens=taskKind==='writing'
      ? Math.max(512,Math.min(4096,Number.isFinite(requestedTokens)?Math.floor(requestedTokens):2048))
      : 400
    const state={traceId,model:p.model,taskKind,startedAt:start,cancelled:false,reason:'',stopConfirmed:false};active=state;activeAbort=()=>ctrl.abort()
    const parentAbort=()=>{state.cancelled=true;state.reason='cancelled';admissionYield=admissionYield||'cancelled';ctrl.abort()}
    args.signal?.addEventListener?.('abort',parentAbort,{once:true});if(args.signal?.aborted)parentAbort()
    let timer,watcher,submitted=false,completed=false
    // Resource cancellation still waits for stop proof. A foreground interrupt
    // must relinquish the slot without spawning a proof process during play.
    const slotCtrl = new AbortController()
    const abortSlot = () => slotCtrl.abort()
    args.signal?.addEventListener('abort',abortSlot,{once:true})
    if(args.signal?.aborted)abortSlot()
    try{
      return await bus.run('llm',async signal=>{
        signal?.addEventListener('abort',()=>{if(!ctrl.signal.aborted)parentAbort()},{once:true})
        if(stopProof){const idle=await proof(p,ctrl.signal);if(!idle.stopped)return{content:'',reason:'resource-busy',...yieldMeta('resource-busy')}}
        const check=checkAdmission();if(!check.ok||state.cancelled)return{content:'',reason:state.reason||check.why,...yieldMeta(state.yieldWhy||admissionYield)}
        timer=setTimeout(()=>{state.cancelled=true;state.reason='timeout';ctrl.abort()},timeoutMs)
        watcher=setInterval(()=>{const g=checkAdmission(true);if(!g.ok&&!state.cancelled){state.cancelled=true;state.reason=g.why||'resource-busy';ctrl.abort()}},250)
        try{
          // Persist before submission: process exit/crash can preempt the catch
          // handler. A later process must prove the old request stopped first.
          unknown={at:now(),url:p.baseUrl,model:p.model,traceId};persist?.save?.(unknown)
          submitted=true;requests++;emit({phase:'provider-started',traceId,reason:'generated',taskKind})
          // The polling watcher cannot protect a tool -> next POST transition
          // that completes in the same event-loop turn. This gate runs at each
          // actual request boundary and keeps the exact admission failure.
          const beforeRequest=()=>{
            if(!state.cancelled){
              const current=checkAdmission(true)
              if(!current.ok){state.cancelled=true;state.reason=current.why||'resource-busy';ctrl.abort()}
            }
            if(state.cancelled)throw Error(state.reason||'cancelled')
          }
          if(structured){
            const toolExec=async(name,toolArgs)=>{
              if(state.cancelled)return'本轮已暂停，不再执行工具。'
              const current=checkAdmission(true)
              if(!current.ok){state.cancelled=true;state.reason=current.why||'resource-busy';ctrl.abort();return'本轮已暂停，不再执行工具。'}
              return typeof args.toolExec==='function'?args.toolExec(name,toolArgs):'工具不可用'
            }
            const result=await structuredChat({baseUrl:p.baseUrl,apiKey:p.apiKey||'',model:p.model,messages:args.messages,
              tools:args.tools,toolExec,beforeRequest,signal:ctrl.signal,maxRounds:Math.max(1,Math.min(6,Math.floor(Number(args.maxRounds)||6))),
              maxTokens,temperature:args.temperature??0.95,extra:{reasoning_effort:'none',think:false,max_tokens:maxTokens},requireTerminal:true,noRetry:true})
            const content=String(result?.content||'')
            if(content.length>4000)throw Error('local-output-overflow')
            if(result?.finishReason!=='stop')throw Error('local-output-incomplete')
            completed=true;state.stopConfirmed=true;unknown=null;persist?.save?.(null)
            const finalGate=checkAdmission(true);if(!finalGate.ok){state.cancelled=true;state.reason=finalGate.why||'resource-busy'}
            if(!state.cancelled&&content&&typeof args.onDelta==='function')args.onDelta(content)
            last={traceId,taskKind,elapsedMs:now()-start,stopConfirmed:true,discarded:state.cancelled,reason:state.reason||'local-complete',
              outputTokens:0,contentChars:content.length,finishReason:result.finishReason,stopMethod:'stream-terminal'}
            emit({phase:'provider-stopped',...last})
            return{content:state.cancelled?'':content,toolResults:Array.isArray(result.toolResults)?result.toolResults:[],localTask:{...last},reason:state.reason||undefined,...yieldMeta(state.yieldWhy||admissionYield)}
          }
          beforeRequest()
          const response=await fetchImpl(p.baseUrl.replace(/\/$/,'')+'/chat/completions',{method:'POST',headers:{'Content-Type':'application/json'},signal:ctrl.signal,
            body:JSON.stringify({model:p.model,messages:args.messages,stream:true,temperature:args.temperature??0.95,reasoning_effort:'none',think:false,max_tokens:maxTokens,
              ...(taskKind==='writing'&&args.jsonMode===true?{response_format:args.jsonSchema&&typeof args.jsonSchema==='object'&&!Array.isArray(args.jsonSchema)
                ?{type:'json_schema',json_schema:{name:'writing_review',strict:true,schema:args.jsonSchema}}
                :{type:'json_object'}}:{})})})
          if(!response.ok)throw Error('local-http-'+response.status)
          const reader=response.body.getReader(),decoder=new TextDecoder();let buffer='',content='',terminal=false,outputTokens=0,done=false,finishReason=''
          // Writing is a user-visible artifact. Keep its live deltas private until
          // the provider has ended cleanly and the post-generation admission gate
          // accepts the result; otherwise a rejected draft can leak onto the stage
          // even though stageRunner correctly refuses to save it.
          function line(text){
            if(!text.startsWith('data:'))return
            const raw=text.slice(5).trim();if(raw==='[DONE]'){terminal=true;done=true;return}
            if(!raw)return
            const event=JSON.parse(raw);if(event.error)throw Error('local-provider-error')
            for(const c of event.choices||[]){if(typeof c.delta?.content==='string'){
              content+=c.delta.content
              if(content.length>(taskKind==='writing'?12000:4000))throw Error('local-output-overflow')
              if(taskKind!=='writing')args.onDelta?.(c.delta.content)
            }if(c.finish_reason!=null){terminal=true;finishReason=['stop','length','content_filter'].includes(c.finish_reason)?c.finish_reason:'other'}}
            if(Number.isFinite(event.usage?.completion_tokens))outputTokens=event.usage.completion_tokens
          }
          try{while(!done){
            const chunk=await reader.read();if(chunk.done)break
            buffer+=decoder.decode(chunk.value,{stream:true});let split
            while((split=buffer.indexOf('\n'))>=0){line(buffer.slice(0,split).trim());buffer=buffer.slice(split+1)}
            if(content.length>(taskKind==='writing'?12000:4000)||buffer.length>1000000)throw Error('local-output-overflow')
          }if(buffer.trim())line(buffer.trim())}finally{try{await reader.cancel()}catch{}}
          if(!terminal)throw Error('local-stop-unconfirmed')
          completed=true;state.stopConfirmed=true;unknown=null;persist?.save?.(null)
          const finalGate=checkAdmission(true);if(!finalGate.ok){state.cancelled=true;state.reason=finalGate.why}
          if(taskKind==='writing'&&finishReason!=='stop'){state.cancelled=true;state.reason=finishReason==='content_filter'?'provider-refused':'output-incomplete'}
          if(taskKind==='writing'&&!state.cancelled&&args.grounding){
            const verdict=localGrounding.validate(content,args.grounding)
            if(!verdict.ok){state.cancelled=true;state.reason=verdict.reason||'unsupported-detail'}
          }
          if(taskKind==='writing'&&!state.cancelled&&content&&typeof args.onDelta==='function')args.onDelta(content)
          last={traceId,taskKind,elapsedMs:now()-start,stopConfirmed:true,discarded:state.cancelled,reason:state.reason||'local-complete',outputTokens,contentChars:content.length,finishReason,stopMethod:'stream-terminal'}
          emit({phase:'provider-stopped',...last})
          return{content:state.cancelled?'':content,toolResults:[],localTask:{...last},reason:state.reason||undefined,...yieldMeta(state.yieldWhy||admissionYield)}
        }catch(error){
          const stopped=signal?.aborted ? {stopped:false,method:'deferred'} : await proof(p,signal)
          if(!stopped.stopped)quarantine(p,traceId)
          else{unknown=null;persist?.save?.(null)}
          const why=error?.message==='local-output-overflow'?'output-overflow':error?.message==='local-output-incomplete'?'output-incomplete':error?.message==='local-provider-error'?'provider-refused':'transport-failed'
          last={traceId,taskKind,elapsedMs:now()-start,stopConfirmed:stopped.stopped===true,discarded:true,reason:stopped.stopped?(state.reason||why):'stop-unconfirmed',stopMethod:stopped.method,stopProof:stopped}
          emit({phase:stopped.stopped?'provider-stopped':'failed',...last})
          return{content:'',reason:last.reason,localTask:{...last},...yieldMeta(state.yieldWhy||admissionYield)}
        }
      },{strict:true,maxWaitMs:1200,signal:slotCtrl.signal})
    }catch{
      if(submitted&&!completed)quarantine(p,traceId)
      last={traceId,elapsedMs:now()-start,stopConfirmed:!submitted,discarded:true,reason:submitted?'stop-unconfirmed':'resource-busy'}
      emit({phase:'failed',...last});return{content:'',reason:last.reason,localTask:{...last},...yieldMeta(state.yieldWhy||admissionYield||(!submitted?'resource-busy':''))}
    }finally{clearTimeout(timer);clearInterval(watcher);args.signal?.removeEventListener('abort',abortSlot);args.signal?.removeEventListener?.('abort',parentAbort);active=null;activeAbort=null}
  }
  async function verifyStopped(){
    if(!quarantined||!unknown)return!quarantined
    if(verifying)return verifying
    verifying=(async()=>{try{
      const check = signal => proof({baseUrl:unknown.url,model:unknown.model},signal)
      const stopped = bus.guard ? await bus.guard(check).catch(()=>({stopped:false})) : await check()
      if(stopped.stopped){quarantined=false;unknown=null;persist?.save?.(null);bus.setBackgroundStopUnknown?.(false);last={...last,stopConfirmed:true,reason:'local-complete',stopMethod:stopped.method,stopProof:stopped};emit({phase:'provider-stopped',...last});return true}
      return false
    }finally{verifying=null}})()
    return verifying
  }
  function cancel(reason){if(active){active.cancelled=true;active.reason=reason||'cancelled';active.yieldWhy=active.reason;activeAbort?.()}}
  return{run,verifyStopped,cancel,status:()=>({requests,active:active?{...active}:null,last:last?{...last}:null,quarantined})}
}
module.exports={create}
