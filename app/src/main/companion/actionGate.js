'use strict'
/**
 * actionGate — 动作出口的最终裁决（0.88.0 R5，0.88.1 R8-4 补齐清点）
 *
 * ── 修的是什么 ──────────────────────────────────────────────────
 * 注意力（attention.decide）只给出了「此刻该是什么状态、允许哪些加戏」，
 * 但真正把动作发出去的地方有**好几个**，各自只做了一半的检查：
 *   · 渲染层听音时 20% 骰子随机点头（与她是不是真在听无关）；
 *   · 台词里的【动作】标记随便来；
 *   · 自语 45% 概率随机叠一个官方姿态组（`chatterBody`）——**完全不看注意力**；
 *   · 家具/坐躺是一套状态机；
 *   · 恢复补演会把过期的动作再演一遍。
 * 于是会出现「她在听你说话，身体却在做上一条回复留下的动作」。
 *
 * ── 0.88.1 R8-4 补的两个洞 ──────────────────────────────────────
 * ① **未知出口以前默认放行**（`why:'unknown-outlet'`，ok:true）——新写的调用点
 *    只要随手起个 outlet 名字就能绕过全部状态约束。现在未知出口一律拒绝，
 *    必须先在下面登记（登记表 = 唯一权威，静态测试会核对调用点）。
 * ② 原来只登记了 5 个出口，而实际有动作在播的地方还有「听姿随机点头」（渲染层）
 *    和手动点播/诊断面板。现在一并登记，并写明**状态来源 / 序号 / 产生时刻口径 /
 *    TTL / 阻断状态 / 去重策略**——六件事每个出口都要答得上。
 *
 * ── 每个出口怎么裁 ──────────────────────────────────────────────
 *   expression  与台词同步的手势/表情 → 说话时**允许**（不能把所有动作清空）
 *   ambient     随机微动作/姿态组     → 听/说/想时**拦**
 *   reaction    注意力自己的姿态       → 由 attention.canAct 管，这里只兜底
 *   persistent  坐/躺/家具             → 听他说话时不新起；其余允许
 *   restore     恢复补演               → 过期就作废（不许把一分钟前的动作补上）
 *   listen      听姿反应（渲染层本地） → 她在说话时不许演（由本地守卫保证）
 *   manual      手动点播/诊断面板      → 保留用户权限语义，但必须显式声明 manual
 *
 * 纯函数。state 由 attentionState 提供，时间与签名由调用方注入。
 */

/** 状态来源的两种口径：主进程快照 / 渲染层本地判定（两者都在这里写明，不靠猜） */
const OUTLETS = {
  'attention-act': {
    label: '注意力姿态（点头/沉思）',
    kind: 'reaction',
    stateSource: 'attentionState',
    seq: 'attention',        // 由 attentionRuntime 的裁决序号决定，同一状态不重复加戏
    atMeaning: '判定时刻',
    ttlMs: 6000,
    dedupeMs: 0,
    blockStates: []
  },
  'tool-act': {
    label: '台词/工具动作（pet_act）',
    kind: 'expression',
    stateSource: 'attentionState',
    seq: 'caller',
    atMeaning: '产生时刻',
    ttlMs: 5000,
    dedupeMs: 0,
    blockStates: []
  },
  'chatter-pose': {
    label: '自语随机姿态',
    kind: 'ambient',
    stateSource: 'attentionState',
    seq: 'signature',        // 同一姿态签名 5 分钟内不重复
    atMeaning: '产生时刻',
    ttlMs: 2500,
    dedupeMs: 5 * 60 * 1000,
    /* 听/说/想：身体归语音与表情，不许随机叠姿态（任务书 B3/R5） */
    blockStates: ['listening', 'speaking', 'thinking']
  },
  'quiet-presence': {
    label: '转折时刻静默微动作',
    kind: 'ambient',
    stateSource: 'attentionState',
    seq: 'input-edge',
    atMeaning: '本拍已核验的输入或桌面转折',
    ttlMs: 2500,
    dedupeMs: 120000,
    blockStates: ['listening', 'speaking', 'thinking', 'resting']
  },
  restore: {
    label: '恢复补演（让位后补回被打断的动作）',
    kind: 'restore',
    stateSource: 'renderer-local',
    seq: 'none',
    atMeaning: '暂存时刻',
    /* 0.84.0 把补演窗口从 60s 收到 8s：一分钟前那句话的动作现在补演，
       跟他此刻的对话毫无关系。这里与渲染层 replaySuspendActs 的窗口保持一致
       （以前写 2 分钟，比真实行为宽 15 倍，属于「登记表比现实好看」）。 */
    ttlMs: 8000,
    dedupeMs: 0,
    blockStates: ['listening', 'speaking', 'thinking', 'resting']
  },
  furniture: {
    label: '坐下/躺下/家具',
    kind: 'persistent',
    stateSource: 'attentionState',
    seq: 'none',
    atMeaning: '不适用（持续姿态）',
    /* 持续姿态没有「过期」：它是状态，不是一次性动作 */
    ttlMs: 0,
    dedupeMs: 0,
    blockStates: ['listening']
  },
  'listen-react': {
    label: '听姿反应（他开口时点头/看他）',
    kind: 'listen',
    stateSource: 'renderer-local',   // 渲染层 RMS 判定他是否在说 + 自己是否在播
    seq: 'none',
    atMeaning: '产生时刻',
    ttlMs: 6000,
    dedupeMs: 8000,                  // listenPoseAt：同一姿势 8 秒内不重复
    /* 她在说话时由本地守卫（sheIsTalkingNow）拦；这里登记同一口径，防止改坏 */
    blockStates: ['speaking', 'thinking', 'resting']
  },
  'manual-act': {
    label: '手动点播（动作面板 / 热键 / 诊断）',
    kind: 'manual',
    stateSource: 'attentionState',
    seq: 'none',
    atMeaning: '产生时刻',
    ttlMs: 0,
    dedupeMs: 0,
    blockStates: [],
    /* 用户亲手点的动作必须照播（既有权限语义），但要**显式声明 manual**，
       这样它就不是「悄悄绕过」，而是登记在册的例外。 */
    bypass: true
  }
}

const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0)

/**
 * 这个动作现在能不能播。
 * @param {object} o
 *   outlet     出口 id（必须在 OUTLETS 里；未知 → 拒绝）
 *   state      当前注意力状态（attentionState.stateNow()）
 *   at         这个动作的**产生时刻**（不是发送时刻）：过期就作废
 *   now        当前时刻
 *   signature  动作签名（同一动作判重用，可选）
 *   lastAt     同签名上次播的时刻（可选）
 *   manual     手动/诊断出口必须显式给 true
 * @returns {{ok:boolean, why:string, outlet:string, state:string}}
 */
function allow (o) {
  const x = o || {}
  const id = String(x.outlet || '')
  const o2 = OUTLETS[id]
  const state = String(x.state || 'idle')
  const now = num(x.now) || Date.now()
  /* 0.88.1 R8-4：未知出口不再默认放行（那等于给任何新调用点一张免检通行证） */
  if (!o2) return { ok: false, why: 'unknown-outlet', outlet: id, state, known: false }
  if (o2.bypass && x.manual !== true) {
    return { ok: false, why: 'manual-not-declared', outlet: id, state }
  }
  if (o2.bypass) return { ok: true, why: 'manual', outlet: id, state }
  const at = num(x.at)
  if (o2.ttlMs > 0 && at > 0 && now - at > o2.ttlMs) {
    return { ok: false, why: 'stale', outlet: id, state }
  }
  if (o2.blockStates.includes(state)) return { ok: false, why: 'state:' + state, outlet: id, state }
  if (o2.dedupeMs > 0 && x.signature && num(x.lastAt) > 0 && now - num(x.lastAt) < o2.dedupeMs) {
    return { ok: false, why: 'dup', outlet: id, state }
  }
  return { ok: true, why: 'ok', outlet: id, state }
}

/** 一批动作按同一个出口裁（返回允许播的那部分 + 被拦的原因汇总） */
function filter (list, o) {
  const arr = Array.isArray(list) ? list : []
  const kept = []
  const blocked = []
  for (const a of arr) {
    const r = allow(Object.assign({}, o, { signature: typeof a === 'string' ? a : '' }))
    if (r.ok) kept.push(a)
    else blocked.push({ action: a, why: r.why })
  }
  return { kept, blocked }
}

/** 出口清单的自述（诊断用：打印「此刻每个出口的状态来源/有效期/阻断规则」） */
function describeOutlets () {
  return Object.keys(OUTLETS).map((id) => {
    const o = OUTLETS[id]
    return {
      id,
      label: o.label,
      kind: o.kind,
      stateSource: o.stateSource,
      seq: o.seq,
      atMeaning: o.atMeaning,
      ttlMs: o.ttlMs,
      dedupeMs: o.dedupeMs,
      blockStates: o.blockStates.slice(),
      bypass: !!o.bypass
    }
  })
}

module.exports = { OUTLETS, allow, filter, describeOutlets }
