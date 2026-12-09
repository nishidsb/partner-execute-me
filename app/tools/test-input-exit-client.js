'use strict'
// Run from the ordinary-permission test client against the real elevated app.
// Only localhost status/exit are requested. Never prints the per-process token.
const fs=require('node:fs'),net=require('node:net'),path=require('node:path')
const out=process.argv[2]
const expectedVersion=process.argv[3]||require('../package.json').version
if(!out||!path.isAbsolute(out))throw Error('Absolute evidence file required')
const file=path.join(process.env.APPDATA,'ryza-assistant-app','input-health.json')
async function request(health,cmd,token){return new Promise((resolve,reject)=>{
 const socket=net.createConnection({host:'127.0.0.1',port:health.control.port});let raw=''
 socket.setTimeout(2000,()=>{socket.destroy();reject(Error('Local exit control timed out'))})
 socket.on('connect',()=>socket.write(JSON.stringify({cmd,token})+'\n'));socket.on('data',b=>raw+=b);socket.on('error',reject);socket.on('end',()=>{try{resolve(JSON.parse(raw))}catch{reject(Error('Invalid control response'))}})
})}
async function main(){
 let health
 for(let i=0;i<100;i++){try{health=JSON.parse(fs.readFileSync(file,'utf8'));if(health.version===expectedVersion&&health.control?.port&&Date.now()-health.at<5000)break}catch{};await new Promise(r=>setTimeout(r,100))}
 if(health?.version!==expectedVersion||!health.control?.port||Date.now()-health.at>5000)throw Error('Fresh expected-version control endpoint required')
 const bad=await request(health,'quit','deliberately-invalid')
 const status=await request(health,'status',health.control.token)
 if(bad.reason!=='unauthorized'||status.pid!==health.pid||'token' in status.control)throw Error('Control authorization regression')
 const begin=Date.now(),quit=await request(health,'quit',health.control.token)
 const result={at:Date.now(),version:status.version,pid:status.pid,inputHealthy:status.input.available,unauthorizedRejected:true,statusSurvivedInvalidRequest:true,statusHidesToken:true,quitAcknowledged:quit.ok===true,quitAckMs:Date.now()-begin,exitStillRequiresExternalProcessCheck:true}
 fs.writeFileSync(out,JSON.stringify(result,null,2));console.log(JSON.stringify(result));if(!result.quitAcknowledged)process.exitCode=1
}
main().catch(e=>{console.error(e.message);process.exitCode=1})
