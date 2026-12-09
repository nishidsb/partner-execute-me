'use strict'
/* 0.62.0 她真的看见自己（镜子）：镔质问 0.61.0 的「你的样子」是「注入世界书人设作弊」
 * ——他自己也说对了，那是我照贴图代写的文字，她从没真正看过自己。
 * 修法 = selfLook.js：抓桌宠实时帧（__ryzaObsFrame 只回读角色画布）→ 本地视觉模型
 * 第一人称描述 → look.json + 当日自我记忆流 → selfImage 注入「你上次看到的自己」。
 * 文字描述降级为底色，亲眼所见为准。节拍：启动 2 分钟首看；满 4h 或姿态变了（≥45min）
 * 补看；全屏游戏跳过（别抢 GPU）；失败如实留痕绝不假装看过。 */
const { test } = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const selfLook = require('../src/main/companion/selfLook')
const selfImage = require('../src/main/companion/selfImage')
const self = require('../src/main/companion/self')

test('姿态类别：拎/滑=held，坐/趴=sit，走=walk，其余=stand', () => {
  assert.strictEqual(selfLook.postureClassOf('正被他拎在手里'), 'held')
  assert.strictEqual(selfLook.postureClassOf('刚被甩出去，正滑行减速'), 'held')
  assert.strictEqual(selfLook.postureClassOf('正坐在地上休息'), 'sit')
  assert.strictEqual(selfLook.postureClassOf('正趴在某个窗口的顶边（窗台）上'), 'sit')
  assert.ok(selfImage.postureLine('正坐在地上休息').includes('坐着时'), '旧姿态行不受影响')
  assert.strictEqual(selfLook.postureClassOf('正在屏幕上往右走（自己溜达）'), 'walk')
  assert.strictEqual(selfLook.postureClassOf(''), 'stand')
})

test('看自己：真帧→视觉描述→look.json 落盘+进当日记忆流；没帧/全屏如实报原因', async () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'ryza-look-'))
  const calls = []
  selfLook.setDeps({
    getWsDir: () => ws,
    describe: async (img, q) => { calls.push(q); return { ok: true, text: '亚麻棕束发，白衬衫，正盘腿坐着', model: 'qwen3.5:4b' } },
    log: () => {}
  })
  // 没帧：如实失败，不落盘
  selfLook.setDeps({ getFrame: async () => '' })
  const miss = await selfLook.look('测试-没帧')
  assert.ok(!miss.ok && /抓不到/.test(miss.reason), '没帧如实报')
  assert.strictEqual(selfLook.readLook(ws), null, '没帧不落盘')
  // 有帧：描述落盘 + 进记忆流
  selfLook.setDeps({ getFrame: async () => 'data:image/png;base64,AAAA' })
  const okr = await selfLook.look('测试')
  assert.ok(okr.ok && okr.text.includes('白衬衫'), '看到了自己')
  assert.ok(calls[0].includes('第一人称') && calls[0].includes('别脑补'), '提示词要第一人称且禁脑补')
  const rec = selfLook.readLook(ws)
  assert.ok(rec && rec.text.includes('白衬衫') && rec.posture, 'look.json 落盘（含姿态类别）')
  // 0.63.0 修：dateStr() 是本地日期，toISOString() 是 UTC——0 点~8 点（UTC 还在昨天）
  // 跑测试时两者错开一天，事件明明落了盘却读不到。readEvents 不传日期 = 本地今天。
  const evs = self.readEvents(ws)
  assert.ok(evs.some((e) => e.kind === 'self' && /看了眼自己/.test(e.text || '')), '进了当日自我记忆流')
  // 视觉模型失败：如实报，不写旧记录（先清节流——上一眼刚看过会被 90 秒闸挡住）
  selfLook.resetThrottleForTest()
  selfLook.setDeps({ describe: async () => ({ ok: false, reason: 'ollama 没起' }) })
  const bad = await selfLook.look('测试-失败')
  assert.ok(!bad.ok && /ollama 没起/.test(bad.reason), '失败留痕不假装')
})

test('selfImage 注入「你上次看到的自己」，7 天过期，亲眼优先于底色', () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'ryza-look2-'))
  selfImage.setWsDir(ws)
  assert.strictEqual(selfImage.lookLine(), '', '没看过就空串（底色兜底还在 APPEARANCE 里）')
  // 新鲜记录 → 注入
  fs.mkdirSync(path.join(self.selfDir(ws)), { recursive: true })
  fs.writeFileSync(path.join(self.selfDir(ws), 'look.json'), JSON.stringify({
    t: Date.now(), text: '亚麻棕束发，白衬衫，盘腿坐着', posture: 'sit'
  }))
  const line = selfImage.lookLine()
  assert.ok(line.includes('你上次看到的自己') && line.includes('亲眼'), '注入亲眼记录')
  const full = selfImage.blockOf('正坐在地上休息')
  assert.ok(full.includes('你上次看到的自己') && full.includes('亲眼为准'), '完整块带镜子记录，底色声明亲眼优先')
  const mini = selfImage.miniOf('正坐在地上休息')
  assert.ok(mini.includes('你上次看到的自己'), 'mini 块也带')
  // 8 天前 → 过期不注入
  fs.writeFileSync(path.join(self.selfDir(ws), 'look.json'), JSON.stringify({
    t: Date.now() - 8 * 24 * 3600e3, text: '很久以前', posture: 'sit'
  }))
  assert.strictEqual(selfImage.lookLine(), '', '7 天过期')
  selfImage.setWsDir('')
})

test('接线（静态锁）：帧源/工具注册齐全，定时器已拆除（镔 23:36：需要时才看）', () => {
  const R = (f) => fs.readFileSync(path.join(__dirname, '..', 'src', 'main', f), 'utf8')
  const main = R('main.js')
  assert.ok(main.includes('petFrameDataURL') && main.includes('__ryzaObsFrame'), 'main 抓帧（快帧通道优先）')
  assert.ok(main.includes('companion.setOverlayFrameSource(petFrameDataURL)'), '帧源递给伴侣模块')
  const idx = R('companion/index.js')
  assert.ok(idx.includes('selfLook.setDeps({ getFrame') && !idx.includes('selfLook.start()'), 'bootPet 只注入依赖，不挂调度')
  assert.ok(idx.includes('setOverlayFrameSource') && idx.includes('lookAtSelf'), 'exports 有帧源 setter 与镜子入口')
  const sl = fs.readFileSync(path.join(__dirname, '../src/main/companion/selfLook.js'), 'utf8')
  assert.ok(!sl.includes('setInterval'), '没有定时器（需要时才看）')
  assert.ok(sl.includes("isFull()"), '全屏跳过（不抢游戏 GPU）')
  assert.ok(sl.includes("appendEvent(wsDir, { kind: 'self'"), '进当日记忆流')
  assert.ok(sl.includes('LOOK_MIN_GAP'), '90 秒节流防模型连刷')
  const bridge = R('petBridge.js')
  assert.ok(bridge.includes("case 'pet_look_self'"), 'petBridge 有镜子执行口')
  const petTools = fs.readFileSync(path.join(__dirname, '../src/assistant/core/tools/pet.js'), 'utf8')
  assert.ok(petTools.includes("name: 'pet_look_self'"), 'assistant core 注册了照镜子工具')
  assert.ok(petTools.includes('不是靠想象补全'), '工具描述点明亲眼所见')
})
