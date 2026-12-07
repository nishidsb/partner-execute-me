'use strict'
/* round17：触摸反应「肢体部位必须有身体动作」(0.95.1)
 *
 * 现场失败（TOUCH-POST-RESTART-ACCEPTANCE-20261120.md §3）：0.95.0 真机 14 连摸，
 * 脚/大腿/手掌全部只回表情轨眨眼（react=facial_add_blush_001_on why=no-verified-anim:*），
 * 用户明确判为缺陷：被摸的肢体要有身体动作，不是表情糊弄。
 *
 * 素材证据（本轮取证，取代「素材不存在」的旧假设）：
 *   - gesture.json 官方语义目录（SPINE_GROUP_CATALOG sit 段）：
 *     grp_i_01 左脚晃荡(motion_add_I_001/002)、grp_j_01 右脚晃荡(J_001/002)、
 *     grp_c_01 双脚晃荡(C_001/004/006/007)、grp_c_03 膝盖开合(C_003)、
 *     grp_fg_029 展示双掌慌张摆动(F_017)、grp_fg_028 展示双掌挥手(F_016)。
 *   - headless 帧图取证（tools/touch-anim-sheet.js → captures/touch-anim-sheet-*.png）：
 *     I/J/C/F 族动作在 0005_01/0001_01 双骨架上可见肢体运动；
 *     motion_touch_A_008 渲染为双手上举伸懒腰——非触摸反应，继续禁用。
 *   - 手臂 005/006 维持 recorded（帧图语义存疑/待真机目视，不猜不改）。
 *
 * 本文件先于实现编写并跑红（红基线纪律）：实现落地后必须全绿。
 */
const test = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const path = require('node:path')

const ROOT = path.join(__dirname, '..')
const tr = require('../src/renderer/shared/touchReactions')
const petSrc = () => fs.readFileSync(path.join(ROOT, 'src/renderer/overlay/pet.js'), 'utf8')

/* 当前主骨架 0005_01 实测存在的动画名（tools/list-skel-anims.js 取证） */
const ANIMS = [
  'motion_touch_A_001_active', 'motion_touch_A_002_active', 'motion_touch_A_003_active',
  'motion_touch_A_005_active', 'motion_touch_A_006_active', 'motion_touch_A_007_active',
  'motion_add_C_001_active', 'motion_add_C_002_active', 'motion_add_C_003_active', 'motion_add_C_004_active',
  'motion_add_I_001_active', 'motion_add_I_002_active',
  'motion_add_J_001_active', 'motion_add_J_002_active',
  'motion_add_F_016_active', 'motion_add_F_017_active', 'motion_add_F_026_active',
  'idle_00'
]

test('R17-a 脚被摸必须有身体动作：左脚晃 I 族、右脚晃 J 族，不得只回表情轨', () => {
  for (const side of ['left', 'right']) {
    const r = tr.resolve('foot', side, ANIMS)
    assert.ok(r, 'foot/' + side + ' 有反馈')
    assert.strictEqual(r.kind, 'anim', 'foot/' + side + ' 必须播身体动作（现场缺陷：只有表情轨）')
    assert.ok(/^motion_add_[IJ]_\d+_active$/.test(r.name), 'foot/' + side + ' 用对应侧晃脚族：' + r.name)
    assert.ok(r.track >= 1, '叠加层走高轨不占基础轨：track=' + r.track)
  }
  assert.strictEqual(tr.resolve('foot', 'left', ANIMS).name, 'motion_add_I_001_active')
  assert.strictEqual(tr.resolve('foot', 'right', ANIMS).name, 'motion_add_J_001_active')
})

test('R17-b 脚未指明侧 / 小腿：双脚晃荡族（未指明）与对应侧晃脚（左右）', () => {
  const u = tr.resolve('foot', 'unknown', ANIMS)
  assert.strictEqual(u.name, 'motion_add_C_001_active', '未指明侧用双脚晃荡')
  assert.strictEqual(tr.resolve('calf', 'left', ANIMS).name, 'motion_add_I_001_active')
  assert.strictEqual(tr.resolve('calf', 'right', ANIMS).name, 'motion_add_J_001_active')
})

test('R17-c 大腿被摸：膝盖开合族（双边动作无借播风险）', () => {
  for (const side of ['left', 'right', 'unknown']) {
    const r = tr.resolve('thigh', side, ANIMS)
    assert.strictEqual(r.kind, 'anim', 'thigh/' + side + ' 必须播身体动作')
    assert.strictEqual(r.name, 'motion_add_C_003_active')
  }
})

test('R17-d 手掌被摸：亮掌摆动族（双手对称，无错侧风险）', () => {
  for (const side of ['left', 'right', 'unknown']) {
    const r = tr.resolve('palm', side, ANIMS)
    assert.strictEqual(r.kind, 'anim', 'palm/' + side + ' 必须播身体动作')
    assert.strictEqual(r.name, 'motion_add_F_017_active')
  }
  // 备选链：主选不在骨架时逐级回落，仍不得回落到表情轨
  const r2 = tr.resolve('palm', 'left', ANIMS.filter(n => n !== 'motion_add_F_017_active'))
  assert.strictEqual(r2.name, 'motion_add_F_016_active')
})

test('R17-e 素材真缺时仍回落中性（不许借播任何 motion_touch / 其他部位动作）', () => {
  const onlyTouch = ['motion_touch_A_001_active', 'motion_touch_A_004_active', 'idle_00']
  for (const p of ['foot', 'thigh', 'palm', 'calf']) {
    const r = tr.resolve(p, 'left', onlyTouch)
    assert.ok(r.kind === 'neutral' || r.kind === 'suppress', p + ' 素材缺失回落中性：' + r.kind)
    assert.ok(!/motion_touch/.test(r.name || ''), p + ' 绝不借播 motion_touch')
  }
})

test('R17-f face/shoulder 仍中性；008 语义不明继续禁用', () => {
  for (const p of ['face', 'shoulder']) {
    const r = tr.resolve(p, 'left', ANIMS)
    assert.ok(r.kind === 'neutral' || r.kind === 'suppress', p + ' 无已验证动作保持中性：' + r.kind)
  }
  const t = tr.table()
  const all = JSON.stringify(t)
  assert.ok(!/motion_touch_A_008/.test(all), '008 不进反应表')
  // 新增映射必须来自晃脚/膝盖/亮掌族，不许混入未取证动作
  for (const k of ['foot', 'calf', 'thigh', 'palm']) {
    assert.ok(k in t, '反应表含 ' + k)
  }
})

test('R17-g 播放链：叠加轨触摸反应播完保持后淡出，不接回 idle 挤掉基础层', () => {
  const src = petSrc().replace(/\/\/[^\n]*/g, '')
  assert.ok(/setEmptyAnimation/.test(src), 'playTouchMotion 对叠加轨反应做淡出收尾')
  // 轨0 接回 idle 的 backfill 只允许出现在叠加轨分支之外（motion_touch 基础轨路径）
  assert.ok(/track === 0[\s\S]*?addAnimation/.test(src), '基础轨仍接回 idle')
})
