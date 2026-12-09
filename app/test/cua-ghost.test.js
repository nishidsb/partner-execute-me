'use strict'
/**
 * 0.52.0 CUA 幽灵指针层测试
 *
 * 硬保证：永真穿透、永不抢焦点、防自截、惰性生命周期、CUA 本体零依赖（指针层异常不外溢）。
 * 模式抄 AIRI desktop-overlay；窗口参数沿用 danmaku/stage 真机验证过的那套。
 */
const test = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const path = require('node:path')

const R = (rel) => fs.readFileSync(path.join(__dirname, rel), 'utf8')

test('0.52.0 ghost 窗口：不抢控制权四硬保证', () => {
  const src = R('../src/main/cua/ghost.js')
  assert.ok(src.includes('focusable: false'), '硬保证①：永不抢焦点')
  assert.ok(src.includes('setIgnoreMouseEvents(true)'), '硬保证②：鼠标永真穿透')
  assert.ok(src.includes("setAlwaysOnTop(true, 'screen-saver')"), '硬保证③：screen-saver 级置顶（全屏游戏上也浮着）')
  assert.ok(src.includes('setContentProtection(true)'), '硬保证④：防自截——她截屏不会把自己的指针层截进模型视野')
  assert.ok(src.includes('visibleOnFullScreen: true'), '全屏可见（弹幕层同款参数）')
})

test('0.52.0 ghost 生命周期：惰性建窗 + 120s 自动拆 + 零依赖 CUA 本体', () => {
  const src = R('../src/main/cua/ghost.js')
  assert.ok(src.includes('IDLE_MS'), '必须有无动作自动拆窗的空闲阈值')
  assert.ok(src.includes('armIdleTimer'), '每次动作必须重置空闲计时')
  assert.ok(/function report[\s\S]*?catch \{[^}]*指针层任何异常都不许影响/.test(src), 'report 必须 try/catch 全包（指针层异常不外溢）')
  assert.ok(src.includes("require('../store').get()"), '设置开关 cuaGhostOff 必须从配置读')
})

test('0.52.0 ghost 接线：exec 六个动作全部挂钩', () => {
  const cua = R('../src/main/cua/index.js')
  assert.ok(cua.includes("require('./ghost')"), 'cua/index.js 必须 require ghost')
  for (const op of ['click', 'move', 'drag', 'scroll', 'type', 'key']) {
    const i = cua.indexOf("case '" + op + "': {")
    assert.ok(i >= 0, `case '${op}' 必须存在`)
    // 段尾：下一个 case 或文件尾
    let j = cua.indexOf("case '", i + 10)
    if (j < 0) j = cua.length
    assert.ok(cua.slice(i, j).includes('ghost.report'), `case '${op}' 必须 ghost.report`)
  }
  const preload = R('../src/preload/ghost.js')
  assert.ok(preload.includes("on('ghost:action'"), 'preload 必须暴露 ghost:action 通道')
  const html = R('../src/renderer/ghost/index.html')
  assert.ok(html.includes('window.gh.onAction'), '渲染层必须通过 preload 桥收事件（wirecheck 纪律）')
  assert.ok(html.includes('MAX = 40'), '渲染层必须有节点上限防堆积')
})
