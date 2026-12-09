'use strict'
/**
 * lifeNarrative —— 只读生活叙事投影（E1 统一生活计划、当前状态与回来续接）
 *
 * 原则：
 *  · 纯只读投影：不持有第二份状态 owner，不另写 JSON 台账，不触发副作用。
 *  · 固定优先级：
 *      1. 当前确认的暂离/休息（roleAway.active）
 *      2. 待消费的回来/被召回续接（resumeEvent，按 roleId 隔离）
 *      3. 未过期的延后计划（plan，按 roleId 隔离）
 *      4. 常态在桌前（present）
 *  · 主体边界清晰：用户睡眠（userSleepActive）与角色自身作息/暂离绝不互换。
 */

const SHORT_OR_RETURN_RE = /(?:回来了|吃完了|好了吗|在吗|继续|刚才|那个|吃饭|休息|歇|嗯|哦|你好|早安|晚安|おかえり)/u

function extractTopicTokens (resumeEvent) {
  const tokens = []
  const sources = [
    resumeEvent && resumeEvent.resumeGoal,
    resumeEvent && resumeEvent.checkpoint && resumeEvent.checkpoint.note
  ]
  for (const raw of sources) {
    const text = String(raw || '').trim()
    if (!text) continue
    const matches = text.match(/[\u4e00-\u9fff\u3040-\u30ffA-Za-z0-9]{2,}/g) || []
    for (const m of matches) {
      if (m.length >= 2 && !['正在', '手头', '手头的', '刚才', '接着', '回来', '吃完', '办完', '歇够'].includes(m)) {
        tokens.push(m)
      }
    }
  }
  return Array.from(new Set(tokens))
}

function isTopicShift (userText, resumeEvent) {
  const t = String(userText || '').trim()
  if (!t) return false
  if (t.length < 6 || SHORT_OR_RETURN_RE.test(t)) return false
  const tokens = extractTopicTokens(resumeEvent)
  if (!tokens.length) return false
  return !tokens.some((tok) => t.includes(tok))
}

function matchesRole (item, roleId) {
  if (!item) return false
  if (!roleId || !item.roleId) return true
  return String(item.roleId) === String(roleId)
}

function kindLabel (kind) {
  if (kind === 'meal') return '去吃点东西'
  if (kind === 'rest') return '歇一会儿'
  return '去办点小事'
}

/**
 * 纯只读投影：汇总当前角色的生活阶段与主体边界。
 * 优先级：active away > pending returned/recalled > unexpired plan > present。
 */
function project ({
  roleId = '',
  now = Date.now(),
  roleAwayStatus = null,
  resumeEvent = null,
  plan = null,
  userSleepActive = false,
  userSpokeText = '',
  dailyPhase = 'awake'
} = {}) {
  const rid = String(roleId || '')
  const ts = Number(now) || Date.now()
  const subjects = {
    user: userSleepActive ? 'sleeping' : 'awake',
    role: 'present'
  }

  if (roleAwayStatus && roleAwayStatus.active && matchesRole(roleAwayStatus, rid)) {
    subjects.role = roleAwayStatus.kind === 'rest' ? 'resting' : 'away'
    return {
      roleId: rid,
      stage: 'away',
      subjects,
      dailyPhase: String(dailyPhase || 'awake'),
      suppressDeskActivity: true,
      suppressUnrelatedProactive: true,
      away: roleAwayStatus,
      resume: null,
      plan: null,
      resumeId: '',
      topicShifted: false
    }
  }

  if (resumeEvent && matchesRole(resumeEvent, rid)) {
    const why = String(resumeEvent.why || '')
    const stage = (why === 'user-recall' || why === 'user-corrected') ? 'recalled' : 'returned'
    subjects.role = stage
    return {
      roleId: rid,
      stage,
      subjects,
      dailyPhase: String(dailyPhase || 'awake'),
      suppressDeskActivity: false,
      suppressUnrelatedProactive: false,
      away: null,
      resume: resumeEvent,
      plan: null,
      resumeId: String(resumeEvent.id || ''),
      topicShifted: isTopicShift(userSpokeText, resumeEvent)
    }
  }

  if (plan && matchesRole(plan, rid) && ts <= Number(plan.expiresAt || 0)) {
    subjects.role = 'planned'
    return {
      roleId: rid,
      stage: 'planned',
      subjects,
      dailyPhase: String(dailyPhase || 'awake'),
      suppressDeskActivity: false,
      suppressUnrelatedProactive: false,
      away: null,
      resume: null,
      plan,
      resumeId: '',
      topicShifted: false
    }
  }

  subjects.role = dailyPhase === 'asleep' || dailyPhase === 'sleepy' ? String(dailyPhase) : 'present'
  return {
    roleId: rid,
    stage: 'present',
    subjects,
    dailyPhase: String(dailyPhase || 'awake'),
    suppressDeskActivity: false,
    suppressUnrelatedProactive: false,
    away: null,
    resume: null,
    plan: null,
    resumeId: '',
    topicShifted: false
  }
}

/** 生成统一生活叙事投影块；present 阶段返回空串不占提示预算。 */
function lifeBlock (proj) {
  if (!proj || proj.stage === 'present') return ''
  const userLine = proj.subjects && proj.subjects.user === 'sleeping'
    ? '（主体边界：用户现在处于睡眠时段，不要替用户恢复在场或反过来混成你自己去睡。）\n'
    : ''

  if (proj.stage === 'away' && proj.away) {
    const label = kindLabel(proj.away.kind)
    const reason = String(proj.away.reason || '').trim()
    return userLine +
      '【当前生活状态：暂离中】你此刻暂时离开屏幕前去' + label +
      (reason ? '（「' + reason + '」）' : '') +
      '。可围绕当前生活状态自然表达想法与叙事，也可以完全沉默。此刻你看不到屏幕，绝不评论屏幕上开着什么、他在打什么字、桌面上有什么，也不描述你「看见/听到」的现实动静；不要把生活叙事写成已核实的用户经历、持久记忆或真实电脑工具结果。'
  }

  if (proj.stage === 'planned' && proj.plan) {
    const label = kindLabel(proj.plan.kind)
    const reason = String(proj.plan.reason || '').trim()
    return userLine +
      '【当前生活计划：待办未出发】你刚才提过稍后准备' + label +
      (reason ? '（「' + reason + '」）' : '') +
      '，但此刻你人还在桌前、既没有出发也没有做完这件事。现在正常继续陪他对话，不要误说已经吃完了/已经去过了，也不要强迫自己立刻打断对话离开。'
  }

  if ((proj.stage === 'returned' || proj.stage === 'recalled') && proj.resume) {
    const goal = String(proj.resume.resumeGoal || '').trim()
    const cpNote = String((proj.resume.checkpoint && proj.resume.checkpoint.note) || '').trim()
    const head = proj.stage === 'recalled' ? '你刚被他叫回桌前' : '你刚从刚才的小事回到桌前'
    if (proj.topicShifted) {
      return userLine +
        '【当前生活状态：刚回来（已换新话题）】' + head +
        '。他现在已经顺着新话题在说话了，先自然回应他眼下的话题，不要强行拉回之前的事，也不要因为刚才简短打过招呼就把未完成事项当成已经做完。'
    }
    const topicHint = goal || cpNote
    return userLine +
      '【当前生活状态：刚回来（可自然续接一次）】' + head +
      (topicHint ? '（离开前的线头：「' + topicHint + '」）' : '') +
      '。如果适合这一轮就自然接回一次，别每轮反复报到；寒暄不代表未完事项已经做完。'
  }

  return ''
}

/** 聊天轮次投影块：away 时优先复用带 ⟦back⟧ 出口的 chatBlock，其余阶段复用 lifeBlock。 */
function chatNotice (proj, { roleAwayChatBlock = '' } = {}) {
  if (!proj) return ''
  if (proj.stage === 'away') return String(roleAwayChatBlock || '') || lifeBlock(proj)
  return lifeBlock(proj)
}

module.exports = {
  project,
  lifeBlock,
  chatNotice
}
