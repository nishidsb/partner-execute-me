'use strict'
// Three seconds, no input injection, no UI/model workload. Quantify Win32/Node
// wall-clock sampling skew before choosing the validation tolerance.
const {spawn}=require('node:child_process'),path=require('node:path'),{randomUUID}=require('node:crypto'),readline=require('node:readline'),fs=require('node:fs')
const rows=[],start=Date.now(),p=spawn(path.join(__dirname,'../src/main/resources/input-source-win.exe'),[randomUUID()],{windowsHide:true,stdio:['pipe','pipe','ignore']})
readline.createInterface({input:p.stdout}).on('line',line=>{try{const e=JSON.parse(line);rows.push({type:e.type,lagMs:Date.now()-e.at,at:e.at,pumpAgeMs:e.pumpAgeMs})}catch{}})
p.stdin.on('error',()=>{});const lease=setInterval(()=>p.stdin.write('h\n'),150),stop=setTimeout(()=>p.stdin.end('q\n'),3000)
p.on('exit',code=>{clearInterval(lease);clearTimeout(stop);const sample=rows.filter(e=>e.type==='sample'),result={code,elapsedMs:Date.now()-start,min:Math.min(...sample.map(e=>e.lagMs)),max:Math.max(...sample.map(e=>e.lagMs)),negative:sample.filter(e=>e.lagMs<0).length,samples:sample.length,rows};fs.writeFileSync(process.argv[2],JSON.stringify(result,null,2));console.log(JSON.stringify({...result,rows:undefined}))})
