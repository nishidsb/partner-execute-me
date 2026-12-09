(function(root,factory){
  const api=factory();
  if(typeof module==='object'&&module.exports)module.exports=api;
  else root.SpineVideoMotions=api;
})(typeof window!=='undefined'?window:globalThis,function(){
  'use strict';
  function append(Spine,data,config,atlas){
    if(data.findSlot('bp_video_motion'))throw new Error('Video motions are already attached to this skeleton');
    const names=Object.keys(config.animations);
    for(const name of names)if(data.findAnimation(name))throw new Error('Animation name already exists: '+name);
    const originalAnimationCount=data.animations.length,originalSlotCount=data.slots.length;
    const scale=data.height/config.skeleton.height;
    const centerX=data.x+data.width/2,centerY=data.y+data.height/2;
    const root=data.findBone('root')||data.bones[0];
    if(!root||!Number.isFinite(scale)||scale<=0)throw new Error('Invalid official skeleton bounds');
    const bone=new Spine.BoneData(data.bones.length,'bp_video_motion',root);
    bone.setupPose.scaleX=1;bone.setupPose.scaleY=1;
    data.bones.push(bone);
    const slot=new Spine.SlotData(data.slots.length,'bp_video_motion',bone);
    slot.attachmentName=null;data.slots.push(slot);
    const skin=data.defaultSkin||data.findSkin('default');
    if(!skin)throw new Error('The official skeleton has no default skin');
    const loader=new Spine.AtlasAttachmentLoader(atlas),attachments={};
    const definitions=config.skins[0].attachments.video;
    for(const [name,map]of Object.entries(definitions)){
      const values=map.sequence;
      const sequence=new Spine.Sequence(values.count,true);
      sequence.start=values.start;sequence.digits=values.digits;sequence.setupIndex=values.setup||0;
      const attachment=loader.newRegionAttachment(skin,name,name,map.path,sequence);
      attachment.path=map.path;attachment.width=map.width*scale;attachment.height=map.height*scale;
      attachment.x=centerX+(map.x||0)*scale;attachment.y=centerY+(map.y||0)*scale;
      attachment.rotation=map.rotation||0;attachment.updateSequence();
      skin.setAttachment(slot.index,name,attachment);attachments[name]=attachment;
    }
    const eventData={};
    for(const [name,map]of Object.entries(config.events||{})){
      if(data.findEvent(name))throw new Error('Event name already exists: '+name);
      const item=new Spine.EventData(name);
      item.setupPose.intValue=map.int||0;item.setupPose.floatValue=map.float||0;item.setupPose.stringValue=map.string||'';
      data.events.push(item);eventData[name]=item;
    }
    for(const [name,map]of Object.entries(config.animations)){
      const timelines=[];let duration=0;
      for(let i=0;i<originalSlotCount;i++){
        const hidden=new Spine.AttachmentTimeline(1,i);hidden.setFrame(0,0,null);timelines.push(hidden);
      }
      const attachmentKeys=map.slots.video.attachment;
      const visible=new Spine.AttachmentTimeline(attachmentKeys.length,slot.index);
      attachmentKeys.forEach((key,index)=>{visible.setFrame(index,key.time||0,key.name);duration=Math.max(duration,key.time||0);});
      timelines.push(visible);
      for(const [attachmentName,keys]of Object.entries(map.attachments.default.video)){
        const sequenceKeys=keys.sequence;
        const timeline=new Spine.SequenceTimeline(sequenceKeys.length,slot.index,attachments[attachmentName]);
        sequenceKeys.forEach((key,index)=>{
          const mode=Spine.SequenceMode[key.mode||'hold'];
          if(mode===undefined)throw new Error('Unsupported sequence mode: '+key.mode);
          timeline.setFrame(index,key.time||0,mode,key.index||0,key.delay||0);
          duration=Math.max(duration,key.time||0);
        });timelines.push(timeline);
      }
      if(map.events?.length){
        const timeline=new Spine.EventTimeline(map.events.length);
        map.events.forEach((key,index)=>{
          const event=new Spine.Event(key.time||0,eventData[key.name]);
          event.intValue=key.int||0;event.floatValue=key.float||0;event.stringValue=key.string||'';
          timeline.setFrame(index,event);duration=Math.max(duration,event.time);
        });timelines.push(timeline);
      }
      data.animations.push(new Spine.Animation(name,timelines,duration));
    }
    const animationNames=new Set(names);
    function createController(skeleton,state){
      let saved=null,active=null;
      function play(name){
        if(!animationNames.has(name))throw new Error('Unknown video animation: '+name);
        if(saved===null){
          saved=[];
          for(let i=0;i<state.tracks.length;i++){
            const entry=state.tracks[i];
            if(!entry||animationNames.has(entry.animation.name)||!data.findAnimation(entry.animation.name))continue;
            saved.push({track:i,name:entry.animation.name,loop:entry.loop,time:entry.trackTime,timeScale:entry.timeScale,alpha:entry.alpha});
          }
        }
        state.clearTracks();skeleton.setupPose();
        const entry=state.setAnimation(0,name,false);entry.mixDuration=0;
        active=name;state.update(0);state.apply(skeleton);skeleton.updateWorldTransform(Spine.Physics.none);
        return entry;
      }
      function restore(){
        if(saved===null)return false;
        state.clearTracks();skeleton.setupPose();
        const tracks=saved.length?saved:[{track:0,name:data.animations.slice(0,originalAnimationCount).find(a=>/^motion.*idle$/i.test(a.name))?.name||data.animations[0].name,loop:true,time:0,timeScale:1,alpha:1}];
        for(const snapshot of tracks){
          const entry=state.setAnimation(snapshot.track,snapshot.name,snapshot.loop);
          entry.mixDuration=0;entry.trackTime=snapshot.time;entry.timeScale=snapshot.timeScale;entry.alpha=snapshot.alpha;
        }
        saved=null;active=null;state.update(0);state.apply(skeleton);skeleton.updateWorldTransform(Spine.Physics.none);
        return true;
      }
      function status(){
        const pose=skeleton.slots[slot.index].appliedPose,attachment=pose.attachment;
        return {active,attachment:attachment?.name||null,sequenceIndex:attachment?attachment.sequence.resolveIndex(pose):null,
          visibleOfficial:skeleton.slots.slice(0,originalSlotCount).filter(item=>item.appliedPose.attachment).length};
      }
      return{play,restore,status};
    }
    return{data,slotIndex:slot.index,boneIndex:bone.index,originalAnimationCount,originalSlotCount,
      animationNames:names,scale,centerX,centerY,createController};
  }
  return{append};
});
