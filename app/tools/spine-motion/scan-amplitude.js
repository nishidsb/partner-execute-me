#!/usr/bin/env node
/* 全量动画振幅扫描：找哪些动画在哪些骨上有大幅旋转/位移
 * 用途：为 spine-motion-mcp 的许愿编排挑素材段
 * 用法：node scan-amplitude.js <work.json> [--top N]
 */
const fs = require('fs')

const file = process.argv[2] || 'work/0005_01.json'
const j = JSON.parse(fs.readFileSync(file, 'utf8'))
const topN = parseInt(process.argv[process.argv.indexOf('--top') + 1] || '25', 10)

/* 忽略小骨/细节骨，聚焦身体层 */
const BODY_PAT = /(control|spine|hips|leg|arm|shoulder|neck|head|body|waist|torso)/i
const IGNORE_PAT = /(hair|skirt|ribbon|sleeve|bust|cloth|weast|item|effect|breath|physics|bust_)/i

const rows = []
for (const [name, anim] of Object.entries(j.animations)) {
  let maxRot = 0, maxRotBone = '', maxTr = 0, maxTrBone = ''
  const bones = anim.bones || {}
  for (const [boneName, timelines] of Object.entries(bones)) {
    if (IGNORE_PAT.test(boneName)) continue
    for (const [tlName, frames] of Object.entries(timelines)) {
      if (!Array.isArray(frames) || frames.length === 0) continue
      if (tlName === 'rotate') {
        let mn = Infinity, mx = -Infinity
        for (const f of frames) { const v = f.rotation ?? f.value; if (typeof v === 'number') { if (v < mn) mn = v; if (v > mx) mx = v } }
        const amp = mx - mn
        if (amp > maxRot) { maxRot = amp; maxRotBone = boneName }
      } else if (tlName === 'translate' || tlName === 'x' || tlName === 'y') {
        let mn = Infinity, mx = -Infinity
        for (const f of frames) {
          const vs = [f.x, f.y].filter(v => typeof v === 'number')
          if (!vs.length) continue
          for (const v of vs) { if (v < mn) mn = v; if (v > mx) mx = v }
        }
        const amp = mx - mn
        if (amp > maxTr) { maxTr = amp; maxTrBone = boneName }
      }
    }
  }
  if (maxRot > 0.1 || maxTr > 0.1) {
    rows.push({ name, dur: +(animDuration(anim)).toFixed(2), maxRot: +maxRot.toFixed(1), maxRotBone, maxTr: +maxTr.toFixed(1), maxTrBone })
  }
}
function animDuration (anim) {
  let d = 0
  for (const tls of [anim.bones, anim.slots, anim.ik, anim.transform, anim.path, anim.physics]) {
    if (!tls) continue
    for (const timelines of Object.values(tls)) {
      for (const frames of Object.values(timelines)) {
        if (!Array.isArray(frames)) continue
        for (const f of frames) { const t = f.time || 0; if (t > d) d = t }
      }
    }
  }
  return d || 0
}

/* 排序：身体骨旋转幅度优先 */
const bodyRows = rows.filter(r => BODY_PAT.test(r.maxRotBone) || BODY_PAT.test(r.maxTrBone))
bodyRows.sort((a, b) => (b.maxRot + b.maxTr / 10) - (a.maxRot + a.maxTr / 10))
console.log('=== 身体层旋转/位移幅度 TOP ' + topN + '（共 ' + rows.length + ' 个有活动动画）===')
console.log('name | dur | maxRot(骨) | maxTr(骨)')
for (const r of bodyRows.slice(0, topN)) {
  console.log(`${r.name} | ${r.dur}s | ${r.maxRot}° (${r.maxRotBone}) | ${r.maxTr} (${r.maxTrBone})`)
}
