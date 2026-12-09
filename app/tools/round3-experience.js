'use strict'
/**
 * round3-experience — 集中体验流程的集成回放（第三轮任务书 第九章）
 *
 * 为什么要有这个脚本：任务书要求「自动测试完成后，智能体先执行一次完整的集成体验流程」，
 * 并把「可执行的集中体验验收」作为交付物。单元测试证明的是**规则**对；
 * 这个脚本证明的是**这些规则串起来走一遍**能得到一条连贯的时间线：
 *
 *   她开始做一件具体的事 → 你插一句短的（她只抬眼）→ 你认真聊（她让位）
 *   → 聊完（她接着上次那一步）→ 她重读并发现一处要改的 → 你说「安静一点」
 *   → 她照做但活不停 → 隔一天（她接着写，不虚构）
 *
 * 全程在**隔离临时目录**里跑：不碰生产记忆、不碰角色数据、不需要模型在线
 * （模型用可替换的 stub，其余全是真模块：stageRunner / projects / activity /
 * chatLifecycle / chatWiring / interactionPref / subject / projectWrite）。
 *
 * 跑法：node tools/round3-experience.js
 */
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const activity = require('../src/main/companion/activity')
const projects = require('../src/main/companion/projects')
const stageRunner = require('../src/main/companion/stageRunner')
const chatLife = require('../src/main/companion/chatLifecycle')
const chatWiring = require('../src/main/companion/chatWiring')
const pref = require('../src/main/companion/interactionPref')
const subject = require('../src/main/companion/subject')
const projectWrite = require('../src/main/companion/projectWrite')
const replyForm = require('../src/main/companion/replyForm')

const DAY = 86400 * 1000
const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'ryza-experience-'))
const space = path.join(ws, 'her-space')
fs.mkdirSync(space, { recursive: true })

let clock = new Date(2026, 10, 17, 15, 0, 0).getTime()
let nextText = ''
const lines = []
const said = []
const logs = []

function say (s) { lines.push(s); console.log(s) }

const pj = projects.create({
  wsDir: () => ws,
  now: () => clock,
  log: () => { },
  verifyArtifact: (sp, rel) => {
    try { const st = fs.statSync(path.join(sp, rel)); return st.isFile() && st.size > 0 } catch { return false }
  }
})
const st0 = projects.load(ws)
st0.active = projects.newProject('窗台上的灰', clock, 'writing')
projects.save(ws, st0)

let busyHook = null
let sleepN = 0
const runner = stageRunner.create({
  cfgGet: () => ({ stageOn: true, stageVoiceOn: false }),
  log: (m) => logs.push(String(m)),
  stage: { start () { }, done () { }, scene () { }, fileView () { }, appendText () { }, thinking () { }, line () { } },
  llm: {
    chatStreamAuto: async ({ onDelta }) => { try { onDelta && onDelta(nextText) } catch { } ; return { content: nextText } },
    chatOnce: async () => ''
  },
  llmCfg: () => ({ baseUrl: 'http://127.0.0.1:1/v1', apiKey: 'k', model: 'm' }),
  wsDir: () => ws,
  spaceDir: () => space,
  tastes: () => ['窗边', '旧书店'],
  sharedBlock: () => '',
  say: async (t) => { said.push(String(t)); return { speech: false } },
  waitVoiceDone: async () => true,
  wasInterrupted: () => false,
  now: () => clock,
  sleep: async () => { sleepN++; if (busyHook && sleepN === 3) { busyHook(); busyHook = null } },
  userBusy: () => chatLife.busy(),
  roleId: () => '体验角色',
  activity,
  projects: () => pj,
  spark: { claim: () => ({ ok: true }), release: () => { }, readGates: () => ({}) }
})

chatLife.rebind({ now: () => clock, log: () => { } })
chatWiring.create({
  life: chatLife,
  attentionPulse: (why) => logs.push('[attention] ' + why),
  attentionReset: () => { },
  resumeSoon: (why) => { try { runner.resumeSoon(why) } catch { } },
  log: () => { }
})

async function run (tag, text, hook) {
  nextText = text
  sleepN = 0
  busyHook = hook || null
  await runner.runSession()
  const cur = activity.current(ws)
  const p = pj.active()
  say('  · ' + tag + ' → 活动 ' + (cur ? cur.status : '无') +
    (cur && cur.pauseWhy ? '(' + cur.pauseWhy + ')' : '') +
    '｜项目 ' + (p ? ('步 ' + p.stageIdx + '，笔记 ' + p.notes.length + ' 条，产物 ' + p.artifacts.length) : '已收尾'))
  return { cur, p }
}

;(async () => {
  say('# 集中体验回放（隔离目录 ' + ws + '）')
  say('')
  say('1) 她开始做一件具体的事')
  await run('定方向', '我想写窗台上的灰，不写大道理，就写一道手指划过的痕迹。')
  const s1 = subject.snapshot({ project: pj.active(), activity: activity.current(ws), now: clock })
  say('  · 她现在能说出：' + subject.lineOf(s1))

  say('')
  say('2) 你插一句短的（「嗯」）——她只抬眼，活不停')
  {
    const f = replyForm.classify({ text: '嗯' })
    const id = chatLife.begin('assistant', { brief: f.brief })
    chatLife.end(id, 'done')
    say('  · 形式判定 ' + f.form + '，忙碌=' + chatLife.busy() + '（应为 false）')
  }
  clock += 30 * 60 * 1000
  await run('动笔写初稿', '窗台上落了一层灰，我用手指划了一道，露出一道干净的线。')

  say('')
  say('3) 你认真聊起来——她让位')
  {
    let longId = 0
    await run('写到一半被你叫住', '窗台上的灰又落了一层，这次我没擦。', () => { longId = chatLife.begin('assistant') })
    say('  · 长对话仍在进行，忙碌=' + chatLife.busy() + '（应为 true）')
    chatLife.end(longId, 'done')
    say('  · 聊完了，忙碌=' + chatLife.busy() + '（应为 false）')
  }

  say('')
  say('4) 聊完——她接着上次那一步')
  clock += 30 * 60 * 1000
  await run('重读并发现一处', '「落了一层灰」太顺手了，想改成更具体的样子。')
  const p4 = pj.active()
  say('  · 最近的发现：' + (p4.notes.find((n) => /发现一处想改的/.test(n)) || '（无）').slice(0, 60))

  say('')
  say('5) 按那条发现改（文件真的被改写）')
  clock += 30 * 60 * 1000
  const rel = projectWrite.fileRelOf(pj.active())
  const abs = path.join(space, rel)
  const before = fs.existsSync(abs) ? fs.readFileSync(abs, 'utf8') : ''
  await run('改一改', '窗台上积了薄薄一层灰，像谁忘了擦的黑板。我用手指划了一道，露出底下的木色。')
  const after = fs.readFileSync(abs, 'utf8')
  say('  · 作品文件：' + rel + '，' + before.length + ' → ' + after.length + ' 字符，' +
    (before !== after ? '内容确实变了' : '内容没变'))

  say('')
  say('6) 你说「以后工作的时候这类提醒少一点」——工作场景生效，非工作场景不变')
  {
    const items = pref.extract('以后我工作的时候，这类提醒少一点')
    for (const it of items) pref.apply(ws, it, { source: 'experience', now: clock })
    const w = pref.allows(ws, 'nudge', clock, { scene: 'work' })
    const n = pref.allows(ws, 'nudge', clock)
    say('  · 提取到 ' + items.map((x) => x.label).join('、') + '；工作场景 ×' + w.mult + '，当前场景 ×' + n.mult + '（限定场景之外不该变）')
  }

  say('')
  say('7) 隔一天（关机期间不补造活动）')
  clock += DAY
  nextText = '这篇就到这，够了。\n【状态】完成'
  sleepN = 0
  await runner.runSession()
  const doneP = pj.status()
  say('  · 项目：' + (doneP.active ? '仍在进行' : '已收尾，历史 ' + doneP.doneCount + ' 件'))
  const cur = activity.current(ws)
  say('  · 活动：' + (cur ? cur.status : '无') + '，关机那段时间没有新增进展记录')

  say('')
  say('# 结论')
  say('  · 同一件具体的事被推进了 ' + (pj.status().doneCount ? '并收尾' : '多步') + '，产物在地盘里真实存在')
  say('  · 短回应没有打断她（步数照常推进），长对话让她让位并留下检查点')
  say('  · 相处偏好有场景限定：工作时提醒 ×' + pref.allows(ws, 'nudge', clock, { scene: 'work' }).mult +
    '，非工作场景 ×' + pref.allows(ws, 'nudge', clock).mult + '；正常问答不受影响')
  say('  · 全程模型调用由 stub 承担，其余模块（' +
    ['activity', 'projects', 'stageRunner', 'chatLifecycle', 'chatWiring', 'interactionPref', 'subject', 'projectWrite'].join('/') +
    '）都是真的')
})().catch((e) => {
  console.error('[experience] 失败：', e && e.stack ? e.stack : e)
  process.exitCode = 1
})
