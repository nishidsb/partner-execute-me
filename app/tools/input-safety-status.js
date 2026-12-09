'use strict'
// Run under the same Windows account. Works without clicking the elevated app.
const fs=require('node:fs'),net=require('node:net'),path=require('node:path')
const defaultRoot=path.join(process.env.APPDATA,'ryza-assistant-app')
let root=defaultRoot;try{root=JSON.parse(fs.readFileSync(path.join(defaultRoot,'data-root.json'),'utf8')).root||root}catch{}
const file=process.argv.find(x=>x.startsWith('--file='))?.slice(7)||path.join(root,'input-health.json')
const health=JSON.parse(fs.readFileSync(file,'utf8'));if(Date.now()-health.at>5000)throw Error('Health file is stale; application is not confirmed running')
const cmd=process.argv.includes('--quit')?'quit':'status'
const local=health.control&&health.control.host==='127.0.0.1'&&Number.isInteger(health.control.port)&&health.control.port>0&&typeof health.control.token==='string'
const s=net.createConnection(local?{host:'127.0.0.1',port:health.control.port}:health.pipe)
s.setTimeout(2500,()=>{s.destroy();process.exitCode=1})
s.on('connect',()=>s.write(local?JSON.stringify({cmd,token:health.control.token})+'\n':cmd+'\n'))
s.on('data',b=>process.stdout.write(b));s.on('error',e=>{console.error(e.message);process.exitCode=1})
