'use strict'
/**
 * 0.54.10「看视频/玩游戏手不动，别判定为离开」（主人 18:08 原话：「这种就别判定为离开啊」）。
 *
 * 旧口径只有键鼠 idle：他全屏看两小时视频、用手柄打游戏，手不动 → 判 gone/away，
 * 于是回头一动鼠标就「欢迎回来（离开 103 分钟）」，桌面通道还会整个哑掉。
 * 新证据两条（都来自已有采集，零新权限）：
 *   ① 前台全屏（fullscreen.isFull，视频/游戏都算）
 *   ② 系统回环在出声（hear 的 src='sys' 样本——电脑自己在放声音，只认这条，
 *      麦克风会把空调嗡鸣/屋外动静/他随口说话全算进来）
 * 衰减：IN_USE_MAX_MS(3h) 内没有真实交互（键鼠/说话）就不再用这两条撑「他在」——
 * 挂机连播的播放器不能替一个已经走开的人值班。
 */
const test = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const path = require('node:path')
const R = (p) => fs.readFileSync(path.resolve(__dirname, '..', p), 'utf8')

test('0.54.10 hear.recentRms：只认系统回环，窗口外/无样本诚实返回 -1', () => {
  const hear = require('../src/main/companion/hear')
  hear.resetForTest()
  hear._setNow(() => 1000000)
  hear.configure({ on: true })
  assert.equal(hear.recentRms({ windowMs: 60000, src: 'sys' }), -1, '没样本 → -1，不能当安静')
  hear.ingest({ t: 995000, rms: 0.1, src: 'sys' })
  hear.ingest({ t: 995000, rms: 0.9, src: 'mic' })
  assert.equal(hear.recentRms({ windowMs: 60000, src: 'sys' }), 0.1, '只看 sys，麦克风那条再响也不算')
  assert.equal(hear.recentRms({ windowMs: 60000 }), 0.5, '不指定 src 时两条都算')
  assert.equal(hear.recentRms({ windowMs: 1000, src: 'sys' }), -1, '样本过期 → -1')
  hear.resetForTest()
})

test('0.54.10 classify：inUse 把 away/gone 压回 here，口头离开仍优先', () => {
  const p = require('../src/main/companion/presence')
  assert.equal(p.IN_USE_MAX_MS, 3 * 60 * 60 * 1000, '证据有效期 3 小时')
  assert.equal(p.classify(103 * 60 * 1000, false, -1, true), 'here', '离开 103 分钟但屏幕在用 → 在')
  assert.equal(p.classify(103 * 60 * 1000, false, -1, false), 'gone', '没有 inUse 证据时口径不变')
  assert.equal(p.classify(6 * 60 * 1000, false, -1, true), 'here', '6 分钟 idle 但屏幕在用 → 在')
  assert.equal(p.classify(60 * 60 * 1000, true, -1, true), 'gone', '说了出门就是走，全屏挂着也不算回来')
})

test('0.54.10 createPresence：inUse 生效且 3 小时无真实交互后失效', () => {
  const p = require('../src/main/companion/presence')
  let now = 5000000
  let idle = 100 * 60 // 秒
  let playing = true
  const humanAt = now
  const inst = p.createPresence({
    idleSec: () => idle,
    inUse: () => playing,
    inputFacts: () => ({ available: true, humanAt }),
    now: () => now
  })
  assert.equal(inst.state(), 'here', '一路看视频没动键鼠 → 在（原来这里是 gone）')
  idle += 60 * 60
  now += 60 * 60 * 1000
  assert.equal(inst.state(), 'here', '1 小时后仍算在')
  now += 3 * 60 * 60 * 1000
  idle += 3 * 60 * 60
  assert.equal(inst.state(), 'unknown', '超过 3 小时没有真实交互 → 位置未知，不能凭播放证明人在或离开')
  playing = false
  idle = 0
  const inst2 = p.createPresence({ idleSec: () => idle, inUse: () => playing, now: () => now, inputFacts: () => ({available:true,humanAt:now}) })
  assert.equal(inst2.state(), 'here', '动过键鼠就是在这里')
})

test('0.54.10 presenceState 三态同口径：inUse → present，锁屏/游戏仍优先', () => {
  const ps = require('../src/main/companion/presenceState')
  assert.equal(ps.resolveState({ idleSec: 3600, inUse: true }), 'present', '看视频 1 小时不走 away（不跑留白回合）')
  assert.equal(ps.resolveState({ idleSec: 3600 }), 'away', '没有 inUse 时口径不变')
  assert.equal(ps.resolveState({ idleSec: 3600, locked: true, inUse: true }), 'away', '锁屏优先：人不在屏幕前')
  assert.equal(ps.resolveState({ idleSec: 3600, gameOn: true, inUse: true }), 'gaming', '游戏态最优先')
})

test('0.54.10 hear.recentStat：持续声与断续声分得开（防她自己的 TTS 自激成「主人在」）', () => {
  const hear = require('../src/main/companion/hear')
  hear.resetForTest()
  hear._setNow(() => 1000000)
  hear.configure({ on: true })
  for (let i = 0; i < 90; i++) hear.ingest({ t: 1000000 - i * 1000, rms: 0.06, src: 'mic' })
  const loud = hear.recentStat({ windowMs: 90000, floor: 0.02 })
  assert.equal(loud.n, 90, '90 秒满采')
  assert.ok(loud.cover > 0.95, '视频声持续 → cover 高')
  assert.ok(loud.density > 0.95, '采样密度正常')

  hear.resetForTest()
  hear._setNow(() => 1000000)
  hear.configure({ on: true })
  for (let i = 0; i < 90; i++) hear.ingest({ t: 1000000 - i * 1000, rms: i < 8 ? 0.08 : 0.004, src: 'mic' })
  const sparse = hear.recentStat({ windowMs: 90000, floor: 0.02 })
  assert.ok(sparse.cover < 0.2, '只有 8 秒有声（她自己念一句）→ cover 低，不当作「屏幕在用」')
  hear.resetForTest()
})

test('0.54.10 接线：两处判定都注入同一组「屏幕在用」信号', () => {
  /* 0.55.0 起信号体搬进了 companion/inUse.js（一处判定，所有消费点都调它）；
     断言跟着搬，判据本身一条没放松。 */
  const idx = R('src/main/companion/index.js')
  assert.ok(idx.includes('inUse: () => {'), 'presence 注入 inUse')
  assert.ok(idx.includes("require('./inUse').now()"), '注入的是统一判定，不是本地抄一份')
  const iu = R('src/main/companion/inUse.js')
  assert.ok(iu.includes("require('../fullscreen').isFull()"), '全屏信号')
  assert.ok(iu.includes("recentStat({ windowMs: 90 * 1000, src: 'sys' })"), '系统回环优先')
  assert.ok(iu.includes('mic.n >= 30 && mic.density >= 0.3'), '真机默认麦路：要求持续有声（cover/density 双闸，防自激）')
  const st = R('src/main/companion/presenceState.js')
  assert.ok(st.includes('function inUseNow ()'), '三态侧有同口径取信号函数')
  assert.ok(st.includes('IN_USE_MAX_MS'), '三态侧也有衰减，防挂机播放器')
  assert.ok(st.includes("inUseNow() && t - lastTouchAt < IN_USE_MAX_MS"), '衰减锚点接在真实交互上')
  assert.ok(st.includes("require('./inUse')"), '三态侧同一份判定（不各说各话）')
})

/* ---------------- 0.54.12 留白回合接上「屏幕在用」（主人 18:5x「还有东西是没有做的吗」巡检实锤） ----------------
 * 0.54.11 只把 inUse 接进了 presence.classify（欢迎链）和 resolveState 的**参数**，
 * 但留白回合（blankRound.tick）调 resolveState 时没传 inUse，也没取过信号——
 * 于是「全屏看电影两小时」照样判 away 跑留白回合：她在主人看电影时用显卡跑本地模型、
 * 还自言自语。这次补齐，并把 3h 衰减收成唯一取用口 inUseAt()，两处口径不可能再分叉。 */
test('0.54.12 留白回合：屏幕在用不跑留白（inUse 注入 → present 闸拦住）', async () => {
  const os = require('node:os')
  const { create, NOTE_FILE } = require('../src/main/companion/blankRound.js')
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'blank-inuse-'))
  const br = create({
    cfgGet: () => ({}),
    log: () => { },
    wsDir: () => ws,
    idleSec: () => 7200,                       // 手不动两小时
    inUse: () => true,                          // 但全屏在看视频
    busy: () => false,
    gameOn: () => false,
    locked: () => false,
    sleepQuiet: () => false,
    localPick: () => ({ baseUrl: 'http://127.0.0.1:11434/v1', apiKey: '', model: 'qwen3:27b' }),
    chatStream: async () => ({ content: '不该被调用' })
  })
  await br.tick()
  assert.strictEqual(br.status().lastWhy, 'present', '屏幕在用 → 当在，不跑留白')
  assert.ok(!fs.existsSync(path.join(ws, 'her-space', NOTE_FILE)), '没跑就没产出')

  const br2 = create({
    cfgGet: () => ({}), log: () => { }, wsDir: () => fs.mkdtempSync(path.join(os.tmpdir(), 'blank-inuse2-')),
    idleSec: () => 7200, inUse: () => false, busy: () => false, gameOn: () => false,
    locked: () => false, sleepQuiet: () => false,
    localPick: () => ({ baseUrl: 'http://127.0.0.1:11434/v1', apiKey: '', model: 'qwen3:27b' }),
    chatStream: async () => ({ content: '她做了一件没人预料的事。' })
  })
  await br2.tick()
  assert.notStrictEqual(br2.status().lastWhy, 'present', '没有 inUse 证据时口径不变（真离开照跑）')
})

test('0.54.12 接线：留白回合走 inUseAt（唯一取用口，带 3h 衰减）', () => {
  const br = R('src/main/companion/blankRound.js')
  assert.ok(br.includes('const inUse = d.inUse'), '留白回合可注入/默认真机信号')
  assert.ok(br.includes('presence.inUseAt(idleSec())'), '默认走 inUseAt，而不是绕过去直判 idle')
  assert.ok(br.includes('inUse: inUse()'), 'tick 时把证据传给 resolveState（原来的缺口就在这）')
  const st = R('src/main/companion/presenceState.js')
  assert.ok(st.includes('function inUseAt (idleSec)'), '衰减 + 取信号收在一个函数')
  assert.ok(st.includes('module.exports = { resolveState, state, inUseAt'), '导出给消费点用')
  assert.ok(st.includes('const inUse = inUseAt(idleSec)'), 'state() 也复用它（同一口径）')
})
