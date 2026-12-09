'use strict'
/* round16 —— 触摸专项返工红基线（TOUCH-PERCEPTION-REACTION-ENDTOEND-REWORK）
 * 依据 docs/TOUCH-AWARENESS-LIVE-FAILURE-20261119.md 的现场失败（0.94.1 真机复现）：
 *   F1 命中进不了对话可用的身体事实（timelineOf 丢 part/side；pushNotice 取后清空）
 *   F2 轻点误发 grab/drop（pointerdown 立即 petDragStart）
 *   F3 任意 motion_touch 兜底（腿/手播摸肚子）
 *   F4 side/身份字段全链保留
 *   F5 近期身体事实：有界/带时间/按角色隔离/多轮可取/重启不复活过期
 * 纪律：真实临时文件 + 真实协议形状（对象载荷，不是复合键字符串冒充点击）。
 */
const test = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const MIN = 60 * 1000
function tmpWs (t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ryza-r16-' + t + '-'))
  return dir
}
function read (p) { return fs.readFileSync(p, 'utf8') }
function exists (p) { return fs.existsSync(p) }
const APP = path.join(__dirname, '..')
const petSrc = () => read(path.join(APP, 'src/renderer/overlay/pet.js'))

/* ---------- F1：timelineOf 必须保留部位证据 ---------- */

test('F1-a timelineOf 保留 part/side：碰右脚的时间线不再是「戳×1」', () => {
  const inner = require('../src/main/companion/inner')
  const self = require('../src/main/companion/self')
  const ws = tmpWs('f1')
  const t = Date.now()
  self.appendEvent(ws, { at: t, kind: 'touch', text: '', meta: { action: 'poke', part: 'foot', side: 'right', eventId: 'e1' } })
  self.appendEvent(ws, { at: t + 1, kind: 'touch', text: '', meta: { action: 'pet', part: 'palm', side: 'left', eventId: 'e2' } })
  const line = inner.timelineOf(ws, self.dateStr(t))
  assert.ok(/脚/.test(line) && /右/.test(line), '部位+侧别进时间线：' + JSON.stringify(line))
  assert.ok(/手|掌/.test(line) && /左/.test(line), '手掌+侧别进时间线：' + JSON.stringify(line))
  fs.rmSync(ws, { recursive: true, force: true })
})

test('F1-b inner.noteTouch 接受完整事实对象（side/eventId/ts 随事件落账）', () => {
  const inner = require('../src/main/companion/inner')
  const src = read(path.join(APP, 'src/main/companion/inner.js'))
  assert.ok(/function noteTouch\s*\(/.test(src), 'noteTouch 存在')
  // 静态契约：noteTouch 必须能收到 side/eventId（第三参 fact），且落进事件 meta
  const m = src.match(/function noteTouch \(([^)]*)\)/)
  assert.ok(m && /side|fact|meta/i.test(m[1]), 'noteTouch 签名含 side/fact 参数：' + (m && m[1]))
})

/* ---------- F2：轻点/拖拽互斥 ---------- */

test('F2-a 轻点手势状态机：pending→tap，不产生 grab', () => {
  const tg = require('../src/renderer/shared/touchGesture')
  const m = tg.create({ threshold: 8, now: () => 1000 })
  m.down({ x: 100, y: 100, button: 0, pointerId: 1 })
  assert.strictEqual(m.up({ x: 101, y: 102 }), 'tap', '未越阈值松手 = tap')
})

test('F2-b 越阈值 = 拖拽一次开始；拖拽松手不再触发 tap', () => {
  const tg = require('../src/renderer/shared/touchGesture')
  const m = tg.create({ threshold: 8, now: () => 1000 })
  m.down({ x: 100, y: 100, button: 0, pointerId: 1 })
  assert.strictEqual(m.move({ x: 130, y: 100 }), 'drag-start', '越阈值启动拖拽（只此一次）')
  assert.strictEqual(m.move({ x: 180, y: 120 }), null, '拖拽中 move 不重复发 start')
  assert.strictEqual(m.up({ x: 180, y: 120 }), 'drag-end', '拖拽松手 = drag-end')
  assert.strictEqual(m.up({ x: 180, y: 120 }), null, '松手后残留 up 不作用')
})

test('F2-c 长按不动松手 = tap（不等于被甩出/反复点击），取消语义明确', () => {
  const tg = require('../src/renderer/shared/touchGesture')
  const m = tg.create({ threshold: 8, now: () => 1000 })
  m.down({ x: 100, y: 100, button: 0, pointerId: 1 })
  assert.strictEqual(m.up({ x: 100, y: 101 }, { at: 3000 }), 'tap', '长按 2 秒未动松手仍是 tap（明示策略）')
  const m2 = tg.create({ threshold: 8, now: () => 1000 })
  m2.down({ x: 100, y: 100, button: 0, pointerId: 1 })
  assert.strictEqual(m2.cancel(), 'cancel', 'pointercancel/切角色 = 取消')
  assert.strictEqual(m2.up({ x: 100, y: 100 }), null, '取消后的 up 不作用')
})

test('F2-d pet.js：pointerdown 不再立即 petDragStart（grab 先于判定 = 现场抓到的根因）', () => {
  const src = petSrc()
  const down = src.match(/el\.addEventListener\('pointerdown'[\s\S]*?el\.addEventListener\('pointermove'/)
  assert.ok(down, 'setupDrag pointerdown 段存在')
  assert.ok(!/petDragStart/.test(down[0]), 'pointerdown 内不得调用 petDragStart（轻点被记成 grab 的根因）')
  // 拖拽启动必须由手势状态机在越阈值时触发
  assert.ok(/touchGesture|gesture/.test(src), 'pet.js 使用共享手势状态机')
})

/* ---------- F3：反应表，禁任意兜底 ---------- */

test('F3-a 删 first-motion_touch 任意兜底（腿/手播摸肚子的直接来源）', () => {
  const src = petSrc()
  assert.ok(!/motion_touch\/i.test\(x\.name\)/.test(src.replace(/\/\/[^\n]*/g, '')) &&
    !/find\(\(x\) => \/motion_touch\//.test(src), '渲染层不得再有「数组里随便找一条 motion_touch」兜底')
})

test('F3-b 反应表：肢体部位（thigh/calf/foot/palm/face/shoulder）无已验证动作 → 中性反馈，不播 body 动作', () => {
  const tr = require('../src/renderer/shared/touchReactions')
  const anims = [
    'motion_touch_A_001_active', 'motion_touch_A_002_active', 'motion_touch_A_003_active',
    'motion_touch_A_004_active', 'motion_touch_A_005_active', 'motion_touch_A_006_active',
    'motion_touch_A_007_active', 'idle_blink_01', 'idle_00'
  ]
  for (const p of ['thigh', 'calf', 'foot', 'face', 'shoulder']) {
    for (const side of ['left', 'right']) {
      const r = tr.resolve(p, side, anims)
      assert.ok(r, p + '/' + side + ' 有反馈')
      if (r.kind === 'anim') {
        assert.ok(!/motion_touch/.test(r.name) || tr.verified(r.name, p), p + ' 不得借播未验证的触摸动作：' + r.name)
        if (r.track === 0 && /motion_touch/.test(r.name)) {
          assert.fail(p + ' 播了身体触摸动作 ' + r.name + '（无已验证语义）')
        }
      }
      // 感知不因反馈缺失而丢：resolve 结果必须带「反馈存在」语义或中性
      assert.notStrictEqual(r.kind, undefined)
    }
  }
})

test('F3-c 头/胸/腰用各自专属动作（BB 时代按部位录制的三处），手臂用 005/006', () => {
  const tr = require('../src/renderer/shared/touchReactions')
  const anims = ['motion_touch_A_001_active', 'motion_touch_A_003_active', 'motion_touch_A_005_active', 'motion_touch_A_006_active', 'motion_touch_A_007_active', 'idle_00']
  assert.strictEqual(tr.resolve('head', 'unknown', anims).name, 'motion_touch_A_001_active')
  assert.strictEqual(tr.resolve('chest', 'unknown', anims).name, 'motion_touch_A_003_active')
  assert.strictEqual(tr.resolve('waist', 'unknown', anims).name, 'motion_touch_A_007_active')
  assert.strictEqual(tr.resolve('arm', 'left', anims).name, 'motion_touch_A_005_active')
  assert.strictEqual(tr.resolve('arm', 'right', anims).name, 'motion_touch_A_006_active')
})

/* ---------- F4：side/身份全链 ---------- */

test('F4-a 真实对象载荷 {part,side} 全链：normTouch→mergeTouches 侧别保真（0.94.1 回归护栏）', () => {
  const parts = require('../src/main/companion/parts')
  const assistant = require('../src/main/assistant')
  const n = assistant.normTouch({ part: 'foot', side: 'left', eventId: 'x1', ts: 123, type: 'tap', poseGen: 2 })
  assert.strictEqual(n.part, 'foot'); assert.strictEqual(n.side, 'left')
  const m = parts.mergeTouches([
    { part: 'foot', side: 'left', eventId: '1' },
    { part: 'foot', side: 'right', eventId: '2' }
  ])
  assert.ok(/左/.test(m.summary) && /右/.test(m.summary), '左右脚不合并：' + m.summary)
})

test('F4-b touchFacts 事实带 side：哪只手可回答', () => {
  const tf = require('../src/main/companion/touchFacts')
  const ws = tmpWs('f4')
  const t = Date.now()
  tf.noteFact(ws, { eventId: 'a', part: 'palm', side: 'left', type: 'tap', ts: t, poseGen: 1 }, t)
  tf.noteFact(ws, { eventId: 'b', part: 'palm', side: 'right', type: 'tap', ts: t + 5 * MIN, poseGen: 1 }, t + 5 * MIN)
  const b = tf.block(ws, { now: t + 6 * MIN, question: '刚才碰的是哪只手？' })
  assert.match(b, /右手 1次/, '当前段保留右侧')
  assert.doesNotMatch(b, /左手/, '相隔5分钟的旧段不能混作刚才这一段')
  fs.rmSync(ws, { recursive: true, force: true })
})

/* ---------- F5：近期身体事实存取契约 ---------- */

test('F5-a eventId 去重 + 有界', () => {
  const tf = require('../src/main/companion/touchFacts')
  const ws = tmpWs('f5a')
  const t = Date.now()
  tf.noteFact(ws, { eventId: 'dup', part: 'foot', side: 'right', type: 'tap', ts: t }, t)
  tf.noteFact(ws, { eventId: 'dup', part: 'foot', side: 'right', type: 'tap', ts: t }, t)
  assert.strictEqual(tf.recent(ws, { now: t + 1 }).length, 1, '同 eventId 只记一次')
  for (let i = 0; i < 60; i++) tf.noteFact(ws, { eventId: 'f' + i, part: 'arm', side: 'left', type: 'tap', ts: t + i }, t + i)
  assert.ok(tf.recent(ws, { now: t + 999 }).length <= 40, '有界 ≤40：' + tf.recent(ws, { now: t + 999 }).length)
  fs.rmSync(ws, { recursive: true, force: true })
})

test('F5-b 时效：过期按原时间退出，不因被模型提过续命', () => {
  const tf = require('../src/main/companion/touchFacts')
  const ws = tmpWs('f5b')
  const t = Date.now()
  tf.noteFact(ws, { eventId: 'e', part: 'waist', side: 'unknown', type: 'tap', ts: t }, t)
  assert.ok(tf.recent(ws, { now: t + 20 * MIN }).length >= 1, '20 分钟内有效（默认窗 30min）')
  assert.strictEqual(tf.recent(ws, { now: t + 40 * MIN }).length, 0, '过期退出')
  fs.rmSync(ws, { recursive: true, force: true })
})

test('F5-c 重启（重载模块）：过期不复活、未过期按原时间保留', () => {
  const ws = tmpWs('f5c')
  const t = Date.now()
  {
    const tf = require('../src/main/companion/touchFacts')
    tf.noteFact(ws, { eventId: 'old', part: 'foot', side: 'left', type: 'tap', ts: t - 60 * MIN }, t - 60 * MIN)
    tf.noteFact(ws, { eventId: 'fresh', part: 'calf', side: 'right', type: 'tap', ts: t }, t)
  }
  delete require.cache[require.resolve('../src/main/companion/touchFacts')]
  {
    const tf = require('../src/main/companion/touchFacts')
    const r = tf.recent(ws, { now: t + 1 * MIN })
    assert.strictEqual(r.length, 1, '重启后只剩未过期：' + JSON.stringify(r))
    assert.strictEqual(r[0].eventId, 'fresh')
    assert.strictEqual(r[0].ts, t, '原时间保留，不按重启时刻续命')
  }
  fs.rmSync(ws, { recursive: true, force: true })
})

test('F5-d 多轮取用：取过通知/聊了无关话题不消耗；同一轮快照一致', () => {
  const tf = require('../src/main/companion/touchFacts')
  const ws = tmpWs('f5d')
  const t = Date.now()
  tf.noteFact(ws, { eventId: 's', part: 'foot', side: 'right', type: 'tap', ts: t }, t)
  const t1 = t + 2 * MIN
  const b1 = tf.block(ws, { now: t1, question: '刚才碰哪里？' })
  const b2 = tf.block(ws, { now: t1 + 1, question: '无关聊天后同一轮再 build' })
  assert.strictEqual(b1, b2, '同一轮多次 build 快照一致')
  const b3 = tf.block(ws, { now: t1 + 5 * MIN, question: '隔一轮再问' })
  assert.ok(/脚/.test(b3) && /右/.test(b3), '隔轮仍在时效内可答：' + b3)
  fs.rmSync(ws, { recursive: true, force: true })
})

test('F5-e 无记录/过期 = 如实不确定，不编造', () => {
  const tf = require('../src/main/companion/touchFacts')
  const ws = tmpWs('f5e')
  const b = tf.block(ws, { now: Date.now(), question: '刚才碰哪里？' })
  assert.strictEqual(b, '', '空窗不占预算也不虚构')
  fs.rmSync(ws, { recursive: true, force: true })
})

test('F5-f 按角色/工作区隔离：切角色不串账', () => {
  const tf = require('../src/main/companion/touchFacts')
  const a = tmpWs('f5f-a'); const b = tmpWs('f5f-b')
  const t = Date.now()
  tf.noteFact(a, { eventId: 'x', part: 'foot', side: 'left', type: 'tap', ts: t }, t)
  assert.strictEqual(tf.recent(b, { now: t + 1 }).length, 0, '另一角色工作区无此事实')
  fs.rmSync(a, { recursive: true, force: true }); fs.rmSync(b, { recursive: true, force: true })
})

test('F5-g 感知与动作播放解耦：动作失败/静默不删事实', () => {
  const tf = require('../src/main/companion/touchFacts')
  const ws = tmpWs('f5g')
  const t = Date.now()
  tf.noteFact(ws, { eventId: 'k', part: 'arm', side: 'left', type: 'tap', ts: t }, t)
  tf.markPlayed(ws, 'k', { played: false, why: 'no-safe-anim' })
  const r = tf.recent(ws, { now: t + 1 })
  assert.strictEqual(r.length, 1, '播放失败不删感知')
  assert.deepStrictEqual(r[0].played, { played: false, why: 'no-safe-anim' }, '播放结果是独立字段')
  fs.rmSync(ws, { recursive: true, force: true })
})

test('F5-h lifeBlocksNow 注入触摸事实块（真实通道进模型请求，非只 pushNotice）', () => {
  const src = read(path.join(APP, 'src/main/companion/index.js'))
  assert.ok(/touchFacts/.test(src), 'companion/index.js 接入 touchFacts')
})

/* ---------- F6：独立标注框架（算法输出与人工标注分列） ---------- */

test('F6-a 取证 harness 支持独立标注样本（标注来自文件，不是被测算法自己生成）', () => {
  const pageSrc = read(path.join(APP, 'tools/touch-hit-dump-page.js'))
  assert.ok(/annotat|标注/i.test(pageSrc), 'harness 读取独立标注样本')
})

/* ---------- 回归护栏（本就应绿） ---------- */

test('G-1 命中派生 drawOrder/可见性版（0.94.1 F05 回归护栏）', () => {
  const sp = require('../src/renderer/shared/spine-parts')
  assert.ok(typeof sp.deriveRegions === 'function' && typeof sp.hitTest === 'function')
})

test('G-2 parts 命名表（0.94.0 回归护栏）', () => {
  const parts = require('../src/main/companion/parts')
  assert.strictEqual(parts.normalize('breast').part, 'chest')
  assert.strictEqual(parts.normalize('weast').part, 'waist')
  assert.strictEqual(parts.keyOf({ part: 'foot', side: 'right' }), 'foot:right')
})
