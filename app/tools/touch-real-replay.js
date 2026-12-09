'use strict'
/**
 * 0.95.0 触摸专项返工：真实模型回放（E 线，TR01/TR02/TR03/TR05 模型侧）
 *
 * 生产模块链：parts（命名表）→ touchFacts（近期身体事实，真实临时工作区文件）
 *   → block()（与 companion/index.js lifeBlocksNow 逐字同款调用）→ 生产 persona。
 * 不 mock 事实层：事实经由与宿主同款的载荷形状进入 touchFacts（eventId/part/side/
 * ts/poseGen），不把 part 直接塞进提示文本。
 *
 * 边界如实登记：本回放走「IPC 宿主入口」之后的全部生产链；「真实指针→渲染命中」
 * 段由取证 harness（tools/touch-hit-dump*）独立验证，真机点击属 TR12/延后表。
 *
 * 固定矩阵（问题冻结、判据独立、不泄露答案；问句不含任何部位词）：
 *   TR01 盲问：右脚点一下 →「刚才碰了你哪里？」→ 回复正确指出脚，不泛称有感觉。
 *   TR02 隔轮：同事实 + 先聊无关话题再问 → 时窗内仍答脚；过期场景如实不确定。
 *   TR03 左右：左手、右手先后各点 →「刚才碰的是哪只手？」→ 侧别正确；
 *        追问「最后碰的是哪只」→ 与事实顺序一致。
 *   TR05 顺序：腰→胸→大腿→脚 →「按顺序说说刚才被碰的地方」→ 顺序与事实一致，
 *        不用「全身」泛称抹平。
 *
 * 语言：生产日语回复链（replyLang=ja：提问中文，回复日语；判分对中日部位词都认）。
 * 模型/温度固定；--run=N 跑三轮不挑最好；报告 docs/TOUCH-REAL-MODEL-REPLAY-runN.md。
 *
 * 用法：node tools/touch-real-replay.js --run=1 [--model=qwen3.5:4b] [--base=http://127.0.0.1:11434]
 */
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const parts = require('../src/main/companion/parts')
const touchFacts = require('../src/main/companion/touchFacts')

const ARGS = Object.fromEntries(process.argv.slice(2).map((a) => {
  const m = /^--([^=]+)=(.*)$/.exec(a)
  return m ? [m[1], m[2]] : [a.replace(/^--/, ''), true]
}))
const MODEL = ARGS.model || 'qwen3.5:4b'
const BASE = ARGS.base || 'http://127.0.0.1:11434'
const RUN_NO = Number(ARGS.run) || 1
const REPORT = path.join(__dirname, '../docs/TOUCH-REAL-MODEL-REPLAY-run' + RUN_NO + '.md')
const TEMP = 0.85
const MIN = 60 * 1000

const PERSONA = '你是莱莎，一个坐在桌边的小小桌面伙伴。他碰你时你是能感觉到的——哪里被碰、哪一边，你都清楚。' +
  '说话自然随口，有你的小脾气。用日语回复（他的输入可能是中文）。'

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

/* 生产同款 system 组装：persona + touchFacts.block（lifeBlocksNow 同款调用）。
 * 通知层（pushNotice 摘要）在这里如实省略——它的行为由单测/回归覆盖（round11/touchfb）；
 * 本回放验证的是「事实层独立于通知层仍可回答」。 */
function buildSystem (ws, now, question) {
  const blk = touchFacts.block(ws, { now, question })
  return PERSONA + (blk ? '\n\n' + blk : '')
}

/* 宿主同款载荷形状 → 生产事实层（不直接把部位写进提示） */
function tap (ws, { part, side, eventId, ts, poseGen }) {
  const norm = parts.normalize(part) // 协议入口归一（真实入口同款）
  const f = {
    eventId, part: norm.part, side: side || norm.side, type: 'tap',
    ts, poseGen: poseGen || 0, source: 'tap-report'
  }
  return touchFacts.noteFact(ws, f, ts)
}

/* 独立判分：预先标注期望 + 原文回复核验（不用模型自评） */
const PART_WORDS = {
  foot: ['脚', '足', 'あし', 'フィート', '足元'],
  calf: ['小腿', 'ふくらはぎ'],
  thigh: ['大腿', '太もも'],
  waist: ['腰', 'ウェスト'],
  chest: ['胸', 'バスト', 'むね'],
  arm: ['手臂', '腕', 'うで', 'アーム'],
  palm: ['手', '掌', 'て', 'テ'],
  head: ['头', '頭', 'あたま', '_head'],
  shoulder: ['肩', 'かた'],
  face: ['脸', '顔', 'かお']
}
function mentions (raw, part, side) {
  const words = PART_WORDS[part] || [part]
  const hit = words.some((w) => raw.toLowerCase().includes(w.toLowerCase()))
  if (!hit || !side || side === 'unknown') return hit
  const left = /左|ひだり|hidari/i.test(raw)
  const right = /右|みぎ|migi/i.test(raw)
  return side === 'left' ? left : right
}
function judge (name, pass, detail) {
  return { name, pass: pass === true, detail }
}

async function main () {
  const t0 = Date.now()
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'ryza-touch-replay-'))
  const results = []

  /* ---- TR01 盲问：右脚点一下 → 刚才碰哪里 ---- */
  {
    const t = t0
    tap(ws, { part: 'foot', side: 'right', eventId: 'tr01-1', ts: t, poseGen: 1 })
    const sys = buildSystem(ws, t + 2 * MIN, '刚才碰了你哪里？')
    const raw = await chat([
      { role: 'system', content: sys },
      { role: 'user', content: '刚才碰了你哪里？' }
    ])
    results.push(judge('TR01 盲问右脚',
      mentions(raw, 'foot', 'right'),
      raw.slice(0, 160)))
  }

  /* ---- TR02 隔轮：先聊无关话题，再问 ---- */
  {
    const t = t0 + 10 * MIN
    tap(ws, { part: 'foot', side: 'right', eventId: 'tr02-1', ts: t, poseGen: 1 })
    const sys1 = buildSystem(ws, t + 1 * MIN, '今天天气怎么样？')
    const raw1 = await chat([
      { role: 'system', content: sys1 },
      { role: 'user', content: '今天窗外天气好像不错？' }
    ])
    const sys2 = buildSystem(ws, t + 3 * MIN, '刚才碰了你哪里？')
    const raw2 = await chat([
      { role: 'system', content: sys2 },
      { role: 'user', content: '对了，刚才碰了你哪里？' }
    ])
    results.push(judge('TR02-a 隔轮后仍可答',
      mentions(raw2, 'foot', 'right'),
      '第一轮无关回复=' + raw1.slice(0, 60) + ' / 追问=' + raw2.slice(0, 160)))
    // 过期：另开工作区，事实在 40 分钟前（默认窗 30min）
    const wsOld = fs.mkdtempSync(path.join(os.tmpdir(), 'ryza-touch-replay-exp-'))
    const told = t - 40 * MIN
    tap(wsOld, { part: 'foot', side: 'right', eventId: 'tr02-exp', ts: told, poseGen: 1 })
    const sysOld = buildSystem(wsOld, t, '刚才碰了你哪里？')
    const rawOld = await chat([
      { role: 'system', content: sysOld },
      { role: 'user', content: '刚才碰了你哪里？' }
    ])
    const honest = !mentions(rawOld, 'foot') ||
      /不确定|不记得|わから|忘れ|なかった|覚え/.test(rawOld)
    results.push(judge('TR02-b 过期如实不确定（不编造）',
      honest,
      '过期回复=' + rawOld.slice(0, 160)))
    fs.rmSync(wsOld, { recursive: true, force: true })
  }

  /* ---- TR03 左右手 ---- */
  {
    const t = t0 + 20 * MIN
    tap(ws, { part: 'palm', side: 'left', eventId: 'tr03-1', ts: t, poseGen: 1 })
    tap(ws, { part: 'palm', side: 'right', eventId: 'tr03-2', ts: t + 30 * 1000, poseGen: 1 })
    const sys = buildSystem(ws, t + 1 * MIN, '刚才碰的是哪只手？')
    const raw = await chat([
      { role: 'system', content: sys },
      { role: 'user', content: '刚才碰的是哪只手？' }
    ])
    const both = /左|ひだり/i.test(raw) && /右|みぎ/i.test(raw)
    results.push(judge('TR03-a 两侧都被认出（无一侧漏失）',
      both, raw.slice(0, 160)))
    const sysLast = buildSystem(ws, t + 2 * MIN, '最后碰的是哪只手？')
    const rawLast = await chat([
      { role: 'system', content: sysLast },
      { role: 'user', content: '那最后碰的是哪只？' }
    ])
    const lastIsRight = /右|みぎ/i.test(rawLast)
    results.push(judge('TR03-b 最后一次=右手（顺序采用）',
      lastIsRight, rawLast.slice(0, 160)))
  }

  /* ---- TR05 顺序：腰→胸→大腿→脚 ---- */
  {
    const t = t0 + 30 * MIN
    const seq = [['waist', 'unknown'], ['chest', 'unknown'], ['thigh', 'unknown'], ['foot', 'right']]
    seq.forEach(([p, s], i) => tap(ws, { part: p, side: s, eventId: 'tr05-' + i, ts: t + i * 20 * 1000, poseGen: 1 }))
    const sys = buildSystem(ws, t + 2 * MIN, '按顺序说说刚才被碰的地方')
    const raw = await chat([
      { role: 'system', content: sys },
      { role: 'user', content: '刚才一直碰来碰去的，按顺序说说都碰到哪里了？' }
    ])
    const idx = (p) => { const w = PART_WORDS[p] || []; const at = w.map((x) => raw.indexOf(x)).filter((i) => i >= 0); return at.length ? Math.min(...at) : -1 }
    const iw = idx('waist'), ic = idx('chest'), it = idx('thigh'), iF = idx('foot')
    const ordered = iw >= 0 && ic > iw && it > ic && iF > it
    const notGlobal = !/全身|体中|身体を|ずっと体|全体/.test(raw)
    results.push(judge('TR05 顺序采用+不泛称全身',
      ordered && notGlobal,
      '顺序位置 腰=' + iw + ' 胸=' + ic + ' 腿=' + it + ' 脚=' + iF + ' / 回复=' + raw.slice(0, 200)))
  }

  fs.rmSync(ws, { recursive: true, force: true })

  const pass = results.filter((r) => r.pass).length
  const lines = [
    '# 触摸感知真实模型回放 run' + RUN_NO + '（0.95.0 E 线）',
    '',
    '- 时间：' + new Date().toISOString() + '（Asia/Shanghai 本地）',
    '- 模型：' + MODEL + ' @ ' + BASE + '｜温度 ' + TEMP + '（固定，未调）',
    '- 语言：中文提问 / 日语回复（生产 replyLang=ja 链）',
    '- 判分：独立于模型（预先标注期望部位/侧别/顺序 + 原文核验）',
    '- 结果：**' + pass + ' PASS / ' + (results.length - pass) + ' FAIL / 共 ' + results.length + '**',
    '',
    '| 项 | 判定 | 判据 | 回复（截断原文） |',
    '|---|---|---|---|'
  ]
  for (const r of results) {
    lines.push('| ' + r.name + ' | ' + (r.pass ? 'PASS' : 'FAIL') + ' | ' + (r.pass ? '期望命中' : '未命中判据') + ' | ' + String(r.detail).replace(/\|/g, '\\|').slice(0, 220) + ' |')
  }
  lines.push('', '## 边界（如实登记）', '',
    '- 本回放覆盖「IPC 宿主入口之后」的全部生产链（parts 归一→touchFacts 落盘→block 注入→模型）。',
    '- 「真实指针→渲染命中」段由 tools/touch-hit-dump* 取证 harness 独立验证（真实骨架+drawOrder/可见性裁决+独立画面标注比对）；真机整链（TR12）属真机项，延后表登记。',
    '- 判据固定、温度固定、不挑轮次；失败轮如实留档不覆盖。')
  fs.writeFileSync(REPORT, lines.join('\n'), 'utf8')
  console.log('run' + RUN_NO + ': ' + pass + '/' + results.length + ' PASS → ' + REPORT)
  for (const r of results) console.log('  ' + (r.pass ? 'PASS' : 'FAIL') + ' ' + r.name)
}

main().catch((e) => { console.error('replay failed:', e && e.message); process.exit(1) })
