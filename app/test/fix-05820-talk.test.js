'use strict'
/**
 * 自动搭话合成一条线（0.58.2）。
 *
 * 主人原话（2026-11-12 12:07）：
 *   「之前有个自动搭话的功能的，那个也重做吧，需要调用本地模型去搭话，
 *     这样可以不设置每小时次数的，而且也能更随意一点」
 *
 * 设计：
 *   · 一条线 = chatter（她开口），看屏只负责「看见」（note 进记忆，嘴交出去）
 *   · 本地模型 → 开口几乎零成本 → 每小时预算 / 每日上限撤掉
 *     （配额原本防两件事：烧云 token、退化成准点播报；这两件都不成立了）
 *   · 只剩一条物理约束：别贴在一起说（rhythm.askFree 的最小间隔 90 秒）
 *   · 仍然闭嘴：她睡着 / 深夜 / 你在专注学习工作（主人选的两种场合，其余场合放开）
 *   · 更随意：追加「半句/语气词/接一句」的口吻段，排期改成 2.5~6.5 分钟重尾抖动
 *   · 本地模型不在线 → 退回云端 + 每小时配额（不会变成哑巴，也不会偷偷无限烧钱）
 */
const test = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const path = require('node:path')
const R = (p) => fs.readFileSync(path.resolve(__dirname, '..', p), 'utf8')

const rhythm = require('../src/main/companion/rhythm')
const chatter = require('../src/main/companion/chatter')
const { createWatch, DEFAULTS } = require('../src/main/companion/watch')

/* ---------------- rhythm.askFree ---------------- */

test('0.58.2 免预算：连说 12 次也不撞每小时/每日上限（配额撤掉）', () => {
  let t = new Date(2026, 10, 12, 15, 0, 0).getTime()
  const r = rhythm.createRhythm({ cfgGet: () => ({ proactivePerHour: 3 }), now: () => t, log: () => { } })
  for (let i = 0; i < 12; i++) {
    const g = r.askFree('talk')
    assert.equal(g.ok, true, '第 ' + (i + 1) + ' 次仍应放行（why=' + g.why + '）')
    r.note('talk')
    // 0.98.2 起说完即重尾抽样下一次（30s~1800s 各自抽定）：要「一定放行」就得
    // 越过抽样上限再问，固定 100s 会撞上抽到长静默的那次（语义如此，不是 bug）
    t += 1850 * 1000
  }
  // 对照：有配额的那条路早就撞死了
  const r2 = rhythm.createRhythm({ cfgGet: () => ({ proactivePerHour: 3 }), now: () => t, log: () => { } })
  let blocked = 0
  for (let i = 0; i < 12; i++) {
    if (!r2.ask('talk').ok) blocked++
    r2.note('talk')
  }
  assert.ok(blocked > 0, '老配额路径应当会挡（证明两条路真的不同）')
})

test('0.98.11 免预算绕过旧冷却，仍守作息与用户暂停', () => {
  let t = new Date(2026, 10, 12, 15, 0, 0).getTime()
  const r = rhythm.createRhythm({ cfgGet: () => ({}), now: () => t, log: () => { } })
  assert.equal(r.askFree('talk').ok, true)
  r.note('talk')
  t += 30 * 1000
  const g = r.askFree('talk')
  assert.equal(g.ok, true, '资格不由随机冷却否决')
  r.setPaused(true)
  assert.equal(r.askFree('talk').why, 'paused')
  // 睡着（凌晨 3 点）不开口
  const r2 = rhythm.createRhythm({ cfgGet: () => ({}), now: () => new Date(2026, 10, 12, 3, 10).getTime(), log: () => { } })
  assert.equal(r2.askFree('talk').why, 'asleep')
})

/* ---------------- chatter 免预算 ---------------- */

function mkChatter (over) {
  const said = []
  const calls = { local: 0, cloud: 0 }
  // 0.62.0 时钟定死在清醒时段：以前用真实时钟，深夜跑这套测试她按作息闭嘴必挂
  const c = chatter.createChatter({
    cfgGet: () => ({ apiBaseUrl: 'http://cloud', apiModel: 'cloud-model', chatterVoiceOn: false, ...(over.cfg || {}) }),
    log: () => { },
    state: () => ({ lastTalkAt: 0, quiet: 0 }),
    isBusy: () => false,
    now: () => new Date(2026, 10, 12, 15, 0, 0).getTime(),
    studyActive: () => !!over.studying,
    presence: () => over.presence || 'here',
    sharedBlock: () => '受控已保存的自己的草稿素材',
    recentVoices: () => '',
    displeasure: () => 0,
    gapScale: () => 1,
    rhythm: over.rhythm,
    say: async (t) => { said.push(t);return{displayed:true} },
    waitVoiceDone: async () => true,
    note: () => { },
    free: () => over.free !== false,
    chat: async () => {
      calls.local++
      return { content: '嗯…你那边忙完了没', toolResults: [] }
    },
    ...(over.deps || {})
  })
  return { c, said, calls }
}

test('0.58.2 免预算：本地模型在说，每日上限不再拦', async () => {
  let t = new Date(2026, 10, 12, 15, 0, 0).getTime()
  const r = rhythm.createRhythm({ cfgGet: () => ({ proactivePerHour: 1 }), now: () => t, log: () => { } })
  const { c, said, calls } = mkChatter({ rhythm: r })
  c.start()   // stopped 默认 true（真机由 start 打开）
  // 连跑 8 轮（远超 chatterDailyMax 默认 5）
  for (let i = 0; i < 8; i++) {
    await c._tick()
    t += 100 * 1000
  }
  c.stop()
  assert.ok(calls.local >= 6, '本地模型真的被调用：' + calls.local)
  assert.ok(said.length >= 6, '每日上限撤掉后她还能说：' + said.length)
  assert.equal(calls.cloud, 0, '免预算这条线不该走云端')
})

test('0.58.2 学习/睡着/离开时仍然闭嘴；全屏游戏可以说话', async () => {
  const mk = (over) => {
    let t = new Date(2026, 10, 12, 15, 0, 0).getTime()
    const r = rhythm.createRhythm({ cfgGet: () => ({}), now: () => t, log: () => { } })
    return mkChatter({ rhythm: r, ...over })
  }
  const a = mk({ studying: true })
  a.c.start(); await a.c._tick(); a.c.stop()
  assert.equal(a.said.length, 0, '专注学习时不说')

  const b = mk({ presence: 'away' })
  b.c.start(); await b.c._tick(); b.c.stop()
  assert.equal(b.said.length, 0, '他走了就别说给空房间')

  const g = mk({ presence: 'gaming' })
  g.c.start(); await g.c._tick(); g.c.stop()
  assert.ok(g.said.length > 0, '全屏游戏不在闭嘴名单里（主人只选了学习和睡着）')
})

/* ---------------- watch 只看见不开口 ---------------- */

function mkWatch (over) {
  const cfgStore = { ...DEFAULTS, apiBaseUrl: 'http://x', watchEnabled: true, watchCooldownMin: 0, watchIntervalSec: 60 }
  const seen = { says: [], observes: [] }
  const w = createWatch({
    cfgGet: () => cfgStore,
    cfgPatch: (p) => Object.assign(cfgStore, p),
    shoot: async () => ({ image: 'data:image/png;base64,xxx' }),
    chat: async () => ({ content: '{"interesting":true,"comment":"这道报错有点眼熟","mood":"平静","note":"他在改 main.js"}' }),
    getContext: () => ({ persona: '测试人设' }),
    say: async (t) => { seen.says.push(t) },
    isFullscreen: () => false,
    idleSec: () => 0,
    presence: () => 'here',
    observe: (t) => { seen.observes.push(t) },
    log: () => { },
    ...over
  })
  return { w, seen }
}

test('0.58.2 看屏合流后只记观察、不开口；mute 关掉时照旧能说', async () => {
  const muted = mkWatch({ mute: () => true })
  const r = await muted.w.tickOnce()
  assert.equal(r.skip, 'muted')
  assert.equal(muted.seen.says.length, 0, '合流后看屏不许自己开口')
  assert.ok(muted.seen.observes.includes('他在改 main.js'), '观察仍要进记忆')

  const open = mkWatch()
  const r2 = await open.w.tickOnce()
  assert.equal(r2.said, '这道报错有点眼熟')
  assert.equal(open.seen.says.length, 1)
})

/* ---------------- 静态：接线与口吻 ---------------- */

test('0.58.2 接线：本地专用调用、免预算开关、看屏 mute 都接在宿主上', () => {
  const idx = R('src/main/companion/index.js')
  assert.ok(idx.includes('function talkFreeNow'), '免预算成立条件')
  // 0.58.4 起 chatForTalk 改成多行（要带 reasoning_effort/max_tokens），只锁「本地参数直连」这件事
  assert.ok(/chatStreamImpl\(\{[\s\S]{0,400}?baseUrl: p\.baseUrl[\s\S]{0,200}?model: p\.model/.test(idx), '本地专用调用（不经云端兜底）')
  assert.ok(/free: \(\) => \{ try \{ return talkFreeNow\(\) \}/.test(idx), 'chatter 注入 free')
  assert.ok(/chat: \(a\) => chatForTalk\(a\)/.test(idx), 'chatter 注入本地调用')
  assert.ok(/mute: \(\) => \{ try \{ return talkFreeNow\(\) \}/.test(idx), 'watch 注入 mute')
  const ch = R('src/main/companion/chatter.js')
  assert.ok(ch.includes('FREE_BODY'), '随意口吻段')
  assert.ok(ch.includes("rhythm.askFree('talk')"), '免预算走 askFree')
  assert.ok(ch.includes('const dailyCapHit = !free && count >= dailyMaxOf'), '免预算时撤掉每日上限')
})
