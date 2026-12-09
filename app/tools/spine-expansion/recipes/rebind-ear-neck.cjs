'use strict';
const fs=require('fs'),path=require('path'),crypto=require('crypto');
const root=path.resolve(__dirname,'..'),app=path.resolve(root,'../..');
const S=require(path.join(app,'node_modules/spine-webgl-42/node_modules/@esotericsoftware/spine-core'));
const source=path.join(root,'derived/ryza3-profile-rig'),out=path.join(root,'derived/ryza3-ear-neck-reuse');fs.mkdirSync(out,{recursive:true});
const original=JSON.parse(fs.readFileSync(path.join(source,'profile-rig.json'))),j=structuredClone(original);
const atlas=new S.TextureAtlas(fs.readFileSync(path.join(source,'profile-rig.atlas'),'utf8'));
const d=new S.SkeletonJson(new S.AtlasAttachmentLoader(atlas)).readSkeletonData(j),sk=new S.Skeleton(d);sk.setToSetupPose();sk.updateWorldTransform(S.Physics.none);
const skin=j.skins.find(s=>s.name==='default');
const pairs=[['037_neck','exp_profile_left_neck_overlap'],['035_ear','exp_profile_left_near_ear'],['036_ear','exp_profile_left_far_ear']];
const provenance=[];
for(const [oldSlot,boneName] of pairs){
 const slot=sk.findSlot(oldSlot),a=slot.getAttachment(),bone=sk.findBone(boneName);
 if(!(a instanceof S.MeshAttachment)||!bone)throw Error('Missing mesh/control '+oldSlot);
 const vertices=new Float32Array(a.worldVerticesLength);a.computeWorldVertices(slot,0,a.worldVerticesLength,vertices,0,2);
 const invDet=1/(bone.a*bone.d-bone.b*bone.c),local=[];
 for(let i=0;i<vertices.length;i+=2){const x=vertices[i]-bone.worldX,y=vertices[i+1]-bone.worldY;local.push((x*bone.d-y*bone.b)*invDet,(y*bone.a-x*bone.c)*invDet);}
 const oldData=skin.attachments[oldSlot][a.name];
 const mesh={...structuredClone(oldData),path:oldData.path||a.path||a.name,vertices:local};
 const name='reuse_'+oldSlot,newSlot=boneName+'_slot';
 skin.attachments[newSlot]={[name]:mesh};
 provenance.push({sourceSlot:oldSlot,sourceAttachment:a.name,destinationSlot:newSlot,bone:boneName,attachment:name,vertices:local.length/2,UVsUnchanged:JSON.stringify(mesh.uvs)===JSON.stringify(oldData.uvs),trianglesUnchanged:JSON.stringify(mesh.triangles)===JSON.stringify(oldData.triangles),method:'Bake original weighted setup world positions into new control bone local coordinates; no new side pixels'});
}
// This diagnostic swap compares the rebaked pieces in the original front pose only.
const slots={};
for(const p of provenance){slots[p.sourceSlot]={attachment:[{name:null}]};slots[p.destinationSlot]={attachment:[{name:p.attachment}]};}
const replacements=new Map(provenance.map(p=>[p.sourceSlot,p.destinationSlot]));
const moved=new Set(replacements.values());
const drawOrder=[];
for(const slot of j.slots){if(moved.has(slot.name))continue;drawOrder.push(slot.name);if(replacements.has(slot.name))drawOrder.push(replacements.get(slot.name));}
const offsets=j.slots.map((slot,index)=>({slot:slot.name,offset:drawOrder.indexOf(slot.name)-index}));
j.animations.candidate_rebound_setup={slots,drawOrder:[{offsets}],bones:{exp_profile_left_root:{translate:[{}, {time:1}]}}};
j.animations.candidate_rebound_control_check={slots:structuredClone(slots),drawOrder:[{offsets:structuredClone(offsets)}],bones:{
 exp_profile_left_near_ear:{translate:[{time:0},{time:.25,x:16,y:0},{time:.5,x:0,y:0},{time:.75,x:-12,y:0},{time:1,x:0,y:0}]},
 exp_profile_left_far_ear:{translate:[{time:0},{time:.25,x:-16,y:0},{time:.5,x:0,y:0},{time:.75,x:12,y:0},{time:1,x:0,y:0}]},
 exp_profile_left_neck_overlap:{translate:[{time:0},{time:.25,x:0,y:6},{time:.5,x:0,y:0},{time:.75,x:0,y:-6},{time:1,x:0,y:0}]}
}};
fs.writeFileSync(path.join(out,'ear-neck.json'),JSON.stringify(j));
fs.copyFileSync(path.join(source,'profile-rig.atlas'),path.join(out,'ear-neck.atlas'));
fs.copyFileSync(path.join(source,'crf_skn_002_0001_99.png'),path.join(out,'crf_skn_002_0001_99.png'));
fs.writeFileSync(path.join(out,'reuse.json'),JSON.stringify({status:'rigid setup-pose reuse candidates; not accepted side artwork',sourceSha256:crypto.createHash('sha256').update(fs.readFileSync(path.join(source,'profile-rig.json'))).digest('hex'),provenance,limitations:['Original mesh deformation weights are baked at setup pose; new controls must be reweighted before large motion.','Diagnostic draw-order timelines place replacement slots immediately after their hidden source slots; production transition ordering still needs validation.','Far ear visibility depends on completed side face/hair; do not enable side view.'],production:false},null,2));
console.log(JSON.stringify({out,reusedParts:provenance.length,vertices:provenance.map(p=>p.vertices)}));
