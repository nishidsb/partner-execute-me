/**
 * 电脑画像 · 鼠标轨迹（0.53.6，第三批⑩，思路抄 AIRI use-electron-mouse 的莱莎化，MIT）
 *
 * 真问题：莱莎的画像只有「键 + 窗」——她知道你在用什么程序、打了什么字，
 * 但「手在干嘛」没有信号：是在细操作（改表格/选词）、大范围甩（游戏/拖文件）、
 * 还是压根没动鼠标（看视频/挂机）。usage.js 的 active 标志只有 90s 粗粒度。
 *
 * 做法（刻意克制的版本）：
 *   - 每 5 秒采一次 screen.getCursorScreenPoint()（Electron 主进程自带 API，微秒级），
 *     与上一点算欧氏距离，累进当前 5 分钟桶：{ n 采样数, d 总距离px, m 动过的采样数, disp 各屏计数 }
 *   - 每 60 秒落盘一次（内存累计、节流写，不是每轮写）；只落**当天桶 + 历史日汇总**
 *   - 明确不记坐标本身、不记轨迹回放——只有聚合特征，隐私口径与 usage 一致（不记内容）
 *   - 纯 Electron 定时器，不碰 PowerShell/python（常驻循环三铁律的适用面在原生 worker）
 *
 * 桶分类（给「她知道主人刚才在干嘛」）：
 *   - 静止 still：moved 比例 < 0.15（看视频/挂机/人不在）
 *   - 甩动 wild：平均速度 > 1500 px/s（游戏/大范围拖拽/整理窗口）
 *   - 细密 fine：其余（打字选词/浏览/办公）
 *
 * 数据文件：<pcDir>/mouse.json
 *   { "days": { "2026-11-10": { "buckets": { "21:25": {n,d,m,disp} }, "sum": {n,d,m} } } }
 *   历史日的 buckets 落盘时压进 sum（只留当天有桶——「刚才」才需要分辨率）。
 */
'use strict'
const fs = require('node:fs')
const path = require('node:path')

const SAMPLE_MS = 5 * 1000          // 采样步长
const FLUSH_MS = 60 * 1000          // 落盘节流
const BUCKET_MS = 5 * 60 * 1000     // 桶粒度
const KEEP_DAYS = 60                // 与 usage 同口径
const MOVE_PX = 6                   // 单步距离超过它算「动了」（滤掉手抖）
const WILD_PXS = 1500               // 平均速度阈值（游戏级甩动）

let timer = null
let flushTimer = null
let last = null                     // { x, y }
let cur = null                      // 当前桶 { key, n, d, m, disp }
let filePath = ''
let logFn = () => {}
let screenShim = null               // 测试注入；真机用 electron.screen

function dateKey (d = new Date()) {
  const p = (n) => (n < 10 ? '0' + n : '' + n)
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate())
}

function bucketKey (ts = Date.now()) {
  const d = new Date(ts)
  const p = (n) => (n < 10 ? '0' + n : '' + n)
  const min = Math.floor(d.getMinutes() / 5) * 5
  return p(d.getHours()) + ':' + p(min)
}

function screenOf () {
  if (screenShim) return screenShim
  try { return require('electron').screen } catch { return null }
}

function readAll () {
  try {
    const d = JSON.parse(fs.readFileSync(filePath, 'utf8'))
    return d && d.days ? d : { days: {} }
  } catch { return { days: {} } }
}

function writeAll (data) {
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true })
    fs.writeFileSync(filePath, JSON.stringify(data))
  } catch (e) { logFn('[profile-mouse] 写盘失败: ' + (e && e.message)) }
}

/** 历史日的桶压进该日 sum（当天桶保留——「刚才在干嘛」才需要 5 分钟分辨率） */
function compact (data) {
  const today = dateKey()
  for (const [day, rec] of Object.entries(data.days)) {
    if (day === today || !rec || !rec.buckets) continue
    const sum = rec.sum || { n: 0, d: 0, m: 0 }
    for (const b of Object.values(rec.buckets)) {
      sum.n += Number(b.n) || 0
      sum.d += Number(b.d) || 0
      sum.m += Number(b.m) || 0
    }
    delete rec.buckets
    rec.sum = sum
  }
  const keys = Object.keys(data.days).sort()
  while (keys.length > KEEP_DAYS) delete data.days[keys.shift()]
  return data
}

function flush () {
  if (!filePath || !cur) return
  const data = compact(readAll())
  const day = dateKey()
  if (!data.days[day]) data.days[day] = { buckets: {}, sum: { n: 0, d: 0, m: 0 } }
  if (!data.days[day].buckets) data.days[day].buckets = {}
  data.days[day].buckets[cur.key] = { n: cur.n, d: cur.d, m: cur.m, disp: cur.disp }
  writeAll(data)
}

/** 采一步：给当前桶累距离。screen 拿不到（测试外没有注入/未 ready）就静默跳过 */
function sampleOnce () {
  const scr = screenOf()
  if (!scr || typeof scr.getCursorScreenPoint !== 'function') return
  let pt = null
  try { pt = scr.getCursorScreenPoint() } catch { return }
  if (!pt) return
  const key = bucketKey()
  if (!cur || cur.key !== key) {
    cur = { key, n: 0, d: 0, m: 0, disp: {} }
  }
  cur.n++
  if (last) {
    const dx = pt.x - last.x
    const dy = pt.y - last.y
    const dist = Math.sqrt(dx * dx + dy * dy)
    if (Number.isFinite(dist) && dist < 4000) {   // 瞬移（屏切换/远程重连）不计入轨迹
      cur.d += dist
      if (dist > MOVE_PX) cur.m++
    }
  }
  try {
    const disp = scr.getDisplayNearestPoint(pt)
    if (disp && disp.id !== undefined) cur.disp[String(disp.id)] = (cur.disp[String(disp.id)] || 0) + 1
  } catch { }
  last = { x: pt.x, y: pt.y }
}

function start ({ pcDir, log } = {}) {
  stop()
  if (pcDir) filePath = path.join(pcDir, 'mouse.json')
  if (typeof log === 'function') logFn = log
  if (!filePath) return false
  cur = null
  last = null
  timer = setInterval(sampleOnce, SAMPLE_MS)
  if (timer.unref) timer.unref()
  flushTimer = setInterval(flush, FLUSH_MS)
  if (flushTimer.unref) flushTimer.unref()
  logFn('[profile-mouse] 鼠标画像已启动（5s 采样/60s 落盘，只记聚合特征）')
  return true
}

function stop () {
  try { flush() } catch { }
  if (timer) { clearInterval(timer); timer = null }
  if (flushTimer) { clearInterval(flushTimer); flushTimer = null }
  cur = null
  last = null
}

/** 单桶分类（导出给测试锁阈值） */
function classify (b) {
  if (!b || !b.n) return 'empty'
  const movedRatio = (Number(b.m) || 0) / b.n
  const speed = (Number(b.d) || 0) / (b.n * (SAMPLE_MS / 1000))
  if (movedRatio < 0.15) return 'still'
  if (speed > WILD_PXS) return 'wild'
  return 'fine'
}

/**
 * 最近 mins 分钟的鼠标动静。给 today.digest / 她的内心活动用。
 * @returns {{ok:boolean, mix:{still,fine,wild}, line:string}}
 */
function recent (pcDir, mins = 30) {
  const p = pcDir ? path.join(pcDir, 'mouse.json') : filePath
  if (!p) return { ok: false, mix: { still: 0, fine: 0, wild: 0 }, line: '' }
  let day
  try {
    const data = readAllOf(p)
    day = data.days[dateKey()]
  } catch { }
  if (!day || !day.buckets) return { ok: false, mix: { still: 0, fine: 0, wild: 0 }, line: '' }
  const mix = { still: 0, fine: 0, wild: 0 }
  let nonEmpty = 0
  const now = Date.now()
  for (const [key, b] of Object.entries(day.buckets)) {
    const start = new Date(now)
    const [h, m] = key.split(':').map(Number)
    start.setHours(h, m, 0, 0)
    /* 0.62.0 跨午夜修正：桶键只有 HH:MM，凌晨时昨天的桶拼回今天会落在「未来」，
       负的 now-start 会混进窗口（mouse-profile.test 午夜实证：wild 1!==0）。
       拼出的时间在未来超过一个桶宽 → 一定属于昨天，退一天再比。 */
    if (start.getTime() - now > 5 * 60 * 1000) start.setDate(start.getDate() - 1)
    if (now - start.getTime() > mins * 60 * 1000) continue
    const c = classify(b)
    if (c === 'empty') continue
    nonEmpty++
    mix[c]++
  }
  if (!nonEmpty) return { ok: false, mix, line: '' }
  let line
  if (mix.wild >= nonEmpty * 0.5) line = '手一直在大幅度甩鼠标（像在打游戏或拖东西）'
  else if (mix.still >= nonEmpty * 0.7) line = '鼠标基本没动（在挂着看或人不在）'
  else if (mix.still >= nonEmpty * 0.5) line = '大部分时间没动鼠标，偶尔操作几下'
  else line = '手上一直有细操作（打字选词/浏览那种）'
  return { ok: true, mix, line: '最近 ' + mins + ' 分钟' + line }
}

function readAllOf (p) {
  const saved = filePath
  filePath = p
  try { return readAll() } finally { filePath = saved }
}

function clearFile () {
  try { fs.unlinkSync(filePath) } catch { }
}

module.exports = {
  start, stop, sampleOnce, flush, classify, recent, clearFile, bucketKey, dateKey,
  _setScreen: (s) => { screenShim = s },
  _state: () => ({ cur, last })
}
