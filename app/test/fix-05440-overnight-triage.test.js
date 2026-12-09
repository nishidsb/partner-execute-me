'use strict'
/**
 * 0.54.4 过夜事故三连修（主人 11-12 早报：一片白屏 / 早上好说两次 / QQ 窗口一晚上涨一堆）
 * 真机日志实锤三根因：
 *  ① companion 渲染进程两次 crashed（17:05/19:56）后窗口白板无恢复 → render-process-gone 自动 reload
 *  ② napcat-guard 每 10 分钟 spawn-stale 无限重拉（一晚 40+ QQ 控制台窗口）→ 封顶+冷却（动态用例在 napcat-guard.test.js）
 *  ③ nudge 欢迎回来与 watch back 双链各说一句问候（12:02:34 + 12:10:58）→ 问候互斥账本
 * 附带：fish TTS 系统代理挂掉（ERR_PROXY_CONNECTION_FAILED）全链没声 → 直连重试。
 * 本文件只做静态接线护栏（tts.js 依赖 electron 不能直接 require）。
 */
const assert = require('node:assert')
const test = require('node:test')
const path = require('node:path')

const R = (p) => require('fs').readFileSync(path.join(__dirname, p), 'utf8')

test('tts 直连重试：direct session 存在、speak 包装捕获 ERR_PROXY、_direct 防死循环', () => {
  const src = R('../src/main/companion/tts.js')
  assert.ok(src.includes("session.fromPartition('companion-tts-net-direct')"), '独立 direct session（不碰用户配置的代理模式）')
  assert.ok(src.includes('/ERR_PROXY/i'), 'speak 捕获代理类错误')
  assert.ok(src.includes("_direct: true"), '重试带 _direct 标记')
  assert.ok(src.includes("!opts._direct &&"), '直连再失败不二次重试（防死循环）')
  assert.ok(src.includes('opts._direct ? getTtsDirectSession() : getTtsSession()'), 'nfetch 按 _direct 换 session')
})

test('渲染层崩溃自动恢复：render-process-gone → reloadIgnoringCache，一小时 5 次封顶', () => {
  const src = R('../src/main/companion/index.js')
  assert.ok(src.includes("wc.on('render-process-gone'"), '崩溃事件有监听')
  assert.ok(src.includes('reloadIgnoringCache'), '崩了自动恢复')
  assert.ok(src.includes('crashReloads.filter((t) => now - t < 60 * 60 * 1000)'), '恢复次数按小时窗计数')
  assert.ok(src.includes('if (crashReloads.length >= 5)'), '超 5 次停用自动恢复（防崩循环刷屏）')
})

test('问候互斥接线：watch 收 recentWelcome/markWelcome 并在 back 让位，index 有共享账本', () => {
  const w = R('../src/main/companion/watch.js')
  assert.ok(w.includes('recentWelcome, markWelcome'), 'createWatch 收互斥钩子')
  assert.ok(w.includes("ev.kind === 'back' && greetedAt && now - greetedAt < 10 * 60 * 1000"), 'back 事件 10 分钟内让位')
  assert.ok(w.includes("markWelcome() } catch { }"), 'back 开口后记账')
  const idx = R('../src/main/companion/index.js')
  assert.ok(idx.includes('const GREET_EXCL_MS = 10 * 60 * 1000'), '账本常量')
  assert.ok(idx.includes('markWelcome: () => { welcomeGreetAt = Date.now() }'), 'nudge 侧注入记账钩子')
  assert.ok(idx.includes('welcomeGreetAt = Date.now()   // 0.54.4 问候互斥'), 'nudge 欢迎开口后也记账')
  // 0.83.0：让位判定收进 expression.decide（欢迎的判定只留一个地方）
  assert.ok(idx.includes('lastGreetAt: welcomeGreetAt'), '互斥账本交给统一裁决')
  const ex = R('../src/main/companion/expression.js')
  assert.ok(ex.includes("why: 'greet-exclusive'"), '让位规则在决策层，不在调用点又写一遍')
})

test('0.83.0 欢迎候选不补发：有效期 3 分钟，被闸挡掉就结算，迟到的问候不存在', () => {
  const idx = R('../src/main/companion/index.js')
  const ex = R('../src/main/companion/expression.js')
  // 0.54.5「只在翻边那一 tick 说、绝不补发」在 0.83.0 换成候选有效期：
  // 回来候选只有 3 分钟命，过期 sweep 后连候选都不在了，物理上补不出来。
  // 0.89.0 C2 在 KINDS 上加了 priority/maxPerDay 字段——断言放宽为「TTL 语义在，
  // 允许追加字段」，不放宽语义本身。
  assert.ok(/back: \{ label: '他回来了', intent: 'welcome', ttlMs: 3 \* 60e3[,}]/u.test(ex), '回来候选只有 3 分钟有效期')
  assert.ok(!idx.includes('welcomeRec.prevPresence'), '旧的翻边计时链已删除（双链之一）')
  assert.ok(idx.includes("kinds: ['back']"), '欢迎只从候选池取，没有第二条计时链')
  assert.ok(idx.includes('const drop = (why) =>'), '被挡即走统一结算')
  assert.ok(idx.includes("status: 'dropped', why, by: 'desktop'"), '挡掉就 drop，下一 tick 不会补发')
  assert.ok(idx.includes('[nudge] 回来候选不开口'), '挡掉留痕（排查时别误判成「没实现」）')
})

test('localLlm 上限透传：configure 接 maxAutoB，index 配置行带 localLlmMaxB', () => {
  const src = R('../src/main/companion/localLlm.js')
  assert.ok(src.includes('AUTO_MAX_B_DEFAULT = 9'), '默认 9b 上限')
  assert.ok(src.includes('maxAutoB: Number(c && c.maxAutoB) > 0 ? Number(c.maxAutoB) : AUTO_MAX_B_DEFAULT'), '配置可覆盖')
  assert.ok(src.includes('function autoPool (models)'), '上限池函数在')
  const idx = R('../src/main/companion/index.js')
  assert.ok(idx.includes('maxAutoB: c.localLlmMaxB'), 'cfg → configure 透传')
})

test('0.54.6 napcat 清场接线：重拉前杀旧实例（官方 --enable-logging 判别法），计数一次写对', () => {
  const src = R('../src/main/im/napcat-guard.js')
  assert.ok(src.includes("taskkill /F /IM NapCatWinBootMain.exe"), 'bootmain 全清')
  assert.ok(src.includes('--enable-logging'), 'QQ 判别用官方 logging 标记（主人自己的 QQ 不误杀）')
  assert.ok(src.includes('Get-CimInstance Win32_Process'), '0.54.7 用 PS 查进程（本机 wmic 已被移除，wmic 分支永远静默失败）')
  assert.ok(!src.includes("'wmic "), '不再依赖 wmic')
  assert.ok(src.includes('const cleaned = killStaleInstances()'), 'spawn 前先清场')
  assert.ok(src.includes('(Number(state.staleRetries) || 0) + 1 : 0'), '计数只在落笔时算一次（+1 不再被旧值覆盖）')
  assert.ok(src.includes('function killStaleInstances'), '清场函数在')
})
