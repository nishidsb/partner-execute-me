#!/usr/bin/env node
/* 从 companion 资产的 gesture.json（官方 character_performance 规格）提取 DriverDefs
 * （98 条情绪×兴趣×变体的实时姿态驱动规格）+ AttitudePatterns，生成渲染层共享模块。
 * 数据 1:1 抄自官方，本脚本不做任何发明。重跑：node tools/gen-spine-drivers.js */
const fs = require('fs')
const path = require('path')

const GESTURE = process.argv[2] ||
  'C:/Users/user/AppData/Roaming/ryza-assistant-app/companion/assets/example-role/crf_skn_002_0005_01_gesture.json'
const OUT = path.join(__dirname, '..', 'src', 'renderer', 'shared', 'spine-drivers.js')

const j = JSON.parse(fs.readFileSync(GESTURE, 'utf8'))
const eg = j.emotionalGesture

const specs = (eg.DriverDefs || [])
  .map((d) => { try { return JSON.parse(d.Spec) } catch { return null } })
  .filter(Boolean)
  // 剔除占位样板（drv_1の説明 之类）与缺字段的
  .filter((s) => s.id && typeof s.yawMin === 'number' && !/^drv_\d+の説明$/.test(s.description || ''))

const attitudes = (eg.AttitudePatterns || []).map((p) => ({
  attitude: p.attitude,
  attitudeDesc: p.attitudeDescription,
  description: p.description,
  patternId: p.patternId,
  oneShotAnimation: p.oneShotAnimation || '',
  weight: p.weight,
  repeatMin: p.repeatMin,
  repeatMax: p.repeatMax,
  dwell: p.dwell,
  moveSpeed: p.moveSpeed,
  size: p.size
}))

const patternDefs = (eg.GesturePatternDefs || []).map((p) => ({
  patternId: p.patternId,
  description: p.description,
  directions: p.directions,
  tilts: p.tilts,
  points: p.points,
  eyeMovement: p.eyeMovement,
  bodyMovement: p.bodyMovement,
  bodyTilt: p.bodyTilt,
  faceMovement: p.faceMovement
}))

const js = `/* 由 tools/gen-spine-drivers.js 生成，不要手改（重跑：node tools/gen-spine-drivers.js）
 * 数据 1:1 抄自 companion 资产 gesture.json（官方 character_performance 规格 v4）：
 * - specs：DriverDefs，${specs.length} 条实时姿态驱动规格（情绪×兴趣×变体）。
 *   yaw/pitch/roll 为弧度区间；pitch 负=上看/正=下看；driver:'head'|'eye'；
 *   followers=[{part,scale,delay}] 身体跟随；rollFollowSpeed 倾斜平滑速度。
 * - attitudes：AttitudePatterns，${attitudes.length} 条说话/待机情绪→姿态模式的加权随机表。
 * - patternDefs：GesturePatternDefs，${patternDefs.length} 条姿态模式的路线/倾斜配方。
 * 许愿用法：聊天 [action:drv:shy_h_1] → 渲染层按 spec 实时驱动 aim/roll 控制骨。 */
;(function (root) {
  root.SPINE_DRIVERS = {
    source: 'gesture.json crf_skn_002_0005_01 (schemaVersion ' + ${JSON.stringify(j.schemaVersion)} + ')',
    specs: ${JSON.stringify(specs)},
    attitudes: ${JSON.stringify(attitudes)},
    patternDefs: ${JSON.stringify(patternDefs)}
  }
})(typeof window !== 'undefined' ? window : globalThis)
`
fs.writeFileSync(OUT, js)
console.log('written', OUT, '| specs:', specs.length, '| attitudes:', attitudes.length, '| patternDefs:', patternDefs.length)
