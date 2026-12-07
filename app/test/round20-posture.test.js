const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),vm=require('node:vm')
const {SPINE,load}=require('./helpers/spine-fixture.cjs')
const src=process.env.INTERACTION_TEST_SRC||path.join(__dirname,'../src')
const postureFile=path.join(src,'renderer/shared/spine-posture.js')
const Posture=fs.existsSync(postureFile)?require(postureFile):null
function fixture(){
  assert.ok(Posture,'persistent posture module is required')
  const data=load(),skeleton=new SPINE.Skeleton(data),state=new SPINE.AnimationState(new SPINE.AnimationStateData(data))
  state.data.defaultMix=0.2;state.setAnimation(0,'motion_A_001_idle',true)
  const timers=new Map();let next=0
  const controller=Posture.create(state,data,{later:fn=>{timers.set(++next,fn);return next},cancel:id=>timers.delete(id)})
  function advance(sec){for(let n=0;n<Math.round(sec*60);n++){state.update(1/60);state.apply(skeleton);skeleton.update(1/60);skeleton.updateWorldTransform(SPINE.Physics.update)}}
  return {data,skeleton,state,controller,timers,advance}
}
function legs(s){return s.bones.filter(b=>/^leg_[LR]/.test(b.data.name)).map(b=>[b.x,b.y,b.rotation,b.scaleX,b.scaleY])}
function arms(s){return s.bones.filter(b=>/arm_[LR]/.test(b.data.name)).map(b=>[b.x,b.y,b.rotation,b.scaleX,b.scaleY])}
test('I02 production blink scheduler and its release never overwrite held legs',()=>{
  const f=fixture(),Blink=require('../src/renderer/shared/spine-blink')
  f.controller.enter('sit');f.advance(4)
  const before=f.skeleton.slots.filter(s=>/leg_[LR]/.test(s.data.name)).map(s=>s.attachment?.name)
  const scheduler=Blink.createBlinkScheduler({canBlink:()=>true,apply:spec=>{f.state.setAnimation(spec.track,spec.closeAnim,false);f.advance(spec.closeMs/1000);f.state.setEmptyAnimation(spec.track,spec.openMs/1000);return true}})
  scheduler.fire();f.advance(0.4)
  assert.deepEqual(f.skeleton.slots.filter(s=>/leg_[LR]/.test(s.data.name)).map(s=>s.attachment?.name),before)
  assert.equal(f.controller.snapshot().active,true)
})
test('I02 real 4.2 asset: hold legs >30s while wave/chin/face/mouth and idle change remain visible',()=>{
  const f=fixture();assert.equal(f.controller.enter('sit'),true);f.advance(4)
  const held=legs(f.skeleton),attachments=f.skeleton.slots.filter(s=>/leg_[LR]/.test(s.data.name)).map(s=>s.attachment?.name)
  const initialArms=arms(f.skeleton)
  f.state.setAnimation(3,'motion_add_F_026_active',false);f.advance(1)
  assert.deepEqual(legs(f.skeleton),held);assert.notDeepEqual(arms(f.skeleton),initialArms)
  f.state.setAnimation(3,'motion_add_F_043_active',false)
  f.state.setAnimation(5,f.data.animations.find(a=>/facial_add_blush.*on/.test(a.name)).name,true)
  const mouth=f.data.animations.find(a=>/facial.*mouth/.test(a.name));if(mouth)f.state.setAnimation(6,mouth.name,true)
  f.advance(10);f.state.setAnimation(0,'motion_A_002_idle',true);f.advance(22)
  assert.deepEqual(legs(f.skeleton),held)
  assert.deepEqual(f.skeleton.slots.filter(s=>/leg_[LR]/.test(s.data.name)).map(s=>s.attachment?.name),attachments)
  assert.equal(f.controller.snapshot().active,true)
  const mask=f.data.animations.find(a=>a.name==='__posture_crossed_legs')
  assert.ok(!mask.timelines.some(t=>f.data.bones[t.boneIndex]?.name==='waist'))
  f.controller.exit();f.advance(1)
  assert.notDeepEqual(f.skeleton.slots.filter(s=>/leg_[LR]/.test(s.data.name)).map(s=>s.attachment?.name),attachments)
})
test('I02 no entry standing, repeat does not restart, touch suspend restores held frame, stale resume cannot resurrect',()=>{
  const f=fixture();assert.equal(f.controller.enter('stand'),false)
  f.controller.enter('sit');f.advance(4);const held=legs(f.skeleton),entry=f.state.getCurrent(Posture.TRACK)
  f.controller.enter('sit');assert.equal(f.state.getCurrent(Posture.TRACK),entry)
  f.controller.suspend(500);f.state.setAnimation(3,'motion_add_J_001_active',false);f.advance(0.5)
  assert.equal(f.controller.snapshot().suspended,true)
  const resume=[...f.timers.values()].at(-1);resume();f.advance(0.5)
  assert.deepEqual(legs(f.skeleton),held)
  f.controller.suspend(500);const stale=[...f.timers.values()].at(-1);f.controller.exit();stale();f.advance(1)
  assert.equal(f.controller.snapshot().active,false)
})
test('I02 actual production action/pose/dispose callbacks preserve upper gestures and invalidate standing/reload timers',()=>{
  const f=fixture(),source=fs.readFileSync(path.join(src,'renderer/overlay/pet.js'),'utf8')
  const a=source.indexOf('function playSpineAction ('),b=source.indexOf('function resolveSpineWord (',a)
  const ctx={window:{SpinePosture:Posture,aura:{}},postureCharacter:'fixture',spineAnimCtx:{...f,anims:f.data.animations,posture:f.controller,idle:{name:'motion_A_001_idle'}},spineSkelMode:'sit',crossedLegsWanted:false,spineAnimByName:n=>f.data.findAnimation(n),setTimeout:()=>1,clearTimeout:()=>{},console:{warn:()=>{}},spineIdleBackfillName:()=> 'motion_A_001_idle',exitCrossedLegs:()=>{ctx.crossedLegsWanted=false;return f.controller.exit()}}
  vm.createContext(ctx);vm.runInContext(source.slice(a,b),ctx)
  assert.equal(ctx.playSpineAction(['motion_add_C_010_active','motion_add_C_011_active']),true)
  f.advance(4);const held=legs(f.skeleton)
  ctx.playSpineAction(['motion_add_F_026_active']);f.advance(2);assert.deepEqual(legs(f.skeleton),held)
  ctx.playSpineAction(['motion_add_C_003_active']);assert.equal(ctx.crossedLegsWanted,false)
  ctx.spineSkelMode='stand';assert.equal(ctx.playSpineAction(['motion_add_C_010_active']),false)
  const reload=fixture();reload.controller.enter('sit',true);reload.advance(0.4);assert.deepEqual(legs(reload.skeleton),held)
})
test('I02 renderer reload / another display restores held legs by role; explicit stand clears intent',()=>{
  let saved=null;const storage={setItem:(k,v)=>{saved=v},getItem:()=>saved}
  const source=fixture();source.controller.enter('sit');source.advance(4)
  Posture.remember(storage,'role-A',true)
  const destination=fixture()
  assert.equal(Posture.recall(storage,'role-B'),false)
  assert.equal(Posture.recall(storage,'role-A'),true)
  destination.controller.enter('sit',true);destination.advance(0.3)
  assert.deepEqual(legs(destination.skeleton),legs(source.skeleton))
  Posture.remember(storage,'role-A',false);assert.equal(Posture.recall(storage,'role-A'),false)
})
