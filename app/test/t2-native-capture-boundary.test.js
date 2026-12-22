'use strict'
const test = require('node:test'), assert = require('node:assert/strict')
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm')
const read = p => fs.readFileSync(path.join(__dirname, '..', p), 'utf8')
function part (s, a, b) { const i=s.indexOf(a),j=s.indexOf(b,i);assert.ok(i>=0&&j>i);return s.slice(i,j) }
const cua = read('src/main/cua/index.js')

test('T2 core CUA screenshot never starts or messages native engine in game while light window sampling remains available', async () => {
  let game=true,starts=0,sends=0
  const pending=new Map()
  const env={CALL_TIMEOUT:100,seq:0,pending,setTimeout,clearTimeout,Error,
    require:()=>({singleton:{isGamePeriod:()=>game}}),
    startEngine:async()=>{starts++;return true},child:{connected:true,send(msg){sends++;pending.get(msg.id).resolve({light:true})}},
    inputSource:{singleton:{begin(){throw Error('native input forbidden')}}}}
  vm.runInNewContext(part(cua,'function call (','function cancelInput')+'\napi=call',env)
  await assert.rejects(()=>env.api('shot'),/game-yield/)
  assert.equal(starts,0);assert.equal(sends,0)
  assert.equal((await env.api('windows')).light,true)
  assert.equal(starts,1);assert.equal(sends,1)
  // Recheck after the asynchronously starting engine: a game can begin while
  // native initialization is pending, before any screenshot op is sent.
  game=false;let release
  env.startEngine=()=>new Promise(resolve=>{starts++;release=resolve})
  const waiting=env.api('shot');game=true;release(true)
  await assert.rejects(()=>waiting,/game-yield/)
  assert.equal(sends,1)
  for(const p of pending.values())clearTimeout(p.timer)
})

test('T2 CUA screenshot and OCR suppress native capture, encoding, disk writes and PowerShell during game', async () => {
  let game=true,calls=0,encodes=0,writes=0,spawns=0,release
  const env={require:()=>({singleton:{isGamePeriod:()=>game}}),
    call:()=>{calls++;return new Promise(resolve=>{release=resolve})},
    toPNG(){encodes++;throw Error('must not encode')},saveShot(){writes++},
    execFile(){spawns++},OCR_PS:'fixture.ps1'}
  vm.runInNewContext(part(cua,'function ocrFile (','/* ---------------- 引擎进程')+'\n'+part(cua,'async function shoot (','/**\n * 动作后补图')+'\napi={shoot,ocrFile}',env)
  await assert.rejects(()=>env.api.shoot(),/game-yield/)
  assert.equal(await env.api.ocrFile('synthetic.png'),'')
  assert.equal(calls+encodes+writes+spawns,0)
  game=false;const waiting=env.api.shoot();game=true;release({buffer:Buffer.alloc(1),outW:1,outH:1})
  await assert.rejects(()=>waiting,/game-yield/)
  assert.equal(calls,1);assert.equal(encodes+writes+spawns,0)
})

test('T2 pet snapshot diagnostic yields before Electron enumeration and before encoding a late native result', async () => {
  const source=read('src/main/companion/pet.js')
  const code=part(source,"ipcMain.handle('pet:snapshot'",'\n}\n\nmodule.exports')
  let handler,game=true,enumerates=0,encodes=0,writes=0,release
  const env={ipcMain:{handle(_name,fn){handler=fn}},snapSeq:0,log(){},path,
    screen:{getPrimaryDisplay:()=>({size:{width:20,height:10},scaleFactor:1})},
    desktopCapturer:{getSources:()=>{enumerates++;return new Promise(resolve=>{release=resolve})}},
    fs:{writeFileSync(){writes++}},require:n=>n==='./inferBus'?{singleton:{isGamePeriod:()=>game}}:{app:{getPath:()=>''}}}
  vm.runInNewContext(code,env)
  assert.equal(await handler(null,'synthetic'),false)
  assert.equal(enumerates,0)
  game=false;const waiting=handler(null,'synthetic');game=true
  release([{thumbnail:{toPNG(){encodes++;return Buffer.alloc(1)}}}])
  assert.equal(await waiting,false)
  assert.equal(enumerates,1);assert.equal(encodes+writes,0)
})
