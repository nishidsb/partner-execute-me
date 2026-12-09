#!/usr/bin/env node
/* 全身关键点世界坐标采样：验证新动画是"全身动"还是"只有上半身动"
 * 用法: node measure-body.js <skel或json> <animationName> [samples]
 *
 * 关键点: head(头) neck center(髋) leg_R_A5/leg_L_A5(脚尖) arm_L_M/arm_R_M(手)
 * 报告每个采样时刻的世界 x/y，以及相对 setup 姿态的位移占骨架高的百分比。
 */
const fs = require('fs')
const path = require('path')
const SPINE = require('C:/Users/user/Projects/ryza-assistant/app/node_modules/spine-webgl-42/node_modules/@esotericsoftware/spine-core')

class Stub {
  newRegionAttachment (s, n, p) { const a = new SPINE.RegionAttachment(n, p); a.region = { renderObject: null, u: 0, v: 0, u2: 1, v2: 1, width: 1, height: 1, degrees: 0, direction: 0 }; return a }
  newMeshAttachment (s, n, p) { const m = new SPINE.MeshAttachment(n, p); m.region = { renderObject: null, u: 0, v: 0, u2: 1, v2: 1, width: 1, height: 1, degrees: 0, direction: 0 }; return m }
  newBoundingBoxAttachment (s, n) { return new SPINE.BoundingBoxAttachment(n) }
  newPathAttachment (s, n) { return new SPINE.PathAttachment(n) }
  newPointAttachment (s, n) { return new SPINE.PointAttachment(n) }
  newClippingAttachment (s, n) { return new SPINE.ClippingAttachment(n) }
}

function load (file) {
  if (/\.json$/i.test(file)) {
    const data = new SPINE.SkeletonJson(new Stub())
    return data.readSkeletonData(fs.readFileSync(file, 'utf8'))
  }
  const data = new SPINE.SkeletonBinary(new Stub())
  data.scale = 1
  return data.readSkeletonData(new Uint8Array(fs.readFileSync(file)))
}

const KEYS = ['head', 'neck', 'center', 'leg_R_A5', 'leg_L_A5', 'leg_R_A2', 'leg_L_A2', 'arm_L_M', 'arm_R_M']

function main () {
  const [file, animName, nStr] = process.argv.slice(2)
  if (!file || !animName) { console.error('用法: node measure-body.js <skel|json> <animation> [samples]'); process.exit(2) }
  const data = load(file)
  const an = data.animations.find(a => a.name === animName)
  if (!an) { console.error('动画不存在:', animName); process.exit(1) }
  const sk = new SPINE.Skeleton(data)
  const st = new SPINE.AnimationState(new SPINE.AnimationStateData(data))
  st.setAnimation(0, animName, false)
  const N = parseInt(nStr || '9', 10)
  const idx = {}
  for (const k of KEYS) { const b = sk.findBone(k); if (b) idx[k] = b; else console.error('!! 找不到骨:', k) }
  /* setup 姿态基准 */
  sk.updateWorldTransform(SPINE.Physics.update)
  const setup = {}
  for (const [k, b] of Object.entries(idx)) setup[k] = { x: b.worldX, y: b.worldY }
  const footGround = Math.min(setup.leg_R_A5.y, setup.leg_L_A5.y)
  const H = data.height
  console.log(`动画 ${an.name} 时长=${an.duration.toFixed(2)}s 骨架高=${H.toFixed(0)} setup脚尖最低y=${footGround.toFixed(0)}`)
  const rows = []
  for (let i = 0; i < N; i++) {
    const t = an.duration * i / (N - 1)
    /* 每个样本用全新 AnimationState：AnimationState.update 是增量累加，复用会串时间 */
    const st2 = new SPINE.AnimationState(new SPINE.AnimationStateData(data))
    st2.setAnimation(0, animName, false)
    sk.setToSetupPose()
    st2.update(t); st2.apply(sk); sk.updateWorldTransform(SPINE.Physics.update)
    const line = [`t=${t.toFixed(2)}`]
    const row = { t }
    for (const [k, b] of Object.entries(idx)) {
      const dx = b.worldX - setup[k].x, dy = b.worldY - setup[k].y
      row[k] = { x: b.worldX, y: b.worldY, dx, dy }
      line.push(`${k}(${b.worldX.toFixed(0)},${b.worldY.toFixed(0)})`)
    }
    rows.push(row)
    console.log(line.join(' '))
  }
  /* 汇总: 各关键点最大位移(占骨架高%) */
  console.log('--- 位移幅度 (占骨架高%) ---')
  for (const k of Object.keys(idx)) {
    let mx = 0, my = 0
    for (const r of rows) { mx = Math.max(mx, Math.abs(r[k].dx)); my = Math.max(my, Math.abs(r[k].dy)) }
    console.log(`${k.padEnd(10)} |dx|=${(mx / H * 100).toFixed(1)}% |dy|=${(my / H * 100).toFixed(1)}%`)
  }
  /* 结束帧姿态形状: 头/髋/脚 的 y 差 → 是否躺平 */
  const last = rows[rows.length - 1]
  const dyHeadFoot = Math.abs(last.head.y - Math.min(last.leg_R_A5.y, last.leg_L_A5.y))
  const dxHeadFoot = Math.abs(last.head.x - Math.min(last.leg_R_A5.x, last.leg_L_A5.x))
  console.log(`--- 末帧姿态: 头-脚 y差=${dyHeadFoot.toFixed(0)} (占高${(dyHeadFoot / H * 100).toFixed(1)}%) x差=${dxHeadFoot.toFixed(0)} → ${dyHeadFoot < dxHeadFoot ? '已躺平(水平)' : '未躺平(仍直立)'}; 脚尖最低y=${Math.min(last.leg_R_A5.y, last.leg_L_A5.y).toFixed(0)} vs setup地面=${footGround.toFixed(0)}`)
}

main()
