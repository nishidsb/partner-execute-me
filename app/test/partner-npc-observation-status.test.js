'use strict'
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),os=require('node:os'),{execFileSync}=require('node:child_process')
test('natural observation ignores synthetic sessions and binds external user feedback to its actual session',t=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'p3-observation-test-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}))
 for(const sub of ['sessions','feedback'])fs.mkdirSync(path.join(dir,sub))
 const file='first.json',at=new Date().toISOString(),session={mode:'manual-trial',pid:123,submittedTurns:2,completedTurns:2,firstInteractionAt:at,firstInteractionUptimeSeconds:os.uptime(),humanFeedback:null}
 fs.writeFileSync(path.join(dir,'sessions',file),JSON.stringify(session))
 fs.writeFileSync(path.join(dir,'sessions','synthetic.json'),JSON.stringify({...session,mode:'synthetic-gateway-check',humanFeedback:{value:'synthetic'}}))
 const feedback={sessionFile:file,sessionPid:456,source:'direct-user-current-chat',value:'Actual user feedback fixture'}
 const status=()=>JSON.parse(execFileSync(process.execPath,[path.resolve(__dirname,'../tools/partner-npc-p3/observation-status.cjs'),dir],{encoding:'utf8'}))
 fs.writeFileSync(path.join(dir,'feedback',file),JSON.stringify(feedback))
 const mismatched=status();assert.equal(mismatched.manualSessions,1);assert.equal(mismatched.feedbackSessions,0);assert.equal(mismatched.gate,'PENDING')
 feedback.sessionPid=123;fs.writeFileSync(path.join(dir,'feedback',file),JSON.stringify(feedback))
 const bound=status();assert.equal(bound.manualSessions,1);assert.equal(bound.feedbackSessions,1);assert.equal(bound.submittedTurns,2);assert.equal(bound.gate,'PENDING')
 assert.ok(bound.pending.some(p=>p.includes('24 hours')))
 assert.equal(JSON.parse(fs.readFileSync(path.join(dir,'sessions',file))).humanFeedback,null,'sidecar feedback must not rewrite a live raw session')
})
