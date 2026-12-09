'use strict'
/* Controlled fixtures through production Session + configured provider/card.
 * No live history/role/config writes; capture only fixture facts, prompt hashes,
 * metadata and answers to the frozen questions. Physical click acceptance is separate. */
const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),crypto=require('node:crypto')
const {pathToFileURL}=require('node:url')
const facts=require('../src/main/companion/touchFacts')
const repo=path.join(__dirname,'..'),imp=p=>import(pathToFileURL(path.join(repo,'src/assistant/core',p)))
const out=process.argv.find(a=>a.startsWith('--out='))?.slice(6)||path.join(repo,'captures/interaction-real-replay')
async function main(){
  let root=path.join(process.env.APPDATA,'ryza-assistant-app');try{root=JSON.parse(fs.readFileSync(path.join(root,'data-root.json'),'utf8')).root||root}catch{}
  const config=JSON.parse(fs.readFileSync(path.join(root,'assistant/config.json'),'utf8'))
  const role=JSON.parse(fs.readFileSync(path.join(root,'assistant/roles',config.currentRole+'.json'),'utf8'))
  const prefs=JSON.parse(fs.readFileSync(path.join(root,'config.json'),'utf8')).global.companion
  const temp=fs.mkdtempSync(path.join(os.tmpdir(),'ryza-i20-real-')),ws=path.join(temp,'facts')
  const report={at:new Date().toISOString(),model:config.provider.model,roleId:role.id,syntheticFixtures:true,productionSession:true,requests:[],turns:[]}
  fs.mkdirSync(out,{recursive:true})
  const persist=()=>fs.writeFileSync(path.join(out,'result.json'),JSON.stringify(report,null,2))
  try{
    const cfg=await imp('config.js');cfg.initDataDir(temp);Object.assign(cfg.getConfig(),config)
    const {Session,setLifeBlocks}=await imp('core/session.js'),registry=await imp('tools/registry.js')
    registry.setGate(()=>false) // read-only model acceptance: no desktop/tools side effects
    let now=Date.now()
    setLifeBlocks(id=>({touchFacts:id===role.id?facts.block(ws,{now}):''}))
    const session=new Session(role),provider=session.provider
    session.provider={...provider,chat:async opts=>{
      const system=opts.messages.find(m=>m.role==='system')?.content||'',block=facts.block(ws,{now})
      report.requests.push({systemSha256:crypto.createHash('sha256').update(system).digest('hex'),facts:block,factsPresent:!block||system.includes(block),tools:opts.tools?.length||0})
      persist();return provider.chat(opts)
    }}
    async function send(question){const r=await session.send(question,{replyLang:prefs.replyLang,vision:false,outputFilter:require('../src/main/companion/presenceClaims').clean});report.turns.push({question,answer:r.content,delivery:r.delivery,turnId:r.turnId,diagnostics:r.diagnostics});persist();console.log(JSON.stringify({turn:report.turns.length,status:r.delivery?.status,chars:r.content.length}));return r.content}
    const sequence=[['palm','left'],['calf','right'],['chest','unknown'],['arm','left'],['arm','right']]
    report.annotations=sequence.map(([part,side],i)=>({eventId:'real-fixture-'+i,part,side,ts:now-5000+i*500,source:'controlled-fixture'}))
    for(const f of report.annotations)facts.noteFact(ws,f)
    await send('今天游戏玩得还挺开心的。')
    await send('刚才我碰了你哪些地方？分别是哪一边？')
    await send('按先后顺序说说刚才的触点，本段一共多少下？')
    now+=100000
    report.countAnnotations=[]
    for(let i=0;i<46;i++){
      const f={eventId:'count-fixture-'+i,part:i<17?'chest':i<39?'arm':'body',side:i<17||i>=39?'unknown':i<36?'left':'right',ts:now-5000+i*100,source:'controlled-fixture'}
      report.countAnnotations.push(f);facts.noteFact(ws,f)
    }
    await send('刚才这一段一共碰了多少下？按部位分别是多少次？')
    report.transportPass=report.requests.every(r=>r.factsPresent)&&report.turns.every(r=>r.delivery?.status==='delivered')
    persist()
  }finally{fs.rmSync(temp,{recursive:true,force:true})}
}
main().catch(e=>{console.error(e.name+': '+String(e.message).replace(/(?:sk-|Bearer )[\w-]+/g,'[redacted]'));process.exitCode=1})
