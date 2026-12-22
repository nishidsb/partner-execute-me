'use strict'
/**
 * 游戏模式（S6.5）
 *
 * 打游戏时角色浮在游戏画面之上会挡视线，所以要有一套「陪我玩但不碍事」的模式：
 *  - 缩到屏幕角落（大小可配；0.45.83 起角落可选「不固定」= 原地只缩放不搬家，
 *    角色本来就在副屏的用户不必被拽到主屏游戏右下角）
 *  - 0.46.47 默认不接管摆放：gameModeScale 未配置 = 保持原大小不缩（角色放副屏
 *    不挡视线的用户不该被强制缩小）；要缩的人显式配 gameModeScale（clamp 0.4~1.3）
 *  - 挪窝时走平滑滑动（pet.glideTo），不再一帧瞬移
 *  - 停掉自主走动（setQuiet），不来回溜达
 *  - 0.46.47 默认不静音：gameModeMute 默认 false（气泡/弹幕照常、TTS 照念），
 *    安静令只在显式 gameModeMute=true 时下发；要静音的人在设置里勾
 *  - 记住进入前的位置/大小，退出时原样恢复（corner=none 时没动过就不恢复）
 *
 * 进入途径：角色自己调 game_mode 工具 / 帮她启动游戏（launch_game 自动进）/
 * 托盘菜单手动切 / 设置页按钮。退出：同上任一处再关一次，或 2 小时自动结束。
 */
const store = require('./store')
const { log } = require('./logger')
const { performance } = require('node:perf_hooks')
const participation = require('./gameParticipation').create()
let participationTimer = null, startedMono = 0
function sampleParticipation () {
  const input = require('./inputSource').singleton.snapshot()
  const fg = require('./fullscreen').foreground() || {}
  let sleeping = true
  try { sleeping = require('./companion').userSleepActive() } catch { }
  const f = { sourceAvailable: input.available, localIdleMs: input.humanIdleMs, sleeping,
    gameForeground: require('./windowIdentity').nameOf(fg.name) === sessionName }
  return participation.sample(f)
}

let bcastFn = null
let active = false
let saved = null // { pos, scale }
let activeScale = null
let startedAt = 0
let accMs = 0     // 0.45.73 这一场（可能跨多次进出）已经累计玩的时间
let settledConfirmedMs = 0
let sessionName = ''
let enteredBy = ''
let autoTimer = null
const MAX_MS = 2 * 60 * 60 * 1000
const HISTORY_MAX = 30

let stateCb = null
let memCb = null

function attach ({ bcast } = {}) {
  bcastFn = typeof bcast === 'function' ? bcast : null
}

/** 主进程注入：进入/退出后刷新托盘勾选状态 */
function setStateListener (fn) { stateCb = typeof fn === 'function' ? fn : null }

/** 0.45.76 注入：进出游戏模式都同步给本体记忆（companion.noteGameSession）。
 *  用户 11-01：进入游戏/学习模式后，模式里的事不能退出就忘——
 *  gameHistory 以前只写给设置页看，她自己根本看不见，等于玩一场忘一场。 */
function setMemoryListener (fn) { memCb = typeof fn === 'function' ? fn : null }

function notifyMem (info) {
  try { if (memCb) memCb(info) } catch (e) { log('[gameMode] 记忆同步失败:', e && e.message) }
}

function notifyState () {
  try { if (stateCb) stateCb(active) } catch {}
}

function bcast (ch, data) {
  try { if (bcastFn) bcastFn(ch, data) } catch (e) { log('[gameMode] 广播失败:', e && e.message) }
}

function cfg () {
  const g = store.get()
  return (g.global && g.global.companion) || {}
}

function patch (p) {
  store.patchGlobal({ companion: { ...cfg(), ...p } })
}

function cornerPoint (corner, base, opts) {
  const { screen } = require('electron')
  const anchor = (base && isFinite(base.x) && isFinite(base.y))
    ? base
    : (screen.getCursorScreenPoint ? screen.getCursorScreenPoint() : { x: 0, y: 0 })
  const d = screen.getDisplayNearestPoint({ x: Math.round(anchor.x), y: Math.round(anchor.y) })
  const b = d.workArea
  // 0.98.53-rc.27-b39：全身安全锚点夹紧（含 0008_01 +22% headroom；任何 corner 不得削头/裁边）
  // 生效缩放：gameMode 激活时取 activeScale，否则取 petScale（与 clampPos / boundedOverlay 同一口径）。
  const safety = require('./companion/anchorSafety')
  const c0 = cfg()
  const rawScale = active && Number.isFinite(activeScale) ? activeScale : Number(c0.petScale)
  const scale = Number.isFinite(rawScale) && rawScale > 0.1 ? rawScale : 1
  const isVideoTarget = !!(opts && opts.isVideoTarget)
  let x, y
  switch (String(corner)) {
    case 'bottom-left': x = b.x + 80; y = b.y + b.height - 6; break
    case 'top-right': x = b.x + b.width - 80; y = b.y + 150; break
    case 'top-left': x = b.x + 80; y = b.y + 150; break
    default: x = b.x + b.width - 80; y = b.y + b.height - 6; break // bottom-right
  }
  const safe = safety.clampFullBodyAnchor({ pos: { x, y }, workArea: b, displayBounds: d.bounds, scale, isVideoTarget })
  return { x: safe.x, y: safe.y }
}

function pushHistory (entry) {
  const list = Array.isArray(cfg().gameHistory) ? cfg().gameHistory.slice() : []
  const existing = list.findIndex(e => e.sessionId && e.sessionId === entry.sessionId)
  if (existing >= 0) list[existing] = entry
  else list.push(entry)
  patch({ gameHistory: list.slice(-HISTORY_MAX) })
}

/** 这一场在玩什么（游戏名，auto 进来时由 gameAuto 传入；手动/托盘就没有） */
function sessionLabel () { return sessionName || '' }

/**
 * 进入游戏模式。
 * @param reason 来源（manual / auto:ffxiv / launch_game …）
 * @param opt { resume:true } = 0.45.73「又回到同一款游戏」：接着上一场计时，
 *            不重播开场白、不重置「玩了多久」。切屏刷视频回来不再从 0 开始。
 */
function enter (reason, opt) {
  const c = cfg()
  if (String(reason || '').startsWith('auto:') && require('./windowIdentity').classify({ pname: opt && opt.name, knownGames: [].concat(c.gameAutoProcesses || [], c.gameExeList || []) }) !== 'game') return { on: false, reason: 'not-confirmed-game' }
  const resume = !!(opt && opt.resume) && accMs > 0
  if (c.gameMode === false) return { on: false, reason: '游戏模式在设置里被关掉了（角色 → 设置 → 游戏）' }
  if (active) {
    return { on: true, already: true, minutes: Math.round((accMs + (performance.now() - startedMono)) / 60000) }
  }
  const pet = require('./companion/pet')
  if (typeof pet.isDragging === 'function' && pet.isDragging()) {
    return { on: false, reason: '你正在拖动角色，松手后再开游戏模式' }
  }
  const prevPos = pet.getPos ? pet.getPos() : null
  const corner = c.gameModeCorner || 'bottom-right'
  const userCornerExplicit = !!(c.gameModeCorner && c.gameModeCorner !== 'auto' && c.gameModeCorner !== 'none')
  // 0.98.53-rc.27-b39：窝在沙发/卡片/地面休息（furnRest/rest/groundRest）时进游戏保持原位，不离开座位；
  // corner=auto/none 不挪动；只有同屏且用户显式配置了角落才避让挪角。
  const seated = !!(pet.isRestingOnSeat && pet.isRestingOnSeat())
  let gameDisplay = null
  try {
    const { screen } = require('electron')
    const fs = require('./fullscreen')
    const info = typeof fs.info === 'function' ? fs.info() : null
    if (info && info.monitor && Number.isFinite(info.monitor.x) && Number.isFinite(info.monitor.y)) {
      gameDisplay = screen.getAllDisplays().find((d) => Math.abs(d.bounds.x - info.monitor.x) <= 2 && Math.abs(d.bounds.y - info.monitor.y) <= 2) || null
    }
    if (!gameDisplay && screen.getDisplayNearestPoint && prevPos) gameDisplay = screen.getDisplayNearestPoint({ x: Math.round(prevPos.x), y: Math.round(prevPos.y) })
  } catch {}
  let sameDisplay = false
  try {
    const { screen } = require('electron')
    if (prevPos && gameDisplay) {
      const pd = screen.getDisplayNearestPoint({ x: Math.round(prevPos.x), y: Math.round(prevPos.y) })
      sameDisplay = !!pd && pd.id === gameDisplay.id
    }
  } catch {}
  const canMove = userCornerExplicit && !seated && sameDisplay
  saved = { pos: prevPos, scale: c.petScale != null ? Number(c.petScale) : 1, moved: canMove, corner, seated, sameDisplay }
  active = true
  startedAt = Date.now()
  startedMono = performance.now()
  if (!resume) { accMs = 0; sessionName = ''; settledConfirmedMs = 0 }
  // 0.45.76 游戏名跟随进入来源：自动进入带真名（ffxiv/原神…），手动进就留空
  const oName = String((opt && opt.name) || '').trim()
  if (oName) sessionName = oName
  participation.begin(sessionName, { resume })
  clearInterval(participationTimer)
  sampleParticipation()
  participationTimer = setInterval(sampleParticipation, 1000)
  participationTimer.unref()
  enteredBy = reason || 'manual'
  // 0.46.20 修：Number(undefined)=NaN 但 NaN != null 为 true → 配置缺省时 scale 直接变 NaN
  //（真机 16:17 进入日志 `scale=NaN` 实锤）。Number.isFinite 才认。
  // 0.46.47 默认不缩：未配置 gameModeScale = 保持进入前大小（副屏用户不被强制 0.7），
  // 显式配置才 clamp（0.4~1.2）。
  const scaleRaw = Number(c.gameModeScale)
  const scale = Number.isFinite(scaleRaw)
    ? Math.max(0.4, Math.min(1.3, scaleRaw))
    : (saved && Number.isFinite(saved.scale) ? saved.scale : 1)
  activeScale = scale
  const mute = c.gameModeMute === true // 0.46.47 默认不静音（原默认 true 强加给副屏用户）
  if (canMove) {
    let isVideoTarget = false
    try { const v = pet.currentVisual && pet.currentVisual(); isVideoTarget = !!(v && require('../shared/spine-video-profile').isTarget(v)) } catch {}
    const target = cornerPoint(corner, prevPos, { isVideoTarget })
    const glided = typeof pet.glideTo === 'function' ? pet.glideTo(target, { ms: 700 }) : false
    if (!glided) { try { pet.placeAt(target) } catch (e) { log('[gameMode] 挪位置失败:', e.message) } }
  }
  try { pet.setQuiet(true) } catch {}
  /* 0.88.1 R8-4：进游戏先清注意力快照。她在游戏里不出动作，旧状态的「正在说/正在写」
     留着只会让退出后的第一拍按错状态裁决。 */
  try { require('./companion').attentionReset() } catch { }
  bcast('pet:config', { scale, gameMode: true })
  if (mute) {
    saved.muted = true
    bcast('pet:cmd', { kind: 'quiet', on: true })
  }
  // 0.38.0 游戏弹幕层（A-afmf21 调整）：仅当用户显式开启 danmakuOn===true 时才在进游戏时拉起，
  // 避免默认在游戏主屏偷偷铺设透明置顶弹幕窗踢掉 DXGI 独立翻转与 AFMF 2.1。
  if (c.danmakuOn === true) {
    try { require('./danmaku').start('game') } catch (e) { log('[gameMode] 弹幕层启动失败:', e && e.message) }
  }
  if (c.gameModeGreet !== false && !resume) {
    // 走 petBridge 而不是直接 bcast：这样开场白也会进弹幕（直接 bcast 只到气泡）
    try {
      const r = require('./petBridge').invoke('pet_say', {
        script: String(c.gameModeGreetText || '那我到角落待着，玩得开心～'),
        speech: !mute
      })
      if (r && typeof r.catch === 'function') r.catch((e) => log('[gameMode] 开场白失败:', e && e.message))
    } catch (e) { log('[gameMode] 开场白失败:', e && e.message) }
  }
  clearTimeout(autoTimer)
  autoTimer = setTimeout(() => { exit('timeout') }, Math.max(60 * 1000, MAX_MS - accMs))
  // FEATURE_054 ② GPU 让位：进游戏把本地模型从显存卸掉（驻留显存直接吃游戏帧数），
  // 心跳同步暂停；退出时恢复。失败不阻塞游戏模式本身。
  try { require('./companion/inferBus').singleton.setGameMode(true).catch(() => { }) } catch { }
  log('[gameMode] 进入 reason=' + enteredBy + ' scale=' + scale + ' mute=' + mute +
    (sessionName ? ' game=' + sessionName : '') +
    (resume ? ' · 续上一场（已 ' + Math.round(accMs / 60000) + ' 分钟）' : ''))
  if (!resume) notifyMem({ ev: 'enter', name: sessionName, by: enteredBy, ...participation.state() })
  notifyState()
  return { on: true, scale, corner: c.gameModeCorner || 'bottom-right', mute, minutes: Math.round((accMs + (performance.now() - startedMono)) / 60000) }
}

function exit (reason, opt) {
  if (!active) return { on: false, already: true }
  active = false
  clearTimeout(autoTimer)
  autoTimer = null
  const c = cfg()
  const pet = require('./companion/pet')
  // 0.45.83 只恢复真的挪过窝的（corner=none 进来的本来就没动过位置，
  // 退出再「恢复」反而会把她拽回进模式前的老地方）
  if (saved && saved.moved && saved.pos) {
    const target = saved.pos
    const glided = typeof pet.glideTo === 'function' ? pet.glideTo(target, { ms: 700 }) : false
    if (!glided) { try { pet.placeAt(target) } catch (e) { log('[gameMode] 恢复位置失败:', e.message) } }
  }
  activeScale = null
  try { pet.setQuiet(false) } catch {}
  /* 0.88.1 R8-4：退出游戏同样作废旧快照——游戏期间的注意力被游戏模式压成 idle，
     回来以后要不要加戏得按退出那一刻的事实重算，不能带着进游戏前的残影。 */
  try { require('./companion').attentionReset() } catch { }
  // 0.38.0：先收弹幕层，再让「玩了多久」那句回到气泡上（否则它会掉进已经关掉的弹幕框）
  try { require('./danmaku').stop('game-exit') } catch {}
  bcast('pet:config', { scale: saved && saved.scale != null ? saved.scale : (c.petScale != null ? c.petScale : 1), gameMode: false })
  // 0.46.47 只在进入时真的下过安静令才解除（没静音进场时别把别处的安静状态顺手清了）
  if (saved && saved.muted) bcast('pet:cmd', { kind: 'quiet', on: false })
  // 0.45.73 累计：切出去过一次再回来，这一场的总时长接着算，不是从 0 开始
  accMs += Math.max(0, performance.now() - startedMono)
  const measured = sampleParticipation()
  const deltaConfirmedMs = Math.max(0, measured.confirmedMs - settledConfirmedMs)
  settledConfirmedMs = measured.confirmedMs
  clearInterval(participationTimer); participationTimer = null
  const minutes = Math.max(0, Math.floor(measured.confirmedMs / 60000))
  pushHistory({ at: Date.now(), minutes, runtimeMinutes: Math.round(accMs / 60000), ...measured, by: enteredBy, reason: reason || 'manual', name: sessionName })
  notifyMem({ ev: 'exit', minutes, ...measured, deltaConfirmedMs, name: sessionName, by: enteredBy, reason: reason || 'manual' })
  if (minutes >= 5 && c.gameModeGreet !== false && !(opt && opt.quiet)) {
    /* 0.88.1 R8-2：这句话以前直接往渲染层广播一条自己拼的 say 命令（pet:cmd），
       绕过了 petBridge.say —— 没有 seq、不发语音生命周期事件，于是「她正在说」对
       注意力不可见（动作出口读到 idle），弹幕不接、动作标记也不解析。
       所有说话都只有 pet_say 这一个入口。 */
    try {
      const rr = require('./petBridge').invoke('pet_say', {
        script: '玩了 ' + (minutes >= 60 ? Math.round(minutes / 60) + ' 个多小时' : minutes + ' 分钟') + '，起来伸个懒腰吧',
        speech: c.gameModeMute !== true
      })
      if (rr && typeof rr.catch === 'function') rr.catch((e) => log('[gameMode] 退出提醒没说出去:', e && e.message))
    } catch (e) { log('[gameMode] 退出提醒没说出去:', e && e.message) }
  }
  log('[gameMode] 退出 reason=' + (reason || 'manual') + ' 时长=' + minutes + ' 分钟')
  // FEATURE_054 ② 显存让位收尾：模型重新驻留、心跳恢复
  try { require('./companion/inferBus').singleton.setGameMode(false).catch(() => { }) } catch { }
  notifyState()
  saved = null
  return { on: false, minutes }
}

function toggle (on, reason) {
  const want = on == null ? !active : !!on
  return want ? enter(reason || 'manual') : exit(reason || 'manual')
}

function state () {
  const c = cfg()
  return {
    on: active,
    since: active ? startedAt : 0,
    minutes: active ? Math.round((accMs + (performance.now() - startedMono)) / 60000) : Math.round(accMs / 60000),
    by: enteredBy,
    name: sessionName,
    scale: c.gameModeScale != null ? c.gameModeScale : (c.petScale != null ? c.petScale : 1),
    activeScale: active && Number.isFinite(activeScale) ? activeScale : null,
    corner: c.gameModeCorner || 'bottom-right',
    mute: c.gameModeMute === true,
    enabled: c.gameMode !== false,
    participation: participation.state(),
    history: Array.isArray(c.gameHistory) ? c.gameHistory.filter(h => h.participation !== false && h.confirmedMs != null &&
      require('./windowIdentity').classify({ pname: h.name, knownGames: [].concat(c.gameAutoProcesses || [],c.gameExeList || []) }) === 'game').slice(-10) : []
  }
}

/** 0.45.73：这一场（可能中途切出去过）已经累计多少毫秒 —— 供 gameAuto 判断「续场」 */
function sessionMs () { return accMs + (active ? Math.max(0, performance.now() - startedMono) : 0) }

module.exports = {
  attach, setStateListener, setMemoryListener, enter, exit, toggle, state, sessionMs, sessionLabel,
  isActive: () => active, cornerPoint,
  effectiveScale: () => {
    if (!active) return null
    if (Number.isFinite(activeScale) && activeScale > 0.1) return activeScale
    const c = cfg()
    const sp = Number(c.gameModeScale)
    if (Number.isFinite(sp)) return Math.max(0.4, Math.min(1.3, sp))
    const ps = Number(c.petScale)
    return Number.isFinite(ps) && ps > 0.1 ? ps : 1
  }
}
