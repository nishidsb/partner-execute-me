'use strict'
const {app,BrowserWindow,protocol,net}=require('electron')
const fs=require('node:fs'),path=require('node:path')
const out=process.argv.find(a=>a.startsWith('--out='))?.slice(6)||path.join(__dirname,'../captures/interaction-posture')
protocol.registerSchemesAsPrivileged([{scheme:'aura',privileges:{standard:true,secure:true,supportFetchAPI:true,corsEnabled:true}}])
app.whenReady().then(async()=>{
  try{
    protocol.handle('aura',async request=>{const u=new URL(request.url);return net.fetch('file:///'+decodeURIComponent(u.pathname.replace(/^\//,'')))})
    const win=new BrowserWindow({show:false,width:420,height:540,webPreferences:{backgroundThrottling:false,webSecurity:false}})
    await win.loadFile(path.join(__dirname,'interaction-posture-proof.html'),{query:{dir:path.join(__dirname,'../resources/spine/ryza/crf_skn_002_0005_01'),pet:path.join(__dirname,'../src/renderer/overlay/pet.js')}})
    let result
    for(let i=0;i<100;i++){
      result=await win.webContents.executeJavaScript('window.__postureResult||null')
      if(result)break
      await new Promise(r=>setTimeout(r,500))
    }
    if(!result?.ok)throw Error(result?.error||'proof timed out')
    fs.mkdirSync(out,{recursive:true});fs.writeFileSync(path.join(out,'posture-sheet.png'),Buffer.from(result.sheet.split(',')[1],'base64'));delete result.sheet
    fs.writeFileSync(path.join(out,'posture-result.json'),JSON.stringify(result,null,2))
    console.log(JSON.stringify({ok:true,elapsed:result.elapsed,frames:result.frames.length,out}));app.exit(0)
  }catch(e){console.error(String(e.stack||e));app.exit(1)}
})
