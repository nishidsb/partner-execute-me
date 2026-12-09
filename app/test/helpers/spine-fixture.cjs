const fs=require('node:fs'),path=require('node:path')
const SPINE=require(path.join(__dirname,'../../node_modules/spine-webgl-42/node_modules/@esotericsoftware/spine-core'))
class Loader {
  newRegionAttachment(s,n,p){const a=new SPINE.RegionAttachment(n,p);a.region={renderObject:null,u:0,v:0,u2:1,v2:1,width:1,height:1,degrees:0,direction:0};return a}
  newMeshAttachment(s,n,p){const a=new SPINE.MeshAttachment(n,p);a.region={renderObject:null,u:0,v:0,u2:1,v2:1,width:1,height:1,degrees:0,direction:0};return a}
  newBoundingBoxAttachment(s,n){return new SPINE.BoundingBoxAttachment(n)}
  newPathAttachment(s,n){return new SPINE.PathAttachment(n)}
  newPointAttachment(s,n){return new SPINE.PointAttachment(n)}
  newClippingAttachment(s,n){return new SPINE.ClippingAttachment(n)}
}
function load(name='crf_skn_002_0005_01'){
  return new SPINE.SkeletonBinary(new Loader()).readSkeletonData(new Uint8Array(fs.readFileSync(path.join(__dirname,'../../resources/spine/ryza',name,name+'.skel'))))
}
module.exports={SPINE,load}
