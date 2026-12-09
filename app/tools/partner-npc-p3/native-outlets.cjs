'use strict'
// Explicit P3 visible/audible run. This is not the full desktop bootstrap.
const {app,BrowserWindow,ipcMain,protocol}=require('electron')
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto')
const root=path.resolve(__dirname,'../..'),out=path.resolve(process.argv[2]||path.join(root,'work/partner-npc-p3-20261205/native-run01'))
const relative=path.relative(path.join(root,'work'),out)
if(!relative||relative.startsWith('..')||path.isAbsolute(relative)||fs.existsSync(out))throw Error('Fresh isolated output required')
fs.mkdirSync(out,{recursive:true});app.setPath('userData',path.join(out,'user-data'));app.setPath('sessionData',path.join(out,'session-data'))
app.setName('Partner NPC P3');app.commandLine.appendSwitch('autoplay-policy','no-user-gesture-required')
app.commandLine.appendSwitch('disable-background-networking');app.commandLine.appendSwitch('disable-component-update')
protocol.registerSchemesAsPrivileged([{scheme:'aura',privileges:{standard:true,secure:true,supportFetchAPI:true,stream:true}}])
const bundleArg=process.argv.find(a=>a.startsWith('--bundle=')),bundle=bundleArg?JSON.parse(fs.readFileSync(path.resolve(bundleArg.slice(9)))):null
const sha=b=>crypto.createHash('sha256').update(b).digest('hex'),audio=bundle?.audio?.path||path.join(root,'work/tts-09836-profile-t6-client/sample-3.wav')
const report={schema:'partner-npc-p3-native-outlets-v1',startedAt:new Date().toISOString(),processId:process.pid,fullApplicationBootstrap:false,visible:true,offscreen:false,outputMuted:false,newSynthesisRequests:0,modelRequests:0,permissionRequests:[],rows:[],sources:{},audio:{path:audio,sha256:sha(fs.readFileSync(audio)),script:'この話、もう少し一緒に考えてみたいな。',caption:'这个话题，我还想和你一起想一想。',origin:'previous real local GPT-SoVITS output, reused without resynthesis'},humanListeningVerdict:'PENDING',limits:['Trusted playing/ended is device-route evidence, not proof of human audibility or listening quality.','Isolated production overlay/preload/bridge only; full desktop life, input coexistence and natural companionship remain separate.']}
for(const p of ['src/renderer/overlay/index.html','src/renderer/overlay/pet.js','src/preload/overlay.js','src/main/petBridge.js'])report.sources[p]=sha(fs.readFileSync(path.join(root,p)))
if(bundle){
 report.audio={...bundle.audio,sha256:sha(fs.readFileSync(audio))};report.upstreamSynthesis=bundle.synthesis
 report.voiceMode='production-explicit-diagnostic-outlet'
 report.limits.push('Upstream fresh synthesis and full-file diagnostic playback are separate steps. The normal assistant automatic TTS handoff is not exercised; prepared narration permits only a single speech unit.')
}
let win,bridge,closing=false
const record=(kind,data={})=>report.rows.push({at:Date.now(),kind,...data}),pause=ms=>new Promise(r=>setTimeout(r,ms))
const save=()=>fs.writeFileSync(path.join(out,'result.json'),JSON.stringify(report,null,2)+'\n')
async function wait(fn,ms=12000){const started=Date.now();while(Date.now()-started<ms){if(await fn())return;await pause(40)}throw Error('Native outlet condition timeout')}
async function state(){return win.webContents.executeJavaScript("(()=>{const b=document.getElementById('petBubble');return{hidden:b.hidden,text:b.innerText,visibility:document.visibilityState,rect:b.getBoundingClientRect().toJSON()}})()")}
async function finish(code,error){if(closing)return;closing=true;if(error)report.error=error.stack||String(error);report.completedAt=new Date().toISOString();report.exitCode=code;report.loadedInputModules=Object.keys(require.cache).filter(p=>/[\\/]src[\\/]main[\\/](?:inputSource|cua|indepInput|mouse)[.\\/]/.test(p));save();if(bridge){bridge.attach({});bridge.setContinuity(null)}if(win&&!win.isDestroyed())win.destroy();app.exit(code)}
app.whenReady().then(async()=>{
 const store=require(path.join(root,'src/main/store'));store.patchGlobal({companion:{ttsMode:'api',petSound:false,readReply:true}})
 bridge=require(path.join(root,'src/main/petBridge'));bridge.setContinuity({outputContext:()=> 'p3-isolated-role',userSleepActive:()=>false})
 const cfg={petVrmaActs:[],readReply:true,petSound:false,petBubbleScale:1,petFontScale:1,petPaused:true,reactionMode:'silent'}
 ipcMain.handle('overlay:init',()=>({cfg:{ui:{},wallpaper:{type:'desktop'}}}));ipcMain.handle('pet:state',()=>{
  const bounds=win.getBounds()
  return{visible:true,pos:{x:bounds.x+Math.round(bounds.width/2),y:bounds.y+bounds.height-140},char:{id:'p3-native',name:'莱莎',visual:{mode:'still',image:''}}}
 })
 ipcMain.handle('companion:settings',()=>cfg);ipcMain.handle('pet:voice-clips',()=>[]);ipcMain.handle('companion:hear-state',()=>({on:false}))
 ipcMain.handle('pet:chat-focus',()=>({ok:true,isolatedFixture:true}))
 for(const ch of ['companion:speak','companion:speakBatch','companion:tts'])ipcMain.handle(ch,()=>{report.newSynthesisRequests++;throw Error('Unexpected synthesis')})
 ipcMain.on('overlay:renderer-error',(_e,kind,message)=>record('renderer-report',{reportKind:kind,message:String(message).slice(0,1000)}))
 ipcMain.on('pet:delivery',(event,payload)=>{if(event.sender!==win.webContents)return;record('delivery',payload);bridge.deliveryAck(payload)})
 ipcMain.on('pet:voice-done',(event,payload)=>{if(event.sender!==win.webContents)return;record('voice-done',payload);bridge.voiceDone(payload)})
 protocol.handle('aura',async request=>new URL(request.url).pathname==='/p3-voice.wav'?new Response(fs.readFileSync(audio),{headers:{'content-type':'audio/wav'}}):new Response('',{status:404}))
 win=new BrowserWindow({title:'Partner NPC P3 · 隔离显示与语音验证',show:true,width:780,height:600,backgroundColor:'#181c24',webPreferences:{preload:path.join(root,'src/preload/overlay.js'),contextIsolation:true,nodeIntegration:false,backgroundThrottling:false}})
 win.webContents.setAudioMuted(false)
 win.webContents.session.setPreloads([path.join(root,'work/tts-09837-onset-input-preload.cjs')])
 win.webContents.session.setPermissionRequestHandler((_wc,permission,reply)=>{report.permissionRequests.push(permission);reply(false)})
 win.webContents.session.webRequest.onBeforeRequest((details,reply)=>{const blocked=!['file:','aura:','devtools:','chrome-devtools:'].includes(new URL(details.url).protocol);if(blocked)record('blocked-network',{url:details.url});reply({cancel:blocked})})
 win.webContents.on('console-message',(_e,level,message)=>{if(message.startsWith('P3_MEDIA ')){try{record('media',JSON.parse(message.slice(9)))}catch{}}else if(level>=2)record('console',{level,message:message.slice(0,800)})})
 bridge.attach({bcast:(channel,payload)=>{record('command',{channel,payload});win.webContents.send(channel,payload)}})
 await win.loadFile(path.join(root,'src/renderer/overlay/index.html'));await wait(async()=>(await state()).visibility==='visible')
 win.setTitle('Partner NPC P3 · 隔离显示与语音验证')
 win.show();win.focus()
 await wait(()=>win.webContents.executeJavaScript("document.getElementById('petStage')?.hidden === false"))
 // Observe actual media events, without replacing Audio or dispatching events.
 await win.webContents.executeJavaScript(`(()=>{const play=HTMLMediaElement.prototype.play;HTMLMediaElement.prototype.play=function(...args){for(const name of ['playing','ended','error'])this.addEventListener(name,e=>console.log('P3_MEDIA '+JSON.stringify({event:name,isTrusted:e.isTrusted,t:performance.now(),currentTime:this.currentTime,volume:this.volume,muted:this.muted})),{capture:true});return play.apply(this,args)}})()`)
 report.window={visible:win.isVisible(),offscreen:win.webContents.isOffscreen(),audioMuted:win.webContents.isAudioMuted(),rendererPid:win.webContents.getOSProcessId()};save()
 if(!report.window.visible||report.window.offscreen||report.window.audioMuted)throw Error('Visible unmuted native window required')
 const modelFile=bundle?.modelText?.file||path.join(root,'work/partner-npc-p3-20261205/model-run03/seed-17/user-a/turns.json')
 const turn=bundle?bundle.modelText:JSON.parse(fs.readFileSync(modelFile)).find(r=>r.id==='A05'&&r.result?.content)
 if(!turn)throw Error('Expected retained real model A05 output')
 report.modelText={file:modelFile,id:turn.id,text:bundle?turn.text:turn.result.content,sourceSha256:sha(fs.readFileSync(modelFile))}
 report.modelText.inline=bridge.extractInlineAct(report.modelText.text)
 report.textReceipt=await bridge.preparedSay({script:report.modelText.inline.text,speech:false,awaitDisplay:true,source:'p3-real-model-native'})
 report.textState=await state();fs.writeFileSync(path.join(out,'model-text.png'),(await win.webContents.capturePage()).toPNG())
 if(!report.textReceipt.displayed||report.textState.hidden||!report.textReceipt.said||report.textState.text!==report.textReceipt.said||/\[action:/.test(report.textState.text))throw Error('Real model text was not confirmed cleanly by production renderer')
 save();await pause(12000)
 report.voiceReceipt=bundle
  ?await bridge.diagnosticSay({script:report.audio.script,speech:true,vol:0.35,awaitDisplay:true,source:'p3-fresh-audio-diagnostic',diagnosticAudio:'aura://isolated/p3-voice.wav'})
  :await bridge.preparedSay({script:report.audio.script,speech:true,vol:0.35,awaitDisplay:true,source:'p3-audible-native'},{url:'aura://isolated/p3-voice.wav',speed:1,caption:report.audio.caption})
 await wait(()=>bridge.deliveryStatus(report.voiceReceipt.seq).displayed===true);report.voiceDelivery=bridge.deliveryStatus(report.voiceReceipt.seq)
 await wait(()=>report.rows.some(r=>r.kind==='media'&&r.event==='playing'&&r.isTrusted));report.voiceState=await state();fs.writeFileSync(path.join(out,'voice-playing.png'),(await win.webContents.capturePage()).toPNG())
 await wait(()=>bridge.voiceOutcome(report.voiceReceipt.seq).status==='ended');report.voiceOutcome=bridge.voiceOutcome(report.voiceReceipt.seq)
 if(!report.voiceDelivery.displayed||report.voiceState.text!==report.audio.caption||!report.rows.some(r=>r.kind==='media'&&r.event==='ended'&&r.isTrusted&&!r.muted&&r.volume>0))throw Error('Visible caption/unmuted trusted completion missing')
 report.nativeTransportVerdict='PASS';report.humanListeningVerdict='PENDING_USER_FEEDBACK';save()
 // Leave time for a real screenshot and human observation, then release the window.
 await pause(30000);await finish(0)
}).catch(e=>finish(1,e))
setTimeout(()=>finish(1,Error('Native probe 90 second deadline')),90000).unref()
