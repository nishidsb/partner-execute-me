'use strict'
const fs=require('node:fs'),path=require('node:path')
const mode=process.argv[2],ws=process.argv[3],out=process.argv[4]
if(!['preview','apply','rollback'].includes(mode)||!ws||!out||!path.isAbsolute(ws)||!path.isAbsolute(out))throw Error('preview|apply|rollback absolute-workspace absolute-evidence-dir')
fs.mkdirSync(out,{recursive:true})
const c=require('../src/main/companion/eventCorrections'),self=require('../src/main/companion/self'),file=path.join(out,'correction-preview.json')
if(mode==='preview'){
 const p=c.preview(ws);fs.writeFileSync(file,JSON.stringify(p,null,2));console.log(JSON.stringify({mode,source:p.source,hash:p.sourceSha256,affected:p.affected.length,summaries:p.summaries.length,preview:file}))
}else if(mode==='apply'){
 const p=JSON.parse(fs.readFileSync(file));if(p.workspace!==ws)throw Error('workspace mismatch')
 const r=c.apply(p)
 if(r.ok){const events=self.readEvents(ws,p.date);r.remainingExplorerClaims=events.filter(c.confirmedExplorerError).length;r.projectedEvents=events.length;r.summaries=p.summaries;r.assertions={originalPreserved:r.sourceUnchanged,backupPresent:fs.existsSync(r.sourceBackup),falseClaimsRemoved:r.remainingExplorerClaims===0};r.pass=Object.values(r.assertions).every(x=>x===true)}
 fs.writeFileSync(path.join(out,'correction-result.json'),JSON.stringify(r,null,2));console.log(JSON.stringify(r));if(!r.ok||!r.pass)process.exitCode=1
}else{
 const p=JSON.parse(fs.readFileSync(file));if(p.workspace!==ws)throw Error('workspace mismatch');c.rollback(ws,p.affected.map(x=>x.eventId).concat((p.summaries||[]).map(x=>x.correctionId)));console.log(JSON.stringify({rolledBack:p.affected.length,originalFile:p.source}))
}
