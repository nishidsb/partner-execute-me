'use strict'
/**
 * 0.75.9 家具坐姿校准小工具（本地零 token，配 /api/dev/shot|act 用）。
 * 用法：
 *   node tools/furn-shot.js [输出.png]     → 抓家具屏 overlay 整窗 PNG + 打印布局/坐标/微调
 *   node tools/furn-shot.js -n sofa 0 60   → 设沙发坐姿微调 dx=0 dy=60（落盘）
 *   node tools/furn-shot.js -act sofa      → 本地直调「去沙发坐下」
 * 布局矩形是 DIP 全局坐标（含副屏负 x）；截图原点=displayBounds 左上。
 */
const fs = require('fs')
const http = require('http')
const path = require('path')
const os = require('os')

function readToken () {
  const cfg = JSON.parse(fs.readFileSync(
    path.join(os.homedir(), 'AppData/Roaming/ryza-assistant-app/config.json'), 'utf8'))
  return cfg.global.companion.remoteToken
}

function get (p) {
  return new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port: 8720, path: p + (p.includes('?') ? '&' : '?') + 't=' + readToken() }, (res) => {
      const chunks = []
      res.on('data', (c) => chunks.push(c))
      res.on('end', () => resolve(Buffer.concat(chunks)))
    }).on('error', reject)
  })
}

async function main () {
  const a = process.argv.slice(2)
  if (a[0] === '-n') {
    // -n <kind> <dx> <dy>
    const r = await get('/api/dev/act?kind=nudge&for=' + a[1] + '&dx=' + a[2] + '&dy=' + a[3])
    console.log(r.toString('utf8'))
    return
  }
  if (a[0] === '-act') {
    const r = await get('/api/dev/act?kind=' + a[1])
    console.log(r.toString('utf8'))
    return
  }
  const buf = await get('/api/dev/shot')
  const j = JSON.parse(buf.toString('utf8'))
  if (!j.ok) { console.log('shot 失败: ' + (j.error || '?')); process.exit(1) }
  const out = path.resolve(a[0] || 'furn-shot.png')
  fs.writeFileSync(out, Buffer.from(j.b64, 'base64'))
  console.log('PNG → ' + out + '  (' + j.w + 'x' + j.h + ')')
  console.log('displayBounds=' + JSON.stringify(j.bounds))
  console.log('items=' + JSON.stringify(j.items))
  console.log('pos=' + JSON.stringify(j.pos) + '  nudge=' + JSON.stringify(j.nudge))
}
main().catch((e) => { console.error(e.message); process.exit(1) })
