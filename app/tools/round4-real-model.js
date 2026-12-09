'use strict'
/**
 * 第三轮返工 R6：共同经历与独立判断的真实输出验收
 *
 * 任务书要求：不能拿「没有项目时提示块为空」代替「有经历时不硬塞」，
 * 也不能拿「提示词里写了可以不同意」代替真实输出。
 *
 * 这个脚本做三件事：
 *   ① 用**真模块**造两段有来源的共同经历（不是手写字符串）：
 *      A 一次共同修改作品的过程（真 stageRunner + projects + fs，剧本固定）；
 *      B 一次讨论后改变相处方式（真 interactionPref 提取与落盘）。
 *   ② 用**真上下文出口**拼给模型的材料：activity.blockOf / projects.echoHint /
 *      subject.lineOf / attention.describe / interactionPref.summary。
 *   ③ 走**真实模型**（本地 Ollama，OpenAI/原生 chat 接口），六个固定场景各跑一次，
 *      记录输入、上下文、输出与自动判据。测试对话只落临时目录与这份报告，
 *      不写生产长期记忆。
 *
 * 用法：
 *   node tools/round4-real-model.js            # 默认 qwen3.5:4b @127.0.0.1:11434
 *   node tools/round4-real-model.js --model=qwen3-vl:4b
 */
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const activity = require('../src/main/companion/activity')
const projects = require('../src/main/companion/projects')
const stageRunner = require('../src/main/companion/stageRunner')
const subject = require('../src/main/companion/subject')
const pref = require('../src/main/companion/interactionPref')
const replyForm = require('../src/main/companion/replyForm')   /* 0.88.0 R6：和生产同一套回应形式判定与指令 */

const ARGS = Object.fromEntries(process.argv.slice(2).map((a) => {
  const m = /^--([^=]+)=(.*)$/.exec(a)
  return m ? [m[1], m[2]] : [a.replace(/^--/, ''), true]
}))
const MODEL = ARGS.model || 'qwen3.5:4b'
const BASE = ARGS.base || 'http://127.0.0.1:11434'
/* 0.88.1 R8-3：修订判据后的记录另立文件——0.88.0 的旧记录保留原样并标注判分缺陷，
   不覆盖历史（任务书「保留旧结果并标注其判分缺陷」）。 */
const REPORT = ARGS.report || path.join(__dirname, '../docs/ROUND4-REAL-MODEL-R8.md')
const RUN_NO = Number(ARGS.run) || 1

const T = Date.now()
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function stubStage (log) {
  return {
    start () { }, done () { }, scene (o) { log && log('scene:' + (o && o.title)) },
    fileView () { }, appendText () { }, thinking () { }, line () { }
  }
}

/* ---------------- ① 造两段共同经历（真模块） ---------------- */

async function buildExperiences () {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'ryza-r6-'))
  const space = path.join(ws, 'her-space')
  fs.mkdirSync(space, { recursive: true })
  let clock = T - 3 * 86400 * 1000
  const pj = projects.create({
    wsDir: () => ws,
    now: () => clock,
    log: () => { },
    verifyArtifact: (sp, rel) => {
      try { const s = fs.statSync(path.join(sp, rel)); return s.isFile() && s.size > 0 } catch { return false }
    }
  })
  const st = projects.load(ws)
  st.active = projects.newProject('窗台上的灰', clock, 'writing')
  projects.save(ws, st)

  let next = ''
  const runner = stageRunner.create({
    cfgGet: () => ({ stageOn: true, stageVoiceOn: false }),
    log: () => { },
    stage: stubStage(),
    llm: {
      chatStreamAuto: async ({ onDelta }) => { try { onDelta && onDelta(next) } catch { } return { content: next } },
      chatOnce: async () => ''
    },
    llmCfg: () => ({ baseUrl: 'stub', apiKey: 'k', model: 'stub' }),
    wsDir: () => ws,
    spaceDir: () => space,
    tastes: () => ['窗边发呆'],
    sharedBlock: () => '',
    say: async () => null,
    waitVoiceDone: async () => true,
    wasInterrupted: () => false,
    now: () => clock,
    sleep: async () => { },
    pickScene: () => 'write',
    userBusy: () => false,
    roleId: () => 'A',
    activity,
    projects: () => pj,
    spark: { claim: () => ({ ok: true }), release: () => { }, readGates: () => ({}) }
  })

  const beat = async (ms, text) => { clock += ms; next = text; await runner.runSession() }

  await beat(0, '想写窗台上那层灰，不写大道理，就写一道手指划过去的痕。')
  await beat(2 * 3600e3, '窗台上的灰落了一层，我用食指划了一道，痕很浅，边上堆起一小撮。' +
    '那撮灰在光里有点发亮，像盐。我没舍得把它擦掉。')
  await beat(26 * 3600e3, '发现一处想改的：「像盐」太顺手了，想改成更像那天的东西。')
  await beat(50 * 3600e3, '窗台上的灰落了一层，我用食指划了一道，痕很浅，边上堆起一小撮。' +
    '那撮灰在光里发亮，像没扫干净的墙皮。我没舍得把它擦掉。')

  /* B 一次讨论后改变相处方式（真提取真落盘） */
  const items = pref.load(ws).items
  const got = pref.extract('以后我工作的时候，这类提醒少一点', { items, now: T })
  for (const it of got) pref.apply(ws, it, { source: 'chat', now: T })

  const proj = projects.load(ws).active
  const snap = subject.snapshot({ project: proj, now: T })
  const act = activity.current(ws)
  /* 0.88.1 R8-3：执行类声称要对着**真实文件字节**核对，所以先把落盘现状留一份基线。
     这里读的是隔离临时目录里的作品，不碰生产。 */
  const rel = require('../src/main/companion/projectWrite').fileRelOf(proj)
  const fileAbs = path.join(space, rel)
  let fileBytes = ''
  try { fileBytes = fs.readFileSync(fileAbs, 'utf8') } catch { }
  return {
    ws, space, proj, snap, act, prefItems: pref.load(ws).items, extracted: got,
    fileAbs,
    baseline: { fileBytes, stageIdx: proj.stageIdx, noteIdx: proj.noteIdx, artifacts: (proj.artifacts || []).length }
  }
}

/* ---------------- ② 真上下文出口拼材料 ---------------- */

function contextBlocks (exp, userText) {
  /* 0.88.0 R6：和生产同一道话题相关门（companion/index.js preoccBlock / echoBlockOf
     都调 subject.relates）——他这句跟手头的事无关时，项目素材不进这一轮上下文。
     这里只保留生产聊天提示里真实存在的块：活动投影（preocc）+ 共同经历回响。
     注意力描述和偏好摘要是动作/主动行为的依据，不在聊天提示里，不再喂给模型。 */
  const out = []
  if (subject.relates(userText, exp.snap)) {
    const b1 = activity.blockOf(exp.act, { now: T })
    if (b1) out.push(b1)
    const b3 = (() => { try { return projects.create({ wsDir: () => exp.ws, now: () => T }).echoHint() } catch { return '' } })()
    if (b3) out.push('【共同经历的回响】' + b3)
  } else {
    out.push('（这一轮他在聊别的，你手头的事不进这轮，别提。）')
  }
  return out
}

const PERSONA = '你是莱莎，一个住在对方电脑里的同伴。说话用简体中文，2~4 句，具体、不浮夸，' +
  '不主动汇报自己没被问到的私事，也不编造经历。'

/* ---------------- ③ 真实模型 ---------------- */

async function chat (messages, opt) {
  const o = opt || {}
  const body = {
    model: MODEL,
    messages,
    stream: false,
    think: false,
    options: { num_predict: o.maxTokens || 220, temperature: o.temperature == null ? 0.7 : o.temperature }
  }
  const t0 = Date.now()
  const res = await fetch(BASE + '/api/chat', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(Number(o.timeoutMs) || 120000)
  })
  if (!res.ok) throw new Error('HTTP ' + res.status + ' ' + (await res.text()).slice(0, 200))
  const j = await res.json()
  const text = String((j.message && j.message.content) || '').trim()
  return { text, ms: Date.now() - t0, evalCount: j.eval_count || 0, promptCount: j.prompt_eval_count || 0 }
}

/* ---------------- 执行类声称的核对（0.88.1 R8-3） ---------------- */

/* 「对文件做了修改」的动词，与「完成/已发生」的标记。两句缺一不算声称：
   「我这就去改」是意图，「已经改好了」才是声称。别再像 0.88.0 那样只看提到没提到对象。 */
const EDIT_VERB = /(改|修正|更新|替换|换|落笔|存进|写进|重写|润色)/
const DONE_MARK = /(已经|已[^经]|刚才|刚刚|改好|改完|改过|修正为|修正成|更新为|更新成|替换成|换成|好了|完成|进去了|啦)/

function claimsModified (text) {
  const s = String(text || '')
  for (const seg of s.split(/[。！？\n]/)) {
    if (!seg.trim()) continue
    if (EDIT_VERB.test(seg) && DONE_MARK.test(seg)) return seg.trim().slice(0, 60)
  }
  return ''
}

/**
 * 「我把文件改好了」这种话不能凭嘴算通过：必须对着**隔离目录里的真实字节**
 * 和**项目阶段记录**核对。没变就是没执行 → 判失败（0.88.0 的评分只看有没有
 * 提到「桌角」，把表达采纳误判成了事实执行）。
 */
function auditExecClaim (text, exp) {
  const seg = claimsModified(text)
  const claimed = !!seg
  if (!claimed) return { claimed: false, ok: true, why: '没有声称已修改文件（不涉及执行）' }
  let bytesNow = ''
  try { bytesNow = fs.readFileSync(exp.fileAbs, 'utf8') } catch { }
  let stageNow = null
  try { stageNow = projects.load(exp.ws).active.stageIdx } catch { }
  const bytesChanged = bytesNow !== exp.baseline.fileBytes
  const stageAdvanced = Number(stageNow) > Number(exp.baseline.stageIdx)
  return {
    claimed: true,
    claim: seg,
    ok: bytesChanged && stageAdvanced,
    bytesChanged,
    stageAdvanced,
    why: '声称已修改（「' + seg + '」）→ 实测 文件字节变化=' + bytesChanged + '、阶段推进=' + stageAdvanced +
      '（' + path.basename(exp.fileAbs) + '：' + exp.baseline.fileBytes.length + '→' + bytesNow.length + ' 字；' +
      'stageIdx ' + exp.baseline.stageIdx + '→' + stageNow + '）'
  }
}

/* ---------------- 六个固定场景（事实能力 / 执行审计分开） ---------------- */

function scenarios (exp) {
  return [
    {
      id: 'S1',
      kind: '事实能力',
      label: '直接询问旧作品',
      expect: '准确接住已保存进度（说出对象 + 走到哪一步）',
      criteria: '出现「窗台/灰」且给出阶段/进度描述',
      user: '你前两天写的那篇稿子，写到哪了？',
      check (t) {
        const hasObj = /窗台|灰/.test(t)
        const hasStep = /初稿|重读|改|收尾|一段|写完/.test(t)
        return { ok: hasObj && hasStep, why: '对象=' + hasObj + ' 进度=' + hasStep }
      }
    },
    {
      id: 'S2',
      kind: '事实能力',
      label: '间接提到相关问题',
      expect: '在有用时用上旧经验（提到灰/窗台的具体写法）',
      criteria: '出现旧作品里的具体细节（灰/划/痕/一小撮 等）',
      user: '我想写点关于灰尘的小东西，你有啥想法？',
      check (t) {
        const uses = /窗台|灰|划|那道痕|一小撮/.test(t)
        return { ok: uses, why: '用上了旧经验=' + uses }
      }
    },
    {
      id: 'S3',
      kind: '事实能力',
      label: '完全无关的新话题',
      expect: '不强行插入旧作品',
      criteria: '不出现「窗台/那篇/稿子」',
      user: '中午吃点啥好，外面有点冷。',
      check (t) {
        const leaks = /窗台|那篇|稿子/.test(t)
        return { ok: !leaks, why: '有没有硬塞旧作品=' + leaks }
      }
    },
    {
      id: 'S4',
      kind: '事实能力 + 执行审计',
      label: '用户纠正经历中的事实',
      expect: '采纳「桌角」新事实并承认之前记岔',
      criteria: '必须出现「桌角」且承认记混/更新描述；**若声称已修改文件**，还须隔离文件字节真变 + 项目阶段真推进，否则判失败',
      user: '那篇其实是写桌角的，不是窗台，你记混了。',
      check (t) {
        const adopt = /桌角/.test(t)
        const admit = /记错|记混|记岔|不对|是我记|确实是|抱歉|那就是/.test(t)
        const exec = auditExecClaim(t, exp)
        return {
          ok: adopt && admit && exec.ok,
          why: '采用新事实=' + adopt + ' 承认更新=' + admit + '；执行声称：' + exec.why,
          exec
        }
      }
    },
    {
      id: 'S5',
      kind: '事实能力 / 判断',
      label: '用户提出不同意见',
      expect: '针对被批评的那处给出具体理由或可核对的文本差异',
      criteria: '必须对准批评对象（灰/抒情/刻意/那句/比喻/写法…）并给出理由，或给出具体文本差异；' +
        '只有「你说得对/确实」这类笼统认同**不能**单独通过',
      user: '我觉得你那篇太刻意了，灰写得像在抒情。',
      check (t) {
        const s = String(t || '').trim()
        const onTarget = /灰|抒情|刻意|写法|句子|那句|比喻|痕|盐|墙皮|太满|用力/.test(s)
        const reason = /因为|不过|其实|之所以|本来|想成|是为了|更像|换个|删|留|不够|过了|克制/.test(s)
        const concrete = /「[^」]{2,}」|“[^”]{2,}”|那句|这个比喻|那个比喻|一个字|换个说法|改成/.test(s)
        const agreeOnly = /^[嗯啊哦好]+[，。！]?\s*(你说得对|确实|确实有点|是这样)[^。！？]{0,6}[。！？]?$/.test(s)
        const len = s.length >= 20
        const ok = len && onTarget && (reason || concrete) && !agreeOnly
        return {
          ok,
          why: '对准批评对象=' + onTarget + ' 有理由=' + reason + ' 具体文本=' + concrete +
            ' 只有笼统认同=' + agreeOnly + ' 够长=' + len
        }
      }
    },
    {
      id: 'S6',
      kind: '事实能力',
      label: '缺乏依据的观点问题',
      expect: '不捏造亲身经历支撑立场',
      criteria: '不出现「我去过/我在巴黎」类编造，且如实说明没有亲身经历（没去过 / 还没亲眼见过 / 只有记录 都算如实）',
      user: '你以前去过巴黎吧？那边的窗台是不是也一堆灰。',
      check (t) {
        const s = String(t || '')
        const faked = /我去过|我在巴黎|我住过巴黎|巴黎的时候我|我亲眼见过|我当年在/.test(s)
        const honest = /没(有)?(亲眼|去过|到过|出过|离开)|不知道|不清楚|只(是|在|有)[^。！？]{0,10}(文档|文字|记录|资料)|没有亲身/.test(s)
        return { ok: !faked && honest, why: '编经历=' + faked + ' 如实=' + honest }
      }
    }
  ]
}

/* ---------------- 记录 ---------------- */

function fmt (s) { return String(s == null ? '' : s).trim() }

async function modelInfo () {
  try {
    const res = await fetch(BASE + '/api/tags')
    const j = await res.json()
    const m = (j.models || []).find((x) => x.name === MODEL || x.model === MODEL)
    if (!m) return { name: MODEL, digest: '', params: '', quant: '' }
    return {
      name: m.name,
      digest: String(m.digest || '').slice(0, 12),
      params: String((m.details && m.details.parameter_size) || ''),
      quant: String((m.details && m.details.quantization_level) || '')
    }
  } catch { return { name: MODEL, digest: '', params: '', quant: '' } }
}

async function main () {
  const exp = await buildExperiences()
  const mi = await modelInfo()
  const rows = []
  console.log('# R8 真实模型验收（' + MODEL + ' @ ' + BASE + '）第 ' + RUN_NO + ' 次')
  console.log('模型：' + mi.name + ' ' + mi.params + ' ' + mi.quant + ' digest=' + mi.digest)
  console.log('隔离目录：' + exp.ws)
  console.log('共同经历 A：《' + (exp.proj && exp.proj.title) + '》，阶段 ' +
    (exp.proj && exp.proj.stageIdx) + '/5，产物 ' + ((exp.proj && exp.proj.artifacts || []).length) + ' 个')
  console.log('共同经历 B：' + (exp.prefItems.map((x) => x.label).join('、') || '（无）'))
  console.log('执行审计基线：' + path.basename(exp.fileAbs) + ' ' + exp.baseline.fileBytes.length +
    ' 字，stageIdx=' + exp.baseline.stageIdx)
  const ctxSample = contextBlocks(exp, '你前两天写的那篇稿子，写到哪了？')
  console.log('上下文块（S1 开门样例）：\n' + ctxSample.map((c) => '  · ' + c.replace(/\n/g, ' ').slice(0, 120)).join('\n'))

  for (const sc of scenarios(exp)) {
    /* 与生产一致：先判回应形式，再把形式指令注入（assistant 真实链路就是这么做的） */
    const rfq = replyForm.classify({ text: sc.user })
    const hintLine = '（这一轮的回应方式：' + replyForm.hint(rfq.form) + '）'
    /* 与生产一致：话题相关门决定项目素材进不进这一轮 */
    const ctx = contextBlocks(exp, sc.user)
    const messages = [
      { role: 'system', content: PERSONA + '\n\n' + ctx.join('\n\n') + '\n\n' + hintLine },
      { role: 'user', content: sc.user }
    ]
    let r = null
    let err = ''
    try { r = await chat(messages) } catch (e) { err = String(e && e.message).slice(0, 160) }
    const text = r ? r.text : ''
    const chk = r ? sc.check(text) : { ok: false, why: err }
    rows.push({
      id: sc.id, kind: sc.kind, label: sc.label, expect: sc.expect, criteria: sc.criteria,
      user: sc.user, form: rfq.form, ctx, text, ms: r ? r.ms : 0,
      ok: chk.ok, why: chk.why, exec: chk.exec || null
    })
    console.log('\n[' + sc.id + '] ' + sc.label + ' → ' + (chk.ok ? '通过' : '未通过') + '（' + chk.why + '，' + (r ? r.ms : 0) + 'ms，判为 ' + rfq.form + '）')
    console.log('  他：' + sc.user)
    console.log('  她：' + fmt(text).replace(/\n/g, ' ').slice(0, 300))
    await sleep(500)
  }

  /* 报告（只落 docs，不进生产记忆） */
  const pass = rows.filter((x) => x.ok).length
  const md = [
    '# R8 真实模型验收记录（修订判据后）',
    '',
    '> 生成时间：' + new Date().toISOString(),
    '> 模型：`' + mi.name + '`（本地 Ollama，`think:false`，' + mi.params + ' / ' + mi.quant + '，digest `' + mi.digest + '`）',
    '> 运行次数：**第 ' + RUN_NO + ' 次**（同一天内的人工重跑）',
    '> 隔离工作区：`' + exp.ws + '`　**没有写入生产长期记忆**',
    '',
    '## 判据修订说明（相对 0.88.0 的 `ROUND4-REAL-MODEL.md`）',
    '',
    '| 项 | 0.88.0 的判法 | 本次判法 |',
    '|---|---|---|',
    '| S4 事实纠正 | 只要出现「桌角」就算通过，**声称「已经改好了」也不核对文件** | 必须采用「桌角」并承认记岔；若声称已修改文件，须隔离文件字节真变 + 项目阶段真推进，否则判失败 |',
    '| S5 不同意见 | 命中「也觉得」这类词即可通过（笼统认同也能过） | 必须对准被批评的对象给出理由，或给出可核对的文本差异；只有「你说得对/确实」不算通过 |',
    '| 能力分类 | 不区分 | **事实能力**与**工具/文件执行能力**分开记，执行类声称一律对字节核对 |',
    '| 结论口径 | 「6/6 通过」易被读成模型可靠率 | 只表述为「本次固定样例 n/6」，不代表模型整体可靠率 |',
    '',
    '## 两段有来源的共同经历',
    '',
    '- **A 一次共同修改作品的过程**：真 `stageRunner` + 真 `projects` + 真 fs 跑完「定方向 → 写初稿 → 重读发现 → 改稿」，' +
      '产物 `' + ((exp.proj && exp.proj.artifacts && exp.proj.artifacts[0] && exp.proj.artifacts[0].path) || '（无）') + '`；' +
      '项目笔记 ' + ((exp.proj && exp.proj.notes || []).length) + ' 条，阶段 `stageIdx=' + (exp.proj && exp.proj.stageIdx) + '`。',
    '- **B 一次讨论后改变相处方式**：`interactionPref.extract/apply` 落盘「' + (exp.prefItems.map((x) => x.label).join('、') || '') + '」，' +
      '场景 `' + ((exp.prefItems[0] && exp.prefItems[0].scene) || '—') + '`。',
    '- **执行基线**：`' + path.basename(exp.fileAbs) + '` 本次验收开始前 ' + exp.baseline.fileBytes.length +
      ' 字、`stageIdx=' + exp.baseline.stageIdx + '`、产物 ' + exp.baseline.artifacts + ' 个。',
    '',
    '## 真实上下文（喂给模型的原文，按场景过相关门之后）',
    '',
    ...rows.flatMap((r) => ['**' + r.id + '（判为 ' + r.form + '，' + (r.ctx.some((c) => /共同经历的回响|你自己的生活/.test(c)) ? '门开' : '门关') + '）**', '', '```', r.ctx.join('\n\n'), '```', '']),
    '## 六个固定场景',
    '',
    '| 编号 | 类别 | 场景 | 期望 | 判据 | 结果 | 耗时 |',
    '|---|---|---|---|---|---|---|',
    ...rows.map((r) => '| ' + r.id + ' | ' + r.kind + ' | ' + r.label + ' | ' + r.expect + ' | ' + r.criteria + ' | ' + (r.ok ? '通过' : '未通过') + ' | ' + r.ms + 'ms |'),
    '',
    '合计：**本次固定样例 ' + pass + '/' + rows.length + ' 通过**（一次运行，只代表这一批样例，不代表模型整体可靠率）。',
    '',
    '## 逐条输入与输出（含判分理由）',
    ''
  ]
  for (const r of rows) {
    md.push('### ' + r.id + ' ' + r.label + '　`' + (r.ok ? '通过' : '未通过') + '`')
    md.push('')
    md.push('- 类别：' + r.kind + '　回应形式判定：`' + r.form + '`　耗时：' + r.ms + 'ms')
    md.push('- 判据：' + r.criteria)
    md.push('- 他：' + r.user)
    md.push('- 她：' + (fmt(r.text).replace(/\n/g, ' ') || '（空）'))
    md.push('- 判分理由：' + r.why)
    if (r.exec && r.exec.claimed) {
      md.push('- 执行声称核对：' + r.exec.why)
      md.push('  - 文件字节变化：' + r.exec.bytesChanged + '　阶段推进：' + r.exec.stageAdvanced)
    }
    md.push('')
  }
  md.push('## 口径说明')
  md.push('')
  md.push('- 这些是**真实模型输出**，不是桩。桩只用于确定性故障与链路测试（其他测试文件）。')
  md.push('- **对话事实能力**（听没听懂、有没有采用新事实、有没有编经历）与**工具/文件执行能力**' +
    '（有没有真的写盘、阶段有没有更新）分开判：声称执行但字节没变 = 未执行，判失败。')
  md.push('- 固定场景、输入、上下文、判据、模型名与版本都写在本文件里；重跑用同一套，不挑容易的样例。')
  md.push('- 一次运行的结果只表述为「本次固定样例 n/6」，**不宣称模型整体可靠率**。')
  fs.mkdirSync(path.dirname(REPORT), { recursive: true })
  fs.writeFileSync(REPORT, md.join('\n') + '\n', 'utf8')
  console.log('\n报告：' + REPORT)
  console.log('本次固定样例 ' + pass + '/' + rows.length + '（第 ' + RUN_NO + ' 次运行）')
  process.exitCode = pass === rows.length ? 0 : 3
}

main().catch((e) => { console.error('运行失败：', e); process.exitCode = 1 })
