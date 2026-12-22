/**
 * 0.46.77 三修静态接线测试：
 *  - 连发根治：语音播完回传链（petBridge seq/waitVoiceDone → preload petVoiceDone →
 *    pet.js voiceSettle 回传）+ chatter 独白/soliEmitter 自语等真播完
 *  - 乱码守卫修复并铺全链：0.46.76 的 detangleCloseLine 读 cfg.baseUrl/cfg.model，
 *    而宿主 cfgGet() 给的是 apiBaseUrl/apiModel → chatOnce 每次抛错被 catch 吞掉，
 *    守卫在真机上一次都没真正重写过（静默失败）。修字段兼容 + 铺到回复/闹钟/冷落三链
 *  - 镜子文案补「追问限一次」
 */
const test = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const path = require('node:path')

const APP = path.join(__dirname, '..')
const read = (p) => fs.readFileSync(path.join(APP, p), 'utf8')

test('0.46.77 petBridge：say 带 seq + 播完回传监听 + waitVoiceDone 导出', () => {
  const src = read('src/main/petBridge.js')
  assert.ok(/kind: 'say', seq, deliveryKey, text/.test(src), 'pet:cmd say 载荷带自增 seq 和逐消息确认能力')
  assert.ok(/const seq = \+\+saySeq/.test(src), 'saySeq 自增')
  assert.ok(/pet:voice-done/.test(src), '主进程监听 pet:voice-done')
  assert.ok(/function waitVoiceDone/.test(src), 'waitVoiceDone 定义')
  assert.ok(/waitVoiceDone, wasInterrupted, speaking, isQuiet/.test(src), 'waitVoiceDone/wasInterrupted/speaking 必须 exports（0.87.0 加「正在说」查询）')
  assert.ok(/ipcMain\.on\('pet:voice-done'/.test(src), 'ipcMain 注册播完回传')
  assert.ok(/if \(ei && ei\.ipcMain\)/.test(src), '0.47.0 环境闸：纯 node（单测）下不注册，模块可安全 require')
})

test('0.46.77 preload + pet.js：渲染层把 voiceSettle 回传主进程', () => {
  const pre = read('src/preload/overlay.js')
  assert.ok(/petVoiceDone: \(payload\) => ipcRenderer\.send\('pet:voice-done'/.test(pre), 'preload 上行通道')
  const pet = read('src/renderer/overlay/pet.js')
  /* 0.88.1 R8-2：载荷增加 reason（ended/error/interrupt）——播完与播失败要能分开，
     但 seq 与 interrupted 仍是必带字段（下面的断言只放宽「多了字段」，不放宽这两项） */
  assert.ok(/petVoiceDone\(\{ seq: voiceSettleSeq, interrupted: !!interrupted, reason:/.test(pet), 'settleVoice 回传 seq + 是否被打断（0.84.0）+ 原因（R8-2）')
  assert.ok(/'error'/.test(pet) && /'interrupt'/.test(pet), 'onerror 与打断各自带上原因')
  assert.ok(/voiceSettleSeq = Number\(delivery.seq\)\|\|0/.test(pet), '语音归属固定在本轮捕获序号，不偷用迟到时的新句序号')
  assert.ok(/curSaySeq = Number\(cmd\.seq\) \|\| 0/.test(pet), 'say case 收 cmd.seq')
})

test('0.46.77 chatter：多句循环等真播完（deps.waitVoiceDone）', () => {
  const src = read('src/main/companion/chatter.js')
  assert.ok(/const waitVoiceDone = deps\.waitVoiceDone \|\|/.test(src), 'waitVoiceDone 从 deps 注入')
  assert.ok(/await waitVoiceDone\(rr\.seq, rr\.playbackStarted \? 95000 : 335000\)/.test(src), '观察覆盖真实播放及准备期看门狗，不让字数估时截掉慢速语音')
  assert.ok(/voiceOutcome\(Number\(rr\.seq\)\)\?\.status !== 'ended'/.test(src), '只有当前句独立正常播完才接后继，不以估时或新句完成代替')
  const host = read('src/main/companion/index.js')
  assert.ok(host.includes("waitVoiceDone: (seq, ms) => { try { return require('../petBridge').waitVoiceDone(seq, ms)"), '宿主两处接线（chatter/autonomy）')
  assert.ok((host.match(/waitVoiceDone: \(seq, ms\)/g) || []).length >= 2, 'chatter 与 autonomy deps 都要有')
})

test('0.46.77 自语多句连发守：soliEmitter 句间等待 + onSoliloquy 回传 rr', async () => {
  const src = read('src/main/companion/autonomy.js')
  assert.ok(/typeof opt\.waitVoiceDone === 'function'/.test(src), 'soliEmitter 等真播完')
  assert.ok(/rr && rr\.speech && rr\.seq/.test(src), '只在朗读开着时等信号')
  const host = read('src/main/companion/index.js')
  const begin = host.indexOf('onSoliloquy: async', host.indexOf('function startAutonomy ()'))
  const end = host.indexOf('\n    },', begin)
  assert.ok(begin > 0 && end > begin)
  const receipt = { speech: true, seq: 42 }
  let current
  const { onSoliloquy } = require('node:vm').runInNewContext('({' + host.slice(begin, end + 6) + '})', {
    log () {}, narrationVoiceOn: () => true,
    async sayNarration (text, opts) {
      assert.strictEqual(text, '合成自语')
      assert.strictEqual(opts.speech, true)
      current = opts.sourceCurrent
      return receipt
    }
  })
  const controller = new AbortController()
  assert.strictEqual(await onSoliloquy('合成自语', { signal: controller.signal }), receipt)
  assert.strictEqual(current(), true)
  controller.abort()
  assert.strictEqual(current(), false)
})

test('0.46.77 乱码守卫字段修复：apiBaseUrl 兼容 + 假名注音信号 + 失败留痕', () => {
  const src = read('src/main/companion/autonomy.js')
  assert.ok(/cfg\.baseUrl \|\| cfg\.apiBaseUrl/.test(src), '字段兼容（0.46.76 静默失败根因）')
  assert.ok(/cfg\.model \|\| cfg\.apiModel/.test(src), 'model 字段同样兼容')
  assert.ok(/KANA_RUBY_RE/.test(src), '假名注音括注信号（16:33「九十（かな）分」）')
  assert.ok(/乱码重写失败（保留原文）/.test(src), '失败必须留痕（老坑 4）')
  assert.ok(/detangleCloseLine, garbledJa,/.test(src), 'exports 供回复/闹钟链共用')
})

test('0.46.77 乱码守卫铺全链：回复链过守卫；冷落链已随阶段 1 下架（0.47.1 闹钟链更早退役）', () => {
  const assistant = read('src/main/assistant/index.js')
  assert.ok(/lang\.reply === 'ja' && r\.content/.test(assistant), 'assistant 回复链挂守卫')
  assert.ok(assistant.includes("require('../companion/autonomy').detangleCloseLine"), '走同一个守卫函数')
  const host = read('src/main/companion/index.js')
  // 0.81.0 阶段 1：snubLine/onSnubbed 整条「被晾嘀咕」下架 → 这里不再需要守卫
  assert.ok(!host.includes('async function snubLine'), '冷落链已下架（沉默不再触发表达）')
  assert.ok(!host.includes('alarmLine'), 'alarmLine 已随到点直接开口路径退役')
})

test('0.46.77 镜子文案补「追问限一次」', () => {
  const host = read('src/main/companion/index.js')
  const n = (host.match(/最多追问一次/g) || []).length
  assert.ok(n >= 2, '两条链的镜子文案都要有（实得 ' + n + '）')
})
