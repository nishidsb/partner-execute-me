'use strict'
/**
 * 0.52.0 情绪→表情底色测试
 *
 * needs.deflated（扫兴残量）→ Spine facial 轨默认表情。准绳：不装模作样——
 * 没残量不上表情；LLM 显式发词永远优先（faceTimer 在场不抢）；骨架没有对应动画静默跳过。
 */
const test = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const path = require('node:path')

const R = (rel) => fs.readFileSync(path.join(__dirname, rel), 'utf8')

test('0.52.0 情绪表情：主进程广播链 + 渲染层应用链', () => {
  const main = R('../src/main/companion/index.js')
  assert.ok(main.includes('function startFaceHint') && main.includes('stopFaceHint()'), '主进程必须有 face-hint 定时广播（启停成对）')
  assert.ok(main.includes("bcast('pet:face-hint'"), '通道名必须是 pet:face-hint')
  const preload = R('../src/preload/overlay.js')
  assert.ok(preload.includes("on('pet:face-hint'"), 'preload 必须暴露 pet:face-hint（wirecheck 纪律）')
  const pet = R('../src/renderer/overlay/pet.js')
  assert.ok(pet.includes('onPetFaceHint'), '渲染层必须订阅 face-hint')
  assert.ok(pet.includes('function applyMoodFace'), '渲染层必须有表情底色应用函数')
  // 挂进 idleRotateTick（同一节拍）
  const tick = pet.indexOf('function idleRotateTick')
  const applied = pet.indexOf('applyMoodFace(ctx)', tick)
  assert.ok(tick > 0 && applied > tick, 'applyMoodFace 必须挂在 idleRotateTick 节拍内')
})

test('0.52.0 情绪表情：三道哲学闸', () => {
  const pet = R('../src/renderer/overlay/pet.js')
  assert.ok(pet.includes('if (d < 20) return'), '闸①：deflated<20 不上表情（不装模作样）')
  assert.ok(pet.includes('if (ctx.faceTimer) return'), '闸②：LLM 显式表情在场不抢（只是底色）')
  assert.ok(pet.includes('if (!hit) continue'), '闸③：骨架没有对应动画静默跳过')
  assert.ok(pet.includes('90 * 1000'), '同一表情冷却 ≥90s（别变成表情抽搐）')
})

test('T3.1/T1-B：显式 face 播完释放 faceTimer，旧回调不能清掉新表情', () => {
  const pet = R('../src/renderer/overlay/pet.js')
  const start = pet.indexOf('if (face.length) {')
  const end = pet.indexOf('if (oneshot.length)', start)
  assert.ok(start >= 0 && end > start, '显式 face 分支必须存在')
  const face = pet.slice(start, end)
  assert.match(face, /const timer = setTimeout\(\(\) => \{/, '显式 face 保存自己的定时器身份')
  assert.match(face, /if \(ctx\.faceTimer === timer\) ctx\.faceTimer = null/, '显式 face 到期后释放门禁')
  assert.ok(face.indexOf('ctx.faceTimer = timer') > face.indexOf('const timer = setTimeout'), '保存 timer 后才把它设为当前门禁')
})
