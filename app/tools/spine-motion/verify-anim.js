#!/usr/bin/env node
/* 单动画姿态自检：加载 .skel，采样动画起止/中段姿态，报告活动范围最大的骨
 * 用法：node verify-anim.js <skel> <animationName>
 */
const fs = require('fs')
const SPINE = require('C:/Users/user/Projects/ryza-assistant/app/node_modules/spine-webgl-42/node_modules/@esotericsoftware/spine-core')

class Stub {
  newRegionAttachment (s, n, p) { const a = new SPINE.RegionAttachment(n, p); a.region = { renderObject: null, u: 0, v: 0, u2: 1, v2: 1, width: 1, height: 1, degrees: 0, direction: 0 }; return a }
  newMeshAttachment (s, n, p) { const m = new SPINE.MeshAttachment(n, p); m.region = { renderObject: null, u: 0, v: 0, u2: 1, v2: 1, width: 1, height: 1, degrees: 0, direction: 0 }; return m }
  newBoundingBoxAttachment (s, n) { return new SPINE.BoundingBoxAttachment(n) }
  newPathAttachment (s, n) { return new SPINE.PathAttachment(n) }
  newPointAttachment (s, n) { return new SPINE.PointAttachment(n) }
  newClippingAttachment (s, n) { return new SPINE.ClippingAttachment(n) }
}

function main () {
  const [file, animName] = process.argv.slice(2)
  if (!file || !animName) { console.error('用法: node verify-anim.js <skel> <animation>'); process.exit(2) }
  const data = new SPINE.SkeletonBinary(new Stub())
  data.scale = 1
  const S = data.readSkeletonData(new Uint8Array(fs.readFileSync(file)))
  const an = S.animations.find(a => a.name === animName)
  if (!an) {
    console.error('动画不存在:', animName)
    console.error('可用动画数:', S.animations.length)
    const near = S.animations.map(a => a.name).filter(n => n.includes(animName.slice(0, 8)))
    if (near.length) console.error('近似名:', near.slice(0, 5).join(', '))
    process.exit(1)
  }
  console.log(`动画 ${an.name}: 时长 ${an.duration.toFixed(2)}s, 时间线 ${an.timelines.length}`)
  const sk = new SPINE.Skeleton(S)
  const st = new SPINE.AnimationState(new SPINE.AnimationStateData(S))
  st.setAnimation(0, an.name, false)
  const N = 7
  const track = {}
  for (let i = 0; i < N; i++) {
    const t = an.duration * i / (N - 1)
    st.update(t); st.apply(sk); sk.updateWorldTransform(SPINE.Physics.update)
    for (const b of sk.bones) {
      const k = b.data.name
      if (!track[k]) track[k] = { x0: b.worldX, y0: b.worldY, mnX: b.worldX, mxX: b.worldX, mnY: b.worldY, mxY: b.worldY, mnR: b.rotation, mxR: b.rotation }
      const r = track[k]
      r.mnX = Math.min(r.mnX, b.worldX); r.mxX = Math.max(r.mxX, b.worldX)
      r.mnY = Math.min(r.mnY, b.worldY); r.mxY = Math.max(r.mxY, b.worldY)
      r.mnR = Math.min(r.mnR, b.rotation); r.mxR = Math.max(r.mxR, b.rotation)
    }
  }
  const rows = Object.entries(track)
    .map(([name, r]) => ({ name, move: Math.max(r.mxX - r.mnX, r.mxY - r.mnY), rot: r.mxR - r.mnR, y0: r.y0 }))
    .filter(r => r.move > 1 || r.rot > 2)
    .sort((a, b) => (b.move + b.rot) - (a.move + a.rot))
  console.log('骨架尺寸:', S.width.toFixed(0), 'x', S.height.toFixed(0))
  console.log('活动范围最大的骨 (move>1 或 rot>2°):')
  for (const r of rows.slice(0, 10)) {
    console.log(`  ${r.name.padEnd(30)} 位移±${r.move.toFixed(1)} 旋转±${(r.rot / 2).toFixed(1)}° 起始Y=${r.y0.toFixed(0)}`)
  }
}

main()
