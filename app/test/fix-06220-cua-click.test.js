/**
 * 0.62.2/0.62.3 屏幕点击修复的三道闸：
 * 1. 0.62.3 单轮屏幕操作上限（global.toolBudget.round，默认 12；每日预算已按主人拍板取消）
 * 2. CUA 瞄准协议（zoom 先行/验证/禁止同坐标三连/媒体键指引）写进工具描述与提示词
 * 3. 引擎媒体键（play_pause 等）存在且带 EXTENDEDKEY 标志
 * 运行：node --test test/fix-06220-cua-click.test.js
 */
const test = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const IMP = (p) => 'file:///' + path.join(__dirname, '..', 'src', 'assistant', 'core', p).replace(/\\/g, '/')
const MAIN_IMP = (p) => 'file:///' + path.join(__dirname, '..', 'src', 'main', p).replace(/\\/g, '/')

test('单轮屏幕操作上限：默认 12，global.toolBudget.round 可覆盖，垃圾值回默认', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ryza-budget-'))
  const cfgMod = await import(IMP('config.js'))
  cfgMod.initDataDir(tmp)
  const { roundToolCap, CUA_ROUND_TOOLS } = await import(IMP('core/session.js'))

  // 默认
  assert.strictEqual(roundToolCap(), 12)

  // 覆盖（saveConfig 只持久化内存 cfg，改值要直接改 getConfig() 返回的对象）
  cfgMod.getConfig().toolBudget = { round: 30 }
  cfgMod.saveConfig()
  assert.strictEqual(roundToolCap(), 30, 'round 应读配置')

  // 垃圾值 → 回默认
  cfgMod.getConfig().toolBudget = { round: 'x' }
  assert.strictEqual(roundToolCap(), 12)
  cfgMod.getConfig().toolBudget = { round: 0 }
  assert.strictEqual(roundToolCap(), 12)
  cfgMod.getConfig().toolBudget = { round: -3 }
  assert.strictEqual(roundToolCap(), 12)

  // 屏幕操作名单与 tools/index.js 的 CUA_TOOLS 实操面一致（wechat_send 不占屏幕操作次数）
  for (const n of ['screenshot', 'zoom', 'read_text', 'click', 'move', 'drag', 'scroll', 'type', 'key', 'windows', 'focus', 'wait']) {
    assert.ok(CUA_ROUND_TOOLS.has(n), n + ' 应计入单轮屏幕操作上限')
  }
  assert.ok(!CUA_ROUND_TOOLS.has('pet_say') && !CUA_ROUND_TOOLS.has('calc'), '非屏幕类工具不计入')
})

test('CUA 描述与提示词含瞄准协议与媒体键指引', async () => {
  const mod = await import(IMP('tools/cua.js')) // 注册进 registry
  const { list } = await import(IMP('tools/registry.js'))
  const defs = list().map((t) => ({ name: t.name, description: t.description }))
  const key = defs.find((d) => d.name === 'key')
  const click = defs.find((d) => d.name === 'click')
  assert.ok(/play_pause/.test(key.description), 'key 工具应列出媒体键名')
  assert.ok(/media_next/.test(key.description), 'key 工具应列出切歌键')
  assert.ok(/zoom/.test(click.description), 'click 工具应要求小按钮先 zoom')

  const prompt = mod.cuaPrompt()
  assert.ok(prompt.includes('瞄准纪律'), 'BASE_PROMPT 应含瞄准纪律段')
  assert.ok(prompt.includes('连第 3 次'), '应禁止同坐标三连点')
  assert.ok(prompt.includes('play_pause'), '提示词应教媒体键用法')
  assert.ok(prompt.includes('壁纸'), '应提醒壁纸假按钮陷阱')
})

test('引擎 VK 表含媒体键且属扩展键集合', async () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'main', 'cua', 'engine.js'), 'utf8')
  // 媒体键别名与 VK 值（play_pause=0xb3 / next=0xb0 / prev=0xb1 / stop=0xb2 / 音量三键）
  for (const name of ['play_pause', 'media_next', 'media_prev', 'media_stop', 'volume_up', 'volume_down', 'mute']) {
    assert.ok(new RegExp(name + ':\\s*0x[ab]').test(src), 'VK 表应有 ' + name)
  }
  assert.ok(/EXTENDED_VK/.test(src), '应有扩展键集合')
  assert.ok(/KEYEVENTF_EXTENDEDKEY/.test(src), 'pressKeys 应带扩展键标志')
  // 扩展键集合覆盖 0xad..0xb3 全部媒体键
  const setM = src.match(/EXTENDED_VK = new Set\(\[([^\]]+)\]\)/)
  assert.ok(setM, 'EXTENDED_VK 集合应显式列出')
  const codes = setM[1].split(',').map((s) => parseInt(s.trim().replace(/^0x/i, ''), 16))
  for (const want of [0xad, 0xae, 0xaf, 0xb0, 0xb1, 0xb2, 0xb3]) {
    assert.ok(codes.includes(want), 'EXTENDED_VK 应含 0x' + want.toString(16))
  }
})
