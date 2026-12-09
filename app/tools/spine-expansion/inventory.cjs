'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const ROOT = path.resolve(__dirname, '../..');
const S = require(path.join(ROOT, 'node_modules/spine-webgl-42/node_modules/@esotericsoftware/spine-core'));
const hash = p => crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
function walk(dir) {
  return fs.readdirSync(dir, {withFileTypes:true}).flatMap(e => {
    const p = path.join(dir,e.name);
    if(e.isSymbolicLink()) return [];
    return e.isDirectory() ? walk(p) : [p];
  }).sort();
}
class Loader {
  region(n, mesh) {
    const a = mesh ? new S.MeshAttachment(n,n) : new S.RegionAttachment(n,n);
    a.region = {renderObject:null,u:0,v:0,u2:1,v2:1,width:1,height:1,degrees:0,direction:0};
    return a;
  }
  newRegionAttachment(s,n) { return this.region(n,false); }
  newMeshAttachment(s,n) { return this.region(n,true); }
  newBoundingBoxAttachment(s,n) { return new S.BoundingBoxAttachment(n); }
  newPathAttachment(s,n) { return new S.PathAttachment(n); }
  newPointAttachment(s,n) { return new S.PointAttachment(n); }
  newClippingAttachment(s,n) { return new S.ClippingAttachment(n); }
}
const sources = [
  {id:'download-originals',root:process.argv[2] || path.join(process.env.USERPROFILE,'Downloads','官方已出皮肤合集')},
  {id:'project-assets',root:path.join(ROOT,'resources/spine/ryza')}
];
function inspect(file) {
  const d = new S.SkeletonBinary(new Loader()).readSkeletonData(new Uint8Array(fs.readFileSync(file)));
  const attachmentRows=[];
  const attachmentTypes={};
  for(const skin of d.skins) for(const entry of skin.getAttachments()) {
    const attachment=entry.attachment;
    const type=attachment.constructor.name;
    attachmentTypes[type]=(attachmentTypes[type]||0)+1;
    attachmentRows.push({skin:skin.name,slot:d.slots[entry.slotIndex].name,bone:d.slots[entry.slotIndex].boneData.name,
      name:entry.name,type,path:attachment.path||null,vertices:attachment.worldVerticesLength?attachment.worldVerticesLength/2:0,
      weighted:!!attachment.bones,parentMesh:attachment.parentMesh?.name||null});
  }
  const constraints={ik:d.ikConstraints||[],transform:d.transformConstraints||[],path:d.pathConstraints||[],physics:d.physicsConstraints||[]};
  const animationNames=d.animations.map(a=>a.name);
  const timelineTypes={};
  for(const animation of d.animations) for(const timeline of animation.timelines) timelineTypes[timeline.constructor.name]=(timelineTypes[timeline.constructor.name]||0)+1;
  const groups={root:[],pelvis:[],torso:[],head:[],arms:[],legs:[],hair:[],clothing:[],face:[]};
  for(const bone of d.bones) {
    const n=bone.name.toLowerCase();
    const key=/^(root|center|contact_point)$/.test(n)?'root':/(pelvis|hip|weast)/.test(n)?'pelvis':/(body|chest|torso|shoulder|waist)/.test(n)?'torso':/(neck|head)/.test(n)?'head':/(arm|hand|wrist)/.test(n)?'arms':/(leg|foot|toe|knee|thigh|shin)/.test(n)?'legs':/(hair|ribbon|ponytail|bang)/.test(n)?'hair':/(skirt|cloth|sleeve|dress|coat|shorts|bikini)/.test(n)?'clothing':/(eye|mouth|brow|face)/.test(n)?'face':null;
    if(key) groups[key].push({name:bone.name,parent:bone.parent?.name||null,setup:{x:bone.x,y:bone.y},rotation:bone.rotation,length:bone.length});
  }
  return {runtime:'spine-core 4.2.120',version:d.version,hash:d.hash,width:d.width,height:d.height,
    bones:d.bones.map(b=>({name:b.name,index:b.index,parent:b.parent?.name||null,x:b.x,y:b.y,rotation:b.rotation,scaleX:b.scaleX,scaleY:b.scaleY,length:b.length,transformMode:b.transformMode})),
    semanticBoneGroups:groups,slots:d.slots.map(s=>({name:s.name,bone:s.boneData.name,attachment:s.attachmentName,blendMode:s.blendMode})),
    skins:d.skins.map(s=>s.name),attachments:attachmentRows,attachmentTypes,
    constraints:Object.fromEntries(Object.entries(constraints).map(([k,v])=>[k,v.map(c=>({name:c.name,order:c.order,bones:c.bones?.map(b=>b.name),target:c.target?.name,skinRequired:c.skinRequired}))])),
    events:d.events.map(e=>({name:e.name,intValue:e.intValue,floatValue:e.floatValue,stringValue:e.stringValue})),
    animationNames,animationCount:d.animations.length,timelineTypes,
    visualReview:'pending: model image input unavailable; rendered images exist but have not been visually inspected'};
}
function build() {
  const files=[],assets=[];
  for(const source of sources) for(const file of walk(source.root)) {
    const ext=path.extname(file).toLowerCase();
    if(!['.skel','.json','.atlas','.png'].includes(ext)) continue;
    files.push({source:source.id,path:file,relative:path.relative(source.root,file),bytes:fs.statSync(file).size,sha256:hash(file)});
    if(ext!=='.skel') continue;
    const item={source:source.id,id:path.basename(file,'.skel'),path:file,sha256:hash(file)};
    try { Object.assign(item,inspect(file)); } catch(e) { item.error=e.stack; }
    assets.push(item);
  }
  const result={schema:2,createdAt:new Date().toISOString(),sources,fileCount:files.length,files,assets};
  const out=path.join(__dirname,'manifests'); fs.mkdirSync(out,{recursive:true});
  fs.writeFileSync(path.join(out,'inventory.json'),JSON.stringify(result,null,1)+'\n');
  const summary=assets.map(a=>({source:a.source,id:a.id,sha256:a.sha256,version:a.version,bones:a.bones?.length,slots:a.slots?.length,attachments:a.attachments?.length,attachmentTypes:a.attachmentTypes,skins:a.skins,constraints:Object.fromEntries(Object.entries(a.constraints||{}).map(([k,v])=>[k,v.length])),animations:a.animationCount,visualReview:a.visualReview,error:a.error}));
  fs.writeFileSync(path.join(out,'summary.json'),JSON.stringify(summary,null,2)+'\n');
  console.log(JSON.stringify({files:files.length,assets:summary},null,2));
}
function verify() {
  const p=path.join(__dirname,'manifests/inventory.json');
  const manifest=JSON.parse(fs.readFileSync(p,'utf8'));
  const failures=manifest.files.filter(f=>!fs.existsSync(f.path)||hash(f.path)!==f.sha256);
  console.log(JSON.stringify({checked:manifest.files.length,changed:failures.map(f=>f.path)}));
  if(failures.length) process.exitCode=1;
}
if(require.main===module) process.argv.includes('--verify') ? verify() : build();
module.exports={inspect,hash,walk};
