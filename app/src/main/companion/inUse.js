'use strict'
/**
 * 「屏幕正在被用」唯一判定（0.55.0）。
 *
 * 由来：0.54.10/11 把「屏幕在用」接进了欢迎链，但信号逻辑在 index.js 和 presenceState.js
 * 各抄了一份，留白回合那条链就这么漏接了一整版（主人 18:54「还有东西是没有做的吗」）。
 * 从此只有这一个函数说了算，任何新消费点都调它，不许再抄。
 *
 * 三条证据任一成立即算「在用」（都是已经在采的信号，零新权限）：
 *   ① 前台全屏            视频/游戏，fullscreen.js 常驻轮询（30s 缓存）
 *   ② 有程序在放音频       audioSession.js 常驻枚举 WASAPI 会话 —— **静音、耳机、窗口化都算**，
 *                        因为判的是「有没有流在往渲染端点送数据」，与音量和输出设备无关
 *   ③ 听感持续有声         系统回环优先；真机默认麦路要求 90 秒窗口 cover≥0.6（防她自己的 TTS 自激）
 *
 * ② 必须排掉自己：她说话走同一套渲染端点，不排就是「她说话 → 判定主人在 → 更爱说话」。
 * 排不掉（拿不到应用进程表）时宁可当「没在放」，也不冒自激的险。
 *
 * 有效期由调用方按 IN_USE_MAX_MS（3h）衰减——挂机连播的播放器不能替一个走开的人值班。
 */

/** 应用自己的所有进程号（主进程/GPU/渲染进程…），用于从音频会话里排除自己 */
function ownPids () {
  try {
    const { app } = require('electron')
    const list = (app && app.getAppMetrics && app.getAppMetrics()) || []
    return list.map((m) => Number(m && m.pid)).filter((n) => n > 0)
  } catch { return [] }
}

/** ② 音频会话：有没有**别人**在放声音 */
function audioPlaying () {
  try {
    const as = require('../audioSession')
    const own = ownPids()
    if (!own.length) return false   // 排不掉自己 → 不采信（防自激）
    return as.playing({ ownPids: own, staleMs: 20000 }).active === true
  } catch { return false }
}

/** ③ 听感：持续有声（系统回环优先，麦路用 cover/density 双闸） */
function hearSustained () {
  try {
    const h = require('./hear')
    const sys = h.recentStat({ windowMs: 90 * 1000, src: 'sys' })
    if (sys.n > 0) return sys.avg >= 0.02 && sys.cover >= 0.5
    const mic = h.recentStat({ windowMs: 90 * 1000, floor: 0.02 })
    return mic.n >= 30 && mic.density >= 0.3 && mic.avg >= 0.02 && mic.cover >= 0.6
  } catch { return false }
}

/**
 * 此刻屏幕在用吗。
 * @param {{fullscreen?:()=>boolean, audio?:()=>boolean, hear?:()=>boolean}} [opts] 测试注入用
 */
function now (opts) {
  const o = opts || {}
  const isFull = o.fullscreen || (() => { try { return require('../fullscreen').isFull() } catch { return false } })
  const isAudio = o.audio || audioPlaying
  const isHear = o.hear || hearSustained
  try { if (isFull()) return true } catch { }
  try { if (isAudio()) return true } catch { }
  try { if (isHear()) return true } catch { }
  return false
}

/** 诊断用：三条证据各自的结果（日志/设置页看是哪条在撑「在」） */
function probe (opts) {
  const o = opts || {}
  const full = (() => { try { return (o.fullscreen || (() => require('../fullscreen').isFull()))() === true } catch { return false } })()
  const audio = (() => { try { return (o.audio || audioPlaying)() === true } catch { return false } })()
  const hear = (() => { try { return (o.hear || hearSustained)() === true } catch { return false } })()
  let audioStatus = null
  try { audioStatus = require('../audioSession').status() } catch { }
  return { full, audio, hear, active: full || audio || hear, audioStatus }
}

module.exports = { now, probe, audioPlaying, hearSustained, ownPids }
