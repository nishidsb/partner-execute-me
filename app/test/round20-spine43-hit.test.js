const test=require('node:test'),assert=require('node:assert/strict')
const Parts=require('../src/renderer/shared/spine-parts')
function slot(name,box){
 const attachment={worldVerticesLength:8,computeWorldVertices(skeleton,slot,start,count,out){assert.ok(skeleton.bones[0].pose);for(let i=0;i<8;i++)out[i]=box[i]}}
 return {data:{name},pose:{attachment:null,color:{a:0}},appliedPose:{attachment,color:{a:1}},bone:{data:{name:'root'}}}
}
function skeleton(slots,bones=[]){return {slots,bones:[{data:{name:'root'},pose:{worldX:0,worldY:0},appliedPose:{worldX:500,worldY:500}},...bones],drawOrder:{appliedPose:[...slots].reverse()},data:{height:800},findBone:n=>bones.find(b=>b.data.name===n)}}
test('I01 Spine4.3 applied mesh attachment is hit without legacy getAttachment',()=>{
 const s=slot('001_arm_L_060',[90,90,110,90,110,110,90,110]),sk=skeleton([s])
 assert.deepEqual(Parts.slotPolygon({},sk,s),[90,90,110,90,110,110,90,110])
 const hit=Parts.hitTest(Parts.deriveRegions({},sk,{}),100,100)
 assert.equal(hit.part,'palm');assert.equal(hit.side,'left')
 assert.equal(Parts.hitTest(Parts.deriveRegions({},sk,{}),120,120),null)
})
test('I01 Spine4.3 bone anchor uses constrained applied world pose',()=>{
 const b={data:{name:'arm_L_A4'},pose:{worldX:0,worldY:0},appliedPose:{worldX:100,worldY:200}}
 assert.deepEqual(Parts.boneWorld(skeleton([], [b]),'arm_L_A4'),{x:100,y:200})
})
test('I01 Spine4.3 applied draw order, visibility and missing attachment remain authoritative',()=>{
 const arm=slot('001_arm_L_060',[0,0,10,0,10,10,0,10]),waist=slot('060_weast',[0,0,10,0,10,10,0,10]),sk=skeleton([arm,waist])
 assert.equal(Parts.hitTest(Parts.deriveRegions({},sk,{}),5,5).part,'palm')
 arm.appliedPose.color.a=0
 assert.equal(Parts.hitTest(Parts.deriveRegions({},sk,{}),5,5).part,'waist')
 arm.appliedPose.color.a=1;arm.appliedPose.attachment=null
 assert.equal(Parts.hitTest(Parts.deriveRegions({},sk,{}),5,5).part,'waist')
})
