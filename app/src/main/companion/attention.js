'use strict'
/**
 * attention — 她此刻的注意力在哪（任务书阶段 4「身体有原因」的唯一裁决入口）
 *
 * 阶段 0 审计出的问题：身体表现有三套来源各说各话——
 *   · 渲染层听音时随机点头（20% 骰子，和她是不是真在听无关）
 *   · 台词里的【动作】标记（模型随手写，可能在她睡着/正在听时来个转身）
 *   · 家具打盹/坐着/走动的姿态状态机
 * 没有一处知道「她现在该是听、想、忙、写还是休息」，于是姿态会冲突：
 * 她正在听你说话，身体却在做上一条回复留下的动作；你打断她以后，
 * 排队里的旧动作过几秒又自己演一遍。
 *
 * 本模块只做一件事：把事实（他在说话 / 正在生成 / 手上在做什么 / 在休息）
 * 收敛成**一个**注意力状态，并给出该状态下唯一允许的身体动作。
 *   listening 他在说（最高优先：先听完再反应）
 *   thinking  正在想怎么回
 *   tooling   手上在操作（浏览器/自由活动这类键鼠活）
 *   writing   在小屏里读/写
 *   resting   睡着/窝着/晚安静默
 *   idle      普通待机（不加戏，保留原有细微随机变化）
 *
 * 纯函数，不持状态、不发消息、不碰渲染。时序（cooldown/去重）由调用方给。
 * 动作词是渲染层认的语义词（nod/think），不是骨架动画名。
 */

const RANK = {
  listening: 8,   // 他在说：先听完，任何自己的事都让位
  speaking: 7,    // 她正在说：话没说完不切姿态（但会被他打断）
  thinking: 6,    // 等首字/组织回应
  tooling: 5,     // 手上在操作（浏览/自由活动）
  reading: 4,     // 在读东西（看视频/翻文件）
  writing: 4,     // 在写东西
  resting: 3,
  idle: 1
}

/* 他说完话到「她开始想怎么回」之间的尾巴：太短会闪一下听姿，太长会盖住思考 */
const LISTEN_TAIL_MS = 1200

/* 各状态允许的身体动作 + 最小间隔。空数组=这个状态不加戏（让原有细微动作照常）。
 * listening 用 nod（官方 motion_add_G_00x 点头）；thinking 用 think（oneshot_D_003/004）。
 * speaking/reading/writing 不加戏：说话时身体归语音与表情，读写时归小屏与手部动作——
 * 这时候再塞一个点头/转身就是「身体在演别的戏」（任务书 B3 明令禁止）。 */
const ACTS = {
  listening: ['nod'],
  speaking: [],
  thinking: ['think'],
  tooling: [],
  reading: [],
  writing: [],
  resting: [],
  idle: []
}
const ACT_COOLDOWN_MS = { listening: 9000, thinking: 6000 }

const TOOL_KINDS = new Set(['browse', 'space', 'free', 'tool'])
const READ_KINDS = new Set(['files', 'bili', 'listen', 'read'])
const WRITE_KINDS = new Set(['write'])

const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : null)

/**
 * 裁决当前注意力。
 * @param {object} f 事实（全部可注入，单测不需要时钟）
 *   now            当前时刻
 *   userSpeaking   他此刻正在出声（渲染层 RMS 判定）
 *   userTalkAgoMs  距离他上一次说话多久
 *   generating     她正在生成回复（主进程 genAbort 在）
 *   speaking       她正在把话说出来（语音在播/字幕在显示）
 *   activity       活动投影（activity.current()）
 *   resting        真睡着/窝着（pet.voiceRestState().asleep 或窝着）
 *   sleepQuiet     晚安静默窗口
 * @returns {{state:string, rank:number, why:string, acts:string[], actCooldownMs:number}}
 */
function decide (f) {
  const x = f || {}
  const generating = !!x.generating
  const talkAgo = x.userSpeaking ? 0 : (num(x.userTalkAgoMs) == null ? Infinity : num(x.userTalkAgoMs))
  const act = x.activity && typeof x.activity === 'object' ? x.activity : null
  const running = !!(act && act.status === 'running')

  let state = 'idle'
  let why = 'idle'
  if (x.userSpeaking) {
    /* 他正在说：先听完。哪怕她刚在想怎么回/话说到一半，也先停 */
    state = 'listening'; why = 'user-speaking'
  } else if (x.speaking) {
    /* 她正在说：这一档以前不存在，于是「说到一半」被当成 thinking/idle，
       身体会随手演一个不相干的动作（任务书 B1 的七类里缺的正是它）。 */
    state = 'speaking'; why = 'speaking'
  } else if (generating) {
    /* 他已经说完、她正在想怎么接——这一档最容易空着（等首字的几秒身体是僵的） */
    state = 'thinking'; why = 'generating'
  } else if (talkAgo <= LISTEN_TAIL_MS) {
    state = 'listening'; why = 'just-heard'
  } else if (running && TOOL_KINDS.has(String(act.kind))) {
    state = 'tooling'; why = 'tool:' + act.kind
  } else if (running && READ_KINDS.has(String(act.kind))) {
    state = 'reading'; why = 'read:' + act.kind
  } else if (running && WRITE_KINDS.has(String(act.kind))) {
    state = 'writing'; why = 'write:' + act.kind
  } else if (x.resting) {
    state = 'resting'; why = 'resting'
  } else if (x.sleepQuiet) {
    state = 'resting'; why = 'sleep-quiet'
  }
  return {
    state,
    rank: RANK[state],
    why,
    acts: (ACTS[state] || []).slice(),
    actCooldownMs: Number(ACT_COOLDOWN_MS[state]) || 0
  }
}

/**
 * 这个动作现在能不能播（姿态冲突/去重的唯一判定）。
 * 规则：同状态不重复加戏；低优先状态不许打断高优先；冷却期内不加戏。
 * @param {object} r decide() 的结果
 * @param {object} o { prevState, lastActAt, now }
 */
function canAct (r, o) {
  const x = o || {}
  const now = num(x.now) == null ? Date.now() : num(x.now)
  if (!r || !Array.isArray(r.acts) || !r.acts.length) return { ok: false, why: 'no-act' }
  if (r.state === x.prevState) return { ok: false, why: 'same-state' }
  const cd = Number(r.actCooldownMs) || 0
  if (cd > 0 && now - (num(x.lastActAt) || 0) < cd) return { ok: false, why: 'cooldown' }
  const prevRank = RANK[x.prevState] || 0
  if ((RANK[r.state] || 0) < prevRank) return { ok: false, why: 'lower-priority' }
  return { ok: true, why: 'ok' }
}

/** 活动要不要给他让位（他说完/正在说 → 手上的活动不该继续抢她的注意力） */
function shouldYieldToUser (f) {
  const x = f || {}
  if (x.userSpeaking) return { yield: true, why: 'user-speaking' }
  if (x.generating) return { yield: true, why: 'generating' }
  const ago = num(x.userTalkAgoMs)
  if (ago != null && ago <= LISTEN_TAIL_MS) return { yield: true, why: 'just-heard' }
  return { yield: false, why: '' }
}

/**
 * 给对话上下文的自我状态行（只在非 idle 时返回；素材全部来自事实，不编）。
 * @param {object} r decide() 的结果
 * @param {object} o { activity }
 */
function describe (r, o) {
  const x = o || {}
  const act = x.activity || null
  const st = r && r.state
  if (st === 'listening') return '你正在听他说——先听完，别急着接自己的话头'
  if (st === 'speaking') return '你正在把这句话说给他听（说的时候别同时做别的）'
  if (st === 'thinking') return '你正在想怎么接他这句'
  if (st === 'tooling') {
    const label = String((act && (act.kindLabel || '')) || '手上的事')
    const prog = String((act && act.progress && act.progress.text) || '').trim().slice(0, 50)
    return '你手上正忙着自己的事' + (label ? '（' + label + '）' : '') + (prog ? '：' + prog : '')
  }
  if (st === 'reading') {
    const subj = String((act && act.subject) || '').trim()
    const prog = String((act && act.progress && act.progress.text) || '').trim().slice(0, 50)
    return '你正在看' + (subj ? '《' + subj + '》' : '东西') + (prog ? '：' + prog : '')
  }
  if (st === 'writing') {
    /* 第三轮 A1：能说出「在写哪一件、这一步是什么」——以前只能说「在写字」 */
    const subj = String((act && act.subject) || '').trim()
    const step = String((act && act.step) || '').trim()
    const prog = String((act && act.progress && act.progress.text) || '').trim().slice(0, 60)
    const next = String((act && act.nextStep) || '').trim().slice(0, 40)
    if (subj) {
      return '你正在写《' + subj + '》' + (step ? '，这一步是「' + step + '」' : '') +
        (prog ? '（刚做到：' + prog + '）' : '') + (next ? '（下一步：' + next + '）' : '')
    }
    return '你正在小屏幕里写东西' + (prog ? '：' + prog : '') + (next ? '（下一步：' + next + '）' : '')
  }
  if (st === 'resting') return '你在休息（别在这时候安排动作）'
  return ''
}

module.exports = {
  RANK, LISTEN_TAIL_MS, ACTS, ACT_COOLDOWN_MS, TOOL_KINDS, READ_KINDS, WRITE_KINDS,
  decide, canAct, shouldYieldToUser, describe
}
