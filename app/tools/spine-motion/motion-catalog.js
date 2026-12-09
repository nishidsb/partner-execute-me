#!/usr/bin/env node
/* 动画目录测绘：真骨架加载 → 全动画时长/骨骼签名/官方语义标签 → 产出许愿素材总表
 * 用法: node motion-catalog.js [skel路径] [输出json]
 * 输出字段: name, dur, seg(五段归属), bones(动了哪些身体骨), rotMax(最大旋转幅度), label(官方 MotionGroups 日文标签)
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

const skelFile = process.argv[2] || 'C:/Users/user/AppData/Roaming/ryza-assistant-app/companion/assets/example-role/crf_skn_002_0005_01.skel'
const outFile = process.argv[3] || path.join(__dirname, 'motion-catalog.json')

/* 官方语义标签（gesture.json MotionGroups 140 条，能抄就别自造） */
const GESTURE_JSON = 'C:/Users/user/Downloads/官方已出皮肤合集/crf_skn_002_0005_01/crf_skn_002_0005_01_gesture.json'
const labelOf = {}
try {
  const gj = JSON.parse(fs.readFileSync(GESTURE_JSON, 'utf8'))
  for (const g of gj.emotionalGesture.MotionGroups) {
    for (const an of [g.AnimName_1, g.AnimName_2]) {
      if (an && !labelOf[an]) labelOf[an] = { label: g.Label, groupId: g.GroupId, blend: parseFloat(g.BlendTime) || 0.6 }
    }
  }
} catch (e) { console.error('gesture.json 读取失败(继续，无标签):', e.message) }

/* 加载真骨架 */
const bin = new SPINE.SkeletonBinary(new Stub())
bin.scale = 1
const data = bin.readSkeletonData(new Uint8Array(fs.readFileSync(skelFile)))
console.log('动画总数:', data.animations.length)

/* 身体骨签名：忽略头发/裙摆等物理骨 */
const IGNORE = /(hair|skirt|ribbon|sleeve|bust|cloth|weast|item|effect|physics|breath|face|eye|mouth|brow)/i
function segOf (name) {
  return /_in_up$/.test(name) ? 'in_up' : /_in_down$/.test(name) ? 'in_down'
    : /_out_up$/.test(name) ? 'out_up' : /_out_down$/.test(name) ? 'out_down'
    : /_active$/.test(name) ? 'active' : /_idle$/.test(name) ? 'idle' : 'oneshot'
}
const rows = []
for (const anim of data.animations) {
  const name = anim.name
  if (/^motion_A_\d+_idle$/.test(name) && !/018/.test(name)) { /* idle 变体也记录 */ }
  let dur = 0
  const bones = new Set()
  for (const tl of anim.timelines) {
    const n = tl instanceof SPINE.RotateTimeline || tl instanceof SPINE.TranslateTimeline
      ? (tl.bone ? tl.bone.data.name : '') : ''
    if (n && !IGNORE.test(n)) bones.add(n)
  }
  try { dur = anim.duration } catch { }
  rows.push({
    name,
    seg: segOf(name),
    dur: +dur.toFixed(2),
    bodyBones: [...bones].slice(0, 14),
    label: (labelOf[name] || {}).label || '',
    groupId: (labelOf[name] || {}).groupId || '',
    blend: (labelOf[name] || {}).blend || ''
  })
}
fs.writeFileSync(outFile, JSON.stringify({ source: skelFile, count: rows.length, rows }, null, 1))
console.log('已写出', outFile)
const labeled = rows.filter(r => r.label)
console.log('带官方标签:', labeled.length)
console.log('分段统计:', ['active', 'in_up', 'in_down', 'out_up', 'out_down', 'oneshot', 'idle'].map(s => s + '=' + rows.filter(r => r.seg === s).length).join(' '))
