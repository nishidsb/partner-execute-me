/**
 * presenceState — 三态汇聚（FEATURE_054 ①，2026-11-10 主人拍板方向）
 *
 * 「看得见的地方就调用云端，看不见就调用本地，调用本地时不可影响我玩游戏。」
 * 三态是模型路由与行为自由度的总开关（根命题见导读 §1.0.1）：
 *   present — 主人看得见（键鼠 idle < 阈值且非全屏游戏）→ 云端，现有框架照旧
 *   gaming  — 主人在全屏游戏（gameMode.on）→ 本地推理整体冻结（inferBus.setGameMode 显存卸载）
 *   away    — 主人不在（idle ≥ 阈值默认 15min，或锁屏）→ 本地 + 留白回合
 *
 * 判定全是已有信号的汇聚，零新采集：idle 来自 powerMonitor.getSystemIdleTime，
 * 游戏 = gameMode.state().on，锁屏 = powerMonitor lock/unlock-screen 事件。
 * 纯函数 resolveState 可单测；singleton state() 是真机接线。
 */
'use strict'

const { IN_USE_MAX_MS, BLANK_AWAY_MS } = require('./presence')

/** 0.55.0 门槛单一出处：数字写在 presence.js（BLANK_AWAY_MS），这里只换算成秒 */
const AWAY_DEFAULT_SEC = Math.round(BLANK_AWAY_MS / 1000)

/**
 * 纯函数。优先级：gaming > away(锁屏) > present(屏幕在用) > away(idle) > present。
 * gameOn 优先于 idle——挂机挂久了进全屏游戏，他在玩，不是不在；此时既不打扰也不留白，全让位。
 * idleSec 未知（-1，纯 node 环境/权限问题）时不能凭空判 away——拿不到证据就当 present。
 *
 * 0.54.10 `inUse`（主人 18:08「这种就别判定为离开啊」）：全屏在看视频/玩游戏、或系统回环
 * 还在出声，手不动也是人在——不能算 away 去跑留白回合。锁屏优先于它（锁屏了就是不在）。
 */
function resolveState ({ idleSec = -1, gameOn = false, locked = false, awaySec = AWAY_DEFAULT_SEC, inUse = false } = {}) {
  if (gameOn) return 'gaming'
  if (locked) return 'away'
  if (inUse === true) return 'present'
  const idle = Number(idleSec)
  if (!Number.isFinite(idle) || idle < 0) return 'unknown'
  if (Number.isFinite(idle) && idle >= 0 && idle >= awaySec) return 'away'
  return 'present'
}

/* ---- 真机信号：锁屏监听（模块级，Electron 主进程才有效；纯 node 静默跳过） ---- */
let lockedNow = false
try {
  const { powerMonitor } = require('electron')
  if (powerMonitor && typeof powerMonitor.on === 'function') {
    powerMonitor.on('lock-screen', () => { lockedNow = true; try { require('./index').noteDeviceLock() } catch { } })
    powerMonitor.on('unlock-screen', () => { lockedNow = false })
  }
} catch { }

/** 真机信号：屏幕在用（0.54.10 起；0.55.0 起统一走 ./inUse —— 与欢迎链同一份判定，
 *  三条证据：前台全屏 / 有程序在放音频（静音·耳机·窗口化都算）/ 听感持续有声。
 *  两处判定不能各说各话：0.54.x 各抄一份，留白回合就漏接了。 */
function inUseNow () {
  try { return require('./inUse').now() === true } catch { return false }
}

/** 最近一次真实交互（键鼠）：inUse 证据的衰减锚点，防挂着的播放器替走开的人值班 */
let lastTouchAt = Date.now()

/**
 * 0.54.12 「屏幕在用」的**唯一取用口**（带衰减）。
 * 欢迎链（presence.js）自带同口径衰减；留白回合这条链原先绕过这里直接判 idle，
 * 于是「全屏看视频两小时」照样跑留白回合——她一边在主人看电影时用显卡跑本地模型、
 * 一边自言自语（违背 §1.0「调用本地不可影响我」）。
 * 任何新消费点都走这个函数，别直接调 inUseNow()：丢了衰减，挂机连播的播放器
 * 就能替一个已经走开的人值班一整夜。
 */
function inUseAt (idleSec) {
  const t = Date.now()
  const idle = Number(idleSec)
  if (Number.isFinite(idle) && idle >= 0 && idle < 30) lastTouchAt = t
  return inUseNow() && t - lastTouchAt < IN_USE_MAX_MS
}

/** 真机汇聚：拉三个真信号出三态（测试环境拿不到就按纯函数默认值走） */
function state ({ awaySec } = {}) {
  let idleSec = -1, user = null
  try { idleSec = require('../inputSource').idleSec() } catch { }
  try { user = require('./index').presenceFacts() } catch { }
  let gameOn = false
  try { gameOn = !!require('../gameMode').state().on } catch { }
  const inUse = inUseAt(idleSec)
  const name = lockedNow || (user && (user.sleeping || user.declaredAway)) ? 'away'
    : gameOn ? 'gaming' : (user && user.state === 'here') ? 'present' : 'unknown'
  /* 0.90.0（DC 任务书 C）：在场证据分级——
     interact = 30 秒内有真实键鼠（或刚解锁）：人真的在电脑前；
     inuse    = 全屏/音频/听感撑出来的 present，键鼠很久没动：屏幕在被用，
                但「人回到了电脑前」没有独立证据。
     弱证据挡「离开」判定（0.54.10 用户拍板：看视频手不动也是人在），
     但不挡得住它冒充「回来」——离开/回来状态机（missing）只收 interact 级的 present。 */
  const grade = name === 'present'
    ? ((user && user.returnSignal === 'present') ? 'interact' : 'inuse')
    : ''
  return {
    name,
    grade,
    idleSec, gameOn, locked: lockedNow, inUse
  }
}

module.exports = { resolveState, state, inUseAt, inUseNow, AWAY_DEFAULT_SEC }
