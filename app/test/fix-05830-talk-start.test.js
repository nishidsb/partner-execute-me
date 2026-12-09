'use strict'
/**
 * 搭话线开机第一轮与挂死（0.58.3）。
 *
 * 真机现象（11-12 12:23 部署 0.58.2 后）：开机横幅写「云端 + 每小时配额」，
 * 之后五分钟整条线一句话都没有、日志也一片安静。两个根：
 *   ① 本地模型是异步探测的，start() 那一刻 localLlm.pick() 还空着 → 横幅按云端算，
 *      而首轮排期按云端配额排（可能几十分钟），免预算模式要等半小时才生效；
 *   ② decide() 里的模型调用没有硬超时，一次 hang 会把「排下一轮」也一起冻住
 *      （finally 里 schedule 走不到），整条线从此沉默且不留痕迹。
 *
 * 修：
 *   · 首轮固定最多 75 秒就醒一次，醒来按真实模式重排；
 *   · 模式翻转补一行「搭话模式切换 → …」，事后能对上账；
 *   · 决策加死线（默认 90 秒，测试可注入），超时当这轮没说、照常排下一轮。
 */
const test = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const path = require('node:path')
const R = (p) => fs.readFileSync(path.resolve(__dirname, '..', p), 'utf8')

const rhythm = require('../src/main/companion/rhythm')
const chatter = require('../src/main/companion/chatter')

function mk (over = {}) {
  const logs = []
  const said = []
  const c = chatter.createChatter({
    cfgGet: () => ({ apiBaseUrl: 'http://cloud', apiModel: 'cloud-model', chatterVoiceOn: false, ...(over.cfg || {}) }),
    log: (m) => { logs.push(String(m)) },
    state: () => ({ lastTalkAt: 0, quiet: 0 }),
    isBusy: () => false,
    now: () => new Date(2026, 10, 12, 15, 0, 0).getTime(), // 0.62.0 时钟定死：深夜跑测试不再按作息闭嘴
    studyActive: () => false,
    presence: () => 'here',
    sharedBlock: () => '受控已保存的自己的草稿素材',
    recentVoices: () => '',
    displeasure: () => 0,
    gapScale: () => 1,
    rhythm: over.rhythm,
    say: async (t) => { said.push(t); return { displayed: true } },
    waitVoiceDone: async () => true,
    note: () => { },
    free: over.free || (() => true),
    chat: over.chat || (async () => ({ content: '诶，你回来了', toolResults: [] })),
    ...(over.deps || {})
  })
  return { c, logs, said }
}

const mkRhythm = () => rhythm.createRhythm({ cfgGet: () => ({}), now: () => new Date(2026, 10, 12, 15, 0, 0).getTime(), log: () => { } })

test('0.58.3 首轮最多 75 秒就醒（不按云端配额睡几十分钟）', () => {
  const src = R('src/main/companion/chatter.js')
  assert.ok(/schedule\(Math\.min\(nextWait\(\), 75 \* 1000\)\)/.test(src), 'start() 首轮要夹 75 秒上限')
})

test('0.58.3 模式翻转补一行账：云端 → 本地', async () => {
  let free = false
  // 云端档位不配模型：decide() 会直接沉默（不去真的连网，测试才跑得快）
  const { c, logs, said } = mk({ rhythm: mkRhythm(), free: () => free, cfg: { apiBaseUrl: '', apiModel: '' } })
  c.start()
  assert.ok(logs.some((l) => l.includes('搭话模式：云端 + 每小时配额')), '开机按当时状态记账')
  await c._tick()          // 仍是云端
  assert.ok(!logs.some((l) => l.includes('搭话模式切换')), '没翻转不该刷屏')
  free = true              // 本地模型探到了
  await c._tick()
  assert.ok(logs.some((l) => l.includes('搭话模式切换 → 本地自由表达（无小时/每日配额')), '翻转要有痕迹且说明不继承旧配额')
  assert.ok(said.length > 0, '翻转后照常能说')
  c.stop()
})

test('0.58.3 模型不回来也不能把整条线冻住（死线兜底）', async () => {
  const { c, logs } = mk({
    rhythm: mkRhythm(),
    deps: {
      decideTimeoutMs: 40,
      chat: () => new Promise(() => { })   // 永不 settle，模拟 hang
    }
  })
  c.start()
  const t0 = Date.now()
  await c._tick()                          // 有死线才回得来
  const spent = Date.now() - t0
  assert.ok(spent < 3000, '应被死线拉回，实际等了 ' + spent + 'ms')
  assert.ok(logs.some((l) => l.includes('这轮作罢')), '超时要留一行，别静默')
  c.stop()
})

test('0.58.3 静态：死线默认 90 秒、可被测试注入', () => {
  const src = R('src/main/companion/chatter.js')
  assert.ok(/DECIDE_TIMEOUT_MS = Number\(deps\.decideTimeoutMs\) > 0 \? Number\(deps\.decideTimeoutMs\) : 90 \* 1000/.test(src))
  assert.ok(/withDeadline\(decide\(\), DECIDE_TIMEOUT_MS\)/.test(src), 'tick 里要真的套上死线')
})
