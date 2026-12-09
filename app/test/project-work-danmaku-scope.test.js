'use strict'

// Execute the real bridge, preload and both danmaku renderers with synthetic
// IPC, animation frames and DOM nodes. Nothing opens a window or a device.
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),vm=require('node:vm')
const flush=()=>new Promise(resolve=>setImmediate(resolve))
function deferred(){let resolve;const promise=new Promise(r=>{resolve=r});return{promise,resolve}}
const capability=(sourceBound=true)=>({seq:7,deliveryKey:'synthetic-project-work-delivery-key',...(sourceBound?{sourceBound:true}:{})})

test('danmaku preload forwards its exact source-validation capability to the host',async()=>{
 let exposed;const calls=[]
 vm.runInNewContext(fs.readFileSync(path.join(__dirname,'../src/preload/danmaku.js'),'utf8'),{require:name=>{assert.equal(name,'electron');return{contextBridge:{exposeInMainWorld:(key,value)=>{assert.equal(key,'dk');exposed=value}},ipcRenderer:{on(){},send(){},invoke:(channel,payload)=>{calls.push({channel,payload});return Promise.resolve(true)}}}}})
 assert.equal(typeof exposed.deliveryCurrent,'function');const c=capability();assert.equal(await exposed.deliveryCurrent(c),true);assert.equal(calls[0].channel,'pet:delivery-current');assert.equal(calls[0].payload,c)
})
test('actual pet bridge preserves sourceBound metadata on its danmaku packet without sending a function',async()=>{
 const packets=[],commands=[],module={exports:{}}
 const sandbox={module,__dirname:path.resolve(__dirname,'../src/main'),Date,Promise,URL,setTimeout:()=>({unref(){}}),clearTimeout(){},
  require:name=>name==='./store'?{get:()=>({global:{companion:{}}})}:name==='./logger'?{log(){}}:name==='electron'?{}:name==='./danmaku'?{isOn:()=>true,say:(text,delivery)=>packets.push({text,delivery})}:name==='./companion/presenceClaims'?{claimsReturn:()=>false}:name==='./companion/expressionDelivery'?{singleton:{record(){}}}:require(name)}
 vm.runInNewContext(fs.readFileSync(path.join(__dirname,'../src/main/petBridge.js'),'utf8'),sandbox,{filename:'production-source-bound-danmaku-bridge.js'})
 const bridge=module.exports;bridge.attach({bcast:(_channel,command)=>commands.push(command)})
 await bridge.invoke('pet_say',{script:'合成项目话题。',speech:false,sourceCurrent:()=>true})
 assert.equal(commands[0].sourceBound,true);assert.equal(packets.length,1);assert.equal(packets[0].delivery.sourceBound,true);assert.equal(packets[0].delivery.seq,commands[0].seq);assert.equal(packets[0].delivery.deliveryKey,commands[0].deliveryKey);assert.equal(Object.values(packets[0].delivery).some(value=>typeof value==='function'),false)
})

function element(){
 return{children:[],textContent:'',isConnected:true,style:{setProperty(){}},classList:{toggle(){}},scrollHeight:0,scrollTop:0,clientHeight:100,
  appendChild(child){this.children.push(child);child.parentElement=this;child.isConnected=true;return child},
  removeChild(child){const i=this.children.indexOf(child);if(i>=0)this.children.splice(i,1);child.isConnected=false;child.parentElement=null;return child},
  remove(){this.parentElement?.removeChild(this)},get firstChild(){return this.children[0]},get lastElementChild(){return this.children.at(-1)},getBoundingClientRect:()=>({width:300,height:100})}
}
function rendererHarness(surface,{missingIpc=false,probe}={}){
 const nodes={list:element(),hint:element(),who:element(),stage:element()},frames=[],receipts=[],probes=[],errors=[]
 const state={current:true};let receive,replace
 const dk={onLines:fn=>{receive=fn},onReplace:fn=>{replace=fn},onLock(){},onConfig(){},delivery:payload=>receipts.push(payload),
  ...(!missingIpc?{deliveryCurrent:async payload=>{probes.push(payload);return probe?probe(payload):state.current}}:{})}
 const sandbox={Date,Promise,navigator:{language:'zh-CN'},window:{innerWidth:1000,innerHeight:700,dk},
  document:{getElementById:id=>nodes[id],createElement:()=>element(),documentElement:element(),body:element(),visibilityState:'visible'},
  requestAnimationFrame:fn=>{frames.push(fn);return frames.length},console:{warn(){}}}
 vm.runInNewContext(fs.readFileSync(path.join(__dirname,'../src/renderer/danmaku',surface+'.js'),'utf8'),sandbox,{filename:'production-source-bound-danmaku-'+surface+'.js'})
 async function frame(ts){for(const callback of frames.splice(0)){try{const result=callback(ts);if(result&&typeof result.then==='function')result.catch(error=>errors.push(error))}catch(error){errors.push(error)}}await flush()}
 async function advance(){for(const ts of [1000,1100,1200,1300,1400])await frame(ts);assert.deepEqual(errors,[])}
 const displayed=()=>surface==='box'?nodes.list.children.map(row=>row.lastElementChild.textContent):nodes.stage.children.map(row=>row.textContent)
 return{state,nodes,probes,receipts,errors,receive,frame,advance,displayed,
  lines:async(lines,delivery)=>{await receive(lines,delivery);await flush()},
  replace:async text=>{await replace(text);await flush()}}
}

for(const surface of ['box','fly'])test('unguarded '+surface+' danmaku retains ordinary display and last-line replacement',async()=>{
 const h=rendererHarness(surface);await h.lines(['普通合成弹幕。'],capability(false));await h.advance();assert.deepEqual(h.displayed(),['普通合成弹幕。']);assert.ok(h.receipts.some(row=>row.phase==='displayed'));await h.replace('普通合成译文。');assert.deepEqual(h.displayed(),['普通合成译文。']);assert.equal(h.probes.length,0)
})
for(const surface of ['box','fly'])test('healthy source-bound '+surface+' danmaku is checked and still displayed',async()=>{
 const h=rendererHarness(surface),c=capability();await h.lines(['健康来源的合成弹幕。'],c);await h.advance();assert.deepEqual(h.displayed(),['健康来源的合成弹幕。']);assert.ok(h.probes.length>0);assert.ok(h.probes.every(p=>p.seq===c.seq&&p.deliveryKey===c.deliveryKey));assert.ok(h.receipts.some(row=>row.phase==='displayed'));await h.replace('健康来源的合成译文。');assert.deepEqual(h.displayed(),['健康来源的合成译文。'])
})
for(const surface of ['box','fly'])test('source-bound '+surface+' danmaku queued until source loss neither renders nor acknowledges',async()=>{
 const h=rendererHarness(surface);h.state.current=false;await h.lines(['排队后失效的合成弹幕。'],capability());await h.advance();assert.deepEqual(h.displayed(),[]);assert.deepEqual(h.receipts,[])
})
for(const surface of ['box','fly'])test('source-bound '+surface+' danmaku fails closed without validation IPC',async()=>{
 const h=rendererHarness(surface,{missingIpc:true});await h.lines(['缺少校验通道的合成弹幕。'],capability());await h.advance();assert.deepEqual(h.displayed(),[]);assert.deepEqual(h.receipts,[])
})
for(const surface of ['box','fly'])test('source-bound '+surface+' late replacement checks the displayed item even after its receipt',async()=>{
 const h=rendererHarness(surface);await h.lines(['已经显示的合成弹幕。'],capability());await h.advance();assert.deepEqual(h.displayed(),['已经显示的合成弹幕。']);assert.ok(h.receipts.some(row=>row.phase==='displayed'));const count=h.receipts.length;h.state.current=false;await h.replace('来源已失效的迟到译文。');assert.deepEqual(h.displayed(),['已经显示的合成弹幕。']);assert.equal(h.receipts.length,count)
})
test('box waits for a pending source verdict before appending or acknowledging a row',async()=>{
 const verdict=deferred(),h=rendererHarness('box',{probe:()=>verdict.promise});let running
 try{running=h.lines(['等待宿主校验的合成弹幕。'],capability());await flush();assert.deepEqual(h.displayed(),[]);assert.deepEqual(h.receipts,[]);verdict.resolve(false);await running;await h.advance();assert.deepEqual(h.displayed(),[]);assert.deepEqual(h.receipts,[])}finally{verdict.resolve(false);await running}
})
test('fly rejects an invalid queued front without blocking a later ordinary line',async()=>{
 const h=rendererHarness('fly');await h.lines(['失效的队首合成弹幕。'],capability());await h.lines(['后续普通合成弹幕。'],capability(false));h.state.current=false;await h.advance();assert.deepEqual(h.displayed(),['后续普通合成弹幕。']);assert.ok(h.receipts.every(row=>row.sourceBound!==true))
})
