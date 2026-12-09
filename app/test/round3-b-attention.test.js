'use strict'
/**
 * 0.87.0（第三轮 主线 B）看得见的注意力
 *
 * B1 统一注意力：七类（倾听/表达/思考/操作/阅读/创作/休息）+ 统一优先级
 * B2 完整转移：短回应只抬眼（不让位），长对话可靠暂停，聊完续接
 * B3 动作以原因驱动：说话/读写时不加戏（acts 为空）
 * B4 小屏展示真实过程：标题与正文都来自真实执行（由 A 的 projectWrite 保证）
 */
const test = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const path = require('node:path')

const attention = require('../src/main/companion/attention')
const chatLife = require('../src/main/companion/chatLifecycle')
const chatWiring = require('../src/main/companion/chatWiring')
const activity = require('../src/main/companion/activity')
const stageRunner = require('../src/main/companion/stageRunner')
const replyForm = require('../src/main/companion/replyForm')

const T = 1_700_000_000_000

function stubStage () {
  return { start () { }, done () { }, scene () { }, fileView () { }, appendText () { }, thinking () { }, line () { } }
}

/* ---------------- B1 七类注意力与统一优先级 ---------------- */

test('B1｜七类状态各有判据；冲突时按统一优先级裁决', () => {
  const act = (kind) => ({ kind, status: 'running', progress: { text: '' } })
  assert.equal(attention.decide({ userSpeaking: true }).state, 'listening')
  assert.equal(attention.decide({ speaking: true, activity: act('write') }).state, 'speaking',
    '她在说话时不该被判成「在写」')
  assert.equal(attention.decide({ generating: true }).state, 'thinking')
  assert.equal(attention.decide({ activity: act('browse') }).state, 'tooling')
  assert.equal(attention.decide({ activity: act('files') }).state, 'reading')
  assert.equal(attention.decide({ activity: act('write') }).state, 'writing')
  assert.equal(attention.decide({ resting: true }).state, 'resting')
  assert.equal(attention.decide({}).state, 'idle')

  // 优先级：听 > 说 > 想 > 操作 > 读写 > 休息 > 空闲
  const r = attention.RANK
  assert.ok(r.listening > r.speaking && r.speaking > r.thinking && r.thinking > r.tooling)
  assert.ok(r.tooling > r.writing && r.writing > r.resting && r.resting > r.idle)
})

test('B1｜说话与读写时不加戏；点头只在「听」、沉思只在「想」', () => {
  assert.deepEqual(attention.ACTS.listening, ['nod'])
  assert.deepEqual(attention.ACTS.thinking, ['think'])
  assert.deepEqual(attention.ACTS.speaking, [], '说话时身体归语音与表情，不许再插一个动作')
  assert.deepEqual(attention.ACTS.writing, [])
  assert.deepEqual(attention.ACTS.reading, [])

  const sp = attention.decide({ speaking: true })
  assert.equal(attention.canAct(sp, { prevState: 'idle', now: T }).ok, false)
  assert.equal(attention.canAct(sp, { prevState: 'idle', now: T }).why, 'no-act')
})

test('B1｜描述能说出「在写哪一件、这一步是什么」，不再只有「在写字」', () => {
  const r = attention.decide({ activity: { kind: 'write', status: 'running' } })
  const line = attention.describe(r, {
    activity: {
      kind: 'write', status: 'running',
      subject: '围绕「雨天」写点自己想写的', step: '动笔写初稿',
      progress: { text: '《雨天》写了 27 字初稿' }, nextStep: '重读一遍'
    }
  })
  assert.ok(line.includes('雨天'), '带对象')
  assert.ok(line.includes('动笔写初稿'), '带阶段')
  assert.ok(line.includes('重读一遍') || line.includes('刚做到'), '带下一步或进展')
})

test('B1｜正在说：只在真出声且没播完时成立（纯字幕不算）', () => {
  const src = fs.readFileSync(path.join(__dirname, '../src/main/petBridge.js'), 'utf8')
  /* 0.88.1 R8-2：这段从单行改成多行块（多了一句 armVoiceTimer(seq) 兜底），
     语义不变：只有要出声的句子才记 lastSpeakSeq/lastSayAt。 */
  assert.ok(/if \(speech !== false\) \{\s*lastSpeakSeq = seq\s*lastSayAt = Date\.now\(\)/.test(src),
    '只有要出声的句子才算「正在说」')
  assert.ok(/90 \* 1000/.test(src), '回传丢失有兜底，不许永久卡在说话态')
  assert.ok(/speaking, isQuiet:/.test(src), 'speaking 已导出')
  const idx = fs.readFileSync(path.join(__dirname, '../src/main/companion/index.js'), 'utf8')
  assert.ok(/speaking = !!require\('\.\.\/petBridge'\)\.speaking\(\)/.test(idx), '注意力事实里带上了 speaking')
})

/* ---------------- B2 短回应 vs 长对话 ---------------- */

test('B2｜短回应不占忙碌、不挤掉正在进行的对话', () => {
  const life = chatLife.rebind({ now: () => T, log: () => { } })
  assert.equal(life.busy(), false)
  const briefId = life.begin('assistant', { brief: true })
  assert.equal(briefId, 0, '短回应不占轮次号')
  assert.equal(life.busy(), false, '一声「嗯」不该让她手上的活动停工')

  const longId = life.begin('assistant')
  assert.equal(life.busy(), true)
  // 长对话进行中再来一句短回应：不许把长轮挤成 stale
  const b2 = life.begin('assistant', { brief: true })
  assert.equal(b2, 0)
  assert.equal(life.current().id, longId, '长轮仍是当前轮')
  assert.equal(life.busy(), true)
  const ended = life.end(longId, 'done')
  assert.equal(ended.ok, true, '长轮仍能正常结束（没被短回应挤掉）')
  assert.equal(life.busy(), false)
})

test('B2｜接线：短回应只抬眼看（listening），结束不续接', () => {
  const life = chatLife.rebind({ now: () => T, log: () => { } })
  const pulses = []
  const resumes = []
  const w = chatWiring.create({
    life: chatLife,
    attentionPulse: (why) => pulses.push(why),
    attentionReset: () => { },
    resumeSoon: (why) => resumes.push(why),
    log: () => { }
  })
  const id = life.begin('assistant', { brief: true })
  life.end(id, 'done')
  assert.deepEqual(pulses, ['listening'], '短回应=抬眼，不是「在想」')
  assert.deepEqual(resumes, [], '没让位过就没有续接')

  const long = life.begin('assistant')
  life.end(long, 'done')
  assert.deepEqual(pulses, ['listening', 'generating'])
  assert.deepEqual(resumes, ['chat-done'], '长对话结束才把活动放回日程')
  w.detach()
})

test('B2｜真 stageRunner：一声「嗯」不停工；真的聊起来才暂停', async () => {
  function makeWorld (mode) {
    const ws = fs.mkdtempSync(path.join(require('os').tmpdir(), 'ryza-r3b-'))
    let n = 0
    let longId = 0
    let briefDone = false
    const runner = stageRunner.create({
      cfgGet: () => ({ stageOn: true, stageVoiceOn: false }),
      log: () => { },
      stage: stubStage(),
      llm: { chatStreamAuto: async () => ({ content: 'x' }), chatOnce: async () => '' },
      llmCfg: () => null,
      wsDir: () => ws,
      spaceDir: () => ws,
      tastes: () => [],
      sharedBlock: () => '',
      say: async () => null,
      waitVoiceDone: async () => true,
      wasInterrupted: () => false,
      now: () => T,
      // 在 snooze 的第 3 拍上制造真实用户行为（短回应 / 长对话）
      sleep: async () => {
        n++
        if (n === 3) {
          if (mode === 'brief') {
            const id = require('../src/main/companion/chatLifecycle').begin('assistant', { brief: true })
            require('../src/main/companion/chatLifecycle').end(id, 'done')
            briefDone = true
          } else if (mode === 'long') {
            longId = require('../src/main/companion/chatLifecycle').begin('assistant')
          }
        }
      },
      pickScene: () => 'daze',
      userBusy: () => require('../src/main/companion/chatLifecycle').busy(),
      roleId: () => 'A',
      activity,
      projects: () => null,
      spark: { claim: () => ({ ok: true }), release: () => { }, readGates: () => ({}) }
    })
    return { ws, runner, done: () => briefDone, longId: () => longId }
  }

  require('../src/main/companion/chatLifecycle').rebind({ now: () => T, log: () => { } })
  const b = makeWorld('brief')
  await b.runner.runSession()
  assert.equal(b.done(), true, '短回应确实发生了')
  let cur = activity.current(b.ws)
  assert.equal(cur.status, 'done', '短回应没打断她手上的事')

  require('../src/main/companion/chatLifecycle').rebind({ now: () => T, log: () => { } })
  const l = makeWorld('long')
  await l.runner.runSession()
  cur = activity.current(l.ws)
  assert.equal(cur.status, 'paused', '真的聊起来就该让位')
  assert.equal(cur.pauseWhy, 'user-talking')
  require('../src/main/companion/chatLifecycle').end(l.longId(), 'done')
})

/* ---------------- C1 回应形式（同一条链，放在这里一起验） ---------------- */

test('C1｜六种形式各有判据：求助优先生成结果，分享不转建议清单', () => {
  const f = (t) => replyForm.classify({ text: t })
  assert.equal(f('嗯').form, 'ack')
  assert.equal(f('哈哈哈哈').form, 'body')
  assert.equal(f('哦……').form, 'ack')
  assert.equal(f('帮我看看这段代码为什么报错').form, 'task', '明确求助即使不算长也走 task')
  assert.equal(f('今天被组长当众骂了，我有点撑不住').form, 'talk', '带情绪的长句先接内容')
  assert.equal(f('好累').form, 'brief')
  assert.equal(f('这个视频里那个转场怎么做的？').form, 'talk')
  assert.equal(f('今天路过一家很小的书店，老板在打瞌睡，猫趴在收银台上，我在里面站了十分钟').form, 'talk')
  assert.equal(f('').form, 'listen', '空输入不硬判成对话')
})

test('C1｜求助优先：情绪 + 明确要东西，判 task 而不是先安慰', () => {
  const r = replyForm.classify({ text: '我快崩了，帮我看看这段代码为什么报错' })
  assert.equal(r.form, 'task')
  assert.equal(r.why, 'asks-help')
})

test('C1｜指令只讲怎么回：短回应要短、分享不许转建议、求助先给结果', () => {
  assert.ok(/5~15 个字/.test(replyForm.hint('ack')))
  assert.ok(/不要给建议清单/.test(replyForm.hint('brief')))
  assert.ok(/别转成建议/.test(replyForm.hint('talk')))
  assert.ok(/先给能直接用的结果/.test(replyForm.hint('task')))
  assert.equal(replyForm.hint('unknown'), '')
})

test('C1｜接线：assistant 真的按形式注入并传 brief', () => {
  const src = fs.readFileSync(path.join(__dirname, '../src/main/assistant/index.js'), 'utf8')
  assert.ok(/replyFormInfo = rf\.classify\(\{ text: t, voice: isVoice \}\)/.test(src))
  assert.ok(/session\.pushNotice\('（' \+ h \+ '）'\)/.test(src))
  assert.ok(/chatLife\.begin\('assistant', \{ brief: !!replyFormInfo\.brief \}\)/.test(src))
  const qq = fs.readFileSync(path.join(__dirname, '../src/main/im/brain.js'), 'utf8')
  assert.ok(/chatLife\.begin\('qq', \{ brief: !!rfq\.brief \}\)/.test(qq), 'QQ 的短回应也不停工')
})

test('C1｜0.88.0 R6：对她的东西的批评/评价判 talk（不许轻应一声打发）', () => {
  /* 复现来源：R6 真实模型验收 S5——19 字的批评落在 brief 区间，拿到「短一点别展开」指令，她全盘认同不给理由 */
  assert.equal(replyForm.classify({ text: '我觉得你那篇太刻意了，灰写得像在抒情。' }).form, 'talk')
  assert.equal(replyForm.classify({ text: '你这个想法有点太乐观了' }).form, 'talk')
  assert.equal(replyForm.classify({ text: '我觉得你帮我看看这段代码' }).form, 'task', '求助优先于评价')
  /* 不是冲她来的「我觉得」不要误判 */
  assert.equal(replyForm.classify({ text: '我觉得今天有点冷' }).form, 'ack')
  assert.equal(replyForm.classify({ text: '我觉得你那篇稿子，写到哪了？' }).form, 'talk')
})
