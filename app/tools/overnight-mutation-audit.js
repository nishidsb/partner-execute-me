'use strict'
const fs=require('node:fs'),path=require('node:path'),cp=require('node:child_process')
const root=path.resolve(__dirname,'..'),out=process.argv[2]
if(!out||!path.isAbsolute(out))throw Error('absolute output directory required')
fs.mkdirSync(out,{recursive:true})
const cases=[
 {id:'input-attribution',file:'src/main/inputSource.js',from:"source = e.injected ? (Number(e.tag) === INPUT_TAG ? 'role-injected' : 'other-injected') : 'os-unflagged'",to:"source = 'os-unflagged'",test:'test/round18-overnight.test.js',pattern:'ON01'},
 {id:'old-backShare',file:'src/main/companion/autonomy.js',from:'const backShare = async () => {}',to:"const backShare = async () => { await say('おかえり。') }",test:'test/autonomy.test.js',pattern:'ON05 backShare'},
 {id:'explorer-as-game',file:'src/main/windowIdentity.js',from:'explorer|dwm',to:'dwm',additional:["const GAMES = [","const GAMES = ['explorer',"],test:'test/round18-overnight.test.js',pattern:'ON06｜'},
 {id:'sleep-expiry-wakes',file:'src/main/companion/sleepPolicy.js',from:'rec.sleepArmed || Number(rec.sleepUntil) > now',to:'Number(rec.sleepUntil) > now',test:'test/round18-overnight.test.js',pattern:'ON08｜01:29'}
]
const results=[]
for(const c of cases){
 const file=path.join(root,c.file);let code=fs.readFileSync(file,'utf8')
 if(!code.includes(c.from))throw Error('mutation target missing '+c.id)
 code=code.replace(c.from,c.to);if(c.additional)code=code.replace(...c.additional)
 const preload=path.join(out,c.id+'.cjs')
 fs.writeFileSync(preload,`const Module=require('node:module');const filename=${JSON.stringify(file)};const m=new Module(filename,module);m.filename=filename;m.paths=Module._nodeModulePaths(require('node:path').dirname(filename));require.cache[filename]=m;m._compile(${JSON.stringify(code)},filename);`)
 const r=cp.spawnSync(process.execPath,['--test','--test-reporter=tap','--test-name-pattern='+c.pattern,'--require',preload,path.join(root,c.test)],{encoding:'utf8',timeout:30000,windowsHide:true})
 fs.writeFileSync(path.join(out,c.id+'.tap'),r.stdout+'\n'+r.stderr)
 const caught=r.status!==0&&/^not ok /m.test(r.stdout)
 results.push({id:c.id,mutationApplied:true,expected:'regression fails',exit:r.status,caught,pass:caught})
}
fs.writeFileSync(path.join(out,'mutation-results.json'),JSON.stringify(results,null,2));console.log(JSON.stringify(results));if(results.some(r=>r.pass!==true))process.exitCode=1
