#!/usr/bin/env node
/* 许愿驱动真骨架实测：复刻 pet.js stepGaze 的写入数学，测量骨头/贴图顶点到底动多少。
 * 用法: node wish-sim.js <skel> <driverId> */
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

const skelFile = process.argv[2] || 'C:/Users/user/AppData/Roaming/ryza-assistant-app/companion/assets/example-role/crf_skn_002_0005_01.skel'
const driverId = process.argv[3] || 'neutral_l_1'

/* 加载驱动规格（渲染层同款） */
global.window = {}
new Function('window', fs.readFileSync('C:/Users/user/Projects/ryza-assistant/app/src/renderer/shared/spine-drivers.js', 'utf8'))(global.window)
const DRIVERS = global.window.SPINE_DRIVERS
const spec = DRIVERS.specs.find(s => s.id === driverId)
if (!spec) { console.error('驱动不存在:', driverId); process.exit(1) }
console.log('spec:', JSON.stringify(spec).slice(0, 400))

/* 加载骨架 */
const bin = new SPINE.SkeletonBinary(new Stub())
bin.scale = 1
const data = bin.readSkeletonData(new Uint8Array(fs.readFileSync(skelFile)))
const sk = new SPINE.Skeleton(data)

/* 控制骨存在性检查 */
const CTRL = ['control_aim_head', 'control_aim_body', 'control_roll_head', 'control_roll_neck', 'control_roll_body_upper', 'control_roll_body_lower', 'control_aim_eye', 'head', 'neck']
const B = {}
for (const n of CTRL) { const b = sk.findBone(n); B[n] = b; console.log((b ? 'OK  ' : 'MISS') + ' ' + n) }
const eyes = sk.bones.filter(b => /eye/.test(b.data.name) && !/control|handle/.test(b.data.name))
console.log('eye bones:', eyes.map(b => b.data.name).join(', '))

/* 对控制骨：记录 setup 局部坐标 + 是否有动画/约束会碰它 */
function ctrlInfo (b) {
  if (!b) return null
  return { parent: b.parent ? b.parent.data.name : null, setupXY: [b.x, b.y], constrained: !!b.data.constraint }
}
for (const n of CTRL) console.log('ctrl', n, JSON.stringify(ctrlInfo(B[n])))

/* 播一条 idle 让骨架处于真实姿态 */
const idle = data.animations.find(a => /motion_A_018_idle/.test(a.name)) || data.animations.find(a => /idle/i.test(a.name))
const st = new SPINE.AnimationState(new SPINE.AnimationStateData(data))
if (idle) { st.setAnimation(0, idle.name, true); console.log('idle anim:', idle.name) }
st.update(0.5)
st.apply(sk)
sk.updateWorldTransform(SPINE.Physics.update)

/* 基准：head 世界角/坐标 + 头部 slot 顶点 */
function snapshot () {
  sk.updateWorldTransform(SPINE.Physics.update)
  const s = {}
  for (const n of ['head', 'neck', 'center']) { const b = sk.findBone(n); s[n] = { x: +b.worldX.toFixed(1), y: +b.worldY.toFixed(1), r: +(Math.atan2(b.c, b.a) * 180 / Math.PI).toFixed(2) } }
  return s
}
function meshSnapshot () {
  /* 头部相关 slot 的世界顶点均值 */
  const out = {}
  for (const slot of sk.slots) {
    const att = slot.getAttachment ? slot.getAttachment() : null
    if (!att || !att.worldVerticesLength || att.worldVerticesLength > 400) continue
    if (!/face|head|hair|eye/.test(slot.data.name)) continue
    const vs = new Array(att.worldVerticesLength)
    att.computeWorldVertices(slot, 0, att.worldVerticesLength, vs, 0, 2)
    let mx = 0, my = 0, n = vs.length / 2
    for (let i = 0; i < vs.length; i += 2) { mx += vs[i]; my += vs[i + 1] }
    out[slot.data.name] = { x: +(mx / n).toFixed(1), y: +(my / n).toFixed(1) }
  }
  return out
}
const base = snapshot()
const baseMesh = meshSnapshot()

/* ---- 复刻 stepGaze：官方弧度 → 虚拟注视目标 → toLocal → 写控制骨 ---- */
const gnorm = 1
const MAXOFF = 140 * gnorm
/* 与 pet.js wishBegin 相同的 mix 计算 */
let headScale = 1, bodyScale = 0.8, bodyDelay = 0.6
if (spec.driver === 'eye') { headScale = 0.2; bodyScale = 0 }
for (const f of spec.followers || []) {
  if (f.part === 'body') { bodyScale = f.scale; bodyDelay = f.delay }
  if (f.part === 'head') headScale = Math.min(headScale, Math.abs(f.scale))
}
const mix = { eye: spec.driver === 'eye' ? 0.45 : 0.5, head: 1.0 * headScale, headY: 1.0 * headScale, body: 0.39 * Math.abs(bodyScale), bodyY: 0.27 * Math.abs(bodyScale) }
console.log('mix =', JSON.stringify(mix))
/* 采样弧度（与 wishSampleTarget 一致） */
const yaw = spec.yawMin + Math.random() * (spec.yawMax - spec.yawMin)
const pitch = spec.pitchMin + Math.random() * (spec.pitchMax - spec.pitchMin)
const roll = spec.rollMin + Math.random() * (spec.rollMax - spec.rollMin)
console.log('驱动弧度 yaw=%s pitch=%s roll=%s', yaw.toFixed(3), pitch.toFixed(3), roll.toFixed(3))
/* 0.72.0 标定: aim 满程 / roll 增益 260 */
const off = { dx: Math.max(-230, Math.min(142, Math.sin(yaw) * 160)), dy: Math.max(-180, Math.min(111, -Math.sin(pitch) * 185)) }
console.log('虚拟注视偏移 off =', JSON.stringify(off))

const face = sk.findBone('head')
const fx = face.worldX, fy = face.worldY
const toLocal = (bone, odx, ody, maxLocal) => {
  const parent = bone.parent
  if (!parent) return { x: odx, y: ody }
  const a = parent.worldToLocal({ x: fx, y: fy })
  const b2 = parent.worldToLocal({ x: fx + odx, y: fy + ody })
  let lx = b2.x - a.x, ly = b2.y - a.y
  const len = Math.hypot(lx, ly)
  if (maxLocal > 0 && len > maxLocal) { lx = lx / len * maxLocal; ly = ly / len * maxLocal }
  return { x: lx, y: ly }
}
/* 写入（与 pet.js 0.72.0 相同的公式与钳制） */
if (B.control_aim_head) { const l = toLocal(B.control_aim_head, off.dx, off.dy, 320); B.control_aim_head.x += l.x * mix.head; B.control_aim_head.y += l.y * mix.headY; console.log('aim_head 局部写入:', JSON.stringify(l)) }
if (B.control_aim_body) { const l = toLocal(B.control_aim_body, off.dx * Math.abs(bodyScale), off.dy * Math.abs(bodyScale), 320); B.control_aim_body.x += l.x * mix.body; B.control_aim_body.y += l.y * mix.bodyY }
if (B.control_roll_head) { const wr = roll * 160; const lr = toLocal(B.control_roll_head, wr, 0, 260); B.control_roll_head.x += lr.x }
if (B.control_roll_neck) { const wr = roll * 160; const lr = toLocal(B.control_roll_neck, wr * 0.5, 0, 130); B.control_roll_neck.x += lr.x }
if (B.control_roll_body_upper) { const wr = roll * 160; const lr = toLocal(B.control_roll_body_upper, wr * 0.6, 0, 260); B.control_roll_body_upper.x += lr.x }
if (B.control_roll_body_lower) { const wr = roll * 160; const lr = toLocal(B.control_roll_body_lower, wr * 0.3, 0, 130); B.control_roll_body_lower.x += lr.x }

/* 写入后重算：注意约束顺序——updateWorldTransform 会重跑 aim/roll 约束 */
const after = snapshot()
const afterMesh = meshSnapshot()
console.log('--- 骨骼对比 (setup基准 → 驱动后) ---')
for (const n of ['head', 'neck', 'center']) {
  const d = { dx: +(after[n].x - base[n].x).toFixed(1), dy: +(after[n].y - base[n].y).toFixed(1), drot: +(after[n].r - base[n].r).toFixed(2) }
  console.log(n, JSON.stringify(d))
}
console.log('--- 头/脸部 mesh 顶点均值对比 ---')
let maxMeshDelta = 0
for (const [name, m] of Object.entries(afterMesh)) {
  const bm = baseMesh[name] || { x: m.x, y: m.y }
  const dd = Math.hypot(m.x - bm.x, m.y - bm.y)
  maxMeshDelta = Math.max(maxMeshDelta, dd)
  if (dd > 1) console.log(name, '位移', dd.toFixed(1), 'px')
}
console.log('maxMeshDelta =', maxMeshDelta.toFixed(2), 'px  (骨架高', data.height + ')')
if (maxMeshDelta < 3) console.log('结论：视觉上几乎察觉不到 ← 这就是「没有动作」的原因')
else console.log('结论：驱动有效，可见位移存在')
/* 屏幕可见度估算: 假设桌宠渲染高度 ~500px */
const screenPx = maxMeshDelta * (500 / data.height)
console.log('估算屏幕位移 ≈', screenPx.toFixed(1), 'px (按 500px 渲染高)')
