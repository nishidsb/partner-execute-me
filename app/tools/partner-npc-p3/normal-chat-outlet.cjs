'use strict'
// Real assistant host -> final speech plan -> normal renderer speech IPC ->
// production TTS -> real Audio. Synthetic input, never a natural-use session.
const {app,BrowserWindow,ipcMain}=require('electron')
const fs=require('node:fs'),path=require('node:path'),{pathToFileURL}=require('node:url'),crypto=require('node:crypto')
const root=path.resolve(__dirname,'../..'),out=path.resolve(process.argv[2]||''),rel=path.relative(path.join(root,'work'),out)
if(!rel||rel.startsWith('..')||path.isAbsolute(rel)||fs.existsSync(out))throw Error('Fresh isolated output required')
fs.mkdirSync(out,{recursive:true});app.setPath('userData',path.join(out,'user-data'));app.setPath('sessionData',path.join(out,'session-data'))
app.commandLine.appendSwitch('autoplay-policy','no-user-gesture-required');app.commandLine.appendSwitch('disable-background-networking');app.commandLine.appendSwitch('disable-component-update')
delete process.env.RYZA_API_KEY
const report={startedAt:new Date().toISOString(),syntheticOnly:true,countsAsNaturalSession:false,fullDesktopBootstrap:false,diagnosticAudio:false,preparedVoice:false,modelRequestLimit:1,modelCalls:[],events:[],sourceSha256:{},listening:'PENDING'}
report.sourceManifest=require('./trial-metadata.cjs').sourceManifest(root)
for(const f of ['src/main/assistant/index.js','src/main/companion/index.js','src/main/companion/tts.js','src/renderer/overlay/pet.js','src/preload/overlay.js'])report.sourceSha256[f]=crypto.createHash('sha256').update(fs.readFileSync(path.join(root,f))).digest('hex')
let win,companion,bridge,ending=false
const save=()=>fs.writeFileSync(path.join(out,'result.json'),JSON.stringify(report,null,2)+'\n')
const note=(kind,data={})=>{report.events.push({at:Date.now(),kind,...data});save()}
const pause=ms=>new Promise(r=>setTimeout(r,ms))
async function wait(fn,timeout=120000){const start=Date.now();while(Date.now()-start<timeout){if(await fn())return;await pause(50)}throw Error('Normal chat outlet timed out')}
async function finish(code,error){if(ending)return;ending=true;if(error)report.error=error.stack;report.completedAt=new Date().toISOString();report.exitCode=code;save();if(companion)companion.stop();if(win&&!win.isDestroyed())win.destroy();app.exit(code)}
app.whenReady().then(async()=>{
 const initial=path.join(process.env.APPDATA,'ryza-assistant-app'),pointer=path.join(initial,'data-root.json'),formal=fs.existsSync(pointer)?JSON.parse(fs.readFileSync(pointer)).root||initial:initial
 const provider=JSON.parse(fs.readFileSync(path.join(formal,'assistant/config.json'))).provider
 if(!provider?.apiKey)throw Error('Configured primary provider unavailable')
 const status=await fetch('http://127.0.0.1:9886/__profile/status',{signal:AbortSignal.timeout(5000)}).then(r=>r.json())
 if(!status.runToken||!status.loopbackOnly||!status.runtimeLoadedWeightsVerified)throw Error('Isolated TTS server required')
 report.ttsServer={endpoint:status.endpoint,pid:status.processId,modelLoadVerified:true,shared9880Touched:false}
 const store=require(path.join(root,'src/main/store'))
 const settings={ttsMode:'api',ttsProvider:'gptsovits',ttsBaseUrl:'http://127.0.0.1:9886',ttsLocalPreferred:true,gsvBaseUrl:'http://127.0.0.1:9886',ttsRefAudio:status.reference.path,ttsPromptText:status.qualityRecipe.prompt_text,ttsPromptLang:status.qualityRecipe.prompt_lang,ttsTextLang:'zh',replyLang:'zh',readReply:true,petSound:false,visionOn:false,hearOn:false,stageOn:false,autonomyOn:false,localLlmOn:false,sovitsOn:false,indexTtsOn:false,subtitleOn:false,petVrmaActs:[],petPaused:true,reactionMode:'silent'}
 store.patchGlobal({companion:settings})
 const role={id:'p3-native-chat',name:'莱莎',persona:require('./protocol.json').persona,replyLang:'zh',worldInfo:[],tools:[],voice:{tts:'api'},visual:{mode:'still',image:''}}
 require(path.join(root,'src/main/companion/character')).save([role])
 const dataRoot=path.join(out,'user-data'),coreDir=path.join(dataRoot,'assistant');fs.mkdirSync(path.join(coreDir,'roles'),{recursive:true})
 fs.writeFileSync(path.join(coreDir,'config.json'),JSON.stringify({currentRole:role.id,provider:{type:'mock',model:'fixture',apiKey:''},languageGuard:false}))
 fs.writeFileSync(path.join(coreDir,'roles',role.id+'.json'),JSON.stringify(role))
 ipcMain.handle('overlay:init',()=>({cfg:{ui:{},wallpaper:{type:'desktop'}}}))
 ipcMain.handle('pet:state',()=>{const b=win.getBounds();return{visible:true,pos:{x:b.x+390,y:b.y+460},char:role}})
 ipcMain.handle('companion:settings',()=>settings);ipcMain.handle('pet:voice-clips',()=>[]);ipcMain.handle('companion:hear-state',()=>({on:false}));ipcMain.handle('pet:chat-focus',()=>true)
 bridge=require(path.join(root,'src/main/petBridge'))
 ipcMain.on('pet:delivery',(_event,payload)=>{note('delivery',payload);bridge.deliveryAck(payload)})
 ipcMain.on('pet:voice-done',(_event,payload)=>{note('voice-done',payload);bridge.voiceDone(payload)})
 ipcMain.on('overlay:renderer-error',(_event,kind,message)=>note('renderer-report',{reportKind:kind,message:String(message).slice(0,800)}))
 companion=require(path.join(root,'src/main/companion'));companion.registerSpeechIpc()
 const broadcast=(channel,payload)=>{note('broadcast',{channel,payload});if(win&&!win.isDestroyed())win.webContents.send(channel,payload)}
 companion.setOverlayBroadcast(broadcast)
 const assistant=require(path.join(root,'src/main/assistant'));await assistant.init({dataRoot,logDir:path.join(out,'logs'),bcast:broadcast})
 const core=p=>import(pathToFileURL(path.join(root,'src/assistant/core',p)).href)
 const models=await core('models/index.js');models.setChatFallback(null)
 const config=await core('config.js');config.getConfig().provider={...provider}
 const {session}=assistant.getSession(role.id)
 const reload=session.reloadProvider.bind(session)
 session.reloadProvider=()=>{reload();const chat=session.provider.chat.bind(session.provider);session.provider.chat=async opts=>{
  if(report.modelCalls.length>=1)throw Error('One model request limit reached')
  const row={messages:opts.messages,startedAt:new Date().toISOString()};report.modelCalls.push(row);save()
  row.response=await chat({...opts,maxTokens:768,signal:AbortSignal.timeout(120000)});row.completedAt=new Date().toISOString();save();return row.response
 }}
 session.reloadProvider()
 win=new BrowserWindow({title:'Partner NPC P3 · 正常聊天语音链',show:true,width:780,height:600,backgroundColor:'#181c24',webPreferences:{preload:path.join(root,'src/preload/overlay.js'),contextIsolation:true,nodeIntegration:false,backgroundThrottling:false}})
 win.webContents.setAudioMuted(false);win.webContents.session.setPreloads([path.join(root,'work/tts-09837-onset-input-preload.cjs')]);win.webContents.session.setPermissionRequestHandler((_wc,p,reply)=>{note('permission-refused',{permission:p});reply(false)})
 win.webContents.on('console-message',(_event,level,message)=>{if(message.startsWith('P3_NORMAL ')){try{note('media',JSON.parse(message.slice(10)))}catch{}}else if(level>=2)note('console',{level,message:message.slice(0,600)})})
 await win.loadFile(path.join(root,'src/renderer/overlay/index.html'));win.show();win.focus()
 await wait(()=>win.webContents.executeJavaScript("document.getElementById('petStage')?.hidden===false"),12000)
 await win.webContents.executeJavaScript(`(()=>{const play=HTMLMediaElement.prototype.play;HTMLMediaElement.prototype.play=function(...args){for(const name of ['playing','ended','error'])this.addEventListener(name,e=>console.log('P3_NORMAL '+JSON.stringify({event:name,isTrusted:e.isTrusted,currentTime:this.currentTime,volume:this.volume,muted:this.muted,src:this.currentSrc})));return play.apply(this,args)}})()`)
 report.window={visible:win.isVisible(),muted:win.webContents.isAudioMuted(),offscreen:win.webContents.isOffscreen()}
 report.userText='我喜欢绿茶，现在请只用一句短话回应。';report.reply=await assistant.send(report.userText)
 if(report.modelCalls.length!==1)throw Error('The actual primary request was not observed; cannot pass this layer')
 await wait(()=>report.events.some(e=>e.kind==='media'&&e.event==='playing'&&e.isTrusted))
 report.display=await win.webContents.executeJavaScript("({text:document.getElementById('petBubble').innerText,hidden:document.getElementById('petBubble').hidden,visibility:document.visibilityState})")
 fs.writeFileSync(path.join(out,'playing.png'),(await win.webContents.capturePage()).toPNG())
 await wait(()=>report.events.some(e=>e.kind==='media'&&e.event==='ended'&&e.isTrusted&&!e.muted&&e.volume>0))
 if(!report.window.visible||report.window.muted||report.window.offscreen||report.display.hidden||!report.display.text)throw Error('Visible normal speech handoff missing')
 report.normalHandoffPassed=true;save();await pause(6000);await finish(0)
}).catch(error=>finish(1,error))
setTimeout(()=>finish(1,Error('Normal speech 180-second deadline')),180000).unref()
