'use strict'
/**
 * chatLifecycle — 「他在跟我说话」的唯一生命周期（0.86.0 第二轮 A2；0.88.0 R3 重写并发契约）
 *
 * ── 为什么需要这一层 ─────────────────────────────────────────────
 * 0.85.0 之前，「聊天中」这件事只有一个粗糙的信号：companion/index.js 的 genAbort
 * （一个 AbortController）。于是所有依赖「他正在对话」的行为都挂在它上面：
 *   · 活动让位（stageRunner 的 userBusy）
 *   · 小屏幕忙碌判定 / 别抢电脑 / 留白回合让位
 *   · 等首字时的「在想」动作（attentionPulse）
 *   · 聊完把被打断的活动放回日程（resumeSoon）
 * 但**常用的 assistant 入口（桌面聊天窗 + 手机 PWA）根本不经过 companion 链**，
 * genAbort 永远是 null —— 她一边在写手记，一边在聊天窗跟他说话，活动不暂停；
 * 聊完也不会续接。这就是 0.86.0 A2 的根因。
 *
 * ── 0.88.0 R3 改了什么 ──────────────────────────────────────────
 * 旧实现只有一个 `cur` 指针（「最新一轮」）。他连发两条消息时：
 *   ① A 开始、B 开始 → cur=B；A 结束时判 stale-turn —— 这条是「对的结果，错的理由」；
 *   ② **B 先结束** → cur=null，busy()=false —— 可 A 还在生成，活动被提前放回来。
 * 真实并发契约（三入口同时可能有效：桌宠气泡 / 桌面聊天窗+手机 / QQ）：
 *   · 所有在途长轮都算「他正在跟我说话」，busy() = 有任意一条没结束；
 *   · 每条轮各自结束、各自带结果；**只有最后一条**结束且结果是 done/cancelled 才允许续接；
 *   · 结束是幂等的：重复 end、迟到 end 不重复释放、不重复续接；
 *   · 短回应（brief）不占忙碌、不占轮次号，但仍然要能正确归属（它的输出不走这条账）。
 * 角色切换时宿主调 reset()，在途轮次全丢弃，之后迟到的 end 一律 no-turn（不碰新角色）。
 *
 * 它不生成文本、不发消息、不碰渲染层；纯状态 + 事件，可单测。
 */

const RESULTS = ['done', 'cancelled', 'failed', 'triaged']
/** 已结束轮次号最多记这么多（幂等判定用，避免无限增长） */
const ENDED_MEMORY = 64

/** 哪些结果意味着「这段对话结束了，活动可以回来」 */
function allowsResume (result) {
  return result === 'done' || result === 'cancelled'
}

function create (o) {
  const now = (o && o.now) || (() => Date.now())
  const log = (o && o.log) || (() => { })
  let seq = 0
  /** id → turn（在途长轮，按开始顺序插入） */
  let live = new Map()
  /** 已结束的轮次号（幂等：重复 end / 迟到 end 不再释放或续接） */
  let ended = []
  let briefRunning = 0
  let lastResumeAt = 0

  function emitEnd (ev) {
    try { (o && o.onEnd) && o.onEnd(ev) } catch { }
  }

  /**
   * 开始一轮。via = 'companion' | 'assistant' | 'remote' | 'qq' | ...
   * opts.brief = 这一轮只是短回应（一声「嗯」/一个身体反应）。
   *   短回应**不占「忙碌」**，也不占轮次号——否则一句「嗯」会把正在进行的
   *   长对话挤成「过期轮次」（任务书 B2）。
   */
  function begin (via, opts) {
    const brief = !!(opts && opts.brief)
    const turn = { id: brief ? 0 : ++seq, via: String(via || 'unknown').slice(0, 20), at: now(), brief }
    if (brief) briefRunning++
    else live.set(turn.id, turn)
    log('[chat] ' + (brief ? '短回应' : ('第 ' + turn.id + ' 轮开始')) + '（' + turn.via + '）' +
      (brief ? ' → 不让位' : (live.size > 1 ? ' → 同时有 ' + live.size + ' 轮在途' : '')))
    try { (o && o.onBegin) && o.onBegin(turn) } catch { }
    return turn.id
  }

  /**
   * 结束一轮。
   * @returns {{ok:boolean, result?:string, resume?:boolean, pending?:number,
   *            duplicate?:boolean, error?:string, current?:number}}
   */
  function end (id, result) {
    const r = RESULTS.includes(result) ? result : 'done'
    /* 短回应轮（id=0）：不动忙碌、也绝不续接——它从来没让位过 */
    if (Number(id) === 0) {
      briefRunning = Math.max(0, briefRunning - 1)
      log('[chat] 短回应结束（' + r + '）→ 不让位、不续接')
      emitEnd({ id: 0, via: '', result: r, ms: 0, resume: false, brief: true, pending: live.size })
      return { ok: true, result: r, resume: false, pending: live.size }
    }
    const turn = live.get(Number(id))
    if (!turn) {
      /* 已经结束过（重复回调 / 迟到回调）：幂等，不释放、不续接 */
      if (ended.includes(Number(id))) {
        return { ok: true, result: r, resume: false, pending: live.size, duplicate: true }
      }
      return { ok: false, error: 'no-turn' }
    }
    live.delete(turn.id)
    ended.push(turn.id)
    if (ended.length > ENDED_MEMORY) ended = ended.slice(-ENDED_MEMORY)

    const ev = { id: turn.id, via: turn.via, result: r, ms: Math.max(0, now() - turn.at), resume: false, pending: live.size }
    /* 只有**最后一条**在途轮结束、且结果是 done/cancelled，才让活动回来。
       中间某条结束（不管是不是最新那条）只更新状态。 */
    if (live.size === 0 && allowsResume(r)) {
      ev.resume = true
      lastResumeAt = now()
    }
    log('[chat] 第 ' + turn.id + ' 轮结束（' + turn.via + ' / ' + r + '，' + Math.round(ev.ms / 1000) + 's）' +
      (ev.pending > 0 ? ' → 还有 ' + ev.pending + ' 轮在途，继续保持让位' : (ev.resume ? ' → 活动可续接' : ' → 不续接')))
    emitEnd(ev)
    return { ok: true, result: r, resume: ev.resume, pending: live.size }
  }

  /** 忙碌 = 有任意一条**长**对话没结束（短回应不算） */
  function busy () { return live.size > 0 }
  /** 有没有任何一轮在跑——给「别重复触发」这类判定用 */
  function active () { return live.size > 0 }
  /** 最新那一条在途轮（给日志/诊断；不要用它判「是否还有别的轮」） */
  function current () {
    let last = null
    for (const t of live.values()) last = t
    return last ? Object.assign({}, last) : null
  }
  /** 在途轮次快照（诊断用，别在业务里拿它做唯一依据） */
  function pending () {
    return Array.from(live.values()).map((t) => ({ id: t.id, via: t.via, at: t.at }))
  }
  /** 角色切换/停机：丢掉所有在途轮次（不触发续接，调用方自己决定） */
  function reset (why) {
    if (!live.size) return []
    const dropped = Array.from(live.values())
    live = new Map()
    briefRunning = 0
    log('[chat] ' + dropped.length + ' 轮在途被丢弃（' + (why || 'reset') + '）')
    /* 不记进 ended：被丢弃的轮次之后迟到的 end 一律 no-turn，
       免得「上一轮的迟到结果」被当成一次合法的重复回调。 */
    return dropped
  }

  return { begin, end, busy, active, current, pending, reset, lastResumeAt: () => lastResumeAt }
}

/* ---------------- 模块级单例：全程序共享那一份「他正在说话」 ---------------- */
const listeners = { begin: [], end: [] }
let inst = create()

function on (ev, fn) {
  if (!listeners[ev] || typeof fn !== 'function') return () => { }
  listeners[ev].push(fn)
  return () => { listeners[ev] = listeners[ev].filter((f) => f !== fn) }
}

function rebind (o) {
  inst = create(Object.assign({}, o, {
    onBegin: (t) => { for (const f of listeners.begin) { try { f(t) } catch { } } },
    onEnd: (e) => { for (const f of listeners.end) { try { f(e) } catch { } } }
  }))
  return inst
}
rebind()

module.exports = {
  RESULTS,
  allowsResume,
  create,
  on,
  /** 重新绑定（宿主启动时接 log；测试用 now 注入） */
  rebind,
  begin: (via, opts) => inst.begin(via, opts),
  end: (id, result) => inst.end(id, result),
  busy: () => inst.busy(),
  active: () => inst.active(),
  current: () => inst.current(),
  pending: () => inst.pending(),
  reset: (why) => inst.reset(why)
}
