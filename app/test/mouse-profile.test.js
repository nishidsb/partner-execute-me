/**
 * 鼠标轨迹画像（0.53.6 第三批⑩）
 * 锁死的点：桶分类阈值 / 采样累计 / 落盘+历史日压实 / recent 窗口 / 接线静态护栏。
 */
'use strict'
const test = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const R = (p) => fs.readFileSync(path.join(__dirname, p), 'utf8')
const mouse = require('../src/main/profile/mouse')

function tmpDir () {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'mouse-profile-'))
}

test('0.53.6 桶键格式与分类阈值', () => {
  const k = mouse.bucketKey(new Date(2026, 10, 10, 21, 27, 33).getTime())
  assert.strictEqual(k, '21:25', '5 分钟向下取整')

  // n=12（1 分钟采样），still：基本没动
  assert.strictEqual(mouse.classify({ n: 12, d: 30, m: 1 }), 'still')
  // fine：一直在动但速度温和（12 采样 × 5s = 60s，6000px → 100px/s）
  assert.strictEqual(mouse.classify({ n: 12, d: 6000, m: 10 }), 'fine')
  // wild：12 采样 × 5s，18000px → 300px/s？不——60s 走 18000px = 300px/s。
  // 阈值 1500px/s = 60 秒内 90000px：极端甩动才命中
  assert.strictEqual(mouse.classify({ n: 12, d: 90001, m: 12 }), 'wild')
  assert.strictEqual(mouse.classify({ n: 12, d: 90000, m: 12 }), 'fine', '恰好阈值不越界')
  assert.strictEqual(mouse.classify(null), 'empty')
  assert.strictEqual(mouse.classify({ n: 0, d: 100, m: 0 }), 'empty')
})

test('0.53.6 采样累计：屏幕注入 + 距离聚合 + 瞬移不计', () => {
  const dir = tmpDir()
  let pt = { x: 100, y: 100 }
  mouse._setScreen({
    getCursorScreenPoint: () => pt,
    getDisplayNearestPoint: () => ({ id: 2 })
  })
  try {
    mouse.start({ pcDir: dir, log: () => {} })
    mouse.sampleOnce()                       // 建立 last 基线
    pt = { x: 200, y: 100 }                  // 动了 100px
    mouse.sampleOnce()
    pt = { x: 200, y: 100 }                  // 没动
    mouse.sampleOnce()
    const st = mouse._state()
    assert.strictEqual(st.cur.n, 3)
    assert.strictEqual(Math.round(st.cur.d), 100)
    assert.strictEqual(st.cur.m, 1, '只有一步超过 MOVE_PX')
    assert.strictEqual(st.cur.disp['2'], 3, '显示器计数')

    // 瞬移（>4000px）不计入
    pt = { x: 9000, y: 9000 }
    mouse.sampleOnce()
    const st2 = mouse._state()
    assert.strictEqual(Math.round(st2.cur.d), 100, '瞬移距离不进轨迹')
    assert.strictEqual(st2.cur.m, 1)
  } finally {
    mouse.stop()
    mouse._setScreen(null)
  }
})

test('0.53.6 落盘：当天留桶 + 历史日压实 + 60 天裁剪', () => {
  const dir = tmpDir()
  const file = path.join(dir, 'mouse.json')
  // 先造一份含历史日桶的旧文件
  const old = new Date()
  old.setDate(old.getDate() - 70)
  const p = (n) => (n < 10 ? '0' + n : '' + n)
  const oldKey = old.getFullYear() + '-' + p(old.getMonth() + 1) + '-' + p(old.getDate())
  const yest = new Date()
  yest.setDate(yest.getDate() - 1)
  const yKey = yest.getFullYear() + '-' + p(yest.getMonth() + 1) + '-' + p(yest.getDate())
  // 造 61 天更老的空日子，触发 KEEP_DAYS 裁剪
  const days = { [oldKey]: { buckets: { '10:00': { n: 10, d: 500, m: 5 } }, sum: { n: 1, d: 1, m: 1 } },
    [yKey]: { buckets: { '22:00': { n: 20, d: 800, m: 8 } }, sum: { n: 0, d: 0, m: 0 } } }
  for (let i = 2; i < 63; i++) {
    const d = new Date()
    d.setDate(d.getDate() - i)
    const k = d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate())
    days[k] = { sum: { n: 0, d: 0, m: 0 } }
  }
  fs.writeFileSync(file, JSON.stringify({ days }))
  mouse._setScreen({
    getCursorScreenPoint: () => ({ x: 0, y: 0 }),
    getDisplayNearestPoint: () => ({ id: 1 })
  })
  try {
    mouse.start({ pcDir: dir, log: () => {} })
    mouse.sampleOnce()
    mouse.flush()
    const data = JSON.parse(fs.readFileSync(file, 'utf8'))
    assert.ok(!data.days[oldKey], '70 天前的被裁掉')
    const y = data.days[yKey]
    assert.ok(y, '昨天还在')
    assert.ok(!y.buckets, '历史日桶已压实')
    assert.strictEqual(y.sum.n, 20, '压进 sum')
    assert.strictEqual(y.sum.d, 800)
    const today = data.days[mouse.dateKey()]
    assert.ok(today && today.buckets, '当天桶保留')
    const keys = Object.keys(today.buckets)
    assert.strictEqual(keys.length, 1)
    assert.strictEqual(today.buckets[keys[0]].n, 1)
  } finally {
    mouse.stop()
    mouse._setScreen(null)
  }
})

test('0.53.6 recent：窗口过滤 + 三态文案', () => {
  const dir = tmpDir()
  const file = path.join(dir, 'mouse.json')
  const now = new Date()
  const p = (n) => (n < 10 ? '0' + n : '' + n)
  const mk = (offMin) => {
    const d = new Date(now.getTime() - offMin * 60 * 1000)
    const min = Math.floor(d.getMinutes() / 5) * 5
    return p(d.getHours()) + ':' + p(min)
  }
  const curKey = mk(0)          // 当前桶（5 分钟内）
  const oldKey = mk(120)        // 两小时前，应被 30min 窗口排除
  fs.writeFileSync(file, JSON.stringify({ days: {
    [mouse.dateKey()]: { buckets: {
      [curKey]: { n: 12, d: 6000, m: 10 },   // fine
      [oldKey]: { n: 12, d: 90001, m: 12 }   // wild（但出窗）
    }, sum: { n: 0, d: 0, m: 0 } }
  } }))
  const r = mouse.recent(dir, 30)
  assert.ok(r.ok)
  assert.strictEqual(r.mix.fine, 1)
  assert.strictEqual(r.mix.wild, 0, '窗口外的桶不计')
  assert.ok(/细操作/.test(r.line), 'fine 主导 → 细操作文案：' + r.line)

  // still 主导
  fs.writeFileSync(file, JSON.stringify({ days: {
    [mouse.dateKey()]: { buckets: {
      [curKey]: { n: 12, d: 30, m: 1 }
    }, sum: { n: 0, d: 0, m: 0 } }
  } }))
  const r2 = mouse.recent(dir, 30)
  assert.ok(/没动/.test(r2.line), 'still 主导 → 没动文案：' + r2.line)

  // 空数据诚实拒绝
  const r3 = mouse.recent(path.join(dir, 'nope'), 30)
  assert.strictEqual(r3.ok, false)
})

test('0.53.6 接线静态护栏：随画像启停 + 注入 today + 只记聚合特征', () => {
  const idx = R('../src/main/profile/index.js')
  assert.ok(idx.includes("require('./mouse')"), 'profile/index 引 mouse 模块')
  assert.ok(/startSampling[\s\S]*mouseMod\.start/.test(idx), 'startSampling 接线 mouse.start')
  assert.ok(/stopSampling[\s\S]*mouseMod\.stop/.test(idx), 'stopSampling 接线 mouse.stop')

  const today = R('../src/main/profile/today.js')
  assert.ok(today.includes("require('./mouse').recent"), 'today.digest 注入鼠标行')

  const src = R('../src/main/profile/mouse.js')
  assert.ok(src.includes('sampleOnce'), '采样入口在')
  // 采样步进里不许碰 writeAll（落盘只在 flush 定时器）——隐私口径：不逐轮写、不记坐标
  const sampleBody = src.slice(src.indexOf('function sampleOnce'), src.indexOf('function start ('))
  assert.ok(!sampleBody.includes('writeAll'), 'sampleOnce 不落盘')
  assert.ok(!/x:\s*\d|last\.x.*JSON|坐标/.test(sampleBody.replace('last = { x: pt.x, y: pt.y }', '')), '只存聚合，不落坐标明细')
  assert.ok(src.includes('getCursorScreenPoint'), '用 Electron 自带光标 API')
})
