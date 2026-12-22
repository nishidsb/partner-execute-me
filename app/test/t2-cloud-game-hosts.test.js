'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), vm = require('node:vm')
const { createRequire } = require('node:module')
const endpoints = require('../src/shared/model-endpoint')
const bus = require('../src/main/companion/inferBus').singleton
const source = rel => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8')
function between (s, a, b) { const p=s.indexOf(a),q=s.indexOf(b,p);assert.ok(p>=0&&q>p);return s.slice(p,q) }

test('T2 foreground host gates reject only the active local provider, including localhost aliases', async () => {
  const assistant = between(source('src/main/assistant/index.js'), 'async function handleSend (', '  const turnScope =')
  const companion = between(source('src/main/companion/index.js'), 'async function handleMessage (', '  const seq =')
  for (const baseUrl of ['http://127.0.0.1:11434/v1','http://localhost:1234/v1','http://[::1]:8000/v1','http://0.0.0.0:8080/v1','https://api.synthetic.invalid/v1']) {
    const local=endpoints.isLocalModelEndpoint(baseUrl),b={cancelBackground(){},isGameActiveNow:()=>true}
    const env={...endpoints,getProvider:()=>({baseUrl}),cfgMod:{getConfig:()=>({provider:{baseUrl}})},ready:false,require:()=>({singleton:b})}
    vm.runInNewContext(assistant+'\n}\nreturnPassed = handleSend',env)
    const result=await env.returnPassed(null,'合成消息')
    assert.equal(result.error,local?'游戏中已暂停本地模型调用':'助手核心未就绪',baseUrl)
    const comp={...endpoints,cfg:()=>({apiBaseUrl:baseUrl}),autonomyInst:null,stageInst:null,require:()=>({singleton:b})}
    vm.runInNewContext(companion+'\n  return {ok:true}\n}\nreturnPassed = handleMessage',comp)
    const c=await comp.returnPassed({id:'synthetic'},'合成消息')
    assert.equal(c.ok,!local,baseUrl)
    if(local){assert.equal(c.silent,true);assert.equal(c.error,'游戏中已暂停本地模型调用')}
  }
})

test('T2 memory extraction and prompt recall remain available during a game; only local consolidation yields', async t => {
  bus._reset();bus.setGameProbe(()=>true,{holdMs:0});t.after(()=>bus._reset())
  const src=source('src/main/assistant/index.js')
  const code=between(src,'function memoryExtract (','function memoryFacts (')+'\n'+between(src,'function memoryRecallText (','/** 0.22.0 每日衰减')
  for(const baseUrl of ['http://localhost:11434/v1','https://api.synthetic.invalid/v1']){
    let extraction=0,requests=0,complete
    const mem={extractTurn(){extraction++;return ['synthetic-fact']},maybeConsolidate(_id,opts){complete=opts.complete;return Promise.resolve()},
      recent:()=>[{text:'合成的近期事实'}],recallForPrompt:()=>[{shown:'合成的重要偏好'}]}
    const provider={baseUrl,chat:async()=>{requests++;return{content:'合成整理'}}}
    const env={...endpoints,ready:true,memory:mem,cfgMod:{getConfig:()=>({currentRole:'test'})},getProvider:()=>provider,
      require:()=>({singleton:bus})}
    vm.runInNewContext(code+'\napi={memoryExtract,memoryRecallText}',env)
    assert.equal(env.api.memoryExtract('test','我喜欢合成乌龙茶','知道了',123).length,1)
    assert.equal(extraction,1)
    assert.match(env.api.memoryRecallText('test','合成偏好'),/合成的重要偏好/)
    assert.equal(await complete([{role:'user',content:'合成整理'}]),endpoints.isLocalModelEndpoint(baseUrl)?'':'合成整理')
    assert.equal(requests,endpoints.isLocalModelEndpoint(baseUrl)?0:1)
  }
})

test('T2 IM cloud provider retains recalled context and returns a reply during active game; local provider never runs', async t => {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'t2-im-game-'))
  const filename=path.join(__dirname,'../src/main/im/brain.js'),req=createRequire(filename)
  t.after(()=>{bus._reset();fs.rmSync(dir,{recursive:true,force:true})})
  bus._reset();bus.setGameProbe(()=>true,{holdMs:0})
  fs.writeFileSync(path.join(dir,'config.json'),JSON.stringify({enabled:true,ff14ForAll:false,privateEnabled:true}))
  const module={exports:{}}
  vm.runInNewContext(source('src/main/im/brain.js'),{module,exports:module.exports,__dirname:path.dirname(filename),Buffer,URL,AbortSignal,
    require:n=>n==='../store'?{get:()=>({global:{companion:{subLang:'off'}}})}:req(n),setTimeout,clearTimeout,setInterval,clearInterval})
  for(const baseUrl of ['http://127.0.0.1:11434/v1','https://api.synthetic.invalid/v1']){
    const seen=[]
    const brain=module.exports.createBrain({home:dir,getProvider:()=>({baseUrl,chat:async args=>{seen.push(args);return{content:'记得你喜欢合成乌龙茶。'}}}),
      getContext:()=>({memoryText:'【合成回忆】用户喜欢合成乌龙茶。'}),send:async()=>{}})
    const result=await brain.generate({message_type:'private',user_id:'synthetic',sender:{nickname:'fixture'}},'你还记得吗',false)
    assert.equal(seen.length,endpoints.isLocalModelEndpoint(baseUrl)?0:1)
    if(seen.length){assert.match(result,/合成乌龙茶/);assert.match(seen[0].messages[0].content,/合成回忆/)}
    else assert.equal(result,'')
  }
})

test('T2 screen capture adapter refuses every local capture before native enumeration during a game', async t => {
  bus._reset();bus.setGameProbe(()=>true,{holdMs:0});t.after(()=>bus._reset())
  let calls=0
  const module={exports:{}}
  vm.runInNewContext(source('src/main/companion/screens.js'),{module,exports:module.exports,Buffer,
    require:n=>n==='electron'?{desktopCapturer:{getSources:async()=>{calls++;return[]}},screen:{},nativeImage:{}}:{singleton:bus}})
  await assert.rejects(()=>module.exports.captureAll(),/game-yield/)
  assert.equal(await module.exports.captureForeground({fg:{hwnd:'123'},allowed:()=>true}),null)
  assert.equal(calls,0)
})
