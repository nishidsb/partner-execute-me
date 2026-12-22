'use strict'
/**
 * Silero VAD（0.52.0，模型同 AIRI silero-vad，走 sherpa-onnx-node 自带 VAD——零新增依赖）
 *
 * 用途：语音输入/QQ 语音那条 PCM（voiceprint 同源）进 ASR/对话之前，先问一句
 * 「这段里真有人声吗」。0.49.2 响度闸治的是「太安静」（rms 阈值），VAD 治的是
 * 「响但不是人声」（音乐/拍手/机械音——Silero 是神经网络人声判别，不吃响度的亏）。
 *
 * 隐私边界（与 hear「特征不录音」红线同构）：只在既有 PCM 通路上跑——
 * 那段 PCM 本来就进主进程算声纹嵌入、算完即弃；VAD 只多产出几个数字
 * （人声占比/秒数），不落盘不出网，绝不新增采集。
 *
 * 诚实原则：sherpa 没装上/模型没下载成功 → ok:false，闸不生效（绝静默假装判过）。
 */
const fs = require('node:fs')
const path = require('node:path')

const TARGET_SR = 16000
const MIN_RATIO = 0.05 // 有效人声占比下限：低于这个 = 这段里没有真正的说话声
const MODEL_URLS = [
  'https://gh-proxy.com/https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/silero_vad.onnx',
  'https://ghproxy.net/https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/silero_vad.onnx',
  'https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/silero_vad.onnx'
]

let modelPath = ''
let cfg = { on: true, threshold: 0.5 }
let vad = null // sherpa.Vad 实例（懒建，一次下载终身用）
let probing = null // 并发探测去重
let log = () => { }

function configure (o) {
  if (!o) return
  if (o.modelPath !== undefined) modelPath = String(o.modelPath || '')
  if (o.on !== undefined) cfg.on = o.on === true
  if (o.threshold !== undefined && Number.isFinite(Number(o.threshold))) cfg.threshold = Number(o.threshold)
  if (typeof o.log === 'function') log = o.log
}

function status () {
  return { on: cfg.on, engineReady: !!vad, modelPath, threshold: cfg.threshold }
}

function resetForTest () {
  modelPath = ''
  cfg = { on: true, threshold: 0.5 }
  vad = null
  probing = null
  log = () => { }
}

async function downloadModel (signal) {
  if (modelPath && fs.existsSync(modelPath)) return { ok: true }
  if (!modelPath) return { ok: false, reason: '模型路径没配置' }
  fs.mkdirSync(path.dirname(modelPath), { recursive: true })
  for (const url of MODEL_URLS) {
    try {
      signal.throwIfAborted()
      const res = await fetch(url, { signal })
      if (!res.ok) continue
      const ab = await res.arrayBuffer()
      signal.throwIfAborted()
      if (ab.byteLength < 512 * 1024) continue // silero_vad.onnx 约 1.7~2.2MB，太小说明下到的是错误页
      const tmp = modelPath + '.part'
      fs.writeFileSync(tmp, Buffer.from(ab))
      fs.renameSync(tmp, modelPath)
      log('[vad] silero 模型就绪（' + Math.round(ab.byteLength / 1024 / 1024) + 'MB）')
      return { ok: true }
    } catch (e) {
      log('[vad] 下载失败（' + url.slice(8, 40) + '）：' + (e && e.message))
    }
  }
  return { ok: false, reason: '模型下载全部失败（网络不通），VAD 闸不生效' }
}

async function ensure () {
  // VAD is an in-memory local ONNX workload. It may run for an explicit
  // foreground voice turn after the post-game background hold expires, but
  // never while a game is actively foreground.
  if (require('./inferBus').singleton.isGameActiveNow?.()) return {ok:false,reason:'game-yield'}
  if (vad) return { ok: true }
  if (probing) return probing
  probing = require('./inferBus').singleton.guard(async signal => {
    const model = await downloadModel(signal)
    signal.throwIfAborted()
    if (model.ok) {
      try {
        const sherpa = require('sherpa-onnx-node')
        vad = new sherpa.Vad({
          sileroVad: {
            model: modelPath,
            threshold: cfg.threshold,
            minSpeechDuration: 0.25,
            minSilenceDuration: 0.4,
            maxSpeechDuration: 20,
            windowSize: 512
          },
          sampleRate: TARGET_SR,
          numThreads: 1,
          provider: 'cpu',
          debug: 0
        }, 30)
        return { ok: true }
      } catch (e) {
        return { ok: false, reason: 'VAD 引擎加载失败：' + (e && e.message).slice(0, 80) }
      }
    }
    return model
  }, {background:false}).catch(() => ({ok:false,reason:'cancelled'}))
  const r = await probing
  probing = null
  return r
}

/** 线性重采样（声纹同款口径：嵌入/占比对重采样质量不敏感，线性足够） */
function resampleLinear (samples, from, to) {
  const src = samples instanceof Float32Array ? samples : Float32Array.from(samples || [])
  if (!src.length || from === to) return src
  const n = Math.max(1, Math.round(src.length * to / from))
  const out = new Float32Array(n)
  for (let i = 0; i < n; i++) {
    const p = i * (src.length - 1) / Math.max(1, n - 1)
    const i0 = Math.floor(p); const i1 = Math.min(src.length - 1, i0 + 1)
    out[i] = src[i0] + (src[i1] - src[i0]) * (p - i0)
  }
  return out
}

/**
 * 人声占比：整段 PCM 过一遍 Silero，返回语音段时长占比。
 * 纯内存、算完即弃；引擎没就绪返回 ok:false（闸不生效，诚实降级）。
 */
function speechRatio (samples, sr) {
  if (require('./inferBus').singleton.isGameActiveNow?.()) return {ok:false,reason:'game-yield'}
  if (!samples || !samples.length) return { ok: false, reason: '没有音频' }
  if (!vad) return { ok: false, reason: 'VAD 引擎没就绪' }
  try {
    const w = (Number(sr) || TARGET_SR) === TARGET_SR ? samples : resampleLinear(samples, Number(sr) || TARGET_SR, TARGET_SR)
    vad.reset()
    // 512 样本一窗喂（Silero v5 的窗口约定），尾巴不足一窗由 flush 收口
    const CH = 512
    for (let i = 0; i + CH <= w.length; i += CH) vad.acceptWaveform(w.subarray(i, i + CH))
    vad.flush()
    let speech = 0
    /* 0.79.1 生死修（真机实锤：说话识别全灭的根因）：sherpa 语义里 isDetected()=
     * 「正在进行中的语音段」，flush() 后所有段已入队、isDetected() 恒回 false——
     * 旧条件 !isEmpty() && isDetected() 在 flush 后永不成立，循环体一次都不跑，
     * 占比恒 0 → VAD 闸把每一句真人说话都拦掉（真语音实测 75% 占比被报成 0%）。
     * 正确取段只看 isEmpty()（段队列空没空）。 */
    while (!vad.isEmpty()) {
      const seg = vad.front(false) // external buffer=false：Electron V8 内存笼（voiceprint 同款坑）
      speech += (seg && seg.samples ? seg.samples.length : 0)
      vad.pop()
    }
    vad.clear()
    const total = w.length
    return { ok: true, ratio: total ? speech / total : 0, speechSec: speech / TARGET_SR, sec: total / TARGET_SR }
  } catch (e) {
    return { ok: false, reason: 'VAD 计算失败：' + (e && e.message).slice(0, 80) }
  }
}

/** 测试注入假引擎 */
function _setVad (v) { vad = v }

module.exports = { configure, ensure, speechRatio, status, resetForTest, _setVad, MIN_RATIO, TARGET_SR, resampleLinear }
