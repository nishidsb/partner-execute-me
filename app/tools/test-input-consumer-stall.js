'use strict'
// Bounded real-process input-source test. No injected input, GUI, or model calls.
const fs=require('node:fs'),path=require('node:path'),{performance}=require('node:perf_hooks')
const source=require(process.argv[3]&&!process.argv[3].startsWith('--')?process.argv[3]:'../src/main/inputSource')
const out=process.argv[2];if(!out||!path.isAbsolute(out))throw Error('Absolute evidence file required')
const wait=ms=>new Promise(r=>setTimeout(r,ms));const rows=[]
source.singleton.on('snapshot',s=>rows.push({at:Date.now(),available:s.available,workerId:s.workerId,health:s.health,unknown:s.unknownSeq,delivery:s.native?.deliverySeq}))
async function main(){
 try{
  source.start();for(let i=0;i<60&&(!source.singleton.snapshot().available||!source.singleton.snapshot().native);i++)await wait(50)
  const before=source.singleton.snapshot();if(!before.available)throw Error('Input source did not start')
  const begin=performance.now();while(performance.now()-begin<2100){}
  await wait(250);const short=source.singleton.snapshot()
  const shortPass=short.available&&short.workerId===before.workerId&&short.health.pid===before.health.pid&&short.unknownSeq>before.unknownSeq
  if(process.argv.includes('--short')){const result={shortStallMs:2100,shortRecoveredWithoutRestart:shortPass,beforeWorker:before.workerId,afterWorker:short.workerId,reason:short.health.reason,pass:shortPass,rows};fs.writeFileSync(out,JSON.stringify(result,null,2));console.log(JSON.stringify({...result,rows:undefined}));if(!result.pass)process.exitCode=1;return}
  const longBegin=performance.now();while(performance.now()-longBegin<11200){}
  await wait(500);const long=source.singleton.snapshot(),restart=source.start()
  const result={at:Date.now(),noInputInjection:true,shortStallMs:2100,shortRecoveredWithoutRestart:shortPass,shortUnknownInvalidatesOldAction:short.unknownSeq>before.unknownSeq,longStallMs:11200,longDetached:!long.available,automaticRestartRefused:restart===false,beforeWorker:before.workerId,afterShortWorker:short.workerId,longReason:long.health.reason,pass:shortPass&&!long.available&&restart===false,rows}
  fs.writeFileSync(out,JSON.stringify(result,null,2));console.log(JSON.stringify({...result,rows:undefined}));if(!result.pass)process.exitCode=1
 }finally{source.stop()}
}
main().catch(e=>{console.error(e);process.exitCode=1})
