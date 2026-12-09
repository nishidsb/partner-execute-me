'use strict'
// Bounded native regression of the application's own input engine and own test
// window. Only test-surface coordinates are used; no user account/data is touched.
const {app,BrowserWindow,ipcMain,globalShortcut,screen}=require('electron')
const fs=require('node:fs'),path=require('node:path')
const out=process.argv[2]
if(!out||!path.isAbsolute(out))throw Error('Absolute evidence directory required')
fs.mkdirSync(out,{recursive:true});app.setPath('userData',path.join(out,'user-data'))
const source=require('../src/main/inputSource'),cua=require('../src/main/cua')
let win,safety,timer,step='startup';const rows=[],results=[],counts={}
const wait=ms=>new Promise(r=>setTimeout(r,ms))
function record(type,data={}){const e={at:Date.now(),type,step,...data};rows.push(e);fs.appendFileSync(path.join(out,'window-timeline.jsonl'),JSON.stringify(e)+'\n')}
function state(){return {counts:structuredClone(counts),source:source.singleton.snapshot()}}
ipcMain.on('input-event',(_e,e)=>{counts[step]||={};counts[step][e.type]=(counts[step][e.type]||0)+1;record('window-event',{event:e})})
const deadline=setTimeout(()=>{record('deadline');app.quit()},process.argv.includes('--takeover')?240000:120000)
app.whenReady().then(async()=>{
 safety=require('../src/main/inputSafety').create({app,input:source,cua,shortcuts:globalShortcut,dir:app.getPath('userData'),log:m=>record('health',{message:m})});safety.start();safety.register()
 win=new BrowserWindow({width:700,height:470,title:'Partner 输入候选隔离验证',show:true,alwaysOnTop:true,webPreferences:{nodeIntegration:true,contextIsolation:false}})
 await win.loadURL('data:text/html;charset=utf-8,'+encodeURIComponent(`<body style="font:20px sans-serif;background:#eef4fa;padding:25px"><h3>输入候选隔离验证</h3><p>可先手动单击、双击、拖拽，再点开始并暂停移动约5秒。120秒自动关闭；Ctrl+Alt+Shift+F12 随时退出。</p><button id="target" style="width:300px;height:80px">单击 / 双击 / 拖拽测试区域</button><button id="start">开始自动验证</button><p id="state">等待开始</p><script>const {ipcRenderer}=require('electron');const t=document.querySelector('#target');for(const type of ['pointerdown','pointerup','click','dblclick','pointermove'])t.addEventListener(type,e=>{ipcRenderer.send('input-event',{type,detail:e.detail,timeStamp:e.timeStamp});document.querySelector('#state').textContent=type+' · '+e.detail});t.addEventListener('pointerdown',e=>t.setPointerCapture(e.pointerId));document.querySelector('#start').onclick=()=>ipcRenderer.send('start-native');</script>`))
 win.show();win.focus();source.start()
 timer=setInterval(()=>record('sample',state()),1000)
 for(let i=0;i<40&&!source.singleton.snapshot().available;i++)await wait(50)
 if(!source.singleton.snapshot().available)throw Error('Input monitor unavailable')
 const initial=state();record('ready',{pid:process.pid,healthFile:safety.file})
 if(process.argv.includes('--manual')||process.argv.includes('--takeover')){step='manual';await new Promise(resolve=>ipcMain.once('start-native',resolve));await wait(800)}
 else{
  let quiet=false
  for(let i=0;i<100;i++){const s=source.singleton.snapshot();if(s.available&&s.native&&!s.native.humanButtons&&!s.native.humanModifiers&&(s.humanIdleMs??s.quietMs)>=1000){quiet=true;break}await wait(100)}
  if(!quiet)throw Error('User still active: bounded test did not inject')
 }
 const rect=await win.webContents.executeJavaScript('JSON.stringify(document.querySelector("button").getBoundingClientRect())'),r=JSON.parse(rect),b=win.getContentBounds()
 const point=screen.dipToScreenPoint({x:Math.round(b.x+r.x+r.width/2),y:Math.round(b.y+r.y+r.height/2)})
 const x=point.x,y=point.y,expectedHwnd=String(win.getNativeWindowHandle().readBigUInt64LE())
 if(!process.argv.includes('--manual')&&!process.argv.includes('--takeover')){await cua._call('windows',{includeHidden:true});await cua._call('focus',{hwnd:Number(expectedHwnd)})}
 await wait(200)
 if(process.argv.includes('--takeover')){
  for(const n of [3,2,1]){await win.webContents.executeJavaScript('document.querySelector("#state").textContent='+JSON.stringify('还有 '+n+' 秒开始自动拖拽，请等按钮开始移动'));await wait(1000)}
  await win.webContents.executeJavaScript('document.querySelector("#state").textContent="正在自动拖拽：现在亲手移动鼠标接管"')
  step='physical-takeover';counts[step]={}
  const before=state(),startedAt=Date.now();let firstHumanAt=0,rejectedAt=0,error=''
  const off=source.singleton.on('snapshot',s=>{if(!firstHumanAt&&s.humanSeq>before.source.humanSeq)firstHumanAt=Date.now()})
  try{await cua._call('drag',{expectedHwnd,x1:x-90,y1:y,x2:x+90,y2:y,durationMs:5000})}catch(e){error=e.message;rejectedAt=Date.now()}
  off();const atRejection=state();await wait(300);const after=state()
  const result={op:step,startedAt,firstHumanAt,rejectedAt,error,before,atRejection,after,sourceToYieldMs:firstHumanAt&&rejectedAt?rejectedAt-firstHumanAt:null,pass:/新的用户接管/.test(error),physicalExperience:'requires independent user confirmation',modelRequests:0}
  fs.writeFileSync(path.join(out,'takeover-result.json'),JSON.stringify(result,null,2));record('finished',{pass:result.pass});await wait(100);safety.quit();return
 }
 for(const op of ['single','double','drag']){
  step=op;counts[op]={};await wait(700)
  const before=state()
  try{
   await cua._call(op==='drag'?'drag':'click',op==='drag'?{expectedHwnd,x1:x,y1:y,x2:x+60,y2:y,durationMs:500}:{expectedHwnd,x,y,count:op==='double'?2:1,delay:60})
   await wait(150);const c=counts[op],n=op==='double'?2:1
   const pass=c.pointerdown===n&&c.pointerup===n&&(op==='drag'?(c.pointermove>=6):(c.click===n&&(c.dblclick||0)===(op==='double'?1:0)))
   results.push({op,pass,before,after:state()})
  }catch(e){results.push({op,pass:false,error:e.message,before,after:state()})}
 }
 step='source-failure';const before=state();source.stop('bounded-probe-source-failure');await wait(60);let error='';try{await cua._call('click',{x,y})}catch(e){error=e.message}
 results.push({op:step,pass:/输入来源未知/.test(error),error,before,after:state()})
 const result={at:Date.now(),initial,results,physicalExperience:'INCOMPLETE: requires independent user feedback',fullApplication:'NOT_RUN',modelRequests:0,pass:results.every(r=>r.pass)}
 fs.writeFileSync(path.join(out,'window-results.json'),JSON.stringify(result,null,2));record('finished',{pass:result.pass});app.exitCode=result.pass?0:1
 await wait(250);safety.quit()
}).catch(e=>{record('fatal',{error:e.stack});fs.writeFileSync(path.join(out,'window-error.txt'),e.stack);app.quit()})
app.on('before-quit',()=>{clearTimeout(deadline);clearInterval(timer);source.stop();cua.stop();if(safety)safety.stop();globalShortcut.unregisterAll();record('stopped')})
app.on('window-all-closed',()=>app.quit())
