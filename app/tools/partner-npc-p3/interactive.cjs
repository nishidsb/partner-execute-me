'use strict'
// A persistent, isolated manual trial using the production chat shell. No full
// main.js bootstrap, global input hooks, account imports, or screen/mic sensors.
const {app,ipcMain,dialog}=require('electron'),fs=require('node:fs'),path=require('node:path'),http=require('node:http'),{spawn}=require('node:child_process'),{pathToFileURL}=require('node:url'),os=require('node:os')
const {nativeMessages}=require('./transport.cjs'),protocol=require('./protocol.json')
const {sourceManifest,visibleReplyScript}=require('./trial-metadata.cjs')
const root=path.resolve(__dirname,'../..'),primary=process.argv.includes('--primary'),gatewayCheck=process.argv.includes('--gateway-check'),profileArg=process.argv.slice(2).find(a=>!a.startsWith('--'))
const profile=path.resolve(profileArg||path.join(root,'work/partner-npc-p3-20261205',primary?'manual-primary-profile':'manual-profile'))
const relative=path.relative(path.join(root,'work'),profile)
if(!relative||relative.startsWith('..')||path.isAbsolute(relative))throw Error('Isolated profile under work required')
fs.mkdirSync(profile,{recursive:true});app.setPath('userData',path.join(profile,'user-data'));app.setPath('sessionData',path.join(profile,'session-data'));delete process.env.RYZA_API_KEY
app.setName('Partner NPC P3');app.commandLine.appendSwitch('disable-background-networking');app.commandLine.appendSwitch('disable-component-update')
let server,gateway,closing=false,window,assistant,queue=Promise.resolve(),count=0,childLog,primaryProvider,evalModel=protocol.model
const record={schema:'partner-npc-p3-manual-session-v2',openedAt:new Date().toISOString(),bootUptimeSeconds:os.uptime(),pid:process.pid,mode:'manual-trial',submittedTurns:0,completedTurns:0,questionDeliveryReceipts:0,visibleReplyObservations:0,humanFeedback:null,fullDesktopLife:false,sensors:false,sourceManifest:sourceManifest(root),rows:[],counterMeaning:{questionDeliveryReceipts:'Accepted questionReceipt displayed events only; not all replies.',visibleReplyObservations:'Read-only DOM verification of the full current reply in a visible window; not inferred from completion.'}}
const sessionFile=path.join(profile,'sessions',Date.now()+'.json');fs.mkdirSync(path.dirname(sessionFile),{recursive:true})
const save=()=>fs.writeFileSync(sessionFile,JSON.stringify(record,null,2)+'\n'),pause=ms=>new Promise(r=>setTimeout(r,ms))
const note=(kind,data={})=>{record.rows.push({at:Date.now(),kind,...data});save()}
async function close(askFeedback=false){
 if(closing)return;closing=true
 if(askFeedback&&record.completedTurns>0&&window&&!window.isDestroyed()){
  const labels=['自然，能接上前面的话','一般，有明显机械感','不自然或记错了','暂不评价']
  const answer=await dialog.showMessageBox(window,{type:'question',title:'P3 本次试用反馈',message:'这次相处的感觉怎样？',detail:'按你的实际感受选择。没有评价也可以正常退出。',buttons:labels,defaultId:3,cancelId:3})
  if(answer.response!==3)record.humanFeedback={at:new Date().toISOString(),source:'manual-native-dialog',value:labels[answer.response]}
 }
 record.closedAt=new Date().toISOString();record.closedUptimeSeconds=os.uptime();save()
 if(gateway)gateway.close();if(server?.pid&&server.exitCode===null){try{await fetch(protocol.endpoint+'/api/generate',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({model:protocol.model,keep_alive:0}),signal:AbortSignal.timeout(15000)})}catch{}server.kill()}
 app.exit(0)
}
app.on('before-quit',e=>{if(!closing){e.preventDefault();close()}})
app.whenReady().then(async()=>{
 if(primary){
  const initial=path.join(process.env.APPDATA,'ryza-assistant-app'),pointer=path.join(initial,'data-root.json')
  const formalRoot=fs.existsSync(pointer)?JSON.parse(fs.readFileSync(pointer)).root||initial:initial
  const provider=JSON.parse(fs.readFileSync(path.join(formalRoot,'assistant/config.json'))).provider
  if(provider?.type!=='openai'||!provider.model||!provider.baseUrl||!provider.apiKey)throw Error('Configured primary provider is incomplete')
  const models=await import(pathToFileURL(path.join(root,'src/assistant/core/models/index.js')).href);models.setChatFallback(null)
  primaryProvider=models.createProvider(provider);evalModel=provider.model
  record.provider={type:provider.type,model:provider.model,host:new URL(provider.baseUrl).hostname,credentialsInMemoryOnly:true};save()
 }else{
 try{await fetch(protocol.endpoint+'/api/version',{signal:AbortSignal.timeout(1000)});throw Error('P3 model endpoint is already in use; finish the other run first')}catch(e){if(e.message.startsWith('P3 model'))throw e}
 const formal=await fetch('http://127.0.0.1:11434/api/ps').then(r=>r.json());if(formal.models?.length)throw Error('Formal model is busy; manual trial did not start')
 childLog=fs.openSync(path.join(profile,'ollama-'+Date.now()+'.log'),'wx')
 server=spawn(path.join(process.env.LOCALAPPDATA,'Programs/Ollama/ollama.exe'),['serve'],{windowsHide:true,stdio:['ignore',childLog,childLog],env:{...process.env,OLLAMA_HOST:new URL(protocol.endpoint).host,OLLAMA_NUM_PARALLEL:'1',OLLAMA_MAX_LOADED_MODELS:'1',OLLAMA_MAX_QUEUE:'1',OLLAMA_NO_CLOUD:'1',CUDA_VISIBLE_DEVICES:'-1',HIP_VISIBLE_DEVICES:'-1',ROCR_VISIBLE_DEVICES:'-1',GGML_VK_VISIBLE_DEVICES:'-1'}})
 server.on('error',e=>{note('server-error',{error:e.message});close()});record.serverPid=server.pid;save()
 for(let i=0;i<60;i++){try{if((await fetch(protocol.endpoint+'/api/version')).ok)break}catch{}await pause(500);if(i===59)throw Error('P3 model startup timeout')}
 }
 gateway=http.createServer(async(req,res)=>{
  if(req.method!=='POST'||req.url!=='/v1/chat/completions'){res.writeHead(404);res.end();return}
  let body='';for await(const chunk of req){body+=chunk;if(body.length>512000){res.writeHead(413);res.end();return}}
  const id=++count;if(id>40){res.writeHead(429);res.end('Per-session request budget reached');return}
  const work=async()=>{
   const start=Date.now(),opts=JSON.parse(body),controller=new AbortController();res.on('close',()=>{if(!res.writableEnded)controller.abort()})
   res.writeHead(200,{'content-type':'text/event-stream','cache-control':'no-cache'});res.write(': model request queued\n\n')
   const heartbeat=setInterval(()=>{if(!res.destroyed)res.write(': waiting for model response\n\n')},10000)
   try{
    const timeout=setTimeout(()=>controller.abort(),120000)
    let response,data
    try{
     if(primaryProvider){
      const raw=await primaryProvider.chat({messages:opts.messages,tools:opts.tools,maxTokens:Math.min(Number(opts.max_tokens)||768,768),signal:controller.signal})
      response={ok:true};data={done:!!(raw.transport?.sawDone||raw.transport?.sawFinish)&&!raw.transport?.readError,done_reason:raw.finishReason,message:{content:raw.content,reasoning:raw.reasoning,tool_calls:(raw.toolCalls||[]).map(c=>({id:c.id,function:{name:c.name,arguments:c.arguments}}))},prompt_eval_count:raw.usage?.prompt_tokens,eval_count:raw.usage?.completion_tokens}
     }else{
      const request={model:protocol.model,messages:nativeMessages(opts.messages),stream:false,think:false,keep_alive:'2m',options:{...protocol.sampling,num_predict:Math.min(Number(opts.max_tokens)||240,400)},...(opts.tools?.length?{tools:opts.tools}:{})}
      response=await fetch(protocol.endpoint+'/api/chat',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(request),signal:controller.signal});data=await response.json()
     }
    }finally{clearTimeout(timeout)}
    if(!response.ok||!data.done)throw Error(data.error||'Incomplete local model response')
    const calls=(data.message?.tool_calls||[]).map((t,index)=>({index,id:t.id||'native-'+id+'-'+index,type:'function',function:{name:t.function.name,arguments:typeof t.function.arguments==='string'?t.function.arguments:JSON.stringify(t.function.arguments)}}))
    const delta={role:'assistant',content:data.message?.content||'',...(data.message?.reasoning?{reasoning_content:data.message.reasoning}:{}),...(calls.length?{tool_calls:calls}:{})}
    res.write('data: '+JSON.stringify({id:'p3-'+id,choices:[{index:0,delta,finish_reason:null}]})+'\n\n')
    res.write('data: '+JSON.stringify({id:'p3-'+id,choices:[{index:0,delta:{},finish_reason:data.done_reason||(calls.length?'tool_calls':'stop')}],usage:{prompt_tokens:data.prompt_eval_count,completion_tokens:data.eval_count}})+'\n\ndata: [DONE]\n\n');res.end()
    note('model-complete',{request:id,ms:Date.now()-start,promptTokens:data.prompt_eval_count,outputTokens:data.eval_count})
   }catch(e){if(!res.destroyed){res.write('data: '+JSON.stringify({error:{message:e.message}})+'\n\n');res.end()}note('model-error',{request:id,error:e.message})}finally{clearInterval(heartbeat)}
  }
  queue=queue.then(work,work)
 })
 await new Promise(r=>gateway.listen(0,'127.0.0.1',r));const baseUrl='http://127.0.0.1:'+gateway.address().port+'/v1'
 if(gatewayCheck){
  record.mode='synthetic-gateway-check';save()
  const models=await import(pathToFileURL(path.join(root,'src/assistant/core/models/index.js')).href)
  const probe=models.createProvider({type:'openai',model:evalModel,baseUrl,apiKey:''})
  const request={messages:[{role:'system',content:'用中文简短回答，只输出答案。'},{role:'user',content:'二加三等于几？'}],maxTokens:256,signal:AbortSignal.timeout(120000)}
  const result=await probe.chat(request)
  const report={at:new Date().toISOString(),syntheticOnly:true,countsAsNaturalSession:false,provider:record.provider,request:{messages:request.messages,maxTokens:256},result}
  report.passed=!!String(result.content||'').trim()&&result.finishReason==='stop'&&!!result.transport?.sawDone&&!result.transport?.readError
  fs.writeFileSync(path.join(profile,'gateway-check.json'),JSON.stringify(report,null,2)+'\n')
  if(!report.passed)throw Error('Gateway probe did not return complete正文 with a real stop marker')
  note('gateway-check-complete',{finishReason:result.finishReason,contentChars:result.content.length});await close();return
 }
 const core=path.join(profile,'user-data','assistant');fs.mkdirSync(core,{recursive:true})
 const configFile=path.join(core,'config.json'),config=fs.existsSync(configFile)?JSON.parse(fs.readFileSync(configFile)):{}
 Object.assign(config,{currentRole:'p3-ryza',provider:{type:'openai',baseUrl,apiKey:'',model:evalModel,temperature:0.7,reasoningEffort:'none'}});fs.writeFileSync(configFile,JSON.stringify(config,null,2))
 fs.mkdirSync(path.join(core,'roles'),{recursive:true});const roleFile=path.join(core,'roles/p3-ryza.json')
 if(!fs.existsSync(roleFile))fs.writeFileSync(roleFile,JSON.stringify({id:'p3-ryza',name:'莱莎 · P3隔离试用',persona:protocol.persona,replyLang:'zh',worldInfo:[],tools:['remember','recall_memory','forget']},null,2))
 const store=require(path.join(root,'src/main/store'));store.patchGlobal({companion:{apiBaseUrl:baseUrl,apiModel:evalModel,apiKey:'',readReply:false,visionOn:false,hearOn:false,judgeOn:false,stageOn:false,autonomyOn:false,feedbackOn:true}})
 // Observe actual production IPC without substituting the send handler.
 const nativeHandle=ipcMain.handle.bind(ipcMain);ipcMain.handle=(channel,handler)=>nativeHandle(channel,async(event,...args)=>{
  if(channel==='assistant:send'){record.submittedTurns++;if(!record.firstInteractionAt){record.firstInteractionAt=new Date().toISOString();record.firstInteractionUptimeSeconds=os.uptime()}note('user-submitted',{chars:String(args[0]||'').length})}
  const result=await handler(event,...args)
  if(channel==='assistant:send'&&result?.content){
   record.completedTurns++;note('reply-complete',{chars:result.content.length})
   // Observe production DOM after its own done event, without changing text,
   // dispatching display receipts, or treating completion as visibility.
   let visible=false
   for(let i=0;i<24&&window&&!window.isDestroyed();i++){
    if(window.isVisible()&&!window.isMinimized()&&await window.webContents.executeJavaScript(visibleReplyScript(result.content)).catch(()=>false)){visible=true;break}
    await pause(50)
   }
   if(visible){record.visibleReplyObservations++;note('reply-observed-visible',{chars:result.content.length,turnId:result.turnId||null})}
   else note('reply-not-observed-visible',{turnId:result.turnId||null})
  }
  if(channel==='assistant:reply-delivery'&&args[0]?.phase==='displayed'&&result?.ok!==false){record.questionDeliveryReceipts++;note('question-renderer-receipt',{receipt:args[0]})}
  return result
 })
 assistant=require(path.join(root,'src/main/assistant'));await assistant.init({dataRoot:path.join(profile,'user-data'),logDir:path.join(profile,'logs')})
 const models=await import(pathToFileURL(path.join(root,'src/assistant/core/models/index.js')).href);models.setChatFallback(null)
 const registry=await import(pathToFileURL(path.join(root,'src/assistant/core/tools/registry.js')).href);registry.setGate(name=>['remember','recall_memory','forget'].includes(name))
 window=assistant.createWindow();window.setTitle('Partner NPC P3 · 独立试用');window.webContents.once('did-finish-load',()=>{window.setTitle('Partner NPC P3 · 独立试用');window.show()});window.on('close',event=>{if(!closing){event.preventDefault();close(true)}});window.on('closed',()=>close(false))
 window.webContents.session.setPermissionRequestHandler((_wc,permission,reply)=>{note('permission-refused',{permission});reply(false)})
 note('ready',{dataRoot:path.join(profile,'user-data'),baseUrl,sourceVersion:require('../../package.json').version})
 console.log(JSON.stringify({ready:true,profile,sessionFile}))
}).catch(e=>{record.error=e.stack;save();console.error(e);close()})
setTimeout(()=>close(),2*60*60*1000).unref()
