'use strict'
// Reversible overlays. Source JSONL and user dialogue are never rewritten.
const fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto')
const hash = s => crypto.createHash('sha256').update(s).digest('hex')
const eventId = e => hash(JSON.stringify(e))
const fileOf = ws => path.join(ws,'self','event-corrections.json')
function read (ws) { try { return JSON.parse(fs.readFileSync(fileOf(ws),'utf8')) } catch { return { version:1, items:[] } } }
function confirmedExplorerError (e) {
  return !!e && e.kind === 'narration' && /(?:他开始玩《explorer》了|陪他玩了《explorer》一场)/.test(String(e.text||''))
}
const falseDiaryClaim = s => /陪他玩[《「]?explorer|他开始玩《explorer》|陪他玩了《explorer》/i.test(String(s||''))
function correctedText(text) {
  return String(text||'').split(/(?<=[。！？\n])/).filter(s=>!falseDiaryClaim(s)).join('').trim()
}
function projectDay(ws,date,text) {
  const q=read(ws),d=(q.derived||[]).find(x=>x.active===true&&x.date===date)
  return d ? correctedText(text) : text
}
function projectIndex(ws,rows) {
  const dates=new Set((read(ws).derived||[]).filter(x=>x.active===true).map(x=>x.date))
  return rows.map(r=>dates.has(r.date)?{...r,summary:correctedText(r.summary),tags:(r.tags||[]).filter(t=>!/^explorer$/i.test(t))}:r)
}
function project (ws, events) {
  const q=read(ws), corrections=new Map((q.items||[]).filter(x=>x.active===true).map(x=>[x.eventId,x]))
  return events.filter(e=>!corrections.has(eventId(e)))
}
function preview (ws, date='2026-11-20') {
  const source=path.join(ws,'self','events',date+'.jsonl')
  const raw=fs.readFileSync(source,'utf8')
  const rows=raw.split(/\r?\n/).flatMap((line,i)=>{try{return [{line:i+1,event:JSON.parse(line)}]}catch{return []}})
  const affected=rows.filter(r=>confirmedExplorerError(r.event)).map(r=>({line:r.line,eventId:eventId(r.event),at:r.event.t,
    reason:'Windows explorer shell was misclassified as a game',replacement:'设备外壳显示状态；不是用户参与游戏的证据'}))
  const days=path.join(ws,'self','days')
  const summaries=fs.existsSync(days)?fs.readdirSync(days).filter(f=>f.endsWith('.md')).flatMap(f=>{
    const p=path.join(days,f),text=fs.readFileSync(p,'utf8')
    // Only explicit explorer game claims are a proven dependency. Ordinary explorer usage stays.
    return falseDiaryClaim(text)?[{file:p,date:f.slice(0,10),sha256:hash(text),correctionId:'derived:'+hash(text),replacement:correctedText(text)}]:[]
  }):[]
  return {workspace:ws,source,sourceSha256:hash(raw),date,affected,summaries}
}
function apply (plan, { now=Date.now() }={}) {
  const ws=plan.workspace
  if(hash(fs.readFileSync(plan.source,'utf8'))!==plan.sourceSha256) return {ok:false,reason:'source-changed'}
  for(const d of plan.summaries||[])if(hash(fs.readFileSync(d.file,'utf8'))!==d.sha256)return {ok:false,reason:'summary-changed'}
  const q=read(ws),seen=new Set((q.items||[]).map(x=>x.eventId))
  const added=plan.affected.filter(x=>!seen.has(x.eventId))
  const p=fileOf(ws),backup=p+'.bak-'+now
  fs.mkdirSync(path.dirname(p),{recursive:true})
  const sourceBackup=path.join(ws,'self','correction-backups',String(now),path.basename(plan.source))
  fs.mkdirSync(path.dirname(sourceBackup),{recursive:true})
  fs.copyFileSync(plan.source,sourceBackup)
  if(hash(fs.readFileSync(sourceBackup,'utf8'))!==plan.sourceSha256) return {ok:false,reason:'backup-mismatch'}
  if(fs.existsSync(p))fs.copyFileSync(p,backup)
  q.items=(q.items||[]).concat(added.map(x=>({...x,active:true,correctedAt:now,source:plan.source,sourceSha256:plan.sourceSha256})))
  q.derived=q.derived||[]
  for(const d of plan.summaries||[]){
    const backupFile=path.join(path.dirname(sourceBackup),path.basename(d.file));fs.copyFileSync(d.file,backupFile)
    const correctedFile=path.join(ws,'self','corrected-days',d.date+'.md');fs.mkdirSync(path.dirname(correctedFile),{recursive:true})
    fs.writeFileSync(correctedFile,d.replacement+'\n','utf8')
    if(!q.derived.some(x=>x.correctionId===d.correctionId))q.derived.push({active:true,date:d.date,source:d.file,sourceSha256:d.sha256,correctionId:d.correctionId,correctedFile,backupFile,reason:'confirmed explorer shell participation claim; source preserved'})
  }
  fs.writeFileSync(p+'.tmp',JSON.stringify(q,null,2));fs.renameSync(p+'.tmp',p)
  const raw=fs.readFileSync(plan.source,'utf8').split(/\r?\n/).flatMap(s=>{try{return [JSON.parse(s)]}catch{return []}})
  const derived=project(ws,raw).map(e=>({at:e.t,kind:e.kind,text:e.text||''}))
  const summary=path.join(ws,'self','corrected-event-summary-'+plan.date+'.json')
  fs.writeFileSync(summary,JSON.stringify({source:plan.source,sourceSha256:plan.sourceSha256,corrections:p,events:derived},null,2))
  return {ok:true,added:added.length,derived:q.derived,backup:fs.existsSync(backup)?backup:null,sourceBackup,correctionFile:p,summary,sourceUnchanged:hash(fs.readFileSync(plan.source,'utf8'))===plan.sourceSha256}
}
function rollback (ws, eventIds) {
  const q=read(ws),set=new Set(eventIds)
  for(const i of q.items||[])if(set.has(i.eventId))i.active=false
  for(const d of q.derived||[])if(set.has(d.correctionId))d.active=false
  const p=fileOf(ws);fs.writeFileSync(p+'.tmp',JSON.stringify(q,null,2));fs.renameSync(p+'.tmp',p)
  return true
}
module.exports={eventId,confirmedExplorerError,project,projectDay,projectIndex,preview,apply,rollback}
