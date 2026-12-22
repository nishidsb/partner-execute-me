'use strict'
/**
 * activity — 「她此刻在做什么、做到哪」的唯一权威投影（0.82.0 任务书阶段 2）
 *
 * ── 为什么需要这一层 ────────────────────────────────────────────
 * 之前她的活动状态散在三处，而且互相看不见：
 *   · 小屏幕（stageRunner）的进度只活在 runSession 的局部 ctx 里，一场结束就蒸发；
 *   · 自主活动（autonomy）只有 status().running 这个布尔，外加 journal 里的一行摘要；
 *   · 记事（preoccupation）只读 autonomy，于是「她刚在小屏写了六百字」这件事
 *     在聊天里完全不存在——问她「你在写什么」她只能含糊或编。
 * 结果就是「生活不连续」：她上一秒在小屏写东西，下一秒聊天像换了个人。
 *
 * ── 这一层做什么（只做投影，不做调度）──────────────────────────
 * 字段严格按任务书：activityId / kind / status / reason / progress / nextStep /
 * artifactRef / updatedAt / sourceEventIds，另加 depth 表示「感知到多深」
 * （listed=只看了标题和简介 / skimmed / watched=完整看过 / written=自己写的）。
 * 写入方只有产出事实的人（stageRunner / autonomy），读取方是所有出口
 * （聊天心事、自语、设置页）。**它不调度、不掷骰、不发台词**。
 *
 * ── 状态从事件来 ────────────────────────────────────────────────
 * 每次变更都落两处：`current.json`（投影快照，读快）和 `ledger.jsonl`（事件流）。
 * 快照丢了/坏了，可以把 ledger 重放回去（rebuildFromLedger）——这是「当前状态由
 * 事件及产物更新」的落地方式，而不是凭一个会被写坏的变量。
 *
 * ── 关机不补造 ──────────────────────────────────────────────────
 * reconcile(启动时刻) 把上次进程残留的 running 判成 paused / app-restart，
 * 并记下 offlineMs。关机那段时间她没在做事，模型不能把这段说成一直在写。
 *
 * 所有函数都是「传 dir + now 就能纯跑」的形状，方便单测（见 activity-projection.test.js）。
 */
const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')

/** 投影超过这个时长没有更新，就不该再说成「此刻正干着」（过期表达不补演） */
const STALE_MS = 12 * 3600 * 1000
const LEDGER_MAX_BYTES = 512 * 1024

/** kind 的人话名（出口用；不认识的 kind 原样显示，不要凭空造词） */
const KIND_LABEL = {
  write: '在自己的小本本上写字',
  cook: '做饭（桌宠模拟活动）',
  bili: '刷 B 站热门',
  files: '翻自己的文件夹',
  daze: '发呆/打盹',
  'autonomy-space': '在自己的地盘里做东西',
  'autonomy-free': '自己出去看看东西',
  'autonomy-browse': '去常去的站点逛',
  'autonomy-quiet': '安静地做点自己的事'
}

let wsDirFn = () => ''
// Runtime transition identity for speculative consumers. A paused -> running ->
// paused cycle must remain observable even when its final projection matches.
const sceneGenerations = new Map()
/** 宿主注册工作区目录提供者（切角色时重新注册即可） */
function setWsDir (fn) { if (typeof fn === 'function') wsDirFn = fn }

/** 0.83.0 阶段 3：收尾通知（宿主用来登记「活动完成」表达候选）。只存一个，重复注册覆盖。 */
let finishSink = null
function setFinishSink (fn) { finishSink = typeof fn === 'function' ? fn : null }
/* 宿主负责把已完成活动的旧表达候选一并结算；保持 activity 不直接依赖 expression。 */
let returnCancelSink = null
function setReturnCancelSink (fn) { returnCancelSink = typeof fn === 'function' ? fn : null }

function dirOf (dir) {
  const w = dir || (wsDirFn ? wsDirFn() : '')
  return w ? path.join(w, 'pc', 'activity') : ''
}
function currentFile (dir) { const d = dirOf(dir); return d ? path.join(d, 'current.json') : '' }
function ledgerFile (dir) { const d = dirOf(dir); return d ? path.join(d, 'ledger.jsonl') : '' }
function generationKey (dir) {
  const d = dirOf(dir)
  return d ? (process.platform === 'win32' ? path.resolve(d).toLowerCase() : path.resolve(d)) : ''
}
function generation (dir) { return sceneGenerations.get(generationKey(dir)) || 0 }

function ensureDir (dir) {
  const d = dirOf(dir)
  if (!d) return ''
  try { fs.mkdirSync(d, { recursive: true }) } catch { return '' }
  return d
}

function readJson (f) {
  if (!f) return null
  try { return JSON.parse(fs.readFileSync(f, 'utf8')) } catch { return null }
}

/** 原子写：先写 .tmp 再 rename，避免半截 JSON 被读到 */
function writeJson (f, obj) {
  if (!f) return false
  try {
    const tmp = f + '.tmp'
    fs.writeFileSync(tmp, JSON.stringify(obj, null, 1), 'utf8')
    fs.renameSync(tmp, f)
    return true
  } catch { return false }
}

/** 只把白名单字段写进事件流（调用方传什么怪东西都不落盘） */
/* 0.86.0（第二轮 C2）：事件行必须带**时间与身份**——重建时不用「现在」冒充历史。
   startedAt/updatedAt 以前不在字段表里，重放出来的投影没有开始时间与最近进展时间，
   startedAt 只能退化成 0 或 updatedAt，blockOf 因此说不出「这是什么时候的事」。
   roleId/workspace 是 C3 的身份：在途活动属于哪个角色/工作区，收尾时不许跟着全局当前角色跑。 */
const EVENT_FIELDS = ['deferredWriteId','goal','sessionOutcome','workPlan','workedMs','workAt','returnEvent','completionEvidence','activityId', 'kind', 'status', 'reason', 'progress', 'nextStep', 'artifactRef', 'depth', 'sourceEventIds', 'pauseWhy', 'abandonWhy', 'offlineMs', 'finishedAt', 'startedAt', 'updatedAt', 'roleId', 'workspace', 'subject', 'step']
function appendLedger (dir, op, proj, at) {
  const f = ledgerFile(dir)
  if (!f) return false
  ensureDir(dir)
  const row = { op, at }
  for (const k of EVENT_FIELDS) if (proj[k] !== undefined) row[k] = proj[k]
  try {
    // 轮转：太大就把旧的归档一份（不丢历史，也不让它无限长）
    try {
      if (fs.statSync(f).size > LEDGER_MAX_BYTES) {
        const day = new Date(at).toISOString().slice(0, 10)
        const target = path.join(path.dirname(f), 'ledger.old-' + day)
        const suffix = fs.existsSync(target + '.jsonl') ? '-' + require('node:crypto').randomUUID() : ''
        fs.renameSync(f, target + suffix + '.jsonl')
      }
    } catch { }
    fs.appendFileSync(f, JSON.stringify(row) + '\n', 'utf8')
    return true
  } catch { return false }
}

function idOf (t) {
  return 'act_' + t.toString(36) + '_' + Math.random().toString(36).slice(2, 7)
}

function normProgress (p) {
  const x = p || {}
  return {
    text: String(x.text || '').slice(0, 300),
    at: Number(x.at) || 0
  }
}

function normArtifact (a) {
  if (!a) return null
  const p = typeof a === 'string' ? { path: a } : a
  const out = { path: String(p.path || '') }
  if (p.bytes != null) out.bytes = Number(p.bytes) || 0
  if (p.sha256) out.sha256 = String(p.sha256)
  if (p.root) out.root = String(p.root)
  if (p.mtime != null) out.mtime = Number(p.mtime) || 0
  return out.path ? out : null
}

/** 从调用方给的 opts 里挑出投影字段（其余一律忽略） */
function fieldsOf (o) {
  const x = o || {}
  const out = {}
  if (x.kind != null) out.kind = String(x.kind).slice(0, 40)
  if (x.reason != null) out.reason = String(x.reason).slice(0, 200)
  if (x.progress != null) out.progress = normProgress(x.progress)
  if (x.nextStep != null) out.nextStep = String(x.nextStep).slice(0, 200)
  if (x.artifactRef !== undefined) out.artifactRef = normArtifact(x.artifactRef)
  if (x.depth != null) out.depth = String(x.depth).slice(0, 16)
  if (x.pauseWhy != null) out.pauseWhy = String(x.pauseWhy).slice(0, 40)
  if (x.abandonWhy != null) out.abandonWhy = String(x.abandonWhy).slice(0, 40)
  if (x.sourceEventIds != null) out.sourceEventIds = (Array.isArray(x.sourceEventIds) ? x.sourceEventIds : [x.sourceEventIds]).map((s) => String(s).slice(0, 80)).slice(0, 12)
  if (x.roleId != null) out.roleId = String(x.roleId).slice(0, 80)
  if (x.workspace != null) out.workspace = String(x.workspace).slice(0, 400)
  /* 第三轮主线 A1：她在做的是「哪一件具体的事」。
     subject=具体对象（作品名/主题），step=当前阶段（初稿/重读/改/收尾）。
     以前只有 kind='write'，对话里只能答出「在写字」——对象与阶段都丢了。 */
  if (x.subject != null) out.subject = String(x.subject).slice(0, 120)
  if (x.goal != null) out.goal = x.goal
  if (x.step != null) out.step = String(x.step).slice(0, 80)
  return out
}

function estimateWork({kind,targetChars,rand=Math.random}={}) {
  if(kind==='write'){const explicit=Number.isFinite(Number(targetChars))&&Number(targetChars)>0,n=explicit?Math.round(Number(targetChars)):1000
    return{targetChars:n,explicit,expectedActiveMs:50*60000*n/1000,expectedMs:50*60000*n/1000,minMs:0,maxMs:50*60000*n/1000,source:'user-writing-baseline'}}
  if(kind==='cook'){const ms=30*60000+Math.floor(Math.max(0,Math.min(1,Number(rand())||0))*30*60000);return{minMs:30*60000,maxMs:60*60000,expectedActiveMs:ms,expectedMs:ms,simulated:true,source:'user-cook-window'}}
  const n=({files:10,bili:15,daze:5})[kind]||15;return{minMs:0,maxMs:n*60000,expectedMs:n*60000,source:'activity-work-unit'}
}
function accrue(p,t){if(p.status==='running'&&!p.workPlan?.supervised)p.workedMs=(Number(p.workedMs)||0)+Math.max(0,t-(Number(p.workAt)||p.updatedAt||t));p.workAt=t;return p}
function noteReturn(id,o={}){const p=getById(o.dir,id);if(!p)return null;p.returnEvent={status:o.status||'pending',at:Number(o.now)||Date.now(),traceId:o.traceId||''};save(o.dir,p);appendLedger(o.dir,'return',p,p.returnEvent.at);return p}
function digest(text){return crypto.createHash('sha256').update(text).digest('hex')}
function artifactSnapshot(file,root){
  const abs=path.resolve(file),base=fs.realpathSync(root),real=fs.realpathSync(abs)
  if(!real.startsWith(base+path.sep))throw Error('artifact-outside-space')
  const bytes=fs.readFileSync(real),stat=fs.statSync(real)
  if(!stat.isFile()||!bytes.length)throw Error('empty-artifact')
  return{path:abs,root:path.resolve(root),bytes:bytes.length,mtime:stat.mtimeMs,sha256:digest(bytes)}
}
function artifactValid(a){try{return !!a?.sha256&&artifactSnapshot(a.path,a.root).sha256===a.sha256}catch{return false}}
// A partial/migrated state cannot downgrade a new review contract by losing
// only its plan marker. Genuine legacy work has none of these sidecar fields.
function claimContract(p,extra){
 const plan=p?.workPlan||{},rows=[plan,...(Array.isArray(plan.phases)?plan.phases:[]),plan.pendingPhase,plan.reviewCandidate,extra].filter(row=>row&&typeof row==='object')
 let required=false,valid=true
 for(const row of rows){
  if(['sourceReviewVersion','claimReview','claimRevision','reviewCandidate','legacySourceReviewBlocked','correctionAttempt','claimReviewAttempted'].some(key=>Object.hasOwn(row,key)))required=true
  if(Object.hasOwn(row,'sourceReviewVersion')&&row.sourceReviewVersion!==1)valid=false
  if(Object.hasOwn(row,'claimRevision')&&(!Number.isSafeInteger(row.claimRevision)||row.claimRevision<0))valid=false
 }
 return{required,valid}
}
function noteWritten(id,o={}){
 const p=getById(o.dir,id);if(!p||p.status!=='running'||p.kind!=='write'||p.goal?.type==='project'||!artifactValid(p.artifactRef))return null
 const contract=claimContract(p,o);if(!contract.valid)return null
 const text=String(o.text||''),sha=digest(text),body=fs.readFileSync(p.artifactRef.path,'utf8'),from=body.lastIndexOf(text)
 if(!text||from<0)return null
 const chunks=p.workPlan?.chunks||[];if(chunks.some(c=>c.sha256===sha))return p
 const chars=(text.match(/[\u3400-\u9fff]/g)||[]).length
 p.workPlan={...p.workPlan,chunks:[...chunks,{from,to:from+text.length,sha256:sha,chars}],writtenChars:(Number(p.workPlan?.writtenChars)||0)+chars}
 if(p.workPlan.version===2){p.workPlan.pacingChars=Math.max(p.workPlan.targetChars,p.workPlan.writtenChars);p.workPlan.expectedMs=50*60000*p.workPlan.pacingChars/1000;p.workPlan.expectedPacingMs=p.workPlan.expectedMs}
 if(o.baseSha256&&p.workPlan.version===2&&!p.workPlan.draftBaseSha256)p.workPlan.draftBaseSha256=String(o.baseSha256)
 // 0.98.34: a note's own prose cannot become evidence for its later review.
 // Freeze the original host material with the first saved draft chunk.
 if(p.workPlan.version===2&&!p.workPlan.grounding&&typeof o.groundingEvidence==='string'){
  p.workPlan.grounding={evidence:o.groundingEvidence,sha256:digest(o.groundingEvidence),at:Number(o.now)||Date.now()}
 }
 if(contract.required)p.workPlan.sourceReviewVersion=1
 if(p.workPlan.sourceReviewVersion===1){p.workPlan.claimReview=null;p.workPlan.claimRevision=chunks.length?(p.workPlan.claimRevision??0)+1:0}
 if(p.workPlan.version===2)p.workPlan.nextAt=Math.max((Number(o.now)||Date.now())+p.workPlan.expectedMs*0.6*Math.min(1,chars/p.workPlan.targetChars),Number(o.nextAt)||0)
 save(o.dir,p);const saved=current(o.dir)
 if(!saved||saved.workPlan?.writtenChars!==p.workPlan.writtenChars||saved.workPlan?.chunks?.at(-1)?.sha256!==sha)return null
 appendLedger(o.dir,'written',p,Number(o.now)||Date.now());return saved
}
function noteWork(id,o={}){
 const p=getById(o.dir,id);if(!p||p.status!=='running'||!p.workPlan?.supervised||!artifactValid(p.artifactRef))return null
 const ms=Math.max(0,Math.min(5000,Number(o.ms)||0));if(!ms)return p
 p.workedMs=(Number(p.workedMs)||0)+ms;p.workAt=Number(o.now)||Date.now();p.updatedAt=p.workAt
 p.workPlan.lastCheck={kind:String(o.check||'review').slice(0,40),sha256:p.artifactRef.sha256,at:p.workAt}
 if(o.inspection){
  const i=o.inspection
  p.workPlan.inspection={artifactSha256:p.artifactRef.sha256,segmentSha256:String(i.segmentSha256),from:Number(i.from)||0,to:Number(i.to)||0,cjkChars:Number(i.cjkChars)||0,lineBreaks:Number(i.lineBreaks)||0,punctuationPairs:i.punctuationPairs||{},recipeStages:i.recipeStages||null,fullStructure:i.fullStructure||null,at:p.workAt}
  const previous=p.workPlan.inspectedArtifact===p.artifactRef.sha256?Number(p.workPlan.inspectedUntil)||0:0
  p.workPlan.inspectedUntil=Math.max(previous,Number(i.to)||0);p.workPlan.inspectedArtifact=p.artifactRef.sha256
 }
 // This is an actual supervised checkpoint, never elapsed time between sessions.
 save(o.dir,p);return p
}
function checkpointWork(id,o={}){const p=getById(o.dir,id);if(p)appendLedger(o.dir,'work-checkpoint',p,Number(o.now)||Date.now());return p}
function prepareWork(id,o={}){
 const p=getById(o.dir,id);if(!p||p.workPlan?.version===2||!['write','cook'].includes(p.kind)||p.goal?.type==='project')return p
 // Old estimates never proved active work. Retain their numbers as audit only.
 const old=p.workPlan||{}
 const estimate=estimateWork({kind:p.kind,targetChars:old.targetChars,rand:o.rand})
 p.workPlan={...estimate,version:2,supervised:true,phases:[],expectedActiveMs:0,expectedPacingMs:estimate.expectedMs,legacyWorkedMs:p.workedMs||0,legacyWrittenChars:old.writtenChars||0,
  sampledDurationMs:p.kind==='cook'?estimate.expectedActiveMs:0,simulationMs:0,nextAt:0}
 p.workedMs=0;p.workAt=Number(o.now)||Date.now();p.completionEvidence=null
 if(p.kind==='cook')p.step=''
 save(o.dir,p);appendLedger(o.dir,'adopt-supervised-work',p,p.workAt);return p
}
function phaseOrder(kind){return kind==='cook'?['prepare','cook','complete']:['draft','reread','revise','close']}
function workBody(p){try{return fs.readFileSync(p.artifactRef.path,'utf8')}catch{return null}}
function validChunks(body,chunks){
 if(!Array.isArray(chunks)||!chunks.length)return false
 let last=-1
 for(const c of chunks){if(!c||typeof c!=='object'||!Number.isInteger(c.from)||!Number.isInteger(c.to)||c.from<0||c.to<=c.from||c.to>body.length||c.from<last||digest(body.slice(c.from,c.to))!==c.sha256||c.chars!==(body.slice(c.from,c.to).match(/[\u3400-\u9fff]/g)||[]).length)return false;last=c.to}
 return true
}
function outsideDigest(body,chunks){let from=0,out='';for(const c of chunks){out+=body.slice(from,c.from);from=c.to}return digest(out+body.slice(from))}
// A review establishes coverage and cited-source compatibility for one exact
// document revision. It never certifies the prose as author-world history.
function checkedClaimReview(p,{body=workBody(p),chunks=p.workPlan?.chunks,receipt=p.workPlan?.claimReview,revision=p.workPlan?.claimRevision??0}={}){
 try{
  const grounding=p.workPlan?.grounding
  if(!grounding||typeof grounding.evidence!=='string'||digest(grounding.evidence)!==grounding.sha256)return null
  const provenance=require('./writingProvenance'),sources=provenance.read(grounding.evidence,{roleId:p.roleId,workspace:p.workspace})
  if(!sources.ok&&sources.reason!=='legacy-untyped-evidence')return null
  const bundle=sources.ok?sources.bundle:provenance.legacyBundle(grounding.evidence,{roleId:p.roleId,workspace:p.workspace,capturedAt:Number(grounding.at)||0})
  const unit=require('./workfile').scopedBody(body,chunks);if(unit===null)return null
  const review=require('./writingClaimReview'),context=review.createContext({body:unit,sourceBundle:bundle,roleId:p.roleId,workspace:p.workspace,activityId:p.activityId,revision})
  return review.validateAggregateReceipt(receipt,context)
 }catch{return null}
}
// Receipts are checkpoints only. Revalidate every window on resume, and
// require the ordinary aggregate receipt before any phase or file is committed.
function checkpointReview (id, {dir, now, receipts, revision, correction}) {
  const p = getById(dir, id), plan = p?.workPlan
  if (p?.status !== 'running' || p.kind !== 'write' || p.goal?.type === 'project' || plan?.version !== 2 ||
      !artifactValid(p.artifactRef) || !Array.isArray(receipts) || !receipts.length) return null
  if (correction && (plan.correctionAttempt?.status !== 'started' || plan.correctionAttempt.claimRevision !== revision ||
      typeof correction !== 'string' || correction.length > 12000)) return null
  const progress = { revision, artifact: p.artifactRef.sha256, receipts,
    ...(correction && {correction, correctionSha256: digest(correction)}) }
  if (Buffer.byteLength(JSON.stringify(progress)) > 256 * 1024) return null
  p.workPlan.claimProgress = progress
  if (!save(dir,p)) return null
  const saved = current(dir)
  if (saved?.activityId !== id || JSON.stringify(saved.workPlan?.claimProgress) !== JSON.stringify(progress)) return null
  appendLedger(dir, 'review-checkpoint', saved, now)
  return saved
}
// Adopt a source review for unchanged legacy inflight work without replaying a
// completed editorial phase or rewriting its original source snapshot.
function noteClaimReview(id,o={}){
 const p=getById(o.dir,id),revision=o.claimRevision??0
 if(!p||p.status!=='running'||p.kind!=='write'||p.goal?.type==='project'||p.workPlan?.version!==2||!artifactValid(p.artifactRef)||revision!==(p.workPlan.claimRevision??0))return null
 if(!claimContract(p,o).valid)return null
 const reviewed=checkedClaimReview(p,{receipt:o.claimReview,revision})
 if(!reviewed?.formatValid||!reviewed.coverageKnown)return null
 const phases=p.workPlan.phases||[],last=phases.at(-1)
 if(!last||last.outputSha256!==p.artifactRef.sha256)return null
 const sidecar={sourceReviewVersion:1,claimReview:o.claimReview,claimRevision:revision}
 p.workPlan={...p.workPlan,claimProgress:null,...sidecar,legacySourceReviewBlocked:!reviewed.ok,phases:phases.map((row,index)=>index===phases.length-1?{...row,...sidecar}:row)}
 if(!save(o.dir,p))return null
 const saved=current(o.dir)
 if(saved?.workPlan?.claimReview?.receiptSha256!==o.claimReview.receiptSha256)return null
 appendLedger(o.dir,'source-review',saved,Number(o.now)||Date.now());return saved
}
// Retain a corrective draft whose fresh review failed. It is an editable work
// candidate, never a permission to replace the committed artifact or regenerate.
function noteReviewCandidate(id,o={}){
 const p=getById(o.dir,id),body=p&&workBody(p),next=String(o.next||''),chunks=o.chunks,revision=o.claimRevision
 if(!p||p.status!=='running'||p.kind!=='write'||p.goal?.type==='project'||p.workPlan?.version!==2||p.workPlan.pendingPhase||!artifactValid(p.artifactRef))return null
 if(!claimContract(p,o).valid)return null
 const previous=p.workPlan.phases?.at(-1)
 if(!previous||previous.phase!=='reread'||digest(body)!==previous.outputSha256||next===body||!next||Buffer.byteLength(next)>400*1024||!validChunks(next,chunks)||outsideDigest(next,chunks)!==previous.outsideSha256||revision!==(p.workPlan.claimRevision??0)+1)return null
 if(o.claimReview){const reviewed=checkedClaimReview(p,{body:next,chunks,receipt:o.claimReview,revision});if(!reviewed?.formatValid||!reviewed.coverageKnown)return null}
 const prior=p.workPlan.reviewCandidate
 if(prior)return prior.afterSha256===digest(next)&&prior.claimRevision===revision?p:null
 p.workPlan.reviewCandidate={status:'needs-review',beforeSha256:digest(body),afterSha256:digest(next),next,chunks,claimRevision:revision,claimReview:o.claimReview||null,sourceReviewVersion:1,reason:String(o.reason||'source-review-unresolved').slice(0,2000),at:Number(o.now)||Date.now()}
 if(!save(o.dir,p))return null
 const saved=current(o.dir)
 if(saved?.workPlan?.reviewCandidate?.afterSha256!==digest(next))return null
 appendLedger(o.dir,'review-candidate',saved,Number(o.now)||Date.now());return saved
}
// Reserve the one corrective generation before calling the provider. A crash,
// malformed replacement or no-op output cannot quietly start another attempt.
function noteCorrectionAttempt(id,o={}){
 const p=getById(o.dir,id),body=p&&workBody(p),previous=p?.workPlan?.phases?.at(-1)
 if(!p||p.status!=='running'||p.kind!=='write'||p.goal?.type==='project'||p.workPlan?.version!==2||!artifactValid(p.artifactRef)||!previous||previous.phase!=='reread'||previous.noIssues!==false||digest(body)!==previous.outputSha256||!claimContract(p).valid||p.workPlan.pendingPhase||p.workPlan.reviewCandidate)return null
 if(!['started','invalid-output'].includes(o.status))return null
 const prior=p.workPlan.correctionAttempt,revision=(p.workPlan.claimRevision??0)+1
 if(o.status==='started'&&prior)return null
 if(o.status==='invalid-output'&&(!prior||prior.status!=='started'||prior.beforeSha256!==digest(body)||prior.claimRevision!==revision))return null
 p.workPlan.correctionAttempt={...(prior||{}),status:o.status,beforeSha256:digest(body),claimRevision:revision,
  reason:String(o.reason||o.status).slice(0,2000),...(o.raw!==undefined?{raw:String(o.raw).slice(0,12000)}:{}),at:Number(o.now)||Date.now()}
 if(!save(o.dir,p))return null
 const saved=current(o.dir),attempt=saved?.workPlan?.correctionAttempt
 if(attempt?.status!==o.status||attempt.beforeSha256!==digest(body)||attempt.claimRevision!==revision)return null
 appendLedger(o.dir,'correction-attempt',saved,Number(o.now)||Date.now());return saved
}
// A pre-contract pending revision is already an exact persisted candidate.
// Review those bytes once, including the after-rename recovery case, instead of
// generating a replacement or treating its old editorial verdict as coverage.
function attachPendingClaimReview(id,o={}){
 const p=getById(o.dir,id),pending=p?.workPlan?.pendingPhase,contract=claimContract(p),revision=(p?.workPlan?.claimRevision??0)+1
 if(!p||p.status!=='running'||p.kind!=='write'||p.goal?.type==='project'||p.workPlan?.version!==2||!pending||pending.phase!=='revise'||!contract.valid||contract.required||o.sourceReviewVersion!==1||o.claimRevision!==revision)return null
 const previous=p.workPlan.phases?.at(-1),actual=workBody(p),next=pending.next,chunks=pending.chunks
 if(!previous||previous.phase!=='reread'||typeof next!=='string'||!next||Buffer.byteLength(next)>400*1024||actual===null||pending.beforeSha256!==previous.outputSha256||pending.afterSha256!==digest(next)||![pending.beforeSha256,pending.afterSha256].includes(digest(actual))||!validChunks(next,chunks)||outsideDigest(next,chunks)!==previous.outsideSha256)return null
 const reviewed=o.claimReview?checkedClaimReview(p,{body:next,chunks,receipt:o.claimReview,revision}):null
 if(o.claimReview&&(!reviewed?.formatValid||!reviewed.coverageKnown))return null
 if(!o.claimReview&&!String(o.reviewFailure||'').trim())return null
 const sidecar={sourceReviewVersion:1,claimRevision:revision,claimReview:o.claimReview||null,claimReviewAttempted:true,
  ...(reviewed?.ok?{}:{status:'needs-review',reviewFailure:String(o.reviewFailure||reviewed?.reason||'source-review-unresolved').slice(0,2000)})}
 p.workPlan={...p.workPlan,claimProgress:null,sourceReviewVersion:1,claimRevision:revision-1,pendingPhase:{...pending,...sidecar}}
 if(!save(o.dir,p))return null
 const saved=current(o.dir),restored=saved?.workPlan?.pendingPhase
 if(restored?.afterSha256!==pending.afterSha256||restored.next!==next||restored.claimReviewAttempted!==true||restored.claimRevision!==revision||restored.claimReview?.receiptSha256!==o.claimReview?.receiptSha256)return null
 appendLedger(o.dir,'pending-source-review',saved,Number(o.now)||Date.now());return saved
}
// Persist the exact validated candidate before replacing notebook bytes. On
// restart either the old or new SHA can be reconciled without another model call.
function stageRevision(id,o={}){
 const p=getById(o.dir,id),body=p&&workBody(p),phases=p?.workPlan?.phases||[]
 if(!p||p.status!=='running'||p.kind!=='write'||p.workPlan?.version!==2||phases.at(-1)?.phase!=='reread'||p.workPlan.pendingPhase||p.workPlan.reviewCandidate||p.workPlan.legacySourceReviewBlocked||!artifactValid(p.artifactRef))return null
 const next=String(o.next||''),chunks=o.chunks
 if(digest(body)!==phases.at(-1).outputSha256||next===body||Buffer.byteLength(next)>400*1024||!validChunks(next,chunks)||outsideDigest(next,chunks)!==phases.at(-1).outsideSha256)return null
 const at=Number(o.now)||Date.now()
 if(at<p.workPlan.nextAt||!String(o.reason||'').trim())return null
 const contract=claimContract(p,o);if(!contract.valid)return null
 const sourceReviewVersion=contract.required?1:0
 if(sourceReviewVersion===1&&(o.claimRevision!==(p.workPlan.claimRevision??0)+1||!checkedClaimReview(p,{body:next,chunks,receipt:o.claimReview,revision:o.claimRevision})?.ok))return null
 delete p.workPlan.claimProgress
 p.workPlan.pendingPhase={phase:'revise',beforeSha256:digest(body),afterSha256:digest(next),next,chunks,reason:String(o.reason).slice(0,2000),at,modelWaitMs:Math.max(0,Number(o.modelWaitMs)||0),activeMs:Math.max(0,Number(o.activeMs)||0),
  ...(sourceReviewVersion===1?{sourceReviewVersion,claimReview:o.claimReview,claimRevision:o.claimRevision}:{})}
 if(!save(o.dir,p))return null
 const saved=current(o.dir)
 return saved?.workPlan?.pendingPhase?.afterSha256===digest(next)&&(!sourceReviewVersion||saved.workPlan.pendingPhase.claimReview?.receiptSha256===o.claimReview.receiptSha256)?saved:null
}
function notePhase(id,o={}){
 const p=getById(o.dir,id);if(!p||p.status!=='running'||!p.workPlan?.supervised||p.workPlan.version!==2||!artifactValid(p.artifactRef))return null
 const order=phaseOrder(p.kind),phases=Array.isArray(p.workPlan.phases)?p.workPlan.phases:[],phase=String(o.phase||'')
 if(phase!==order[phases.length]||phases.some(x=>x.phase===phase))return null
 const body=workBody(p);if(body===null)return null
 const outputSha=digest(body),inputSha=String(o.inputSha256||''),previous=phases.at(-1)
 const expectedInput=previous?previous.outputSha256:(phase==='draft'?String(p.workPlan.draftBaseSha256||''):digest(''))
 if(!inputSha||inputSha!==expectedInput||String(o.outputSha256||'')!==outputSha)return null
 const chunks=o.chunks||p.workPlan.chunks||[]
 if(p.kind==='write'&&!validChunks(body,chunks))return null
 if(p.kind==='write'&&phase==='draft'&&(!chunks.length||chunks.reduce((n,c)=>n+(Number(c.chars)||0),0)<p.workPlan.targetChars))return null
 if(p.kind==='write'&&previous&&outsideDigest(body,chunks)!==previous.outsideSha256)return null
 const finding=String(o.finding||'').trim(),reason=String(o.reason||'').trim()
 if(p.kind==='write'&&phase==='reread'){
  if(inputSha!==outputSha)return null
  if(!reason)return null
  if(o.noIssues!==true&&(!finding||!chunks.some(c=>body.slice(c.from,c.to).includes(finding))))return null
  if(o.noIssues===true&&finding)return null
 }
 if(p.kind==='write'&&phase==='revise'){
  const reread=phases.find(x=>x.phase==='reread');if(!reread||!reason)return null
  if(reread.noIssues&&o.changed===true)return null
  if(!reread.noIssues&&o.changed!==true)return null
  if(o.changed===true&&inputSha===outputSha)return null
  if(o.changed===false&&inputSha!==outputSha)return null
 }
 if(phase==='close'){
  const needed=p.kind==='write'?['draft','reread','revise']:['prepare','cook']
  if(!needed.every(s=>phases.some(x=>x.phase===s))||!Array.isArray(o.checks)||!o.checks.length||o.checks.some(x=>!String(x||'').trim()))return null
  if(inputSha!==outputSha)return null
 }
 const contract=p.kind==='write'?claimContract(p,o):{required:false,valid:true};if(!contract.valid)return null
 const sourceReviewVersion=contract.required?1:0
 const claimRevision=o.claimRevision??p.workPlan.claimRevision??0,claimReview=o.claimReview??p.workPlan.claimReview
 if(sourceReviewVersion===1&&phase!=='draft'){
  const reviewed=checkedClaimReview(p,{body,chunks,receipt:claimReview,revision:claimRevision})
  if(!reviewed?.formatValid||!reviewed.coverageKnown)return null
  if(phase==='reread'&&((o.noIssues===true)!==reviewed.ok))return null
  if(phase!=='reread'&&!reviewed.ok)return null
  const expectedRevision=(p.workPlan.claimRevision??0)+(phase==='revise'&&o.changed===true?1:0)
  if(claimRevision!==expectedRevision)return null
 }
 const at=Number(o.now)||Date.now(),delay=p.kind==='cook'?p.workPlan.sampledDurationMs/3:phase==='draft'?0:p.workPlan.expectedMs*({reread:0.2,revise:0.15,close:0.05}[phase]||0)
 const nextAt=Math.max(at+delay,Number(o.nextAt)||at,phase==='draft'?Number(p.workPlan.nextAt)||0:0),activeMs=Math.max(0,Math.min(300000,Number(o.activeMs)||0))
 if(phase!=='draft'&&at<Number(p.workPlan.nextAt||0))return null
 const row={phase,inputSha256:inputSha,outputSha256:outputSha,at,activeMs,modelWaitMs:Math.max(0,Math.min(3600000,Number(o.modelWaitMs)||0)),nextAt,
  finding,noIssues:o.noIssues===true,reason,changed:o.changed===true,sourceSha256:String(o.sourceSha256||''),outsideSha256:p.kind==='write'?outsideDigest(body,chunks):'',checks:Array.isArray(o.checks)?o.checks.map(x=>String(x).slice(0,160)).slice(0,12):[],chunks:p.kind==='write'?chunks.map(c=>({from:c.from,to:c.to,sha256:c.sha256,chars:Number(c.chars)||0})):[],
  ...(sourceReviewVersion===1&&phase!=='draft'?{sourceReviewVersion,claimReview,claimRevision}:{})}
 const next={...p,nextStep:({draft:'稍后重读本次手记',reread:'依据重读结果修改或保留原稿',revise:'检查这篇手记并收尾',close:'稍后回来分享这篇手记',prepare:'按模拟食谱继续下一阶段',cook:'核对模拟做饭的收尾',complete:'稍后回来聊聊模拟活动'})[phase]||'',workPlan:{...p.workPlan,claimProgress:null,pendingPhase:null,phases:[...phases,row],chunks:row.chunks.length?row.chunks:p.workPlan.chunks,nextAt,
  simulationMs:p.kind==='cook'?Math.min(p.workPlan.sampledDurationMs||0,(phases.length+1)*(p.workPlan.sampledDurationMs||0)/3):0,
  ...(sourceReviewVersion===1?{sourceReviewVersion,...(phase!=='draft'?{claimReview,claimRevision}:{})}:{})},workedMs:p.kind==='cook'?0:(Number(p.workedMs)||0)+activeMs,workAt:at,updatedAt:at,step:phase}
 if(phase==='complete'||phase==='close')next.workPlan.finishAfterAt=nextAt
 save(o.dir,next);const readback=current(o.dir)
 if(!readback||readback.workPlan?.phases?.at(-1)?.outputSha256!==outputSha||readback.workPlan?.phases?.at(-1)?.phase!==phase)return null
 if(sourceReviewVersion===1&&phase!=='draft'&&readback.workPlan.claimReview?.receiptSha256!==claimReview.receiptSha256)return null
 appendLedger(o.dir,'work-phase',next,at);return readback
}
function readyPhase(p,now=Date.now()){
 if(!p?.workPlan||p.workPlan.version!==2)return false
 return Number(now)>=Number(p.workPlan.nextAt||0)
}
function completeEvidence(p,at){
 if(p?.goal?.type==='project')return false // only the project authority can certify a close
 if(!artifactValid(p?.artifactRef)||!p.workPlan?.supervised||p.workPlan.version!==2)return false
 const phases=p.workPlan.phases||[],order=phaseOrder(p.kind),body=workBody(p)
 if(!body||phases.length!==order.length||phases.some((x,i)=>x.phase!==order[i]||!x.inputSha256||!x.outputSha256))return false
 if(phases.some((x,i)=>i>0&&x.inputSha256!==phases[i-1].outputSha256)||phases.at(-1).outputSha256!==digest(body))return false
 if(!p.workPlan.finishAfterAt||Number(at??(p.status==='done'?p.finishedAt:p.updatedAt))<p.workPlan.finishAfterAt)return false
 if(p.kind==='write'){
  const contract=claimContract(p);if(!contract.valid)return false
  const chunks=phases.at(-1).chunks||[]
  if(!validChunks(body,chunks)||chunks.reduce((n,c)=>n+c.chars,0)<Math.ceil(p.workPlan.targetChars/2)||phases.some(x=>x.outsideSha256!==outsideDigest(body,chunks)))return false
  const reread=phases.find(x=>x.phase==='reread'),revise=phases.find(x=>x.phase==='revise'),close=phases.at(-1)
  if(contract.required&&(p.workPlan.reviewCandidate||p.workPlan.legacySourceReviewBlocked||close.sourceReviewVersion!==1||close.claimRevision!==p.workPlan.claimRevision||close.claimReview?.receiptSha256!==p.workPlan.claimReview?.receiptSha256||!checkedClaimReview(p,{body,chunks})?.ok))return false
  return !!reread?.reason&&!!revise?.reason&&!!close.checks?.length&&((reread.noIssues&&revise.changed===false)||(!reread.noIssues&&revise.changed===true))
 }
 if(p.kind==='cook'){
  return p.workPlan.sampledDurationMs>=30*60000&&p.workPlan.sampledDurationMs<=60*60000&&phases.every(x=>x.sourceSha256&&x.sourceSha256===phases[0].sourceSha256&&x.checks?.length&&x.reason)&&['prepare','cook','complete'].every(k=>body.includes('## '+k+'（桌宠模拟）'))&&p.step==='complete'&&!!p.workPlan.finishAfterAt
 }
 return false
}
function baseProj (t) {
  return {
    activityId: idOf(t),
    kind: '',
    status: 'running',
    reason: '',
    progress: { text: '', at: t },
    nextStep: '',
    artifactRef: null,
    depth: '',
    workedMs:0,workAt:t,workPlan:null,returnEvent:{status:'none'},completionEvidence:null,
    /* 0.86.0 C3：这场活动属于哪个角色/工作区。开始时固定，之后所有读写都用它，
       切角色不会把在途结果写到新角色那边。 */
    roleId: '',
    workspace: '',
    subject: '',
    step: '',
    updatedAt: t,
    startedAt: t,
    finishedAt: 0,
    pauseWhy: '',
    abandonWhy: '',
    offlineMs: 0,
    sourceEventIds: []
  }
}

function save (dir, proj) {
  const f = currentFile(dir)
  if (!f) return proj
  ensureDir(dir)
  const previous = readJson(f)
  if(!writeJson(f, proj))return null
  if (previous?.activityId !== proj.activityId || previous?.status !== proj.status) {
    const key = generationKey(dir)
    sceneGenerations.set(key, (sceneGenerations.get(key) || 0) + 1)
  }
  return proj
}

/**
 * 开一个新活动。同一个 kind 上一个还没收尾的先按 done 收掉
 * （她不可能同时写两份东西；宁可少一份历史，也不要两份 running 打架）。
 * @returns {object} 新投影
 */
function begin (opts) {
  const o = opts || {}
  const t = Number(typeof o.now === 'function' ? o.now() : o.now) || Date.now()
  const prev = current(o.dir)
  if(prev?.status==='done'&&prev.returnEvent?.status==='pending'){
    noteReturn(prev.activityId,{dir:o.dir,status:'cancelled',now:t})
    try { if (returnCancelSink) returnCancelSink(prev,{dir:o.dir,now:t,why:'activity-replaced'}) } catch { }
  }
  if (prev && prev.status === 'running') {
    finish(prev.activityId, { status: 'abandoned', why:'replaced', text: prev.progress && prev.progress.text, dir: o.dir, now: () => t, silent: true })
  }
  const p = Object.assign(baseProj(t), fieldsOf(o))
  if (!p.kind) p.kind = 'unknown'
  /* 0.86.0 C3：工作区默认就是这场活动的目录（写进投影，收尾时不再读全局当前工作区）。
     注意存的是**传进来的工作区根**，不是内部数据目录（dirOf 会再拼 pc/activity）。 */
  if (!p.workspace) {
    try { p.workspace = String(o.dir ? o.dir : dirOf(o.dir) || '').slice(0, 400) } catch { }
  }
  p.goal=o.goal||{type:p.kind==='write'?'work-unit':p.kind==='cook'?'simulation':'activity'}
 const estimate=estimateWork({kind:p.kind,targetChars:o.targetChars,rand:o.rand})
 p.workPlan={...estimate,supervised:o.supervised===true,...(o.supervised===true&&p.goal?.type!=='project'?{version:2,phases:[],expectedActiveMs:0,expectedPacingMs:estimate.expectedMs,nextAt:0,simulationMs:0,sampledDurationMs:p.kind==='cook'?estimate.expectedActiveMs:0}:{})}
  if (o.deferWrite && p.kind !== 'write' && prev?.roleId === p.roleId && prev.workspace === p.workspace) {
    const id = prev.kind === 'write' && prev.status === 'paused' ? prev.activityId : prev.deferredWriteId
    if (id) p.deferredWriteId = id
  }
  p.status = 'running'
  p.progress = p.progress && p.progress.text ? p.progress : { text: String(o.initialText || '').slice(0, 300), at: t }
  p.sourceEventIds = p.sourceEventIds || []
  if(!save(o.dir, p))return null
  appendLedger(o.dir, 'begin', p, t)
  return p
}

function getById (dir, id) {
  const cur = current(dir)
  if (!cur) return null
  if (!id || cur.activityId === id) return cur
  return null   // 只保留「当前」这一条：历史的活在 ledger 里
}

/** 进展更新：同一个活动续写（不新开 id） */
function step (id, opts) {
  const o = opts || {}
  const t = Number(typeof o.now === 'function' ? o.now() : o.now) || Date.now()
  const cur = getById(o.dir, id)
  if (!cur) return null
  const f = fieldsOf(o)
  if(cur.status!=="running")return cur
  const next = accrue(Object.assign({}, cur),t)
  // 两种传法都收：嵌套 progress:{text} 或平铺 text（调用点写起来更顺手）
  if (o.text != null) next.progress = { text: String(o.text).slice(0, 300), at: t }
  else if (f.progress) next.progress = Object.assign({}, f.progress, { at: t })
  if (f.nextStep != null) next.nextStep = f.nextStep
  if (f.artifactRef !== undefined) next.artifactRef = f.artifactRef
  if (f.depth != null) next.depth = f.depth
  if(f.step!=null)next.step=f.step
  if(o.completionEvidence)next.completionEvidence={...o.completionEvidence,at:t}
  if (f.sourceEventIds) {
    const seen = new Set(next.sourceEventIds || [])
    for (const s of f.sourceEventIds) seen.add(s)
    next.sourceEventIds = [...seen].slice(-12)
  }
  next.updatedAt = t
  if(!save(o.dir, next))return null
  appendLedger(o.dir, 'step', next, t)
  return next
}

function materialKey (source) {
  return JSON.stringify([source.space, source.relative, source.sha256])
}

function withdrawnMaterial (row) {
  return row.status === 'abandoned' && row.abandonWhy === 'user-changed-mind'
}

// A pause or reconcile event can carry stale current.json after the journal
// succeeded but its projection did not. Compare facts before event times.
function strongerMaterialRow (a, b) {
  if (!a) return b
  const rank = r => r.goal.outcome?.status === 'read' ? 3 : withdrawnMaterial(r) ? 2 : r.goal.outcome?.status === 'blocked' ? 1 : 0
  const left = a.goal.outcome || {}, right = b.goal.outcome || {}
  const order = rank(b) - rank(a) || (Number(right.attempts) || 0) - (Number(left.attempts) || 0) ||
    (Number(right.retryAt) || 0) - (Number(left.retryAt) || 0) || Number(b.at) - Number(a.at)
  return order > 0 ? b : a
}

// A durable receipt survives a failed projection without granting a new try.
function recoverMaterialGoal (dir, cur, t) {
  const goal = cur.goal
  if (!goal.source) return null
  const history = materialHistory({ dir })
  if (history.coveredSince && !(goal.source.mtime > history.coveredSince)) return null
  const key = materialKey(goal.source)
  const saved = history.rows.find(row => materialKey(row.goal.source) === key)
  const best = saved ? strongerMaterialRow(cur, saved) : cur
  const outcome = best.goal.outcome || {}
  if (withdrawnMaterial(best) || outcome.status === 'read' || outcome.attempts >= 2 || t < outcome.retryAt) return null
  return { ...goal, outcome }
}

/** Result of the one material intent, kept in the existing activity owner and
 * ledger. A late callback cannot revive paused/replaced/withdrawn work. */
function noteMaterialResult (id, opts = {}) {
  const cur = getById(opts.dir, id), goal = cur?.goal
  if (!id || !cur || cur.status !== 'running' || cur.kind !== 'files' || goal?.type !== 'material-reading' || goal.version !== 1 ||
    goal.expected !== 'read-source-excerpt' || !/^[a-f0-9]{64}$/.test(goal.source?.sha256 || '') ||
    goal.source.sha256 !== opts.sourceSha256 || !['read', 'blocked'].includes(opts.status)) return null
  if (opts.status === 'read' && (!Number.isSafeInteger(opts.readChars) || opts.readChars < 1 || opts.readChars > 600)) return null
  const t = Number(opts.now) || Date.now()
  if (goal.outcome?.status === 'read') return opts.status === 'read' && goal.outcome.readChars === opts.readChars ? cur : null
  const previous = recoverMaterialGoal(opts.dir, cur, t)?.outcome
  if (!previous) return null
  const attempts = Math.min(2, Math.max(0, Number(previous.attempts) || 0) + (opts.status === 'blocked' ? 1 : 0))
  const outcome = { status: opts.status, at: t, attempts,
    ...(opts.status === 'read' ? { readChars: opts.readChars, sourceSha256: opts.sourceSha256 }
      : { reason: String(opts.reason || 'source-unavailable').slice(0, 80), retryAt: t + 20 * 60 * 1000 }) }
  const next = { ...cur, goal: { ...goal, outcome }, updatedAt: t }
  // This new decision contract depends on durable source results. Journal the
  // factual read before advancing the replaceable current projection. If the
  // projection then fails, materialHistory still sees the original read fact;
  // no completion is reported and no second result store is introduced.
  if (!appendLedger(opts.dir, 'material-result', next, t)) return null
  if (!save(opts.dir, next)) return null
  return next
}

function pause (id, opts) {
  const o = opts || {}
  const t = Number(typeof o.now === 'function' ? o.now() : o.now) || Date.now()
  const cur = getById(o.dir, id)
  if (!cur) return null
  if(cur.status!=='running')return cur
  const next = Object.assign(accrue({...cur},t), { status: 'paused', pauseWhy: String(o.why || 'paused').slice(0, 40), updatedAt: t })
  if (o.text) next.progress = { text: String(o.text).slice(0, 300), at: t }
  if (o.nextStep) next.nextStep = String(o.nextStep).slice(0, 200)
  if(!save(o.dir, next))return null
  appendLedger(o.dir, 'pause', next, t)
  return next
}

// Resolve an explicit pointer across bounded rotations. Reject damaged or
// ambiguous history rather than taking an older version of a withdrawn draft.
function archivedWrite (dir, id) {
  const folder = dirOf(dir)
  if (!folder) return null
  try {
    const files = fs.readdirSync(folder).filter(name => name === 'ledger.jsonl' || /^ledger\.old-.*\.jsonl$/.test(name))
      .map(name => ({ name, stat: fs.lstatSync(path.join(folder, name)) }))
      .sort((a,b) => (b.name === 'ledger.jsonl') - (a.name === 'ledger.jsonl') || b.stat.mtimeMs - a.stat.mtimeMs)
    let remaining = 4 * 1024 * 1024
    for (const { name, stat } of files.slice(0,4)) {
      if (!stat.isFile() || stat.size > remaining) return null
      remaining -= stat.size
      const lines = fs.readFileSync(path.join(folder, name), 'utf8').split('\n')
      for (let i = lines.length - 1; i >= 0; i--) {
        if (!lines[i].trim()) continue
        const row = JSON.parse(lines[i])
        if (row.activityId === id) return row
      }
    }
  } catch {}
  return null
}

// A lightweight scene may temporarily own current.json. Only its explicit
// pointer can resume the last paused write, never a scan for arbitrary drafts.
function deferredWrite (dir, roleId, restore = false, now = Date.now()) {
  const owner = current(dir)
  if (!owner?.deferredWriteId || owner.workspace !== dir || owner.roleId !== roleId || owner.status === 'running') return null
  const row = archivedWrite(dir, owner.deferredWriteId)
  if (row?.kind !== 'write' || row.status !== 'paused' || row.workspace !== dir || row.roleId !== roleId) return null
  const projection = Object.fromEntries(EVENT_FIELDS.filter(k => k in row).map(k => [k, row[k]]))
  if (!restore) return projection
  if (owner.status === 'done' && owner.returnEvent?.status === 'pending') {
    if (!noteReturn(owner.activityId, { dir, status: 'cancelled', now })) return null
    try { returnCancelSink?.(owner, { dir, now, why: 'activity-replaced' }) } catch {}
  }
  if (!save(dir, projection)) return null
  appendLedger(dir, 'restore', projection, now)
  return projection
}

function resume (id, opts) {
  const o = opts || {}
  const t = Number(typeof o.now === 'function' ? o.now() : o.now) || Date.now()
  const cur = getById(o.dir, id)
  if (!cur) return null
  if(cur.status!=='paused')return cur
  if (cur.goal?.type === 'material-reading') {
    const recovered = recoverMaterialGoal(o.dir, cur, t)
    if (!recovered) return null
    cur.goal = recovered
  }
  const next = Object.assign({}, cur, { status: 'running', workAt:t,pauseWhy: '', updatedAt: t })
  if(!save(o.dir, next))return null
  appendLedger(o.dir, 'resume', next, t)
  return next
}

/**
 * 收尾。status: done（做完了）/ abandoned（主动放弃）/ paused（被打断，留着待续）
 * 「放弃」也要留记录：她可以不要这件事了，但不能假装没做过。
 *
 * 0.83.0 阶段 3：done 会通知宿主注册的 sink（index.js 把它登记成「活动完成」表达候选）。
 * 本模块仍然不认识 expression——依赖方向是宿主 → activity，不是 activity → 表达层。
 * begin() 里「把上一个同 kind 的收掉」传 silent，不算一次值得说的完成。
 */
function finish (id, opts) {
  const o = opts || {}
  const t = Number(typeof o.now === 'function' ? o.now() : o.now) || Date.now()
  const cur = getById(o.dir, id)
  if (!cur) return null
  if(['done','abandoned'].includes(cur.status))return cur
  let status = ['done', 'abandoned', 'paused'].includes(o.status) ? o.status : 'done'
  if (status === 'done' && cur.goal?.type === 'material-reading' &&
    (cur.kind !== 'files' || !/^[a-f0-9]{64}$/.test(cur.goal.source?.sha256 || '') ||
      cur.goal.version !== 1 || cur.goal.expected !== 'read-source-excerpt' ||
      cur.goal.outcome?.status !== 'read' || cur.goal.outcome.sourceSha256 !== cur.goal.source?.sha256 ||
      !Number.isSafeInteger(cur.goal.outcome.readChars) || !(cur.goal.outcome.readChars > 0 && cur.goal.outcome.readChars <= 600))) return null
  // 0.98.9: a project session ending is progress, not goal completion.
  const projectSession = status==='done' && cur.goal?.type==='project' && !require('./projects').validCompletion(cur,o.completionEvidence)
  if(status==='done'&&cur.workPlan?.supervised&&['write','cook'].includes(cur.kind)&&cur.goal?.type!=='project'&&!completeEvidence(cur,t))status='paused'
  const next = Object.assign(accrue({...cur},t), {
    status,
    nextStep:status==='done'?'':cur.nextStep,
    returnEvent:status==='done'?{status:'pending',at:t}:{status:'cancelled',at:t},
    finishedAt: t,
    updatedAt: t,
    pauseWhy: status === 'paused' ? String(o.why || 'interrupted').slice(0, 40) : '',
    abandonWhy: status === 'abandoned' ? String(o.why || 'given-up').slice(0, 40) : ''
  })
  if(!next.workPlan?.supervised)next.workedMs=Math.max(0,next.workedMs-Math.max(0,Number(o.waitMs)||0))
  next.sessionOutcome=(status==='done'&&!projectSession)?'goal-complete':'session-progress'
  if(o.completionEvidence)next.completionEvidence={...o.completionEvidence,at:t}
  if(status==='paused')next.returnEvent={status:'none',at:t}
  if (o.text) {
    // 收尾叙述不冲掉已经记下的精确进度（「在《手记》里写了…」比「写了 26 个字」有用），
    // 两者拼起来：先具体进展，再这场怎么收的
    const prev = (cur.progress && String(cur.progress.text || '').trim()) || ''
    const add = String(o.text).trim().slice(0, 160)
    next.progress = { text: (status==='done'&&add ? add+(prev&&!prev.includes(add)?'；'+prev:'') : prev&&add&&!prev.includes(add)?prev+'；'+add:(prev||add)).slice(0,300), at:t }
  }
  if (o.nextStep != null) next.nextStep = String(o.nextStep).slice(0, 200)
  if (o.depth) next.depth = String(o.depth).slice(0, 16)
  if (o.artifactRef !== undefined) next.artifactRef = normArtifact(o.artifactRef)
  if(!save(o.dir, next))return null
  appendLedger(o.dir, 'finish', next, t)
  /* 只有真做完才通知宿主办「活动完成」——0.85.0 场景 12 的底线：
     超时/被打断/主动放弃都不是「完成了一项经历」，不该让下游还得自己过滤一遍。 */
  if (!o.silent && status === 'done' && !projectSession && finishSink) {
    try { finishSink(next, { dir: o.dir }) } catch { }
  }
  return next
}

/** 读当前投影（不做任何推断；过期判定交给 blockOf） */
function current (dir) {
  const j = readJson(currentFile(dir))
  if (!j || !j.activityId) return null
  return j
}

/**
 * 最近的事件（0.84.0 阶段 4：给「她近期真投入过什么」提供事实）。
 * 只读事件流，不改状态；坏行跳过，读不到返回空数组。
 * @param {object} o { dir, since, limit }
 * @returns {Array} [{op, at, kind, status, depth, ...}]
 */
function recent (o) {
  const x = o || {}
  const f = ledgerFile(x.dir)
  if (!f) return []
  const since = Number(x.since) || 0
  const limit = Math.max(1, Number(x.limit) || 40)
  let rows = []
  try {
    rows = fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).slice(-400)
      .map((l) => { try { return JSON.parse(l) } catch { return null } })
      .filter(Boolean)
  } catch { return [] }
  const out = rows.filter((r) => !since || (Number(r.at) || 0) >= since)
  return out.slice(-limit)
}

/** Source-level view of the original ledger, rather than the last 120 event
 * rows (one reading emits several rows). Nothing is persisted in a second
 * store. Missing/oversized coverage fails closed for older source revisions. */
function materialHistory ({ dir, since = 0 } = {}) {
  const folder = dirOf(dir), rows = new Map()
  let coveredSince = 0
  if (!folder) return { rows: [], coveredSince: Infinity }
  let names
  try { names = fs.readdirSync(folder).filter(n => n === 'ledger.jsonl' || /^ledger\.old-.*\.jsonl$/.test(n)) }
  catch (error) { return { rows: [], coveredSince: error.code === 'ENOENT' ? 0 : Infinity } }
  if (!names.includes('ledger.jsonl') && fs.existsSync(currentFile(dir))) coveredSince = Infinity
  const files = []
  for (const name of names) {
    try {
      const stat = fs.lstatSync(path.join(folder, name))
      if (!stat.isFile() || stat.isSymbolicLink()) { coveredSince = Infinity; continue }
      files.push({ name, at: stat.mtimeMs, bytes: stat.size })
    } catch { coveredSince = Infinity }
  }
  files.sort((a, b) => b.at - a.at)
  let bytes = 0, read = 0
  for (const file of files) {
    if (read >= 4 || bytes + file.bytes > 2 * 1024 * 1024) { coveredSince = Math.max(coveredSince, file.at); continue }
    bytes += file.bytes; read++
    let sourceRows
    try { sourceRows = fs.readFileSync(path.join(folder, file.name), 'utf8').split('\n') }
    catch { coveredSince = Math.max(coveredSince, file.at); continue }
    for (const line of sourceRows) {
      if (!line.trim()) continue
      let row; try { row = JSON.parse(line) } catch { coveredSince = Math.max(coveredSince, file.at); continue }
      if (row?.goal?.type !== 'material-reading' || Number(row.at) < since) continue
      const source = row.goal.source, outcome = row.goal.outcome
      if (!source || !['read', 'blocked'].includes(outcome?.status) && !withdrawnMaterial(row)) continue
      const key = materialKey(source)
      rows.set(key, strongerMaterialRow(rows.get(key), row))
    }
  }
  const result = [...rows.values()].sort((a, b) => Number(b.at) - Number(a.at))
  if (result.length > 400) coveredSince = Math.max(coveredSince, Number(result[399].at))
  return { rows: result.slice(0, 400), coveredSince }
}

/** 从事件流重放出最后一份投影（快照丢了用这个） */
/**
 * 从事件流重建投影（0.86.0 第二轮 C2 重写）。
 *
 * 旧实现只取「最后一行」当投影：事件行里没有 updatedAt，startedAt 只能退化成 0，
 * 等于把「什么时候开始的、进展是什么时候的」全部丢掉；而且一旦最后一行是别的活动
 * （比如刚 begin 的新活动），整条历史就被那一条覆盖。
 *
 * 现在按事件顺序**折叠**：
 *   · 只认带 activityId 的行；换了 activityId 就换一份投影（旧活动留在历史里）
 *   · updatedAt 取该行的**事件时间 at**（不是现在）
 *   · startedAt 取该活动第一条事件的 startedAt；没有就用它第一条事件的 at
 *   · finishedAt 按状态推：running 无结束时间；其余取最后一条事件时间
 *   · 尾部坏行（半行/解析失败）跳过，保留最后一条有效状态
 * 无证据的字段保持空/0，不凭空造。
 */
function rebuildFromLedger (dir) {
  const f = ledgerFile(dir)
  if (!f) return null
  let rows = []
  try {
    rows = fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l) } catch { return null } }).filter(Boolean)
  } catch { return null }
  if (!rows.length) return null
  const startedAtOf = new Map()
  let proj = null
  for (const r of rows) {
    if (!r || !r.activityId) continue
    const at = Number(r.at) || 0
    const p = Object.assign({}, r)
    delete p.op
    delete p.at
    if (!startedAtOf.has(p.activityId)) startedAtOf.set(p.activityId, Number(p.startedAt) || at || 0)
    if (!proj || proj.activityId !== p.activityId) {
      // 换了一份活动：从这一行的快照开始（旧活动只活在 ledger 里）
      proj = Object.assign(baseProj(at || Date.now()), p)
    } else {
      proj = Object.assign(proj, p)
    }
    proj.updatedAt = at || proj.updatedAt
  }
  if (!proj) return null
  if (!Number(proj.startedAt)) proj.startedAt = startedAtOf.get(proj.activityId) || 0
  if (proj.finishedAt == null) proj.finishedAt = proj.status === 'running' ? 0 : (Number(proj.updatedAt) || 0)
  save(dir, proj)
  return proj
}

/**
 * 启动对账：把「上次进程留下的 running」判成 paused。
 * @param {{dir?:string, bootAt?:number, now?:function|number}} o
 * @returns {{changed:number, proj:object|null}}
 */
function reconcile (o) {
  const x = o || {}
  const t = Number(typeof x.now === 'function' ? x.now() : x.now) || Date.now()
  const bootAt = Number(x.bootAt) || t
  const cur = current(x.dir)
  if (!cur) return { changed: 0, proj: null }
  if (cur.status !== 'running') return { changed: 0, proj: cur }
  // 启动之后才开始的（起始时间晚于本次进程启动）= 本次进程自己的活动，不动
  if (Number(cur.startedAt) >= bootAt) return { changed: 0, proj: cur }
  const offlineMs = Math.max(0, bootAt - (Number(cur.updatedAt) || 0))
  const next = Object.assign({}, cur, {
    status: 'paused',
    workedMs:Number(cur.workedMs)||0, workAt:t,
    pauseWhy: 'app-restart',
    offlineMs,
    updatedAt: t
  })
  /* 产物核对（任务书阶段 2「重启后检查产物和状态，确认后续接」）：
     文件还在 → 刷新真实字节数/时间；文件没了 → 撤掉引用并说清，别让她拿着
     一个已经不存在的文件聊「我写的那个」。 */
  const art = next.artifactRef && next.artifactRef.path
  if (art) {
    try {
      const s = fs.statSync(art)
      const pending=cur.workPlan?.pendingPhase,actual=cur.artifactRef?.root?artifactSnapshot(art,cur.artifactRef.root):null
      next.artifactRef = pending&&actual&&[pending.beforeSha256,pending.afterSha256].includes(actual.sha256)
        ? actual : cur.artifactRef?.sha256
        ? (artifactValid(cur.artifactRef) ? {...cur.artifactRef,bytes:s.size,mtime:s.mtimeMs} : null)
        : { path: art, bytes: s.size, mtime: s.mtimeMs }
    } catch {
      next.artifactRef = null
      const prev = String((next.progress && next.progress.text) || '')
      next.progress = { text: (prev + (prev ? '；' : '') + '（那个文件现在不在了）').slice(0, 300), at: Number(next.progress && next.progress.at) || t }
    }
  }
  save(x.dir, next)
  appendLedger(x.dir, 'reconcile', next, t)
  return { changed: 1, proj: next }
}

const DEPTH_HINT = {
  listed: '（只看了标题和简介，还没打开内容，别当成已经了解这个视频）',
  skimmed: '（大致翻过，没细看）',
  watched: '（完整看过）',
  written: ''
}

const PAUSE_WHY_LABEL = {
  'user-talk': '他跟你说话，你先搁下了',
  'app-restart': '被关机/退出打断了',
  'user-back': '他回来了，你停下了手上这趟',
  interrupted: '被打断',
  paused: '先停了一下'
}

/* H1.6-read：材料阅读的真实结果（读到的摘录字数 / 没读成的来源原因）→ 生活投影里的白话。
   只认既有 owner 落账的 read / blocked 结果；不引用来源正文，也不把 reading 说成亲历。 */
const MATERIAL_WHY_LABEL = {
  'source-unavailable': '来源现在读不到了',
  'source-revision-changed': '来源在这期间又变了，不是刚才预览的那一版'
}
const MATERIAL_ASK_RE = /(?:你|你自己).{0,8}(?:读|翻|(?:材料|摘录))|(?:读|翻)(?:得|的)?(?:怎么样|如何|怎样)|(?:读完|读到|读了|读过|在读|翻完|翻到|翻了|翻过)(?:了)?(?:什么|哪|吗|没有|没|多少|多久|多长时间|几个字|多少字)|(?:材料|摘录).{0,8}(?:读得|读的|读完|读到|还读|怎么样|如何)/

function materialOutcomeLine (proj, t) {
  if (!proj || proj.kind !== 'files' || proj.status === 'abandoned') return ''
  const goal = proj.goal
  if (!goal || goal.type !== 'material-reading' || goal.version !== 1) return ''
  const outcome = goal.outcome || {}
  const source = goal.source || {}
  const name = path.basename(String(source.relative || '').replace(/\\/g, '/')).slice(0, 60)
  if (outcome.status === 'read') {
    const chars = outcome.readChars
    if (!Number.isSafeInteger(chars) || chars < 1 || chars > 600) return ''
    if (!/^[a-f0-9]{64}$/.test(String(outcome.sourceSha256 || '')) || outcome.sourceSha256 !== source.sha256) return ''
    return '这次真读到了' + (name ? '《' + name + '》' : '这份材料') + '开头摘录 ' + chars +
      ' 个字；读到的只是原文摘录，不代表全文读完，也不当作自己的亲身经历；这次修订已经读过，不会再反复重挑'
  }
  if (outcome.status === 'blocked') {
    if (proj.status !== 'running' && proj.status !== 'paused') return ''
    const attempts = outcome.attempts
    if (!Number.isSafeInteger(attempts) || attempts < 1 || attempts > 2) return ''
    const why = MATERIAL_WHY_LABEL[String(outcome.reason || '')]
    if (!why) return ''
    const retryAt = Number(outcome.retryAt)
    if (!Number.isFinite(retryAt) || retryAt <= 0) return ''
    if (attempts >= 2) return '这次还是没读成：' + why + '。这份材料已经连着两次没读成，先放一放，接下来换别的材料'
    if (proj.status === 'running') return '上次没读成：' + why + '。现在正在再回去试一次（这份材料最多试两次；再没读成就先放一放，换别的材料）'
    if (t < retryAt) return '这次没读成：' + why + '。先等 20 分钟再回去试一次（这份材料最多试两次；两次都没读成会先换别的材料）'
    return '上次没读成：' + why + '。等的时间到了，现在可以再回去试一次（这份材料最多试两次）'
  }
  return ''
}

/* H1.6-read：只在既有话题门已放行、锚点正是这份材料阅读且结果有效未过期时，
   才用窄阅读问法补充相关判断；不问读的无关陈述仍由原门挡住。 */
function materialAskRelates (proj, text, now) {
  const t = Number(now) || Date.now()
  if (!proj || proj.kind !== 'files' || proj.status === 'abandoned' || proj.goal?.type !== 'material-reading' || proj.goal.version !== 1) return false
  const upd = Number(proj.updatedAt) || 0
  if (!upd || upd > t || t - upd > STALE_MS) return false
  if (!materialOutcomeLine(proj, t)) return false
  const s = String(text || '').trim()
  if (!s || s.length > 256) return false
  const otherReader = /(?:我|我们|他|她|他们|她们|同事|朋友|老师|同学)(?:的|自己)?[^，。！？,.!?]{0,6}(?:读|翻)/u.test(s)
  if (otherReader && !/(?:你|你自己)[^，。！？,.!?]{0,8}(?:读|翻)/u.test(s)) return false
  return MATERIAL_ASK_RE.test(s)
}

/* H1.6-share：写作真实失败的收尾原因 → 能在相关话题里如实说出的「卡在哪」。
   只描述本地可核对的事实（网络/模型没结果、空输出、没保存、重复、通道不可用），
   不推测用户想法、不把失败包装成进展；成功、被打断或其它原因不在此表。 */
const FAILURE_WHY_LABEL = {
  'gen-failed': '模型没有给出可用的结果',
  'empty-output': '写出来的内容是空的',
  'save-failed': '这一次没能保存进文件',
  'duplicate-output': '写出来的内容和之前重复了',
  'phase-save-failed': '这一阶段的写作进展没保存成功',
  'local-writing-paused': '写作没有完成，只保留到上次保存的进度',
  'local-4b-writing-unavailable': '当时没有可用的写作通道'
}

/** Host work facts for a personal note; document prose is never actor evidence. */
function workProjection(proj){
 if(proj?.goal?.type==='project')return require('./projectWork').projection(proj)
 if(!proj||proj.kind!=='write')return null
 const saved=artifactValid(proj.artifactRef),body=saved?workBody(proj):null,chunks=proj.workPlan?.chunks||[]
 const savedCjkChars=body!==null&&validChunks(body,chunks)?chunks.reduce((n,c)=>n+c.chars,0):null
 const contract=claimContract(proj),reviewed=contract.required&&contract.valid&&saved?checkedClaimReview(proj,{body,chunks}):null
 const sourceReviewStatus=reviewed?.formatValid&&reviewed.coverageKnown?reviewed.status:'unreviewed'
 const phases=Array.isArray(proj.workPlan?.phases)?proj.workPlan.phases:[]
 const phaseLabels={draft:'起稿',reread:'重读',revise:'修改取舍',close:'收尾'}
 const completedPhases=phases.map(row=>phaseLabels[row.phase]).filter(Boolean)
 const state=({running:'正在进行',paused:'已暂停',done:'已收尾',abandoned:'已放下'})[proj.status]||'状态待核对'
 const artifactName=saved?path.basename(proj.artifactRef.path):''
 const facts=['数字手记活动'+state]
 if(artifactName)facts.push('作品文件《'+artifactName+'》已保存')
 if(savedCjkChars!==null)facts.push('本次已保存'+savedCjkChars+'个中文字符')
 if(completedPhases.length)facts.push('已记录阶段：'+completedPhases.join('、'))
 const reviewLabel=sourceReviewStatus==='editorially-reviewed'?'正文覆盖与引用来源已审查（语义真实性未认证）':sourceReviewStatus==='needs-revision'?'正文来源审查要求修改':'正文来源尚未审查'
 facts.push(reviewLabel)
 const nextStep=proj.status==='done'||proj.status==='abandoned'?'':sourceReviewStatus==='needs-revision'?'处理正文来源审查发现':({draft:'重读本次数字手记',reread:'决定修改或保留数字手记',revise:'核对数字手记并收尾',close:'等待数字作品活动收尾'})[phases.at(-1)?.phase]||'继续保存数字手记草稿'
 return{kind:'digital-writing-work',factScope:'digital-work-only',status:proj.status,activityId:proj.activityId,roleId:proj.roleId,workspace:proj.workspace,
  text:facts.join('；'),nextStep,artifactName,saved,savedCjkChars,completedPhases,sourceReviewStatus,
  contentFactVerified:false,promoteAuthorFacts:false,documentExcerpt:null,boundary:'这里只记录数字作品的操作；作品正文不作为作者现实经历证据。'}
}

/** Specific work content is a separate document-world source, never a fact row. */
function workDiscussion(proj,scope={}){
 if(proj?.goal?.type==='project')return require('./projectWork').discussion(proj,scope)
 const contract=claimContract(proj)
 if(!contract.valid)return null
 const work=workProjection(proj)
 return work?require('./workDiscussion').create(proj,{...scope,sourceReviewStatus:work.sourceReviewStatus}):null
}
function projectionForDiscussion({dir,roleId,activityId}={}){
 if(typeof dir!=='string'||!dir||typeof roleId!=='string'||!roleId||typeof activityId!=='string'||!activityId)return null
 // A damaged current authority is not permission to resurrect an older ledger
 // version. Historical candidates may use a healthy ledger only when the
 // current authority belongs to another activity in the same role/workspace.
 const currentProjection=current(dir)
 if(!currentProjection||currentProjection.roleId!==roleId||typeof currentProjection.workspace!=='string'||!currentProjection.workspace||generationKey(currentProjection.workspace)!==generationKey(dir))return null
 const proj=currentProjection.activityId===activityId?currentProjection:recent({dir,limit:400}).filter(row=>row.activityId===activityId).at(-1)||null
 return proj?.roleId===roleId&&typeof proj.workspace==='string'&&proj.workspace&&generationKey(proj.workspace)===generationKey(dir)?proj:null
}
function workProjectionForActivity(scope={}){
 const proj=projectionForDiscussion(scope)
 return proj?workProjection(proj):null
}
function discussionForActivity(scope={}){
 const proj=projectionForDiscussion(scope)
 return proj?workDiscussion(proj,{roleId:scope.roleId,workspace:scope.dir}):null
}

/* H1.6-putdown：主动放下后的固定说明（只读投影用，不含旧进度正文）。 */
const PUT_DOWN_LINE = '那份稿子连着几场都没写成，后来就先放下了；写下的还在原处，今天不硬写，这不代表写完了'

/**
 * 拼成第一人称的事实块（给聊天心事/自语注入）。
 * 空串 = 此刻没有站得住的活动（过期/没有），调用方直接跳过。
 * @param {object} proj current() 的返回
 * @param {{now?:number}} [o]
 */
function blockOf (proj, o) {
  if (!proj || !proj.activityId) return ''
  const t = Number((o && o.now) || Date.now())
  const upd = Number(proj.updatedAt) || 0
  if (!upd || t - upd > STALE_MS) return ''   // 过期不补演
  const failReason = proj.status === 'paused' && proj.kind === 'write' ? (FAILURE_WHY_LABEL[String(proj.pauseWhy || '')] || '') : ''
  const retryNote = (o && o.retryNote) ? String(o.retryNote).trim().slice(0, 160) : ''
  /* 失败只如实说卡在哪；不把这一次算成新写下的内容，也不把上次保存的成果说没了。 */
  const failureLine = failReason
    ? '这次没写成：' + failReason + '。这不代表这次写出了新内容，别把这次说成做完了' + (retryNote ? '；' + retryNote : '')
    : ''
  const materialLine = materialOutcomeLine(proj, t)
  /* H1.6-putdown：主动放下（连续失败后）那一刻起也如实记得为什么放下，不假装没发生、不冒充完成。 */
  const putDownLine = proj.status === 'abandoned' && proj.kind === 'write' && proj.goal?.type !== 'project' && proj.abandonWhy === 'repeated-failures' ? PUT_DOWN_LINE : ''
  const work=workProjection(proj)
  if(work){const discussion=require('./workDiscussion').render(workDiscussion(proj));return '【你的数字作品活动——完成回返通过统一表达候选确认】\n· '+work.text+(work.nextStep?'；下一步：'+work.nextStep:'')+'\n'+work.boundary+(failureLine?'\n· '+failureLine:'')+(putDownLine?'\n· '+putDownLine:'')+(discussion?'\n'+discussion:'')}
  const label = KIND_LABEL[proj.kind] || String(proj.kind || '忙自己的事')
  const prog = (proj.progress && String(proj.progress.text || '').trim()) || ''
  const next = String(proj.nextStep || '').trim()
  const artPath = (proj.artifactRef && proj.artifactRef.path) ? String(proj.artifactRef.path) : ''
  // 只报文件名：把盘符全路径喂给模型既啰嗦又容易让她在台词里念出来
  const art = artPath ? path.basename(artPath) : ''
  const depth = DEPTH_HINT[proj.depth] || ''
  /* 分号串起来的平铺事实，不做「做到『…』」这种嵌套引号——
     progress 文本自己已经带引号了，再包一层模型读着别扭，也容易在台词里复读。 */
  const parts = []
  if (proj.status === 'running') {
    parts.push('你手上正做着：' + label)
  } else if (proj.status === 'paused') {
    const why = PAUSE_WHY_LABEL[proj.pauseWhy] || (failReason ? '这一场没写成（' + failReason + '）' : '先停了一下')
    const restart = proj.pauseWhy === 'app-restart'
    parts.push('你刚才在做：' + label + '，' + why +
      (restart ? '（那段时间你没在做事，别把这段说成一直在做）' : ''))
  } else if (proj.status === 'done') {
    parts.push('你刚做完：' + label)
  } else if (proj.status === 'abandoned') {
    parts.push('你之前在' + label + '，后来主动放下了')
  }
  if (prog) parts.push(prog)
  if (next && proj.status !== 'done') parts.push('还没做完，下一步：' + next)
  if (failureLine) parts.push(failureLine)
  if (materialLine) parts.push(materialLine)
  if (putDownLine) parts.push(putDownLine)
  if (art && !prog.includes(art)) parts.push('东西在「' + art + '」')
  if (depth) parts.push(depth.replace(/^（|）$/g, ''))
  return '【你自己的生活——可以从确实做过的事自然接话；完成回返通过统一表达候选一次性确认，' +
    '只说到上面这个程度，没做到的别声称做到了】\n· ' + parts.join('；')
}

/* H1.6-putdown：主动放下后 current 可能已被轻歇或别的活动占用；这段只读回忆只在
   主人主动问起且话题相关时由 preoccBlock 放入生活投影，只输出固定句子，不含旧进度正文。 */
function putDownBlock (pd, o) {
  if (!pd || !pd.activityId || pd.kind !== 'write' || pd.status !== 'abandoned' || pd.abandonWhy !== 'repeated-failures') return ''
  if (pd.goal && pd.goal.type === 'project') return ''
  const t = Number((o && o.now) || Date.now())
  const at = Number(pd.updatedAt) || 0
  if (!at || at > t || t - at > STALE_MS) return ''
  return '【你自己的生活——被问起时仍记得刚放下的事，只说到这个程度】\n· ' + PUT_DOWN_LINE
}

module.exports = { generation, estimateWork, noteReturn, noteWritten, noteWork, checkpointWork, checkpointReview, prepareWork, artifactSnapshot, artifactValid, completeEvidence, notePhase, noteClaimReview, noteReviewCandidate, attachPendingClaimReview, noteCorrectionAttempt, claimReviewContract:claimContract, readyPhase, stageRevision, workProjection, workDiscussion, discussionForActivity, workProjectionForActivity,
  STALE_MS, KIND_LABEL, FAILURE_WHY_LABEL, PUT_DOWN_LINE, putDownBlock, setWsDir, setFinishSink, setReturnCancelSink, current, recent, currentFile, ledgerFile,
  begin, step, pause, resume, deferredWrite, finish, reconcile, rebuildFromLedger, blockOf, dirOf, noteMaterialResult, materialHistory, materialAskRelates
}
