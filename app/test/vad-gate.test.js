'use strict'
/**
 * 0.52.0 Silero VAD 测试
 *
 * 定位：响度闸（0.49.2）之后的第二道人声闸——拦「响但不是人声」（音乐/拍手/机械音）。
 * 红线：只在既有 PCM 通路上跑，VAD 只产出数字不落盘不出网；引擎没就绪=闸不生效（诚实降级）。
 */
const test = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const path = require('node:path')

const R = (rel) => fs.readFileSync(path.join(__dirname, rel), 'utf8')
const vad = require('../src/main/companion/vad')

test('0.52.0 vad 纯函数：重采样 + 诚实降级', () => {
  // 线性重采样：长度换算 + 16k 同采样率直通
  const up = vad.resampleLinear(new Float32Array([0, 1, 0]), 8000, 16000)
  assert.strictEqual(up.length, 6, '8k→16k 长度翻倍')
  const same = vad.resampleLinear(new Float32Array([1, 2, 3]), 16000, 16000)
  assert.strictEqual(same.length, 3, '同采样率直通不重采')
  // 引擎没就绪：ok:false（闸不生效，诚实降级——绝不假装判过）
  vad.resetForTest()
  const r = vad.speechRatio(new Float32Array(16000), 16000)
  assert.strictEqual(r.ok, false, '引擎没就绪必须 ok:false')
  assert.ok(r.reason && r.reason.includes('没就绪'), '降级原因要留痕')
  // 空音频
  const r2 = vad.speechRatio(null, 16000)
  assert.strictEqual(r2.ok, false, '空音频 ok:false')
  assert.strictEqual(vad.MIN_RATIO, 0.05, '人声占比下限 5%')
})

test('0.79.1 vad 假引擎：占比计算正确（取段循环只看 isEmpty——flush 后 isDetected 恒 false 的生死修）', () => {
  // 假引擎：模拟 sherpa Vad 真实语义——flush 后段已入队（isEmpty=false 直到 pop 光），
  // isDetected 只反映「正在进行中的语音」（旧代码错把它当取段条件，占比恒 0）
  const fake = {
    reset () { }, clear () { }, flush () { }, acceptWaveform () { },
    isEmpty () { return this._popped === true },
    isDetected () { return this._popped !== true },
    front () { return { samples: new Float32Array(6400) } }, // 0.4s @16k
    pop () { this._popped = true }
  }
  vad.resetForTest()
  vad._setVad(fake)
  const r = vad.speechRatio(new Float32Array(16000), 16000) // 1s
  assert.strictEqual(r.ok, true, '假引擎下 ok:true')
  assert.ok(Math.abs(r.ratio - 0.4) < 0.001, '6400/16000 = 40% 占比，实测 ' + r.ratio)
  assert.ok(Math.abs(r.speechSec - 0.4) < 0.001, '语音秒数 0.4s')
  vad.resetForTest()
})

test('0.52.0 vad 接线：闸挂进语音入口 + 配置 + 红线', () => {
  const index = R('../src/main/companion/index.js')
  assert.ok(index.includes("require('./vad')"), 'index.js 必须 require vad')
  assert.ok(index.includes('silero_vad.onnx'), '模型路径必须配到 userData/voiceprint/（与声纹同目录）')
  assert.ok(index.includes('c.vadOn !== false'), '必须有 vadOn 配置开关（默认开）')
  assert.ok(index.includes("gate: 'vad'"), '被 VAD 拦下必须留痕 gate=vad')
  assert.ok(index.includes('占比 ' ), '拦截日志必须带占比（真机标定用）')
  const mod = R('../src/main/companion/vad.js')
  assert.ok(mod.includes('算完即弃'), '模块头必须写明隐私边界（算完即弃不落盘不出网）')
  assert.ok(mod.includes('gh-proxy.com'), '模型下载必须带国内代理兜底（voiceprint 同款网络现实）')
})
