/* Real elapsed time, real textures, production action dispatcher + posture layer.
 * Isolated renderer; no desktop input, global hook, persona or application data. */
;(async function () {
  const q=new URLSearchParams(location.search),dir=q.get('dir').replace(/\\/g,'/'),base=dir.split('/').pop()
  const U=p=>'aura://asset/'+dir+'/'+p
  try {
    const S=window.AuraLibs.AuraSpine['4.2']
    const [atlasText,binary,blob,petSource]=await Promise.all([
      fetch(U(base+'.atlas')).then(r=>r.text()),fetch(U(base+'.skel')).then(r=>r.arrayBuffer()),fetch(U(base+'.png')).then(r=>r.blob()),fetch('aura://asset/'+q.get('pet').replace(/\\/g,'/')).then(r=>r.text())
    ])
    const image=await new Promise((resolve,reject)=>{const im=new Image();im.onload=()=>resolve(im);im.onerror=reject;im.src=URL.createObjectURL(blob)})
    const atlas=new S.TextureAtlas(atlasText);for(const p of atlas.pages)p.setTexture(new S.CanvasTexture(image))
    const data=new S.SkeletonBinary(new S.AtlasAttachmentLoader(atlas)).readSkeletonData(new Uint8Array(binary))
    const skeleton=new S.Skeleton(data),state=new S.AnimationState(new S.AnimationStateData(data))
    skeleton.setSkin(data.skins.find(s=>/default|base|normal/i.test(s.name))||data.skins.at(-1));skeleton.setSlotsToSetupPose()
    state.data.defaultMix=0.2;state.setAnimation(0,'motion_A_001_idle',true)
    const posture=window.SpinePosture.create(state,data)
    const ctx={state,anims:data.animations,idle:{name:'motion_A_001_idle'},posture}
    const a=petSource.indexOf('function playSpineAction ('),b=petSource.indexOf('function resolveSpineWord (',a)
    if(a<0||b<0)throw Error('production dispatcher not found')
    const play=Function('spineAnimCtx','spineSkelMode','spineAnimByName','spineIdleBackfillName','exitCrossedLegs','crossedLegsWanted',petSource.slice(a,b)+';return playSpineAction')(ctx,'sit',n=>data.findAnimation(n),()=> 'motion_A_001_idle',()=>posture.exit(),false)
    const c=document.getElementById('c'),g=c.getContext('2d'),renderer=new S.SkeletonRenderer(g);renderer.triangleRendering=true
    for(let i=0;i<90;i++){state.update(1/60);state.apply(skeleton);skeleton.update(1/60);skeleton.updateWorldTransform(S.Physics.update)}
    const head=skeleton.findBone('head'),hip=skeleton.findBone('leg_L'),foot=skeleton.findBone('leg_L_A5')
    const bottom=Math.min(hip.worldY,foot.worldY)-35,top=head.worldY+(head.worldY-bottom)*0.14,scale=460/(top-bottom)
    const sheet=document.createElement('canvas');sheet.width=c.width*5;sheet.height=c.height*2;const sg=sheet.getContext('2d')
    const frames=[],started=performance.now();let previous=started,label='seated',index=0,stage=0
    const milestones=[0,4,6,11,16,22,30.5,32,33,34]
    const timer=setInterval(()=>{
      const now=performance.now(),elapsed=(now-started)/1000,dt=Math.min(0.1,(now-previous)/1000);previous=now
      if(stage===0&&elapsed>=0.2){play(['motion_add_C_010_active','motion_add_C_011_active']);stage++;label='crossed hold'}
      if(stage===1&&elapsed>=5){play(['motion_add_F_026_active','motion_add_G_026_active']);stage++;label='wave + held legs'}
      if(stage===2&&elapsed>=10){play(['motion_add_F_043_active','motion_add_G_051_active']);stage++;label='chin + held legs'}
      if(stage===3&&elapsed>=15){play([data.animations.find(a=>/facial_add_blush.*on/.test(a.name)).name]);const mouth=data.animations.find(a=>/facial.*mouth/.test(a.name));if(mouth)state.setAnimation(6,mouth.name,true);stage++;label='face/mouth + held legs'}
      if(stage===4&&elapsed>=21){state.setAnimation(0,'motion_A_002_idle',true);stage++;label='idle changed + held legs'}
      if(stage===5&&elapsed>=31.5){posture.exit();stage++;label='explicit uncross'}
      if(stage===6&&elapsed>=32.5){state.setAnimation(0,'motion_A_001_idle',true);stage++;label='standing guard: '+posture.enter('stand')}
      state.update(dt);state.apply(skeleton);skeleton.update(dt);skeleton.updateWorldTransform(S.Physics.update)
      g.fillStyle='#25252b';g.fillRect(0,0,c.width,c.height)
      g.save();g.translate(c.width/2,510+bottom*scale);g.scale(scale,-scale);renderer.draw(skeleton);g.restore()
      g.fillStyle='#eee';g.font='15px sans-serif';g.fillText(elapsed.toFixed(1)+'s '+label,12,22)
      if(index<milestones.length&&elapsed>=milestones[index]){
        sg.drawImage(c,(index%5)*c.width,Math.floor(index/5)*c.height)
        frames.push({elapsed,label,posture:posture.snapshot(),legAttachments:skeleton.slots.filter(s=>/leg_[LR]/.test(s.data.name)).map(s=>[s.data.name,s.attachment?.name]),legBones:skeleton.bones.filter(b=>/^leg_[LR]/.test(b.data.name)).map(b=>[b.data.name,b.x,b.y,b.rotation]),armBones:skeleton.bones.filter(b=>/^arm_[LR]/.test(b.data.name)).map(b=>[b.data.name,b.x,b.y,b.rotation])});index++
      }
      if(index===milestones.length){clearInterval(timer);posture.dispose();window.__postureResult={ok:true,elapsed,frames,sheet:sheet.toDataURL('image/png'),runtime:'4.2',asset:base,productionDispatcher:true};document.title='PROOF-READY'}
    },1000/30)
  }catch(e){window.__postureResult={ok:false,error:String(e.stack||e)};document.title='PROOF-FAIL'}
})()
