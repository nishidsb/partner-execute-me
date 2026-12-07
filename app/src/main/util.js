'use strict'
/** 通用小工具：缓存目录、下载、配色、名字清洗 */
const fs = require('node:fs')
const path = require('node:path')
const { app, net } = require('electron')


function hueOf (str) {
  let h = 0
  for (let i = 0; i < String(str).length; i++) h = (h * 31 + String(str).charCodeAt(i)) % 360
  return h
}

/** 下载到缓存目录，已存在直接复用；返回绝对路径，失败返回 '' */
async function download (url, destPath, { timeout = 12000 } = {}) {
  try {
    if (fs.existsSync(destPath) && fs.statSync(destPath).size > 1024) return destPath
  } catch {}
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), timeout)
  try {
    const res = await net.fetch(url, { signal: ctrl.signal })
    if (!res.ok) return ''
    const buf = Buffer.from(await res.arrayBuffer())
    if (buf.length < 512) return ''
    const tmp = destPath + '.part'
    fs.writeFileSync(tmp, buf)
    fs.renameSync(tmp, destPath)
    return destPath
  } catch {
    return ''
  } finally {
    clearTimeout(timer)
  }
}

/** 并发限制的 map */
async function pmap (items, limit, fn) {
  const out = new Array(items.length)
  let i = 0
  const workers = new Array(Math.min(limit, items.length)).fill(0).map(async () => {
    while (i < items.length) {
      const idx = i++
      try {
        out[idx] = await fn(items[idx], idx)
      } catch {
        out[idx] = null
      }
    }
  })
  await Promise.all(workers)
  return out
}

/**
 * 打包后 asar 内的文件无法被外部进程（powershell 等）直接读取，
 * 需要重写到 app.asar.unpacked；开发环境原样返回。
 */
function unpackedPath (p) {
  return String(p).replace(/app\.asar([\\/])/, 'app.asar.unpacked$1')
}

/* 0.80.5 CPU 忙探测：两次采样 os.cpus() 累计 tick 差值算占用率。
 * 结果缓存 10s（转写入口每句都问，别每次都空转 350ms）。 */
let _cpuCache = { at: 0, busy: false }
function cpuBusy (opts) {
  const o = opts || {}
  const now = Date.now()
  if (now - _cpuCache.at < (Number(o.cacheMs) || 10000)) return Promise.resolve(_cpuCache.busy)
  return new Promise((ok) => {
    const os = require('os')
    const snap = () => os.cpus().reduce((a, c) => {
      const t = c.times
      return { idle: a.idle + t.idle, total: a.total + t.user + t.nice + t.sys + t.idle + t.irq }
    }, { idle: 0, total: 0 })
    const s0 = snap()
    setTimeout(() => {
      try {
        const s1 = snap()
        const idleD = s1.idle - s0.idle
        const totalD = s1.total - s0.total
        const usage = totalD > 0 ? 1 - idleD / totalD : 0
        const th = o.threshold === undefined ? 0.7 : Number(o.threshold) // 不能写 || 0.7——0 是合法阈值
        _cpuCache = { at: now, busy: usage >= th }
      } catch { _cpuCache = { at: now, busy: false } }
      ok(_cpuCache.busy)
    }, Number(o.sampleMs) || 350)
  })
}

module.exports = { hueOf, download, pmap, unpackedPath, cpuBusy }
