'use strict'
/**
 * 审查队列（第 1 期 · 自我演化的唯一收口）
 *
 * 为什么要有它：做梦 / 归纳 / 以后的人格提案，产出都是「想改她自己的东西」。
 * 直接写入 = 她自己悄悄改自己，错了没人知道。所以立个规矩：
 *   产出一律先进队列 → 批准才落地 → 落地前抓目标文件快照 → 随时可按条回滚。
 * 底层文件（characters.json / roles / persona）照旧只读（0.18.0 保护闸不变），
 * 队列能碰的只有「表现层」：习惯、好恶、记忆事实、风格样本。
 *
 * 队列本体 wsDir/review.jsonl，一行一条。纯逻辑与文件分离：
 *   enqueue/decide/markApplied/pending 是纯数组运算（可单测）；
 *   load/save/rollback 摸文件（测试用临时目录）。
 * 落地动作（applyApplier）由宿主注入——review 不认识 self/memory，只管流程。
 */

const fs = require('node:fs')
const path = require('node:path')
const { createHash } = require('node:crypto')
const memorySource = require('../../shared/memorySource.cjs')
const sourceMarked = entry => ['memorySource', 'memorySourceRequired', 'sourceRefs', 'sourceBinding', 'sourcePolicy'].some(key => Object.hasOwn(entry, key))
const copy = value => JSON.parse(JSON.stringify(value))

/** 队列文件路径 */
function fileFor (wsDir) { return path.join(wsDir, 'review.jsonl') }

function loadReceipt (wsDir) {
  try {
    const items = fs.readFileSync(fileFor(wsDir), 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line))
    if (items.some(item => !item || typeof item !== 'object' || !item.id)) throw Error('review-ledger-invalid')
    return { ok: true, items }
  } catch (error) { return error.code === 'ENOENT' ? { ok: true, items: [], absent: true } : { ok: false, items: [], reason: 'review-read-failed' } }
}
function load (wsDir) { return loadReceipt(wsDir).items }

/** 原子写（tmp + rename），最多留 400 条历史 */
function save (wsDir, items) {
  const list = (items || []).slice(-400)
  const file = fileFor(wsDir)
  const tmp = file + '.tmp'
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(tmp, list.map((x) => JSON.stringify(x)).join('\n') + (list.length ? '\n' : ''), 'utf8')
  fs.renameSync(tmp, file)
  return list
}

/** 去重键：同类+内容前 80 字（空格归一） */
function dedupeKey (entry) {
  if (sourceMarked(entry)) {
    const projected = memorySource.projectProposal(entry)
    if (projected.ok) return 'source-memory|' + projected.key
    return 'unverified-source|' + createHash('sha256').update(JSON.stringify({ source: entry.memorySource, refs: entry.sourceRefs, payload: entry.payload, marker: entry.memorySourceRequired, policy: entry.sourcePolicy })).digest('hex')
  }
  // 0.45.17：喜恶极性参与判重——「喜欢 X」和「不喜欢 X」是两条记忆，不能互相吞
  return (entry.kind || '?') + '|' + (entry.polarity ? entry.polarity + '|' : '') +
    String(entry.payload || '').replace(/\s+/g, ' ').trim().slice(0, 80)
}

/**
 * 入队。同来源的重复提炼不是独立证据，不增加票数；不同世界和来源分开保存。
 * @returns {{items, item, dup:boolean}}
 */
function enqueue (items, entry, now) {
  const list = (items || []).slice()
  const key = dedupeKey(entry)
  if (key.startsWith('source-memory|')) {
    const priorSource = list.find(row => row.key === key)
    if (priorSource) return { items: list, item: priorSource, dup: true }
  }
  const sourceJobId = String(entry.sourceJobId || '')
  if (sourceJobId) {
    const committed = list.find((x) => x.sourceJobId === sourceJobId && x.key === key)
    if (committed) return { items: list, item: committed, dup: true }
  }
  const hit = list.find((x) => x.status === 'pending' && x.key === key)
  if (hit) {
    // Repeated extraction is not a new independent experience. Different
    // ancestry already receives a distinct source-aware key above.
    return { items: list, item: hit, dup: true }
  }
  const item = {
    id: 'rv' + (Number(now) || Date.now()).toString(36) + Math.random().toString(36).slice(2, 6),
    kind: entry.kind || 'habit',        // habit | taste | memory | style | persona
    what: entry.what || '',             // habit 描述 / taste 的 what / 记忆事实 / 风格标签
    payload: entry.payload || '',       // 全文（taste 含「因为什么」）
    reason: entry.reason || '',         // 她的理由（做梦时「因为…」）
    sourceJobId,
    key,
    votes: 1,
    at: Number(now) || Date.now(),
    status: 'pending'                   // pending → approved→applied / rejected / rolled
  }
  if (sourceMarked(entry)) {
    item.memorySourceRequired = entry.memorySourceRequired === undefined ? 1 : entry.memorySourceRequired
    for (const name of ['memorySource', 'sourceRefs', 'sourceBinding', 'sourcePolicy']) if (Object.hasOwn(entry, name)) item[name] = copy(entry[name])
  }
  for (const name of ['proposedKind', 'modelInterpretation', 'sourceStatus', 'sourceReason']) if (Object.hasOwn(entry, name)) item[name] = String(entry[name]).slice(0, 8000)
  // persona 提案（第 2 期）带结构化 diff 字段，面板卡片要按「现状 → 想改成」渲染
  if (item.kind === 'persona') {
    item.aspect = String(entry.aspect || '').slice(0, 12)
    item.current = String(entry.current || '').slice(0, 60)
    item.proposed = String(entry.proposed || '').slice(0, 60)
    item.evidence = String(entry.evidence || entry.reason || '').slice(0, 120)
  }
  list.push(item)
  return { items: list, item, dup: false }
}

/** 批准 / 拒绝。只有 pending 能决策；approve 后由宿主落地再 markApplied。 */
function decide (items, id, action, now) {
  const list = (items || []).slice()
  const item = list.find((x) => x.id === id && x.status === 'pending')
  if (!item) return { items: list, item: null }
  if (action === 'approve') item.status = 'approved'
  else item.status = 'rejected'
  item.decidedAt = Number(now) || Date.now()
  return { items: list, item }
}

/** 落地完成登记：before = 目标文件快照 [{path, content}]，回滚全靠它 */
function markApplied (items, id, beforeFiles, now) {
  const list = (items || []).slice()
  const item = list.find((x) => x.id === id && x.status === 'approved')
  if (!item) return { items: list, item: null }
  item.status = 'applied'
  item.before = item.sourceCommit ? [{path:item.sourceCommit.target,content:item.sourceCommit.before.content}] : (beforeFiles || []).map((f) => ({ path: f.path, content: f.content }))
  item.appliedAt = Number(now) || Date.now()
  return { items: list, item }
}

const sha = value => createHash('sha256').update(typeof value === 'string' ? value : JSON.stringify(value)).digest('hex')
function validSourceCommit (item, commit, target) {
  try {
    const checked=memorySource.projectProposal(item)
    if(!checked.ok||!commit||commit.schema!=='ryza-source-memory-commit-v1'||commit.reviewId!==item.id||commit.sourceKey!==checked.key||item.key!=='source-memory|'+checked.key)return false
    if(JSON.stringify(commit.sourceBinding)!==JSON.stringify(checked.projection.sourceBinding)||commit.projectionSha256!==sha(checked.projection))return false
    if(typeof commit.target!=='string'||!path.isAbsolute(commit.target)||(target&&path.resolve(target)!==path.resolve(commit.target)))return false
    if(path.basename(commit.target)!=='memory.json'||path.basename(path.dirname(commit.target))!==checked.projection.sourceBinding.roleId)return false
    return typeof commit.existingSource==='boolean'&&commit.before&&typeof commit.before.exists==='boolean'&&typeof commit.before.content==='string'&&commit.before.sha256===sha(commit.before.content)
  }catch{return false}
}
function rollbackSource (item) {
  const commit=item.sourceCommit
  if(!validSourceCommit(item,commit))return{error:'source-rollback-preparation-invalid'}
  let text,doc
  try{text=fs.readFileSync(commit.target,'utf8');doc=JSON.parse(text)}catch(error){return{error:error.code==='ENOENT'&&!commit.before.exists?undefined:'source-rollback-conflict'}}
  if(!doc||!Array.isArray(doc.events))return{error:'source-rollback-conflict'}
  // A source that already existed before approval is a no-op, never ours to erase.
  if(commit.existingSource)return{removed:0}
  const matches=doc.events.filter(event=>event.sourceKey===commit.sourceKey)
  if(!matches.length)return{removed:0}
  if(matches.length!==1||matches[0].cat!=='source-memory'||(matches[0].status&&matches[0].status!=='active')||matches[0].text!==memorySource.projectProposal(item).projection.text||sha(matches[0].sourceProjection)!==commit.projectionSha256)return{error:'source-rollback-conflict'}
  doc.events=doc.events.filter(event=>event!==matches[0])
  const next=JSON.stringify(doc,null,1),tmp=commit.target+'.rollback-'+process.pid+'-'+Date.now()+'.tmp'
  try{
    fs.writeFileSync(tmp,next,'utf8')
    if(fs.readFileSync(commit.target,'utf8')!==text){try{fs.unlinkSync(tmp)}catch{};return{error:'source-rollback-conflict'}}
    fs.renameSync(tmp,commit.target)
    if(fs.readFileSync(commit.target,'utf8')!==next)return{error:'source-rollback-readback-failed'}
  }catch(error){try{fs.unlinkSync(tmp)}catch{};return{error:error.code||error.message}}
  return{removed:1}
}

/** 按条回滚：把快照原样写回去。没快照的旧条目拒绝（宁可不回也不猜） */
function rollback (items, id, now) {
  const list = (items || []).slice()
  const item = list.find((x) => x.id === id && x.status === 'applied')
  if (!item) return { items: list, item: null, error: 'not-applied' }
  if(item.sourceCommit||item.projectionKind==='source-memory'||item.memorySourceRequired===1){
    const result=rollbackSource(item)
    if(result.error)return{items:list,item,error:result.error}
    item.status='rolled';item.rolledAt=Number(now)||Date.now()
    return{items:list,item,removed:result.removed||0}
  }
  if (!Array.isArray(item.before) || !item.before.length) return { items: list, item, error: 'no-snapshot' }
  for (const f of item.before) {
    try { fs.mkdirSync(path.dirname(f.path), { recursive: true }) } catch { }
    try { fs.writeFileSync(f.path, f.content, 'utf8') } catch (err) { return { items: list, item, error: err.message } }
  }
  item.status = 'rolled'
  item.rolledAt = Number(now) || Date.now()
  return { items: list, item }
}

function pending (items) { return (items || []).filter((x) => x.status === 'pending') }

/** 面板最近区：applied 在前（可回滚），rejected/rolled 殿后 */
function recent (items, n) {
  const rank = { applied: 0, approved: 1, rolled: 2, rejected: 3 }
  return (items || []).filter((x) => x.status !== 'pending')
    .sort((a, b) => (rank[a.status] - rank[b.status]) || (b.at - a.at)).slice(0, n || 10)
}

module.exports = { fileFor, load, loadReceipt, save, dedupeKey, enqueue, decide, markApplied, rollback, pending, recent, validSourceCommit }
