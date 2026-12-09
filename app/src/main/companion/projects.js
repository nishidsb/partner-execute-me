'use strict'
/**
 * 跨天项目 v2（0.46.64）——她不只有「这一场」，还有「这些天」
 *
 * ── v1（0.45.19）有什么 ─────────────────────────────────────────
 * 单一研究型模板（查资料→记笔记→写看法）+ 攒 4 笔自动收尾 + notes 只存汇报文字。
 * 真机跑了近一个月的结论：机制能用，但她做出来的项目全是「查资料」一种，
 * 「完成」是攒出来的不是做出来的——活人不会数着「再干 4 次就完工」。
 *
 * ── v2（0.46.64，自主制作与共同创作·阶段一）改了什么 ──────────────
 * 1. 五类型模板：research / writing / collection / organize / conceive，
 *    各有默认 steps 和「做完标准」（finishHint）。模板只是起点，注入时明确可跳步/加步/改向。
 * 2. 生命周期：active ↔ paused（搁置/继续）、改向（换题目不丢过程）、放弃（进 done
 *    标 abandoned，notes+artifacts 全保留——放下不等于删除）。
 * 3. 真实成果：artifacts 记录地盘内相对路径（stage/final），写入时逐一过 verifyArtifact
 *    （spaceGuard 包含性 + 存在 + 非空，宿主注入）。
 * 4. 作品情绪：mood 随收尾一句话入账（cap 8），不新建情绪系统。
 * 5. 完成硬闸：删掉「攒 4 笔自动完成」；完成只由她收尾时声明（【状态】完成），
 *    writing/collection 必须有校验通过的真实成果文件，否则拦下不收尾——
 *    没做出文件就不能声称完成了作品（主人 11-06 拍板：非空 + 地盘内）。
 * 6. 收尾协议 parseClose：【成果】路径、【状态】完成/搁置/放弃/继续/改向：新题、【心情】话，
 *    纯函数可测；clean 去标签后供旁白/记账，防止协议标记漏进她说出口的话。
 *
 * ── 兼容 ─────────────────────────────────────────────────────────
 * 旧 projects.json（v1 结构）load 时逐字段兜底：type→research、status→active、
 * artifacts/mood→[]、done 条目补 type/outcome。旧数据无损升级。
 */

const path = require('node:path')
const fs = require('node:fs')
const crypto = require('node:crypto')
const digest = text => crypto.createHash('sha256').update(text).digest('hex')
function identity(p){return p.id || ('legacy_'+digest(JSON.stringify([p.type,p.createdAt,p.title])).slice(0,24))}

const NOTE_CAP = 20
function artifactEvidenceMatches(space,relative,evidence){
  try{
    if(!space||typeof relative!=='string'||!relative||path.isAbsolute(relative)||relative.includes('\0'))return false
    const root=path.resolve(space),abs=path.resolve(root,relative),r=path.relative(root,abs)
    if(!r||path.isAbsolute(r)||r==='..'||r.startsWith('..'+path.sep))return false
    const parts=r.split(path.sep);let cursor=root,missing=false
    if(fs.lstatSync(root).isSymbolicLink()||!fs.statSync(root).isDirectory())return false
    for(let i=0;i<parts.length-1;i++){
      cursor=path.join(cursor,parts[i]);if(missing)continue
      try{const st=fs.lstatSync(cursor);if(st.isSymbolicLink()||!st.isDirectory())return false}catch(e){if(e?.code==='ENOENT'||e?.code==='ENOTDIR'){missing=true;continue}return false}
    }
    if(missing)return evidence?.exists===false
    let stat
    try{stat=fs.lstatSync(abs)}catch(e){return (e?.code==='ENOENT'||e?.code==='ENOTDIR')&&evidence?.exists===false}
    if(stat.isSymbolicLink()||!stat.isFile()||evidence?.exists!==true||!Number.isSafeInteger(evidence.bytes)||stat.size!==evidence.bytes)return false
    const bytes=fs.readFileSync(abs),actual=fs.statSync(abs)
    return Number.isSafeInteger(evidence.bytes)&&bytes.length===evidence.bytes&&Number(actual.mtimeMs)===Number(evidence.mtime)&&evidence.sha256===digest(bytes)
  }catch{return false}
}
const DONE_CAP = 10
const TITLE_CAP = 24
const MOOD_CAP = 8
const ARTIFACT_CAP = 12
const MATERIAL_HISTORY_CAP = 16

const TYPES = ['research', 'writing', 'collection', 'organize', 'conceive']
/** 选题加权（0.46.73 主人拍板「自主制作=做出来的东西」）：动手做的类型占大头——
 * 写作最重，构思/收藏次之，研究降为普通概率；整理偶尔来一次 */
const TYPE_WEIGHTS = { research: 2, writing: 3, collection: 2, organize: 1, conceive: 2 }
/** 旧纯函数转换的文件要求。生产 record 另强制 research/organize/collection
 *  通过宿主阶段准入、材料决定及精确产物核验；通用阅读总结不能再走旧收尾语义。 */
const NEEDS_FILE_TYPES = ['writing', 'collection', 'conceive']

/** 五类型模板：steps 只是默认起点，blockOf 注入时明确「可跳步/加步/改向」 */
const TYPE_TEMPLATES = {
  research: {
    label: '研究',
    steps: ['查资料弄明白它是什么', '把值得留的记进自己的笔记', '写一小段自己的看法收尾'],
    finishHint: '形成一段足以表达你自己认识的总结',
    craftHint: '用 space_append 把查到的东西记进你的笔记文件，最后把你自己的看法也写进去——记下来的才是你的',
    titleOf: (t) => '弄清楚「' + t + '」',
    whyOf: () => '前几天就对它有点好奇，一直没腾出整块时间',
    fallback: '把手头的好奇理一理',
    fallbackWhy: '最近冒出来的疑问攒了几个'
  },
  writing: {
    label: '写作',
    steps: ['想清楚要写什么、大概什么样', '动笔写出初稿，存进自己的地盘', '自己读一遍，改到觉得过得去'],
    finishHint: '完成一篇你自己觉得过得去的作品，真实存在地盘里',
    craftHint: '这场就真的动手写：space_write 开（或续）你自己的作品文件，把想说的话一段一段写进去——写出来的文字才是作品，光在心里打腹稿不算做',
    titleOf: (t) => '围绕「' + t + '」写点自己想写的',
    whyOf: () => '一直有个想写写看的念头',
    fallback: '写点最近想写的',
    fallbackWhy: '有些话攒着攒着就想落到纸面'
  },
  collection: {
    label: '收藏',
    steps: ['定下要收什么、什么才值得留', '把真正喜欢的存进自己的地盘', '按自己的方式分好类'],
    finishHint: '收出一册有组织、回头找得到东西的收藏',
    craftHint: '真的往地盘里存东西：space_write/space_append 把值得留的存进去、分好类——存进去的才算收藏',
    titleOf: (t) => '收一收「' + t + '」相关的宝贝',
    whyOf: () => '看到好东西总想留下来',
    fallback: '把喜欢的宝贝归一册',
    fallbackWhy: '存散了的东西该有一本自己的册子'
  },
  organize: {
    label: '整理',
    steps: ['盘点现状，看看都有些什么', '定个归置的路子', '动手归置到位'],
    finishHint: '原来乱的那堆东西真的归了位、找得到',
    craftHint: '真的动手归置：space_move/space_write 把地盘里的东西理到位——归完要看得出来变整齐了',
    titleOf: (t) => '把「' + t + '」理出个头绪',
    whyOf: () => '一直堆着的东西该理理了',
    fallback: '把手头的笔记理一理',
    fallbackWhy: '自己的地盘该收拾了'
  },
  conceive: {
    label: '构思',
    steps: ['把要构思的东西定下来', '铺开了想，不怕跑偏', '把成形的部分写下来存好'],
    finishHint: '写出一份能表达设计想法的构思说明',
    craftHint: '用 space_write 把脑子里的影子写成一份构思文档：想到哪写到哪，写成真东西才算构思过',
    titleOf: (t) => '构思「' + t + '」',
    whyOf: () => '脑子里有个模糊的影子，想让它清楚起来',
    fallback: '把脑子里的影子画出来',
    fallbackWhy: '有些想法还没成形，但值得铺开想想'
  }
}

const fileOf = (wsDir) => wsDir ? path.join(wsDir, 'projects.json') : ''

/* ── 旧数据兼容：逐字段兜底，v1 projects.json 无损读入 ── */

function normActive (a) {
  if (!a || typeof a !== 'object') return null
  if (!TYPES.includes(a.type)) a.type = 'research'
  a.id=identity(a);a.revision=Math.max(0,Number(a.revision)||0)
  const tpl = TYPE_TEMPLATES[a.type]
  if (a.status !== 'paused') a.status = 'active'
  if (!Array.isArray(a.steps) || !a.steps.length) a.steps = tpl.steps.slice()
  if (!Array.isArray(a.notes)) a.notes = []
  if (!Array.isArray(a.artifacts)) a.artifacts = []
  if (!Array.isArray(a.mood)) a.mood = []
  if (!Array.isArray(a.materialHistory)) a.materialHistory = []
  if (!Array.isArray(a.materialDecisionHistory)) a.materialDecisionHistory = []
  if (a.materialOutputId !== undefined && !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(String(a.materialOutputId))) delete a.materialOutputId
  a.noteIdx = Number(a.noteIdx) || 0
  /* 0.87.0：小屏写作场的动作进度（plan/draft/reread/revise/close）。
     与 noteIdx（「推进到项目第几步」，只有 3 步）不是一回事——5 个动作塞进 3 步
     会让收尾场永远不可达。旧数据没有这个字段，按 noteIdx 推一个可信的起点。 */
  a.stageIdx = Number.isFinite(Number(a.stageIdx))
    ? Math.max(0, Number(a.stageIdx))
    : Math.min(Number(a.noteIdx) || 0, 4)
  a.createdAt = Number(a.createdAt) || Date.now()
  a.updatedAt = Number(a.updatedAt) || Date.now()
  return a
}

function normDone (d) {
  if (!d || typeof d !== 'object') return null
  if (!TYPES.includes(d.type)) d.type = 'research'
  d.id=identity(d);d.revision=Math.max(0,Number(d.revision)||0)
  if (!Array.isArray(d.artifacts)) d.artifacts = []
  if (d.outcome !== 'abandoned') d.outcome = 'finished'
  d.finishedAt = Number(d.finishedAt) || Date.now()
  return d
}

function normalize (s) {
  const out = (s && typeof s === 'object') ? s : { active: null, done: [] }
  if (!Array.isArray(out.done)) out.done = []
  out.done = out.done.map(normDone).filter(Boolean).slice(0, DONE_CAP)
  out.active = out.active ? normActive(out.active) : null
  return out
}

function load (wsDir) {
  try {
    const raw = JSON.parse(fs.readFileSync(fileOf(wsDir), 'utf8'))
    return normalize(raw)
  } catch { return { active: null, done: [] } }
}

function save (wsDir, state) {
  try {
    if (!fileOf(wsDir)) return false
    fs.mkdirSync(wsDir,{recursive:true})
    const file=fileOf(wsDir),tmp=file+'.tmp',body=JSON.stringify(normalize(state))
    fs.writeFileSync(tmp,body,'utf8');if(fs.readFileSync(tmp,'utf8')!==body)return false
    fs.renameSync(tmp,file);if(fs.readFileSync(file,'utf8')!==body)return false
    return true
  } catch { return false }
}

/** 按加权随机挑类型，尽量避开上一个项目的类型（连续两单全是「查资料」就不像活人）。
 *  0.89.0 A2：bias 来自他对成果的明确反馈（30 天内）——被批评的类型权重压到 0.4，
 *  被喜欢的 ×1.5。是「可以受到影响」，不是判决：其余类型权重不动，探索仍在。 */
const FEEDBACK_TTL_MS = 30 * 86400 * 1000

/** 纯函数：从 done[] 的反馈里算类型偏置（ensure 用它，测试直接测它） */
function typeBiasOf (state, now) {
  const t = Number(now) || Date.now()
  const out = { liked: {}, criticized: {} }
  for (const d of ((state && state.done) || [])) {
    const fb = d && d.feedback
    if (!fb || !TYPES.includes(d.type)) continue
    if (fb.kind !== 'liked' && fb.kind !== 'criticized') continue
    if (t - (Number(fb.at) || 0) > FEEDBACK_TTL_MS) continue
    out[fb.kind][d.type] = (out[fb.kind][d.type] || 0) + 1
  }
  return out
}

function pickType (rand, lastType, bias) {
  const r = typeof rand === 'function' ? rand : Math.random
  const b = bias || {}
  let pool = []
  for (const t of TYPES) {
    let w = TYPE_WEIGHTS[t] || 1
    if (b.criticized && b.criticized[t]) w = Math.max(1, Math.round(w * 0.4))
    if (b.liked && b.liked[t]) w = Math.round(w * 1.5)
    for (let i = 0; i < w; i++) pool.push(t)
  }
  if (TYPES.includes(lastType)) {
    const filtered = pool.filter((t) => t !== lastType)
    if (filtered.length) pool = filtered
  }
  return pool[Math.floor(r() * pool.length) % pool.length]
}

/** 立一个新项目：按类型套模板，theme 来自话题池（截断），可空 */
function newProject (theme, now, type) {
  const tp = TYPE_TEMPLATES[TYPES.includes(type) ? type : 'research']
  const t = String(theme || '').replace(/\s+/g, ' ').trim().slice(0, TITLE_CAP)
  return {
    id:'project_'+crypto.randomUUID(),revision:0,
    title: t ? tp.titleOf(t) : tp.fallback,
    why: t ? tp.whyOf(t) : tp.fallbackWhy,
    type: TYPES.includes(type) ? type : 'research',
    status: 'active',
    steps: tp.steps.slice(),
    noteIdx: 0,
    stageIdx: 0,
    notes: [],
    artifacts: [],
    mood: [],
    pauseReason: '',
    createdAt: Number(now) || Date.now(),
    updatedAt: Number(now) || Date.now()
  }
}

/** 没有 active 就立新项目（选题来自 themes，避开 done[] 最近的主题；类型避开上一个的） */
function ensure (state, themes, now, rand) {
  const s = normalize(state)
  if (s.active) return s
  const avoid = (s.done || []).map((d) => d.title)
  const pool = (Array.isArray(themes) ? themes : [])
    .map((t) => String(t || '').trim())
    .map((t) => t.replace(/^#+\s*/, '').trim())   // 0.46.66 抓屏选题带进「# 搜索记录」这类 markdown 头，标题里不该有
    .filter((t) => t.length >= 2 && t.length <= 40)
  const theme = pool.find((t) => !avoid.some((a) => a.includes(t) || t.includes(a))) || pool[0] || ''
  const lastType = (s.done && s.done[0] && s.done[0].type) || ''
  s.active = newProject(theme, now, pickType(rand, lastType, typeBiasOf(s, now)))
  return s
}

/**
 * 动机块：注入 runSpace/runFree 的 sys。没项目不出声。
 * v2：带类型/成果现状/做完标准/搁置态，以及收尾协议（【成果】【状态】【心情】）。
 */
function blockOf (state) {
  const a = state && state.active
  if (!a) return ''
  const tpl = TYPE_TEMPLATES[TYPES.includes(a.type) ? a.type : 'research']
  const lines = []
  if (a.status === 'paused') {
    lines.push('你有个搁置着的小项目：《' + a.title + '》（' + tpl.label + '）' +
      (a.pauseReason ? '——当时是「' + String(a.pauseReason).slice(0, 40) + '」' : '') + '。')
    lines.push('还感兴趣的话这次可以捡起来（收尾带【状态】继续），不感兴趣也随你，放着不丢人。')
  } else {
    lines.push('你有个进行中的小项目：《' + a.title + '》（' + tpl.label + '·' + a.why + '）。')
    const arts = Array.isArray(a.artifacts) ? a.artifacts : []
    if (arts.length) lines.push('你已经有这些成果：' + arts.map((x) => x.path).join('、') + '。')
    const step = a.steps[Math.min(a.noteIdx || 0, a.steps.length - 1)]
    lines.push('这次可以顺手推进它：' + step + '。不用一场做完，推进一点就行。')
    lines.push('想动手的话这场就真的动手做：' + tpl.craftHint + '。')
  }
  lines.push('可以跳过步骤、中途加步骤，觉得没意思了就换方向或者放下。这个项目「做完」的标准：' + tpl.finishHint + '。真到了才说做完；没做出真实文件，就不能说完成了作品。')
  lines.push('收尾时在最后带上这些标记（没有就都不带，别编）：这场写了或存了成果文件就加【成果】文件名（多个用、隔开，相对你地盘的路径）；这次想收尾就加【状态】完成；想放一放就【状态】搁置；彻底不要了就【状态】放弃；想换个方向就【状态】改向：新题目；搁置过的想捡回来就【状态】继续；有感触可以带一句【心情】一句话。')
  return lines.join('\n')
}

/** 活动收尾记一笔（有汇报才记）。只管 notes/noteIdx，生命周期在 recordLifecycle */
function note (state, line, now) {
  const s = normalize(state)
  const a = s.active
  const text = String(line || '').trim()
  if (!a || !text) return s
  a.notes = (a.notes || []).concat([text.slice(0, 200)]).slice(-NOTE_CAP)
  /* 0.87.0：允许推进到 steps.length（=「所有步都做过了」）。
     以前钳在 length-1，于是「读完还要改」这一步永远到不了——项目永远差最后一步，
     收尾场（close）在实际运行里不可达。stepOf/blockOf 取 steps 时都已各自钳位，
     这里越出一步是安全的。 */
  a.noteIdx = Math.min((a.noteIdx || 0) + 1, a.steps.length)
  /* 写作场动作也前进一步（上限 8：再多的动作由 stageOf 归到 close，不会无限涨） */
  a.stageIdx = Math.min((Number(a.stageIdx) || 0) + 1, 8)
  a.updatedAt = Number(now) || Date.now()
  return s
}

/**
 * 收尾协议解析（纯函数）：从收尾汇报里抽出【成果】/【状态】/【心情】，
 * 返回 { clean, artifacts, status, newTitle, mood }。clean 是去掉标记后的干净话——
 * 那才是她会说出口的部分，协议标记不能漏进旁白。
 */
function parseClose (text) {
  const raw = String(text || '')
  const out = { clean: raw.trim(), artifacts: [], status: '', newTitle: '', mood: '' }
  const re = /【(成果|状态|心情)】([^\n【】]*)/g
  let m
  while ((m = re.exec(raw))) {
    const val = String(m[2] || '').trim()
    if (m[1] === '成果') {
      for (const p of val.split(/[、,，;；]/)) {
        const q = p.trim().replace(/^[「『"']+|[」』"']+$/g, '')
        if (q && q.length <= 120 && out.artifacts.length < 8 && !out.artifacts.includes(q)) out.artifacts.push(q)
      }
    } else if (m[1] === '状态') {
      const mm = /^(完成|搁置|放弃|继续|改向)\s*[:：]?\s*(.*)$/.exec(val)
      if (mm) { out.status = mm[1]; out.newTitle = String(mm[2] || '').trim().slice(0, TITLE_CAP) }
    } else if (m[1] === '心情') {
      if (val && !out.mood) out.mood = val.slice(0, 60)
    }
  }
  if (out.artifacts.length || out.status || out.mood) {
    out.clean = raw.replace(/【(?:成果|状态|心情)】[^\n【】]*/g, '').replace(/[ \t]+$/gm, '').trim()
  }
  return out
}

/**
 * 收尾（纯函数，硬闸在这里）：完成由她声明，不由笔数攒出来。
 * writing/collection 必须至少有一个能过 verify 的真实成果文件（存在+非空+在地盘内）；
 * 这是旧状态转换辅助函数，不是生产准入入口；材料型项目的生产硬闸在 record。
 * @returns {{state, finished, blocked}} blocked=被硬闸拦下的原因（空串=没拦）
 */
function finishProject (s, t, verify) {
  const a = s && s.active
  if (!a) return { state: s, finished: null, blocked: '' }
  if (NEEDS_FILE_TYPES.includes(a.type)) {
    const arts = Array.isArray(a.artifacts) ? a.artifacts : []
    if (!arts.length) return { state: s, finished: null, blocked: a.type + ' 收尾必须有真实成果文件' }
    if (typeof verify !== 'function') return { state: s, finished: null, blocked: '没有成果校验器，不许收尾' }
    let ok = false
    for (const f of arts) { if (verify(f.path)) { ok = true; break } }
    if (!ok) return { state: s, finished: null, blocked: '成果文件校验没过（不存在/空文件/不在地盘）' }
  }
  const notes = Array.isArray(a.notes) ? a.notes : []
  const last = notes.length ? notes[notes.length - 1] : ''
  const finished = {
    id:identity(a),revision:(Number(a.revision)||0)+1,
    title: a.title,
    type: a.type,
    summary: String(last).slice(0, 160),
    artifacts: (Array.isArray(a.artifacts) ? a.artifacts : []).slice(),
    outcome: 'finished',
    ...(a.materialSnapshot ? { materialSnapshot: JSON.parse(JSON.stringify(a.materialSnapshot)) } : {}),
    ...(a.materialDecision ? { materialDecision: JSON.parse(JSON.stringify(a.materialDecision)) } : {}),
    ...(a.materialDecisionHistory?.length ? { materialDecisionHistory: JSON.parse(JSON.stringify(a.materialDecisionHistory)) } : {}),
    ...(a.materialHistory?.length ? { materialHistory: JSON.parse(JSON.stringify(a.materialHistory)) } : {}),
    ...(a.materialOutputId ? { materialOutputId: a.materialOutputId } : {}),
    finishedAt: Number(t) || Date.now()
  }
  s.done = [finished].concat(s.done || []).slice(0, DONE_CAP)
  s.active = null
  return { state: s, finished, blocked: '' }
}

/** 搁置：不是删除，notes/artifacts 全保留，理由留在 pauseReason */
function pauseProject (s, reason, t) {
  const a = s && s.active
  if (!a) return s
  a.status = 'paused'
  a.pauseReason = String(reason || '').slice(0, 60)
  a.updatedAt = Number(t) || Date.now()
  return s
}

/** 捡回来 */
function resumeProject (s, t) {
  const a = s && s.active
  if (!a) return s
  a.status = 'active'
  a.pauseReason = ''
  a.updatedAt = Number(t) || Date.now()
  return s
}

/** 改向：换题目重铺步骤，过程全保留 */
function redirectProject (s, newTitle, t) {
  const a = s && s.active
  if (!a) return s
  const tpl = TYPE_TEMPLATES[TYPES.includes(a.type) ? a.type : 'research']
  const old = a.title
  a.title = String(newTitle || '').replace(/\s+/g, ' ').trim().slice(0, TITLE_CAP) || a.title
  a.why = '《' + old + '》做到一半换了方向'
  a.steps = tpl.steps.slice()
  a.noteIdx = 0
  if (['research','organize','collection'].includes(a.type)) {
    a.stageIdx = 0
    if(a.materialSnapshot){
      a.materialHistory=(Array.isArray(a.materialHistory)?a.materialHistory:[]).concat([{
        version:1,kind:'redirect',at:Number(t)||Date.now(),reason:'项目已显式改向',
        snapshot:JSON.parse(JSON.stringify(a.materialSnapshot)),decision:a.materialDecision?JSON.parse(JSON.stringify(a.materialDecision)):null,
        decisionHistory:JSON.parse(JSON.stringify(a.materialDecisionHistory||[])),artifacts:JSON.parse(JSON.stringify(a.artifacts||[])),outputId:a.materialOutputId||''
      }])
    }
    delete a.materialSnapshot;delete a.materialDecision;delete a.materialOutputId;a.materialDecisionHistory=[]
  }
  a.status = 'active'
  a.pauseReason = ''
  a.updatedAt = Number(t) || Date.now()
  return s
}

/** 放弃：进 done 标 abandoned（搁置不等于删除，过程和成果全保留） */
function abandonProject (s, t) {
  const a = s && s.active
  if (!a) return { state: s, abandoned: null }
  const notes = Array.isArray(a.notes) ? a.notes : []
  const abandoned = {
    title: a.title,
    type: a.type,
    summary: String(notes.length ? notes[notes.length - 1] : '').slice(0, 160),
    artifacts: (Array.isArray(a.artifacts) ? a.artifacts : []).slice(),
    outcome: 'abandoned',
    finishedAt: Number(t) || Date.now()
  }
  s.done = [abandoned].concat(s.done || []).slice(0, DONE_CAP)
  s.active = null
  return { state: s, abandoned }
}

/**
 * 一场活动收尾的全过程（纯函数）：记 notes → 落 artifacts（逐个过校验）→ 记 mood →
 * 按【状态】走生命周期。io.verify(relPath)→bool 由宿主注入（spaceGuard+存在+非空）。
 * @returns {{state, finished, abandoned, event, blocked}}
 */
function recordLifecycle (s, line, pc, t, io, log) {
  // A lifecycle choice is not another unit of research/writing work.
  s = io?.controlOnly ? normalize(s) : note(s, line, t)
  const a = s.active
  const out = { state: s, finished: null, abandoned: null, event: '', blocked: '' }
  if (!a) return out
  const verify = (io && typeof io.verify === 'function') ? io.verify : null
  // 成果落账：路径必须过校验（不在地盘/文件空/不存在的一律不记，也不许拿来收尾）
  for (const rel of ((pc && pc.artifacts) || [])) {
    if ((a.artifacts || []).some((x) => x.path === rel)) continue
    if (!verify || !verify(rel)) {
      if (log) log('[projects] 成果路径没过校验（不在地盘/不存在/空文件），不入账：' + rel)
      continue
    }
    a.artifacts.push({ path: rel, kind: (pc && pc.status === '完成') ? 'final' : 'stage', at: t })
    if (a.artifacts.length > ARTIFACT_CAP) a.artifacts = a.artifacts.slice(-ARTIFACT_CAP)
  }
  if (pc && pc.mood) {
    a.mood = (a.mood || []).concat([{ at: t, feeling: pc.mood }]).slice(-MOOD_CAP)
  }
  a.updatedAt = t
  a.revision=(Number(a.revision)||0)+1
  const status = pc && pc.status
  if (status === '搁置') {
    pauseProject(s, (pc.clean || line || '').slice(0, 60), t)
    out.event = '搁置'
  } else if (status === '继续') {
    resumeProject(s, t)
    out.event = '继续'
  } else if (status === '改向') {
    if (pc.newTitle) { redirectProject(s, pc.newTitle, t); out.event = '改向' }
  } else if (status === '放弃') {
    const r = abandonProject(s, t)
    out.state = r.state
    out.abandoned = r.abandoned
    out.event = '放弃'
  } else if (status === '完成') {
    const r = finishProject(s, t, verify)
    if (r.finished) {
      out.state = r.state
      out.finished = r.finished
      out.event = '完成'
    } else {
      out.blocked = r.blocked
      if (log) log('[projects] 想收尾但被硬闸拦下（' + r.blocked + '）：《' + a.title + '》')
    }
  }
  return out
}

/** 调试/状态面板 */
function statusOf (state) {
  const s = normalize(state)
  const a = s.active
  return {
    active: a ? {
      title: a.title, type: a.type, status: a.status,
      notes: (a.notes || []).length, artifacts: (a.artifacts || []).length,
      updatedAt: Number(a.updatedAt) || 0,        // 0.46.65 quiet 轨「项目搁浅」驱动用
      paused: a.status === 'paused',
      pauseReason: String(a.pauseReason || '')
    } : null,
    doneCount: (s.done || []).length
  }
}

/** 运行时实例：autonomy 只跟它说话 */
function create (deps) {
  const d = deps || {}
  const now = d.now || Date.now
  const log = d.log || (() => { })
  const wsDirOf = typeof d.wsDir === 'function' ? d.wsDir : () => ''
  let state = null
  // One ephemeral host admission, not a second progress ledger. It freezes the
  // actual stage and prior artifact before generation; callers cannot relabel
  // a comparison as a close (or fabricate a missing-file fallback afterward).
  let stageAdmission = null

  function artifactState (p, space) {
    const rel=require('./projectWrite').fileRelOf(p),root=path.resolve(space),abs=path.resolve(root,rel),within=path.relative(root,abs)
    if(!within||path.isAbsolute(within)||within==='..'||within.startsWith('..'+path.sep)||fs.lstatSync(root).isSymbolicLink()||!fs.statSync(root).isDirectory())throw Error('project-artifact-unsafe')
    let cursor=root,missing=false
    const parts=within.split(path.sep)
    for(let i=0;i<parts.length;i++){
      cursor=path.join(cursor,parts[i]);if(missing)continue
      try{const stat=fs.lstatSync(cursor);if(stat.isSymbolicLink()||(i<parts.length-1?!stat.isDirectory():!stat.isFile()))throw Error('project-artifact-unsafe')}
      catch(error){if(error?.code!=='ENOENT'&&error?.code!=='ENOTDIR')throw error;missing=true}
    }
    let evidence,body=''
    try { if(missing)throw Object.assign(Error('missing-artifact'),{code:'ENOENT'});const bytes=fs.readFileSync(abs),stat=fs.statSync(abs);body=bytes.toString('utf8');evidence={exists:true,bytes:bytes.length,sha256:digest(bytes),mtime:stat.mtimeMs} }
    catch(error){if(error?.code!=='ENOENT'&&error?.code!=='ENOTDIR')throw error;evidence={exists:false}}
    if(!artifactEvidenceMatches(space,rel,evidence))throw Error('project-artifact-unsafe')
    return{rel,body,evidence}
  }

  function ensureState () {
    if (!state) state = load(wsDirOf())
    return state
  }
  function commit () { try { return save(wsDirOf(), state) } catch { return false } }
  /** 0.46.71 写向钩子：项目状态有变化就通知宿主同步「莱莎这边的进展.md」（d.onSync） */
  function emitSync () {
    if (typeof d.onSync === 'function') { try { d.onSync(state) } catch { } }
  }

  return {
    /** Admit an actual material-project stage before its local model request. */
    prepareStage (opts = {}) {
      ensureState();stageAdmission=null
      const p=state.active,persisted=load(wsDirOf()),materials=require('./projectMaterials')
      if(!p||!materials.requires(p.type)||!opts.roleId||!opts.spaceDir||p.id!==opts.projectId||p.revision!==opts.revision||JSON.stringify(state)!==JSON.stringify(persisted))return{ok:false,reason:'project-stage-scope'}
      if(p.materialSnapshot!==undefined){const input=materials.validate(p.materialSnapshot,{project:p,roleId:opts.roleId,workspace:wsDirOf(),space:opts.spaceDir});if(!input.ok)return input}
      try{
        const artifact=artifactState(p,opts.spaceDir),current=require('./projectWrite').stageOf(p)
        const stage=!['plan','draft'].includes(current)&&!artifact.body?'draft':current
        if(stage!=='plan'&&!p.materialSnapshot)return{ok:false,reason:'project-decision-required'}
        const token=crypto.randomUUID()
        stageAdmission={token,stage,project:JSON.stringify(p),roleId:String(opts.roleId),workspace:path.resolve(wsDirOf()),space:path.resolve(opts.spaceDir),artifact}
        return{ok:true,token,stage}
      }catch{return{ok:false,reason:'project-artifact-unavailable'}}
    },
    /** 没有 active 就立新项目；返回注入块。开题走 onEvent 进记忆 */
    block (themes) {
      ensureState()
      const had = !!state.active
      ensure(state, themes, now(), d.rand)
      commit()
      if (!had && state.active && typeof d.onEvent === 'function') {
        try { d.onEvent('开题', state.active.title) } catch { }
      }
      if (!had && state.active) emitSync()
      return blockOf(state)
    },
    /** Freeze inputs on this existing project before any material-dependent request. */
    prepareMaterials (snapshot, opts = {}) {
      ensureState()
      if(!state.active||state.active.id!==opts.projectId||state.active.revision!==opts.revision)return{ok:false,reason:'project-state-conflict'}
      const before=JSON.parse(JSON.stringify(state)),persisted=load(wsDirOf()),materials=require('./projectMaterials')
      const scope={project:state.active,roleId:opts.roleId,workspace:wsDirOf(),space:opts.spaceDir}
      if(JSON.stringify(state)!==JSON.stringify(persisted)){
        // Recover only an exact preparation whose rename succeeded but whose
        // confirmation failed; never absorb another stage or project change.
        const expected=JSON.parse(JSON.stringify(before))
        if(persisted.active?.materialSnapshot){expected.active.materialSnapshot=persisted.active.materialSnapshot;expected.active.revision++}
        if(JSON.stringify(expected)!==JSON.stringify(persisted))return{ok:false,reason:'project-state-conflict'}
        const check=materials.validate(persisted.active.materialSnapshot,{...scope,project:persisted.active})
        if(!check.ok)return check
        state=persisted
        return{ok:true,recovered:true,snapshot:JSON.parse(JSON.stringify(state.active.materialSnapshot)),project:JSON.parse(JSON.stringify(state.active))}
      }
      const checked=materials.validate(snapshot,scope);if(!checked.ok)return checked
      if(state.active.materialSnapshot){
        const current=materials.validate(state.active.materialSnapshot,scope);if(!current.ok)return current
        return{ok:true,snapshot:JSON.parse(JSON.stringify(state.active.materialSnapshot)),project:JSON.parse(JSON.stringify(state.active))}
      }
      state.active.materialSnapshot=JSON.parse(JSON.stringify(snapshot));state.active.revision++
      const expected=JSON.stringify(state)
      if(!commit()){state=before;return{ok:false,reason:'project-materials-save-failed'}}
      if(JSON.stringify(load(wsDirOf()))!==expected){state=before;return{ok:false,reason:'project-materials-readback-failed'}}
      return{ok:true,snapshot:JSON.parse(JSON.stringify(state.active.materialSnapshot)),project:JSON.parse(JSON.stringify(state.active))}
    },
    /** Atomically rebind a still-active project to an explicitly selected fresh material set. */
    reselectMaterials (capturedSnapshot, request, opts = {}) {
      ensureState()
      const p=state.active,persisted=load(wsDirOf()),before=JSON.parse(JSON.stringify(state))
      if(!p||p.id!==opts.projectId||p.revision!==opts.revision||p.id!==persisted.active?.id||p.revision!==persisted.active?.revision||JSON.stringify(p)!==JSON.stringify(persisted.active))return{ok:false,reason:'project-state-conflict'}
      if(!p.materialSnapshot)return{ok:false,reason:'project-reselection-no-previous-binding'}
      if((p.materialHistory||[]).length>=MATERIAL_HISTORY_CAP)return{ok:false,reason:'project-material-history-full'}
      const materials=require('./projectMaterials'),decisions=require('./projectDecisions')
      const scope={project:p,roleId:opts.roleId,workspace:wsDirOf(),space:opts.spaceDir}
      const previous=materials.validateRecord(p.materialSnapshot,scope);if(!previous.ok)return previous
      const fresh=materials.validate(capturedSnapshot,scope);if(!fresh.ok)return fresh
      const currentStage=require('./projectWrite').stageOf(p)
      const expectedStage=!['plan','draft'].includes(currentStage)&&opts.artifactEvidence?.exists===false?'draft':currentStage
      const checked=decisions.validateReselection(request,p,p.materialSnapshot,capturedSnapshot,expectedStage);if(!checked.ok)return checked
      if(checked.action==='stay-paused')return{ok:true,declined:true,reason:checked.reason,project:JSON.parse(JSON.stringify(p))}
      const selected=materials.select(capturedSnapshot,checked.sourceIds,checked.reason,scope);if(!selected.ok)return selected
      const ready=materials.validate(selected.snapshot,scope);if(!ready.ok)return ready
      const outputId=String(opts.materialOutputId||'')
      if(!/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(outputId))return{ok:false,reason:'project-material-output-id'}
      const projectWrite=require('./projectWrite'),oldRel=projectWrite.fileRelOf(p),newRel=projectWrite.fileRelOf({...p,materialOutputId:outputId})
      if(opts.currentOutputRel!==oldRel||opts.nextOutputRel!==newRel||opts.nextOutputExists!==false)return{ok:false,reason:'project-material-output-conflict'}
      const artifact=opts.artifactEvidence
      if(!artifact||artifact.path!==oldRel||typeof artifact.exists!=='boolean'||(artifact.exists&&(!Number.isSafeInteger(artifact.bytes)||artifact.bytes<1||!/^[a-f0-9]{64}$/.test(artifact.sha256))))return{ok:false,reason:'project-material-artifact-evidence'}
      if(!artifactEvidenceMatches(scope.space,oldRel,artifact)||!artifactEvidenceMatches(scope.space,newRel,{exists:false}))return{ok:false,reason:'project-material-artifact-conflict'}
      const history={version:1,kind:'reselection',at:Number(opts.now)||now(),reason:checked.reason,previousRevision:p.revision,
        snapshot:JSON.parse(JSON.stringify(p.materialSnapshot)),decision:p.materialDecision?JSON.parse(JSON.stringify(p.materialDecision)):null,
        decisionHistory:JSON.parse(JSON.stringify(p.materialDecisionHistory||[])),artifacts:JSON.parse(JSON.stringify(p.artifacts||[])),outputId:p.materialOutputId||'',
        artifact:JSON.parse(JSON.stringify(artifact)),reselection:JSON.parse(JSON.stringify(checked)),nextInputSha256:selected.snapshot.inputSha256,nextOutputId:outputId}
      p.materialHistory=(p.materialHistory||[]).concat([history])
      p.materialSnapshot=JSON.parse(JSON.stringify(selected.snapshot));delete p.materialDecision;p.materialDecisionHistory=[]
      p.materialOutputId=outputId;p.artifacts=[];p.stageIdx=1;p.status='active';p.pauseReason='';p.updatedAt=Number(opts.now)||now();p.revision++
      p.notes=(p.notes||[]).concat(['同题重新选材：'+checked.reason.slice(0,120)]).slice(-NOTE_CAP)
      const expected=JSON.stringify(state)
      if(!materials.validate(p.materialSnapshot,{...scope,project:p}).ok||!artifactEvidenceMatches(scope.space,oldRel,artifact)||!artifactEvidenceMatches(scope.space,newRel,{exists:false})){state=before;return{ok:false,reason:'project-material-reselection-stale'}}
      const saved=commit()
      // A rename may have succeeded even if its immediate confirmation failed.
      // Adopt only the exact independently read-back state, never redo the choice.
      if(JSON.stringify(load(wsDirOf()))!==expected){state=before;return{ok:false,reason:saved?'project-reselection-readback-failed':'project-reselection-save-failed'}}
      emitSync()
      return{ok:true,project:JSON.parse(JSON.stringify(state.active)),snapshot:JSON.parse(JSON.stringify(state.active.materialSnapshot)),history:JSON.parse(JSON.stringify(history)),previousOutputRel:oldRel,nextOutputRel:newRel}
    },
    /**
     * 一场活动收尾：parsed=parseClose 的结果（可空，内部会补解析）。
     * opts.spaceDir=这场活动的地盘目录（成果校验的基准）。
     * 返回 { finished, abandoned, event, blocked }（都可为空）。
     * 完成/放弃/改向/搁置走 onEvent 进记忆（带日期锚点，addEvent 内部锚定）。
     */
    record (line, parsed, opts) {
      ensureState()
      const persisted=load(wsDirOf())
      if(JSON.stringify(state)!==JSON.stringify(persisted))return{finished:null,blocked:'project-state-conflict'}
      const before=JSON.parse(JSON.stringify(state))
      const pc = (parsed && typeof parsed === 'object') ? parsed : parseClose(line)
      const sp = String((opts && opts.spaceDir) || '')
      const p=state.active,materials=require('./projectMaterials'),decisions=require('./projectDecisions')
      const materialProject=materials.requires(p?.type)
      const controlOnly=['搁置','继续','改向','放弃'].includes(pc.status)&&!opts?.materialDecision
      let admitted=null,checkedDecision=null
      if(opts?.activityOnly&&!controlOnly)return{finished:null,event:'',blocked:pc.status==='完成'?'project-activity-only':''}
      if(materialProject){
        if(!opts?.roleId||!sp||opts.projectId!==p.id||opts.revision!==p.revision)return{finished:null,blocked:'project-stage-scope'}
        const scope={project:p,roleId:opts.roleId,workspace:wsDirOf(),space:sp}
        if(p.materialSnapshot!==undefined){const input=controlOnly?materials.validateRecord(p.materialSnapshot,scope):materials.validate(p.materialSnapshot,scope);if(!input.ok)return{finished:null,blocked:input.reason}}
        if(controlOnly){
          if(pc.artifacts?.length)return{finished:null,blocked:'project-control-artifact'}
        }else{
          admitted=stageAdmission
          if(!admitted||opts.stageAdmission!==admitted.token||opts.stage!==admitted.stage||admitted.project!==JSON.stringify(p)||admitted.roleId!==String(opts.roleId)||admitted.workspace!==path.resolve(wsDirOf())||admitted.space!==path.resolve(sp))return{finished:null,blocked:'project-stage-admission'}
          if(decisions.required(p.type,admitted.stage)){
            const checked=decisions.validate(opts.materialDecision,p.materialSnapshot,p.type,admitted.stage)
            if(!checked.ok)return{finished:null,blocked:checked.reason}
            checkedDecision=checked.decision
            const expectedStatus=admitted.stage==='close'?{finished:'完成',paused:'搁置',continue:'继续'}[checkedDecision.status]:''
            if((pc.status||'')!==expectedStatus)return{finished:null,blocked:'project-decision-status'}
          }else if(opts.materialDecision||pc.status||pc.artifacts?.length)return{finished:null,blocked:'project-plan-only'}
          try{
            const current=artifactState(p,sp),writes=['draft','revise'].includes(admitted.stage)
            if((pc.artifacts||[]).some(rel=>rel!==current.rel))return{finished:null,blocked:'project-artifact-binding'}
            if(!writes&&!artifactEvidenceMatches(sp,current.rel,admitted.artifact.evidence))return{finished:null,blocked:'project-artifact-conflict'}
            if((writes||admitted.stage==='close')&&current.body!=='# '+String(p.title||'作品')+'\n\n'+decisions.render(checkedDecision,p.materialSnapshot).trim()+'\n')return{finished:null,blocked:'project-decision-uncommitted'}
          }catch{return{finished:null,blocked:'project-artifact-unavailable'}}
        }
      }
      if (opts?.materialDecision) {
        const input = materials.validate(p?.materialSnapshot, { project:p, roleId:opts.roleId, workspace:wsDirOf(), space:sp })
        if (!input.ok) return { finished:null, blocked:input.reason }
        const checked = checkedDecision?{ok:true,decision:checkedDecision}:decisions.validate(opts.materialDecision, p.materialSnapshot, p.type, opts.materialDecision.stage)
        if (!checked.ok) return { finished:null, blocked:checked.reason }
        state.active.materialDecision = checked.decision
        const history=state.active.materialDecisionHistory||[]
        const key=digest(JSON.stringify(checked.decision))
        if(!history.some(x=>x.stage===checked.decision.stage&&x.inputSha256===checked.decision.inputSha256&&x.digest===key)){
          history.push({stage:checked.decision.stage,inputSha256:checked.decision.inputSha256,digest:key,decision:JSON.parse(JSON.stringify(checked.decision))})
          state.active.materialDecisionHistory=history
        }
      }
      const r = recordLifecycle(state, pc.clean || line, pc, now(), {
        controlOnly,
        verify: (rel) => (typeof d.verifyArtifact === 'function') ? !!d.verifyArtifact(sp, rel) : false
      }, log)
      if(admitted&&state.active){
        // A missing-artifact recovery did draft work, regardless of the old
        // counter. Resume with comparison, not a premature close.
        state.active.stageIdx=['plan','draft','reread','revise','close'].indexOf(admitted.stage)+1
      }
      if(r.finished && opts?.roleId){
        try{
          const snapshot=require('./activity').artifactSnapshot
          const artifacts=r.finished.artifacts.map(a=>snapshot(path.join(sp,a.path),sp))
          if(!artifacts.length)throw Error('no-final-artifact')
          r.finished.roleId=String(opts.roleId);r.finished.workspace=path.resolve(wsDirOf());r.finished.artifactRevisions=artifacts
          r.finished.completionRevision=completionRevision(r.finished)
        }catch(e){state=before;return{finished:null,blocked:'final-artifact:'+e.message}}
      }
      if(materialProject&&!controlOnly){
        const scope={project:p,roleId:opts.roleId,workspace:wsDirOf(),space:sp}
        if(p.materialSnapshot){const input=materials.validate(p.materialSnapshot,scope);if(!input.ok){state=before;return{finished:null,blocked:input.reason}}}
        // Verify once more after injected filesystem callbacks and before save.
        try{const current=artifactState(p,sp);if(checkedDecision&&['draft','revise','close'].includes(admitted.stage)?current.body!=='# '+String(p.title||'作品')+'\n\n'+decisions.render(checkedDecision,p.materialSnapshot).trim()+'\n':!artifactEvidenceMatches(sp,current.rel,admitted.artifact.evidence)){state=before;return{finished:null,blocked:'project-artifact-conflict'}}}catch{state=before;return{finished:null,blocked:'project-artifact-unavailable'}}
      }
      const savedExactly=()=>{try{return fs.readFileSync(fileOf(wsDirOf()),'utf8')===JSON.stringify(state)}catch{return false}}
      // A rename may succeed while its immediate confirmation fails. Adopt
      // only an independent exact readback, never a guessed success/retry.
      const committed=commit()
      if(!savedExactly()){state=before;return{finished:null,blocked:committed?'project-readback-failed':'project-save-failed'}}
      if(r.finished && opts?.roleId && !load(wsDirOf()).done.some(p=>p.id===r.finished.id&&p.completionRevision===r.finished.completionRevision)){
        state=before;return{finished:null,blocked:'project-readback-failed'}
      }
      stageAdmission=null
      if (r.finished) log('[projects] 项目收尾：《' + r.finished.title + '》')
      if (r.abandoned) log('[projects] 项目放弃：《' + r.abandoned.title + '》')
      if (r.event) log('[projects] 项目' + r.event + '：现在《' + (state.active ? state.active.title : '（已收）') + '》')
      if (r.event && r.event !== '继续' && typeof d.onEvent === 'function') {
        const title = r.finished ? r.finished.title : (r.abandoned ? r.abandoned.title : (state.active ? state.active.title : ''))
        try { if (title) d.onEvent(r.event, title) } catch { }
      }
      // 0.46.72 作品交付：真完成（硬闸过了、有真实成果文件）→ 通知宿主送到主人看得见的地方
      if (r.finished && typeof d.onDeliver === 'function') {
        try { d.onDeliver(r.finished, sp) } catch { }
      }
      emitSync()
      return r
    },
    /** 0.46.71 宿主启动时回填一次进展笔记（否则要等到下一场活动才有文件） */
    sync () { ensureState(); emitSync() },
    /** 搁置/放弃项目的未竟方向，供选题池尾部（goals 仍是最高优先） */
    extras () {
      ensureState()
      const out = []
      if (state.active && state.active.status === 'paused') {
        out.push('把搁置的《' + state.active.title + '》捡起来看看还想不想做')
      }
      for (const dn of (state.done || []).slice(0, 2)) {
        if (dn.outcome === 'abandoned') out.push('《' + dn.title + '》当时放着了，现在有新想法可以换个弄法')
      }
      return out
    },
    reset () { state = null },
    status () { return statusOf(ensureState()) },
    /** 0.89.0 A2：他对某个成果的明确评价落账（liked/criticized）。
     *  只作用于**已收尾**的项目（done 里最近同名那个）或当前 active；评价要跟着
     *  成果走，下一个项目选题偏置与回味都从这里读。历史保留，可再评价覆盖。 */
    feedback (title, kind, o) {
      ensureState()
      const opt = o || {}
      const t = Number(opt.now) || Date.now()
      const k = kind === 'liked' || kind === 'criticized' ? kind : ''
      if (!k) return { ok: false, why: 'bad-kind' }
      const name = String(title || '').trim()
      let target = null
      if (name) {
        const hits = (state.done || []).filter((x) => x.title === name)
        target = hits.length ? hits[0] : null
        if (!target && state.active && state.active.title === name) target = state.active
      } else {
        /* 没点标题：落到最近一个交付的成果（「你写的东西真不错」） */
        const delivered = (state.done || []).filter((x) => x.outcome === 'delivered' || x.outcome === 'finished')
        target = delivered[0] || (state.active && state.active.status !== 'paused' ? state.active : null)
      }
      if (!target) return { ok: false, why: 'no-project' }
      target.feedback = { kind: k, at: t, evidence: String(opt.evidence || '').slice(0, 120) }
      target.updatedAt = t
      save(wsDirOf(), state)
      log('[projects] 成果反馈：' + k + ' 《' + target.title + '》')
      return { ok: true, title: target.title, kind: k }
    },
    /** 0.89.0 A2：只读——最近成果的反馈（echoHint 回味/退位用） */
    lastFeedback () {
      ensureState()
      for (const d of (state.done || [])) {
        if (d.feedback && (d.feedback.kind === 'liked' || d.feedback.kind === 'criticized')) {
          return { title: d.title, kind: d.feedback.kind, at: Number(d.feedback.at) || 0 }
        }
      }
      return null
    },
    /** 0.87.0：只读的完整项目对象（深拷贝——调用方改不到权威状态）。
     *  小屏写作场要靠它拿 steps / noteIdx / notes / artifacts 才能推进具体事项，
     *  statusOf() 只给计数，不够用。 */
    active () {
      ensureState()
      try { return state.active ? JSON.parse(JSON.stringify(state.active)) : null } catch { return null }
    },
    /**
     * 给确定性成果反馈提取器的有限标题索引：当前项目优先，其次是最近完成/交付的作品。
     * 只返回标题，不把整份项目历史注入聊天；旧作品仍由 projects.feedback 按标题落账。
     */
    recentTitles (limit = 4) {
      ensureState()
      const max = Math.max(0, Math.min(8, Number(limit) || 0))
      if (!max) return []
      const out = []
      if (state.active && state.active.title) out.push(String(state.active.title))
      const done = (state.done || [])
        .filter((x) => x && x.title && ['finished', 'delivered'].includes(x.outcome))
        .slice()
        .sort((a, b) => (Number(b.finishedAt) || 0) - (Number(a.finishedAt) || 0))
      for (const item of done) {
        if (out.length >= max) break
        const title = String(item.title)
        if (!out.includes(title)) out.push(title)
      }
      return out
    },
    /** 0.47.0 陪伴感 2.0 ③共同生活的痕迹（§5.15）：给对话链一句「项目回响」——
     *  进行中的项目 + 最新成果，或最近交付的一件。没有就空串（绝不硬提）。
     *  与 block()（自主活动选题注入）分开：这口气是对主人说的，不是给她自己的。 */
    // A direct related question may concern an archived project while another is active.
    // Resolve against each candidate's own subject; never let the active project's gate
    // hide an explicitly named completed or abandoned work item.
    echoHintForQuery (query) {
      ensureState()
      const text=String(query||'').trim()
      if(!text)return ''
      const subject=require('./subject')
      const at=now()
      const active=state.active&&state.active.title?state.active:null
      const done=(state.done||[]).filter(x=>x&&x.title&&['finished','delivered','abandoned'].includes(x.outcome))
        .slice().sort((a,b)=>(Number(b.finishedAt)||0)-(Number(a.finishedAt)||0))
      const candidates=active?[active,...done]:done
      const target=candidates.find(p=>subject.relates(text,subject.snapshot({project:p,now:at})))
      if(!target)return ''
      const base=p=>String(p||'').split(/[\\/]/).pop()
      const activeNow=target===active
      const status=activeNow
        ? target.status==='paused'?'你暂时搁置了':'你手头正在推进'
        : target.outcome==='abandoned'?'你后来放下了': '你之前完成过'
      const summary=String(target.summary||(target.notes||[]).slice(-1)[0]||'').trim().slice(0,120)
      const arts=Array.isArray(target.artifacts)?target.artifacts:[]
      const artifact=arts.length?base(arts[arts.length-1].path):''
      const feedback=target.feedback?.kind==='liked'?'（你之前说过喜欢它）'
        :target.feedback?.kind==='criticized'?'（你之前指出过需要改进）':''
      return '【相关项目回响】'+status+'《'+String(target.title).slice(0,TITLE_CAP)+'》'
        +(summary?'，当时记下：'+summary:'')
        +(artifact?'，留下的成果是「'+artifact+'」':'')
        +feedback+'。这是她自己的项目记录；只在当前提问相关时接续，不把它说成共同完成。'
    },
    echoHint () {
      ensureState()
      const base = (p) => String(p || '').split(/[\\/]/).pop()
      const a = state.active
      if (a && a.status !== 'paused' && a.title) {
        const arts = Array.isArray(a.artifacts) ? a.artifacts : []
        const last = arts.length ? arts[arts.length - 1] : null
        return '你手头有个小项目《' + a.title + '》' +
          (last ? '，已经做出了「' + base(last.path) + '」' : '，还没动出东西来') +
          '——只在他正在聊的话题跟这个相关时才提；他在聊别的，就一句都不要提，别把这当成汇报素材。'
      }
      const done = (state.done || []).filter((x) => x.outcome === 'delivered' || x.outcome === 'finished')
      const lastDone = done.sort((a,b)=>(Number(b.finishedAt)||0)-(Number(a.finishedAt)||0))[0]
      if (lastDone && lastDone.title) {
        /* 0.89.0 A2：被批评过的成果**退位**——不主动提（他直接问起才轮到它说话）；
           被喜欢的可以自然回味一句（来源是真实反馈，不是硬塞）。
           delivered = 已分享过的；finished = 真做完的——两类都是真实成果。 */
        if (lastDone.feedback && lastDone.feedback.kind === 'criticized') return ''
        return '你最近做成过《' + lastDone.title + '》' +
          (lastDone.feedback && lastDone.feedback.kind === 'liked' ? '（他上次说喜欢这个）' : '') +
          '——只在他聊到相关话题时顺口提一句，聊别的就别提。'
      }
      return ''
    }
  }
}

function completionRevision(p){return digest(JSON.stringify({id:p.id,revision:p.revision,roleId:p.roleId,workspace:p.workspace,outcome:p.outcome,finishedAt:p.finishedAt,artifacts:p.artifactRevisions,...(p.materialSnapshot?{materialInput:digest(JSON.stringify(p.materialSnapshot))}:{}),...(p.materialDecision?{materialDecision:digest(JSON.stringify(p.materialDecision))}:{}),...(p.materialDecisionHistory?.length?{materialDecisionHistory:digest(JSON.stringify(p.materialDecisionHistory))}:{}),...(p.materialHistory?.length?{materialHistory:digest(JSON.stringify(p.materialHistory))}:{}),...(p.materialOutputId?{materialOutputId:p.materialOutputId}:{})}))}
function completionEvidence(done){
 if(!done?.completionRevision)return null
 return{type:'project-complete',source:'projects-record',projectId:done.id,projectRevision:done.completionRevision,revision:done.revision,finishedAt:done.finishedAt,roleId:done.roleId,workspace:done.workspace,artifacts:done.artifactRevisions}
}
function completionArtifactValid(artifact,bounded){
 try{
  if(!artifact||!path.isAbsolute(artifact.root||'')||!path.isAbsolute(artifact.path||'')||!Number.isSafeInteger(artifact.bytes)||artifact.bytes<=0||(bounded&&artifact.bytes>400*1024)||!/^[a-f0-9]{64}$/.test(artifact.sha256||''))return false
  // All completion consumers share this check. Reject replaced roots, parent
  // directories and files before any artifact bytes can enter a projection.
  return artifactEvidenceMatches(artifact.root,path.relative(path.resolve(artifact.root),path.resolve(artifact.path)),{exists:true,bytes:artifact.bytes,mtime:artifact.mtime,sha256:artifact.sha256})
 }catch{return false}
}
function validCompletion(p,e){
 try{
  if(e?.type!=='project-complete'||e.source!=='projects-record'||!p.goal?.projectId||e.projectId!==p.goal.projectId||e.roleId!==p.roleId||path.resolve(e.workspace)!==path.resolve(p.workspace))return false
  const state=load(p.workspace),done=state.done.find(d=>d.id===e.projectId&&d.completionRevision===e.projectRevision&&d.revision===e.revision)
  return !!done&&done.outcome==='finished'&&completionRevision(done)===e.projectRevision&&done.roleId===p.roleId&&path.resolve(done.workspace)===path.resolve(p.workspace)&&done.artifactRevisions?.length>0&&done.artifactRevisions.every(a=>completionArtifactValid(a,require('./projectMaterials').requires(done.type)))&&JSON.stringify(e.artifacts)===JSON.stringify(done.artifactRevisions)
 }catch{return false}
}
module.exports = { completionEvidence, validCompletion,
  NOTE_CAP, DONE_CAP, TITLE_CAP, MOOD_CAP, ARTIFACT_CAP,
  TYPES, TYPE_WEIGHTS, NEEDS_FILE_TYPES, TYPE_TEMPLATES, FEEDBACK_TTL_MS,
  load, save, normalize, pickType, typeBiasOf, newProject, ensure, blockOf, note, parseClose,
  finishProject, pauseProject, resumeProject, redirectProject, abandonProject,
  recordLifecycle, statusOf, create
}
