'use strict';
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
const root=path.resolve(__dirname,'..');
const input=path.join(root,'derived/ryza3-head-baseline');
const output=path.join(root,'derived/ryza3-profile-rig');
const sha=p=>crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
const file=path.join(input,'head-baseline.json');
const original=JSON.parse(fs.readFileSync(file,'utf8'));
const rig=structuredClone(original);
const parts=[['rear_hair','root'],['far_ear','root'],['neck_overlap','root'],['face','root'],['nose','face'],['near_ear','root'],['eye','face'],['brow','eye'],['mouth','face'],['front_hair','root'],['accessory','root']];
const manifest={schema:1,sourceSha256:sha(file),identity:'Ryza3 Spine only; Ryza2 anatomy reference only',status:'untextured binding scaffold; not a completed side view',views:{}};
for(const side of ['left','right']){
 const prefix='exp_profile_'+side+'_';
 rig.bones.push({name:prefix+'root',parent:'head',color:'24c5b7ff'});
 const slots=[];
 for(const [name,parent] of parts){
  const bone=prefix+name;
  rig.bones.push({name:bone,parent:prefix+parent,color:'24c5b7ff'});
  const slot=bone+'_slot';
  rig.slots.push({name:slot,bone});
  slots.push({part:name,bone,slot,image:null,localTransform:null,status:'missing-approved-art',required:true});
 }
 manifest.views[side]={enabled:false,reason:'No accepted side artwork',profileRoot:prefix+'root',slots,visualApproval:false};
}
// Existing bone indices, slots, deform references and constraints remain unchanged.
if(JSON.stringify(rig.bones.slice(0,original.bones.length))!==JSON.stringify(original.bones))throw Error('Original bones changed');
for(const key of ['animations','skins','ik','transform','path','physics'])if(JSON.stringify(rig[key])!==JSON.stringify(original[key]))throw Error('Original structure changed: '+key);
fs.mkdirSync(output,{recursive:true});
fs.writeFileSync(path.join(output,'profile-rig.json'),JSON.stringify(rig));
fs.copyFileSync(path.join(input,'head-baseline.atlas'),path.join(output,'profile-rig.atlas'));
fs.copyFileSync(path.join(input,'crf_skn_002_0001_99.png'),path.join(output,'crf_skn_002_0001_99.png'));
manifest.original={bones:original.bones.length,slots:original.slots.length,animations:Object.keys(original.animations).length};
manifest.added={bones:rig.bones.length-original.bones.length,slots:rig.slots.length-original.slots.length};
manifest.outputSha256=sha(path.join(output,'profile-rig.json'));
manifest.activationRule='Disabled until every required part exists, transforms are supplied and visual approval is recorded; never hide original head first';
fs.writeFileSync(path.join(output,'view-parts.json'),JSON.stringify(manifest,null,2));
console.log(JSON.stringify({output,original:manifest.original,added:manifest.added,enabledViews:0}));
