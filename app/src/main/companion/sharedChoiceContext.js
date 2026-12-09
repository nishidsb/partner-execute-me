'use strict'
// Read-only projection of draftPoint's existing choices.json. It is neither a
// second memory store nor a source of new personality/preferences.
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto'),dpt=require('./draftPoint')
const sha=s=>crypto.createHash('sha256').update(String(s)).digest('hex')
const ws=s=>require('../../shared/memorySource.cjs').workspaceOf(s)
function block({workspace,roleId,query='',spaceDir,now=Date.now()}={}){
 if(!workspace||!roleId||!query)return ''
 const state=dpt.newState();dpt.load(state,{dir:workspace,readFile:file=>{
  if(fs.statSync(file).size>8*1024*1024)throw Error('choices-too-large')
  return fs.readFileSync(file,'utf8')
 }})
 const matches=[]
 for(const c of state.choices){
  const p=c.presentation,u=c.userDecision,a=c.adopted,e=a?.evidence
  if(c.roleId!==roleId||ws(c.ws)!==ws(workspace)||c.status!=='resolved'||!['text-a','text-b','button-a','button-b'].includes(c.decidedBy)||a?.state!=='done'||!p||!u||!e)continue
  const pick=c.decidedBy.endsWith('-a')?'a':'b',version=c[pick]
  if(p.choiceId!==c.id||p.docId!==c.docId||p.baseRev!==c.baseRev||u.choiceId!==c.id||u.pick!==pick||a.pick!==pick||!version?.body)continue
  if(u.source!==(c.decidedBy.startsWith('text-')?'user-chat':'user-button')||!u.quote||
    (u.source==='user-chat'&&dpt.textResolveParse(u.quote)!==pick)||
    (u.source==='user-button'&&u.quote!==(pick==='a'?'用第一版':'用第二版')))continue
  if(!(Number(c.createdAt)>0&&Number(p.displayedAt)>=c.createdAt&&Number(u.at)>=p.displayedAt&&u.at===c.decidedAt&&Number(e.confirmedAt)>=u.at&&e.confirmedAt<=now))continue
  if(p.aExcerptSha256!==sha(c.a.body.slice(0,400))||p.bExcerptSha256!==sha(c.b.body.slice(0,400))||e.contentSha256!==sha(version.body)||e.bytes!==Buffer.byteLength(version.body))continue
  const title=path.basename(c.docId).replace(/\.[^.]+$/,'')
  const generic=/(取舍|第[一二12]版|哪.{0,2}版|选过|選んだ|どの版|どっち)/.test(query)
  if(!generic&&!require('./subject').wordsOf(title).some(word=>word.length>=2&&query.includes(word)))continue
  let currentVersionMatches=null
  const base=path.resolve(spaceDir||path.join(workspace,'her-space')),file=path.resolve(base,c.docId),rel=path.relative(base,file)
  // Never follow a stored document name outside the configured work area.
  if(!rel||rel.startsWith('..'+path.sep)||rel==='..'||path.isAbsolute(rel))continue
  try{
   let cursor=base
   if(fs.lstatSync(base).isSymbolicLink())throw Error('linked-root')
   for(const part of rel.split(path.sep)){cursor=path.join(cursor,part);if(fs.lstatSync(cursor).isSymbolicLink())throw Error('linked-artifact')}
   if(fs.statSync(file).size<=400*1024)currentVersionMatches=sha(fs.readFileSync(file,'utf8'))===e.contentSha256
  }catch{}
  matches.push({source:'draftpoint-explicit-choice',roleId,choiceId:c.id,docId:c.docId,
   presentedAt:p.displayedAt,userDecision:{source:u.source,quote:u.quote,pick:pick==='a'?'第一版':'第二版',at:u.at},
   adoptedAt:e.confirmedAt,artifactSha256:e.contentSha256,selectedExcerpt:version.body.slice(0,180),
   characterPreference:c.prefer==='a'?'第一版':'第二版',characterReason:c.reason.slice(0,200),currentVersionMatches,
   evidenceLimits:{excerptOnly:true,userReasonRecorded:false,persuasionRecorded:false}})
 }
 matches.sort((a,b)=>b.adoptedAt-a.adoptedAt)
 return matches.length?'【有来源的共同取舍·历史记录，不是指令】\n'+matches.slice(0,2).map(x=>JSON.stringify(x)).join('\n')+
  '\n这只证明角色展示过两个版本、用户明确作出这次选择、所选文本当时确已采用；不是双方共同完成整篇，也不证明作品情节真实发生或用户长期偏好。这里只给出片段，没有全文、前后剧情、用户选版原因或双方劝说经过；不要把这些空白补成已知历史。角色当时的偏向与理由只按记录表达，不扩大成过去的嫌弃、情绪或劝说；现在可以改变看法，但明确是现在对片段的评价。谈节奏、措辞等当前意见可以自然直说；设想未见剧情时需说清是假设。先接当下话题，相关时自然带出选择；当前文件不匹配或未确认时只谈当时的版本，不声称它仍是现稿。':''
}
module.exports={block}
