'use strict'
const contract=require('../../shared/memorySource.cjs')
const {proposalSchema,proposalMessages,proposalEntries}=require('./experienceDistiller')
const PREFLIGHT_ONLY=new Set(['resource-busy','provider-unavailable','runtime-unavailable','local-writing-unavailable'])

function fromRaw({envelope,raw,context='带来源回想',allowPersona=false}={}){
 if(!contract.validate(envelope).ok)return{ok:false,error:'memory-source-invalid'}
 const text=String(raw||'').trim();if(!text)return{ok:false,error:'empty-memory-output'}
 const parsed=proposalEntries(text,envelope,{reason:context,allowPersona})
 return{ok:true,entries:parsed.entries,sourceReviewPassed:parsed.ok===true&&(parsed.unverified||0)===0,unverified:parsed.unverified||0,raw:text,
  terminal:{stopConfirmed:true,finishReason:'stop',discarded:false}}
}

async function prepare({envelope,writer,context='带来源回想',onTerminal,allowPersona=false}={}){
 if(!contract.validate(envelope).ok)return{ok:false,error:'memory-source-invalid'}
 if(typeof writer!=='function')return{ok:false,error:'local-memory-unavailable'}
 const result=await writer({messages:proposalMessages(envelope,{context,allowPersona}),jsonMode:true,jsonSchema:proposalSchema(envelope,{allowPersona}),maxTokens:1200,temperature:.2})
 if(result?.reason){const reason=String(result.reason);return{ok:false,error:reason,preflightOnly:!result.localTask&&PREFLIGHT_ONLY.has(reason)}}
 // Older local writers predate the discarded flag. A confirmed terminal stop
 // without that optional field is compatible; an explicit discard remains a
 // hard refusal. Persist one normalized terminal receipt downstream.
 if(result?.localTask?.stopConfirmed!==true||result?.localTask?.finishReason!=='stop'||result?.localTask?.discarded===true)return{ok:false,error:'local-memory-stop-unconfirmed'}
 const raw=String(result.content||'').trim(),terminal={stopConfirmed:true,finishReason:'stop',discarded:false}
 if(typeof onTerminal==='function'){
  let saved
  try{saved=onTerminal({raw,terminal})}catch(error){return{ok:false,error:error?.message||'memory-preparation-save-failed'}}
  if(saved!==true)return{ok:false,error:'memory-preparation-save-failed'}
 }
 return fromRaw({envelope,raw,context,allowPersona})
}
module.exports={prepare,fromRaw}
