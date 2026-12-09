'use strict'
// Short, serial, no input injection and no model requests. Never launches Partner.
const fs=require('node:fs'),path=require('node:path'),{spawn}=require('node:child_process'),{randomUUID}=require('node:crypto'),readline=require('node:readline'),{performance}=require('node:perf_hooks')
const out=process.argv[2];if(!out||!path.isAbsolute(out))throw Error('absolute evidence directory required');fs.mkdirSync(out,{recursive:true})
const exe=path.join(__dirname,'../src/main/resources/input-source-win.exe'),wait=ms=>new Promise(r=>setTimeout(r,ms))
async function phase(mode){
 const start=performance.now(),rows=[],child=spawn(exe,[randomUUID()],{windowsHide:true,stdio:['pipe','pipe','pipe']})
 let exitCode=null,exited=false,peakAge=0,peakWork=0,samples=0
 const lines=readline.createInterface({input:child.stdout});lines.on('line',line=>{let e;try{e=JSON.parse(line)}catch{rows.push({type:'truncated-frame-at-exit',bytes:line.length});return}rows.push({receivedAt:Date.now(),...e});if(e.type==='sample'){samples++;peakAge=Math.max(peakAge,e.maxAgeMs);peakWork=Math.max(peakWork,e.maxWorkUs)}})
 child.stdin.on('error',()=>{});child.on('exit',code=>{exitCode=code;exited=true})
 const lease=setInterval(()=>{if(!exited)child.stdin.write('h\n')},150)
 const kill=setTimeout(()=>{if(!exited)child.kill()},55000)
 for(let i=0;i<20&&!rows.some(e=>e.type==='ready')&&!exited;i++)await wait(50)
 if(!rows.some(e=>e.type==='ready'))throw Error('native helper did not initialize')
 await wait(600)
 if(mode==='blocked-js'){
  const until=performance.now()+2100;while(performance.now()<until){}
 }else if(mode==='lost-reader'){
  child.stdout.pause();for(let i=0;i<450&&!exited;i++)await wait(100);child.stdout.resume()
 }else{await wait(500);child.stdin.end('q\n')}
 clearInterval(lease)
 for(let i=0;i<40&&!exited;i++)await wait(50)
 clearTimeout(kill);if(!exited){child.kill();throw Error('native helper outlived bounded phase '+mode)}
 const result={mode,exitCode,samples,maxCallbackWorkUs:peakWork,maxDispatchAgeMs:peakAge,elapsedMs:performance.now()-start,pass:mode==='normal-stop'?exitCode===0:mode==='blocked-js'?exitCode===1:exitCode===3,observedPhysicalActions:'not independently confirmed',noInjection:true}
 fs.writeFileSync(path.join(out,mode+'.json'),JSON.stringify({result,rows},null,2));return result
}
(async()=>{const results=[];const modes=process.argv[3]?[process.argv[3]]:['normal-stop','blocked-js','lost-reader'];for(const mode of modes)results.push(await phase(mode));fs.writeFileSync(path.join(out,'native-lifecycle-results.json'),JSON.stringify(results,null,2));console.log(JSON.stringify(results));if(results.some(x=>!x.pass))process.exitCode=1})().catch(e=>{console.error(e);process.exitCode=1})
