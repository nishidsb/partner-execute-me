'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const vm = require('node:vm')
const self = require('../src/main/companion/self')

function workspace (t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ryza-mood-warmth-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  return root
}
function writeState (dir, value) {
  const file = path.join(dir, 'self', 'state.json')
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, JSON.stringify(value))
  return file
}

test('T3.1 chatMoodBlock 常态/自然高心情/普通沉默零占位，不创建状态或第二份台账', t => {
  const dir = workspace(t)
  assert.equal(self.chatMoodBlock(''), '')
  assert.equal(self.chatMoodBlock(dir), '')
  assert.deepEqual(fs.readdirSync(dir), [])
  writeState(dir, { mood: 0.5, moodAt: Date.now(), quiet: 0, cold: 0 })
  assert.equal(self.chatMoodBlock(dir), '')
  writeState(dir, { mood: 1, ignoreStreak: 8, snubStreak: 5, lastSnubAt: Date.now() })
  assert.equal(self.chatMoodBlock(dir), '', '自然回血或普通沉默不能伪造暖意/关系惩罚')
})

test('T3.1 chatMoodBlock 复用有效衰减，旧烦躁/评价与已回血心情不再当成鲜活状态', t => {
  const dir = workspace(t)
  const now = Date.now()
  const file = writeState(dir, {
    mood: 0.2, moodAt: now - 72 * 3600e3,
    annoyed: 0.9, annoyedAt: now - 4 * 3600e3,
    displeasure: 0.8, displeasureAt: now - 24 * 3600e3,
    cold: 0, quiet: 0
  })
  const before = fs.readFileSync(file, 'utf8')
  assert.equal(self.chatMoodBlock(dir), '')
  assert.equal(fs.readFileSync(file, 'utf8'), before, '投影回血与衰减绝不回写原状态')
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ['state.json'], '不生成状态快照或消费台账')
  writeState(dir, { mood: 0.2, moodAt: now, annoyed: 0.65, annoyedAt: now })
  const block = self.chatMoodBlock(dir)
  assert.match(block, /烦|不耐烦/)
  assert.match(block, /心情还有点低/)
  assert.equal(block.split('\n').length, 2)
  assert.ok(block.length < 180, '仅保留克制的语气投影')
})

test('T3.1 chatMoodBlock 近期连续安抚才投影暖意，过期/未来触摸不触发', t => {
  const dir = workspace(t)
  const now = Date.now()
  writeState(dir, { mood: 0.7, moodAt: now, touchLog: [{ a: 'pet', t: now - 2000 }, { a: 'pet', t: now - 1000 }] })
  assert.match(self.chatMoodBlock(dir), /安抚|柔和/)
  writeState(dir, { mood: 1, touchLog: [{ a: 'pet', t: now - 121000 }, { a: 'pet', t: now + 100000 }] })
  assert.equal(self.chatMoodBlock(dir), '')
  writeState(dir, { mood: 0.7, touchLog: [{ a: 'poke', t: now - 2000 }, { a: 'pet', t: now - 1000 }] })
  assert.equal(self.chatMoodBlock(dir), '', '一次安抚或普通戳碰不制造常驻暖意')
})

test('T3.1 chatMoodBlock 按工作区 A→B→A 隔离并只读消费原 owner 的 cold/quiet', t => {
  const root = workspace(t)
  const a = path.join(root, 'a'), b = path.join(root, 'b')
  const aFile = writeState(a, { mood: 0.5, moodAt: Date.now(), cold: 0.5, quiet: 0.5 })
  writeState(b, { mood: 0.5, moodAt: Date.now() })
  const before = fs.readFileSync(aFile, 'utf8')
  const blockA = self.chatMoodBlock(a)
  assert.match(blockA, /冷淡/)
  assert.match(blockA, /话少/)
  assert.equal(blockA.split('\n').length, 2)
  assert.equal(self.chatMoodBlock(b), '')
  assert.equal(self.chatMoodBlock(a), blockA)
  assert.equal(fs.readFileSync(aFile, 'utf8'), before)
})

function moodFaceFixture () {
  const source = fs.readFileSync(path.join(__dirname, '../src/renderer/overlay/pet.js'), 'utf8')
  const start = source.indexOf('let faceHint = null')
  const end = source.indexOf('function spineIdleBackfillName', start)
  assert.ok(start >= 0 && end > start)
  const calls = [], timers = []
  let now = 100000
  const context = vm.createContext({
    postureCharacter: 'a', Date: { now: () => now }, console: { warn: () => {} },
    setTimeout: (fn, delay) => { const timer = { fn, delay }; timers.push(timer); return timer }
  })
  vm.runInContext(source.slice(start, end), context)
  const ctx = {
    state: { setAnimation: (...args) => calls.push(['set', ...args]), setEmptyAnimation: (...args) => calls.push(['empty', ...args]) },
    anims: [], faceTimer: null
  }
  return {
    context, ctx, calls, timers,
    now: value => { now = value },
    hint: value => { context.nextHint = value; vm.runInContext('touchReactionHint = nextHint', context) },
    apply: () => context.applyMoodFace(ctx)
  }
}

test('T3.1 applyMoodFace 消费角色有效低落/烦躁，真实0s贴片循环并按时淡出释放timer', () => {
  for (const [hint, name] of [
    [{ moodTier: 'low' }, 'facial_add_tear_on'],
    [{ annoyedLevel: 'mid' }, 'facial_add_sweat_on'],
    [{ moodTier: 'low' }, 'facial_eye_003_active']
  ]) {
    const f = moodFaceFixture()
    f.hint({ roleId: 'a', ...hint })
    f.ctx.anims = [{ name, duration: 0 }]
    f.apply()
    assert.deepEqual(f.calls[0], ['set', 5, name, true])
    assert.equal(f.timers[0].delay, 6000)
    f.timers[0].fn()
    assert.equal(f.ctx.faceTimer, null, '自己的timer结束后释放，避免永久挡住后续表情')
    assert.deepEqual(f.calls[1], ['empty', 5, 0.35])
    f.now(190001)
    f.apply()
    assert.equal(f.calls.length, 3, '冷却后可再表达仍有效的情绪')
  }
})

test('T3.1 applyMoodFace 常态/缺素材/其他角色静默，显式faceTimer与video保持优先', () => {
  const f = moodFaceFixture()
  f.ctx.anims = [{ name: 'facial_add_tear_on', duration: 0 }]
  f.apply()
  assert.equal(f.calls.length, 0)
  f.hint({ roleId: 'b', moodTier: 'low' })
  f.apply()
  assert.equal(f.calls.length, 0)
  f.hint({ roleId: 'a', moodTier: 'low' })
  f.ctx.faceTimer = { explicit: true }
  f.apply()
  assert.equal(f.calls.length, 0)
  f.ctx.faceTimer = null
  f.ctx.video = { owns: () => true }
  f.apply()
  assert.equal(f.calls.length, 0)
  f.ctx.video = null
  f.ctx.anims = [{ name: 'unrelated_motion', duration: 0 }]
  f.apply()
  assert.equal(f.calls.length, 0)
})

test('T3.1 applyMoodFace 动画非0s只播一次，迟到淡出无权清显式表情或video', () => {
  const f = moodFaceFixture()
  f.hint({ roleId: 'a', moodTier: 'low' })
  f.ctx.anims = [{ name: 'facial_eye_003_active', duration: 1.2 }]
  f.apply()
  assert.equal(f.calls[0][3], false)
  const explicitTimer = { explicit: true }
  f.ctx.faceTimer = explicitTimer
  f.timers[0].fn()
  assert.equal(f.ctx.faceTimer, explicitTimer)
  assert.equal(f.calls.length, 1)
  const video = moodFaceFixture()
  video.hint({ roleId: 'a', annoyedLevel: 'high' })
  video.ctx.anims = [{ name: 'facial_add_sweat_on', duration: 0 }]
  video.apply()
  video.ctx.video = { owns: () => true }
  video.timers[0].fn()
  assert.equal(video.ctx.faceTimer, null)
  assert.equal(video.calls.length, 1, 'video接管后底色计时器不清video轨道')
})
