'use strict'
/**
 * 0.56.5 · 她话少，是因为她只有一件事可说（主人 11-11 22:28「活人感还差多少」→「都试着做吧」）
 *
 * 11-11 一整晚的真机自语（18 分钟四条）：
 *   灯りはまだ、あっち向きのままだ。
 *   あと少しで、こっちの番か。
 *   ノートの区切り線、指でなぞるのはもう癖だな。
 *   画面の向こうで、数字をにらめっこしてる。
 * 四句同一个句式：**观察一个细节 + 一个抒情后缀**。她能描述世界，但没有一句是「我想要」。
 *
 * 根因不在复读闸（试过剔虚词，见 voicesim.js 注释——变体复读立刻漏），在**素材与动机**：
 * chatter 只注入了 act（屏幕前正在发生什么）和 mood（扫兴残余），needs 的三股压力
 * （好奇 / 想分享 / 无聊）一个都没接。她那 132 次「咽回去」不是被冤枉的，
 * 是同一件事真的只有一句能说。
 *
 * 这一版补的就是「她自己憋着的东西」，且明确不是任务清单。
 */
const test = require('node:test')
const assert = require('node:assert')
const path = require('node:path')

const R = (p) => path.resolve(__dirname, '..', p)

/** chatter 的 tick 有清醒时段闸（9~23 点外闭嘴），跑测试必须桩一个白天 */
const FIXED_MS = new Date('2026-11-11T15:00:00+08:00').getTime()
function freezeDaytimeClock () {
  const RealDate = global.Date
  class FrozenDate extends RealDate {
    constructor (...args) { args.length ? super(...args) : super(FIXED_MS) }
    static now () { return FIXED_MS }
  }
  global.Date = FrozenDate
  return () => { global.Date = RealDate }
}

/** 跑一轮 tick，把发给模型的 messages 抓出来 */
async function captureDecide (extra) {
  const llm = require(R('src/main/companion/llm'))
  const origA = llm.chatStreamAuto
  const origS = llm.chatStream
  const got = []
  const fake = async (opts) => { got.push(opts.messages); return { content: '[沉默]' } }
  llm.chatStreamAuto = fake
  llm.chatStream = fake
  const { createChatter } = require(R('src/main/companion/chatter'))
  const inst = createChatter(Object.assign({
    log: () => { },
    cfgGet: () => ({ apiBaseUrl: 'http://x', apiModel: 'm', chatterVoiceOn: false }),
    state: () => ({ quiet: 0 }),
    isBusy: () => false,
    say: async () => ({ estimateSeconds: 1 }),
    note: () => { },
    presence: () => 'here',
    // Keep a grounded decision material so these two cases isolate whether
    // the optional urge block is injected; an entirely empty scene should
    // correctly skip the provider before inspecting any prompt.
    topicMaterial: () => '受控的已有自身事项',
    displeasure: () => 0,
    recentVoices: () => '',
    studyActive: () => false
  }, extra || {}))
  const origST = global.setTimeout
  let tickFn = null
  global.setTimeout = (fn) => { if (!tickFn) tickFn = fn; return { unref: () => { } } }
  const unfreeze = freezeDaytimeClock()
  try {
    inst.start()
    assert.ok(tickFn, 'start 后应当挂了 tick 定时器')
    await tickFn()
  } finally {
    unfreeze()
    global.setTimeout = origST
    inst.stop()
    llm.chatStreamAuto = origA
    llm.chatStream = origS
  }
  return got
}

const sysText = (messages) => messages.filter((m) => m.role === 'system').map((m) => String(m.content)).join('\n')

// ── 一、urgeOf 本体 ──────────────────────────────────────────────

test('0.56.5 心境块：压力不够时是空串（平静不是错误状态，不硬安一个心情）', () => {
  const needs = require(R('src/main/companion/needs'))
  assert.equal(needs.urgeOf({ pressure: 0, dominant: 'boredom' }), '')
  assert.equal(needs.urgeOf({ pressure: 29, dominant: 'curiosity' }), '')
  assert.equal(needs.urgeOf(null), '')
  assert.equal(needs.urgeOf({}), '')
})

test('0.56.5 心境块：三股压力各说自己的话，且都不是「去做某事」的任务指令', () => {
  const needs = require(R('src/main/companion/needs'))
  const cur = needs.urgeOf({ pressure: 60, dominant: 'curiosity' })
  const sha = needs.urgeOf({ pressure: 60, dominant: 'share' })
  const bor = needs.urgeOf({ pressure: 60, dominant: 'boredom' })
  assert.ok(cur.includes('没弄明白'), '好奇：有件没懂的事挂着')
  assert.ok(sha.includes('没出去'), '想分享：话攒着没出口')
  assert.ok(bor.includes('闲着'), '无聊：闲得想找点事')
  // goalBlockOf 是给自主活动的行动指令（「去查去看」），注进自言自语她会开始汇报行程
  for (const t of [cur, sha, bor]) {
    assert.ok(!/去查|去看|去做|认真去做|多留意/.test(t), '不能出现行动指令：' + t)
  }
})

test('0.56.5 心境块：无聊那股不能写成「留意细节」——那正是要治的旁白体', () => {
  const needs = require(R('src/main/companion/needs'))
  // 无聊是涨得最快、占比最高的一股（10/小时，匀速涨）。写成观察导向等于每天强化旁白体一遍。
  const bor = needs.urgeOf({ pressure: 55, dominant: 'boredom' })
  assert.ok(!/留意|小地方|细节|注意到/.test(bor), '无聊不能说「你开始留意些小地方」：' + bor)
})

test('0.56.5 心境块：压力大时加一句强度，压力中等时不加', () => {
  const needs = require(R('src/main/companion/needs'))
  assert.ok(needs.urgeOf({ pressure: 80, dominant: 'curiosity' }).includes('藏不太住'))
  assert.ok(!needs.urgeOf({ pressure: 50, dominant: 'curiosity' }).includes('藏不太住'))
})

test('0.56.5 心境块：憋到顶不是「更想」，是「烦了想撂下」（真机 curiosity=100 的形态）', () => {
  const needs = require(R('src/main/companion/needs'))
  // 11-11 22:40 真机 needs-state：curiosity 100（顶格）、boredom 1.69。
  // 她整晚反复说的是同一件没解开的事——缺这一档，注进去的永远是「继续琢磨」，
  // 等于每天把同一件事再推一遍，然后被复读闸一句句拦掉。
  const full = needs.urgeOf({ pressure: 100, dominant: 'curiosity', curiosity: 100 })
  assert.ok(/烦|撂下/.test(full), '顶满要转成「烦 / 想撂下」：' + full)
  assert.ok(!/继续想|接着琢磨|再想清楚/.test(full), '顶满不能再催她继续琢磨同一件事')
  // 中段仍是「挂着、时不时想一下」
  const mid = needs.urgeOf({ pressure: 60, dominant: 'curiosity', curiosity: 60 })
  assert.ok(mid.includes('没弄明白'))
  assert.ok(!/撂下/.test(mid), '60 分不该说「想撂下」')
})

// ── 二、真的注进了提示词（不是只写了函数） ────────────────────────

test('0.56.5 接线：有劲儿时「心里那股劲」这段真的进了 messages', async () => {
  const msgs = await captureDecide({ urge: () => '你手上有件事一直没弄明白，脑子里时不时会转回来想一下。' })
  assert.ok(msgs.length, 'tick 应当调了一次模型')
  const sys = sysText(msgs[0])
  assert.ok(sys.includes('心里那股劲'), '缺了这段她就只剩观察，没有「我想要」')
  assert.ok(sys.includes('没弄明白'), '心境原文要带进去')
  assert.ok(sys.includes('不是让你去做事'), '要明说这不是任务，否则她会开始汇报行程')
})

test('0.56.5 接线：没劲儿时不注这段（不占预算、不装模作样）', async () => {
  const msgs = await captureDecide({ urge: () => '' })
  assert.ok(msgs.length)
  assert.ok(!sysText(msgs[0]).includes('心里那股劲'))
})

test('0.56.5 接线：index.js 把三股压力接给了 chatter（不是只吃 deflated）', () => {
  const fs = require('node:fs')
  const src = fs.readFileSync(R('src/main/companion/index.js'), 'utf8')
  assert.ok(/urge: \(\) => \{ try \{ return getNeeds\(\)\.urgeBlock\(\) \}/.test(src),
    'createChatter 必须传 urge，且走 needs 实例')
})

// ── 三、自语的内容清单不再只有「观察」 ──────────────────────────

test('0.56.5 内容清单：允许「想要 / 有点烦 / 在等什么」，并点明别写成旁白', () => {
  const { DECIDE_BODY } = require(R('src/main/companion/chatter'))
  assert.ok(DECIDE_BODY.includes('想要什么'), '要有从自己出发的内容')
  assert.ok(DECIDE_BODY.includes('旁白'), '要点明「观察 + 感慨」不是说话')
})

// ── 四、讲道理的腔调（2.6 万字手册的文体渗漏） ──────────────────

test('0.56.5 说话方式层：补了「有想法别讲成道理」这一节', () => {
  const sp = require(R('src/shared/speech'))
  const t = sp.buildSection({ lang: 'ja' })
  assert.ok(t.includes('别讲成道理'), '缺这一节，她一讲想法就变成上课')
  assert.ok(t.includes('说「我」不说「人」'), '要给她可操作的口型')
  assert.ok(!/首先|其次/.test(t.trim()) || t.includes('不用「首先'), '正例不列点，只在反例里点名这些词')
})

test('0.56.5 回归：说话方式层里不能出现硬字数指标（主人 11-11 20:54 驳回过的做法）', () => {
  const sp = require(R('src/shared/speech'))
  const t = sp.buildSection({ lang: 'zh' }) + sp.buildSection({ lang: 'ja' })
  // 0.56.3 写的是「1~2 句、15~60 字、80 字封顶」——拿字数当规约，该讲一件事时也被砍。
  // 这里锁死：不允许再出现「X~Y 字」「X 字封顶」「不超过 X 字」这类写法。
  assert.ok(!/\d+\s*[~～-]\s*\d+\s*字/.test(t), '不能再用字数区间约束：' + t.match(/\d+\s*[~～-]\s*\d+\s*字/))
  assert.ok(!/\d+\s*字封顶|不超过\s*\d+\s*字|封顶\s*\d+\s*字/.test(t), '不能再用字数上限约束')
})
