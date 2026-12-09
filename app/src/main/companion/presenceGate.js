'use strict'
/**
 * presenceGate —— 在场门禁域（R1-1 从 companion/index.js 拆出）
 *
 * 原则：
 *  · 导入无副作用：不在 require() 时建单例、不启动定时器、不注册 IPC。
 *  · 不复制状态、不增加第二在场判断：复用 presence、presenceState、inputSource、
 *    sleepPolicy、inUse 与 activeCompanionship 的权威输入。
 */

function createPresenceGate ({
  presence,
  inputSource,
  activeCompanionship,
  contactSessionMod,
  sleepQuietNow,
  getNudgeRec,
  cfg,
  study,
  getStudySess,
  inner,
  chatBusy,
  isGameHeavyNow,
  getPetBridge,
  getPowerMonitor,
  getInUse,
  log = () => { }
} = {}) {
  let presenceInst = null
  let contactSession = null

  function getPresence () {
    if (presenceInst) return presenceInst
    presenceInst = presence.createPresence({
      inputFacts: () => inputSource.singleton.snapshot(),
      sleepState: () => getNudgeRec(),
      idleSec: () => {
        try { return inputSource.idleSec() } catch { return -1 }
      },
      inUse: () => {
        try { return getInUse().now() } catch { return false }
      },
      log
    })
    return presenceInst
  }

  function ensureContactSession () {
    if (contactSession) return contactSession
    contactSession = contactSessionMod.createContactSession({
      facts: () => getPresence().get(),
      input: () => inputSource.singleton.snapshot(),
      locked: () => getPowerMonitor().getSystemIdleState(300) === 'locked'
    })
    return contactSession
  }

  /** 给各通道用的门禁：'here' | 'away' | 'gone' */
  function presenceState () {
    try { return getPresence().state() } catch { return 'unknown' }
  }

  function contactSessionInfo () {
    return ensureContactSession().read()
  }

  function resetContactSession () {
    try { ensureContactSession().reset() } catch { }
  }

  function chatterPresenceState () {
    const state = presenceState()
    if (state !== 'unknown') return state
    return contactSessionInfo().active ? 'session' : state
  }

  function activeExpressionGate ({ preparationParentSeq = 0 } = {}) {
    let locked = true
    try { locked = getPowerMonitor().getSystemIdleState(300) === 'locked' } catch { }
    let focused = false
    try { focused = !!study.active(getStudySess()) || Number(cfg().focusUntil) > Date.now() } catch { }
    const input = inputSource.singleton.snapshot()
    const presenceFacts = (() => { try { return getPresence().get() } catch { return null } })()
    const session = contactSessionInfo()
    const bridge = getPetBridge()
    // Only this verified playing parent may exempt its own speech from busy.
    // Chat, sleep, quiet, focus, contact and game admission remain unchanged.
    const ownParent = preparationParentSeq > 0 && bridge.voiceStats().lastSpeakSeq === preparationParentSeq && bridge.voiceOutcome(preparationParentSeq).status === 'playing'
    const c = cfg()
    return activeCompanionship.expressionGate({
      input,
      presence: presenceFacts,
      session,
      now: Date.now(),
      sleeping: sleepQuietNow(),
      locked,
      paused: c.petPaused === true || c.chatterOn === false,
      hush: !inner.hushAllows('narration'),
      focused,
      busy: chatBusy() || (bridge.speaking() && !ownParent),
      game: isGameHeavyNow(),
      gameOptIn: c.desktopAwarenessGameCpuTrial === true
    })
  }

  function userAwakeNow () {
    try { return activeExpressionGate().ok } catch { return false }
  }

  return {
    getPresence,
    presenceState,
    contactSessionInfo,
    resetContactSession,
    chatterPresenceState,
    activeExpressionGate,
    userAwakeNow
  }
}

module.exports = { createPresenceGate }
