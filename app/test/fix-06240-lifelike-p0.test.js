/**
 * 0.62.4 活人感 P0 三件套 + tailscale 重试：
 * 1. P0-1 未闭环事项回访（openLoops：搁置 ≥2 天的 active 目标优先于随机回忆）
 * 2. P0-2 打字中的微反应（backchannel：6 秒 compose 判定 + 8 分钟硬限流 + 场景闸）
 * 3. P0-3 情绪跨轮持久化（self.moodAfter 两段式回血：深谷慢回/小缺口快回 + lowMoodBlockOf）
 * 4. 听者动作词必须在两副骨架词表里（托腮=坐 / 前倾=站 / 思考=两态都有）
 * 运行：node --test test/fix-06240-lifelike-p0.test.js
 */
const test = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const path = require('node:path')

const IMP = (p) => 'file:///' + path.join(__dirname, '..', 'src', 'main', p).replace(/\\/g, '/')

/* ---------------- P0-1 未闭环事项 ---------------- */

test('openLoops：搁置 ≥2 天的 active 目标才进回访，进展/更新时间都算', async () => {
  const { staleOf, hintOf, STALE_MS } = await import(IMP('companion/openLoops.js'))
  assert.strictEqual(STALE_MS, 2 * 86400000)
  const now = 1000000000000
  const staleGoal = {
    title: '帮他找那本设定集', status: 'active',
    createdAt: now - 10 * 86400000, updatedAt: now - 10 * 86400000,
    progress: [{ at: now - 3 * 86400000, note: '问到一家旧书店' }]
  }
  const freshGoal = { title: '昨天说的事', status: 'active', createdAt: now - 86400000, updatedAt: now - 86400000, progress: [] }
  const doneGoal = { title: '完成的事', status: 'done', createdAt: now - 9 * 86400000, updatedAt: now - 9 * 86400000, progress: [] }
  const stale = staleOf([staleGoal, freshGoal, doneGoal], now)
  assert.strictEqual(stale.length, 1, '只有搁置目标入选')
  assert.strictEqual(stale[0].title, '帮他找那本设定集')

  const hint = hintOf([staleGoal], now)
  assert.ok(/帮他找那本设定集/.test(hint), '提示词带上目标名')
  assert.ok(/3 天/.test(hint), '带上搁置天数')
  assert.ok(/问到一家旧书店/.test(hint), '带上上次进展')
  assert.ok(/关心/.test(hint), '带语气红线（不是查岗）')
  assert.strictEqual(hintOf([freshGoal], now), '', '没有搁置的就空串（走原逻辑）')
})

test('openLoops：没进展记录的目标用 updatedAt 判搁置', async () => {
  const { staleOf } = await import(IMP('companion/openLoops.js'))
  const now = Date.now()
  const g = { title: 'x', status: 'active', createdAt: now - 5 * 86400000, updatedAt: now - 5 * 86400000, progress: [] }
  assert.strictEqual(staleOf([g], now).length, 1)
})

/* ---------------- P0-2 打字中的微反应 ---------------- */

test('backchannel：打字时长/场景闸/限流/概率四道闸全生效', async () => {
  const { create, TYPING_MS, MIN_GAP_MS } = await import(IMP('companion/backchannel.js'))
  assert.strictEqual(TYPING_MS, 6000)
  assert.strictEqual(MIN_GAP_MS, 8 * 60 * 1000)
  let r = 0.1 // 恒小于 CHANCE=0.35 → 概率必中
  const bc = create({ rand: () => r })
  const base = { typingMs: TYPING_MS, busy: false, fullscreen: false, asleep: false, when: 1000000 }
  assert.strictEqual(bc.shouldFire(base), true, '条件齐 → 出')
  assert.strictEqual(bc.shouldFire({ ...base, when: 1000000 + 60 * 1000 }), false, '8 分钟内连出被硬限流')
  assert.strictEqual(bc.shouldFire({ ...base, typingMs: 3000, when: 1000000 + 20 * 60 * 1000 }), false, '打字不足 6 秒不出')
  assert.strictEqual(bc.shouldFire({ ...base, busy: true, when: 1000000 + 20 * 60 * 1000 }), false, '正在生成不出')
  assert.strictEqual(bc.shouldFire({ ...base, fullscreen: true, when: 1000000 + 20 * 60 * 1000 }), false, '全屏不出')
  assert.strictEqual(bc.shouldFire({ ...base, asleep: true, when: 1000000 + 20 * 60 * 1000 }), false, '睡眠安静期不出')
  assert.strictEqual(bc.shouldFire({ ...base, when: 1000000 + MIN_GAP_MS + 1 }), true, '间隔过够再出')
})

test('backchannel：没掷中概率也占掉间隔，不连着骚扰', async () => {
  const { create } = await import(IMP('companion/backchannel.js'))
  let calls = 0
  const bc = create({ rand: () => (++calls === 1 ? 0.9 : 0.1) }) // 第一次落空，之后必中
  const t0 = 5000000
  const base = { typingMs: 6000, busy: false, fullscreen: false, asleep: false, when: t0 }
  assert.strictEqual(bc.shouldFire(base), false, '第一次概率落空')
  assert.strictEqual(bc.shouldFire({ ...base, when: t0 + 60 * 1000 }), false, '落空后 8 分钟内也不出')
  assert.strictEqual(bc.shouldFire({ ...base, when: t0 + 8 * 60 * 1000 + 1 }), true, '间隔过够且概率中')
})

/* ---------------- P0-3 情绪持久化 ---------------- */

test('moodAfter：小缺口老速率快回，深谷慢回（24h 补回约四成缺口）', async () => {
  const { moodAfter, MOOD_SLOW_TAIL_K } = await import(IMP('companion/self.js'))
  assert.strictEqual(MOOD_SLOW_TAIL_K > 0.015 && MOOD_SLOW_TAIL_K < 0.03, true)
  // 小缺口（≤0.15）：1 小时回 0.3，跟旧版一样快
  assert.ok(Math.abs(moodAfter(0.97, 1) - 1) < 1e-6, '0.03 缺口 1h 内回满')
  // 深谷：0.2 起，10h 后 ≈ 0.35（夜里掉谷底，第二天早上还有低落的影子）
  const ten = moodAfter(0.2, 10)
  assert.ok(ten > 0.30 && ten < 0.42, '10h 后在 0.30~0.42，实测 ' + ten)
  // 24h：缺口 0.8 → 约 0.48（每天补回四成缺口）
  const day = moodAfter(0.2, 24)
  assert.ok(day > 0.44 && day < 0.60, '24h 后在 0.44~0.60，实测 ' + day)
  // 边界：不满 1、不降、0h 不动
  assert.strictEqual(moodAfter(1, 5), 1)
  assert.strictEqual(moodAfter(0.4, 0), 0.4)
  assert.ok(moodAfter(0.2, 500) === 1, '时间足够最终回满')
  assert.strictEqual(moodAfter(-5, 2), moodAfter(0, 2), '垃圾值钳到 0')
})

test('lowMoodBlockOf：心情 <0.45 才出声，深浅两档', async () => {
  const { lowMoodBlockOf } = await import(IMP('companion/needs.js'))
  assert.strictEqual(lowMoodBlockOf(0.5), '')
  assert.strictEqual(lowMoodBlockOf(0.45), '')
  assert.strictEqual(lowMoodBlockOf(NaN), '')
  assert.ok(/慢半拍/.test(lowMoodBlockOf(0.2)), '深谷档')
  assert.ok(/有点低/.test(lowMoodBlockOf(0.4)), '浅档')
  assert.notStrictEqual(lowMoodBlockOf(0.2), lowMoodBlockOf(0.4), '两档文案不同')
})

/* ---------------- 听者动作词合法性 ---------------- */

test('backchannel 的动作词都在骨架词表里（防穿帮）', async () => {
  const { SIT_WORDS, STAND_WORDS } = await import(IMP('companion/selfImage.js'))
  const words = ['托腮', '前倾', '思考']
  for (const w of words) {
    assert.ok(SIT_WORDS.includes(w) || STAND_WORDS.includes(w), w + ' 必须在坐/站词表之一')
  }
  assert.ok(SIT_WORDS.includes('托腮') && STAND_WORDS.includes('前倾') && SIT_WORDS.includes('思考') && STAND_WORDS.includes('思考'))
})

/* ---------------- tailscale 重试（源码锁定） ---------------- */

test('remote.js：tailscale serve 失败走退避重试而非一次性放弃', async () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'main', 'remote.js'), 'utf8')
  assert.ok(/TS_RETRY_DELAYS = \[30, 60, 120, 300, 600\]/.test(src), '退避序列存在')
  assert.ok(/retryLater/.test(src), '失败路径走重试')
  assert.ok(/cancelTailscaleRetry/.test(src), 'teardown 会取消挂起的重试')
})
