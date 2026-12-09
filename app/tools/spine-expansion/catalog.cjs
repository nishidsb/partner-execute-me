'use strict';
const fs=require('node:fs');
const path=require('node:path');
const crypto=require('node:crypto');
const ROOT=path.resolve(__dirname,'../..');
const INVENTORY=require('./manifests/inventory.json');
const S=require(path.join(ROOT,'node_modules/spine-webgl-42/node_modules/@esotericsoftware/spine-core'));
const OUT=path.join(__dirname,'manifests/catalog.json');
const hash=p=>crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
const assets=INVENTORY.assets.filter(a=>a.source==='project-assets');
const data=[];
for(const asset of assets){
  const gesturePath=path.join(path.dirname(asset.path),`${asset.id}_gesture.json`);
  const labels={}; let gestureHash=null;
  if(fs.existsSync(gesturePath)){
    gestureHash=hash(gesturePath);
    try{
      const g=JSON.parse(fs.readFileSync(gesturePath,'utf8')).emotionalGesture.MotionGroups;
      for(const group of g) for(const name of [group.AnimName_1,group.AnimName_2]) if(name&&!labels[name]) labels[name]={label:group.Label,groupId:group.GroupId,blend:parseFloat(group.BlendTime)||0.6};
    }catch(error){data.push({id:asset.id,error:`gesture parse: ${error.message}`});}
  }
  const region=n=>{const a=new S.RegionAttachment(n,n);a.region={renderObject:null,u:0,v:0,u2:1,v2:1,width:1,height:1,degrees:0,direction:0};return a};
  const mesh=n=>{const a=new S.MeshAttachment(n,n);a.region={renderObject:null,u:0,v:0,u2:1,v2:1,width:1,height:1,degrees:0,direction:0};return a};
  const binary=new S.SkeletonBinary({newRegionAttachment:(s,n)=>region(n),newMeshAttachment:(s,n)=>mesh(n),newBoundingBoxAttachment:(s,n)=>new S.BoundingBoxAttachment(n),newPathAttachment:(s,n)=>new S.PathAttachment(n),newPointAttachment:(s,n)=>new S.PointAttachment(n),newClippingAttachment:(s,n)=>new S.ClippingAttachment(n)});
  const skeletonData=binary.readSkeletonData(new Uint8Array(fs.readFileSync(asset.path)));
  const rows=skeletonData.animations.map(animation=>({name:animation.name,duration:animation.duration,official:labels[animation.name]||null,bodyBones:[...new Set(animation.timelines.filter(t=>/Rotate|Translate/.test(t.constructor.name)&&Number.isInteger(t.boneIndex)).map(t=>skeletonData.bones[t.boneIndex]?.name).filter(Boolean))]}));
  data.push({id:asset.id,skeletonSha256:asset.sha256,gesturePath:fs.existsSync(gesturePath)?gesturePath:null,gestureSha256:gestureHash,officialLabelCount:Object.keys(labels).length,animations:rows});
}
fs.writeFileSync(OUT,JSON.stringify({schema:1,createdAt:new Date().toISOString(),assets:data},null,1)+'\n');
console.log(JSON.stringify({output:OUT,assets:data.length,gesture:data.filter(a=>a.gestureSha256).length,labelCounts:data.map(a=>({id:a.id,count:a.officialLabelCount||0}))},null,2));
