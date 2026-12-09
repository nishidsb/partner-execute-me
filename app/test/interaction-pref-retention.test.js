'use strict'
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path')
const pref=require('../src/main/companion/interactionPref')
const DAY=86400000,T=1700000000000
const tmp=()=>fs.mkdtempSync(path.join(os.tmpdir(),'ryza-pref-retention-'))

test('explicit indefinite preference remains active after the legacy 60-day window and reload',()=>{
 const ws=tmp(),item=pref.extract('以后一直多说一点',{items:[],now:T})[0]
 assert.equal(item.retention,'until-superseded')
 pref.apply(ws,item,{source:'chat',now:T})
 const reloaded=pref.load(ws).items[0]
 assert.equal(reloaded.retention,'until-superseded')
 assert.equal(pref.allows(ws,'proactive',T+61*DAY,{scene:'any'}).level,'more')
 assert.equal(pref.summary(ws,T+61*DAY,'any').length,1)
})

test('a recent temporary preference overrides but does not erase the durable baseline',()=>{
 const ws=tmp(),base=pref.extract('以后一直多说一点',{items:[],now:T})[0]
 pref.apply(ws,base,{now:T})
 const temporary=pref.extract('最近安静一点',{items:pref.load(ws).items,now:T+DAY})[0]
 assert.equal(temporary.retention,'temporary')
 pref.apply(ws,temporary,{now:T+DAY})
 assert.equal(pref.allows(ws,'proactive',T+2*DAY,{scene:'any'}).level,'less')
 assert.deepEqual(pref.summary(ws,T+2*DAY,'any'),[temporary.label])
 const items=pref.load(ws).items
 assert.equal(items.find(x=>x.retention==='until-superseded').supersededBy,'')
 assert.equal(pref.allows(ws,'proactive',T+62*DAY,{scene:'any'}).level,'more')
 assert.deepEqual(pref.summary(ws,T+62*DAY,'any'),[base.label])
})

test('a short correction inherits the durability of the preference it corrects',()=>{
 const durable=pref.extract('以后一直安静一点',{items:[],now:T})[0]
 const corrected=pref.extract('其实你可以多说一点',{items:[{...durable,at:T}],now:T+1})[0]
 assert.equal(corrected.retention,'until-superseded')
})

test('a new explicit durable preference supersedes the previous durable version',()=>{
 const ws=tmp(),first=pref.extract('以后一直安静一点',{items:[],now:T})[0]
 pref.apply(ws,first,{now:T})
 const next=pref.extract('以后一直多说一点',{items:pref.load(ws).items,now:T+1})[0]
 pref.apply(ws,next,{now:T+1})
 assert.equal(pref.allows(ws,'proactive',T+62*DAY,{scene:'any'}).level,'more')
 assert.ok(pref.load(ws).items[0].supersededBy)
})

test('explicit reset cancels a durable preference beyond both expiry windows',()=>{
 const ws=tmp(),base=pref.extract('以后一直多说一点',{items:[],now:T})[0]
 pref.apply(ws,base,{now:T})
 const reset=pref.extract('算了，当我没说过',{items:pref.load(ws).items,now:T+1})[0]
 assert.equal(reset.action,'reset')
 pref.apply(ws,reset,{now:T+1})
 assert.equal(pref.allows(ws,'proactive',T+2*DAY,{scene:'any'}).level,'normal')
 assert.equal(pref.allows(ws,'proactive',T+62*DAY,{scene:'any'}).level,'normal')
})

test('legacy records migrate only when their saved evidence explicitly states a durable preference',()=>{
 const durableWs=tmp(),temporaryWs=tmp(),unknownWs=tmp()
 for(const [ws,id,action,evidence] of [[durableWs,'old-durable','more','以后一直多说一点'],[temporaryWs,'old-temporary','less','最近安静一点'],[unknownWs,'old-unknown','more','']]){
  fs.mkdirSync(ws,{recursive:true})
  fs.writeFileSync(path.join(ws,pref.FILE),JSON.stringify({items:[{id,scope:'proactive',action,scene:'any',label:id,evidence,at:T,supersededBy:''}]}))
 }
 const original=fs.readFileSync(path.join(durableWs,pref.FILE),'utf8')
 assert.equal(pref.load(durableWs).items[0].retention,'until-superseded')
 assert.equal(pref.allows(durableWs,'proactive',T+61*DAY,{scene:'any'}).level,'more')
 assert.equal(pref.load(temporaryWs).items[0].retention,'temporary')
 assert.equal(pref.allows(temporaryWs,'proactive',T+61*DAY,{scene:'any'}).level,'normal')
 assert.equal(pref.load(unknownWs).items[0].retention,'temporary')
 assert.equal(pref.allows(unknownWs,'proactive',T+61*DAY,{scene:'any'}).level,'normal')
 assert.equal(fs.readFileSync(path.join(durableWs,pref.FILE),'utf8'),original,'read-time inference must not rewrite the stored record')
})
