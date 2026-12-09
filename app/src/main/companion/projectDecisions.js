'use strict'
// Model choices are data, not a file list to trust or execute. The host owns
// source identity, provenance, rendering and all filesystem operations.
const STAGES=['draft','reread','revise','close']
const TYPES=['research','organize','collection']
const ACTIONS={research:['use','defer'],organize:['group','defer'],collection:['keep','defer','reject']}
const fail=why=>({ok:false,reason:'project-decision-'+why})
const object=x=>!!x&&typeof x==='object'&&!Array.isArray(x)
const keys=(x,names)=>object(x)&&Object.keys(x).length===names.length&&names.every(k=>Object.hasOwn(x,k))
// Filenames belong only in host-resolved source fields, never free commentary.
const prose=x=>typeof x==='string'&&x.trim().length>0&&x.length<=240&&!/[\x00-\x1f]|【|】|[\\/]|[\w\p{L}.-]+\.(?:md|txt|log)\b/iu.test(x)
const quote=(s,q)=>typeof q==='string'&&q.trim().length>=4&&q.length<=160&&s.text.includes(q)
const escape=x=>String(x).replace(/[&<>`*_[\]#|]/g,c=>'&#'+c.charCodeAt(0)+';').replace(/[\r\n]/g,' ')
function required(type,stage){return TYPES.includes(type)&&STAGES.includes(stage)}
function prompt(snapshot,type,stage){
 return ['【结构化项目决策】本协议取代前文正文/补丁/状态标记格式，只输出一个JSON对象，不要Markdown围栏或其他文字。',
  '对快照每份材料各作一项决定，不得增加来源或漏掉材料。sourceId只能逐字使用已给ID；quote必须逐字摘自该来源quotedText（4–160字）。reason说明判断依据，category是候选分组名；二者最多240字，不要写路径、文件名或协议标记。',
  'research的action只能use/defer；organize只能group/defer；collection只能keep/defer/reject。defer/reject也是合法取舍，不要求全部保留。',
  'comparisons每项格式为{leftId,rightId,leftQuote,rightQuote,reason}：两个不同的已给来源及各自原文、比较理由。研究在比较及其后阶段、存在两份材料时至少提供一对。引用只证明看到了文字，判断可以有保留，不冒称事实已核实。',
  'items每项格式为{sourceId,quote,reason,category,action}。不添加其他字段。status只在close可用finished/paused/continue，其余阶段必须continue；没有use/group/keep的材料不能finished。',
  JSON.stringify({version:1,inputSha256:snapshot.inputSha256,type,stage,items:[],comparisons:[],status:'continue'})].join('\n')
}
function validate(value,snapshot,type,stage){
 let x=value
 try{if(typeof x==='string')x=JSON.parse(x)}catch{return fail('invalid-json')}
 if(!snapshot||!required(type,stage)||!keys(x,['version','inputSha256','type','stage','items','comparisons','status'])||x.version!==1||x.inputSha256!==snapshot.inputSha256||x.type!==type||x.stage!==stage)return fail('binding')
 const sources=new Map(snapshot.sources.map(s=>[s.id,s])),seen=new Set()
 if(!Array.isArray(x.items)||x.items.length!==sources.size||!Array.isArray(x.comparisons)||x.comparisons.length>12)return fail('shape')
 for(const row of x.items){
  if(!keys(row,['sourceId','quote','reason','category','action']))return fail('item-shape')
  const source=sources.get(row.sourceId)
  if(!source||seen.has(row.sourceId))return fail('source')
  seen.add(row.sourceId)
  if(!quote(source,row.quote)||!prose(row.reason)||!prose(row.category)||!ACTIONS[type].includes(row.action))return fail('item-evidence')
 }
 const pairs=new Set()
 for(const row of x.comparisons){
  if(!keys(row,['leftId','rightId','leftQuote','rightQuote','reason']))return fail('comparison-shape')
  const left=sources.get(row.leftId),right=sources.get(row.rightId),pair=[row.leftId,row.rightId].sort().join(':')
  if(!left||!right||left===right||pairs.has(pair)||!quote(left,row.leftQuote)||!quote(right,row.rightQuote)||!prose(row.reason))return fail('comparison-evidence')
  pairs.add(pair)
 }
 if(type==='research'&&stage!=='draft'&&sources.size>1&&!pairs.size)return fail('comparison-required')
 if(!(stage==='close'?['finished','paused','continue']:['continue']).includes(x.status))return fail('status')
 if(x.status==='finished'&&!x.items.some(i=>['use','group','keep'].includes(i.action)))return fail('empty-finish')
 return{ok:true,decision:JSON.parse(JSON.stringify(x))}
}
function render(decision,snapshot,{view=false}={}){
 const format=view?x=>String(x).replace(/[\r\n]/g,' '):escape
 const action={use:'采用',defer:'暂缓',group:'归组',keep:'保留',reject:'不收录'}
 const sources=new Map(snapshot.sources.map(s=>[s.id,s]))
 const label={research:'研究材料与比较候选',organize:'材料分类索引候选',collection:'收藏取舍候选'}[decision.type]
 const lines=[(view?'':'## ')+label,...(view?[]:['输入 SHA256：'+snapshot.inputSha256]),'仅涵盖本次实际摘录的有界样本；这是文件索引与判断记录，没有移动、删除或重命名原文件。','']
 for(const item of decision.items){const s=sources.get(item.sourceId);lines.push((view?'材料：':'### ')+format(s.path),...(view?[]:['来源 ID：'+s.id+'；原文件 SHA256：'+s.sha256]),'选择：'+action[item.action]+'；候选分类：'+format(item.category),'摘录：“'+format(item.quote)+'”','理由：'+format(item.reason),'')}
 for(const c of decision.comparisons)lines.push('比较：'+format(sources.get(c.leftId).path)+' 与 '+format(sources.get(c.rightId).path),'左侧摘录：“'+format(c.leftQuote)+'”；右侧摘录：“'+format(c.rightQuote)+'”','判断：'+format(c.reason),'')
 return lines.join('\n').trim()
}
function reselectionPrompt(project,previous,current,stage){
 return ['【同题重新选材】此前来源绑定已失效，当前选择必须先作明确决定；不写产物、不改项目阶段。只输出一个JSON对象。',
  '只可选择“reselect”（按当前材料重新选）或“stay-paused”（保留原绑定并暂停）。若重选，给出1至12份currentSources中的sourceId；每份写4–160字逐字摘录和选择理由。所有理由必须是关于材料适配度的普通文本，不写路径、文件名、协议标记。必须维持同一项目标题和问题；不能把旧摘录当当前来源。stay-paused要给出简短原因并将sources设为空。',
  'sourceId只证明引用指向本次实际捕获的文件，不能证明文件判断为真。系统会在请求前后重验来源并在旧产物保留后才提交新绑定。',
  'PREVIOUS_MATERIALS='+JSON.stringify({inputSha256:previous.inputSha256,sources:previous.sources.map(s=>({sourceId:s.id,path:s.path,sha256:s.sha256,quotedText:s.text}))}),
  'CURRENT_MATERIALS='+JSON.stringify({inputSha256:current.inputSha256,sources:current.sources.map(s=>({sourceId:s.id,path:s.path,sha256:s.sha256,quotedText:s.text}))}),
  JSON.stringify({version:1,action:'reselect',projectId:project.id,projectRevision:project.revision,type:project.type,title:project.title,stage,previousInputSha256:previous.inputSha256,currentInputSha256:current.inputSha256,reason:'',sources:[]})].join('\n')
}
function validateReselection(value,project,previous,current,expectedStage=require('./projectWrite').stageOf(project)){
 let x=value
 try{if(typeof x==='string')x=JSON.parse(x)}catch{return fail('reselection-json')}
 const fields=['version','action','projectId','projectRevision','type','title','stage','previousInputSha256','currentInputSha256','reason','sources']
 if(!keys(x,fields)||x.version!==1||!project||x.projectId!==project.id||x.projectRevision!==project.revision||x.type!==project.type||x.title!==project.title||!['plan',...STAGES].includes(x.stage)||x.stage!==expectedStage||
  !previous||!current||x.previousInputSha256!==previous.inputSha256||x.currentInputSha256!==current.inputSha256||previous.inputSha256===current.inputSha256||!prose(x.reason))return fail('reselection-binding')
 if(!TYPES.includes(project.type)||!Array.isArray(x.sources)||x.sources.length>(current.sources.length))return fail('reselection-shape')
 if(x.action==='stay-paused')return x.sources.length===0?{ok:true,action:'stay-paused',reason:x.reason}:{ok:false,reason:'project-reselection-shape'}
 if(x.action!=='reselect'||x.sources.length<1)return fail('reselection-choice')
 const available=new Map(current.sources.map(s=>[s.id,s])),previousSet=new Set(previous.sources.map(s=>s.path+'\0'+s.sha256)),seen=new Set(),chosen=[]
 for(const row of x.sources){
  if(!keys(row,['sourceId','quote','reason']))return fail('reselection-source-shape')
  const source=available.get(row.sourceId)
  if(!source||seen.has(row.sourceId)||!quote(source,row.quote)||!prose(row.reason))return fail('reselection-source-evidence')
  seen.add(row.sourceId);chosen.push(row.sourceId)
 }
 const currentSet=new Set(current.sources.filter(s=>seen.has(s.id)).map(s=>s.path+'\0'+s.sha256))
 const same=previousSet.size===currentSet.size&&Array.from(previousSet).every(s=>currentSet.has(s))
 if(same)return fail('reselection-no-change')
 return{ok:true,action:'reselect',reason:x.reason,sources:JSON.parse(JSON.stringify(x.sources)),sourceIds:chosen}
}
module.exports={required,prompt,validate,render,reselectionPrompt,validateReselection}
