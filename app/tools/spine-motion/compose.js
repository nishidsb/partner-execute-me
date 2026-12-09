#!/usr/bin/env node
/* spine-motion-mcp 核心编排引擎（第三步：许愿式新动作）
 * 在 skel→JSON（结构无损验证通过，见 verify-roundtrip.js）的基础上
 * 对 4.2 JSON 的 animations 做时间线级编排，产出新 JSON → 经
 * SpineSkeletonDataConverter.exe（JSON→skel 写入侧无损）回装 .skel。
 *
 * 只改运行时数据，不动骨骼绑定（硬约束：.spine 源工程不存在）。
 *
 * 编排模型：输出动画 = copy(base) 之后按顺序应用 ops：
 *   - amplify  ：把（当前输出或指定源动画的）时间线值按系数放大/偏移
 *   - author   ：在指定骨上直接写入 rotate/translate 关键帧（整体替换该时间线）
 *   - splice   ：从指定源动画截取 [from,to] 段（边界插值）平移到 at，覆盖输出对应时间线
 *
 * 用法：node compose.js <recipe.json> [out.json]
 * recipe:
 * {
 *   "name": "motion_A_900_lie_side",
 *   "base": "motion_A_009_idle",
 *   "ops": [
 *     {"op":"amplify","bonePat":"waist|body","rotateFactor":3},
 *     {"op":"author","bone":"body","rotate":[{"t":0,"v":0},{"t":1.5,"v":-65}]},
 *     {"op":"splice","source":"motion_add_C_011_active","from":0.2,"to":1.2,"at":0}
 *   ]
 * }
 */
const fs = require('fs')
const path = require('path')
const { execFileSync } = require('child_process')

const CONVERTER = path.join(__dirname, 'bin', 'SpineSkeletonDataConverter.exe')

/* ---------- 时间线工具 ---------- */

function tlList (anim, kind) { return anim[kind] || {} }

/* 找到 timeline 所有者（bone 名 / slot 路径）下的具体 keyframes */
function eachBoneTl (anim, fn) {
  for (const [boneName, tls] of Object.entries(anim.bones || {})) {
    for (const [tlName, frames] of Object.entries(tls)) {
      if (Array.isArray(frames)) fn(boneName, tlName, frames)
    }
  }
}

/* 贝塞尔求值：curve [x1,y1,x2,y2] 为绝对坐标，段 (t0,v0)->(t1,v1) */
function bezierY (t, t0, v0, t1, v1, c) {
  // 将 x(t) 反解为参数 u（二分），再取 y(u)
  const x1 = c[0], y1 = c[1], x2 = c[2], y2 = c[3]
  let lo = 0, hi = 1
  for (let i = 0; i < 24; i++) {
    const u = (lo + hi) / 2
    const xu = bezier(u, t0, x1, x2, t1)
    if (xu < t) lo = u; else hi = u
  }
  const u = (lo + hi) / 2
  return bezier(u, v0, y1, y2, v1)
}
function bezier (u, a, b, c, d) {
  const v = 1 - u
  return v * v * v * a + 3 * v * v * u * b + 3 * v * u * u * c + u * u * u * d
}

/* 在 keyframes 数组中取时间 t 处的值（支持 rotate=value / translate=x,y），
 * 缺 keyframe 字段的帧 [{}] 视为 setup 值（rotate 传 setupRot，translate 传 0） */
function evalAt (frames, t, pick, setupVal) {
  const vals = frames.map(f => ({ time: f.time || 0, v: pick(f), curve: f.curve, stepped: f.curve === 'stepped' }))
  if (!vals.length) return setupVal
  if (t <= vals[0].time) return vals[0].v !== undefined ? vals[0].v : setupVal
  for (let i = 0; i < vals.length - 1; i++) {
    const a = vals[i], b = vals[i + 1]
    if (t >= a.time && t <= b.time) {
      const av = a.v !== undefined ? a.v : setupVal
      const bv = b.v !== undefined ? b.v : setupVal
      if (a.stepped || b.stepped && a.time === t) return av
      if (a.stepped) return av
      if (b.stepped) return b.time === t ? bv : (t < b.time ? av : bv)
      if (t === b.time) return bv
      if (Array.isArray(a.curve)) {
        return bezierY(t, a.time, av, b.time, bv, a.curve)
      }
      const u = (t - a.time) / (b.time - a.time || 1)
      return av + (bv - av) * u
    }
  }
  const last = vals[vals.length - 1]
  return last.v !== undefined ? last.v : setupVal
}

function rotOf (f) { return f.value !== undefined ? f.value : (f.angle !== undefined ? f.angle : undefined) }

/* ---------- 三种编排操作 ---------- */

/* op.author：整体替换某骨的 rotate/translate 时间线 */
function opAuthor (out, op) {
  if (!out.bones) out.bones = {}
  if (!out.bones[op.bone]) out.bones[op.bone] = {}
  const tls = out.bones[op.bone]
  if (op.rotate) {
    tls.rotate = op.rotate.map(k => {
      const f = { time: k.t, value: k.v }
      if (k.curve === 'stepped') f.curve = 'stepped'
      else if (Array.isArray(k.curve)) f.curve = k.curve
      return f
    })
  }
  if (op.translate) {
    tls.translate = op.translate.map(k => {
      const f = { time: k.t }
      if (k.x !== undefined) f.x = k.x
      if (k.y !== undefined) f.y = k.y
      if (k.curve === 'stepped') f.curve = 'stepped'
      else if (Array.isArray(k.curve)) f.curve = k.curve
      return f
    })
  }
}

/* op.amplify：对匹配骨名的时间线值放大/偏移（在输出动画上原地改） */
function opAmplify (out, op) {
  const pat = new RegExp(op.bonePat || '.', 'i')
  const rf = op.rotateFactor !== undefined ? op.rotateFactor : 1
  const ro = op.rotateOffset !== undefined ? op.rotateOffset : 0
  const tf = op.translateFactor !== undefined ? op.translateFactor : 1
  const tx = op.translateOffsetX !== undefined ? op.translateOffsetX : 0
  const ty = op.translateOffsetY !== undefined ? op.translateOffsetY : 0
  let touched = 0
  eachBoneTl(out, (boneName, tlName, frames) => {
    if (!pat.test(boneName)) return
    if (tlName === 'rotate' && (rf !== 1 || ro !== 0)) {
      for (const f of frames) { const v = rotOf(f); if (v !== undefined) f.value = v * rf + ro }
      touched++
    } else if (tlName === 'translate' && (tf !== 1 || tx !== 0 || ty !== 0)) {
      for (const f of frames) {
        if (f.x !== undefined) f.x = f.x * tf + tx
        if (f.y !== undefined) f.y = f.y * tf + ty
      }
      touched++
    }
  })
  return touched
}

/* op.splice：从源动画截取 [from,to]，边界插值，平移到 at，覆盖输出 */
function opSplice (srcAnim, out, op, setupRotOf) {
  const from = op.from || 0, to = op.to, at = op.at || 0
  if (!(to > from)) throw new Error('splice 需 to>from')
  const len = to - from
  /* 深拷贝源动画的 bones 结构 */
  const src = JSON.parse(JSON.stringify(srcAnim))
  for (const [boneName, tls] of Object.entries(src.bones || {})) {
    for (const [tlName, frames] of Object.entries(tls)) {
      if (!Array.isArray(frames) || !frames.length) continue
      /* 边界值 */
      const before = frames.filter(f => (f.time || 0) <= from)
      const after = frames.filter(f => (f.time || 0) >= to)
      if (!before.length && !after.length) { tls[tlName] = []; continue }
      /* 在 from/to 处求边界帧 */
      const pick = tlName === 'rotate' ? rotOf : (tlName === 'translate' ? (f => [f.x, f.y]) : null)
      const makeBoundary = (t, side) => {
        if (!pick) return frames.find(f => (f.time || 0) === t) ? [{ ...frames.find(f => (f.time || 0) === t), time: t }] : null
        if (tlName === 'rotate') {
          const v = evalAt(frames, t, rotOf, 0)
          return [{ time: t, value: v }]
        }
        if (tlName === 'translate') {
          const x = evalAt(frames, t, f => f.x, 0)
          const y = evalAt(frames, t, f => f.y, 0)
          return [{ time: t, x, y }]
        }
        return null
      }
      const inner = frames.filter(f => (f.time || 0) > from && (f.time || 0) < to)
      const win = []
      const bf = makeBoundary(from)
      if (bf) win.push(...bf)
      win.push(...inner)
      const af = makeBoundary(to)
      if (af) win.push(...af)
      if (!win.length) { tls[tlName] = []; continue }
      /* 平移时间到 at */
      for (const f of win) f.time = Math.round((at + (f.time - from)) * 1e4) / 1e4
      tls[tlName] = win
    }
  }
  /* 覆盖输出对应轨道 */
  for (const [boneName, tls] of Object.entries(src.bones || {})) {
    if (!out.bones) out.bones = {}
    if (!out.bones[boneName]) out.bones[boneName] = {}
    Object.assign(out.bones[boneName], tls)
  }
}

/* op.authorSlot：编写 slot 的 attachment 切换时间线（闭眼/换嘴型等贴图替换）
 * frames 里不带 name 的帧 = 隐藏当前附件（attachment→null），带 name = 切换到指定贴图 */
function opAuthorSlot (out, op) {
  if (!out.slots) out.slots = {}
  if (!out.slots[op.slot]) out.slots[op.slot] = {}
  out.slots[op.slot].attachment = (op.frames || []).map(k => {
    const f = { time: k.t }
    if (k.name) f.name = k.name
    return f
  })
}

/* op.authorIk：编写 IK 约束 mix 时间线（4.2 JSON: animations.ik[name]=[{time,mix,...}]）
 * 用途：如躺下时释放手臂接触 IK（目标骨挂 root，不释放手会被钉在原地） */
function opAuthorIk (out, op) {
  if (!out.ik) out.ik = {}
  out.ik[op.constraint] = (op.frames || []).map(k => {
    const f = { time: k.t, mix: k.mix !== undefined ? k.mix : 1 }
    if (k.curve === 'stepped') f.curve = 'stepped'
    else if (Array.isArray(k.curve)) f.curve = k.curve
    return f
  })
}

/* op.spliceMerge：与 splice 相同截取逻辑，但把窗口帧**追加**到输出已有时间线
 * （用于多段拼接：起身段→踏步段→坐下段，各自覆盖不同时间区间互不覆盖） */
function opSpliceMerge (srcAnim, out, op) {
  const from = op.from || 0, to = op.to, at = op.at || 0
  if (!(to > from)) throw new Error('spliceMerge 需 to>from')
  const src = JSON.parse(JSON.stringify(srcAnim))
  if (!out.bones) out.bones = {}
  for (const [boneName, tls] of Object.entries(src.bones || {})) {
    for (const [tlName, frames] of Object.entries(tls)) {
      if (!Array.isArray(frames) || !frames.length) continue
      const pick = tlName === 'rotate' ? rotOf : (tlName === 'translate' ? (f => [f.x, f.y]) : null)
      const makeBoundary = (t) => {
        if (!pick) return frames.find(f => (f.time || 0) === t) ? [{ ...frames.find(f => (f.time || 0) === t), time: t }] : null
        if (tlName === 'rotate') return [{ time: t, value: evalAt(frames, t, rotOf, 0) }]
        return [{ time: t, x: evalAt(frames, t, f => f.x, 0), y: evalAt(frames, t, f => f.y, 0) }]
      }
      const inner = frames.filter(f => (f.time || 0) > from && (f.time || 0) < to)
      const win = []
      const bf = makeBoundary(from)
      if (bf) win.push(...bf)
      win.push(...inner)
      const af = makeBoundary(to)
      if (af) win.push(...af)
      for (const f of win) f.time = Math.round((at + (f.time - from)) * 1e4) / 1e4
      if (!out.bones[boneName]) out.bones[boneName] = {}
      const dst = out.bones[boneName][tlName]
      /* 追加并按时间排序去重 */
      const merged = [...(Array.isArray(dst) ? dst : []), ...win]
      merged.sort((a, b) => (a.time || 0) - (b.time || 0))
      out.bones[boneName][tlName] = merged
    }
  }
}

/* ---------- 主流程 ---------- */

function compose (recipe, skelJsonPath) {
  const j = JSON.parse(fs.readFileSync(skelJsonPath, 'utf8'))
  const anims = j.animations
  const baseName = recipe.base
  if (!anims[baseName]) throw new Error('base 动画不存在: ' + baseName)
  const out = JSON.parse(JSON.stringify(anims[baseName]))
  for (const op of recipe.ops || []) {
    if (op.op === 'author') opAuthor(out, op)
    else if (op.op === 'authorSlot') opAuthorSlot(out, op)
    else if (op.op === 'authorIk') opAuthorIk(out, op)
    else if (op.op === 'amplify') opAmplify(out, op)
    else if (op.op === 'splice') {
      if (!anims[op.source]) throw new Error('source 动画不存在: ' + op.source)
      opSplice(anims[op.source], out, op)
    } else if (op.op === 'spliceMerge') {
      if (!anims[op.source]) throw new Error('source 动画不存在: ' + op.source)
      opSpliceMerge(anims[op.source], out, op)
    } else throw new Error('未知 op: ' + op.op)
  }
  /* 动画时长 = 全时间线最大 time */
  let dur = 0
  eachBoneTl(out, (b, tl, frames) => { for (const f of frames) { const t = f.time || 0; if (t > dur) dur = t } })
  for (const tls of [out.ik, out.transform]) {
    if (!tls) continue
    for (const frames of Object.values(tls)) {
      if (Array.isArray(frames)) for (const f of frames) { const t = f.time || 0; if (t > dur) dur = t }
    }
  }
  for (const tls of Object.values(out.slots || {})) {
    for (const frames of Object.values(tls)) {
      if (Array.isArray(frames)) for (const f of frames) { const t = f.time || 0; if (t > dur) dur = t }
    }
  }
  anims[recipe.name] = out
  return { json: j, duration: dur, timelines: Object.keys(out.bones || {}).length }
}

function exportSkel (jsonPath, outSkelPath) {
  execFileSync(CONVERTER, [jsonPath, outSkelPath], { stdio: 'pipe' })
  return outSkelPath
}

function main () {
  const [recipeFile, outFile] = process.argv.slice(2)
  if (!recipeFile) {
    console.error('用法: node compose.js <recipe.json> [out.json]')
    console.error('recipe 见文件头注释。')
    process.exit(2)
  }
  const recipe = JSON.parse(fs.readFileSync(recipeFile, 'utf8'))
  const skelJsonPath = recipe.skelJson || path.join(__dirname, 'work', '0005_01.json')
  const { json, duration, timelines } = compose(recipe, skelJsonPath)
  const outJson = outFile || path.join(__dirname, 'work', recipe.name + '.json')
  fs.writeFileSync(outJson, JSON.stringify(json))
  console.log(`✅ 编排完成: ${recipe.name} 时长=${duration.toFixed(2)}s 覆盖骨=${timelines} -> ${outJson}`)
  /* 默认顺带导出 skel */
  if (recipe.exportSkel !== false) {
    const outSkel = outJson.replace(/\.json$/, '.skel')
    exportSkel(outJson, outSkel)
    console.log(`✅ 已导出 skel: ${outSkel}`)
  }
}

module.exports = { compose, exportSkel, evalAt }
if (require.main === module) main()
