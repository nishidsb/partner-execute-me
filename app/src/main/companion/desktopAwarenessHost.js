'use strict'
// One host binding for the existing foreground sampler, watch, and production chat.
const awareness = require('./desktopAwareness')
const desktopVision = require('./desktopVision')
function create ({ cfgGet, role, fullscreen, inputSource, bus, screens, hashImage, powerMonitor,
  gameMode = () => false, knownGames = () => [], sleeping = () => false, audit = () => {},
  getApproval, fetchImpl, readOcr, clearOcr = () => {}, now = Date.now, trialBackend } = {}) {
  getApproval = getApproval || (() => desktopVision.resolveApproval(cfgGet()))
  const adapter = desktopVision.create({ bus, getApproval, fetchImpl, audit, trialBackend })
  const state = awareness.create({ cfgGet, role, now, audit, approval: getApproval, hashImage,
    resourceReady: () => { const s = bus.status(); return !s.holder && !s.sideActive && !s.autoVision && !s.backgroundStopUnknown },
    readOcr: async o => {
      if (!readOcr || !screens.containsForegroundRect?.(o.fg, o.rect)) return ''
      return readOcr(o)
    }, capture: o => screens.captureForeground(o), visual: (image, o) => adapter.describe(image, o) })
  let off = null
  const locked = () => { state.setLocked(true); clearOcr(); adapter.release('locked').catch(() => {}) }
  const unlocked = () => { state.setLocked(false); sample() }
  function sample (fg = fullscreen.foreground()) {
    let isLocked = true
    try { isLocked = powerMonitor.getSystemIdleState(300) === 'locked' } catch {}
    state.sample({ fg, at: now(), input: inputSource.snapshot(), locked: isLocked,
      gameMode: gameMode(), gameHold: cfgGet()?.desktopAwarenessOn && bus.isGamePeriod(), knownGames: knownGames(), sleeping: sleeping() })
    if (['off', 'locked', 'paused', 'excluded', 'foreground-unavailable', 'away', 'input-unavailable', 'game-yield'].includes(state.status().skip)) {
      clearOcr(); adapter.release('observation-gate').catch(() => {})
    }
    return state.drain()
  }
  return { ...state,
    trialMetrics: () => adapter.trialMetrics(),
    status () { return { ...state.status(), trial: getApproval().trial === true, trialBackend: adapter.trialStatus(),
      trialModels: require('./desktop-vision-trials.json').entries.filter(e => require('./desktopVisionTrial').validateEntry(e)).map(e => ({ id: e.id, label: e.label })) } },
    start () {
      if (off) return
      off = fullscreen.onSample(fg => { sample(fg).catch(() => {}) })
      powerMonitor.on('lock-screen', locked); powerMonitor.on('unlock-screen', unlocked)
      powerMonitor.on('suspend', locked); powerMonitor.on('resume', unlocked)
      sample().catch(() => {})
    },
    reconfigure () { state.reconfigure(); return adapter.release('config-change').then(() => sample()).catch(() => {}) },
    async stop () {
      off?.(); off = null
      powerMonitor.removeListener('lock-screen', locked); powerMonitor.removeListener('unlock-screen', unlocked)
      powerMonitor.removeListener('suspend', locked); powerMonitor.removeListener('resume', unlocked)
      state.stop()
      return adapter.dispose()
    } }
}
module.exports = { create }
