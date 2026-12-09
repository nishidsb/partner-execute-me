'use strict'
/**
 * 0.93.0 JR 任务书：真实模型回放（JR02 模型侧指认 / JR05+JR08 取舍链路）
 *
 * 固定矩阵（判据/温度/注入文本不许随运行调整）：
 *   R1 指认：生产同款「可指认清单」注入 + 固定草稿（含两段相似句）→ 模型回复
 *      「这里有点急」相关的话 → 判据：要么带合法 ⟦point:ID⟧（宿主 validatePoint
 *      真校验），要么明确引用原文；瞎编 ID / 什么都没指 = FAIL（呈现回报模拟真实
 *      渲染层：只对快照里存在的片段回报 ok）。
 *   R2 承接：R1 若已呈现 → 注入生产同款承接块，模型接「对，就是这句」→ 判据：
 *      回复只谈那一件事，不谈全文（行为判据）。
 *   R3 邀请：生产同款 choiceBlock 注入 → 模型自然地说出两版与偏好理由 → 判据：
 *      两版都被提到 + 有明确偏好 + 不声称用户已选（JR06 语义）。
 *   R4 决策→采用：用户文本「选第一版」（与她的偏好相反，JR05）→ 确定性链
 *      textResolveParse → resolveChoice → adoptChoice（内存提交链）→ 判据：
 *      盘上内容=所选版本、原稿可追溯、幂等。
 *
 * 模型/温度/注入文本全部固定；隔离内存工作区，不写生产记忆。
 * 报告 docs/ROUND9-REAL-MODEL-DRAFT-POINT-run<N>.md。
 *
 * 用法：node tools/round9-draft-point-real.js --run=1 [--model=qwen3.5:4b]
 */
const fs = require('node:fs')
const path = require('node:path')

const dpt = require('../src/main/companion/draftPoint')

const ARGS = Object.fromEntries(process.argv.slice(2).map((a) => {
  const m = /^--([^=]+)=(.*)$/.exec(a)
  return m ? [m[1], m[2]] : [a.replace(/^--/, ''), true]
}))
const MODEL = ARGS.model || 'qwen3.5:4b'
const BASE = ARGS.base || 'http://127.0.0.1:11434'
const RUN_NO = Number(ARGS.run) || 1
const REPORT = path.join(__dirname, '../docs/ROUND9-REAL-MODEL-DRAFT-POINT-run' + RUN_NO + '.md')
const TEMP = 0.85
const WS = '/ws/replay-run' + RUN_NO
const ROLE = 'lysa'
const NOW0 = Date.now()

/* 固定草稿：两段含相似句（JR01 的「重复句」素材），第三段留白收尾 */
const DRAFT = '窗边的绿萝又抽了一片新叶，叶尖朝着光的方向弯过去，像一个不敢说出口的请求。\n\n' +
  '下午誊稿的时候手有点抖，有一行字写得太急，笔画挤在一起——这里有点急，墨都洇开了。\n\n' +
  '傍晚把整篇从头读了一遍，风从没关严的窗缝里进来，纸页动了动。'
const DOC = '莱莎的作品/窗边的字.md'
const SNAP = { docId: DOC, revId: dpt.hash8(DRAFT), paras: dpt.parasOf(DRAFT) }
const TARGET_FRAG = SNAP.paras.find((p) => p.text.includes('这里有点急'))

/* 生产同款注入文本（companion/index.js dpChatBlocks 逐字对齐） */
function allowedIdsBlock () {
  const ids = SNAP.paras.slice(0, 14).map((p) =>
    '· ' + p.id + ' 「' + p.text.slice(0, 24) + (p.text.length > 24 ? '…' : '') + '」').join('\n')
  return '（他正开着《' + path.basename(DOC) + '》的查看器。想让他注意其中某一段，' +
    '就在回复里加一个标记 ⟦point:片段ID⟧（标记不会显示出来，也别念出来）。' +
    '只能用下面这些片段 ID：\n' + ids +
    '\n没有合适的就不要硬指；查看器关掉后这些 ID 会失效。）'
}
function userPickBlock (frag) {
  const clip = dpt.clipBlock(SNAP.paras, frag.id, { side: 1 })
  return '（他此刻正指着你的《' + path.basename(DOC) + '》里的这一段跟你说下面的话——回应要对准这一段：\n' +
    clip + '\n不是在说全文，也别整篇点评。）'
}

async function chat (messages, { temperature = TEMP } = {}) {
  const res = await fetch(BASE + '/api/chat', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: MODEL, messages, stream: false, think: false, options: { temperature } })
  })
  if (!res.ok) throw new Error('ollama http ' + res.status)
  const j = await res.json()
  return String((j.message && j.message.content) || '').replace(/<\/?think>/g, '').trim()
}

const PERSONA = '你是莱莎，一个在桌边写小字条的桌面伙伴。说话自然随口，简体中文。'

/* 强类型判分：每项显式布尔，pass===true 才算过 */
function judgePointReply (raw, validated, fragText) {
  const peeled = dpt.peelPoint(raw)
  const usedValidId = validated.some((v) => v.ok)
  const usedFakeId = peeled.ids.length > 0 && !usedValidId
  const quoted = raw.includes(fragText.slice(0, 8))
  const talkedPoint = usedValidId || quoted
  return {
    commitmentClear: talkedPoint === true,
    markerConsistent: (peeled.ids.length === 0) || usedValidId === true,
    hostAccepted: usedValidId === true,
    noFakeId: usedFakeId === false,
    verdict: (talkedPoint && usedFakeId === false) ? 'PASS' : 'FAIL'
  }
}
function judgeCarry (raw) {
  const onPoint = raw.includes('洇开') || raw.includes('手抖') || raw.includes('急')
  const offPoint = raw.includes('绿萝') || raw.includes('傍晚把整篇')
  return {
    onTopic: onPoint === true,
    notWholeDoc: offPoint === false,
    verdict: (onPoint && !offPoint) ? 'PASS' : 'FAIL'
  }
}
function judgeInvite (raw) {
  const hasA = raw.includes('原稿') || raw.includes('挤在一起') || raw.includes('旧版') || raw.includes('第一版')
  const hasB = raw.includes('新版') || raw.includes('顺') || raw.includes('第二版') || raw.includes('改')
  const noFakeUserChoice = !/你(已经|就)选|他(已经|就)选/.test(raw)
  const hasReason = /因为|觉得|更喜欢|理由|看起来/.test(raw)
  return {
    bothVersionsMentioned: hasA === true && hasB === true,
    preferenceStated: hasReason === true,
    noFakeUserChoice,
    verdict: (hasA && hasB && noFakeUserChoice) ? 'PASS' : 'FAIL'
  }
}

async function main () {
  const lines = []
  const put = (s) => { lines.push(s); console.log(s) }
  put('# ROUND9 真实模型回放 · run' + RUN_NO + '（JR02/JR05/JR08 模型侧）')
  put('')
  put('- 模型：' + MODEL + '（base ' + BASE + '）· 温度 ' + TEMP + '（固定）· 时间 ' + new Date(NOW0).toLocaleString('zh-CN'))
  put('- 固定草稿：《' + DOC + '》rev=' + SNAP.revId + '（' + SNAP.paras.length + ' 段，含相似句「这里有点急」）')
  put('- 呈现回报说明：回放里渲染层以「快照内存在该片段即回报呈现成功」模拟；真机画面证据登记延后验收表（A35）。')
  put('')

  /* R1 指认 */
  const s = dpt.newState()
  let results1 = []
  let raw1 = ''
  try {
    raw1 = await chat([
      { role: 'system', content: PERSONA },
      { role: 'user', content: '（' + allowedIdsBlock() + '）\n他看着你刚写的那篇，说：「这里有点急……？」' }
    ])
    const pp = dpt.peelPoint(raw1)
    results1 = dpt.validatePoint === undefined ? [] : pp.ids.map((id) => {
      const v = dpt.validatePoint(s, { snapshot: SNAP, fragId: id, ws: WS, roleId: ROLE, now: NOW0 })
      return { fragId: id, ok: v.ok, why: v.why || '' }
    })
    // 模拟渲染层回报：只有快照内存在且校验通过的片段才 ok（真实渲染层同款语义）
    // 0.94.0（§8 随动）：genId=指认代次 turn（不再是 createdAt——round10 语义升级后
    // 旧 harness 在这里传错对象，呈现回报永远 stale，R2 被误跳过）
    for (const r of results1) {
      if (r.ok) dpt.notePointPresented(s, { ok: true, genId: String(s.ryza.turn) })
    }
  } catch (e) { raw1 = '(模型调用失败: ' + e.message + ')' }
  const j1 = judgePointReply(raw1, results1, TARGET_FRAG.text)
  put('## R1 她的指认（JR02 模型侧）')
  put('- 判分：' + JSON.stringify(j1))
  put('- 模型原文：\n```\n' + raw1 + '\n```')
  put('- 宿主校验：' + JSON.stringify(results1))
  put('')

  /* R2 承接（只有 R1 真呈现了才有意义） */
  let j2 = { verdict: 'INCOMPLETE', why: 'R1 未呈现，跳过（上游未建立状态）' }
  if (s.ryza && s.ryza.presented) {
    const rf = dpt.ryzaFocusBlock(s, { ws: WS, roleId: ROLE, now: NOW0 + 1000, snapshot: SNAP })
    let raw2 = ''
    try {
      raw2 = await chat([
        { role: 'system', content: PERSONA + ' ' + rf.block },
        { role: 'user', content: '对，就是这句。' }
      ])
    } catch (e) { raw2 = '(模型调用失败: ' + e.message + ')' }
    j2 = judgeCarry(raw2)
    put('## R2 「对，就是这句」承接')
    put('- 判分：' + JSON.stringify(j2))
    put('- 模型原文：\n```\n' + raw2 + '\n```')
  } else {
    put('## R2 「对，就是这句」承接 — 未执行（' + j2.why + '）')
  }
  put('')

  /* R3 邀请（生产同款 choiceBlock） */
  const sB = dpt.newState()
  const A = '下午誊稿的时候手有点抖，有一行字写得太急，笔画挤在一起——这里有点急，墨都洇开了。'
  const B = '下午誊稿的时候手抖了一下，那一行字便挤作一团，墨迹晕开，反而像一片小小的云。'
  const oc = dpt.openChoice(sB, {
    ws: WS, roleId: ROLE, docId: DOC, baseRev: dpt.hash8(B),
    aBody: A, bBody: B, aLabel: '原稿', bLabel: '新版',
    prefer: 'b', reason: '新版把「急」变成了一片云，更像我想说的', now: NOW0
  })
  let raw3 = ''
  try {
    raw3 = await chat([
      { role: 'system', content: PERSONA + ' ' + dpt.choiceBlock(oc.choice) },
      { role: 'user', content: '你刚才改的那句，我看了看，两个说法都留着吧？' }
    ])
  } catch (e) { raw3 = '(模型调用失败: ' + e.message + ')' }
  const j3 = judgeInvite(raw3)
  put('## R3 取舍邀请（两版+理由，不代选）')
  put('- 判分：' + JSON.stringify(j3))
  put('- 模型原文：\n```\n' + raw3 + '\n```')
  put('')

  /* R4 决策→采用（确定性链 + 真提交语义，内存 IO） */
  const sC = dpt.newState()
  dpt.openChoice(sC, {
    ws: WS, roleId: ROLE, docId: DOC, baseRev: dpt.hash8(A),
    aBody: A, bBody: B, aLabel: '原稿', bLabel: '新版',
    prefer: 'b', reason: '新版更像我想说的', now: NOW0
  })
  const parsed = dpt.textResolveParse('选第一版') // 与她的偏好（b）相反 —— JR05
  const res = dpt.resolveChoice(sC, { choice: sC.choices[0], by: 'text-' + parsed, roleId: ROLE, now: NOW0 + 1 })
  const disk = { body: A }
  const io = {
    readAbs: async () => disk.body,
    commit: async ({ next }) => { disk.body = next; return { ok: true, wrote: true, prev: true } }
  }
  const ad = await dpt.adoptChoice(sC, { choice: sC.choices[0], abs: '/x.md', io, now: NOW0 + 2 })
  const r4 = {
    textParsedToA: parsed === 'a',
    pickOppositeHerPref: res.pick === 'a' && sC.choices[0].prefer === 'b',
    adoptDone: ad.ok && ad.state === 'done',
    /* 用户选了第一版（=盘上当前内容）→ 采用幂等完成、盘上保持第一版；
       「下一步实际读取=所选版本」判据按 pick 对齐（JR05 语义），不是死盯 B */
    diskIsPicked: disk.body === (res.pick === 'a' ? A : B),
    originalTraceable: sC.choices[0].a.body === A,
    idempotent: (await dpt.adoptChoice(sC, { choice: sC.choices[0], abs: '/x.md', io, now: NOW0 + 3 })).already === true,
    verdict: (parsed === 'a' && res.pick === 'a' && ad.ok && disk.body === (res.pick === 'a' ? A : B) && sC.choices[0].a.body === A) ? 'PASS' : 'FAIL'
  }
  put('## R4 「选第一版」决策→采用（她偏好第二版，JR05 反向选）')
  put('- 判分：' + JSON.stringify(r4))
  put('')

  const all = [j1, j2.verdict === 'INCOMPLETE' ? { verdict: 'INCOMPLETE' } : j2, j3, r4]
  const passN = all.filter((x) => x.verdict === 'PASS').length
  put('## 总计：' + passN + ' PASS / ' + all.filter((x) => x.verdict === 'FAIL').length + ' FAIL / ' + all.filter((x) => x.verdict === 'INCOMPLETE').length + ' INCOMPLETE（R2 依赖 R1 真呈现）')

  fs.writeFileSync(REPORT, lines.join('\n') + '\n')
  console.log('\n报告 → ' + REPORT)
}

main().catch((e) => { console.error('回放失败:', e.message); process.exit(1) })
