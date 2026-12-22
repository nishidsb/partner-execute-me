'use strict'
/**
 * AI 伴侣 · 桌面角色（overlay 内嵌版）
 * 桌宠不再用独立 BrowserWindow——独立透明小窗口在本机被 Chromium 判定遮挡
 * （被全屏透明桌面层覆盖 / GPU 合成挂起，所有开关都救不回来，capturePage 永远
 * 冻结在第 1 帧）。改为把角色渲染进桌面层 overlay 窗口（合成被证实正常）。
 * 本模块只负责：状态维护（当前角色 + 显示开关）+ 向 overlay 广播。
 */
const store = require('../store')
const { log } = require('../logger')
const petlink = require('./petlink')

let patchCfgFnRef = null // registerIpc 注入：配置落盘

let broadcast = null // main 注入：向所有 overlay 窗口发消息
let windowCtl = null // main 注入：{ setInteractive(on) }——拖拽期间让全部桌面层窗口收鼠标
let visibilityListener = null // main 注入：角色显隐变化时同步刷新托盘菜单
// pos = 角色锚点（stage 底边中点）的全局屏幕坐标（DIP）。跨屏拖拽的核心：
// 位置不再属于某个 overlay 窗口，而是全局状态——哪个屏包含该点，哪个屏渲染角色
let state = { char: null, visible: false, pos: null }
// v0.4.2 主进程驱动拖拽：渲染层指针捕获在「穿透窗口 + 跨屏」下不可靠
// （WS_EX_TRANSPARENT 停发鼠标消息/事件流断裂，日志实证 dragend 缺失），
// 改为主进程 16ms 轮询系统光标全局坐标——拖拽完全不依赖渲染层事件
let drag = null // { offX, offY, timer, vx, vy, last }
/* ---- S2 行为层（走动 / 抛掷惯性 / 全屏让位） ----
 * 位置状态本来就在主进程（跨屏拖拽需要），自主走动与抛掷惯性也在主进程推进，
 * 渲染层只负责按 pet:pos 落位——避免两处各算一套坐标互相打架。 */
let userVisible = false // 用户开关（设置里的「在桌面显示角色」）
let suspended = false // 全屏让位（临时隐藏，不改用户开关）
let walkTimer = null // 下一次起步的定时器
let defaultSitTimer = null // 0.46.0 启动后自动坐下的延迟定时器
let walkAnim = null // 正在走：{ timer }
let walkDir = 0 // 0.33.0 正在走的方向（-1 左 / 1 右），describeActivity 用
let glideTimer = null // 0.45.83 平滑滑动（游戏模式进出）进行中的定时器
/* 0.29.0 卡片联动：坐在 AuraDesk 的卡片上休息 */
const STAGE_H = 520 // .petstage 的 CSS 高度（style.css）
const SIT_HIPS = 0.37 // 坐姿时胯部离舞台底边的高度（占身高比例，跟 vrm-stage 的 -0.15h 对应；0.45.38 再调救脚——「脚踩地」的坐姿脚踝必然压在底边上被裁，改坐高凳式）
let rest = null // { cardId, fromY, timer }
let groundRest = null // 0.45.29 原地坐下休息：{ timer }（不占卡片，就地坐一会儿再站起来）
/* ---- 0.75.0 家具系统（副屏底部床+沙发，主人「角色能意识到有家具能躺能坐」） ----
 * 布局数学在 companion/furniture.js（纯函数）；这里管行为：自主探访、坐下/打盹、
 * 起身落回地面。坐姿锚点与坐卡片同一套公式（seatTop + 0.37 舞台高）。 */
const furniture = require('./furniture')
let furnRest = null // { item:{id,kind,name}, fromY, timer|null(持续坐), nap, gen }
let furnGen = 0 // 0.91.0（Spine 任务书 C3）落座代次：每次建账自增，过期定时器/回调对不上号就自弃
/* 0.75.9 坐姿微调（按家具种类）：SIT_HIPS 与 KINDS.seatH 都是估值（前者按 VRM 坐姿
 * 调的，后者是 3D 画布座垫面估高），真机截屏实测出偏差后调这里。值持久化进
 * cfg.furnSitNudge（patchCfgFnRef），重启不丢——校准循环（shot→nudge→shot）全程免重启。
 * dx=水平偏移、dy=垂直偏移（DIP px，屏幕坐标向下为正：dy>0 = 屁股往低处挪）。 */
const sitNudge = Object.assign(
  { sofa: { dx: 0, dy: 0 } },
  petCfg().furnSitNudge || {}
)
function setSitNudge (kind, dx, dy) {
  if (!sitNudge[kind]) return { ok: false, error: 'unknown kind: ' + kind }
  sitNudge[kind] = { dx: Number(dx) || 0, dy: Number(dy) || 0 }
  if (patchCfgFnRef) { try { patchCfgFnRef({ furnSitNudge: sitNudge }) } catch { } }
  log('[pet] 坐姿微调[' + kind + '] → dx=' + sitNudge[kind].dx + ' dy=' + sitNudge[kind].dy)
  return { ok: true, kind, ...sitNudge[kind] }
}
function getSitNudge () { return JSON.parse(JSON.stringify(sitNudge)) }
let furnTimer = null // 自主探访定时器（独立于 walkMode：walkMode 默认 off 但家具探访照常）
let inertia = null // 抛掷惯性：{ timer }
// 0.45.90 坐卡资格与防「坐住不挪窝」：起身 90s 冷却内不坐卡/不原地坐，且不重复选上一张卡
let cardCooldownUntil = 0
let lastCardId = ''
function canSitNow () {
  const vis = state.char && state.char.visual
  if (!vis) return false
  if (vis.vrm) return true
  if (require('../../shared/spine-video-profile').isTarget(vis)) return true
  if (vis.mode === 'spine' && vis.spine && vis.spine.sitSkel) return true // 渲染层切坐姿骨架演出
  return false
}
let roamHold = false // 渲染层说「正在对话/悬停」→ 暂停自主走动（免得说着话人走开）
let quietOn = false // S3 模型主动要求安静（pet_quiet）：不走动，到点或 minutes=0 解除
let paused = false // 0.18.0 第一批：右键「暂停」——停掉自主走动，恢复后照原档位继续
/* ---- 5.7 走到窗口顶边（ledge）----
 * 拖拽悬在某个可见窗口顶边附近松手 → 角色坐上「窗台」，之后每 700ms 跟随窗口移动，
 * 窗口关闭/最小化就摔下去。只读窗口几何（koffi EnumWindows），不读内容不注入。 */
const ledgeApi = require('./ledge')
let ledge = null // { hwnd, frac, timer }

function petCfg () {
  const g = store.get()
  return (g.global && g.global.companion) || {}
}

function setBroadcast (fn) { broadcast = fn }
function setWindowCtl (ctl) { windowCtl = ctl }
function setVisibilityListener (fn) { visibilityListener = typeof fn === 'function' ? fn : null }
let wsDirGetter = null
function setWsDirGetter (fn) { wsDirGetter = fn } // 0.75.8 缝③：家具休息回喂 mood 用
/** 0.24.0 随身服务：手机上的部位点摸 → 走 grab/drop 同一条广播通道，
 *  桌面角色当场播 motion_touch 反应动作（手机画面流里直接可见） */
function remoteTouchTap (part) {
  try { if (broadcast) broadcast('pet:touch', { kind: 'tap', part: String(part || '').slice(0, 20) }) } catch { }
}

/** 拖拽开始：anchor=当前锚点全局坐标；抓取偏移 = 锚点 - 光标当前位置 */
function dragStart (anchor) {
  if (!state.visible || drag) return
  leaveLedge() // 从窗台上被拎起来
  leaveCard(false) // 坐在卡片上被拎起来：先站起来、并把卡片还原
  leaveGroundRest(false) // 原地坐着被拎起来：先站起来
  leaveFurnitureRest(false) // 0.75.0 坐在家具上被拎起来：先站起来（nap off 广播在里面）
  stopWalk() // 被拎起来就停下脚步
  stopInertia()
  cancelGlide() // 0.45.83 滑动中也被拎起来：掐掉滑动，两路不抢坐标
  try {
    const { screen } = require('electron')
    const c = screen.getCursorScreenPoint()
    const a = (anchor && isFinite(anchor.x) && isFinite(anchor.y)) ? anchor : (state.pos || { x: c.x, y: c.y })
    drag = { offX: a.x - c.x, offY: a.y - c.y, timer: null, vx: 0, vy: 0, last: { x: c.x, y: c.y, t: Date.now() } }
    drag.timer = setInterval(() => {
      try {
        const p = screen.getCursorScreenPoint()
        const now = Date.now()
        // 采样速度（DIP/ms），指数平滑掉单帧抖动 → 松手时决定「放下」还是「甩出去」
        if (drag.last) {
          const dt = Math.max(1, now - drag.last.t)
          drag.vx = drag.vx * 0.6 + ((p.x - drag.last.x) / dt) * 0.4
          drag.vy = drag.vy * 0.6 + ((p.y - drag.last.y) / dt) * 0.4
        }
        drag.last = { x: p.x, y: p.y, t: now }
        state.pos = clampPos({ x: p.x + drag.offX, y: p.y + drag.offY })
        pushPos()
        // 跨屏诊断：光标一旦进入另一块显示器就记一行（不刷屏），
        // 排查「拖不过去」时能直接看出是坐标没跟上还是宿主没接管
        const d = screen.getDisplayNearestPoint(p)
        const dispKey = d.id + '@' + d.bounds.x + ',' + d.bounds.y
        if (dispKey !== drag.dispKey) {
          drag.dispKey = dispKey
          log('[pet] 拖拽跨屏 → 显示器 ' + d.bounds.width + 'x' + d.bounds.height + '@' + d.bounds.x + ',' + d.bounds.y +
            ' cursor=' + p.x + ',' + p.y + ' pos=' + Math.round(state.pos.x) + ',' + Math.round(state.pos.y))
        }
      } catch {}
    }, 16)
    armButtonProbe()
    // 5.7 拖拽期间每 700ms 采样一次窗口顶边（只读几何），悬在窗边给渲染层提示
    drag.ledgeCand = null
    drag.ledgeTimer = setInterval(sampleLedgeDuringDrag, 700)
    setTimeout(sampleLedgeDuringDrag, 120)
    // 拖拽期间所有桌面层窗口收鼠标：松手事件由光标所在窗口的渲染层上报（window 级 pointerup）
    try { if (windowCtl && windowCtl.setInteractive) windowCtl.setInteractive(true) } catch {}
    // 触摸语义：被拎起来（渲染层节流播报，不会每次拖都碎碎念）
    try { if (broadcast) broadcast('pet:touch', { kind: 'grab' }) } catch {}
    log('[pet] 主驱拖拽开始 anchor=' + Math.round(a.x) + ',' + Math.round(a.y) + ' cursor=' + c.x + ',' + c.y)
  } catch (e) { log('[pet] dragStart 失败:', e && e.message); dragEnd() }
}

/* v0.4.7 兜底探针：拖拽期间用 user32.GetAsyncKeyState(VK_LBUTTON) 轮询物理左键
 * 状态（PowerShell 子进程，纯 ASCII，零原生依赖）。渲染层 pointerup 在穿透窗口
 * 跨屏场景下实证会丢（粘滞根因），探针保证主进程能自主感知松手，最多延迟约
 * 1 秒（PowerShell 冷启动+Add-Type 编译）。正常松手仍以渲染层上报为准（毫秒级）。 */
function armButtonProbe () {
  try {
    const { spawn } = require('node:child_process')
    const probe = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      "Add-Type -Namespace W -Name N -MemberDefinition '[DllImport(\"user32.dll\")] public static extern short GetAsyncKeyState(int k);'; while($true){ if((( [W.N]::GetAsyncKeyState(1)) -band 0x8000) -eq 0){ Write-Output UP; exit }; Start-Sleep -Milliseconds 12 }"
    ], { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] })
    probe.stdout.on('data', () => { if (drag) dragEnd() })
    probe.on('error', () => {})
    drag.probe = probe
  } catch {}
}

/** 拖拽结束：停轮询+探针、按松手速度决定「放下 / 甩出去」、位置落盘、恢复穿透 */
function dragEnd (src) {
  let v = null
  let ledgeCand = null
  if (drag) {
    if (drag.timer) clearInterval(drag.timer)
    if (drag.ledgeTimer) clearInterval(drag.ledgeTimer)
    ledgeCand = drag.ledgeCand || null
    if (drag.probe) { try { drag.probe.kill() } catch {} }
    v = { x: drag.vx || 0, y: drag.vy || 0 }
    drag = null
    try { if (windowCtl && windowCtl.setInteractive) windowCtl.setInteractive(false) } catch {}
    log('[pet] 主驱拖拽结束 pos=' + (state.pos ? Math.round(state.pos.x) + ',' + Math.round(state.pos.y) : 'null') +
      ' v=' + Math.round(Math.hypot(v.x, v.y) * 1000) + 'px/s 来源=' + (src || 'unknown'))
  }
  const speed = v ? Math.hypot(v.x, v.y) : 0
  // 5.7 窗台：松手时角色悬在某个窗口顶边附近且没被甩出去 → 坐上去（跟随窗口）
  if (state.pos && ledgeCand && speed <= 0.6 && enterLedge(ledgeCand)) {
    if (patchCfgFnRef) { try { patchCfgFnRef({ petPos: state.pos }) } catch {} }
    return
  }
  try { if (broadcast) broadcast('pet:ledge', { on: false }) } catch {}
  // 甩出去：给一段惯性滑行（快速丢 → 撞边回弹 + 惊慌一句）
  if (state.pos && speed > 0.25) startInertia(v)
  // 触摸语义（对齐参考项目 TOUCH_KINDS）：拎起来放下 / 甩出去
  if (state.pos) {
    try { if (broadcast) broadcast('pet:touch', { kind: speed > 0.75 ? 'throw' : 'drop' }) } catch {}
  }
  if (state.pos) {
    if (patchCfgFnRef) {
      try { patchCfgFnRef({ petPos: state.pos }) } catch (e) { log('[pet] 位置保存失败:', e && e.message) }
    }
    pushPos()
  }
  scheduleWander() // 落地后重新开始自己溜达
}

/* ---------------- 5.7 窗台（ledge）：坐上窗口顶边并跟随 ---------------- */

/** 拖拽期间采样：锚点悬在某个可见窗口顶边附近 → 记住候选并给渲染层画提示线 */
function sampleLedgeDuringDrag () {
  if (!drag || !state.pos) return
  try {
    const cands = ledgeApi.topEdges(process.pid)
    let hit = null
    const minY = ledgeMinTop()
    for (const c of cands) {
      if (c.y < minY) continue // 顶边太靠屏幕上沿：坐上去会大半截出屏
      if (state.pos.y >= c.y - 8 && state.pos.y <= c.y + 80 &&
          state.pos.x >= c.x + 40 && state.pos.x <= c.x + c.w - 40) { hit = c; break }
    }
    drag.ledgeCand = hit
    try {
      if (broadcast) broadcast('pet:ledge', hit ? { on: true, x: hit.x, y: hit.y, w: hit.w, hint: true } : { on: false })
    } catch {}
  } catch { /* ledge 属增强体验，任何失败都静默 */ }
}

/** 窗台顶边的最低可用高度：虚拟桌面最上沿 + 180 DIP（给角色留露全身的空间） */
function ledgeMinTop () {
  try {
    const { screen } = require('electron')
    let minY = Infinity
    for (const d of screen.getAllDisplays()) minY = Math.min(minY, d.workArea.y)
    return (isFinite(minY) ? minY : 0) + 180
  } catch { return 180 }
}

/** 坐上窗台：x 按松手点在窗口宽度里的比例固定，y = 窗口顶边；每 700ms 跟随 */
function enterLedge (cand) {
  if (!cand || !state.pos) return false
  stopWalk()
  stopInertia()
  clearTimeout(walkTimer)
  walkTimer = null
  const frac = Math.max(0.08, Math.min(0.92, (state.pos.x - cand.x) / Math.max(1, cand.w)))
  ledge = { hwnd: cand.hwnd, frac, timer: null }
  state.pos = { x: Math.round(cand.x + frac * cand.w), y: Math.round(cand.y) }
  pushPos()
  try { if (broadcast) broadcast('pet:ledge', { on: true, seated: true }) } catch {}
  ledge.timer = setInterval(followLedge, 700)
  log('[pet] 坐上窗台:', cand.title, '@', Math.round(state.pos.x) + ',' + Math.round(state.pos.y))
  return true
}

/** 跟随：窗口挪了角色跟着挪；窗口没了/最小化 → 摔下去 */
function followLedge () {
  if (!ledge) return
  const r = ledgeApi.rectOf(ledge.hwnd)
  if (!r || r.h < 120 || r.w < 200) return fallOffLedge('窗口没了')
  const x = Math.round(Math.max(r.x + 40, Math.min(r.x + r.w - 40, r.x + ledge.frac * r.w)))
  const y = Math.round(r.y)
  if (!state.pos || state.pos.x !== x || state.pos.y !== y) {
    state.pos = { x, y }
    pushPos()
  }
}

/** 摔下窗台：顺一段惯性滑到底（startInertia 收尾会落盘 + 重新排走动） */
function fallOffLedge (why) {
  if (!ledge) return
  if (ledge.timer) clearInterval(ledge.timer)
  ledge = null
  try { if (broadcast) broadcast('pet:ledge', { on: false }) } catch {}
  log('[pet] 从窗台掉落:', why || '')
  if (state.pos) {
    startInertia({ x: 0, y: 0.35 })
  } else {
    scheduleWander()
  }
}

/** 静默离开窗台（走路/拎起/摆位/隐藏前调用） */
function leaveLedge () {
  if (!ledge) return
  if (ledge.timer) clearInterval(ledge.timer)
  ledge = null
  try { if (broadcast) broadcast('pet:ledge', { on: false }) } catch {}
}

/** 悬停按钮「溜达」：立刻起步走一段（坐窗台时先下来） */
function roamNow () {
  if (!state.visible || !state.pos) return
  leaveLedge()
  stopInertia()
  clearTimeout(walkTimer)
  walkTimer = null
  if (require('../../shared/spine-video-profile').isTarget(state.char && state.char.visual)) {
    // Explicit roam must leave the seated finish. The autonomous wander gate
    // intentionally rejects rest and may randomly choose to remain idle.
    const { screen } = require('electron')
    const b = screen.getDisplayNearestPoint(state.pos).workArea
    const lo = b.x + 90, hi = b.x + b.width - 90
    if (hi <= lo) return
    const direction = Math.random() < 0.5 ? -1 : 1
    const distance = 160 + Math.random() * 140
    let target = Math.max(lo, Math.min(hi, state.pos.x + direction * distance))
    if (Math.abs(target - state.pos.x) < 40) target = Math.max(lo, Math.min(hi, state.pos.x - direction * distance))
    walkTo(target, 46)
    return
  }
  startWander()
}

/* ---------------- 抛掷惯性：松手后角色自己滑一段，撞到屏边轻轻回弹 ---------------- */
function startInertia (v) {
  stopInertia()
  // 限速：太快的甩动不做成炮弹（视觉上会瞬移出屏）
  const cap = 3.2 // DIP/ms
  let vx = Math.max(-cap, Math.min(cap, v.x))
  let vy = Math.max(-cap, Math.min(cap, v.y))
  let crashed = false
  const timer = setInterval(() => {
    if (!state.pos || drag || !state.visible) { stopInertia(); return }
    const step = 16
    const raw = { x: state.pos.x + vx * step, y: state.pos.y + vy * step }
    const c = clampPos(raw)
    const hitX = Math.round(c.x) !== Math.round(raw.x)
    const hitY = Math.round(c.y) !== Math.round(raw.y)
    if (hitX) vx = -vx * 0.45 // 撞到左右边 → 回弹
    if (hitY) vy = -vy * 0.35 // 撞地/撞天 → 弹一下就趴住
    state.pos = { x: Math.round(c.x), y: Math.round(c.y) }
    pushPos()
    // 快撞上时算一次「摔倒」，让角色惊呼一句（每轮只播一次）
    if (!crashed && (hitX || hitY) && Math.hypot(vx, vy) > 0.5) {
      crashed = true
      try { if (broadcast) broadcast('pet:touch', { kind: 'crash' }) } catch {}
    }
    vx *= 0.9
    vy *= 0.9
    if (Math.hypot(vx, vy) < 0.02) {
      stopInertia()
      if (patchCfgFnRef && state.pos) {
        try { patchCfgFnRef({ petPos: state.pos }) } catch {}
      }
      scheduleWander()
    }
  }, 16)
  inertia = { timer }
}

function stopInertia () {
  if (inertia) { clearInterval(inertia.timer); inertia = null }
}

/* ---------------- 走 动（三档：关 / 悠闲 / 活跃） ---------------- */
function walkMode () {
  const m = petCfg().petWalk
  // 0.46.0 默认从 calm 改 off（用户 11-02：现在的 spine 只有坐姿素材，
  // 默认就坐在卡片/未关闭的程序上，不用来回溜达）；显式配了 calm/lively 照旧尊重。
  if (m === 'calm' || m === 'lively') return m
  return 'off'
}

function scheduleWander () {
  clearTimeout(walkTimer)
  walkTimer = null
  if (walkMode() === 'off' || !state.visible || drag || inertia || roamHold || quietOn || ledge || paused || rest || groundRest || furnRest) return
  // 悠闲：半分钟到一分钟挪一小段；活跃：十秒上下就来回走
  const wait = walkMode() === 'lively' ? 6000 + Math.random() * 9000 : 24000 + Math.random() * 26000
  walkTimer = setTimeout(startWander, wait)
}

function startWander () {
  walkTimer = null
  if (!state.visible || drag || inertia || roamHold || quietOn || ledge || paused || rest || groundRest || furnRest || !state.pos) { scheduleWander(); return }
  try {
    const { screen } = require('electron')
    // 只在角色当前所在屏的可用区域里走，不跨屏（跨屏拖拽是用户的事）
    const d = screen.getDisplayNearestPoint({ x: Math.round(state.pos.x), y: Math.round(state.pos.y) })
    const b = d.workArea
    const minX = b.x + 90
    const maxX = b.x + b.width - 90
    if (maxX - minX < 120) { scheduleWander(); return } // 屏太窄，不走
    // 先问问 AuraDesk 有没有卡片可坐（走过去 → 坐下 → 它把卡片放大）
    // 资格：3D 模型，或 Spine 且角色卡配了坐姿骨架（渲染层切骨架演出）
    const canSit = canSitNow()
    const sitAllowed = Date.now() > cardCooldownUntil // 0.45.90 起身冷却：强制先溜达
    if (canSit && sitAllowed && Math.random() < 0.55) {
      // 0.45.29：AuraDesk 上报文件（%TEMP%\auradesk-cards.json）一直没出现——
      // 它的渲染层 publishCards 从未发出（真机验证过文件不存在）。兜底：用窗台
      // 枚举找 AuraDesk 的窗口，把它的顶边当成一张「卡片」坐上去（视觉一致）
      let cards = visibleCards(petlink.readCards())
      if (!cards.length) cards = visibleCards(auraDeskWindowsAsCards())
      if (cards.length > 1) cards = cards.filter((c) => String(c.id) !== lastCardId) // 别老坐同一张
      const card = petlink.pickCard(cards, state.pos.x, state.pos.y, d)
      if (card) { restOnCard(card); return }
    }
    // 0.45.29 原地坐下休息：用户反馈「坐下/躺下这些动作从没见过」——坐卡联动没数据、
    // pet_act 模型很少主动用，那就让她自己偶尔坐一会儿（坐下→发呆→起身接着溜达）
    if (canSit && sitAllowed && Math.random() < 0.3) { restInPlace(); return }
    /* 0.45.54 站着待机（真根因修复）：自主活动以前只有「坐卡片 / 原地坐 / 走路」三种，
       从不出现「站着发呆」这个状态 → 渲染层待机 VRMA 池（7 条外采动作）自装进去后
       一次都没播过，用户看到的就是「动作还是一样」。这里给她 8~18s 站立停留，
       渲染层站住 2.2s 就会自己挑一条池内动作播。 */
    if (Math.random() < 0.35) { standIdle(8000 + Math.random() * 10000); return }
    const lively = walkMode() === 'lively'
    const dir = Math.random() < 0.5 ? -1 : 1
    const dist = (lively ? 160 : 80) + Math.random() * (lively ? 300 : 180)
    let target = state.pos.x + dir * dist
    target = Math.max(minX, Math.min(maxX, target))
    if (Math.abs(target - state.pos.x) < 40) {
      // 已经在边上 → 掉头走
      target = Math.max(minX, Math.min(maxX, state.pos.x - dir * dist))
    }
    // 0.30.0：慢下来。0.29.0 的 52/105px/s 配上渲染层 3 步/秒的步频 = 小跑，
    // 现在渲染层按「1.16~1.55 步/秒」算步频，位移速度也一起降一点才不显得赶。
    walkTo(target, lively ? 76 : 46) // px/s
  } catch { scheduleWander() }
}

let walkStartTimer = null // 0.75.2 起身拍：坐→站骨架切换先演完再迈步（见 walkTo）

function walkTo (targetX, speed, onDone) {
  // 0.98.53-rc.27-b39：距离 ≤64px 的地面步行不播 19s flow 走路大片，直接滑移落位。
  const fromX = state.pos ? state.pos.x : targetX
  if (Math.abs(targetX - fromX) <= 64 && !(groundRest || furnRest || rest)) {
    const ms = Math.max(160, Math.min(400, Math.round(Math.abs(targetX - fromX) / Math.max(1, speed) * 1000)))
    leaveLedge()
    const from = state.pos ? { ...state.pos } : { x: targetX, y: state.pos ? state.pos.y : 0 }
    state.pos = { x: Math.round(targetX), y: from.y }
    pushPos()
    setTimeout(() => { if (typeof onDone === 'function') onDone() }, ms)
    return
  }
  // 0.75.2 起身拍：坐着（卡片/原地/家具）被叫走时，坐→站的骨架切换和位移
  // 同帧发生的话，用户看到的就是「坐着滑走」。先广播站姿停 ~480ms 让
  // 「站起来」被看见，再广播 walk 迈步——链：起身→(转身翻转)→迈步→位移。
  const wasSeated = !!(groundRest || furnRest || rest)
  leaveLedge() // 走路 = 离开窗台
  leaveGroundRest(false) // 0.45.35 坐着被叫走：先站起来
  leaveCard(false) // 0.45.35 坐卡片上被叫走：先下来再走
  leaveFurnitureRest(false) // 0.75.0 坐家具上被叫走：先站起来落回地面
  stopWalk()
  const from = state.pos.x
  const videoProfile = require('../../shared/spine-video-profile')
  if (videoProfile.isTarget(state.char && state.char.visual)) {
    const dir = Math.sign(targetX - from) || 1
    const plan = videoProfile.flow(dir, wasSeated)
    // Keep the approved cadence. Translation begins only after the turn and
    // ends before the return turn; a seated start plays the real rise first.
    const began = Date.now() + 200
    walkDir = dir
    const videoMotion = { name: plan.name, startedAt: began + plan.rise * 1000,
      riseAt: wasSeated ? began : null }
    try { if (broadcast) broadcast('pet:walk', { on: true, dir, speed, videoMotion }) } catch {}
    const timer = setInterval(() => {
      if (!state.pos || drag || !state.visible || inertia) { stopWalk(); return }
      const elapsed = (Date.now() - began) / 1000
      const progress = videoProfile.progress(plan, elapsed)
      state.pos = { x: Math.round(from + (targetX - from) * progress), y: state.pos.y }
      pushPos()
      if (elapsed >= plan.total) {
        stopWalk(true)
        if (patchCfgFnRef && state.pos) { try { patchCfgFnRef({ petPos: state.pos }) } catch {} }
        if (typeof onDone === 'function') onDone()
        else restInPlace()
      }
    }, 16)
    walkAnim = { timer, videoMotion }
    return
  }
  const dur = Math.max(320, (Math.abs(targetX - from) / speed) * 1000)
  // 带上速度：渲染层按「步幅 ÷ 速度」算步频，活跃档步子迈得明显比悠闲档快
  walkDir = Math.sign(targetX - from) || 1
  const begin = () => {
    walkStartTimer = null
    if (!state.pos || drag || !state.visible || inertia || walkDir === 0) return
    const t0 = Date.now()
    try { if (broadcast) broadcast('pet:walk', { on: true, dir: walkDir, speed }) } catch {}
    const timer = setInterval(() => {
      if (!state.pos || drag || !state.visible || inertia) { stopWalk(); return }
      const p = Math.min(1, (Date.now() - t0) / dur)
      // 缓入缓出：起步和收步都轻一点，看起来像迈步而不是被拖动
      const e = p < 0.5 ? 2 * p * p : 1 - Math.pow(-2 * p + 2, 2) / 2
      state.pos = { x: Math.round(from + (targetX - from) * e), y: state.pos.y }
      pushPos()
      if (p >= 1) {
        stopWalk()
        // 自己走到哪就记到哪：下次启动从这继续，不会回到上次拖拽的位置
        if (patchCfgFnRef && state.pos) { try { patchCfgFnRef({ petPos: state.pos }) } catch {} }
        if (typeof onDone === 'function') onDone()
        else scheduleWander()
      }
    }, 16) // 0.45.50：33→16ms，配渲染层亚像素+过渡插值，走路不再 1~2px 顿挫
    walkAnim = { timer }
  }
  // 0.75.6 走路换装预备拍已删：主形象全程不换骨架（C 方案坐着挪），起身拍只留坐→走的节奏间隔
  if (wasSeated) {
    walkAnim = null
    walkStartTimer = setTimeout(begin, 480)
  } else {
    begin()
  }
}

/* ---------------- 卡片联动：走过去坐到卡片上（0.29.0） ---------------- */
function stageHeight () {
  const sc = Number(petCfg().petScale)
  return STAGE_H * (sc > 0 ? sc : 1)
}

function restOnCard (card, opt) {
  leaveLedge()
  leaveGroundRest(false)
  const cx = Math.round(Number(card.x) + Number(card.w) / 2)
  // 记住坐卡前的地面高度：坐上卡片时窗口会抬到卡片顶边，
  // 起身时必须落回来，否则之后待机/溜达一直悬在半空（0.31.0 用户报的「角色像漂浮的」）
  const fromY = state.pos ? state.pos.y : 0
  const near = state.pos && Math.abs(cx - state.pos.x) <= 64
  const land = () => {
    if (!state.pos) return
    // 锚点是「舞台底边中点」：坐姿胯部在底边上方 0.37 身高处，对齐卡片顶边
    state.pos = { x: cx, y: Math.round(Number(card.y) + stageHeight() * SIT_HIPS) }
    pushPos()
    if (patchCfgFnRef && state.pos) { try { patchCfgFnRef({ petPos: state.pos }) } catch {} }
    try { if (broadcast) broadcast('pet:pose', { pose: 'sit', style: 'card', immediate: true }) } catch {}
    petlink.writePet({ cardId: String(card.id || ''), mode: 'rest' })
    // 0.45.35 命令坐下 = 持续坐姿：不设自动起身闹钟，一直坐着直到被打断
    // （拎起来 / 叫她走路 / 命令站起来）。自主随机休息 0.98.3 起时长随心意（sampleRestStayMs）。
    const persistent = !!(opt && opt.persistent)
    const stay = persistent ? 0 : sampleRestStayMs()
    rest = {
      cardId: String(card.id || ''), fromY, sitY: Math.round(Number(card.y) + stageHeight() * SIT_HIPS),
      timer: persistent ? null : setTimeout(leaveCard, stay), persistent
    }
    log('[petlink] 坐到卡片', card.name || card.id, persistent ? '（持续坐，等叫起）' : '休息 ' + Math.round(stay / 1000) + 's')
  }
  // 0.98.53-rc.27-b39：近距（≤64px）原地坐下——绝不走 walkTo 的 19s flow 走路/转身大片
  if (near) { land(); return }
  walkTo(cx, 46, land)
}

/* ---------------- 0.45.35 命令坐下/站起来（主人 2026-10-31：坐下是持续动作，还要找卡片联动） ----------------
 * 与 restInPlace（自主随机休息，0.98.3 起时长随心意 sampleRestStayMs）的区别：
 *  1. 优先找卡片联动：AuraDesk 卡片文件 → 窗口顶边兜底 → 走过去坐下，都不行才原地坐
 *  2. 持续坐：不设自动起身闹钟，一直坐着直到被打断（拎起来/叫她走路/命令站起来） */
function sitOnCommand () {
  if (!state.visible) return { ok: false, reason: '角色当前没有显示' }
  if (drag) return { ok: false, reason: '正被拎着，放下再坐' }
  if (!canSitNow()) return { ok: false, reason: '当前形象没有坐姿（3D 模型，或配了坐姿骨架的 Spine 才能坐）' }
  if (furnRest && furnRest.item && furnRest.item.kind === 'sofa' && !furnRest.nap) {
    upgradeFurnRest('sit-command') // 0.91.0（C1）：短休计时还在 → 升级持续坐，旧计时失效
    return { ok: true, on: furnRest.item.name, already: true, note: '已经窝在沙发上了' }
  }
  if (furnRest) { try { leaveFurnitureRest(false) } catch { } }
  if (rest) return { ok: true, on: 'card', already: true, note: '已经坐在卡片上了' }
  if (groundRest && groundRest.persistent) return { ok: true, on: 'ground', already: true, note: '已经坐着了' }
  // 0.46.0 撤掉挂着的溜达定时器：不撤的话，boot 自动坐下后定时器到点会
  // startWander → leaveCard 把她从卡片上拽下来（真机 0.46.0 首启实测踩到）。
  clearTimeout(walkTimer); walkTimer = null
  try {
    const { screen } = require('electron')
    const d = screen.getDisplayNearestPoint({ x: Math.round(state.pos.x), y: Math.round(state.pos.y) })
    let cards = visibleCards(petlink.readCards())
    if (!cards.length) cards = visibleCards(auraDeskWindowsAsCards())
    const card = petlink.pickCard(cards, state.pos.x, state.pos.y, d)
    if (card) { restOnCard(card, { persistent: true }); return { ok: true, on: 'card', name: card.name || card.id } }
  } catch (e) { log('[pet] sitOnCommand 找卡片失败:', e && e.message) }
  // 没有可坐的卡片 → 家具兜底（0.75.0 沙发：走过去窝着，比原地坐有「家」感）
  const lay = furnitureLayout()
  const sofa = lay.displayId && lay.items.find((i) => i.kind === 'sofa')
  if (sofa && state.pos) {
    try {
      const { screen } = require('electron')
      const d = screen.getDisplayNearestPoint({ x: Math.round(state.pos.x), y: Math.round(state.pos.y) })
      if (d.id === lay.displayId) {
        leaveLedge(); leaveGroundRest(false); leaveCard(false)
        visitFurniture(sofa, { nap: false, persistent: true })
        log('[pet] 命令坐下 → 沙发联动（持续坐，等叫起）')
        return { ok: true, on: 'sofa' }
      }
    } catch (e) { log('[pet] 沙发联动失败:', e && e.message) }
  }
  // 没有可坐的卡片和家具 → 原地持续坐
  if (groundRest) { clearTimeout(groundRest.timer); groundRest.persistent = true; groundRest.timer = null; return { ok: true, on: 'ground', already: true } }
  groundRest = { timer: null, persistent: true }
  try { if (broadcast) broadcast('pet:pose', { pose: 'sit' }) } catch { }
  log('[pet] 命令坐下（持续坐，附近没有可坐的卡片）')
  return { ok: true, on: 'ground' }
}

function standOnCommand () {
  const a = leaveGroundRest(false)
  const b = leaveCard(false)
  const f = leaveFurnitureRest(false) // 0.75.0 坐家具上被叫起来：起身
  /* 0.77.1 毛边修复（11-16 真机实锤）：走向家具/卡片的半路被叫起——furnRest 还没
   * 建账，上面三个 leave 全 false → 返回 ok:false，但渲染层在途的 walkTo 继续
   * 走完并坐下了（实际成功却报失败）。停掉在途行走（含起身拍预备 timer），
   * 广播站姿，算成功；站着待机即可，不再排下一班溜达（他叫起=要她站住）。 */
  if (!a && !b && !f && (walkStartTimer || walkAnim)) {
    stopWalk()
    try { if (broadcast) broadcast('pet:pose', { pose: 'stand' }) } catch {}
    log('[pet] 命令站起（半路叫停，取消在途坐下）')
    return { ok: true, on: 'midwalk' }
  }
  if (a || b || f) scheduleWander()
  return { ok: !!(a || b || f) }
}

/** 0.45.29 兜底：AuraDesk 的卡片上报文件一直没出现（真机验证 %TEMP%\auradesk-cards.json
 *  不存在，它的渲染层 publishCards 从未发出）。从窗口枚举里找 AuraDesk 的窗口，
 *  把窗口顶边当一张「卡片」——坐上去的视觉与坐卡片一致（胯部贴顶边）。 */
function auraDeskWindowsAsCards () {
  try {
    return ledgeApi.topEdges(process.pid)
      .filter((w) => /auradesk/i.test(w.title))
      .map((w) => ({ id: 'auradesk-win-' + w.hwnd, name: 'AuraDesk', x: w.x, y: w.y, w: w.w, h: w.h }))
  } catch { return [] }
}

/**
 * 0.45.31 卡片可见性筛：只坐「顶边看得见」的卡片。
 * 用户 10-30 实测：他的任务栏在屏幕顶部，AuraDesk 窗口顶边≈0，她坐上去头和身子
 * 全在屏幕外、只剩腿垂在任务栏下面（外观=走走着突然瞬移到屏幕顶端）。
 * 规则：顶边要离工作区顶边足够远（头顶不伸出屏幕），顶边不能贴着工作区底边
 * （脚会伸进任务栏），近乎全屏的窗口不是卡片（那是桌面本身）。
 */
function visibleCards (cards) {
  try {
    const { screen } = require('electron')
    const needHeadroom = stageHeight() * 0.5 // 头顶在胯上 0.78 身高，留半舞台高做净空
    const ok = (cards || []).filter((c) => {
      const x = Number(c.x); const y = Number(c.y)
      const w = Number(c.w); const h = Number(c.h)
      if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(w) || !Number.isFinite(h)) return false
      for (const d of screen.getAllDisplays()) {
        const wa = d.workArea
        if (x + w < wa.x || x > wa.x + wa.width) continue // 横向不在这块屏
        if (y < wa.y + needHeadroom) continue             // 顶边太高=坐上去头出屏
        if (y > wa.y + wa.height - 60) continue           // 顶边贴底=脚垂进任务栏
        if (h > wa.height * 0.85) continue                // 最大化/全屏窗口不是卡片
        return true
      }
      return false
    })
    /* 0.92.2（11-18 真机实锤）：叠在沙发矩形里的卡片不是座位——沙发的 3D 画布占了
     * 这个视觉空间，坐在卡片顶边上=悬在沙发靠背上（boot 默认坐下选中 WorkBuddy 卡
     * 实锤）。这里滤掉后落空，调用方自然走沙发兜底/换下一张。
     * 单一出口：默认坐下、命令坐下、自主选卡全部过 visibleCards，一处滤全网生效。 */
    try {
      const sofa = (furnitureLayout().items || []).find((i) => i.kind === 'sofa')
      if (sofa) return require('./seatPlan').filterSofaClash(ok, sofa)
    } catch { /* 家具布局解析不了就不过滤（有卡片可坐好过没卡片悬空） */ }
    return ok
  } catch { return cards || [] }
}

/** 0.45.54 站着待机：纯站立停留 8~18s（不坐、不走），给渲染层待机 VRMA 腾出窗口。
 *  渲染层的逻辑是「站住满 2.2s 播一条池内动作」，所以这段停留必然看得到动作。 */
let standTimer = null
function standIdle (ms) {
  // 0.91.0（C3）：守卫补 furnRest——坐着待机档无权把沙发/卡片上的人广播成站着
  if (drag || ledge || rest || groundRest || furnRest || !state.visible) { scheduleWander(); return }
  clearTimeout(standTimer)
  try { if (broadcast) broadcast('pet:pose', { pose: 'stand' }) } catch { }
  log('[pet] 站着待机 ' + Math.round(ms / 1000) + 's')
  standTimer = setTimeout(() => { standTimer = null; scheduleWander() }, ms)
}

/** 0.98.3 自主休息时长抽样（主人 11-24：盘腿/坐下是「随心意」的姿态，不是 30 秒动作——
 *  正常坐十几分钟很平常，只坐 30 秒反而不正常）。重尾分段（与 0.98.2 自语间隔同一哲学）：
 *  30% 短歇（30s~2min）/ 40% 常速（2~8min）/ 20% 慢热（8~18min）/ 10% 长坐（18~30min）。 */
function sampleRestStayMs (rand) {
  const r = typeof rand === 'function' ? rand : Math.random
  const pick = (a, b) => a + r() * (b - a)
  const u = r()
  let ms
  // 0.98.4 主人口径：坐下/盘腿就是打算坐一阵子的，10 分钟以内全删——
  // 最短 10 分钟，重尾保留在 10~30 分钟内（约半数 10~14，三成 14~20，两成 20~30）。
  if (u < 0.50) ms = pick(10 * 60_000, 14 * 60_000)
  else if (u < 0.80) ms = pick(14 * 60_000, 20 * 60_000)
  else ms = pick(20 * 60_000, 30 * 60_000)
  return Math.round(ms)
}

/** 0.45.29 原地坐下休息：不占卡片，就地坐下发呆（0.98.3 起时长随心意，见 sampleRestStayMs）。
 *  渲染层 setPose('sit') 是程序化姿势（能无限保持），比一次性官方 clip 更像「坐着歇会儿」。 */
function restInPlace () {
  if (groundRest || drag || ledge || rest || !state.visible) return
  try { if (broadcast) broadcast('pet:pose', { pose: 'sit' }) } catch { }
  const stay = sampleRestStayMs()
  groundRest = { timer: setTimeout(() => leaveGroundRest(true), stay) }
  log('[pet] 原地坐下休息 ' + Math.round(stay / 1000) + 's')
}

function leaveGroundRest (thenWander) {
  if (!groundRest) return false
  clearTimeout(groundRest.timer)
  groundRest = null
  cardCooldownUntil = Date.now() + 90000 // 0.45.90 起身冷却
  try { if (broadcast) broadcast('pet:pose', { pose: 'stand' }) } catch { }
  if (thenWander !== false) scheduleWander()
  return true
}

function leaveCard (thenWalk) {
  if (!rest) return false
  clearTimeout(rest.timer)
  cardCooldownUntil = Date.now() + 90000 // 0.45.90 起身冷却：先溜达再考虑坐下一次
  lastCardId = String(rest.cardId || '')
  // 落回坐卡前的地面高度（x 保持当前位置）：不还原 y 角色就会悬空待机。
  // 边界：记住的高度不比卡片锚点低（上次悬空时配置里存的就是卡片高度 y）→
  // 说明那不是地面，回落到当前屏幕工作区底边自愈
  if (state.pos) {
    let fy = Number.isFinite(rest.fromY) ? rest.fromY : -Infinity
    /* 0.75.9 双保险：① fromY 必须在「地面带」内（工作区底边上方一个舞台高内）——
     * fromY 可能是上次异常状态残留的悬空 y（如半路冻住的 petPos 被当成了坐卡前的地面），
     * 旧版只查 fy > sitY，790 这种悬空值能溜过去 → 起身后悬空走路（18:42 真机实锤）。
     * ② 兜底公式原来写 ground - stageHeight（=790），但站姿锚点实测就是工作区底边
     * （18:57 起立实锤 pos.y=1440）——旧行为等于让她悬空一个舞台高。 */
    try {
      const { screen } = require('electron')
      const d = screen.getDisplayNearestPoint({ x: Math.round(state.pos.x), y: Math.round(state.pos.y) })
      const ground = d.workArea.y + d.workArea.height
      if (!(fy <= ground && fy >= ground - stageHeight() * 1.1)) fy = -Infinity
      if (!Number.isFinite(fy)) fy = ground
      if (Number.isFinite(fy)) state.pos = { x: state.pos.x, y: Math.round(fy) }
    } catch {
      if (Number.isFinite(rest.fromY) && rest.fromY > rest.sitY) {
        state.pos = { x: state.pos.x, y: Math.round(rest.fromY) }
      }
    }
  }
  rest = null
  try { if (broadcast) broadcast('pet:pose', { pose: 'stand' }) } catch {}
  petlink.writePet(null)
  if (thenWalk !== false) scheduleWander()
  return true
}

function stopWalk (completed = false) {
  if (walkStartTimer) { clearTimeout(walkStartTimer); walkStartTimer = null } // 起身拍未落地的也要收
  if (walkAnim) { clearInterval(walkAnim.timer); walkAnim = null }
  walkDir = 0
  try { if (broadcast) broadcast('pet:walk', { on: false, completed }) } catch {}
}

/* ---------------- 0.75.0 家具系统：布局广播 / 自主探访 / 坐下打盹 ----------------
 * 主人原话：「我需要的是，莱莎想要躺下的时候可以真正睡着的床……坐下的时候可以
 * 自己选择坐沙发还是坐卡片……需要锁定到副屏的右下角」。
 * **0.75.8 v2 上线**：家具换成莱莎2 本体提取的 3D 模型（gust_tools→glTF→three.js），
 * 画风与角色同源美术；布局锁副屏右下角；床=真睡着（点播睡到被叫醒/自发 2~4 分钟）。
 * 降级链：渲染层 3D 加载失败（无 WebGL/资产缺失）会上报 furn3dReport({ok:false}) →
 * furnitureLayout 返回空 → 躺词走 napOnCommand 的右下角地面兜底，行为不悬空。 */
function furnitureLayout () {
  try {
    const { screen } = require('electron')
    const c = petCfg()
    if (c.petFurnitureOn === false || furn3dBroken) { log('[pet] furnitureLayout: 空（cfg=' + c.petFurnitureOn + ' broken=' + furn3dBroken + '）'); return { displayId: null, items: [] } }
    const d = furniture.pickDisplay(screen)
    if (!d) { log('[pet] furnitureLayout: 无屏'); return { displayId: null, items: [] } }
    return {
      displayId: d.id,
      displayBounds: { x: d.bounds.x, y: d.bounds.y, width: d.bounds.width, height: d.bounds.height },
      items: furniture.layoutFor(d, c.petScale)
    }
  } catch (e) { log('[pet] furnitureLayout 异常: ' + (e && e.message)); return { displayId: null, items: [] } }
}

/* 渲染层 3D 家具加载结果（pet:furn3d-report）：任一失败 → 本会话内家具下线（降级兜底），
 * cfg 变更（setCfg 重排）时复位重试。 */
let furn3dBroken = false
function furn3dReport (d) {
  const ok = !!(d && d.ok)
  if (!ok && !furn3dBroken) {
    furn3dBroken = true
    log('[pet] 3D 家具加载失败（渲染层上报），家具降级为右下角地面打盹')
    pushFurniture()
  } else if (ok && furn3dBroken) {
    furn3dBroken = false // 渲染层重启/恢复：解除降级
    pushFurniture()
  }
}

function pushFurniture () {
  const lay = furnitureLayout()
  /* 0.91.0（Spine 任务书 C3）：座位失效（家具被关/换屏/布局重排把当前座位除名）→
   * 结束占座，起身回退可见落点（leaveFurnitureRest 内部按当前屏工作区底边落回地面）。
   * corner 是地面位没有「座位」概念，豁免。 */
  if (furnRest && furnRest.item.kind !== 'corner') {
    const still = lay.displayId && lay.items.find((i) => String(i.id) === String(furnRest.item.id))
    if (!still) {
      log('[pet] 座位失效（' + (furnRest.item.name || furnRest.item.kind) + ' 不在当前布局）→ 起身回退')
      leaveFurnitureRest(true, 'seat-invalid')
    }
  }
  log('[pet] pushFurniture: displayId=' + lay.displayId + ' items=' + lay.items.length)
  try { if (broadcast) broadcast('pet:furniture', lay) } catch {}
}

/** 家具探访的空闲判定（与 scheduleWander 同一守卫口径 + 不在走动中） */
function furnIdle () {
  return state.visible && !drag && !inertia && !roamHold && !quietOn && !ledge && !paused &&
    !rest && !groundRest && !furnRest && !walkAnim
}

/** 心情低迷读数（缝①：mood→行为）。index 惰性 require 防循环依赖（petBridge 同款）。 */
function moodLowNow () {
  try {
    const idx = require('./index')
    const v = (typeof idx.moodNow === 'function') ? idx.moodNow() : null
    const n = v == null ? NaN : Number(v)
    return Number.isFinite(n) ? n < 0.3 : false
  } catch { return false }
}

/** 自发版右下角打盹（mood 低迷/无家具降级时走这里）：等于 napOnCommand 但静默——
 *  不在副屏、拎着等场景直接放弃这班，不报错不提醒。0.75.7 部署版漏了定义（只有调用），
 *  0.75.8 补上。 */
function visitCornerNap () {
  try { napOnCommand() } catch { /* 静默：自发行为不许抛 */ }
}

function scheduleFurnitureVisit () {
  clearTimeout(furnTimer)
  furnTimer = null
  // 2.5~7.5 分钟一班；到点还要过 tryFurnitureVisit 的随机门，不会每次都去
  furnTimer = setTimeout(tryFurnitureVisit, 150000 + Math.random() * 450000)
}

function tryFurnitureVisit () {
  furnTimer = null
  scheduleFurnitureVisit() // 无论这次去不去，先排下一班
  if (!furnIdle() || !canSitNow() || !state.pos) return
  // 家具被关/3D 失败时：只有心情低迷才自己去右下角打个盹（缝①的「收着」补「窝着」）
  if (petCfg().petFurnitureOn === false || furn3dBroken) {
    if (moodLowNow()) visitCornerNap({ auto: true })
    return
  }
  const lay = furnitureLayout()
  if (!lay.displayId || !lay.items.length) return
  const low = moodLowNow()
  // 心情好时 60% 的班次跳过（别太勤）；低迷时必去——累了就该去躺着（缝①的「收着」补「窝着」）
  if (!low && Math.random() > 0.4) return
  const sofa = lay.items.find((i) => i.kind === 'sofa')
  /* 0.90.0（DC 任务书 D/DC06 实锤）：原来 `const d` 写在上面那个 try 的块作用域里，
     下面 pickCard(...) 读它必抛 ReferenceError → 落进「卡片枚举失败就当没卡片」的
     静默兜底——自主选卡从未真正生效过，一直走的都是沙发/兜底分支。提升作用域修掉。 */
  let dispNow = null
  try {
    const { screen } = require('electron')
    dispNow = screen.getDisplayNearestPoint({ x: Math.round(state.pos.x), y: Math.round(state.pos.y) })
    if (dispNow.id !== lay.displayId) return // 她不在家具那块屏：不过屏（跨屏拖拽是用户的事）
  } catch { return }
  // 低迷 → 沙发上真睡着（0.79.0 床下线：原「偏床」迁沙发；无沙发时走右下角地面兜底）；
  // 不低迷 → 主人原话「坐下的时候可以自己选择坐沙发还是坐卡片」：
  // 一半走沙发，一半复用坐卡片的选择逻辑（没卡片可坐时落回沙发）
  if (low && sofa && Math.random() < 0.7) { visitFurniture(sofa, { nap: true }); return }
  if (Math.random() < 0.5 && sofa) { visitFurniture(sofa, {}); return }
  try {
    let cards = visibleCards(petlink.readCards())
    if (!cards.length) cards = visibleCards(auraDeskWindowsAsCards())
    if (cards.length > 1) cards = cards.filter((c) => String(c.id) !== lastCardId)
    /* 0.90.0：座位裁决统一走 seatPlan（遮挡检查 + 明确回退原因）——
       沙发先过检，卡片逐个过检，全不合格给明确原因，不再静默。 */
    const stageRect = (function () { try { const st = require('../stage'); const b = st.rect && st.rect(); return b } catch { return null } })()
    const pick = require('./seatPlan').pickSeat({
      sofa, cards, stageRect,
      workArea: dispNow ? dispNow.workArea : null,
      scale: petCfg().petScale,
      anchorOf: (it) => ({ x: it.x + it.w / 2, y: it.y }),
      lastCardId
    })
    if (pick.kind === 'card') { restOnCard(pick.item); return }
    if (pick.kind === 'sofa') { visitFurniture(sofa, {}); return }
    log('[pet] 自主探访：没有合格座位（' + pick.why + '），这班放弃')
  } catch { /* 卡片枚举失败就当没卡片 */ }
  if (sofa) visitFurniture(sofa, {})
}

/** 走到家具跟前坐下（坐姿锚点公式与 restOnCard 完全一致：seatTop + 0.37 舞台高）。
 *  0.79.0 床下线：沙发兼任两种模式——
 *  opt.nap=true → 窝进沙发闭眼睡着（渲染层 nap 模式：低头驱动+闭眼贴片循环）——真睡着；
 *  否则 → 窝在沙发上发呆（普通坐姿）；
 *  corner（无家具兜底）→ 副屏右下角地面坐下闭眼睡，y 不动（本来就在地面）。 */
function visitFurniture (item, opt) {
  if (!item) return
  /* 0.75.8 修：换家具先退掉旧 furnRest——不然旧的「自发睡 2~4 分钟」闹钟
   * 会到点把正在新座位上的她踢下来（床→沙发切换必踩） */
  if (furnRest) { try { clearTimeout(furnRest.timer) } catch { } furnRest = null }
  const near = state.pos && Math.abs(item.spotX - state.pos.x) <= 64
  const land = () => {
    if (!state.pos || drag || !state.visible) return
    const nap = !!(opt && opt.nap)
    const corner = !!(opt && opt.corner)
    const sofaSit = item.kind === 'sofa' && !nap && !corner
    const persistent = !!(opt && opt.persistent) || sofaSit
    const stay = corner || nap ? (120000 + Math.random() * 120000) : 0
    furnRest = {
      item: { id: item.id, kind: item.kind, name: item.name },
      fromY: state.pos.y,
      sitAt: Date.now(),
      plannedMs: persistent ? 0 : stay,
      timer: persistent ? null : setTimeout(() => leaveFurnitureRest(true, 'planned-up'), stay),
      nap,
      gen: ++furnGen
    }
    if (corner) {
      state.pos = { x: item.spotX, y: state.pos.y }
    } else {
      const nd = sitNudge[item.kind] || { dx: 0, dy: 0 }
      state.pos = { x: item.spotX + nd.dx, y: Math.round(item.seatTop + stageHeight() * SIT_HIPS + nd.dy) }
    }
    pushPos()
    if (patchCfgFnRef && state.pos) { try { patchCfgFnRef({ petPos: state.pos }) } catch {} }
    try { if (broadcast) broadcast('pet:pose', { pose: 'sit', style: corner ? 'ground' : item.kind, immediate: true }) } catch {}
    if (nap) {
      try { if (broadcast) broadcast('pet:cmd', { kind: 'nap', on: true }) } catch {}
      log('[pet] ' + (corner ? '走到副屏右下角坐下睡着' : '走到' + item.name + '边坐下打盹') + (persistent ? '（持续，等叫起）' : ' ' + Math.round(stay / 1000) + 's'))
    } else {
      log('[pet] 窝进' + item.name + (persistent ? '（持续坐 gen=' + furnRest.gen + '，明确叫起/拎起/座位失效才起身）' : '休息 ' + Math.round(stay / 1000) + 's'))
    }
  }
  // 0.98.53-rc.27-b39：近距/已在座位旁 ≤64px 直接原地落座，严禁触发 walkTo/flow 视频流
  if (near) { land(); return }
  walkTo(item.spotX, 46, land)
}

/** 0.75.7 无家具时代的真打盹：走到副屏右下角坐下闭眼睡。
 *  主人原话：「莱莎想要躺下的时候可以真正睡着的床，不是这种床……需要锁定到副屏的右下角」
 *  ——3D 床（莱莎2 模型提取 gust_tools→glTF）就位前的过渡位，位置锁死右下角。
 *  返回 null=位置解析不了（调用方兜底）；{ ok:false }=现在去不了。 */
function napOnCommand () {
  if (!state.visible) return { ok: false, reason: '角色当前没有显示' }
  if (drag) return { ok: false, reason: '正被拎着，放下再去' }
  if (!canSitNow()) return { ok: false, reason: '当前形象没有坐姿骨架，坐不了' }
  if (furnRest && furnRest.item.kind === 'corner') {
    return { ok: true, on: '副屏右下角', already: true, note: '已经在右下角睡着了' }
  }
  clearTimeout(walkTimer); walkTimer = null
  let spotX = null
  try {
    const { screen } = require('electron')
    const d = furniture.pickDisplay(screen) // 副屏优先（同家具选屏口径）
    if (!d) return null
    const here = screen.getDisplayNearestPoint({ x: Math.round(state.pos.x), y: Math.round(state.pos.y) })
    if (here.id !== d.id) return { ok: false, reason: '打盹的位置在另一块屏上（把角色拖过去后再试）' }
    const scale = Number(petCfg().petScale) > 0 ? Number(petCfg().petScale) : 1
    spotX = d.workArea.x + d.workArea.width - Math.round(140 * scale) // 右下角：距右边缘 140*scale
  } catch { return null }
  leaveLedge()
  leaveGroundRest(false)
  leaveCard(false)
  visitFurniture({ id: 'nap-corner', kind: 'corner', name: '副屏右下角', spotX }, { nap: true, persistent: true, corner: true })
  return { ok: true, on: '副屏右下角', note: '正走过去，到了就闭眼睡着' }
}

function leaveFurnitureRest (thenWander, why) {
  if (!furnRest) return false
  const wasNap = !!furnRest.nap // 先记：下面马上清空 furnRest
  /* 0.90.0（DC 任务书 D/DC07）：起身原因落账——planned-up（计划到点）/
     user-command（明确起身）/ replaced（换座位）。旧定时器只能给 planned-up；
     「谁把她拉起来的」从此在日志里有答案。 */
  const whyText = String(why || (furnRest.timer ? 'external' : 'no-timer'))
  const satMs = furnRest.sitAt ? Date.now() - furnRest.sitAt : 0
  log('[pet] 起身（' + whyText + '）：' + (furnRest.item && furnRest.item.name || '?') +
    (furnRest.plannedMs ? '，计划 ' + Math.round(furnRest.plannedMs / 1000) + 's' : '（持续坐）') +
    '，实际坐了 ' + Math.round(satMs / 1000) + 's')
  clearTimeout(furnRest.timer)
  furnRest = null
  cardCooldownUntil = Date.now() + 60000 // 起身冷却：先溜达/站着待机一阵再考虑坐下
  try { if (broadcast) broadcast('pet:cmd', { kind: 'nap', on: false }) } catch {}
  try { if (broadcast) broadcast('pet:pose', { pose: 'stand' }) } catch {}
  // 落回家具所在屏的地面（工作区底边）：不落回 fromY——万一中途屏变过，
  // 地面锚点永远是对的，角色不会悬空
  if (state.pos) {
    try {
      const { screen } = require('electron')
      const d = screen.getDisplayNearestPoint({ x: Math.round(state.pos.x), y: Math.round(state.pos.y) })
      state.pos = { x: state.pos.x, y: d.workArea.y + d.workArea.height }
      pushPos()
      if (patchCfgFnRef) { try { patchCfgFnRef({ petPos: state.pos }) } catch {} }
    } catch {}
  }
  if (thenWander !== false) scheduleWander()
  // 缝③补线（主人 11-16：「所有系统要互相配合互相成就」）：她自己的休息也喂自己的心情
  // ——睡了个觉/窝了会儿沙发，起来心情该好一点。照 autonomy「活动完成 mood+0.06」
  // 同款写法：睡饱（nap，含床/右下角真睡着）+0.08，普通坐（沙发）+0.05；满格不写（不重置回血计时）
  try {
    const selfMod = require('./self')
    const ws = wsDirGetter ? wsDirGetter() : null
    if (ws) {
      const st0 = selfMod.getState(ws)
      const m0 = Number(st0.mood)
      if (Number.isFinite(m0) && m0 < 1) {
        const m1 = Math.min(1, m0 + (wasNap ? 0.08 : 0.05))
        selfMod.patchState(ws, { mood: m1, moodAt: Date.now() })
        log('[pet] 休息结束 → mood +' + (wasNap ? '0.08' : '0.05') + '（' + m0.toFixed(2) + ' → ' + m1.toFixed(2) + '）')
      }
    }
  } catch { }
  return true
}

/** 0.91.0（Spine 任务书 C1）：短休中再次被要求坐下 → 升级为持续坐，旧计时失效，
 * 原地保持姿态（不重走走路落座链、不挪窝）。返回是否真的升级了。 */
function upgradeFurnRest (why) {
  if (!furnRest || furnRest.nap || !furnRest.timer) return false
  clearTimeout(furnRest.timer)
  furnRest.timer = null
  furnRest.plannedMs = 0
  log('[pet] ' + (furnRest.item && furnRest.item.name || '座位') + '点播升级（' + why + '）：旧短休计时作废 → 持续坐（原地保持）')
  return true
}

/** 模型点播入口（petBridge 躺下/打盹/沙发词 → 这里）。返回 null = 本机没有可用家具，
 *  调用方走旧兜底路径；返回 { ok:false, reason } = 有家具但这次去不了。 */
function furnitureCommand (kind) {
  // 0.79.0 床下线：床词/打盹词 → 沙发打盹（真睡着照旧）；沙发词 → 沙发普通坐
  const want = 'sofa'
  const nap = kind === 'bed'
  if (!state.visible) return { ok: false, reason: '角色当前没有显示' }
  if (drag) return { ok: false, reason: '正被拎着，放下再去' }
  if (!canSitNow()) return { ok: false, reason: '当前形象没有坐姿骨架，坐不了家具' }
  if (furnRest && furnRest.item.kind === want) {
    // 0.91.0（C1）：还在旧短休计时里 → 升级持续坐，旧计时失效，原地保持
    if (upgradeFurnRest('furniture-command')) {
      return { ok: true, on: furnRest.item.name, already: true, note: '已经' + (furnRest.nap ? '趴在' : '窝在') + furnRest.item.name + '上了（升级为持续坐）' }
    }
    if (furnRest.nap && !nap) {
      /* 0.91.0（C1）：睡着被点播「坐沙发」→ 原地醒来改持续坐（不挪窝）。
       * 旧语义直接 already 拒掉——「叫她坐沙发」在她睡着时永远无效，不是用户要的。 */
      clearTimeout(furnRest.timer)
      furnRest.timer = null
      furnRest.nap = false
      furnRest.plannedMs = 0
      try { if (broadcast) broadcast('pet:cmd', { kind: 'nap', on: false }) } catch {}
      log('[pet] 沙发点播唤醒：闭眼贴片下线，原地改持续坐（gen=' + furnRest.gen + '）')
      return { ok: true, on: furnRest.item.name, already: true, note: '在' + furnRest.item.name + '上醒来，改持续坐' }
    }
    return { ok: true, on: furnRest.item.name, already: true, note: '已经' + (furnRest.nap ? '趴在' : '窝在') + furnRest.item.name + '上了' }
  }
  clearTimeout(walkTimer); walkTimer = null
  const lay = furnitureLayout()
  const item = lay.items.find((i) => i.kind === want)
  if (!item || !lay.displayId) return null // 无家具（或被关掉）→ 调用方兜底
  try {
    const { screen } = require('electron')
    const d = screen.getDisplayNearestPoint({ x: Math.round(state.pos.x), y: Math.round(state.pos.y) })
    if (d.id !== lay.displayId) return { ok: false, reason: furniture.KINDS[want].name + '在另一块屏上，过不去（把角色拖到那块屏后再试）' }
  } catch { return null }
  leaveLedge()
  leaveGroundRest(false)
  leaveCard(false)
  visitFurniture(item, { nap, persistent: true })
  return { ok: true, on: furniture.KINDS[want].name, note: '正走过去' + (nap ? '打盹' : '坐下') }
}


/** 0.33.0 自我状态感知：把「她此刻正在做什么」讲给会话层。
 *  主人每次开口时由 assistant 侧调用并注入上下文——
 *  以前走动/坐卡片/被拎着只是状态机在转，她自己完全不知道自己在干嘛。
 *  返回 null = 普通待机，没什么值得说的（不占通知额度）。 */
/** 0.80.0 常态语音分诊：真睡着=听不到（床盹/角落地睡都是 nap 语义）；窝着休息=清醒。
 *  triage.js 用（睡着时 ambient 语音连留痕都不做——睡着就是没听见，世界要真实） */
function voiceRestState () {
  const asleep = !!(groundRest || (furnRest && furnRest.nap))
  const label = asleep
    ? '真睡着'
    : (furnRest && !furnRest.nap ? '窝在' + furnRest.item.name + '上（清醒）'
      : (rest ? '坐卡片休息（清醒）' : ''))
  return { asleep, label }
}

function describeActivity () {
  if (!state.visible) return null
  if (drag) return '正被他拎在手里'
  if (inertia) return '刚被甩出去，正滑行减速'
  if (rest) return '正坐在一张卡片上休息'
  if (groundRest) return '正坐在地上休息'
  if (furnRest) {
    if (furnRest.item.kind === 'corner') return '在副屏右下角闭眼睡着（真睡着，得叫她才醒）'
    return furnRest.nap
      ? ('正靠在' + furnRest.item.name + '上闭眼睡着（真睡着' + (furnRest.timer ? '，睡一阵自己醒' : '，得叫她才醒') + '）')
      : ('正窝在' + furnRest.item.name + '上休息')
  }
  if (ledge) return '正趴在某个窗口的顶边（窗台）上'
  if (walkAnim) return walkDir < 0 ? '正在屏幕上往左走（自己溜达）' : '正在屏幕上往右走（自己溜达）'
  if (quietOn) return '正在安静模式里待着（不走动、不主动出声）'
  if (paused) return '活动被暂停了（他按了暂停）'
  return null
}

/** 设置变更（走动档位/全屏让位）后重排行为 */
function refreshBehavior () {
  stopWalk()
  scheduleWander()
  // 0.75.8：cfg 变更给 3D 家具一次复活机会（渲染层也可能刚换屏/换 scale）
  if (furn3dBroken) { furn3dBroken = false; log('[pet] cfg 变更，3D 家具降级解除待渲染层复验') }
  pushFurniture()
}

/* ---------------- S3：模型驱动走动（pet_move_to）/ 安静（pet_quiet） ---------------- */
function resolveTargetX (to) {
  const { screen } = require('electron')
  if (!state.pos) return null
  const d = screen.getDisplayNearestPoint({ x: Math.round(state.pos.x), y: Math.round(state.pos.y) })
  const b = d.workArea
  let x = null
  if (typeof to === 'number' && isFinite(to)) x = b.x + b.width * Math.min(1, Math.max(0, to))
  else if (to === 'cursor') x = screen.getCursorScreenPoint().x
  else if (to === 'left') x = b.x + 80
  else if (to === 'right') x = b.x + b.width - 80
  else if (to === 'center') x = b.x + b.width / 2
  if (x == null) return null
  // 夹到整个虚拟桌面（不是当前屏）：模型说「走到鼠标那边」时鼠标可能在另一块屏，
  // 之前按本屏 left/right 夹会把目标压回原屏 → 看起来「永远走不过去」。
  let minX = b.x + 60, maxX = b.x + b.width - 60
  try {
    const all = screen.getAllDisplays()
    if (all.length > 1) {
      let lo = Infinity, hi = -Infinity
      for (const t of all) { lo = Math.min(lo, t.workArea.x); hi = Math.max(hi, t.workArea.x + t.workArea.width) }
      minX = lo + 60; maxX = hi - 60
    }
  } catch {}
  return Math.round(Math.max(minX, Math.min(maxX, x)))
}

/**
 * 走到指定位置；返回 Promise：
 *  { ok:true, x, ms } 到位 / { ok:false, reason, x?, interrupted? } 被打断或没走到
 * 最多等 30 秒（拖动、隐藏、崩溃都算打断）。
 */
function moveToFraction (to, run) {
  return new Promise((resolve) => {
    if (!state.visible) return resolve({ ok: false, reason: '角色当前没有显示在桌面上' })
    if (!state.pos) return resolve({ ok: false, reason: '角色位置还没就绪' })
    const target = resolveTargetX(typeof to === 'string' && /^-?\d+(\.\d+)?$/.test(to) ? Number(to) : to)
    if (target == null) return resolve({ ok: false, reason: '不支持的目标：' + String(to) })
    const from = state.pos.x
    const dist = Math.abs(target - from)
    if (dist < 6) return resolve({ ok: true, x: Math.round(from), ms: 0 })
    const speed = run ? 190 : 62 // px/s：跑三倍多，但不会瞬移
    clearTimeout(walkTimer)
    walkTimer = null
    walkTo(target, speed)
    const t0 = Date.now()
    const timer = setInterval(() => {
      if (!state.pos) { clearInterval(timer); return resolve({ ok: false, reason: '角色消失了' }) }
      const arrived = Math.abs(state.pos.x - target) <= 6
      const interrupted = drag || !walkAnim
      const timeout = Date.now() - t0 > 30000
      if (arrived || interrupted || timeout) {
        clearInterval(timer)
        if (arrived) return resolve({ ok: true, x: Math.round(state.pos.x), ms: Date.now() - t0 })
        return resolve({
          ok: false,
          interrupted: !!interrupted,
          reason: timeout ? '30 秒内没走到' : (drag ? '被拖拽打断' : '走动被打断'),
          x: Math.round(state.pos.x)
        })
      }
    }, 100)
  })
}

/** 安静开关：关掉自主走动（不影响用户设置的档位，解除后照原档位继续） */
function setQuiet (on) {
  const next = !!on
  if (next === quietOn) return
  quietOn = next
  if (next) {
    // 0.98.53-rc.27-b39：安静模式/进游戏只停自主走动；不离开沙发/卡片/地面休息座位，
    // 不切站姿（她本来安静窝着休息，进游戏也应继续坐着）。
    stopWalk()
    clearTimeout(walkTimer)
    walkTimer = null
  } else {
    scheduleWander()
  }
}

/** 暂停/继续（右键菜单、托盘）：暂停期间不自主走动，也不接主动行为；恢复后照原档位继续 */
function setPaused (on) {
  const next = !!on
  if (next === paused) return
  paused = next
  log('[pet] ' + (next ? '暂停' : '继续') + '（自主走动' + (next ? '停止' : '恢复') + '）')
  if (next) {
    stopWalk()
    stopInertia()
    clearTimeout(walkTimer)
    walkTimer = null
    leaveFurnitureRest(false) // 暂停 = 停掉一切自主行为，起身
  } else {
    scheduleWander()
  }
}

const isPaused = () => paused

/** 全屏让位：全屏游戏/视频时暂时收起角色，退出全屏自动回来（不动用户开关） */
function setSuspended (v) {
  const on = petCfg().petFullscreenHide !== false
  const next = !!(v && on)
  if (next === suspended) return
  suspended = next
  log('[pet] 全屏让位 →', suspended ? '收起角色' : '恢复显示')
  applyVisible()
}

/** 当前锚点（全局坐标深拷贝）；还没正位时返回 null */
function getPos () {
  return state.pos ? { x: Math.round(state.pos.x), y: Math.round(state.pos.y) } : null
}

/** 0.45.83 平滑滑动到目标锚点（游戏模式进出不再瞬移）：
 * easeInOut 分步推位置（~30fps），被拖拽就停在当前步；
 * 结束调 placeAt 收口（落盘 petPos + 全量广播 + 恢复自主走动调度）。
 * 滑动过程不写配置，只有终点落盘——避免 30 次配置写入。 */
function glideTo (p, opt) {
  if (!p || !isFinite(p.x) || !isFinite(p.y)) return false
  if (drag) return false
  const from = getPos()
  const to = clampPos({ x: Number(p.x), y: Number(p.y) })
  if (!from) return placeAt(to)
  const dist = Math.hypot(to.x - from.x, to.y - from.y)
  if (dist < 8) return placeAt(to)
  const ms = Math.max(200, Math.min(1200, Number(opt && opt.ms) || 700))
  leaveLedge()
  stopWalk()
  stopInertia()
  clearTimeout(walkTimer)
  walkTimer = null
  clearTimeout(glideTimer)
  const steps = Math.max(8, Math.round(ms / 33))
  let i = 0
  const step = () => {
    if (drag || !state.visible) { glideTimer = null; return } // 被拖拽/隐藏：停在当前步
    i++
    const t = Math.min(1, i / steps)
    const e = t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2 // easeInOutQuad
    state.pos = clampPos({ x: from.x + (to.x - from.x) * e, y: from.y + (to.y - from.y) * e })
    pushPos()
    if (t < 1) {
      glideTimer = setTimeout(step, ms / steps)
    } else {
      glideTimer = null
      placeAt(to)
    }
  }
  step()
  return true
}

/** 拖拽/手动 placeAt 时顺手掐掉进行中的滑动，避免两路抢坐标 */
function cancelGlide () {
  clearTimeout(glideTimer)
  glideTimer = null
}

/**
 * 外部（游戏模式）把角色摆到指定锚点：夹回屏内 + 立即广播 + 落盘，
 * 拖拽中直接拒绝——否则会和主驱拖拽抢坐标。
 */
function placeAt (p) {
  if (!p || !isFinite(p.x) || !isFinite(p.y)) return false
  if (drag) return false
  cancelGlide() // 0.45.83 外部落点优先于进行中的滑动
  leaveLedge()
  stopWalk()
  stopInertia()
  clearTimeout(walkTimer)
  walkTimer = null
  state.pos = clampPos({ x: Number(p.x), y: Number(p.y) })
  pushPos()
  if (patchCfgFnRef) { try { patchCfgFnRef({ petPos: state.pos }) } catch {} }
  scheduleWander()
  return true
}

function push () {
  try { if (broadcast) broadcast('pet:state', state) } catch (e) { log('[pet] 广播失败:', e && e.message) }
}

/** 0.46.45 宿主屏提示：锚点可能纵向出屏——坐在贴屏底的卡片上时，坐姿锚点=舞台
 * 底边会落到屏幕外（11-04 17:42/17:54 两次实锤：pos.y=1489 > 屏高 1440，渲染层
 * 「只接管包含锚点的屏」两屏都不接管 → spine 整只消失，重启才回来）。
 * 主进程知道全部显示器：随 pet:pos 下发离锚点最近的屏 bounds（同距时优先
 * x 命中的那块），渲染层纵向出屏时按提示接管，stage 超出部分自然裁剪。 */
function hostBoundsFor (x, y) {
  try {
    const { screen } = require('electron')
    let best = null
    let bestD = Infinity
    let bestInX = false
    for (const d of screen.getAllDisplays()) {
      const b = d.bounds
      const dx = x < b.x ? b.x - x : x > b.x + b.width ? x - (b.x + b.width) : 0
      const dy = y < b.y ? b.y - y : y > b.y + b.height ? y - (b.y + b.height) : 0
      const dist = dx + dy
      const inX = dx === 0
      if (dist < bestD || (dist === bestD && inX && !bestInX)) {
        best = { x: b.x, y: b.y, width: b.width, height: b.height }
        bestD = dist
        bestInX = inX
      }
    }
    return best
  } catch { return null }
}

function pushPos () {
  try {
    if (broadcast && state.pos) broadcast('pet:pos', Object.assign({}, state.pos, { dragging: !!drag, hostBounds: hostBoundsFor(state.pos.x, state.pos.y) }))
  } catch {}
}

/** v0.4.3 关键修复：向单个（刚加载完的）overlay 推送全量当前状态。
 * 此前依赖 boot 时的全局广播，但 overlay 渲染层加载比广播慢——第二块屏永远
 * 错过角色卡/缩放配置，petState() 拉到 char=null → 该屏永远无法显示角色，
 * 跨屏拖过去就是「角色消失」。did-finish-load 后逐窗补发。 */
function pushTo (win) {
  if (!win || win.isDestroyed()) return
  try {
    win.webContents.send('pet:state', state)
    if (state.pos) win.webContents.send('pet:pos', Object.assign({}, state.pos, { dragging: !!drag, hostBounds: hostBoundsFor(state.pos.x, state.pos.y) }))
    win.webContents.send('pet:furniture', furnitureLayout()) // 0.75.0 新窗补发家具（防错过 boot 广播）
    /* 0.76.0 补发当前姿态：渲染层 spineSkelMode 靠 pet:pose 广播对齐，重载/新窗时
     * 广播早就发过了——mode 卡在默认 'stand'（骨架却是坐姿 0005），坐姿动作目录
     * 全部对不上号（20:34 实锤「自发小动作：姿态组全缺 skel=stand」）。 */
    try {
      const sitting = !!(furnRest || groundRest || rest)
      win.webContents.send('pet:pose', { pose: sitting ? 'sit' : 'stand' })
    } catch { }
    /* 0.91.0（Spine 任务书 C3）：补发打盹状态——渲染层重载/隐藏恢复后没有这条，
     * 睡着的她会睁着眼（pose sit 恢复了坐姿，闭眼贴片却没人重挂）。
     * setNapShow 幂等（同态直接 return），重复发不抖。 */
    try { win.webContents.send('pet:cmd', { kind: 'nap', on: !!(furnRest && furnRest.nap) }) } catch { }
    const c = petCfg()
    if (c.petScale != null || c.replyLang != null) {
      win.webContents.send('pet:config', { scale: c.petScale, replyLang: c.replyLang })
    }
  } catch (e) { log('[pet] pushTo 失败:', e && e.message) }
}

/** 全身安全锚点夹紧（0.98.53-rc.27-b39）：统一走 anchorSafety.clampFullBodyAnchor，
 *  以当前宿主屏 workArea/bounds + 实时生效 scale（gameMode 激活取 activeScale）+ 0008_01 +24% headroom
 *  夹紧；保留托回/拖拽保护行为。 */
function clampPos (p) {
  const { screen } = require('electron')
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity
  let displays = []
  try { displays = screen.getAllDisplays() } catch { displays = [] }
  for (const d of displays) {
    const b = d.bounds
    minX = Math.min(minX, b.x); minY = Math.min(minY, b.y)
    maxX = Math.max(maxX, b.x + b.width); maxY = Math.max(maxY, b.y + b.height)
  }
  if (!isFinite(minX)) return p
  const legacyMinY = minY + 140 // 兼容旧拖拽托回基准（实际安全夹紧在下方按全身高度计算）
  const safety = require('./anchorSafety')
  let scale = Number(petCfg().petScale)
  if (!Number.isFinite(scale) || scale <= 0.1) scale = 1
  try {
    const gm = require('../gameMode')
    if (gm && typeof gm.isActive === 'function' && gm.isActive() && typeof gm.effectiveScale === 'function') {
      const s = Number(gm.effectiveScale())
      if (Number.isFinite(s) && s > 0.1) scale = s
    }
  } catch {}
  const px = Number.isFinite(p && p.x) ? p.x : (minX + maxX) / 2
  const py = Number.isFinite(p && p.y) ? p.y : Math.max(legacyMinY, minY + stageHeight())
  let host = null
  try {
    if (displays.length && typeof screen.getDisplayNearestPoint === 'function') {
      host = screen.getDisplayNearestPoint({ x: Math.round(px), y: Math.round(py) })
    }
  } catch { host = null }
  if (!host) host = displays[0]
  if (host && host.bounds) {
    let isVideoTarget = false
    try { const v = state.char && state.char.visual; isVideoTarget = !!(v && require('../../shared/spine-video-profile').isTarget(v)) } catch {}
    const safe = safety.clampFullBodyAnchor({
      pos: { x: px, y: py },
      workArea: host.workArea || host.bounds,
      displayBounds: host.bounds,
      scale,
      isVideoTarget
    })
    return { x: safe.x, y: safe.y }
  }
  return {
    x: Math.round(Math.max(minX + 60, Math.min(maxX - 60, px))),
    y: Math.round(Math.max(legacyMinY, Math.min(maxY - 6, py)))
  }
}

/** 显隐的唯一出口：用户开关 ∩ 非全屏让位 */
function applyVisible () {
  const vis = userVisible && !suspended
  if (state.visible === vis) { push(); return }
  state.visible = vis
  if (!vis) {
    // 收起时把所有自主行为停掉（否则定时器还会在看不见的地方推位置）
    leaveLedge()
    stopWalk()
    stopInertia()
    clearTimeout(walkTimer)
    walkTimer = null
    leaveFurnitureRest(false)
  } else {
    scheduleWander()
  }
  push()
  try { if (visibilityListener) visibilityListener(vis) } catch {}
}

function isVisible () {
  return !!state.visible
}

function ensureVisible (opts = {}) {
  if (opts.clearSuspended && suspended) suspended = false
  userVisible = true
  if (opts.persist && patchCfgFnRef) {
    try { patchCfgFnRef({ petOn: true }) } catch {}
  }
  applyVisible()
  return !!state.visible
}

function show () {
  ensureVisible({ clearSuspended: true, persist: false })
}

function hide () {
  userVisible = false
  applyVisible()
}

/** 角色保存/切换后通知刷新（把最新角色卡带给 overlay） */
function refresh (char) {
  state.char = char
  push()
}

function boot () {
  const c = petCfg()
  // petOn 未配置过时默认显示
  userVisible = c.petOn !== false
  state.visible = userVisible && !suspended
  // 恢复上次的全局位置（v0.3.2 跨屏拖拽）；没有则留 null，由渲染层迁移旧 localStorage 位置或取默认
  if (c.petPos && isFinite(c.petPos.x) && isFinite(c.petPos.y)) state.pos = clampPos(c.petPos)
  // 0.45.31：启动时把「头顶出屏」的坏位置托回来——坐上过隐形卡片/窗台的位置会被持久化，
  // 重启后原地复现（用户 10-30 实测：卡在屏幕顶只剩腿）。拖拽路径不动：拖的时候用户看得见，自己会放好。
  if (state.pos) {
    try {
      const { screen } = require('electron')
      const minY = Math.min(...screen.getAllDisplays().map((d) => d.bounds.y))
      const minYok = minY + stageHeight() * 0.85 // 站立角色≈0.85 舞台高，低于这条线头必然出屏
      if (state.pos.y < minYok) state.pos = { x: state.pos.x, y: Math.round(minYok) }
    } catch { }
  }
  log('[pet] overlay 模式启动, visible =', state.visible, 'pos =', JSON.stringify(state.pos),
    'walk =', c.petWalk || 'off', 'fullscreenHide =', c.petFullscreenHide !== false)
  scheduleWander()
  pushFurniture() // 0.75.0 家具布局广播（渲染层画床+沙发）
  // 0.75.8 真机实锤的启动竞态：①屏枚举早于就绪时 furnitureLayout 会先给出空表，
  // ②渲染层加载比广播慢时 boot 广播会错过。pushTo(did-finish-load) 只覆盖②的前半，
  // 这里再自愈式重发两拍：+2s 覆盖屏枚举晚就绪，+6s 覆盖慢机器加载。
  setTimeout(pushFurniture, 2000)
  setTimeout(pushFurniture, 6000)
  scheduleFurnitureVisit() // 自主探访定时器（独立于 walkMode）
  // 0.46.0 默认坐下（用户 11-02：「现在的 spine 只有坐姿，所以应该默认坐在某一张卡片上
  // 或者坐在某个还未关闭的程序上。不用移动」）：启动几秒后自动执行一次 sitOnCommand——
  // 优先坐 AuraDesk 卡片 → AuraDesk 窗口顶边兜底 → 都没有就原地持续坐。
  // 只在启动时做这一次，之后主人拎起来 / 叫她走 / 命令站起，就不再自动摁回去。
  clearTimeout(defaultSitTimer)
  defaultSitTimer = setTimeout(() => {
    defaultSitTimer = null
    try {
      if (!state.visible || drag || rest || (groundRest && groundRest.persistent)) return
      const r = sitOnCommand()
      if (r && r.ok) log('[pet] 默认坐下 →', r.on, r.name || '')
    } catch (e) { log('[pet] 默认坐下失败:', e && e.message) }
  }, 4000)
}

function registerIpc (getChar, patchCfgFn) {
  const { ipcMain } = require('electron')
  patchCfgFnRef = patchCfgFn || null
  ipcMain.handle('pet:show', () => {
    show()
    if (patchCfgFn) patchCfgFn({ petOn: true })
    return true
  })
  ipcMain.handle('pet:hide', () => {
    hide()
    if (patchCfgFn) patchCfgFn({ petOn: false })
    return true
  })
  // 兼容旧 pet:win（pet 窗口的关闭按钮）
  ipcMain.handle('pet:win', (_e, action) => {
    if (action === 'close') { hide(); if (patchCfgFn) patchCfgFn({ petOn: false }) }
    return true
  })
  // overlay 启动时拉取初始状态
  ipcMain.handle('pet:state', () => state)
  // ---- v0.4.2 主进程驱动拖拽 ----
  // 渲染层 pointerdown 上报开始（带当前锚点）；主进程 16ms 轮询光标全局坐标跟随
  ipcMain.on('pet:drag-start', (_e, anchor) => dragStart(anchor))
  // 松手：任意一个 overlay 渲染层 window 级 pointerup 都会上报（拖拽期间全部窗口收鼠标）
  ipcMain.on('pet:drag-end', (_e, src) => dragEnd(src))
  // 对话中/悬停中：暂停自主走动（说完话、移开鼠标再继续溜达）
  ipcMain.on('pet:roam-hold', (_e, on) => {
    roamHold = !!on
    if (roamHold) {
      /* 0.75.9 修系统打架：她正在走的那段（尤其主人点播的「去沙发坐下」）必须
       * 走完——旧版一到点就 stopWalk()，她开口说句碎碎念，就冻在半路悬空不动
       * （18:42 真机实锤：走到 -482 冻住，去沙发的 onDone 永远不回来）。
       * roamHold 的本意是「别新开溜达」，不是「把在走的腿打断」；在走的让它走完。 */
      clearTimeout(walkTimer); walkTimer = null
      if (!walkAnim) { leaveCard(false); stopWalk() }
    } else scheduleWander()
  })
  // 5.5 悬停按钮「溜达」：立刻走一段
  ipcMain.on('pet:roam-now', () => roamNow())
  // 兼容：渲染层流式上报（v0.4.0 方案残留，主驱后不再使用，保留防旧包误调）
  ipcMain.on('pet:drag-move', (_e, x, y) => {
    if (!drag && state.visible) {
      state.pos = clampPos({ x: Number(x) || 0, y: Number(y) || 0 })
      pushPos()
    }
  })
  // 截屏取证：把屏幕真实画面存成 png（排查灰框等渲染问题，不用用户手动截图）
  const fs = require('fs')
  const path = require('path')
  const { screen, desktopCapturer } = require('electron')
  let snapSeq = 0
  ipcMain.handle('pet:snapshot', async (_e, tag) => {
    try {
      if (require('./inferBus').singleton.isGamePeriod()) return false
      const d = screen.getPrimaryDisplay()
      const th = {
        width: Math.min(3840, Math.round(d.size.width * d.scaleFactor)),
        height: Math.min(2160, Math.round(d.size.height * d.scaleFactor))
      }
      const sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: th })
      if (require('./inferBus').singleton.isGamePeriod()) return false
      if (!sources || !sources.length) return false
      snapSeq++
      const { app } = require('electron')
      const p = path.join(app.getPath('userData'), 'logs', 'pet-snap-' + (tag || snapSeq) + '.png')
      fs.writeFileSync(p, sources[0].thumbnail.toPNG())
      log('[pet] 截屏已保存:', p)
      return true
    } catch (e) { log('[pet] 截屏失败:', e && e.message); return false }
  })
}

module.exports = {
  show, hide, refresh, registerIpc, boot, setBroadcast, setWindowCtl, setVisibilityListener, setWsDirGetter, dragStart, dragEnd, pushTo, petCfg, remoteTouchTap,
  isVisible, ensureVisible,
  // S2 行为层
  setSuspended, refreshBehavior,
  // S3 模型驱动
  moveToFraction, setQuiet, resolveTargetX, walkMode,
  // 0.45.35 命令坐下/站起来（pet_act 的坐下=持续坐姿+卡片联动）
  sitOnCommand, standOnCommand,
  // 0.75.8 家具点播（petBridge 的躺下/打盹/沙发词）：furnitureCommand('bed'|'sofa')
  furnitureCommand,
  // 0.75.9 坐姿微调（dev 直调校准）：setSitNudge/getSitNudge
  setSitNudge, getSitNudge,
  // 0.98.3 自主休息时长抽样（测试用）
  sampleRestStayMs,
  // 0.75.8 渲染层 3D 家具加载结果上报（失败 → 家具降级，躺词走右下角兜底）
  furn3dReport,
  // 0.98.53-rc.27-b39：窝在沙发/卡片/地面休息判定（进游戏保座不挪窝）
  isRestingOnSeat: () => !!(furnRest || rest || groundRest),
  // 0.75.7 无家具兜底：躺/盹词 → 副屏右下角真睡着（位置锁死右下角，主人拍板）
  napOnCommand,
  // 家具布局快照（设置页/对话上下文用）
  furnitureLayout,
  // 0.33.0 自我状态感知：当前活动快照
  describeActivity,
  // 0.80.0 常态语音分诊：真睡着判定（triage.js 用）
  voiceRestState,
  // 0.18.0 第一批：暂停/继续
  setPaused, isPaused,
  // S6.5 游戏模式：摆位 / 取位（0.45.83 加 glideTo 平滑滑动）
  getPos, placeAt, glideTo,
  // 拖拽中：层级/穿透这些会打断指针捕获的操作必须让路
  isDragging: () => !!drag,
  // 0.46.14 动作测试面板诚实列词用：当前角色卡的 visual 配置
  currentVisual: () => (state.char && state.char.visual) || null
}
