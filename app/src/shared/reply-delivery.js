;(function(root){
 'use strict'
 function visible(text){
   let s=String(text||'').replace(/<(pet_act|tool_call)>[\s\S]*?<\/\1>/gi,'').replace(/<(pet_act|expr|exprs|actions)[^>]*>[\s\S]*?<\/\1>/gi,'').replace(/⟦[^⟧]*⟧|<(?:listen|\/?tool_call)[^>]*>|\[(?:action|expr|expression|actions|动作|行动|表情|神态)\s*[:：][^\]]*\]|\[(?:acknowledge|disagree|think|explain|excited|wave|shy|surprised|comfort|playful|invite)\]/gi,'')
   let rt=null
   try { rt=(typeof window!=='undefined'&&window.replyText)||root.replyText||null } catch {}
   if(!rt){ try { if(typeof require==='function') rt=require('./reply-text') } catch {} }
   if(rt&&typeof rt.stripStageMarks==='function') { try { s=rt.stripStageMarks(s) } catch {} }
   return s.trim()
 }
 function classify(raw,{cleaned=raw,allowListen=false,reasoningChars=0,toolCount=0,transport=null}={}){
  const s=String(raw||'').trim(),c=String(cleaned||'').trim()
  if(allowListen&&s==='<listen>')return {status:'silent',reason:'intentional-listen'}
  if(visible(c)&&c!=='<listen>')return {status:'delivered',reason:transport?.readError?'partial-retained':'text'}
  return {status:'failed',reason:transport?.finishReason==='content_filter'?'filtered-empty':s&&!visible(s)?'protocol-only':s&&s!==c?'filtered-empty':s?'protocol-only':transport?.readError?'stream-interrupted':transport?.parseErrors?'invalid-stream':reasoningChars?'reasoning-only':toolCount?'tools-only':'raw-empty'}
 }
 function transportMeta(t){
  if(!t)return null
  const out={}
  for(const k of ['frames','parseErrors','bodyBytes'])out[k]=Math.max(0,Math.min(1e9,Number(t[k])||0))
  for(const k of ['sawDone','sawFinish','readError'])out[k]=!!t[k]
  out.finishReason=['stop','length','tool_calls','content_filter','function_call'].includes(t.finishReason)?t.finishReason:t.finishReason?'other':null
  out.ended=['eof','empty-body','aborted','timeout','stream-error','error-frame'].includes(t.ended)?t.ended:'other'
  return out
 }
 function subtitle(content,display){return visible(display)?String(display):String(content||'')}
 const api={visible,classify,transportMeta,subtitle};root.replyDelivery=api;if(typeof module!=='undefined'&&module.exports)module.exports=api
})(typeof window!=='undefined'?window:globalThis)
