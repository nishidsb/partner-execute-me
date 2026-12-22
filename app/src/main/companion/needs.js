'use strict'
/**
 * 需求系统（0.45.18）——她的行为由内部压力驱动，不再只是「冷却到了就出门」
 *
 * ── 为什么要有这个 ─────────────────────────────────────────────────
 * 之前的自主活动是「时钟驱动」：冷却到了、主人不在，就出门逛一圈。
 * 逛什么、为什么逛，全靠当次随机——像一个被闹钟叫醒去散步的人，
 * 而不是一个「憋着想做点什么」的活人。
 * 三道鸿沟（记忆改变行为 → 需求驱动 → 连续时间）里，这是下一道。
 *
 * ── 三股压力 ───────────────────────────────────────────────────────
 *   curiosity 好奇  —— 有想弄明白的东西（话题池里有货时涨得快）
 *   share     想分享—— 攒了没讲给主人听的经历了（有经历没说时涨得快，
 *                      主人开口聊过天就泄掉）
 *   boredom   无聊  —— 一个人待太久了（匀速涨，活动一次泄大半）
 * 每股 0~100，随时间积累，离线超过 12 小时不无限积压（睡了一觉不代表憋疯）。
 *
 * ── 压力怎么用 ─────────────────────────────────────────────────────
 *   1. 最高的那股决定这场活动的「动机语气」（goalBlock 注入系统提示词）
 *   2. 总压力越高，冷却越短（憋得越狠，出门越早）——缩放 nextCooldownMs
 *   3. 活动散场泄掉无聊+好奇；主人开口聊天泄掉想分享
 */

const CAP = 100
/** 每小时基础增速（无外部刺激时的底速） */
const GAIN_PER_HOUR = { curiosity: 6, share: 8, boredom: 10 }
/** 离线最多按 12 小时补积压（跨夜不爆表） */
const MAX_CATCHUP_H = 12
/** 有刺激时的加成倍率 */
const BOOST = { topics: 1.6, experience: 1.8 }
/** 没刺激时的衰减倍率（没东西可想/没经历可讲，压力慢慢淡掉） */
const FADE = { topics: 0.7, experience: 0.8 }
/** 冷却缩放：压力 100 时冷却缩到 65%，压力 0 时不变 */
const COOLDOWN_MIN_SCALE = 0.65
// ── 0.46.51 情绪残余（deflated）：不是压力，是瞬时心情 ─────────────
// 自己正做得起劲的事被主人回来打断 → 有点扫兴。活人不会立刻满血：
// 低落会挂一会儿（约 20 分钟自然消散），影响接下来几句嘀咕的语气。
const DEFLATED_ON_INTERRUPT = 55      // 被打断时记上的量
const DEFLATED_FADE_PER_HOUR = 180    // 消散速度 = 每分钟 -3 → 55 约撑 18 分钟
const MAX_PENDING_STATES = 32

const clamp = (n) => Math.min(CAP, Math.max(0, n))

/** 一份全新的状态（第一次启动/文件坏了时的兜底）。now=0 也是合法时刻 */
function newState (now) {
  const t0 = Number(now)
  return { t: Number.isFinite(t0) && t0 >= 0 ? t0 : Date.now(), curiosity: 20, share: 10, boredom: 15, deflated: 0 }
}

/**
 * 时间推进：按流逝的小时数给三股压力涨值（纯函数，返回新状态）。
 * @param {object} state  {t, curiosity, share, boredom}
 * @param {number} now    当前毫秒
 * @param {{hasTopics?:boolean, hadExperience?:boolean}} ctx 外部刺激
 */
function gainOf (state, now, ctx) {
  const s = state || newState(now)
  const c = ctx || {}
  const nNow = Number(now)
  const base = Number.isFinite(nNow) && nNow >= 0 ? nNow : Date.now()
  const h = Math.min(MAX_CATCHUP_H, Math.max(0, (base - (Number(s.t) || 0)) / 3600000))
  if (h <= 0) return Object.assign({}, s, { t: base })
  return {
    t: base,
    curiosity: clamp(s.curiosity + GAIN_PER_HOUR.curiosity * h * (c.hasTopics ? BOOST.topics : FADE.topics)),
    share: clamp(s.share + GAIN_PER_HOUR.share * h * (c.hadExperience ? BOOST.experience : FADE.experience)),
    boredom: clamp(s.boredom + GAIN_PER_HOUR.boredom * h),
    // 情绪残余只消不涨：随时间自然淡掉（0.46.51）
    deflated: clamp((Number(s.deflated) || 0) - DEFLATED_FADE_PER_HOUR * h)
  }
}

/** 总压力：最高的那股的值 */
function pressureOf (state) {
  const s = state || {}
  return Math.max(0, Number(s.curiosity) || 0, Number(s.share) || 0, Number(s.boredom) || 0)
}

/** 最强的那股需求（平手时按 好奇 > 想分享 > 无聊 的顺序） */
function dominantOf (state) {
  const s = state || {}
  const v = { curiosity: Number(s.curiosity) || 0, share: Number(s.share) || 0, boredom: Number(s.boredom) || 0 }
  let best = 'curiosity'
  for (const k of ['share', 'boredom']) if (v[k] > v[best]) best = k
  return best
}

/** 冷却缩放：压力越高冷却越短（憋得狠出门早），范围 [0.65, 1] */
function cooldownScaleOf (state) {
  const p = pressureOf(state)
  return Math.min(1, Math.max(COOLDOWN_MIN_SCALE, 1 - 0.35 * p / CAP))
}

/**
 * 动机语气块：注入 runSpace/runFree 的系统提示词（没有压力就不出声）。
 * 压力低于 45 时她还没到「想做点什么」的劲头，不装模作样编动机。
 */
function goalBlockOf (state) {
  const s = state || {}
  const p = pressureOf(s)
  if (p < 45) return ''
  const lines = []
  switch (dominantOf(s)) {
    case 'curiosity':
      lines.push('你现在有点好奇心上头：有想弄明白的东西。这次就顺着这股劲去查去看，把它弄清楚。')
      break
    case 'share':
      lines.push('你攒了几件有意思的事还没讲给他听。这次活动里多留意值得讲的细节，回头他回来聊天时说给他。')
      break
    default:
      lines.push('你有点闲得发慌，就想找点新鲜事解解闷。看什么都行，看得开心就好。')
  }
  if (p >= 75) lines.push('这股劲挺强的，认真去做，别敷衍两下就散。')
  return lines.join('\n')
}

/**
 * 泄压（纯函数，返回新状态）。
 * kind = 'session' 自主活动散场：无聊泄到大半、好奇泄掉一截、想分享不动（没跟主人讲就不算分享）
 * kind = 'interrupt' 主人回来被打断（0.46.4）：也算出了半趟门——真的看了做了，好奇泄一半；
 *                    以前 user-back 完全不泄压，好奇常年顶在 100，她永远处于「憋着一股劲」状态
 * kind = 'chat'    主人开口聊天：想分享泄掉、无聊也松一点
 */
function dischargeOf (state, now, kind) {
  const base = gainOf(state, now, {})
  if (kind === 'chat') {
    return Object.assign({}, base, { share: 10, boredom: clamp(base.boredom - 15) })
  }
  if (kind === 'interrupt') {
    // 0.46.51 情绪残余：被打断不只是泄压，还留一点扫兴（约 20 分钟消散，
    // 影响接下来几句嘀咕的语气——「唉，算了」那种）
    return Object.assign({}, base, { boredom: clamp(base.boredom - 20), curiosity: clamp(base.curiosity - 25), deflated: DEFLATED_ON_INTERRUPT })
  }
  // session：无聊回到 15，好奇打对折再减一点；正常收场不留残余
  return Object.assign({}, base, { boredom: 15, curiosity: clamp(base.curiosity - 45), deflated: 0 })
}

/**
 * 碎碎念的心境块（0.56.5）——给她「此刻的处境」，不是「此刻的任务」。
 *
 * 为什么单开一个而不复用 goalBlockOf：goalBlockOf 是给自主活动用的行动指令
 * （「去查去看」「多留意细节回头讲」），注进自言自语会让她开始汇报行程。
 * 这里只说她心里挂着什么，不让她去做什么。
 *
 * 11-11 实锤的缺口：chatter 只注入了 act（屏幕前正在发生什么）和 mood（扫兴残余），
 * 三股压力一个都没接。结果她一整晚的自语全是「灯还朝那边 / 数字瞪着 / 手指描分隔线」
 * ——四句同一个句式：观察一个细节 + 一个抒情后缀。她能描述世界，但没有自己的处境。
 * 真人独处嘀咕大半是需求驱动的（困、烦、饿、想找人说话、等某件事），不是旁白。
 *
 * @param {{curiosity?:number, share?:number, boredom?:number, dominant?:string, pressure?:number}} st
 *   直接吃 needs.status() 的返回值
 * @returns {string} 空串 = 此刻没什么劲（平静不是错误状态，不硬给她安一个心情）
 */
function urgeOf (st) {
  const s = st || {}
  const p = Number(s.pressure) || 0
  if (p < 30) return ''
  const dom = s.dominant
  // 11-11 真机：curiosity 顶在 100（CAP），boredom 只有 1.7——她一整晚反复琢磨的是
  // 同一件没解开的事，不是没素材。憋到顶的时候，人的感觉会**变**：不是「越来越想
  // 弄明白」，而是「烦了，想先撂下」。缺这一档，注进去的永远是「继续琢磨」，
  // 她就真的继续琢磨同一件事，然后被复读闸一句句拦掉（当天 132 次）。
  const v = Number(s[dom]) || p
  if (v >= 90) {
    if (dom === 'curiosity') {
      return '那件没弄明白的事挂了很久了，久到你有点烦。再从头想一遍也未必想通，' +
        '你有点想先撂下——或者干脆跟谁念叨两句就算了。'
    }
    if (dom === 'share') {
      return '攒着的话太多了，胀得有点难受。你其实想现在就说，哪怕只说一半。'
    }
    return '闲到发慌了。什么都不想干，又坐不住。'
  }
  const lines = []
  switch (dom) {
    case 'curiosity':
      lines.push('你手上有件事一直没弄明白，脑子里时不时会转回来想一下。不急着弄清，但那点「没懂」一直挂着——' +
        '可能是个词、一个现象、一句没听懂的话。')
      break
    case 'share':
      lines.push('有些事你想跟他讲，但他在忙，你也没打断。那些话还挂在那儿没出去——不是急事，' +
        '只是攒着，攒久了有点胀。')
      break
    default:
      // 注意别写成「你开始留意没用的小细节」——那正是要治的旁白体
      // （无聊恰恰是最常见的一股，写成观察导向等于每天强化它一遍）。
      // 无聊的真人想的是「找点事」「有人搭句话」，不是「我看见了什么」。
      lines.push('闲着，没什么正经事。时间过得有点慢，你有点想找点新鲜的，' +
        '也有点想有人搭句话——但又不是非说不可。')
  }
  if (p >= 75) lines.push('这股劲不小，藏不太住。')
  return lines.join('\n')
}

/**
 * 情绪语气块（0.46.51）：deflated 还有残量时，给嘀咕/搭话提示词注入一句
 * 语气基调。没有残量就不出声——不装模作样。
 */
function moodBlockOf (state) {
  const d = Number((state || {}).deflated) || 0
  if (d < 20) return ''
  const strong = d >= 40
  return '（你刚才自己正做得起劲的事被打断了，' + (strong
    ? '有点扫兴，那股劲还没缓过来。语气里带一点没散掉的怅然，可以叹半口气，但别指责谁——他是回来了，这是好事，只是可惜。）'
    : '刚才那点扫兴快散了，语气里顶多留一丝影子，别再提这件事。）')
}

/**
 * H1.5 歇完一场的结算（纯函数）：时间照常推进，只有被打断留下的
 * 「扫兴残量」清零；三股压力和别的字段都不动——歇一场不是出门做完事，
 * 不假装无聊/好奇被消耗。没有残余时与 gainOf 结果一致。
 */
function restOf (state, now) {
  const base = gainOf(state, now, {})
  return Object.assign({}, base, { deflated: 0 })
}

/**
 * 低心情语气块（0.62.4 P0-3 跨轮持久化）：self.mood（0~1）低迷时的语气底色。
 * 与 deflated（瞬时扫兴，分钟级）互补——这是跨天级别的低气压，念出来要淡、钝，
 * 不指名原因。心情不低就不出声。
 */
function lowMoodBlockOf (mood) {
  const m = Number(mood)
  if (!Number.isFinite(m) || m >= 0.45) return ''
  return m < 0.3
    ? '（你这两天心情一直沉在底下，说不清具体为什么。语气会慢半拍、淡一点，像隔着一层；不用解释原因，也别硬撑出精神。）'
    : '（你心情有点低，比平时安静。语气里带一点点提不太起来的劲儿，但平常该说的照说。）'
}

/** 状态文件（工作区里）：needs-state.json */
function fileOf (wsDir) {
  return wsDir ? require('node:path').join(wsDir, 'needs-state.json') : ''
}

function readState (wsDir, now) {
  const f = fileOf(wsDir)
  if (!f) return { ok: false, exists: false, state: newState(now), reason: 'workspace-unavailable', error: '需求工作区尚未就绪' }
  try {
    const raw = require('node:fs').readFileSync(f, 'utf8')
    const parsed = JSON.parse(raw)
    if (!validState(parsed)) {
      return { ok: false, exists: true, state: newState(now), reason: 'invalid-ledger', error: '需求账本格式无效，未作覆盖' }
    }
    const rt = Number(parsed.t)
    const nt = Number(now)
    return {
      ok: true,
      exists: true,
      state: {
        t: Number.isFinite(rt) && rt >= 0 ? rt : (Number.isFinite(nt) && nt >= 0 ? nt : Date.now()),
        curiosity: clamp(Number(parsed.curiosity) || 0),
        share: clamp(Number(parsed.share) || 0),
        boredom: clamp(Number(parsed.boredom) || 0),
        deflated: clamp(Number(parsed.deflated) || 0)
      },
      revision: require('node:crypto').createHash('sha256').update(raw).digest('hex'),
      reason: 'loaded'
    }
  } catch (err) {
    if (err && err.code === 'ENOENT') return { ok: true, exists: false, revision: null, state: newState(now), reason: 'absent' }
    const invalid = err instanceof SyntaxError
    return { ok: false, exists: true, state: newState(now), reason: invalid ? 'invalid-ledger' : 'read-failed', error: invalid ? '需求账本格式无效，未作覆盖' : '需求账本不可读，未作覆盖' }
  }
}

function validState (state) {
  return !!state && typeof state === 'object' && !Array.isArray(state) &&
    ['t', 'curiosity', 'share', 'boredom'].every(key => typeof state[key] === 'number' && Number.isFinite(state[key]) && state[key] >= 0) &&
    (state.deflated === undefined || typeof state.deflated === 'number' && Number.isFinite(state.deflated) && state.deflated >= 0)
}

function plainState (state) {
  return { t: state.t, curiosity: clamp(state.curiosity), share: clamp(state.share), boredom: clamp(state.boredom), deflated: clamp(state.deflated || 0) }
}

function loadState (wsDir, now, options = {}) {
  const loaded = readState(wsDir, now)
  return options.receipt ? loaded : loaded.state
}

function saveState (wsDir, state) {
  return saveStateReceipt(wsDir, state).ok
}

function saveStateReceipt (wsDir, state, options = {}) {
  const f = fileOf(wsDir)
  if (!f) return { ok: false, committed: false, reason: 'workspace-unavailable', error: '需求工作区尚未就绪' }
  if (!validState(state)) {
    return { ok: false, committed: false, reason: 'invalid-state', error: '需求状态格式无效，未作修改' }
  }
  let tmp = ''
  try {
    const fs = require('node:fs')
    const path = require('node:path')
    const current = readState(wsDir, Date.now())
    if (!current.ok) return { ok: false, committed: false, reason: current.reason, error: current.error }
    if (Object.hasOwn(options, 'revision') && current.revision !== options.revision) {
      return { ok: false, committed: false, reason: 'ledger-changed', error: '需求账本已被更新，本次未覆盖新记录' }
    }
    const raw = JSON.stringify(plainState(state))
    const revision = require('node:crypto').createHash('sha256').update(raw).digest('hex')
    if (current.exists && revision === current.revision) return { ok: true, committed: true, revision, reason: 'unchanged' }
    fs.mkdirSync(path.dirname(f), { recursive: true })
    tmp = f + '.' + process.pid + '.' + require('node:crypto').randomUUID() + '.tmp'
    fs.writeFileSync(tmp, raw, { encoding: 'utf8', flag: 'wx' })
    const latest = readState(wsDir, Date.now())
    if (!latest.ok || latest.revision !== current.revision) {
      fs.unlinkSync(tmp)
      tmp = ''
      return { ok: false, committed: false, reason: latest.ok ? 'ledger-changed' : latest.reason, error: latest.error || '需求账本已被更新，本次未覆盖新记录' }
    }
    fs.renameSync(tmp, f)
    return { ok: true, committed: true, revision, reason: 'committed' }
  } catch (err) {
    if (tmp) { try { require('node:fs').unlinkSync(tmp) } catch {} }
    return { ok: false, committed: false, reason: 'save-failed', error: err && err.message ? err.message : '需求状态尚未可靠保存' }
  }
}

/**
 * 运行时实例：autonomy/index 都只跟它说话。
 * @param {{wsDir:Function, now:Function, log:Function}} deps
 */
function create (deps) {
  const d = deps || {}
  const now = d.now || Date.now
  const log = d.log || (() => { })
  const wsDirOf = typeof d.wsDir === 'function' ? d.wsDir : () => ''
  let active = null
  // One snapshot per workspace, bounded to32. reset/role switching retains a
  // failed candidate in this process. A restart loses it, which is reported as
  // uncommitted instead of pretending the on-disk state changed.
  const pendingByWorkspace = new Map()
  let lastReceipt = { ok: false, committed: false, reason: 'not-started' }

  function ensure () {
    const raw = String(wsDirOf() || '')
    const resolved = raw ? require('node:path').resolve(raw) : ''
    const ws = process.platform === 'win32' ? resolved.toLowerCase() : resolved
    if (!active || active.workspace !== ws) {
      const pending = pendingByWorkspace.get(ws)
      if (pending) active = pending
      else {
        const loaded = loadState(ws, now(), { receipt: true })
        active = { workspace: ws, state: loaded.state, loaded, revision: loaded.revision, durableState: loaded.ok ? { ...loaded.state } : null }
      }
    } else if (!active.loaded.ok) {
      // A failed initial read has no valid local candidate to preserve. Retry
      // the source on the next API call instead of caching a transient access
      // error or an externally repaired corrupt file for the entire session.
      // Unchanged invalid bytes still fail closed. Never promote the fallback state
      // into a candidate, and never replace a pending interaction snapshot.
      const loaded = loadState(ws, now(), { receipt: true })
      active = { workspace: ws, state: loaded.state, loaded, revision: loaded.revision, durableState: loaded.ok ? { ...loaded.state } : null }
    }
    return active
  }
  function safeLog (line) { try { log(line) } catch {} }
  function commit (entry, candidate, operationApplied = false) {
    if (!entry.loaded.ok) {
      lastReceipt = { ok: false, committed: false, pending: false, operationApplied: false, workspace: entry.workspace,
        reason: entry.loaded.reason, error: entry.loaded.error }
      return lastReceipt
    }
    const saved = saveStateReceipt(entry.workspace, candidate, { revision: entry.revision })
    if (saved.committed) {
      entry.state = { ...candidate }
      entry.durableState = { ...candidate }
      entry.revision = saved.revision
      pendingByWorkspace.delete(entry.workspace)
      lastReceipt = { ...saved, workspace: entry.workspace, pending: false, operationApplied, durableState: { ...entry.durableState } }
    } else {
      const canKeep = pendingByWorkspace.has(entry.workspace) || pendingByWorkspace.size < MAX_PENDING_STATES
      if (canKeep) {
        entry.state = { ...candidate }
        pendingByWorkspace.set(entry.workspace, entry)
      }
      lastReceipt = { ...saved, workspace: entry.workspace, pending: canKeep, operationApplied: canKeep && operationApplied,
        durableState: entry.durableState ? { ...entry.durableState } : null,
        ...(canKeep ? {} : { reason: 'pending-capacity', error: '需求未提交工作区过多，本次改动未保留，未覆盖原记录' }) }
    }
    return lastReceipt
  }
  function expose (value, receipt) {
    // Keep the historical plain state shape for pressure/goal consumers while
    // making persistence truth available to callers that need to promise it.
    const copy = { ...value }
    try {
      Object.defineProperties(copy, {
        ok: { value: !!receipt.ok, enumerable: false },
        committed: { value: !!receipt.committed, enumerable: false, configurable: true },
        pending: { value: !!receipt.pending, enumerable: false },
        operationApplied: { value: !!receipt.operationApplied, enumerable: false },
        commitOk: { value: !!receipt.ok, enumerable: false, configurable: true },
        commitError: { value: receipt.error || '', enumerable: false, configurable: true },
        commitReceipt: { value: receipt, enumerable: false, configurable: true }
      })
    } catch {}
    return copy
  }

  return {
    /** 读状态（顺带把时间推进落盘）。ctx: {hasTopics, hadExperience} */
    state (ctx) {
      const entry = ensure()
      const candidate = entry.loaded.ok ? gainOf(entry.state, now(), ctx) : entry.state
      const receipt = commit(entry, candidate)
      return expose(entry.state, receipt)
    },
    goalBlock (ctx) {
      return goalBlockOf(this.state(ctx))
    },
    /** 情绪语气块（0.46.51）：被打断后的扫兴残量 → 嘀咕/搭话的语气基调 */
    moodBlock () {
      return moodBlockOf(this.state())
    },
    /** 心境块（0.56.5）：三股压力 → 「她此刻心里憋着什么」（自言自语用，不是行动指令） */
    urgeBlock () {
      return urgeOf(this.status())
    },
    discharge (kind) {
      const entry = ensure()
      const candidate = dischargeOf(entry.state, now(), kind)
      const receipt = commit(entry, candidate, true)
      const state = entry.state
      safeLog('[needs] ' + (receipt.committed ? '泄压(' : '泄压未持久化(') + kind + ') 好奇' + Math.round(state.curiosity) +
        ' 分享' + Math.round(state.share) + ' 无聊' + Math.round(state.boredom) +
        (state.deflated >= 1 ? ' 扫兴' + Math.round(state.deflated) : '') +
        (receipt.committed ? '' : '（未持久化：' + (receipt.error || receipt.reason) + '）'))
      return expose(state, receipt)
    },
    /** H1.5：一场轻歇真的完成 → 只退掉被打断的扫兴残量（原 owner 落盘，幂等）。 */
    rest () {
      const entry = ensure()
      const candidate = restOf(entry.state, now())
      const receipt = commit(entry, candidate, true)
      return expose(entry.state, receipt)
    },
    /** Retry the existing snapshot, never repeat the interaction's discharge. */
    retry () {
      const entry = ensure()
      return expose(entry.state, commit(entry, entry.state))
    },
    /** 换工作区（角色切换）后强制重读 */
    reset () { active = null; lastReceipt = { ok: false, committed: false, pending: pendingByWorkspace.size > 0, reason: 'reset', pendingCount: pendingByWorkspace.size } },
    commitReceipt () { return { ...lastReceipt } },
    status () {
      const s = this.state()
      return expose({ curiosity: Math.round(s.curiosity), share: Math.round(s.share), boredom: Math.round(s.boredom), deflated: Math.round(s.deflated || 0), dominant: dominantOf(s), pressure: Math.round(pressureOf(s)) }, s.commitReceipt)
    }
  }
}

module.exports = {
  CAP, GAIN_PER_HOUR, MAX_CATCHUP_H, COOLDOWN_MIN_SCALE, DEFLATED_ON_INTERRUPT, DEFLATED_FADE_PER_HOUR,
  newState, gainOf, pressureOf, dominantOf, cooldownScaleOf, goalBlockOf, urgeOf, moodBlockOf, lowMoodBlockOf, dischargeOf, restOf,
  loadState, saveState, saveStateReceipt, create
}
