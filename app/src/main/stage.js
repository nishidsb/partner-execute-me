'use strict'
/**
 * 她的小屏幕（0.51.0，主人拍板「两者共存」）
 *
 * 主人原话：活人感不应该只通过交流对话体现，还需要一个「不抢主人的操作」的
 * 系统让她在挂机/主人玩游戏时自己活动——打开文件、看B站、一点点写字——
 * 并且主人能看到活动过程和她的思考。
 *
 * 形态：一块 380×300 的半透明小面板（「莱莎的小屏幕」），仿 danmaku 弹幕框：
 *   - focusable:false + 永真 setIgnoreMouseEvents(true) —— 鼠标键盘永远穿透，
 *     主人在打字在玩游戏它都不接输入，控制权 100% 在主人手里（硬保证，见测试）
 *   - alwaysOnTop screen-saver + visibleOnAllWorkspaces({visibleOnFullScreen:true})
 *     —— 全屏游戏里也浮着（弹幕层 0.38.0 真机验证过的参数）
 *   - 内容由主进程 stageRunner 推送（真实B站热门/真实文件/她真写的字），
 *     渲染层只负责画，跟弹幕层同款「主进程是唯一说话来源」
 *   - 永不 shell.openExternal、永不碰 cua —— 她的「打开文件/看B站」都在这块
 *     小屏幕里演，真实数据、零控制权
 *
 * 她的自语不在这里出——走 sayNarration（气泡+低音量+字幕+入账，一本账原则）；
 * 小屏幕底部只回显她刚说过的那句，方便主人边看活动边看话。
 */
const { BrowserWindow, screen } = require('electron')
const path = require('node:path')
const store = require('./store')
const { log } = require('./logger')

const W = 380
const H = 300

const state = {
  win: null,
  ready: false,
  on: false,
  pending: [],
  scene: null,
  generation: 0,
  lastLine: ''
}

function cfg () {
  const g = store.get()
  return (g.global && g.global.companion) || {}
}

function patch (p) {
  store.patchGlobal({ companion: { ...cfg(), ...p } })
}

function send (ch, payload) {
  if (state.win && !state.win.isDestroyed() && state.ready) {
    try { state.win.webContents.send(ch, payload); return true } catch { }
  }
  // 窗口还没加载完：先攒着，did-finish-load 之后补发（danmaku 同款，防开局第一帧丢失）
  state.pending.push([ch, payload])
  return false
}

function drain () {
  const win = state.win
  if (!win || win.isDestroyed() || !state.pending.length) return
  for (const [ch, payload] of state.pending.splice(0)) {
    try { win.webContents.send(ch, payload) } catch { }
  }
}

/** 0.51.2 显示器选择：cfg.stageDisplay 存 Electron 显示器 id。
 *  0.54.8 勘误：这个 id **电脑重启后会漂移**（枚举顺序/驱动重列重新分配），
 *  只认 id 就是主人实锤的「明明设置在副屏，重启后跑主屏」。
 *  物理布局（bounds 坐标+尺寸）比 id 稳定——改为 bounds 签名优先、id 兜底，
 *  并在每次选屏后把结果自愈回写配置（rememberDisplay）。 */
function boundsSig (d) {
  return [d.bounds.x, d.bounds.y, d.bounds.width, d.bounds.height].join(',')
}

function pickDisplay () {
  const all = screen.getAllDisplays()
  const sig = String(cfg().stageBoundsSig || '')
  if (sig) {
    const hit = all.find((d) => boundsSig(d) === sig)
    if (hit) return hit
  }
  const want = Number(cfg().stageDisplay)
  if (Number.isFinite(want) && want > 0) {
    const hit = all.find((d) => d.id === want)
    if (hit) return hit
  }
  return screen.getPrimaryDisplay()
}

/** 把本次实际选中的显示器身份写回配置（签名变了才写，不天天磨盘） */
function rememberDisplay (d) {
  const sig = boundsSig(d)
  if (cfg().stageBoundsSig !== sig || cfg().stageDisplay !== d.id) {
    patch({ stageBoundsSig: sig, stageDisplay: d.id })
    log('[stage] 显示器身份已记住: ' + sig + ' (id=' + d.id + ')')
  }
}

/** 默认位置：所在屏右下、弹幕框上方那一片；cfg.petPos 有的话往它右侧贴（她坐在旁边看）。
 *  0.51.2 起跟随 pickDisplay 选的屏（默认仍是主屏）
 *  0.90.0（DC 任务书 D/DC06）：与沙发统一规划——先按旧规则算基准位，
 *  与沙发矩形重叠时按 seatPlan 优先级挪位（并排 → 上方 → 让步并落账原因），
 *  小屏与沙发从此互不遮挡，不再各自算各自的。 */
function defaultPos (disp) {
  const b = (disp || pickDisplay()).workArea
  const pet = cfg().petPos || {}
  const raw = (() => {
    if (Number.isFinite(pet.x) && Number.isFinite(pet.y)) {
      return {
        x: Math.min(Math.max(b.x, Math.round(pet.x) + 220), b.x + b.width - W - 12),
        y: Math.min(Math.max(b.y, Math.round(pet.y) - H + 80), b.y + b.height - H - 12)
      }
    }
    return { x: b.x + b.width - W - 24, y: b.y + b.height - H - 120 }
  })()
  // 统一布局：家具开着才算沙发矩形（关了/降级了没有遮挡一说）
  if (cfg().petFurnitureOn === false) return raw
  try {
    const seatPlan = require('./companion/seatPlan')
    const scale = Number(cfg().petScale) > 0 ? Number(cfg().petScale) : 1
    const sofa = seatPlan.sofaRectOf(b, scale)
    if (!sofa) return raw
    const planned = seatPlan.stagePos(b, Number.isFinite(pet.x) && Number.isFinite(pet.y) ? pet : null, sofa, W, H)
    if (planned.mode !== 'default') {
      log('[stage] 小屏避让沙发（' + planned.why + '）：' + raw.x + ',' + raw.y + ' → ' + planned.x + ',' + planned.y + '（' + planned.mode + '）')
    }
    return { x: planned.x, y: planned.y }
  } catch (e) {
    log('[stage] 统一布局失败（退回默认位）: ' + (e && e.message))
    return raw
  }
}

function create () {
  const disp = pickDisplay()
  rememberDisplay(disp)
  const pos = defaultPos(disp)
  const win = new BrowserWindow({
    x: pos.x,
    y: pos.y,
    width: W,
    height: H,
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    resizable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    hasShadow: false,
    show: false,
    movable: false,
    focusable: false,          // 硬保证①：永远不抢焦点
    acceptFirstMouse: false,
    webPreferences: {
      preload: path.join(__dirname, '../preload/stage.js'),
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false
    }
  })
  state.win = win
  state.ready = false
  win.loadFile(path.join(__dirname, '../renderer/stage/index.html'))
  win.webContents.on('did-finish-load', () => {
    state.ready = true
    drain()
    // 0.54.8 崩溃重载后补发当前画面（正常首载时 scene 为 null 也不碍事）
    if (state.scene) send('st:scene', state.scene)
    if (state.lastLine) send('st:line', state.lastLine)
  })
  /* 0.54.8 崩溃自动恢复：16:31 截图面板还有内容、16:34 就成透明空洞——
     渲染层 crashed 而窗口还在，之前没配自愈就永久隐身（主人看到的是「空白」）。
     照主面板 0.54.4 同款：reloadIgnoringCache 拉回来，一小时超 5 次停手防循环。 */
  let crashReloads = []
  win.webContents.on('render-process-gone', (_e, d) => {
    log('[stage] 渲染进程退出', JSON.stringify(d))
    const now = Date.now()
    crashReloads = crashReloads.filter((t) => now - t < 60 * 60 * 1000)
    if (crashReloads.length >= 5) {
      log('[stage] 一小时崩溃超 5 次，停用自动恢复（防循环）')
      return
    }
    crashReloads.push(now)
    setTimeout(() => {
      try {
        if (state.win && !state.win.isDestroyed()) {
          log('[stage] 崩溃自动恢复：reloadIgnoringCache')
          state.win.webContents.reloadIgnoringCache()
        }
      } catch (e) { log('[stage] 崩溃恢复失败: ' + (e && e.message)) }
    }, 800)
  })
  win.webContents.on('did-fail-load', (_e, code, desc, url) => log('[stage] 页面加载失败', code, desc, url))
  win.webContents.on('preload-error', (_e, p, err) => log('[stage] preload 报错', p, err && err.message))
  win.once('ready-to-show', () => {
    if (win.isDestroyed()) return
    win.showInactive()
    // 硬保证②：鼠标永真穿透——主人点它等于点它后面的东西，控制权一分不占
    win.setIgnoreMouseEvents(true)
    win.setAlwaysOnTop(true, 'screen-saver')
    try { win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true }) } catch { }
    log('[stage] 她的小屏幕已上屏 ' + W + 'x' + H + ' @' + pos.x + ',' + pos.y)
  })
  win.on('closed', () => {
    if (pointTimer) { clearTimeout(pointTimer); pointTimer = null }
    state.pointMode = false
    state.win = null; state.ready = false
  })
  registerIpc()
  return win
}

function start () {
  if (cfg().stageOn === false) return { on: false, why: 'off' }
  if (state.on && state.win && !state.win.isDestroyed()) return { on: true, already: true }
  // 半开兜底（上次异常退出残留）：先收干净再建
  if (state.win && !state.win.isDestroyed()) { try { state.win.destroy() } catch { } }
  state.win = null
  state.ready = false
  try {
    create()
  } catch (e) {
    log('[stage] 建窗失败: ' + (e && e.message))
    return { on: false, error: (e && e.message) || '建窗失败' }
  }
  state.on = true
  if (state.scene) send('st:scene', state.scene)
  if (state.lastLine) send('st:line', state.lastLine)
  log('[stage] 开')
  return { on: true }
}

function stop (reason) {
  state.on = false
  state.pending.length = 0
  if (state.win && !state.win.isDestroyed()) { try { state.win.destroy() } catch { } }
  state.win = null
  state.ready = false
  log('[stage] 关 reason=' + (reason || 'manual'))
  return { on: false }
}

/* ---------------- 场景推送（stageRunner 调用） ---------------- */

/** 推一个场景骨架：{ kind:'bili'|'files'|'write'|'daze', title, items?, detail? } */
function scene (payload) {
  if ((state.scene?.kind || '') !== (payload?.kind || '')) state.generation++
  state.scene = payload || null
  return send('st:scene', payload)
}

/** 小屏幕顶栏的动作行（「正在打开B站热门…」）——这是屏幕 UI 不是她的话 */
function thinking (text) {
  return send('st:thinking', String(text || ''))
}

/** 写字场景逐字上屏 */
function appendText (t) {
  return send('st:append', String(t || ''))
}

/** files 场景打开某份文件的阅读视图：{ name, body } */
function fileView (payload) {
  return send('st:fileview', payload)
}

/** 她刚说的一句话回显在屏幕底部（她的自语本体走气泡/弹幕，这里只是回显） */
function line (text) {
  const t = String(text || '').trim()
  if (t) state.lastLine = t
  return send('st:line', t)
}

/** 淡出收场（场景结束保留最后画面，下一场覆盖——主人回头还能看到她刚才在干嘛） */
function done (text) {
  return send('st:done', String(text || ''))
}

function status () {
  return {
    on: state.on && !!(state.win && !state.win.isDestroyed()),
    enabled: cfg().stageOn !== false,
    scene: state.scene ? state.scene.kind : '',
    generation: state.generation,
    title: state.scene ? state.scene.title : ''
  }
}

/** 0.90.0（DC 任务书 D）：小屏当前矩形（全局 DIP；没开/已毁返回 null）。
 *  pet.js 座位遮挡检查用——「角色可见区不被小屏挡住」需要一个权威矩形来源。 */
function rect () {
  try {
    if (!state.win || state.win.isDestroyed()) return null
    const b = state.win.getBounds()
    return { x: b.x, y: b.y, w: b.width, h: b.height }
  } catch { return null }
}

/* ---------------- 0.93.0（JR 任务书 A）：草稿查看器 + 短时指选态 ----------------
 * 常态小屏永真穿透（硬保证①②不变）；只有用户主动进入的「指选态」才临时开放
 * 鼠标——完成/取消/超时/窗口关闭四条路全部立即恢复穿透（JR04）。
 * 主进程是唯一说话来源不变：渲染层只画，指选结果经 st:report 上报，由宿主裁决。 */

const POINT_MODE_TTL_MS = 30e3 // 指选态最长 30 秒，超时自动恢复穿透
let pointTimer = null
let reportHandler = null

function pointModeOn () { return !!state.pointMode }

function pointMode (on, ttlMs) {
  const win = state.win
  if (!win || win.isDestroyed()) return { on: false, why: 'no-window' }
  const want = on !== false
  if (pointTimer) { clearTimeout(pointTimer); pointTimer = null }
  if (!want) {
    state.pointMode = false
    try { win.setIgnoreMouseEvents(true) } catch { }
    log('[stage] 指选态结束 → 恢复永真穿透')
    return { on: false }
  }
  state.pointMode = true
  try { win.setIgnoreMouseEvents(false) } catch (e) { }
  const ttl = Math.max(3e3, Math.min(120e3, Number(ttlMs) || POINT_MODE_TTL_MS))
  pointTimer = setTimeout(() => {
    pointTimer = null
    if (state.pointMode) pointMode(false)
    try { send('st:pointmode', { on: false, why: 'timeout' }) } catch { }
  }, ttl)
  log('[stage] 指选态开启（' + Math.round(ttl / 1000) + 's 后自动恢复穿透）')
  return { on: true, ttlMs: ttl }
}

/** 草稿查看器：{docId, revId, name, paras:[{id,text}], point:bool}（只读展示 + 可选指选态） */
function draftView (payload) {
  const p = payload || {}
  state.lastDraft = { docId: p.docId || '', revId: p.revId || '' }
  return send('st:draftview', p)
}

/** 她的指认 → 请求滚动与高亮；实际呈现由渲染层经 st:report 回报（JR02） */
function highlight (payload) {
  return send('st:highlight', payload || {})
}

/** 渲染层只往上报这一条通道（指选结果/呈现回报/指选态结束），宿主注册裁决者 */
function onReport (fn) { reportHandler = typeof fn === 'function' ? fn : null }

function registerIpc () {
  const { ipcMain } = require('electron')
  if (ipcMain._stReportBound) return
  ipcMain._stReportBound = true
  ipcMain.on('st:report', (_e, payload) => {
    try { if (reportHandler) reportHandler(payload || {}) } catch { }
  })
}

function lastDraft () { return state.lastDraft || null }

/** 设置页开关/显示器变化：立即生效。
 *  stageOn=false 关；stageDisplay 变了且开着 → 拆窗重建（场景由 stageRunner 推送，
 *  state.scene 在 start 里会补发，画面不丢） */
function configure (p) {
  const prevDisplay = Number(cfg().stageDisplay) || 0
  patch(p)
  if (cfg().stageOn === false) return stop('setting')
  const nextDisplay = Number(cfg().stageDisplay) || 0
  if (p && p.stageDisplay !== undefined && nextDisplay !== prevDisplay && state.on) {
    // 0.54.8 显式选屏：按新 id 立刻定位实体屏并回写 bounds 签名——
    // 不先刷新签名的话，旧签名会抢在 id 前面把窗口又按回旧屏
    const hit = screen.getAllDisplays().find((d) => d.id === nextDisplay) || screen.getPrimaryDisplay()
    rememberDisplay(hit)
    try { state.win.destroy() } catch { }
    state.win = null
    state.ready = false
    try {
      create()
      if (state.scene) send('st:scene', state.scene)
      if (state.lastLine) send('st:line', state.lastLine)
      log('[stage] 小屏幕换屏 → ' + nextDisplay)
      return { on: true, moved: true }
    } catch (e) {
      log('[stage] 换屏建窗失败: ' + (e && e.message))
      return { on: false, error: (e && e.message) || '换屏失败' }
    }
  }
  return start()
}

/** 设置页下拉框的数据源：所有显示器（主屏在前）+ 当前选中。
 *  0.54.8 标签带物理方位（左侧屏/右侧屏）——主人实锤 Electron 的「主屏」和他
 *  心里的主屏是反的（Windows 主显示器≠他常看的那块），方位+分辨率不会认错 */
function displayList () {
  const all = screen.getAllDisplays()
  const primary = screen.getPrimaryDisplay()
  const sorted = [primary, ...all.filter((d) => d.id !== primary.id)]
  const side = (d) => {
    if (d.id === primary.id) return '主屏'
    if (d.bounds.x < primary.bounds.x) return '左侧屏'
    if (d.bounds.x > primary.bounds.x) return '右侧屏'
    return d.bounds.y < primary.bounds.y ? '上方屏' : '下方屏'
  }
  return {
    stageDisplay: Number(cfg().stageDisplay) || primary.id,
    displays: sorted.map((d, i) => ({
      id: d.id,
      primary: d.id === primary.id,
      label: side(d) + ' ' + d.bounds.width + 'x' + d.bounds.height,
      bounds: d.bounds
    }))
  }
}

module.exports = { start, stop, scene, thinking, appendText, fileView, line, done, status, configure, displayList, rect, draftView, highlight, pointMode, pointModeOn, onReport, lastDraft }
