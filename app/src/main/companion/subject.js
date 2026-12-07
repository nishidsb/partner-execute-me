'use strict'
/**
 * subject — 「她手头这件事」的唯一描述层（第三轮任务书 主线 A1）
 *
 * ── 为什么要有它 ────────────────────────────────────────────────
 * 在此之前，「她在做什么」在不同出口里是三种说法：
 *   · 活动投影 activity：kind='write' / progress.text='在《小屏幕手记.md》里写了…'
 *   · 跨天项目 projects：title='围绕「雨天」写点自己想写的'、steps[]、noteIdx
 *   · 小屏幕 stage：标题「在自己的小本本上写写字」
 * 三者互不知道对方。于是「她在写什么」在对话里只能答出「在写字」——
 * 没有对象、没有阶段、没有下一步。任务书要求的「具体事项」正是缺这一层。
 *
 * ── 它是什么 ────────────────────────────────────────────────────
 * 一个**只读**快照函数：把 projects.active（有对象、有阶段、有产物）
 * 与 activity.current（有真实进展、有时间）合成一份描述。
 * 不写盘、不裁决、不发消息。谁是权威？
 *   · 对象与阶段 → projects.active（唯一）
 *   · 这一场做到哪 → activity.current.progress（唯一）
 *   subject 只做投影，不产生第二份事实。
 *
 * ── 谁用 ────────────────────────────────────────────────────────
 *   · stageRunner：小屏标题、写作提示词、活动投影的 subject/step 字段
 *   · index.js：对话注入行（她答得出「我在写《X》，卡在这一步」）
 *   · activityPick：判断「这个阶段是不是已经满足」→ 允许转移
 */

/** 项目类型 → 活动 kind（小屏幕/注意力都用这套 kind 词） */
const KIND_OF_TYPE = {
  writing: 'write',
  research: 'write',
  conceive: 'write',
  collection: 'files',
  organize: 'files'
}

/** 把项目标题变成可做文件名的短名：去标点、压空白、限长，空则给兜底 */
function slug (title, fallback) {
  const s = String(title || '')
    .replace(/[\\/:*?"<>|\r\n\t]/g, ' ')
    .replace(/[《》「」『』（）()【】[\]]/g, '')
    .replace(/\s+/g, '')
    .trim()
    .slice(0, 24)
  return s || String(fallback || '未命名')
}

/** 当前步骤（projects.steps + noteIdx）；越界时钳到末步，不返回空 */
function stepOf (project) {
  const a = project || {}
  const steps = Array.isArray(a.steps) ? a.steps : []
  if (!steps.length) return { index: 0, total: 0, text: '', done: false }
  const i = Math.max(0, Math.min(Number(a.noteIdx) || 0, steps.length - 1))
  return { index: i, total: steps.length, text: String(steps[i] || ''), done: false }
}

/** 最后一条真实进展（projects.notes 尾条）；没有就空 */
function lastNoteOf (project) {
  const notes = (project && Array.isArray(project.notes)) ? project.notes : []
  return notes.length ? String(notes[notes.length - 1] || '').slice(0, 160) : ''
}

/** 最后一件真实产物（projects.artifacts 尾条）；没有就 null */
function lastArtifactOf (project) {
  const arts = (project && Array.isArray(project.artifacts)) ? project.artifacts : []
  const x = arts.length ? arts[arts.length - 1] : null
  if (!x) return null
  if (typeof x === 'string') return { path: x, at: 0 }
  return { path: String(x.path || ''), at: Number(x.at) || 0 }
}

/**
 * 统一快照。
 * @param {object} o
 *   project   projects.active（可为空）
 *   activity  activity.current()（可为空）
 *   now       当前时刻
 * @returns {object} 永远返回一个对象；没事可做时 empty=true
 */
function snapshot (o) {
  const x = o || {}
  const p = x.project && typeof x.project === 'object' ? x.project : null
  const act = x.activity && typeof x.activity === 'object' ? x.activity : null
  const now = Number.isFinite(Number(x.now)) ? Number(x.now) : Date.now()

  if (p && p.title) {
    const step = stepOf(p)
    const art = lastArtifactOf(p)
    const prog = (act && act.progress && act.progress.text) ? String(act.progress.text).slice(0, 160) : ''
    return {
      empty: false,
      source: 'project',
      key: 'proj:' + String(p.title).slice(0, 40),
      title: String(p.title),
      short: slug(p.title, '作品'),
      kind: KIND_OF_TYPE[p.type] || 'write',
      type: String(p.type || ''),
      status: String(p.status || 'active'),
      why: String(p.why || ''),
      step,
      steps: Array.isArray(p.steps) ? p.steps.slice() : [],
      lastProgress: prog || lastNoteOf(p),
      nextStep: step.text,
      artifact: art,
      changedAt: Number(p.updatedAt) || 0,
      /* 阶段是否已经走到末步——「满足」不等于「完成」，
         完成由 projects 的硬闸判（有真实成果文件）。
         0.88.0 R2：口径与 activityPick 统一到 stageIdx>=5（5 个写作动作走完）。
         老数据没有 stageIdx 时退回「笔记步数走满」这个保守判据。 */
      stageSatisfied: (() => {
        const si = Number(p.stageIdx)
        if (Number.isFinite(si)) return si >= 5
        return step.total > 0 && step.index >= step.total
      })(),
      ageMs: Math.max(0, now - (Number(p.updatedAt) || 0))
    }
  }

  /* 没有项目：退回活动投影（她可能只是在刷 B 站/翻文件/打盹） */
  if (act && act.kind) {
    const kind = String(act.kind)
    const prog = (act.progress && act.progress.text) ? String(act.progress.text).slice(0, 160) : ''
    return {
      empty: true,
      source: 'activity',
      key: 'act:' + String(act.activityId || kind),
      title: String(act.kindLabel || ''),
      short: '',
      kind,
      type: '',
      status: String(act.status || ''),
      why: String(act.reason || ''),
      step: { index: 0, total: 0, text: String(act.nextStep || '') },
      steps: [],
      lastProgress: prog,
      nextStep: String(act.nextStep || ''),
      artifact: act.artifactRef ? { path: String(act.artifactRef.path || ''), at: Number(act.artifactRef.mtime) || 0 } : null,
      changedAt: Number(act.updatedAt) || 0,
      stageSatisfied: false,
      ageMs: Math.max(0, now - (Number(act.updatedAt) || 0))
    }
  }

  return {
    empty: true, source: '', key: '', title: '', short: '', kind: '', type: '',
    status: '', why: '', step: { index: 0, total: 0, text: '' }, steps: [],
    lastProgress: '', nextStep: '', artifact: null, changedAt: 0,
    stageSatisfied: false, ageMs: 0
  }
}

/**
 * 一句中文描述（给对话上下文用）。
 * 只在有真实内容时返回；没有对象就返回 ''（绝不硬编一句「我在忙」）。
 */
function lineOf (snap) {
  const s = snap || {}
  if (!s.title) return ''
  const step = s.step && s.step.text ? String(s.step.text) : ''
  const prog = String(s.lastProgress || '').trim()
  let out = '你手头在做《' + s.title + '》'
  if (step) out += '，现在这一步是「' + step + '」'
  else if (prog) out += '：' + prog
  if (prog && step) out += '（刚做到：' + prog + '）'
  return out
}

/** 小屏标题：让人一眼看出她在做什么具体的事 */
function stageTitleOf (snap) {
  const s = snap || {}
  if (!s.title) return ''
  if (s.step && s.step.total) {
    return '在弄《' + s.short + '》· ' + (s.step.index + 1) + '/' + s.step.total
  }
  return '在弄《' + s.short + '》'
}

/* ---------------- 0.88.0 R6：话题相关门（纯函数） ---------------- */

/* 他没点名、但明显在问她「手头的事」的通用说法——这种时候必须让她接得上（门要开） */
/* 0.89.0 D2 收紧：删掉「写的」「文章」两个过宽词——「我写的报告」「转发一篇
   文章」都会误中，把无关话题的项目素材硬塞进回响块。确定性相关门不足时
   宁可关闭（任务书 D2 原话），不留这两个词。 */
const GENERIC_ASK_RE = /(稿子|稿件|作品|写到哪|写到什么|最近写|改完|改到|改到哪|在写|那篇|这篇|项目|小本|本本|手账|在忙|忙什么|在干嘛|在做什么|弄什么|做到哪)/u

/** 标题/文件名拆词：去掉《》「」和虚字，剩下的每个词都算一个接点 */
function wordsOf (s) {
  return String(s || '')
    .replace(/\.md$|\.txt$/i, '')
    .split(/[《》「」『』·、,，。！？!?\s/的上的一了呢]/)
    .map((x) => x.trim())
    .filter((x) => x.length >= 1)
}

/**
 * 他这句话是否碰到她手头的那件事。
 * R6 实锤：4B 本地模型扛不住「在场即使用」——项目素材块只要进了上下文，
 * 聊午饭也会把《窗台上的灰》硬塞进来。措辞护栏（「别硬提」）压不住小模型，
 * 所以做成确定性的事：无关话题时素材块根本不进聊天上下文。
 * 这不是保守封口：通用问法（稿子/写到哪/那篇…）和标题里任何一个词
 * 出现在他这句话里，门都开。
 */
function relates (text, snap) {
  const t = String(text || '')
  if (!t) return false
  if (GENERIC_ASK_RE.test(t)) return true
  const s = snap || {}
  if (s.empty || !s.title) return false
  const words = wordsOf(s.title)
  const art = wordsOf(String(s.artifact || '').split(/[\\/]/).pop())
  for (const w of words) if (w && t.includes(w)) return true
  for (const w of art) if (w.length >= 2 && t.includes(w)) return true
  return false
}

module.exports = {
  KIND_OF_TYPE, slug, stepOf, lastNoteOf, lastArtifactOf,
  snapshot, lineOf, stageTitleOf, relates, GENERIC_ASK_RE, wordsOf
}
