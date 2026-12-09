'use strict'
/**
 * roleAway —— 角色自己的暂离/回来连续性（0.90.0 DC 任务书 B）
 *
 * 11-18 实锤链：13:40 她在回复里说「我先去吃点东西」——这句话只活在文本里。
 * 16:24 用户问她是不是还在吃，她只能口头圆场；期间自语照旧评论屏幕、桌前活动照跑。
 * 「聊天回复说要去吃饭」和「角色真的暂离」之间没有桥。
 *
 * 设计（任务书 B 逐条对应）：
 *  · 按角色隔离：状态带 roleId——切角色后旧角色的暂离与新角色无关（身份校验）。
 *  · 结构化意图：只有**明确的第一人称暂离**（且已随回复送达）才触发；
 *    设想/回忆/引用/问句/用户自己的离开/小说正文一律不触发（extractAwayIntent 拒绝）。
 *  · 有效期有界：暂离状态自带 expiresAt，到点只把状态变成「可恢复」，
 *    不自动说话——回来怎么开口仍走既有表达候选与节奏裁决。
 *  · 旧回调迟到：begin 返回 token（seq），end 必须带对的角色 + 对的 token，
 *    不匹配一律拒绝——切角色、取消、重启不会误伤新状态。
 *  · 与在场判断分离：roleAway 是**她的**状态，presence 是**用户的**状态，互不赋值。
 *
 * 纯状态机 + 纯文本判读，node:test 可全部直测；接线在 companion/index.js。
 */

/** 暂离种类（决定回来时的续接口吻与自语情境） */
const KINDS = {
  meal: { label: '去吃东西', awayLine: '暂时离开桌前去吃东西了', resume: '吃完回来接着手头的事' },
  errand: { label: '去办点小事', awayLine: '暂时离开桌前办事', resume: '办完事回来接着手头的事' },
  rest: { label: '歇一会儿', awayLine: '离开桌前歇一会儿', resume: '歇够了回来接着手头的事' }
}

/** 默认有界时长：暂离状态最多维持这么久，到点变「可恢复」（不自动说话） */
const DEFAULT_TTL_MS = 45 * 60 * 1000

/** 续接事件（ended）的有界时效：到点安静丢弃——几小时后不得仍注入「你刚回来」（PC06-c） */
const RESUME_TTL_MS = 30 * 60 * 1000
/** 延后计划有界时效：到期安静失效，不自动触发离开或假装做完（E1） */
const PLAN_TTL_MS = 30 * 60 * 1000
/** 续接表达失败后的冷却：期内不再注入（不反复补发），冷却后同一事件还在（没丢） */
const RESUME_RETRY_COOLDOWN_MS = 5 * 60 * 1000

/* 意图提取（纯函数）已上收 awayIntent.js（0.92.0：中日双语 + 标记协议 + 对账）——
 * 这里 re-export 保持既有调用方/测试兼容。 */
const awayIntent = require('./awayIntent')

/**
 * 从**她已送达的回复**里提取第一人称暂离意图（兼容入口；中日双语，见 awayIntent.extract）。
 * @returns {{ ok:true, kind:string, reason:string, promise:string } | { ok:false, why:string }}
 */
function extractAwayIntent (text) {
  return awayIntent.extract(text)
}

/**
 * 纯状态机一跳（可单测）。
 * @param prev {active, roleId, kind, reason, since, expiresAt, seq, ended}
 * @param cmd  {type:'begin'|'end'|'expire'|'userSpoke', roleId, seq, kind, reason, now, why}
 */
function resolve (prev, cmd) {
  const p = prev || { active: false, seq: 0, ended: null, plan: null }
  const now = Number(cmd.now) || 0
  if (cmd.type === 'roleSwitch') {
    return {
      active: false,
      roleId: String(cmd.roleId || ''),
      seq: (Number(p.seq) || 0) + 1,
      ended: null,
      plan: null,
      event: 'role-switch'
    }
  }
  if (cmd.type === 'begin') {
    if (p.active) {
      // 已在暂离：同一角色 → 保持原状（不刷新起始时间，11-18「换说法续命」的教训）；
      // 不同角色 → 身份不符，拒绝。
      return p.roleId === cmd.roleId
        ? { ...p, event: null, why: 'already-away' }
        : { ...p, event: null, why: 'role-mismatch' }
    }
    const k = KINDS[cmd.kind] ? cmd.kind : 'errand'
    return {
      active: true,
      roleId: String(cmd.roleId || ''),
      kind: k,
      reason: String(cmd.reason || '').slice(0, 40),
      since: now,
      expiresAt: now + (Number(cmd.ttlMs) > 0 ? Number(cmd.ttlMs) : DEFAULT_TTL_MS),
      seq: (Number(p.seq) || 0) + 1,
      ended: null,
      plan: null,
      event: 'begin',
      /* 0.92.0（PC01/PC08）：结构化意图携带的续接目标 + 离开前的检查点（宿主现场取，
         模型说了不算；回来时用它核实可恢复性，无进展不虚构「刚才又写了」） */
      resumeGoal: String(cmd.resumeGoal || '').slice(0, 60),
      checkpoint: cmd.checkpoint || null
    }
  }
  if (cmd.type === 'end' || cmd.type === 'expire') {
    if (!p.active) return { ...p, event: null, why: 'not-away' }
    // 身份双校验：角色对 + token 对。旧回调（切角色前的/旧轮的）到这里会被拦下。
    if (cmd.roleId !== undefined && String(cmd.roleId) !== String(p.roleId)) {
      return { ...p, event: null, why: 'role-mismatch' }
    }
    if (cmd.seq !== undefined && Number(cmd.seq) !== Number(p.seq)) {
      return { ...p, event: null, why: 'stale-token' }
    }
    const why = cmd.type === 'expire' ? 'ttl' : String(cmd.why || cmd.type)
    return {
      ...p,
      active: false,
      /* 0.92.0（PC06）：ended 从永久块变成**有身份、有界时效的续接事件**——
         消费/失败/到期三笔都落账；过期安静丢弃，生活本身继续。 */
      ended: {
        at: now,
        why,
        roleId: p.roleId || '',
        awayMs: now - (Number(p.since) || now),
        kind: p.kind,
        reason: p.reason,
        id: 'ra' + (Number(p.seq) || 0) + '-' + now,
        resumeGoal: String(p.resumeGoal || (KINDS[p.kind] || KINDS.errand).resume || ''),
        checkpoint: p.checkpoint || null,
        expiresAt: now + RESUME_TTL_MS,
        consumed: false,
        attempts: 0,
        lastAttemptAt: 0
      },
      event: 'end'
    }
  }
  if (cmd.type === 'userSpoke') {
    if (!p.active) return { ...p, event: null }
    // 他说话：优先回应。只记旗标（该轮回复可自然交代/提前收尾），不立即改状态——
    // 状态收尾仍走 end，保持「只有生命周期收尾才结束」的单一出口。
    return { ...p, userSpokeAt: now, event: null }
  }
  return { ...p, event: null }
}

function create (o) {
  const now = o.now || (() => Date.now())
  const log = o.log || (() => { })
  /** 检查点宿主：begin 时取「离开前在做什么」（0.92.0 PC08）。返回 null/缺省 = 没有可查点。 */
  const checkpointOf = o.checkpoint || (() => null)
  /** 项目可恢复性宿主：续接时核实检查点里的事项还活着吗（PC08-b） */
  const projectAlive = o.projectAlive || (() => true)
  let st = { active: false, seq: 0, ended: null, plan: null }
  /** 场景键消费口：暂离状态进/出都要让自语素材换场景 */
  function keyNow () {
    tickResumeExpire()
    if (!st.active) {
      if (st.ended && !st.ended.consumed) return 'resume:' + st.ended.id
      return ''
    }
    return 'away:' + st.kind + ':' + st.since
  }
  function tickExpire () {
    if (st.active && now() > Number(st.expiresAt)) {
      const prev = st
      st = resolve(st, { type: 'expire', now: now() })
      if (st.event === 'end') {
        log('[roleAway] 暂离到点（' + prev.kind + ' ' + Math.round((st.ended.awayMs || 0) / 60000) + ' 分钟）→ 状态可恢复，不自动说话')
        try { o.onChange && o.onChange('expire', st) } catch { }
        return true
      }
    }
    return false
  }
  /** 续接表到期：安静丢弃（0.92.0 PC06-c——读取与场景键同一时点结算） */
  function tickResumeExpire () {
    if (st.ended && !st.ended.consumed && now() > Number(st.ended.expiresAt)) {
      st = { ...st, ended: null }
      log('[roleAway] 续接事件到期，安静丢弃（生活继续，不再注入「你刚回来」）')
      try { o.onChange && o.onChange('resume-expire', st) } catch { }
      return true
    }
    return false
  }
  /** 延后计划到期：安静清除（未出发不自动变成已完成或暂离） */
  function tickPlanExpire () {
    if (st.plan && now() > Number(st.plan.expiresAt)) {
      st = { ...st, plan: null }
      log('[roleAway] 延后生活计划到期，安静清除')
      try { o.onChange && o.onChange('plan-expire', st) } catch { }
      return true
    }
    return false
  }
  /** 每次取状态前顺手判过期（无独立定时器，读时结算——测试时钟友好） */
  function statusNow () {
    tickExpire()
    tickResumeExpire()
    tickPlanExpire()
    const s = { ...st }
    delete s.event
    delete s.why
    s.key = keyNow()
    return s
  }
  return {
    /** 尝试从一条**已送达**的回复开始暂离；返回 begin 结果或拒绝原因。
     *  0.92.0：intent 可携带 resume（她自己的续接目标）与 checkpoint（宿主现场检查点）。 */
    tryBegin (intent, roleId) {
      if (!intent || !intent.ok) return { ok: false, why: intent ? intent.why : 'no-intent' }
      const prev = st
      st = resolve(st, {
        type: 'begin', roleId, kind: intent.kind, reason: intent.reason, now: now(),
        resumeGoal: intent.resume || '',
        /* 检查点：意图自带（宿主在 classifyReply 后补的）优先，否则取检查点宿主现场 */
        checkpoint: intent.checkpoint || checkpointOf() || null
      })
      if (st.event !== 'begin') return { ok: false, why: st.why || 'not-begun' }
      if (prev.ended) log('[roleAway] 上一段暂离的续接事件被新暂离替换（不复活）')
      log('[roleAway] 暂离开始（' + st.kind + '「' + st.reason + '」' + (intent.promise ? '· ' + intent.promise : '') + (intent.source === 'marker' ? '· 结构化标记' : intent.source === 'nl' && intent.lang === 'ja' ? '· 日语NL' : '') + '）→ 自语换情境、桌前活动留检查点')
      try { o.onChange && o.onChange('begin', st) } catch { }
      return { ok: true, kind: st.kind, seq: st.seq, roleId: st.roleId, since: st.since, expiresAt: st.expiresAt, wasActive: !!prev.active }
    },
    /** 结束暂离（回来自身收尾 / 用户提前 / 切角色）。带身份与 token 校验。 */
    end ({ roleId, seq, why } = {}) {
      st = resolve(st, { type: 'end', roleId, seq, why, now: now() })
      if (st.event !== 'end') return { ok: false, why: st.why || 'not-ended' }
      log('[roleAway] 暂离结束（' + st.ended.why + '，共 ' + Math.round((st.ended.awayMs || 0) / 60000) + ' 分钟）→ 续接事件 ' + st.ended.id + ' 就位（' + Math.round(RESUME_TTL_MS / 60000) + ' 分钟内可续接）')
      try { o.onChange && o.onChange('end', st) } catch { }
      return { ok: true, ...st.ended }
    },
    /** 他说话时调用：记旗标（优先回应），不改状态（0.92.0 PC07：一句消息不再自动收摊） */
    userSpoke () {
      st = resolve(st, { type: 'userSpoke', now: now() })
      return { active: st.active, userSpokeAt: st.userSpokeAt || 0 }
    },
    status: statusNow,
    active () { return statusNow().active },
    keyNow,
    /** 记录延后计划（等会儿去吃/歇一会）：未进入暂离，不刷新或冒充已做完（E1） */
    notePlan (plan, roleId) {
      tickExpire()
      tickPlanExpire()
      if (st.active) return { ok: false, why: 'already-away' }
      const p = plan || {}
      const ts = now()
      st = {
        ...st,
        plan: {
          roleId: String(roleId || ''),
          kind: KINDS[p.kind] ? p.kind : 'errand',
          reason: String(p.reason || '').slice(0, 40),
          resume: String(p.resume || '').slice(0, 60),
          at: ts,
          expiresAt: ts + PLAN_TTL_MS
        }
      }
      log('[roleAway] 记录延后计划（' + st.plan.kind + '「' + st.plan.reason + '」，未出发）')
      try { o.onChange && o.onChange('plan', st) } catch { }
      return { ok: true, plan: { ...st.plan } }
    },
    clearPlan (roleId) {
      if (st.plan && (!roleId || st.plan.roleId === String(roleId))) {
        st = { ...st, plan: null }
        return { ok: true }
      }
      return { ok: false, why: 'no-plan' }
    },
    planNow (roleId) {
      tickPlanExpire()
      if (!st.plan) return null
      if (roleId && st.plan.roleId && st.plan.roleId !== String(roleId)) return null
      return { ...st.plan }
    },
    onRoleSwitch (roleId) {
      st = resolve(st, { type: 'roleSwitch', roleId, now: now() })
      try { o.onChange && o.onChange('role-switch', st) } catch { }
      return { ok: true, seq: st.seq }
    },
    /** 暂离期给自语链的情境块（active 时非空；含「此刻不在桌前」与允许的想法范围） */
    block () {
      const s = statusNow()
      if (!s.active) return ''
      const k = KINDS[s.kind] || KINDS.errand
      const mins = Math.max(1, Math.round((now() - s.since) / 60000))
      return '【你此刻的状态（系统核实的角色叙事，照这个说话）】你不在这块屏幕前——' + k.awayLine +
        '（已经 ' + mins + ' 分钟；「' + String(s.reason || '') + '」是你自己说的）。\n' +
        '这段时间的自语以想法和叙事情境表达：可以想做点省事的、可以还在想刚才的事、可以想着回来后要把什么收个尾；' +
        '也可以完全沉默。\n硬规则：此刻你**看不到**屏幕——绝不评论屏幕上开着什么、他在打什么字、桌面上有什么；' +
        '也不描述你「看见/听到」的任何现实动静；想法和生活叙事可以自然表达，但别把它们写成已经核实的用户经历、持久记忆或真实电脑工具结果。'
    },
    /** 回复链用的情境块（0.92.0 PC07）：暂离中他来消息——先回应，给 ⟦back⟧ 出口 */
    chatBlock ({ includeState = true } = {}) {
      const base = includeState ? this.block() : ''
      if (includeState ? !base : !statusNow().active) return ''
      return (base ? base + '\n' : '') + '他刚刚开口了——先自然回应他这句话：可以边回应边继续待着，也可以表示这就回桌前；' +
        '决定回桌前时在回复的最末尾加上 ⟦back⟧（系统会把暂离收掉），没决定就什么都不用加。'
    },
    /** 续接事件（0.92.0 PC06）：有身份、有界、可消费。
     *  读取只做惰性结算（到期丢弃）；表达成功 consumeResume、失败 markResumeAttempt。 */
    resumeEvent (roleId) {
      tickResumeExpire()
      if (!st.ended || st.ended.consumed) return null
      if (roleId && st.ended.roleId && st.ended.roleId !== String(roleId)) return null
      // 失败冷却：期内不再注入（不反复补发），冷却后同一事件还在
      if (st.ended.attempts > 0 && now() - Number(st.ended.lastAttemptAt || 0) < RESUME_RETRY_COOLDOWN_MS) return null
      return {
        id: st.ended.id,
        roleId: st.ended.roleId || '',
        why: st.ended.why,
        resumeGoal: st.ended.resumeGoal,
        checkpoint: st.ended.checkpoint,
        block: buildResumeBlock(st.ended)
      }
    },
    /** 兼容入口：0.90.0 只返回块文本 */
    resumeBlock () {
      const ev = this.resumeEvent()
      return ev ? ev.block : ''
    },
    /** 续接真的说出口了 → 消费（一次收尾）。事件 ID 不对/已消费 → 拒绝。 */
    consumeResume (id, why) {
      tickResumeExpire()
      if (!st.ended) return { ok: false, why: 'no-resume' }
      if (String(st.ended.id) !== String(id)) return { ok: false, why: 'id-mismatch' }
      if (st.ended.consumed) return { ok: false, why: 'already-consumed' }
      st = { ...st, ended: { ...st.ended, consumed: true, consumedAt: now(), consumedWhy: String(why || 'spoken') } }
      log('[roleAway] 续接 ' + st.ended.id + ' 已表达（' + st.ended.consumedWhy + '）→ 消费，一次收尾')
      try { o.onChange && o.onChange('resume-consumed', st) } catch { }
      return { ok: true, id: st.ended.id }
    },
    /** 续接注入了但没说出去（被咽回/场景变/打断在第一句前）→ 记失败，进冷却 */
    markResumeAttempt (id) {
      if (!st.ended || String(st.ended.id) !== String(id)) return { ok: false, why: 'id-mismatch' }
      st = { ...st, ended: { ...st.ended, attempts: (Number(st.ended.attempts) || 0) + 1, lastAttemptAt: now() } }
      return { ok: true, attempts: st.ended.attempts }
    },
    /** 测试/诊断用 */
    _raw () { return { ...st, ended: st.ended ? { ...st.ended } : null } }
  }

  /** 续接块（0.92.0 PC06/PC08）：带检查点核实与不虚构硬规则 */
  function buildResumeBlock (e) {
    const k = KINDS[e.kind] || KINDS.errand
    const mins = Math.max(1, Math.round((e.awayMs || 0) / 60000))
    const cp = e.checkpoint || null
    const goal = String(e.resumeGoal || k.resume || '')
    let cpLine = ''
    if (cp && cp.note) {
      const alive = !cp.projectId || projectAlive(cp.projectId)
      cpLine = '你离开前的手头事项：「' + String(cp.note).slice(0, 50) + '」。' +
        (alive
          ? '回来先看一眼它现在的样子——它没动过就说没动过，别虚构「刚才又写了/改好了」；期间想到的写法归想法，别登记成文件成果。'
          : '这件事现在好像不在了/被收掉了：别假装它还在推进，自然换点想做的，或者歇一会儿。')
    }
    return '【你刚回来】' + goal + '（刚才' + k.label + '去了约 ' + mins + ' 分钟）。' +
      cpLine +
      '自然接回手头的事就行——一句「歇够了，接着弄」、恢复原来的进度、或先看看刚才做到哪；不用报到，不用宣布「我回来了」。'
  }
}

module.exports = {
  KINDS, DEFAULT_TTL_MS, RESUME_TTL_MS, RESUME_RETRY_COOLDOWN_MS,
  // 0.92.0：意图提取上收 awayIntent（这里 re-export 保持既有调用方/测试兼容）
  ...awayIntent,
  extractAwayIntent, resolve, create
}
