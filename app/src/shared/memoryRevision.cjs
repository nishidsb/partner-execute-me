'use strict'
// Shared projection/transition rules for the two existing stores. No third file
// or model inference. Only a direct, trusted user turn may create a revision.
const norm=s=>String(s||'').toLowerCase().replace(/[\s\p{P}\p{S}]/gu,'')
// The same explicit advance-notice agreement has ordinary spoken forms. Keep
// this lexical and domain-specific; a generic permission to "say something"
// cannot revise a praise agreement.
const PRAISE_RE=/(?:夸奖|夸(?:我|你|她|他|角色|莱莎)|称赞|表扬)/u
const NOTICE_RE=/(?:通知|告知|报备|预告|说一声|讲一声|打(?:个)?招呼)|(?:提前|事先|预先)[^，,。！？；;]{0,8}(?:打(?:个)?招呼|说(?:一声|一下)?|讲(?:一声|一下)?)|先[^，,。！？；;]{0,4}(?:打(?:个)?招呼|说一声|说一下|讲一声|讲一下)/u
const praiseNotice=s=>PRAISE_RE.test(s)&&NOTICE_RE.test(s)
// The permission must modify the notice action. An unrelated “不用紧张” in
// “夸我前还是先说一声，不用紧张” does not withdraw the notice agreement.
const FREE_NOTICE_RE=/(?:不用|不必|无需|无须|不需要)(?:再|每次|都|也)?(?:提前|事先|预先)?(?:跟我|和我|向我)?(?:再)?(?:通知|告知|报备|预告|(?:提前|事先|预先|先)[^，,。！？；;]{0,8}(?:打(?:个)?招呼|说(?:一声|一下)?|讲(?:一声|一下)?)|说一声|说一下|讲一声|讲一下|打(?:个)?招呼)/u
const unquoted=s=>String(s).replace(/“[^”]*”|「[^」]*」|『[^』]*』|"[^"]*"/gu,'')
const NEGATED_REVOKE_RE=/(?:没有|并未|不想|不打算|不是要|别|不要|不用|不必|无需|不需要|不能|不准|不可)(?:再)?\s*(?:取消|撤销|作废|更正)/u
const NEGATED_PERMISSION_RE=/(?:不能|不可以|不准|不可|不许|不是|并非|没有|并没有|不要|别)(?:再)?\s*(?:不用|不必|不需要|无需)|(?:不是说|并非说|没有说|并没有说|不代表|不等于|不希望|不愿意|不想)[^，,。！？；;]{0,30}(?:不用|不必|不需要|无需)/u
const refused=/^(?:\s*(?:[「“"『]|```|~~~|>|<(?:story|fiction|quote|blockquote|code)\b)|她说|他说|别人|有人|假如|如果|假设|要是|假定|例如|举例|不要取消|别取消|没有取消|并未取消|不是取消)|(?:如果|假如|要是|假设).*(?:取消|改成|通知)|[?？]/i
// Explicit narrative/quotation frames are reported material, even when their
// fictional first person says "我希望". This is a bounded lexical boundary,
// not a claim to understand every natural-language change of mind.
const reportedFrame=/^(?:(?:比如|例如|举例[：:]?)?\s*(?:在)?(?:(?:这(?:篇|段|个)?|那(?:篇|段|个)?|我(?:正)?在写的)?(?:故事|小说|剧本|设定)(?:里|中|内)|(?:书里|书中|文中|原文|文本中|文章中)(?:的|写|说|提|描述|[，,:：])|(?:角色|人物|某人)(?:的)?(?:台词|原话|对白|发言)(?:是|为|写|说|[，,:：])|(?:角色|人物).{0,8}(?:说|讲|表示)|我(?:正)?在(?:转述|引用|朗读)|我(?:读|看)到的?(?:台词|原文|对白)))/u
function currentInstruction(text){
 if(!reportedFrame.test(text))return text
 // A user can explicitly leave the narrative and state a current instruction.
 // Mask quoted content without changing offsets so a character's quoted
 // "回到现实" cannot serve as the user's own transition.
 const mask=text.replace(/“[^”]*”|「[^」]*」|『[^』]*』|"[^"]*"/gu,m=>' '.repeat(m.length))
 const transition=mask.match(/[。；;\n]\s*(?:回到现实|撇开(?:这个|这段)?(?:故事|小说|设定)|对我本人(?:来说)?)[，,:：\s]*/u)
 return transition?text.slice(transition.index+transition[0].length).trim():null
}
function scopeOf(s){const m=String(s).match(/(?:仅|只)(?:在|限于)([^，,。；]{1,20}?)(?=夸(?:奖|我|你|她|他|角色|莱莎)|称赞|表扬|称呼|叫我|通知|时[，,]|[，,。；])/);return m?norm(m[1]):'global'}
function parse(text,{source='user:desktop'}={}){
 const raw=String(text||'').trim();if(!/^user:(?:desktop|chat|qq|voice|local|im|task)$/.test(source)||raw.length>1500)return null
 const s=currentInstruction(raw);if(!s||refused.test(s)||NEGATED_REVOKE_RE.test(s)||/^.{0,12}(?:她说|他说|朋友说|引用)/.test(s))return null
 const scope=scopeOf(s)
 const preference=s.match(/^我(?:现在|以后)?(?:不再|不)喜欢([^，,。]{1,30})[，,](?:现在|以后|改成|改为)?(?:我)?(?:更)?喜欢([^，,。]{1,30})/)
 if(preference)return{key:'preference:'+norm(preference[1]),references:['喜欢'+preference[1]],text:'用户现在喜欢'+preference[2]+'，不再喜欢'+preference[1],scope,operation:'replace'}
 const quoted=s.match(/^(取消|撤销|废除|作废|重新启用|恢复)(?:之前|以前|原来)?[「“"『]([^」”"』]{3,160})[」”"』](?:的)?(?:旧)?(?:约定|规则|偏好)?[，,。；;]?\s*(.*)$/)
 if(quoted){const restore=/重新启用|恢复/.test(quoted[1]),value=restore?quoted[2]:quoted[3].replace(/^(?:现在|以后|改成|改为)[：:，,]?/,'').trim()
  const key=praiseNotice(quoted[2])?'rule:praise-notice':'rule:'+norm(quoted[2])
  return{key,references:[quoted[2]],text:value||'已取消：'+quoted[2],scope,operation:restore?'replace':value?'replace':'revoke'}}
 // Explicit local action/permission reversal; require both the action and the
 // actual constraint. This is a lexical rule, not a claimed semantic retriever.
 const direct=unquoted(s)
 const cancelledNotice=direct.split(/[，,。！？；;]/u).some(part=>praiseNotice(part)&&/(?:取消|撤销|作废)/u.test(part))
 if(praiseNotice(direct)&&(FREE_NOTICE_RE.test(direct)||cancelledNotice)&&!NEGATED_PERMISSION_RE.test(direct))return{key:'rule:praise-notice',references:['夸奖前先通知','夸奖之前先告知','夸我前先报备'],text:s,scope,operation:'replace'}
 const from=s.match(/^(?:把|将)?[「“"]?([^，,。]{3,80}?)[」”"]?(?:改成|改为|更正为|换成)[「“"]?([^，,。]{2,100})/)
 if(from&&!/她|他说|别人|如果|假如/.test(s.slice(0,8)))return{key:'rule:'+norm(from[1]),references:[from[1]],text:from[2].replace(/[」”"]$/,''),scope,operation:'replace'}
 return null
}
function matches(text,ref){const a=norm(text),b=norm(ref);if(a.includes(b)||b.includes(a)&&a.length>=6)return true
 if(praiseNotice(text)&&praiseNotice(ref))return true
 return false}
function current(f,now=Date.now()){return !['superseded','revoked','archived'].includes(f?.status)&&!(Number(f?.expiresAt)>0&&now>=Number(f.expiresAt))}
function expiryOf(value,now=Date.now()){
 if(value===undefined||value===null)return{ok:true}
 return typeof value==='number'&&Number.isSafeInteger(value)&&value>now&&value<=8640000000000000
  ?{ok:true,expiresAt:value}:{ok:false,reason:'invalid-memory-expiry'}
}
function revisions(facts){const seen=new Set();return facts.filter(f=>f.revision&&current(f)).sort((a,b)=>(Number(b.at)||0)-(Number(a.at)||0)||(b.seq||0)-(a.seq||0)).filter(f=>{const k=f.revision.key+'|'+f.revision.scope;if(seen.has(k))return false;seen.add(k);return true})}
function applies(rev,f){return rev.revision.scope==='global'||f.scope===rev.revision.scope}
function effective(facts,now=Date.now()){
 const rs=revisions(facts)
 return facts.filter(f=>current(f,now)&&!rs.some(r=>r.id!==f.id&&applies(r,f)&&((r.revision.supersedes||[]).includes(f.id)||(f.revision&&r.revision.key===f.revision.key&&r.revision.scope===f.revision.scope)||
   (norm(r.text)!==norm(f.text)&&(r.revision.references||[]).some(ref=>matches(f.text,ref))))))
}
function blocked(facts,text,scope='global'){
 return revisions(facts).some(r=>(r.revision.scope==='global'||r.revision.scope===scope)&&norm(r.text)!==norm(text)&&
  (r.revision.references||[]).some(ref=>matches(text,ref)))
}
function apply(facts,update,make){
 if(!update)return null
 const existing=revisions(facts).find(r=>r.revision.key===update.key&&r.revision.scope===update.scope&&norm(r.text)===norm(update.text)&&r.revision.operation===update.operation)
 if(existing)return null
 const previous=facts.filter(f=>current(f)&&((f.revision?.key===update.key&&f.revision?.scope===update.scope)||
  ((f.scope===update.scope||update.scope==='global')&&update.references.some(ref=>matches(f.text,ref)))))
 // Carry the full obsolete text so PARTNER/recent summaries can be projected.
 const refs=[...new Set([...update.references,...previous.flatMap(f=>[f.text,...(f.revision?.references||[])])])].slice(0,24)
 const r=make({...update,references:refs,supersedes:previous.map(f=>f.id)})
 for(const f of previous){f.status='superseded';f.supersededBy=r.id;f.supersededAt=r.at}
 facts.push(r);return r
}
function project(text,facts){const rs=revisions(facts).filter(r=>r.revision.scope==='global');if(!rs.length)return String(text||'')
 return String(text||'').split(/\n/).map(line=>line.split(/(?<=[。；;])/).filter(part=>!rs.some(r=>(r.revision.references||[]).some(ref=>matches(part,ref))&&!norm(part).includes(norm(r.text)))).join('')).filter(Boolean).join('\n')}
module.exports={parse,norm,matches,current,expiryOf,revisions,effective,blocked,apply,project,currentInstruction}
