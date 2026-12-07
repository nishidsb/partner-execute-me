'use strict'
/* 0.58.0 口型：不再拖 scrub 播放头，改成「开口度 → 骨骼位移 + 两张嘴图二选一」
 *
 * 真机反馈（11-12 11:33）：「嘴型很奇怪，像是把所有张嘴的动作一起放了」。
 * 离线拿真骨架（spine 4.2.43 运行时）跑了两件事，根因是 scrub 这条动画本身：
 *   1. 它除了嘴还带 039_face 的换脸（→ face_01）、清舌头/口水槽，
 *      以及 head_joe / face_mouth3/4/tang 一堆全 0 全 1 的时间线——
 *      放上轨就是把这些部位从底层动画手里抢过来按死；
 *   2. 嘴形切换只有 0s（闭）→0.02s（张）两个关键帧，而回查曲线时
 *      中等开口度会落到片尾那一帧（0.05/0.2/0.5 全部返回 1.000s），
 *      于是每 33ms 在「闭嘴线 / 半张开的嘴」之间横跳。
 * 现在开合是连续参数：下巴/上唇骨骼每帧插值，嘴形只按音节在闭/张两张图间切换。
 */
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

const R = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf8')

/** 在 node 里跑浏览器全局脚本，拿 window.SpineLipSync */
function loadLipSync () {
  const src = R('src/renderer/shared/lipsync.js')
  const win = {}
  // eslint-disable-next-line no-new-func
  new Function('window', src)(win)
  return win.SpineLipSync
}

function TranslateTimeline (boneIndex, frames) {
  this.boneIndex = boneIndex
  this.frames = new Float32Array(frames)
}
TranslateTimeline.prototype = {}
Object.defineProperty(TranslateTimeline.prototype, 'constructor', {
  value: { name: 'TranslateTimeline' }
})

/** 和真机同形状的 idles/actives：001 配 060_01/010_01，002 配 060_02/010_02 */
function fakeSkeleton () {
  const att = (name) => ({ slotIndex: 0, attachmentNames: [name] })
  const anims = [
    { name: 'facial_mouth_001_active', timelines: [att('face_mouth_010_01'), new TranslateTimeline(1, [0, 0, 6.31, 0.83, 0, 0, 1.67, 0, 6.31])] },
    { name: 'facial_mouth_001_idle', timelines: [att('face_mouth_060_01')] },
    { name: 'facial_mouth_002_active', timelines: [att('face_mouth_010_02'), new TranslateTimeline(1, [0, 0, 6.31, 0.83, 0, 0, 1.67, 0, 6.31])] },
    { name: 'facial_mouth_002_idle', timelines: [att('face_mouth_060_02')] }
  ]
  anims[0].timelines[1].boneIndex = 1
  anims[2].timelines[1].boneIndex = 1
  const slots = [{ data: { name: '034_face_mouth' }, attachment: { name: 'face_mouth_060_02' } }]
  const bones = [
    { data: { name: 'head_front' }, y: 0 },
    { data: { name: 'face_mouth_btm' }, y: -42.92 },
    { data: { name: 'face_mouth_top' }, y: 20.57 }
  ]
  // 真机 data.bones 里 top 的位移是 1.6（上唇微抬）
  anims[2].timelines.push(new TranslateTimeline(2, [0, 0, -1.6, 0.83, 0, 0]))
  const available = new Set(['face_mouth_060_01', 'face_mouth_010_01', 'face_mouth_060_02', 'face_mouth_010_02'])
  return {
    data: { slots: slots.map((s) => s.data), bones, animations: anims },
    slots,
    bones,
    getAttachment (i, name) { return available.has(name) ? { name } : null },
    setAttachment (slotName, name) {
      assert.equal(slotName, '034_face_mouth')
      assert.ok(available.has(name), '不许设一个不存在的嘴形（会变成没嘴）: ' + name)
      slots[0].attachment = { name }
    }
  }
}

test('0.58.0 口型不许再往动画轨上塞 scrub（那会把换脸/舌头槽一起抢过来）', () => {
  const pet = R('src/renderer/overlay/pet.js')
  const app = R('src/renderer/companion/app.js')
  assert.ok(!/pickScrub|buildCurve/.test(pet), 'overlay 不该再选 scrub 片')
  assert.ok(!/pickScrub|buildCurve/.test(app), '聊天窗同理')
  assert.ok(!/entry\.trackTime\s*=/.test(pet), '播放头这套已经废弃')
  assert.ok(pet.includes('SpineLipSync.buildPack'), 'overlay 用参数化口型')
  assert.ok(app.includes('SpineLipSync.buildPack'), '聊天窗用同一份参数化口型')
  assert.ok(pet.includes('stepMouth('), 'overlay 每帧要写口型')
  assert.ok(/state\.apply\(skeleton\)\s*\n\s*\/\/[^\n]*\n?\s*if \(talkPack/.test(app) ||
    /state\.apply\(skeleton\)[\s\S]{0,200}SpineLipSync\.apply/.test(app), '聊天窗要在 apply 之后写口型')
})

test('0.58.0 配对口型：跟着当前这张脸的嘴形走，不是列表里第一个', () => {
  const LIP = loadLipSync()
  const skel = fakeSkeleton()
  const pack = LIP.buildPack(skel, skel.data.animations)
  assert.ok(pack, '应能读出参数')
  assert.equal(pack.closed, 'face_mouth_060_02', '当前嘴是 060_02，闭嘴图必须同名')
  assert.equal(pack.open, 'face_mouth_010_02', '张嘴图要取 002_active 那张')
  assert.ok(Math.abs(pack.dropY - 6.31) < 0.01, '下巴行程取自 active')
  assert.ok(Math.abs(pack.topY - 1.6) < 0.01, '上唇行程取自 active')
  assert.ok(Math.abs(pack.btmBaseY + 42.92) < 0.01, '基准取骨骼 setup')
})

test('0.58.0 开合是连续的：闭嘴回闭口图、张嘴切张嘴图、下巴按比例下移', () => {
  const LIP = loadLipSync()
  const skel = fakeSkeleton()
  const pack = LIP.buildPack(skel, skel.data.animations)

  // 闭到底
  LIP.setTarget(pack, 0)
  for (let i = 0; i < 40; i++) LIP.apply(skel, pack, 16, i * 16)
  assert.equal(skel.slots[0].attachment.name, 'face_mouth_060_02', '没声时必须是闭口图')
  assert.ok(Math.abs(skel.bones[1].y + 42.92) < 0.01, '闭到底下巴要归位')

  // 张到最大：100ms 足够走完 attack
  LIP.setTarget(pack, 1)
  for (let i = 0; i < 20; i++) LIP.apply(skel, pack, 16, 700 + i * 16)
  assert.equal(skel.slots[0].attachment.name, 'face_mouth_010_02', '有声要切到张嘴图')
  const drop = skel.bones[1].y + 42.92
  assert.ok(drop > 12 && drop < 20, '下巴下移约 16（6.31×2.6）: ' + drop)

  // 中间态：不能一步跳完，否则还是「闪」
  LIP.setTarget(pack, 0)
  const before = skel.bones[1].y
  LIP.apply(skel, pack, 16, 2000)
  const after = skel.bones[1].y
  assert.ok(after < before, '往回收时下巴应当逐步上移（y 变小）')
  assert.ok(before - after < 10, '单帧不许一步归零: ' + (before - after))
})

test('0.58.0 阈值带迟滞：贴着 0.06 抖动不会来回切嘴形', () => {
  const LIP = loadLipSync()
  const skel = fakeSkeleton()
  const pack = LIP.buildPack(skel, skel.data.animations)
  LIP.setTarget(pack, 1)
  for (let i = 0; i < 30; i++) LIP.apply(skel, pack, 16, i * 16)
  assert.equal(skel.slots[0].attachment.name, 'face_mouth_010_02')
  // 掉到 0.06（在 0.045~0.085 的迟滞带里）应当保持张嘴图
  LIP.setTarget(pack, 0.06)
  let flips = 0
  let last = skel.slots[0].attachment.name
  for (let i = 0; i < 40; i++) {
    LIP.apply(skel, pack, 16, 500 + i * 16)
    const now = skel.slots[0].attachment.name
    if (now !== last) flips++
    last = now
  }
  assert.equal(flips, 0, '迟滞带里不该发生嘴形切换')
})

test('0.58.0 松手后把嘴还给动画（归位＋回闭嘴图）', () => {
  const LIP = loadLipSync()
  const skel = fakeSkeleton()
  const pack = LIP.buildPack(skel, skel.data.animations)
  LIP.setTarget(pack, 1)
  for (let i = 0; i < 20; i++) LIP.apply(skel, pack, 16, i * 16)
  LIP.release(pack, skel)
  assert.equal(skel.slots[0].attachment.name, 'face_mouth_060_02')
  assert.ok(Math.abs(skel.bones[1].y + 42.92) < 0.01)
})
