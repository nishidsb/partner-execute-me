'use strict'
/**
 * missing — 「惦记」实时层 · 离开/回来感知（0.76.0 缝②，0.83.0 阶段 3 收窄为纯感知）
 *
 * 缝②的原状：三态在场信号（presenceState：present/gaming/away）只被留白回合和
 * 提示词拼装「当下消费」——她从不**注意到**主人走了、也从不为他的回来起反应。
 *
 * 0.83.0 任务书阶段 3 的改动（重要，别再退回去）：
 *   本模块**只报事件，不再产出台词**。旧的分档台词表已删除，
 *   原因有三：① 它是「欢迎回来」的第二条链（nudgeTimer 是第一条），同一次回来
 *   会各说一句；② 台词表里那种「我一直在做某件事」式的关心没有任何事实支撑，
 *   正是「表达没来由」的样板；③ 固定台词每次一样，越听越像机器。
 *   现在离开/回来只做两件事：情绪挂账（mood，这是事实不是表达）+ 回调宿主
 *   （index.js 把它登记成 expression 候选，由统一裁决决定说不说、说什么）。
 *
 * 纯函数/接线分离：resolveTick/moodDeltaOf 可单测；create() 是注入式真机接线
 * （cfgGet/log/presence/onLeave/onBack 全部注入），index.js 只接不藏。
 */

const TICK_MS = 30 * 1000
const LEAVE_CONFIRM_TICKS = 2   // away 状态连续 60s 才确认离开（presenceState 本身已要 15min idle/锁屏）
const BACK_CONFIRM_TICKS = 2    // present 连续 60s 才确认回来（防解锁抖动/away 误判闪回）
const BACK_MIN_MS = 3 * 60e3    // 分离不足 3 分钟不算「回来」事件（太琐碎）

/** 一次 tick 的状态机推进（纯函数）。
 * @param prev {phase:'none'|'gone'|'backP'|'goneP', count, awayAt}
 * @param st 'present'|'present-weak'|'away'|'gaming'
 *   0.90.0（DC 任务书 C）：新增 'present-weak'——全屏/音频/听感撑出来的「在场」，
 *   没有新鲜键鼠证据。弱证据不产生「回到电脑前」：gone 时等不到真回来（DC05 的
 *   「持续播放/进全屏不产生回来」）；离开侧行为与 gaming 完全一致（让位、不清账），
 *   不改变 0.54.10「看视频手不动也是人在」的既有判定。
 * @returns {phase, count, awayAt, event: null|'leave'|'back'} */
function resolveTick (prev, st, at = Date.now()) {
  const p = prev || { phase: 'none', count: 0, awayAt: 0 }
  if (st === 'away') {
    if (p.phase === 'gone') return { ...p, count: 0, event: null }
    const count = p.phase === 'goneP' ? p.count + 1 : 1
    if (count >= LEAVE_CONFIRM_TICKS) {
      return { phase: 'gone', count: 0, awayAt: p.awayAt || at, event: p.awayAt ? null : 'leave' }
    }
    return { phase: 'goneP', count, awayAt: p.awayAt, event: null }
  }
  if (st === 'present') {
    if (p.phase === 'goneP' || p.phase === 'none') return { phase: 'none', count: 0, awayAt: 0, event: null }
    if (p.phase === 'backP') {
      const count = p.count + 1
      if (count >= BACK_CONFIRM_TICKS) return { phase: 'none', count: 0, awayAt: 0, event: 'back' }
      return { ...p, count, event: null }
    }
    // gone → backP：记录离开起点（awayAt 在确认离开那刻写的）
    return { phase: 'backP', count: 1, awayAt: p.awayAt, event: null }
  }
  // gaming / present-weak：让位，不清账（挂机进游戏 / 播放器在响 ≠ 人回来了；
  // 回来判定只等**带新鲜本机证据**的 present）
  return { ...p, count: 0, event: null }
}

/* 0.83.0 阶段 3：分档台词表（backLineOf）已删除——欢迎回来的台词必须由候选层的
 * 证据 + 模型生成（见 expression.js / index.js 的 makeWelcomeLine(cand)）。
 * 留一个显式 undefined 导出，旧调用点会立刻炸出来，而不是静默退回模板话。 */
const backLineOf = undefined

/** mood 增减（缝③同口径：小幅、有理由、不表演） */
function moodDeltaOf (awayMs) {
  const h = Math.max(0, Number(awayMs) || 0) / 3600e3
  return { leave: -0.03, back: Math.min(0.16, 0.06 + h * 0.05) } // 1h≈+0.11，2h+ 封顶 +0.16
}

/**
 * 注入式真机接线。o = { cfgGet, log, presence, onLeave, onBack }
 * 0.83.0：onBack 收到的是事件对象 { awayMs, awayAt, backAt }（不再只给时长），
 * 宿主用它登记候选；sayLine 之类「本模块自己说台词」的入口一律不提供。
 */
function create (o) {
  const log = o.log || (() => { })
  const cfgGet = o.cfgGet || (() => ({}))
  const presence = o.presence || (() => 'unknown')
  const now = o.now || (() => Date.now())
  let st = { phase: 'none', count: 0, awayAt: 0 }
  let timer = null
  let lastEvent = null

  function tick () {
    const c = cfgGet() || {}
    if (c.missOn === false) return // 显式关才关（默认开）
    if(typeof o.evidence==='function'){
      const ev=o.evidence(),e=ev&&ev.leaveEvidence
      if(!e||e.status==='retracted'||e.expiresAt<=now()||(e.roleId&&e.roleId!==ev.roleId)||(e.dir&&e.dir!==ev.workspace)){
        st={phase:'none',count:0,awayAt:0};return
      }
    }
    let s = 'unknown'
    try { s = presence() || 'unknown' } catch { return }
    const priorAwayAt = st.awayAt
    const next = resolveTick(st, s, now())
    if (next.event === 'leave') next.awayAt = now()
    st = { phase: next.phase, count: next.count, awayAt: next.awayAt }
    if (next.event === 'leave') {
      lastEvent = { kind: 'leave', at: now(), awayAt: st.awayAt || now() }
      log('[missing] 确认离开（away ' + s + '）→ mood ' + moodDeltaOf(0).leave + '，挂账起点')
      try { o.onLeave && o.onLeave({ leaveAt: lastEvent.at, awayAt: lastEvent.awayAt }) } catch (e) { log('[missing] onLeave 异常: ' + (e && e.message)) }
    } else if (next.event === 'back') {
      if (typeof o.evidence === 'function') {
        let ev = null
        try { ev = o.evidence() } catch { }
        const leave = ev && ev.leaveEvidence
        if (!leave || leave.status !== 'returned' || leave.expiresAt <= now() || ev.sleeping) {
          st = { phase: 'none', count: 0, awayAt: 0 }
          log('[missing] 没有匹配的有效离开/返回证据，不建立回来事件')
          return
        }
      }
      const backAt = now()
      const awayAt = priorAwayAt || (lastEvent && lastEvent.at) || backAt
      const awayMs = backAt - awayAt
      st = { phase: 'none', count: 0, awayAt: 0 }
      lastEvent = { kind: 'back', at: backAt, awayMs, awayAt }
      if (awayMs < BACK_MIN_MS) { log('[missing] 分离 ' + Math.round(awayMs / 60e3) + 'min 太短，不算回来事件'); return }
      log('[missing] 确认回来（分离 ' + Math.round(awayMs / 60e3) + 'min）→ 交候选层（mood +' + moodDeltaOf(awayMs).back.toFixed(2) + '）')
      try { o.onBack && o.onBack({ awayMs, awayAt, backAt }) } catch (e) { log('[missing] onBack 异常: ' + (e && e.message)) }
    }
  }

  /** 用户**明确说**「回来了」时的直达通道（0.90.0 DC 任务书 C：用户宣告也是一种可信证据）。
   *  只在「确实离开过」时生效——没有离开依据的宣告不制造回来事件（宁可不迎，不空迎）。 */
  function noteDeclaredReturn () {
    if(typeof o.evidence==='function'){
      const ev=o.evidence(),e=ev&&ev.leaveEvidence
      if(!e||e.status!=='returned'||e.expiresAt<=now()||ev.sleeping)return {ok:false,why:'no-confirmed-return'}
    }
    if (st.phase !== 'gone') return { ok: false, why: st.phase === 'none' ? 'not-away' : 'transitioning' }
    const backAt = now()
    const awayAt = st.awayAt || (lastEvent && lastEvent.at) || backAt
    const awayMs = backAt - awayAt
    st = { phase: 'none', count: 0, awayAt: 0 }
    lastEvent = { kind: 'back', at: backAt, awayMs, awayAt, declared: true }
    if (awayMs < BACK_MIN_MS) { log('[missing] 宣告回来但分离 ' + Math.round(awayMs / 60e3) + 'min 太短，不算回来事件'); return { ok: false, why: 'too-short' } }
    log('[missing] 用户明确宣告回来（离开依据在案 ' + Math.round(awayMs / 60e3) + 'min）→ 交候选层（来源=宣告，非信号）')
    try { o.onBack && o.onBack({ awayMs, awayAt, backAt, declared: true }) } catch (e) { log('[missing] onBack 异常: ' + (e && e.message)) }
    return { ok: true, awayMs }
  }

  function start () {
    stop()
    timer = setInterval(tick, TICK_MS)
    if (timer.unref) timer.unref()
    log('[missing] 惦记层已挂上（' + (TICK_MS / 1000) + 's 一查：离开/回来确认 ' + LEAVE_CONFIRM_TICKS * 30 + 's）')
  }
  function stop () { if (timer) { clearInterval(timer); timer = null } }
  /** dev 直调用：强制走一遍「回来」（不花 token，只验证候选登记与 mood 挂账） */
  function simulateBack (awayMs) {
    const ms = Math.max(BACK_MIN_MS, Number(awayMs) || 30 * 60e3)
    const backAt = now()
    lastEvent = { kind: 'back', at: backAt, awayMs: ms, awayAt: backAt - ms }
    log('[missing] 模拟回来（分离 ' + Math.round(ms / 60e3) + 'min）')
    try { o.onBack && o.onBack({ awayMs: ms, awayAt: backAt - ms, backAt }) } catch (e) { log('[missing] onBack 异常: ' + (e && e.message)) }
    return { awayMs: ms }
  }
  function status () {
    return { phase: st.phase, count: st.count, awayAt: st.awayAt, lastEvent,
      lastAwayMin: lastEvent && lastEvent.awayMs ? Math.round(lastEvent.awayMs / 60e3) : null }
  }
  function reset () { st = { phase: 'none', count: 0, awayAt: 0 }; lastEvent = null }
  return { tick, start, stop, simulateBack, noteDeclaredReturn, status, reset }
}

module.exports = { TICK_MS, LEAVE_CONFIRM_TICKS, BACK_CONFIRM_TICKS, BACK_MIN_MS, resolveTick, backLineOf, moodDeltaOf, create }
