'use strict'
/**
 * activityPick — 她下一场做什么（任务书阶段 4「活动有延续」的唯一入口）
 *
 * 阶段 0~3 的现状：stageRunner.pickScene 里是四个 `Math.random()` 区间
 * （bili 38% / files 24% / write 26% / daze 12%），外加一处「上一场被打断且不到
 * 2 小时、六成概率回去接着做」。也就是说：
 *   · 「写到一半」能不能接上，靠掷骰子；
 *   · 她近期真投入过什么（连着写了几天手记、连着看某个 UP）完全不影响选择；
 *   · 做了一半又不做了，没有「放弃」这个动作，只有下一次随机换台。
 *
 * 本模块按任务书的优先级给一个明确答案：
 *   1 resume    适合恢复的未完成活动（有真实进展 + 未过期）
 *   2 interest  她近期有实际投入的兴趣/目标（最近几天真写过/真看过）
 *   3 env       当前环境适合的轻量活动（夜里/游戏/忙碌 → 发呆；否则按权重）
 *   4 explore   少量新的探索（低概率，且只在没有更好选择时）
 *
 * 另外提供 shouldAbandon：搁太久的暂停要有明确收尾（记录理由），
 * 不能让一个旧任务把她永久锁住——「允许兴趣变化和主动放弃」。
 *
 * 纯函数：随机数、时钟、历史全部注入，单测不靠碰运气。
 */

const SCENE_KINDS = ['write', 'files', 'bili', 'daze', 'cook']
const RESUME_KINDS = ['write', 'files', 'bili', 'cook']
/* 值得恢复的时间窗：3 天内。比 activity.STALE_MS（12h，用于「多久算失联」）宽——
 * 隔一天接着写是生活，隔一周再回去是考古。 */
const RESUME_FRESH_MS = 3 * 24 * 3600 * 1000
/* 超过这个时长还停着：明确放弃（记录理由），别永久挂着 */
const ABANDON_MS = 3 * 24 * 3600 * 1000
/* 兴趣窗：最近 3 天里真投入过（写过/看过，不是只翻标题） */
const INTEREST_WINDOW_MS = 3 * 24 * 3600 * 1000
const EXPLORE_RATE = 0.08
/* 「新材料」：她地盘里 48 小时内新增/改过的文件 */
const NEW_MATERIAL_MS = 48 * 3600 * 1000
const MATERIAL_RETRY_MS = 20 * 60 * 1000
/* 环境权重（白天、不在游戏、没有更好的事时）：保留原来「偏好看、其次写字」的手感 */
const ENV_WEIGHTS = [['bili', 0.38], ['write', 0.26], ['files', 0.24], ['daze', 0.12]]

const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0)
const txt = (v) => String(v == null ? '' : v).trim()

function kindLabel (kind) {
  return ({ cook:'模拟做饭', write: '写字', files: '翻自己的文件夹', bili: '刷B站', daze: '发呆' })[kind] || '做自己的事'
}

/** 有真实进展的暂停才值得接（一片空白接回去=反复开同一个头） */
function hasProgress (p) {
  if (!p) return false
  const t = txt(p.progress && p.progress.text)
  return !!(t || txt(p.nextStep))
}

function pausedAgeMs (p, now) {
  const sincePause = Math.max(0, now - num(p && p.updatedAt))
  const offline = String(p && p.pauseWhy) === 'app-restart'
    ? Math.max(0, num(p.offlineMs))
    : 0
  return sincePause + offline
}

/**
 * 恢复候选：停着、有进展、没搁太久、不是发呆。
 * app-restart 也允许接（任务书阶段 2：重启后确认后续接；关机那段不补造经历）。
 */
function resumeCandidate (p, now) {
  if (!p || p.status !== 'paused') return null
  const kind = String(p.kind || '')
  if (!RESUME_KINDS.includes(kind)) return null
  // Material work has its own source/result contract. A failed renderer line
  // is not proof of progress; the bounded material decision below owns resume.
  if (p.goal?.type === 'material-reading') return null
  if (!hasProgress(p)) return null
  const age = pausedAgeMs(p, now)
  if (age > RESUME_FRESH_MS) return null
  return p
}

/**
 * 兴趣候选：最近几天真投入过的类型里，取「最近一次投入」的那个。
 * 只认有深度的事实（written/watched/skimmed），listed（只翻了标题）不算投入。
 * @param {Array} history [{kind, depth, status, at}]
 */
function interestCandidate (history, now) {
  const rows = (Array.isArray(history) ? history : [])
    .filter((r) => r && RESUME_KINDS.includes(String(r.kind)))
    .filter((r) => ['written', 'watched', 'skimmed'].includes(String(r.depth || '')))
    .filter((r) => String(r.status || '') === 'done')
    .filter((r) => now - num(r.at) <= INTEREST_WINDOW_MS)
    .sort((a, b) => num(b.at) - num(a.at))
  return rows.length ? rows[0] : null
}

/** 最近做过的类型（避免连着三场都刷 B 站） */
function repeatCount (lastKinds, kind) {
  const list = Array.isArray(lastKinds) ? lastKinds.filter(Boolean) : []
  let n = 0
  for (let i = list.length - 1; i >= 0 && n < 3; i--) {
    if (String(list[i]) === kind) n++
    else break
  }
  return n
}

function pickEnv (o, rand) {
  /* 连击三场同类：权重压到几乎为 0（第三轮 A3「避免一旦写过就持续写作」）。
     不是硬禁——留 5% 的手感，避免变成「绝不可能」，那也是一种机械。 */
  const weights = ENV_WEIGHTS.map(([k, w]) => {
    const n = repeatCount(o.lastKinds, k)
    return [k, n >= 3 ? w * 0.05 : (n >= 2 ? w * 0.5 : w)]
  })
  const total = weights.reduce((a, b) => a + b[1], 0)
  let r = rand() * total
  for (const [k, w] of weights) {
    r -= w
    if (r <= 0) return k
  }
  return weights[weights.length - 1][0]
}

/**
 * 项目类型 → 小屏活动 kind（0.89.0 A1 修订）
 * 以前 organize/collection → 'files'，而 files 场（纯浏览）不推进 projects.stageIdx，
 * 结果这两类项目**永远收不了尾**、只能等 3 天搁置放弃——这不是「类型差异」，是死路。
 * 现在所有类型都走项目场（sceneProjectWrite），阶段差异由 projectWrite 的按类型
 * 阶段表承担（研究=提出问题→记录结论，整理=收集→归档，收集=发现→展示），
 * 产物各自落进 莱莎的笔记/莱莎的整理/莱莎的收藏。
 */
function projectKindOf (p) {
  if(p?.kind==='cook'||p?.type==='cook')return 'cook'
  return 'write'
}

/**
 * 环境硬约束（返工 R2）：夜里/全屏游戏时只做不费神的事。
 * **必须在任何恢复/项目/兴趣判断之前**——旧实现把「恢复」放在最前面，
 * 于是「他全屏打游戏时她接着上次写了一半的字」会被选中（要拉本地模型、要联网）。
 * @returns {{quiet:boolean, why:string}}
 */
function envOf (o) {
  const x = o || {}
  if (x.gaming) return { quiet: true, why: 'gaming' }
  if (x.isNight) return { quiet: true, why: 'night' }
  return { quiet: false, why: '' }
}

/**
 * 「新材料」= 她地盘里最近新增/改过的文件（宿主注入目录项，这里只做判定）。
 * 任务书 R2 要求明确它怎么进入选择：有新材料 → 翻文件这件事有具体由头；
 * 没有新材料 → 回到普通兴趣/环境/休息，不会硬编一个「她在整理」的理由。
 * @param {{files:Array<{name:string, mtime:number}>, now:number, windowMs?:number}} o
 */
function newMaterialOf (o) {
  const x = o || {}
  const list = Array.isArray(x.files) ? x.files : []
  const now = num(x.now) || Date.now()
  const win = num(x.windowMs) || NEW_MATERIAL_MS
  const fresh = list.filter((f) => f && /\.(md|txt|log)$/i.test(String(f.name || '')) &&
    (f.size === undefined || num(f.size) > 0) && now >= num(f.mtime) && now - num(f.mtime) <= win && num(f.mtime) > 0)
  if (!fresh.length) return null
  return { kind: 'files', count: fresh.length, at: Math.max.apply(null, fresh.map((f) => num(f.mtime))) }
}

function materialSourceSame (a, b) {
  return !!(a && b && a.space === b.space && a.relative === b.relative && a.sha256 === b.sha256)
}

/** A deterministic local choice over source snapshots and the existing activity
 * ledger. No inference, second goal store or timer. The host alone certifies a
 * readable source; this function cannot upgrade arbitrary filenames into one. */
function materialChoice (o, now) {
  if (!Array.isArray(o.materials)) return null // legacy callers keep their contract
  const cur = o.current, history = (Array.isArray(o.materialHistory) ? o.materialHistory.slice(0, 400) : (Array.isArray(o.history) ? o.history : []).slice(-120))
  const entries = o.materials.slice(0, 32).filter(m => m && typeof m.relative === 'string' &&
    /^[a-f0-9]{64}$/.test(String(m.sha256 || '')) && num(m.bytes) > 0 && num(m.bytes) <= 256 * 1024 &&
    num(m.mtime) > 0 && num(m.mtime) <= now)
  const materialGoal = cur?.goal?.type === 'material-reading' && cur.goal.version === 1 ? cur.goal : null
  const currentSource = materialGoal && entries.find(m => materialSourceSame(m, materialGoal.source))
  const currentAge = cur ? pausedAgeMs(cur, now) : Infinity
  const sourceRows = source => [cur, ...history].filter(row => row?.goal?.type === 'material-reading' &&
    materialSourceSame(row.goal.source, source))
  const latestResult = source => sourceRows(source).filter(row => row.goal.outcome?.status === 'blocked')
    .sort((a, b) => num(b.goal.outcome.attempts) - num(a.goal.outcome.attempts) ||
      num(b.goal.outcome.retryAt) - num(a.goal.outcome.retryAt))[0]?.goal.outcome
  const sourceBlocked = source => {
    const result = latestResult(source)
    return !!(result && (num(result.attempts) >= 2 || now < num(result.retryAt)))
  }
  const consumed = source => sourceRows(source).some(row => row &&
    (row.goal.outcome?.status === 'read' || (row.status === 'abandoned' && row.abandonWhy === 'user-changed-mind')))
  const coveredSince = o.materialCoveredSince === Infinity ? Infinity : num(o.materialCoveredSince)
  if (materialGoal && cur.status === 'paused' && currentSource && currentSource.mtime > coveredSince && currentAge <= RESUME_FRESH_MS) {
    if (!sourceBlocked(currentSource) && !consumed(currentSource)) return { kind: 'files', tier: 1, why: 'material-resume', resumeFrom: cur,
      material: currentSource, goal: materialGoal, label: '接着读《' + currentSource.relative.slice(0, 60) + '》' }
  }
  if (entries.length && coveredSince === Infinity) return { kind: 'files', tier: 1, why: 'material-history-unavailable', wait: true, label: '等阅读记录恢复后再选择' }
  const choices = entries.filter(m => num(m.mtime) > coveredSince && !consumed(m) && !sourceBlocked(m) && !(materialGoal && materialSourceSame(m, materialGoal.source) &&
    ['paused', 'running'].includes(cur.status))).filter(m => now - num(m.mtime) <= NEW_MATERIAL_MS)
  const tasteRows = (Array.isArray(o.tastes) ? o.tastes : []).filter(t => t?.polarity === 'like' && t.reason)
  const goals = (Array.isArray(o.goals) ? o.goals : []).filter(g => g?.status === 'active' && g.id).slice(0, 12)
  const words = text => String(text || '').replace(/\.(md|txt|log)$/i, '').split(/[\s、，。,.!?！？/\\的]+/).filter(w => w.length >= 2)
  function interest (m) {
    const taste = tasteRows.find(t => ['翻文件', '读文件'].includes(t.what) || words(t.what).some(w => m.relative.includes(w)))
    const goal = goals.find(g => words(g.title).some(w => m.relative.includes(w)))
    return { score: (taste ? 2 : 0) + (goal ? 1 : 0), taste, goal }
  }
  choices.sort((a, b) => interest(b).score - interest(a).score || num(b.mtime) - num(a.mtime) || a.relative.localeCompare(b.relative))
  if (choices.length) {
    const material = choices[0], from = interest(material)
    const motivation = from.taste ? { source: 'own-preference', evidence: String(from.taste.reason).slice(0, 120) }
      : from.goal ? { source: 'own-goal', goalId: String(from.goal.id).slice(0, 80), evidence: String(from.goal.title).slice(0, 80) }
        : { source: 'new-material', evidence: '自己的空间出现尚未读过的非空文本修订' }
    const source = { space: material.space, relative: material.relative, sha256: material.sha256, bytes: material.bytes, mtime: material.mtime }
    const goal = { type: 'material-reading', version: 1, source, motivation,
      expected: 'read-source-excerpt', nextStep: '读取这一修订的开头，记录实际读到的范围',
      persistWhy: '这是尚未处理的具体来源，不因普通新信号重头选择',
      blockOn: ['user-request', 'scope-change', 'source-unavailable', 'resource-gate'],
      reconsiderOn: ['source-content-revision', 'retry-after-20m-once', 'new-material', 'explicit-withdrawal'],
      outcome: { status: 'pending', attempts: num(latestResult(material)?.attempts) } }
    return { kind: 'files', tier: 2, why: 'material-intent', resumeFrom: null, material, goal,
      label: '想读《' + material.relative.slice(0, 60) + '》（' + (from.taste ? '合乎自己的兴趣' : from.goal ? '和手头的目标相关' : '有了新内容') + '）' }
  }
  if (materialGoal && !consumed(materialGoal.source) && ['paused', 'running'].includes(cur.status) && currentAge <= RESUME_FRESH_MS) {
    const result = latestResult(materialGoal.source) || materialGoal.outcome
    const why = !currentSource ? 'material-unavailable' : num(result?.attempts) >= 2 ? 'material-retry-exhausted' : 'material-retry-wait'
    return { kind: 'files', tier: 1, why, wait: true, resumeFrom: null,
      label: '这份材料先放在检查点，等来源变化或允许的重试', retryAt: num(result?.retryAt) }
  }
  return { empty: true }
}

/** 项目的阶段是否已经走到最后一步（允许转移，不等于「完成」） */
function stageSatisfied (p) {
  if (!p) return false
  /* 0.88.0 R2：5 个写作动作走完（stageIdx>=5）才算阶段满足。
     以前写 >=4，于是「改完还没收尾」就被当成可以转移——收尾场反而更容易被跳过。
     老数据没有 stageIdx 时按 noteIdx 推（normActive 已经这么做了）。 */
  return num(p.stageIdx) >= 5
}

/** 已经改完、还差一个收尾（这一步要能**确定地**被选中，否则收尾永远靠碰运气） */
function needsClose (p) {
  if (!p) return false
  if (num(p.stageIdx) < 4) return false
  if (num(p.stageIdx) >= 5) return false
  return Array.isArray(p.artifacts) && p.artifacts.length > 0
}

/**
 * 选下一场。
 *
 * 顺序（返工 R2 重新排过，**环境硬约束在最前**）：
 *   0 环境：夜里/全屏游戏 → 只做轻的（发呆），下面所有分支都绕不过去
 *   1 恢复：有真实进展的暂停活动（阶段已满足的项目不再无限续）
 *   2 项目：手头这件具体的事（未满足）
 *   2.5 收尾：改完了但还没收尾 → 这一场去收尾（确定性的，不掷骰子）
 *   3 新材料：地盘里有最近新增的文件 → 翻文件有具体由头
 *   4 兴趣：近期真投入过的类型（连续同类会被压低，不再无脑接管）
 *   5 探索：低概率换一个最近没怎么做的（**有近期历史时也可达**）
 *   6 环境权重：兜底
 * @param {object} o
 *   now / isNight / gaming / current / history / lastKinds / project / newMaterialFiles / rand
 *   vitalityGate（0.94.0 T 线一）：vitality.gateOf 产出的 {mode,kind,why,label}，
 *   mode=light 时本函数直接返回轻活动（负荷/停滞优先于恢复与项目）。
 *   afterglow（H1.5）：afterglow.build 产出的余温偏向。settle=先一小段轻歇再回去；
 *   open=不临时起意换新花样（跳过 explore，踏实做原本喜欢的/近期投入的）。
 *   环境与负荷检查点在它之前，余温不能推翻夜里/全屏/过载。
 *   attempt（H1.6）：attemptFeedback.build 产出的尝试反馈。hold=true 时这场不选场景，
 *   返回 wait 计划（retryAt 到点才允许再试同一份稿子）；它排在余温之前、硬约束之后。
 * @returns {{kind:string, tier:number, why:string, resumeFrom:object|null, label:string}}
 */
function pick (o) {
  const x = o || {}
  const now = num(x.now) || Date.now()
  const rand = typeof x.rand === 'function' ? x.rand : Math.random
  const cur = x.current || null
  const prj = (x.project && x.project.title) ? x.project : null
  const allowed = kind => kind !== 'write' || x.writeAvailable !== false
  const prjKind = prj ? projectKindOf(prj) : ''
  const satisfied = prj ? stageSatisfied(prj) : false

  /* 0 环境硬约束：先判它，任何恢复路径都不能绕过（任务书 R2） */
  const env = envOf(x)
  if (env.quiet) {
    return {
      kind: 'daze',
      tier: 3,
      why: env.why,
      resumeFrom: null,
      label: env.why === 'night' ? '夜深了，发呆' : '他在全屏，安静待着'
    }
  }

  /* 0.94.0（T 线一）负荷/停滞裁决：vitality.gateOf 产出的 gate 在此裁决
     （唯一入口原则——三条线不各演各的）。检查点转轻 = 已投入一段时间且连续
     缺乏进展，先在安全检查点放下（场景收尾本来就落投影检查点），再做轻的；
     过载同理。依据记在 why/label 里，投影 begin 的 reason 会带上。
     gate 在 env 之后：夜里/全屏本来就只发呆，不需要负荷裁决。 */
  const gate = x.vitalityGate
  if (gate && gate.mode === 'light' && gate.kind) {
    return {
      kind: allowed(gate.kind) ? String(gate.kind) : 'daze',
      tier: 0,
      why: gate.why || 'fatigue-checkpoint',
      resumeFrom: null,
      label: gate.label || '先歇一歇'
    }
  }

  /* H1.6 尝试反馈：这份稿子连着没写成 → 先按真实间隔等待/放缓，不在冷却一到就原样重发。
     wait 计划由 stageRunner 的既有等待分支排期；期间不启动任何场景、不调用模型。
     H1.6-light：连续两次失败（mode=light）不再干等——先去做一场轻的 daze 缓一缓（不调用模型，
     稿子经既有 deferredWrite 指针原样保留）；到 retryAt 后主流程照常 resume 同一份稿子。 */
  const att = x.attempt && typeof x.attempt === 'object' ? x.attempt : null
  if (att && att.hold) {
    if (att.mode === 'light') {
      return {
        kind: 'daze',
        tier: 1,
        why: String(att.why || 'write-backoff-light'),
        resumeFrom: null,
        label: String(att.label || '连着两场没写成，先放慢一点歇口气，过些时候再回来试；稿子还在原处')
      }
    }
    return {
      kind: 'write',
      tier: 0,
      why: String(att.why || 'write-retry-wait'),
      wait: true,
      resumeFrom: null,
      retryAt: Number(att.retryAt) || 0,
      label: String(att.label || '刚才那场没写成，先缓一缓再试')
    }
  }

  /* H1.5 余温：心里那点不痛快还没散 → 这一场先短歇，不硬撑着接项目/恢复。
     只借一场；歇完由 needs.rest 退掉扫兴，下一场按原顺序接着做。 */
  const ag = x.afterglow && typeof x.afterglow === 'object' ? x.afterglow : null
  if (ag && ag.mode === 'settle') {
    return {
      kind: 'daze',
      tier: 1,
      why: 'afterglow-settle',
      resumeFrom: null,
      afterglow: 'settle',
      label: String(ag.label || '刚才那点劲还没缓过来，先安静歇一小会儿')
    }
  }

  /* ① 适合恢复的未完成活动：有真实进展就接，不再掷骰子。
     手头这件事阶段已经满足（收尾也做完了）→ 不再无限续同一件。 */
  if (cur?.status === 'abandoned' && ['user-changed-mind','interest-changed','stale','repeated-failures'].includes(cur.abandonWhy) && repeatCount(x.lastKinds, 'daze') === 0) {
    return { kind: 'daze', tier: 1, why: cur.abandonWhy, resumeFrom: null,
      label: '刚才明确放下了' + kindLabel(cur.kind) + '，先歇一会儿再决定下一件事' }
  }
  const rp = resumeCandidate(cur, now)
  const resumeLocked = !!(rp && ((prj && satisfied && String(rp.kind) === prjKind) ||
    (rp.kind === 'files' && Array.isArray(x.materials))))
  if (rp && !resumeLocked && allowed(rp.kind)) {
    return {
      kind: String(rp.kind),
      tier: 1,
      why: 'resume',
      resumeFrom: rp,
      label: '接着上次：' + kindLabel(rp.kind)
    }
  }

  /* ② 有具体事项、阶段还没满足：这件事优先于泛泛的「最近爱做什么」。 */
  if (prj && !satisfied && allowed(prjKind)) {
    if (needsClose(prj)) {
      return {
        kind: prjKind,
        tier: 1,
        why: 'project-close',
        resumeFrom: null,
        label: '该给《' + String(prj.title).slice(0, 14) + '》收个尾'
      }
    }
    return {
      kind: prjKind,
      tier: 1,
      why: 'project',
      resumeFrom: null,
      label: '接着弄《' + String(prj.title).slice(0, 16) + '》'
    }
  }

  const materialPlan = materialChoice(x, now)
  if (materialPlan && !materialPlan.empty) return materialPlan

  /* ③ 新材料：地盘里最近有新文件 → 翻文件有具体由头（连续翻太多次也要让位） */
  const nm = Array.isArray(x.materials) ? null : newMaterialOf({ files: x.newMaterialFiles, now })
  if (nm && repeatCount(x.lastKinds, 'files') < 2) {
    return {
      kind: 'files',
      tier: 2,
      why: 'new-material',
      resumeFrom: null,
      label: '地盘里新添了 ' + nm.count + ' 个东西，翻翻看'
    }
  }

  /* ④ 探索：**在兴趣之前判**，否则「有近期历史 → 兴趣提前 return」会让探索永远不可达
     （这正是旧实现的缺陷：只提高概率没用，分支根本走不到）。
     目标必须和近期兴趣不同——否则「探索」等于原地不动。 */
  const tasteKinds = { '写字': 'write', '写手记': 'write', '翻文件': 'files', '读文件': 'files', '看视频': 'bili', '刷B站': 'bili' }
  const taste = (Array.isArray(x.tastes) ? x.tastes : []).find(t => t && t.reason &&
    t.polarity === 'like' && tasteKinds[t.what] && allowed(tasteKinds[t.what]) && repeatCount(x.lastKinds, tasteKinds[t.what]) < 2)
  if (taste && !(Array.isArray(x.materials) && tasteKinds[taste.what] === 'files')) return { kind: tasteKinds[taste.what], tier: 2, why: 'own-preference', resumeFrom: null,
    label: '想' + taste.what + '（依据：' + String(taste.reason).slice(0, 80) + '）' }
  const it = interestCandidate(x.history, now)
  const itKind = it && allowed(it.kind) && !(Array.isArray(x.materials) && it.kind === 'files') ? String(it.kind) : ''
  const itRepeated = itKind ? repeatCount(x.lastKinds, itKind) >= 2 : false
  const exploreRate = satisfied ? 0.35 : (itKind ? 0.18 : EXPLORE_RATE)
  /* H1.5：刚被安抚过的余温里不临时起意去换新花样（open 时跳过 explore 掷骰）。 */
  const exploreHit = !(ag && ag.mode === 'open') && rand() < exploreRate
  if (exploreHit) {
    const done = new Set((Array.isArray(x.lastKinds) ? x.lastKinds : []).map(String))
    /* 先挑「最近没怎么做过」的；都被做过也还能挑重复最少的那个（不再是死路） */
    const pool = RESUME_KINDS.filter(k=>allowed(k) && k!=='cook' && !(Array.isArray(x.materials) && k === 'files')) // strict sources cannot be bypassed by random exploration
    let fresh = pool.filter((k) => !done.has(k) && k !== itKind)
    if (!fresh.length) fresh = pool.filter((k) => repeatCount(x.lastKinds, k) < 2 && k !== itKind)
    if (!fresh.length) fresh = pool.filter((k) => k !== itKind)
    if (!fresh.length) fresh = pool.slice()
    const k = fresh[Math.floor(rand() * fresh.length) % fresh.length]
    return { kind: k, tier: 4, why: 'explore', resumeFrom: null, label: '换点没做过的：' + kindLabel(k) }
  }

  /* ⑤ 近期真投入的兴趣：同一类连着做太多次就先放下（不是永禁，是这一场换） */
  if (itKind && !itRepeated) {
    return {
      kind: itKind,
      tier: 2,
      why: 'interest',
      resumeFrom: null,
      label: '最近一直在' + kindLabel(itKind)
    }
  }

  /* ⑥ 当前环境适合的轻量活动（没有新材料、也不探索时的正常一天） */
  const choice = pickEnv(x, rand)
  const k = allowed(choice) ? choice : repeatCount(x.lastKinds, 'bili') < 2 ? 'bili' : 'daze'
  if (k === 'files' && Array.isArray(x.materials)) return { kind: 'daze', tier: 3, why: 'material-wait', resumeFrom: null, label: '暂时没有可读的新来源，安静歇一会儿' }
  return { kind: k, tier: 3, why: 'env', resumeFrom: null, label: kindLabel(k) }
}

/**
 * 这个暂停的活动该不该明确放弃（记录理由；不做成静默遗忘）。
 * 两种放弃：
 *   stale            搁太久（>3 天）
 *   interest-changed 同一种事最近已经放弃过两次——她是真的不想做，不是忘了
 * @returns {{abandon:boolean, why:string, note:string}}
 */
function shouldAbandon (p, o) {
  const x = o || {}
  const now = num(x.now) || Date.now()
  if (!p || p.status !== 'paused') return { abandon: false, why: '', note: '' }
  const kind = String(p.kind || '')
  if (!RESUME_KINDS.includes(kind)) return { abandon: false, why: '', note: '' }
  const hist = Array.isArray(x.history) ? x.history : []
  const gaveUp = hist.filter((r) => r && String(r.kind) === kind && String(r.status) === 'abandoned' &&
    now - num(r.at) <= 7 * 24 * 3600 * 1000).length
  if (gaveUp >= 2) {
    return {
      abandon: true,
      why: 'interest-changed',
      note: '「' + kindLabel(kind) + '」最近连着两次都没接着做——兴趣变了，这件先放下'
    }
  }
  const age = pausedAgeMs(p, now)
  if (age > ABANDON_MS) {
    return {
      abandon: true,
      why: 'stale',
      note: '搁了 ' + Math.max(1, Math.round(age / 86400e3)) + ' 天没再碰，这件事先放下（不是忘了，是不想接着做了）'
    }
  }
  return { abandon: false, why: '', note: '' }
}

module.exports = {
  SCENE_KINDS, RESUME_KINDS, RESUME_FRESH_MS, ABANDON_MS, INTEREST_WINDOW_MS, EXPLORE_RATE, NEW_MATERIAL_MS,
  kindLabel, hasProgress, pausedAgeMs, resumeCandidate, interestCandidate, pick, shouldAbandon,
  projectKindOf, stageSatisfied, needsClose, envOf, newMaterialOf, NEW_MATERIAL_MS,
  materialChoice, materialSourceSame, MATERIAL_RETRY_MS
}
