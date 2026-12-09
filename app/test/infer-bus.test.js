'use strict'
/**
 * 0.53.1 inferBus 推理仲裁器测试（第三批⑧）
 *
 * 锁死的规矩：
 *   - GPU 互斥槽：tts(10)/asr(5)/llm(1) 一个槽，优先级出队，运行中不打断
 *   - 小活让路：side 立即跑（不进槽）；llm 大活等 side 清空
 *   - keep_alive 心跳：Ollama 原生口 /api/generate 带 keep_alive、无 prompt；连续失败自动停
 *   - maxWait 放行防饿死
 */
const test = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const path = require('node:path')

const { createInferBus, createSlot, PRIORITY } = require('../src/main/companion/inferBus.js')
const R = (rel) => fs.readFileSync(path.join(__dirname, rel), 'utf8')

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

test('0.53.1 槽互斥：一个槽，先到先得，后来排队', async () => {
  const slot = createSlot()
  const a = await slot.acquire('tts')
  assert.ok(a.ok, '首个直接获得')
  let ran = false
  const p = slot.acquire('llm').then((h) => { ran = true; return h })
  await sleep(50)
  assert.ok(!ran, '槽被占时后来者等待')
  a.release()
  const b = await p
  assert.ok(ran && b.ok, '释放后提升等待者')
  assert.strictEqual(slot.status().holder, 'llm')
  b.release()
  assert.strictEqual(slot.status().holder, null, '归还后槽空')
})

test('0.53.1 优先级出队：tts(10) > asr(5) > llm(1)，同级先来后到', async () => {
  const slot = createSlot()
  const a = await slot.acquire('llm')          // 占住
  const specs = [
    { label: 'llm2', kind: 'llm' },
    { label: 'asr', kind: 'asr' },
    { label: 'tts', kind: 'tts' },
    { label: 'asr2', kind: 'asr' }
  ]
  const order = []
  let rem = specs.map((s) => slot.acquire(s.kind).then((h) => ({ s, h })))
  await sleep(50)
  a.release()                                   // 释放 → pump 按优先级逐个提升
  for (let i = 0; i < specs.length; i++) {
    const winner = await Promise.any(rem.map((p, j) => p.then((v) => ({ v, j }))))
    rem.splice(winner.j, 1)                     // 摘除已完成的，下一轮 any 才会取到下一个
    order.push(winner.v.s.label)
    winner.v.h.release()                        // 归还 → 提升下一个
  }
  assert.deepStrictEqual(order, ['tts', 'asr', 'asr2', 'llm2'], '优先级+同级 FIFO 实际: ' + order.join(','))
  assert.strictEqual(slot.status().holder, null)
})

test('0.53.1 maxWait 放行防饿死（bypass 不占槽）', async () => {
  const slot = createSlot()
  const a = await slot.acquire('tts')
  const b = await slot.acquire('llm', { maxWaitMs: 120 })   // 120ms 超时
  assert.strictEqual(b.bypass, true, '超时放行标记 bypass')
  b.release()                                               // 旁路的 release 必须是安全的空操作
  assert.strictEqual(slot.status().holder, 'tts', '槽不被旁路者弄坏')
  a.release()
  const c = await slot.acquire('asr')
  assert.ok(c.ok, '槽仍正常可用')
  c.release()
})

test('0.53.1 小活让路：side 立即跑；llm 大活等 side 清空', async () => {
  const bus = createInferBus()
  let bigRan = false
  // side 慢活先跑起来
  const sideP = bus.runSide(async () => { await sleep(120); return 'side' })
  const bigP = bus.run('llm', async () => { bigRan = true; return 'big' }, { maxWaitMs: 5000 })
  await sleep(40)
  assert.ok(!bigRan, 'side 未清空前 big 不开跑')
  const r = await Promise.all([sideP, bigP])
  assert.deepStrictEqual(r, ['side', 'big'])
  // 反向：big 在跑，side 照样立即执行（不被大活阻塞）
  const big2 = bus.run('llm', async () => { await sleep(100); return 'b2' }, { maxWaitMs: 5000 })
  await sleep(20)
  const t0 = Date.now()
  const s2 = await bus.runSide(async () => 's2')
  assert.ok(Date.now() - t0 < 60, 'side 不排队（立即跑）')
  assert.strictEqual(s2, 's2')
  assert.strictEqual(await big2, 'b2')
})

test('0.53.1 keep_alive 心跳：/api/generate 带 keep_alive 无 prompt；连续失败自动停', async () => {
  const bus = createInferBus()
  const calls = []
  let failMode = false
  bus._setFetch(async (url, opts) => {
    const body = JSON.parse(opts.body)
    calls.push({ url, body })
    if (failMode) throw new Error('ECONNREFUSED')
    return { ok: true, status: 200 }
  })
  bus.setLocal('http://127.0.0.1:11434/v1', 'qwen3:8b')
  await bus._heartbeatOnce()
  assert.strictEqual(calls.length, 1, '心跳打了一次')
  assert.ok(calls[0].url.endsWith('/api/generate'), '打的是 Ollama 原生口: ' + calls[0].url)
  assert.strictEqual(calls[0].body.model, 'qwen3:8b')
  assert.ok(calls[0].body.keep_alive, '带 keep_alive')
  assert.strictEqual(calls[0].body.prompt, undefined, '无 prompt（只驻留不生成）')
  assert.ok(bus.status().keepAlive, '心跳定时器在')
  // 连续 2 次失败 → 自动停
  failMode = true
  await bus._heartbeatOnce()
  await bus._heartbeatOnce()
  assert.strictEqual(bus.status().keepAlive, false, '连续失败自动停')
  // 非 Ollama 端点不发起
  const bus2 = createInferBus()
  let n = 0
  bus2._setFetch(async () => { n++; return { ok: true } })
  bus2.setLocal('https://api.example.com/v1', 'x')
  await bus2._heartbeatOnce()
  assert.strictEqual(n, 0, '非 :11434 端点不心跳')
})

test('0.54 游戏模式显存卸载：进=心跳停+sweep 全卸（keep_alive:0）；退=心跳复+重驻留；幂等', async () => {
  const bus = createInferBus()
  const calls = []
  bus._setFetch(async (url, opts) => {
    const u = String(url)
    // 0.54.3：进游戏改走 sweepMemory（先查 /api/ps 再逐个卸载）
    if (u.endsWith('/api/ps')) {
      return { ok: true, status: 200, json: async () => ({ models: [
        { name: 'qwen3:27b', size_vram: 6 * 1073741824 },
        { name: 'qwen3.5:4b', size_vram: 3 * 1073741824 }
      ] }) }
    }
    calls.push({ url: u, body: opts.body ? JSON.parse(opts.body) : null })
    return { ok: true, status: 200, json: async () => ({}) }
  })
  bus.setLocal('http://127.0.0.1:11434/v1', 'qwen3:27b')
  await bus._heartbeatOnce()
  assert.ok(bus.status().keepAlive, '心跳在跑（模型驻留中）')
  const before = calls.length
  // 进游戏：心跳停 + sweep 全卸（27b 与 4b 都让位）
  const r1 = await bus.setGameMode(true)
  assert.strictEqual(r1.gameMode, true)
  assert.strictEqual(bus.status().keepAlive, false, '进游戏心跳停（否则 4min 后又被驻留回来）')
  const unloads = calls.slice(before).filter((c) => c.url.endsWith('/api/generate'))
  assert.ok(unloads.length >= 2, '27b 和 4b 都收到卸载请求')
  assert.ok(unloads.every((c) => c.body.keep_alive === 0), 'keep_alive=0（卸载，不是驻留）')
  // 幂等：重复进入不再发请求
  const n1 = calls.length
  await bus.setGameMode(true)
  assert.strictEqual(calls.length, n1, '重复进入幂等')
  // 退游戏（0.73.1 有意改版）：立即不恢复心跳（10 分钟内不回场才延迟重驻留，防游戏期显存抖动）；
  // 期间重复退=幂等不重复安排
  const n2 = calls.length
  const r2 = await bus.setGameMode(false)
  assert.strictEqual(r2.gameMode, false)
  assert.strictEqual(bus.status().keepAlive, false, '退游戏心跳不立即恢复（0.73.1 延迟重驻留）')
  await bus.setGameMode(false)
  assert.strictEqual(calls.length, n2, '重复退出幂等（不发请求）')
  bus._reset()
  // 0.73.1 延迟常量在源码里=10 分钟（防抖设计锚点）
  const busSrc = fs.readFileSync(path.join(__dirname, '../src/main/companion/inferBus.js'), 'utf8')
  assert.match(busSrc, /GAME_EXIT_RESIDENT_MS = 10 \* 60 \* 1000/, '退游戏重驻留延迟=10 分钟')
})

test('0.54 游戏模式静态护栏：gameMode 进/出口接 inferBus.setGameMode', () => {
  const gm = R('../src/main/gameMode.js')
  assert.ok(gm.includes('setGameMode(true)'), '进入游戏模式 → 显存卸载')
  assert.ok(gm.includes('setGameMode(false)'), '退出游戏模式 → 重新驻留')
  const ps = R('../src/main/companion/presenceState.js')
  assert.ok(ps.includes("require('../gameMode')"), '三态汇聚拉游戏信号')
})

test('0.53.1 接线静态护栏：llm 三处/TTS/ASR/localLlm 推送', () => {
  const llm = R('../src/main/companion/llm.js')
  assert.ok(llm.includes("require('./inferBus')"), 'llm.js 引仲裁器')
  assert.ok(llm.includes('runSide('), 'chatOnce 本地小活走 runSide')
  assert.ok((llm.match(/inferBus\.run\('llm'/g) || []).length >= 2, 'chatStreamAuto/chatStream 本地大活进槽')

  const idx = R('../src/main/companion/index.js')
  // 0.53.4 修正：总线只有 run()/runSide()，acquire 是槽内部方法——0.53.1 的护栏
  // 曾断言 `acquire('tts')` 这个错误写法（真机每段合成即抛），现锁死正确接线
  assert.ok(idx.includes("inferBus').singleton.run('tts'"), 'synthesizeOne 走 bus.run tts 槽')

  const asr = R('../src/main/bili/asr-service.js')
  assert.ok(asr.includes("run(\n    'asr'") || asr.includes("singleton.run('asr'") || /run\(\s*'asr'/.test(asr), 'ASR transcribe 走 bus.run asr 槽')

  // 全仓禁误用：除 inferBus.js 自身（槽实现），任何文件不许调 .acquire(
  const fs = require('fs')
  const path = require('path')
  const roots = ['../src/main']
  const bad = []
  ;(function walk (d) {
    for (const f of fs.readdirSync(d)) {
      const p = path.join(d, f)
      if (fs.statSync(p).isDirectory()) walk(p)
      else if (f.endsWith('.js') && !p.replace(/\\/g, '/').endsWith('companion/inferBus.js')) {
        if (/\.acquire\s*\(/.test(fs.readFileSync(p, 'utf8'))) bad.push(p)
      }
    }
  })(path.join(__dirname, roots[0]))
  assert.deepStrictEqual(bad, [], '总线上不存在 acquire：' + bad.join(', '))

  const lll = R('../src/main/companion/localLlm.js')
  assert.ok(lll.includes('inferBus.setLocal'), 'localLlm 推送 url/model 给心跳')

  const bus = R('../src/main/companion/inferBus.js')
  assert.ok(bus.includes('AIRI'), '保留 AIRI 出处注释（MIT）')
  for (const k of ['tts', 'asr', 'llm']) assert.ok(PRIORITY[k] !== undefined, '优先级表含 ' + k)
})

test('0.54.2 游戏探针闸：在玩游戏时心跳不驻留（不触发模型加载）、gameHold 可查', async () => {
  const bus = createInferBus()
  const calls = []
  // 0.78.3 只数「驻留 ping」（keep_alive !== 0）：判真翻转时的 sweep 卸载（keep_alive:0）
  // 是合法调用，不算驻留
  bus._setFetch(async (url, opts) => {
    const body = JSON.parse((opts && opts.body) || '{}')
    if (!(url || '').includes('/api/generate')) return { ok: true, json: async () => ({}) }
    if (body.keep_alive !== 0) calls.push(body)
    return { ok: true, json: async () => ({}) }
  })
  bus.setLocal('http://127.0.0.1:11434/v1', 'qwen3.8:27b')

  // 不在游戏：心跳正常发驻留
  bus.setGameProbe(() => false)
  await bus._heartbeatOnce()
  assert.strictEqual(calls.length, 1, '非游戏期心跳照常')

  // 在游戏：心跳直接跳过（不发请求，也不算失败）
  bus.setGameProbe(() => true)
  assert.strictEqual(bus.gameHold(), true, 'gameHold 反映探针')
  await bus._heartbeatOnce()
  await bus._heartbeatOnce()
  assert.strictEqual(calls.length, 1, '游戏期心跳被闸住（驻留 ping = 强制加载 = 抢显存）')

  // 探针抛错 = 不在游戏（拿不到证据不瞎闸）
  bus.setGameProbe(() => { throw new Error('x') })
  assert.strictEqual(bus.gameHold(), false, '探针抛错当不在游戏')
  await bus._heartbeatOnce()
  assert.strictEqual(calls.length, 2, '探针坏掉不闸心跳')

  // 未注入探针 = 不闸
  bus.setGameProbe(null)
  assert.strictEqual(bus.gameHold(), false)
  bus._reset()
})

test('0.54.2 接线静态护栏：探针注入/localLlm 冷加载闸/名单来源', () => {
  const idx = R('../src/main/companion/index.js')
  assert.ok(idx.includes('setGameProbe(isGameHeavyNow)'), 'index.js 把 isGameHeavy 注入 inferBus')
  assert.ok(idx.includes("require('../fullscreen')") && idx.includes('isFull()'), '探针用现成全屏探测')
  assert.ok(idx.includes('cards()'), '游戏名单含 launcher 卡片 exe')
  assert.ok(idx.includes('gameExeList'), '游戏名单支持配置 gameExeList')

  const llm = R('../src/main/companion/localLlm.js')
  assert.ok(llm.includes('gameHold()'), 'localLlm.pick 有游戏冷加载闸（游戏期本地模型不存在）')
})

test('0.54.3 定时内存清理：白名单外已加载模型全部卸载（游戏期白名单为空）', async () => {
  const bus = createInferBus()
  const posts = []
  bus._setFetch(async (url, opts) => {
    const u = String(url)
    if (u.endsWith('/api/ps')) {
      return { ok: true, json: async () => ({ models: [
        { name: 'qwen3.8:27b', size_vram: 6.6 * 1073741824 },
        { name: 'qwen3.5:4b', size_vram: 3.1 * 1073741824 },
        { name: 'nomic-embed', size_vram: 0.5 * 1073741824 }
      ] }) }
    }
    posts.push(JSON.parse(opts.body))
    return { ok: true, json: async () => ({}) }
  })
  bus.setLocal('http://127.0.0.1:11434/v1', 'qwen3.8:27b')

  // 非游戏期：只留主力 27b，其余卸载
  bus.setGameProbe(() => false)
  await bus._sweepMemory()
  const models = posts.map((p) => p.model)
  assert.ok(!models.includes('qwen3.8:27b'), '主力不卸')
  assert.ok(models.includes('qwen3.5:4b') && models.includes('nomic-embed'), '白名单外全卸')
  assert.ok(posts.every((p) => p.keep_alive === 0), '卸载走 keep_alive:0')

  // 游戏期：白名单为空，27b 也卸
  posts.length = 0
  bus.setGameProbe(() => true)
  await bus._sweepMemory()
  assert.ok(posts.some((p) => p.model === 'qwen3.8:27b'), '游戏期连主力也卸（显存全让位）')
  bus._reset()
})
