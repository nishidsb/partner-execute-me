/**
 * Ryza Assistant 助手核心服务壳（v0.2.0 重构第一阶段）
 *
 * 职责：把独立助手核心（src/assistant/core，ESM）接入 Electron 主进程：
 *  - 会话管理（按角色缓存 Session，切换角色即切会话）
 *  - assistant:* IPC 命名空间（send/roles/memory/history/provider）
 *  - 事件桥：流式 delta / 工具调用 / 完成 → 聊天窗 + overlay 桌宠气泡
 *  - 高风险工具 → 系统对话框确认（confirmFn 经 Session 透传）
 *  - 首次启动自动从 companion 配置导入模型凭据（开箱即用）
 *
 * 核心保持零依赖、纯 Node：服务壳只做进程内接线，不掺业务逻辑。
 * 与 companion 模块完全平行，零改动（回退路径 = 继续用托盘「AI…」）。
 */
const { ipcMain, BrowserWindow, app } = require('electron')
const path = require('path')
const { log } = require('../logger') // v0.4.2 修复：logger 导出的是 { log, logfile }，整体 require 导致 init 末尾抛 log is not a function
const { createRememberFactWriter } = require('./rememberFact')
// S6：电脑操作确认窗（自绘，60 秒超时，不阻塞主进程）
const cuaConfirm = require('../cua/confirm')
// S6.x：模型能不能读图（决定截图有没有用 / prompt 要不要切盲操作）
const modelCaps = require('./modelCaps')
const { isLocalModelEndpoint } = require('../../shared/model-endpoint')

let cfgMod = null
let vendorMod = null
let modelsMod = null // S8：刷B站值班轮复用同一套厂商配置（createProvider）
let roles = null
let memory = null
let partner = null // S4：PARTNER.md 记忆工作区（ESM 模块，init 时注入）
let Session = null
let tools = null
let langMismatch = null // 语种粗判（session.js 导出），字幕是否要翻译靠它

let ready = false
let dataRoot = ''
let bcastFn = null // 向 overlay 广播（桌宠气泡联动）
let assistantWin = null // 聊天窗，由 main.js 注入
const sessions = new Map() // roleId → Session
let roleGeneration = 0
let replySendGeneration = 0

/* 0.86.0（第二轮 A2）：常用聊天入口（本文件 + 手机 PWA 同一条链）必须进入共享的生命周期。
   0.85.0 之前只有 companion 的桌宠气泡链有 genAbort，主聊天窗和手机发消息时
   「她正在写作」不会被暂停，聊完也不会续接。本模块只 begin/end，不自己决定让位细节。 */
const chatLife = require('../companion/chatLifecycle')
// 0.94.0（B 线）：身体部位唯一命名表——触摸归一/合并摘要/动作分级都从这里取
const parts = require('../companion/parts')

// 核心目录（本文件在 src/main/assistant/，向上两级到 src/assistant/core/）
// 必须放模块级：registerIpc() 里的按需 import（用量报表）也要用，init() 的局部变量够不到
const CORE_ROOT = '../../assistant/core/'
const IMP = (p) => 'file:///' + path.join(__dirname, p).replace(/\\/g, '/')

function sendWin (ch, data) {
  if (assistantWin && !assistantWin.isDestroyed()) assistantWin.webContents.send(ch, data)
}
function bcastAll (ch, data) {
  sendWin(ch, data)
  if (bcastFn) bcastFn(ch, data)
}

// A3: this bounded ledger correlates one finalized question with actual outlets.
// The existing broadcast router sends to these same three local renderer kinds.
function questionScope () {
  const roleId = String(cfgMod?.getConfig().currentRole || '')
  const waiting = require('../companion/inner').waitingContext()
  if (require('../companion/inner').waitingStatus().readError) return { ...waiting, roleId: '', workspace: '', generation: roleGeneration, replyEpoch: replySendGeneration }
  return { ...waiting, roleId, workspace: workspaceDirFor(roleId), generation: roleGeneration, replyEpoch: replySendGeneration }
}
function questionSenders () {
  return BrowserWindow.getAllWindows().filter(w => {
    if (w.isDestroyed()) return false
    try {
      const file = require('node:url').fileURLToPath(w.webContents.getURL().split('?')[0])
      return ['assistant', 'companion', 'overlay'].some(kind => path.resolve(file) === path.resolve(__dirname, '../../renderer', kind, 'index.html'))
    } catch { return false }
  }).map(w => w.webContents)
}
const questionReceipts = require('./replyReceipt').create({
  current: questionScope,
  classify: text => require('../companion/inner').speechIntent(text, 'chat'),
  confirm: (text, proof) => require('../companion/inner').noteSayTimeout(text, { intent: 'ask', kind: 'chat', proof }),
  windowMs: () => require('../companion/inner').snubWindowMs(),
  canReceive: sender => {
    const win = BrowserWindow.fromWebContents(sender)
    return !!win && !win.isDestroyed() && win.isVisible() && !win.isMinimized()
  }
})

/* ---------------- 电脑操作权限（S6 4.2 四档 + 单程序白名单） ----------------
 * 以前只要模型调 exec_command 就弹系统对话框，用户觉得「设置里配好了还每次问」。
 * 现在权限完全由设置页决定：
 *   ask-each-turn     每次都问
 *   ask-before-acting 每次动作前问（默认）
 *   ask-once          问一次，30 分钟内不再问
 *   never-ask         从不问（含命令行）
 * 另外「允许启动的应用」名单里的程序，open_app 永远不问。 */
const PERM_MODES = ['ask-each-turn', 'ask-before-acting', 'ask-once', 'never-ask']
const GRANT_MS = 30 * 60 * 1000

function companionCfg () {
  try {
    const store = require('../store')
    return (store.get().global || {}).companion || {}
  } catch { return {} }
}

function permSettings () {
  const c = companionCfg()
  // 默认 ask-once：第一次问一次，之后 30 分钟内不再打扰（用户嫌「每次都问」的直接原因）
  const mode = PERM_MODES.includes(String(c.permMode)) ? String(c.permMode) : 'ask-once'
  const allowApps = String(c.permAllowApps || '')
    .split(/[,，\n]+/).map((s) => s.trim()).filter(Boolean)
  const allowTools = Array.isArray(c.permAllowTools) ? c.permAllowTools.slice() : []
  // 0.18.0 第二批：终端单独询问。默认开（permTerminalAsk !== false 就不放行），
  // 用户明确关掉才按普通档位走——exec_command 一条命令能做的事没有上限，不吃档位。
  const allowTerminal = c.permTerminalAsk === false
  return { mode, allowTools, allowApps, grantUntil: Number(c.permGrantUntil) || 0, allowTerminal }
}

/** 应用名是否在允许名单里（大小写/空格不敏感，支持包含） */
function appAllowed (name, perm) {
  const q = String(name || '').replace(/\s+/g, '').toLowerCase()
  if (!q) return false
  return (perm.allowApps || []).some((a) => {
    const k = String(a).replace(/\s+/g, '').toLowerCase()
    return k && (k === q || q.includes(k) || k.includes(q))
  })
}

function grantOnce () {
  try {
    const store = require('../store')
    store.patchGlobal({ companion: { ...companionCfg(), permGrantUntil: Date.now() + GRANT_MS } })
    log('[assistant] 电脑操作授权 30 分钟')
  } catch (e) { log('[assistant] 写授权失败:', e.message) }
}

/* ---------------- S6 电脑操作（CUA）总开关与风险确认（规格 4.6） ----------------
 * 十一个截图/点击/输入工具默认全部关闭：用户必须在聊天窗「电脑」页读完三条风险
 * 并逐条勾选后才能开启。开启状态存在 companion 配置里（和权限档位同一处）。
 * 门禁在核心 registry 的 gate 上：没开启时工具既不出现也不可调用。 */
const CUA_RISK_ITEMS = [
  '她看到的屏幕截图可能包含聊天记录、隐私照片、密码输入框等敏感内容，截图会随对话发给模型服务商',
  '她点击和打字是真实的：可能误点到删除、付款、发送等按钮，也可能把内容输到错误的窗口',
  '任务进行中请勿同时操作鼠标键盘——一旦你动鼠标，她会自动让位（最多等 15 秒），但动作已经发出的部分无法撤回'
]

function cuaSettings () {
  const c = companionCfg()
  const acks = Array.isArray(c.cuaRiskAcks) ? c.cuaRiskAcks : []
  // 模型能不能读图：读不了图 → 截图对它没用，UI 要提前说清楚，
  // prompt 也要切成盲操作模式（详情见 modelCaps.js 的注释）
  const cap = modelCaps.caps({
    baseUrl: c.apiBaseUrl || '',
    model: c.apiModel || '',
    visionOn: c.visionOn !== false
  })
  return {
    enabled: c.cuaEnabled === true,
    readAll: CUA_RISK_ITEMS.every((_t, i) => acks[i] === true),
    acks: CUA_RISK_ITEMS.map((_t, i) => acks[i] === true),
    ackAt: Number(c.cuaRiskAckAt) || 0,
    risks: CUA_RISK_ITEMS,
    vision: cap.vision,
    visionNote: cap.note,
    model: cap.model
  }
}

/** 写开启状态：只在三条都勾了时才允许开启 */
function setCuaEnabled (on, acks) {
  const store = require('../store')
  const c = companionCfg()
  const list = Array.isArray(acks) ? CUA_RISK_ITEMS.map((_t, i) => acks[i] === true) : (c.cuaRiskAcks || [])
  const allRead = CUA_RISK_ITEMS.every((_t, i) => list[i] === true)
  if (on && !allRead) return { ok: false, error: '请先把三条风险都勾选确认' }
  store.patchGlobal({
    companion: {
      ...c,
      cuaEnabled: !!on,
      cuaRiskAcks: list,
      cuaRiskAckAt: on ? Date.now() : (Number(c.cuaRiskAckAt) || 0)
    }
  })
  log('[assistant] 电脑操作 ' + (on ? '已开启' : '已关闭'))
  return { ok: true, enabled: !!on }
}

/* ---------------- 电脑操作确认（规格 4.2：允许 / 30 分钟内都允许 / 拒绝） ---------------- */
const TOOL_WHAT = {
  click: '在你电脑上点一下鼠标',
  move: '移动你的鼠标',
  drag: '按住鼠标拖动一段',
  scroll: '滚动鼠标滚轮',
  type: '替你敲键盘输入文字',
  key: '按一个组合键',
  focus: '把某个窗口切到前台',
  exec_command: '在你的电脑上执行命令行命令'
}

/** 需要确认的工具 → 确认窗（异步，60 秒无人应答按拒绝处理） */
async function confirmFn (name, args, risk) {
  const perm = permSettings()
  // 兜底：设置页里 allowTools 已经放行的工具（registry 也会判，这里防旧调用）
  if ((perm.allowTools || []).includes(name)) return true
  if (name === 'open_app' && appAllowed(args && args.name, perm)) return true
  // 0.45.92 每天排查「又在问我」时，这行是唯一能看出「问的是什么」的线索
  log('[assistant] 需要确认：' + name + '（档位 ' + perm.mode + '）')

  // 0.18.0 第二批：终端类专用确认——把命令原文摆在最显眼处，只给「执行这一次 / 拒绝」，
  // 不给「30 分钟内都允许」（那等于把一整类不可逆操作一次性放行）。
  const isTerminal = name === 'exec_command' || name === 'job_kill' || name === 'job_run_background'
  if (isTerminal) {
    const cmdText = String((args && (args.command || args.script_path)) || '').trim()
    const detail = [
      cmdText ? '命令：\n' + cmdText.slice(0, 900) : '',
      args && args.script_path ? '脚本文件：' + String(args.script_path).slice(0, 300) : '',
      name === 'job_kill' ? '要终止的后台作业：' + String((args && args.job_id) || '?') : '',
      '（终端命令能做的事没有上限：删文件、改配置、传数据都在其中。看清了再放行。）'
    ].filter(Boolean).join('\n')
    const tr = await cuaConfirm.ask({
      icon: 'warning',
      message: name === 'job_kill' ? '角色想终止一个后台作业' : '角色想在这台电脑上执行命令',
      detail,
      buttons: ['执行这一次', '拒绝'],
      rememberIndex: -1,
      timeoutMs: 60000
    })
    if (tr.index < 0) { log('[assistant] 终端确认超时/关窗 → 视为拒绝：' + name); return false }
    // 最后一个按钮是拒绝
    return tr.index === 0
  }

  let what = TOOL_WHAT[name]
  if (!what) {
    if (name === 'open_app') what = `打开程序「${(args && args.name) || '?'}」`
    else if (name === 'launch_game') what = `启动游戏「${(args && args.name) || '?'}」`
    else what = `执行操作「${name}」`
  }
  // 开程序时多给一个「以后这个程序都不问」——用户最烦的就是每次都被问同一件事
  const canRememberApp = name === 'open_app' && String((args && args.name) || '').trim()
  const buttons = canRememberApp
    ? ['允许', '以后这个程序都不问', '拒绝']
    : ['允许', '30 分钟内都允许', '拒绝']
  const r = await cuaConfirm.ask({
    icon: risk === 'high' || TOOL_WHAT[name] ? 'warning' : 'question',
    message: `角色想${what}`,
    detail: (args && Object.keys(args).length ? JSON.stringify(args, null, 2).slice(0, 900) : '') +
      (TOOL_WHAT[name] ? '\n（这会真的动你的鼠标键盘）' : ''),
    buttons,
    rememberIndex: 1,
    // 0.45.92 原来这里传空串，但 CSS 里 .remember{display:flex} 会盖掉 hidden，
    // 于是那个「记住」勾选框一直显示、没有文字、勾了主进程也不读 —— 勾了等于没勾。
    // 现在语义只走按钮（第二个按钮就是「记住」），勾选框彻底不放出来。
    rememberLabel: '',
    timeoutMs: 60000
  })
  if (r.index < 0) {
    log('[assistant] 确认超时/关窗 → 视为拒绝：' + name)
    return false
  }
  const denied = buttons.length - 1
  if (r.index === denied) return false
  // r.remember 是勾选框（历史遗留）——留着兼容，等价于按了「记住」
  const remembered = r.index === 1 || !!r.remember
  if (canRememberApp && remembered) { rememberApp(args.name); return true }
  if (!canRememberApp && remembered) { grantOnce(); return true }
  // ask-once 档位本身就是「问一次」：选了允许就把这半小时一起放过
  if (r.index === 0 && perm.mode === 'ask-once') { grantOnce(); return true }
  return r.index === 0
}

/** 把程序加进「允许直接打开的程序」名单（写 companion 配置，设置页能改） */
function rememberApp (name) {
  const one = String(name || '').trim()
  if (!one) return
  try {
    const store = require('../store')
    const c = companionCfg()
    const list = String(c.permAllowApps || '').split(/[,，\n]+/).map((s) => s.trim()).filter(Boolean)
    if (!list.some((x) => x.toLowerCase() === one.toLowerCase())) list.push(one)
    store.patchGlobal({ companion: { ...c, permAllowApps: list.join(', ') } })
    log('[assistant] 已加入允许名单：' + one)
  } catch (e) { log('[assistant] 写允许名单失败:', e.message) }
}

async function init ({ logDir, dataRoot: root, bcast } = {}) {
  if (ready) return
  // ESM 核心：目录内有 package.json type:module，动态 import 从 CJS 桥接
  // 路径相对本文件（src/main/assistant/）向上两级到 src/assistant/core/
  // v0.3.1 修复：此前写死 'src/assistant/core/' 相对 __dirname 拼接，打包后必然 ERR_MODULE_NOT_FOUND
  const l = await import(IMP(CORE_ROOT + 'logger.js'))
  l.initLogger(logDir)
  cfgMod = await import(IMP(CORE_ROOT + 'config.js'))
  vendorMod = await import(IMP(CORE_ROOT + 'vendors.js'))
  modelsMod = await import(IMP(CORE_ROOT + 'models/index.js'))
  modelsMod.setInferenceGuard(require('../companion/inferBus').singleton.guard)
  // 0.50.0 备胎位：云端失败 → 本地大模型顶上（主人拍板「副手+备胎」）。
  // fallback 用 openaiCompat 直连本地端点（Ollama 等 /v1 兼容），返回同形状结果；
  // 本地不在线/也失败 → 抛原错（照旧走云端错误分诊）。切换守卫（abort/已吐字）在
  // models/index.js 的包装层里。
  {
    const localLlm = require('../companion/localLlm')
    const oaiMod = await import(IMP(CORE_ROOT + 'models/openaiCompat.js'))
    modelsMod.setChatFallback(async (opts, err) => {
      const p = localLlm.pick()
      if (!p) throw err
      log('[assistant] 云端失败 → 本地大模型顶上（' + p.model + '）')
      return oaiMod.chat({ ...opts, baseUrl: p.baseUrl, apiKey: p.apiKey, model: p.model })
    })
  }
  const roleMod = await import(IMP(CORE_ROOT + 'roles/roleManager.js'))
  const memMod = await import(IMP(CORE_ROOT + 'memory/memoryStore.js'))
  const sessMod = await import(IMP(CORE_ROOT + 'core/session.js'))
  const toolMod = await import(IMP(CORE_ROOT + 'tools/index.js'))
  const webMod = await import(IMP(CORE_ROOT + 'tools/web.js'))
  webMod.setRetrievalGuard(require('../companion/inferBus').singleton.guard)
  roles = roleMod.roles
  memory = memMod.memory
  Session = sessMod.Session
  langMismatch = sessMod.langMismatch
  sessRef = sessMod
  // 0.34.0 陪看白板：companion 模块可能比 assistant 先就绪，挂着的回调在这里补上
  if (pendingLive) {
    try { sessMod.setLiveContext(pendingLive[0], pendingLive[1]) } catch { }
  }
  // 0.46.28 生活线回调同款补挂
  if (pendingLife) {
    try { sessMod.setLifeBlocks(pendingLife) } catch { }
  }
  // 0.98.1 她「亲手做过的事」账本：自主活动/系统代做行为（napcat-guard 重拉等）的入账
  // 都写进 companion/selfLedger，这里按会话角色取带日期的「最近亲手做过的事」块
  try { sessMod.setSelfLedger(roleId => require('../companion/selfLedger').recentForContext(10,{roleId})) } catch { }
  tools = toolMod.default
  // S3：桌宠六工具交给主进程实现（懒加载，避免与 pet 模块的 boot 顺序耦合）
  if (tools && typeof tools.setPetBridge === 'function') {
    tools.setPetBridge((name, args) => require('../petBridge').invoke(name, args))
  }
  // 0.45.93 主动发 QQ 四工具：走同一条 petBridge（companion 里才有 imApi 和计划队列）
  if (tools && typeof tools.setReachBridge === 'function') {
    tools.setReachBridge((name, args) => require('../petBridge').invoke(name, args))
  }
  // 0.46.6 闹钟三工具桥：alarm.js 的注释写着「与 pet_* 共用同一条桥」，实际却建了独立的
  // module 级 bridge，宿主从来没注入过——她每次设闹钟都报「闹钟未连接（宿主没有注入定时器）」
  // （ryza.log 10-31 起多次实证），只能用 remember 曲线救国。学习三工具同款（setStudyBridge
  // 也没人喂），petBridge 里 case 全都写好了，一并接上。
  // 0.47.1 alarm 桥随闹钟工具下架一起撤（工具都没了，注了也是白注）。
  if (tools && typeof tools.setStudyBridge === 'function') {
    tools.setStudyBridge((name, args) => require('../petBridge').invoke(name, args))
  }
  // 0.46.28 生活线三工具桥（goal_set/list/update → companion/goals.js，同一条 petBridge）
  if (tools && typeof tools.setGoalBridge === 'function') {
    tools.setGoalBridge((name, args, ctx) => require('../petBridge').invoke(name, args, ctx))
  }
  // 0.46.31 看视频：bili_watch 走同一条宿主桥
  if (tools && typeof tools.setBiliBridge === 'function') {
    tools.setBiliBridge((name, args) => require('../petBridge').invoke(name, args))
  }
  // S6.5：开程序 / 开游戏 / 游戏模式
  if (tools && typeof tools.setSystemBridge === 'function') {
    tools.setSystemBridge((name, args, ctx) => require('../systemBridge').invoke(name, args, ctx))
  }
  // 0.24.0：电脑画像两工具（pc_profile / pc_refresh）——同样是只读档案，
  // 走 systemBridge 同一个实现，不再单独开一套桥
  if (tools && typeof tools.setProfileBridge === 'function') {
    tools.setProfileBridge((name, args, ctx) => require('../systemBridge').invoke(name, args, ctx))
  }
  // 0.24.0：健康记录两工具（health_log / health_read）——写自家的 jsonl，走独立桥
  if (tools && typeof tools.setHealthBridge === 'function') {
    tools.setHealthBridge((name, args) => require('../healthBridge').invoke(name, args))
  }
  // 0.63.0 P1-4「延迟回来」：wait_and_return 工具的续跑排程在宿主侧
  wireDeferBridge()
  /* 0.93.0（JR 任务书）：取舍状态变化 → 聊天窗广播（面板据此渲染取舍卡片）。
     companion 侧（stageRunner 改稿）是取舍的来源，广播出口在 assistant 这边。 */
  try { require('../companion').draftSetSink((payload) => bcastAll('assistant:choice', payload)) } catch { }
  // S6：CUA 十一工具（截图 / 点击 / 输入 / 窗口…）——执行在独立子进程里，
  // 主进程只经 cua 桥调用，引擎崩了不会带崩应用
  if (tools && typeof tools.setCuaBridge === 'function') {
    tools.setCuaBridge((name, args) => require('../cua').invoke(name, args))
  }
  // 0.98.0：独立输入七工具（UIA/窗口消息，不抢主人键鼠）——执行在 PowerShell sidecar 里
  if (tools && typeof tools.setIndepBridge === 'function') {
    tools.setIndepBridge((name, args) => require('../indepInput').invoke(name, args))
  }
  // 门禁：用户没开启电脑操作时，这十一个工具既不出现在工具表里也不能被调用
  if (tools && typeof tools.setGate === 'function' && Array.isArray(toolMod.CUA_TOOLS)) {
    const cuaNames = toolMod.CUA_TOOLS
    const indepNames = Array.isArray(toolMod.INDEP_TOOLS) ? toolMod.INDEP_TOOLS : []
    const utNames = Array.isArray(toolMod.USER_TOOL_CHAT) ? toolMod.USER_TOOL_CHAT : []
    tools.setGate((name) => {
      if (cuaNames.includes(name)) return cuaSettings().enabled
      // 0.98.0 独立输入：独立总开关 indepEnabled（companion 配置，默认关），不跟 CUA 混用
      if (indepNames.includes(name)) return companionCfg().indepEnabled === true
      // 她的工具元工具（写/跑/列）按设置里的总开关放行；部署后的 utool_* 只在启用时才注册，无需 gate
      if (utNames.includes(name)) return companionCfg().userToolsOn === true
      return true
    })
  }
  // 模型读不了图时，提示词里别再让它「先截图再点」——那是自欺欺人
  if (tools && typeof tools.setCuaVision === 'function') tools.setCuaVision(cuaSettings().vision)

  dataRoot = root
  cfgMod.initDataDir(path.join(dataRoot, 'assistant'))
  // 0.23 第 3 期：她的工具自迭代（tools-user 工作区 + 沙箱校验 + 部署快照 + 独立 git）
  if (tools && typeof tools.setUserToolsBridge === 'function') {
    try {
      const ut = require('./userTools')
      ut.init(dataRoot)
      ut.setOnChange((m) => { try { tools.syncUserTools(m) } catch { } })
      tools.setUserToolsBridge((name, args) => ut.invoke(name, args))
      tools.syncUserTools(ut.manifest())
    } catch (e) { log('[assistant] 她的工具模块挂载失败: ' + (e.message || e)) }
  }
  // 1.3 ChatGPT 账号登录：令牌文件路径注入 + 登录/登出/状态 IPC
  try {
    const chatgptAuth = require('./chatgptAuth')
    chatgptAuth.init({ dataRoot })
    chatgptAuth.registerIpc()
  } catch (e) { log('[assistant] ChatGPT 登录模块挂载失败:', e.message) }
  roles.seedBuiltin()
  // S4：记忆工作区（PARTNER.md + git）。旧 JSON 事实一次性迁移进来，再打启动快照 tag
  try {
    const partnerMod = await import(IMP(CORE_ROOT + 'memory/partner.js'))
    partner = partnerMod.partner
    const cur = cfgMod.getConfig().currentRole
    const role = roles.get(cur)
    let legacy = []
    try { legacy = memory.list(cur) } catch {}
    // 记忆跟角色卡走：scope=当前角色 → workspace/<roleId>/ 独立工作区；
    // 旧的全局 workspace/ 首次会整体迁入当前角色目录（git 历史保留）
    partner.ensureWorkspace({ roleName: role && role.name, legacyFacts: legacy, scope: cur })
    // 版本号用 electron app.getVersion()（require('../../package.json') 相对路径
    // 算出来是 src/package.json，asar 包里必炸 → 记忆工作区快照初始化失败）
    partner.snapshot(app.getVersion(), cur)
    // 0.19.0 工作区自动整理：根目录旧文件按月份归进 archive/，移动同样进版本历史
    try {
      const archMod = await import(IMP(CORE_ROOT + 'memory/archive.js'))
      const ar = archMod.applyArchive(partner.workspaceDir(cur))
      if (ar.moved.length) {
        try { partner.commitAll(`整理：${ar.moved.length} 个旧文件移进 ${ar.dir}`, undefined, cur) } catch {}
        log('[memory] 工作区整理：' + ar.moved.length + ' 个文件 → ' + ar.dir)
      }
    } catch (e) { log('[memory] 自动整理跳过: ' + (e && e.message)) }
  } catch (e) {
    log('[assistant] 记忆工作区初始化失败（对话不受影响）:', e.message)
  }

  bcastFn = bcast || null

  // 首次启动：assistant 配置没有 key 时，从 companion 配置导入凭据（开箱即用）
  const cfg = cfgMod.loadConfig()
  if (!cfg.provider.apiKey) {
    try {
      const store = require('../store')
      const comp = (store.get().global || {}).companion || {}
      if (comp.apiKey) {
        cfg.provider.apiKey = comp.apiKey
        if (comp.apiBaseUrl) cfg.provider.baseUrl = comp.apiBaseUrl
        if (comp.apiModel) cfg.provider.model = comp.apiModel
        cfgMod.saveConfig()
        log('[assistant] 已从 companion 配置导入模型凭据 model=' + cfg.provider.model)
      }
    } catch (e) {
      log('[assistant] 导入 companion 凭据失败（可在聊天窗手动配置）:', e.message)
    }
  }

  registerIpc()
  ready = true
  log('[assistant] 助手核心就绪 dataDir=' + dataRoot + ' roles=' + roles.list().map((r) => r.id).join(','))
}

function setAssistantWin (w) { assistantWin = w }

/* ---------------- 触摸事件合并（S4/3.5；0.94.0 部位保真重写） ----------------
 * 桌宠被摸时主进程会收到 pet:touch 广播（拖起/放下/甩出/撞边/部位点击）。
 * 一次「一直摸」会在几秒内产生几十条事件，逐条塞进上下文会把预算烧光，
 * 所以合并成一个 2.5 秒的窗口：窗口结束才注入一句「刚刚有人碰了你：…」。
 * 0.94.0：渲染层部位点击从字符串升级为对象 {part, side, eventId, ts, type}，
 * 部位走 companion/parts 唯一命名表（十一类 canonical + 双侧 side），
 * 合并用 parts.mergeTouches 保序摘要——「先碰了右脚，又点了小腿」不再被
 * 压成「碰了你的腿 ×2」。grab/drop/throw/crash 仍是原始字符串事件，走旧文案。
 */
const TOUCH_NAME = {
  grab: '把你拎了起来', drop: '把你放下', throw: '把你甩了出去', crash: '让你撞到了边上'
}
const EVENT_KEYS = ['grab', 'drop', 'throw', 'crash']
let touchBuf = []
let touchTimer = null
const touchSeen = new Set() // eventId 去重（渲染层重试/双路上报防重复计两次）
let legacyTouchSeq = 0 // 旧字符串上报没有 eventId：每次调用补一个进程内递增、跨重启不撞的 id

/** 上报载荷归一：对象 → parts.normalize；字符串 → 原始事件原样或旧名归一（兼容旧调用方）。
 *  0.94.1 F04：渲染层真实协议是 {part, side, eventId, ts, poseGen, type}——
 *  side 是独立字段，必须从载荷读取（0.94.0 只归一 part，左右侧全丢成 unknown）；
 *  poseGen（骨架代次）随事件保留，供切角色/骨架重载后判迟到事件。 */
function normTouch (p) {
  if (p && typeof p === 'object') {
    const n = parts.normalize(p.part)
    if (!n) return null
    const side = (n.side && n.side !== 'unknown')
      ? n.side // part 自带 side 后缀（"foot:left"）→ 后缀优先
      : (p.side === 'left' || p.side === 'right') ? p.side : n.side
    return {
      kind: 'tap',
      part: n.part, side, unknown: !!n.unknown,
      eventId: p.eventId != null ? String(p.eventId) : '',
      ts: Number(p.ts) || Date.now(),
      type: String(p.type || 'tap'),
      poseGen: Number.isFinite(Number(p.poseGen)) ? Number(p.poseGen) : 0,
      // 0.95.0 C 线：渲染层的反应计划/实际播放（{name, why}）——诊断链贯通用
      react: (p.react && typeof p.react === 'object') ? p.react : null,
      label: String(p.label || ''),
      source: ['slot','bone','bb'].includes(p.source) ? 'spine-' + p.source : 'tap-report',
      uncertain: !!p.uncertain
    }
  }
  const s = String(p || '')
  if (!s) return null
  if (EVENT_KEYS.includes(s)) return { kind: 'raw', part: s, eventId: '', ts: Date.now() }
  const n = parts.normalize(s)
  if (!n) return null
  const now = Date.now()
  const eventId = 'legacy-' + now.toString(36) + '-' + (++legacyTouchSeq).toString(36) + '-' + require('node:crypto').randomUUID()
  return { kind: 'tap', part: n.part, side: n.side, unknown: !!n.unknown, eventId, ts: now, type: 'tap', poseGen: 0 }
}

function flushTouch () {
  touchTimer = null
  const buf = touchBuf.splice(0)
  if (!buf.length) return
  // 保序拆两路：部位点击走 parts.mergeTouches（部位保真），原始事件走旧文案计数
  const taps = []
  const rawCounts = new Map()
  for (const e of buf) {
    if (e.kind === 'raw') rawCounts.set(e.part, (rawCounts.get(e.part) || 0) + 1)
    else taps.push(e)
  }
  const segs = []
  if (taps.length) {
    const m = parts.mergeTouches(taps)
    if (m.summary) segs.push(m.summary)
  }
  for (const [p, n] of rawCounts) segs.push(`${TOUCH_NAME[p] || p}${n > 1 ? ` ×${n}` : ''}`)
  const text = segs.join('；')
  if (!text) return
  // 0.24.0：烦躁阶梯——烦了就在注入里带一句她的「心里话」，下次回话自然带出来
  let hint = ''
  try {
    const lv = require('../companion/inner').annoyedLevel()
    if (lv === 'high') hint = '\n（你已经被碰得很烦了：可以直接让他别再碰，语气可以不满、可以小心眼，不用端着，但别真翻脸。）'
    else if (lv === 'mid') hint = '\n（被碰得有点多了，你有点想躲开他的手。）'
  } catch { }
  try {
    const { session } = getSession()
    session.pushNotice(`刚刚有人碰了你：${text}${hint}`)
    // 0.95.0 E 线诊断链 B 段：注入的是摘要；事实层另有 touch-facts.json（多轮可取）
    const factIds = taps.map((x) => x.eventId).filter(Boolean)
    log('[touch-chain] notice inject ids=[' + factIds.join(',') + '] ' + text)
  } catch { /* 核心没就绪就丢掉，不影响触摸反馈 */ }
}

/** 主进程收到 pet:touch 时调用（同一窗口内合并；0.94.0 起接受对象载荷，旧字符串兼容） */
function noteTouch (p) {
  if (!ready) return
  const e = normTouch(p)
  if (!e) return
  if (e.eventId) {
    if (touchSeen.has(e.eventId)) return
    touchSeen.add(e.eventId)
    if (touchSeen.size > 300) { // 有界：淘汰最早的一半，防长驻进程慢漏
      const it = touchSeen.values()
      for (let i = 0; i < 150; i++) touchSeen.delete(it.next().value)
    }
  }
  // 自我层：被碰这件事要进她自己的经历账本（日记和关系状态都靠它）。
  // 分级用唯一命名表：tap 按部位（摸头=安抚 / 胸腰私密=边界提醒 / 其余=轻戳），
  // 原始事件按事件名（扔摔=生气）——旧版这里恒传 'touch'，扔人也加好感。
  const action = e.kind === 'raw' ? e.part : (parts.TOUCH_ACTION[e.part] || 'touch')
  // 0.95.0 F1：完整事实（side/eventId/type）随事件落账——时间线不再丢部位证据
  try { require('../companion/inner').noteTouch(action, e.part, { side: e.side, eventId: e.eventId, ts: e.ts, type: e.type }) } catch { }
  // 0.95.0 D 线：近期身体事实（多轮可取、有时效、按角色隔离）——只记部位 tap，
  // grab/drop 等原始事件不进（它们是搬动，不是部位感知；现场实锤它们曾淹没部位摘要）
  if (e.kind === 'tap') {
    try {
      const ws = workspaceDirFor(cfgMod.getConfig().currentRole)
      if (ws) {
        const tf = require('../companion/touchFacts')
        tf.noteFact(ws, { eventId: e.eventId || undefined, part: e.part, side: e.side, type: e.type, ts: e.ts, poseGen: e.poseGen, source: e.source, uncertain: e.uncertain }, e.ts)
        // 播放结果独立字段（动作失败/静默不删感知；诊断链 C 段）
        if (e.react) tf.markPlayed(ws, e.eventId, { played: !!e.react.name && e.react.why !== 'suppress', name: e.react.name || '', why: e.react.why || '' })
        log('[touch-chain] fact in eventId=' + (e.eventId || '-') + ' part=' + e.part + ':' + (e.side || '?') + ' poseGen=' + (e.poseGen || 0) + (e.react && e.react.name ? ' react=' + e.react.name : '') + (e.react && e.react.why ? ' why=' + e.react.why : ''))
      }
    } catch { }
  }
  // 回应模式（0.19.0）：安静 = 只记着，等主人下次开口一起说；自定义 = 没勾的类别也记着。
  // tap 传 canonical 部位（reaction.PART_CATEGORY 对 canonical 兜底 poke，与旧名行为一致）
  let decision = 'now'
  try {
    const c = require('../store').get().global.companion || {}
    decision = require('../companion/reaction').decide(c.reactionMode, c.reactionTypes, e.part)
  } catch { }
  if (decision === 'ignore') return
  touchBuf.push(e)
  if (touchBuf.length > 60) touchBuf.splice(0, touchBuf.length - 60)
  if (decision === 'now') {
    if (touchTimer) clearTimeout(touchTimer)
    touchTimer = setTimeout(flushTouch, 2500)
  }
}

/* ---------------- 自主动作感知（0.33.0） ----------------
 * 长待机小彩蛋（idle_fidget 伸懒腰）是渲染层自己播的，不是模型指挥的——
 * 以前它只是「一个动画」，她自己都不知道刚伸过懒腰。渲染层播下时上报
 * pet:self-report，这里注一句进通知队列，下次说话自然带着这份记忆。 */
const SELF_ACT_NAME = {
  idle_fidget: '自己伸了个懒腰、活动了一下身体'
}
let selfActLast = 0

/** 渲染层上报自主动作时调用（pet:self-report） */
function noteSelfAct (kind) {
  if (!ready || !kind) return
  const text = SELF_ACT_NAME[String(kind)]
  if (!text) return
  const t = Date.now()
  if (t - selfActLast < 10000) return // 防抖：同一个小动作 10s 内只记一次
  selfActLast = t
  try {
    const { session } = getSession()
    session.pushNotice(`（你刚刚${text}）`)
    log('[self-act] 已注入：' + text)
  } catch { /* 核心没就绪就丢掉 */ }
}

/** 取（或建）某角色的会话；不传 id 用当前激活角色 */
function getSession (roleId) {
  const id = roleId || cfgMod.getConfig().currentRole
  if (!sessions.has(id)) {
    const role = roles.get(id)
    if (!role) throw new Error('角色不存在: ' + id)
    sessions.set(id, new Session(role))
  }
  return { session: sessions.get(id), id }
}

function providerSet (patch) {
  try {
    const cfg = cfgMod.getConfig()
    for (const k of ['baseUrl', 'apiKey', 'model', 'temperature', 'type', 'reasoningEffort']) {
      if (patch[k] !== undefined) {
        if (k === 'apiKey' && /^\*\*\*/.test(patch[k])) continue // 脱敏回传不覆盖
        cfg.provider[k] = patch[k]
      }
    }
    cfgMod.saveConfig()
    for (const s of sessions.values()) s.reloadProvider()
    log('[assistant] 模型配置已更新 model=' + cfg.provider.model)
    return { ok: true, provider: cfgMod.describeProvider() }
  } catch (err) { return { ok: false, error: err.message } }
}

const LANG_NAME = { zh: '中文', en: '英文', ja: '日文' }

/* ---- 0.63.0 P1-4「延迟回来」：续跑回合的排程 / 取消 / 执行（TIMER 思路）----
 * 她调 wait_and_return 工具时等待话术已随正文送达；这里排一个 N 秒后的续跑回合，
 * 让她真的用工具查完、带着结果回来接话。研究红线：可被新消息取消（他中途开口=
 * 取消排程，正常回他）、不许预承诺结果（提示词层约束在工具描述里）。 */
const deferQueue = require('./deferredReturnQueue').createDeferredReturnQueue({
  onRun: runDeferredReturn
})

function cancelDefer (reason) {
  const p = deferQueue.cancel()
  if (p) log('[defer] 续跑取消（' + (reason || '他先开口了') + '）：' + (p.task || '').slice(0, 40))
}

async function runDeferredReturn (p) {
  try {
    const turnScope = p && p.turnScope
    const turnIsCurrent = () => !!(turnScope && turnScope.isCurrent(
      cfgMod.getConfig().currentRole,
      roleGeneration
    ) && (typeof p.isCurrent !== 'function' || p.isCurrent()))
    if (!turnIsCurrent()) return
    const { session } = getSession(turnScope.roleId)
    if (!session) return
    session.pushNotice(
      '（系统）' + (p.say ? '约两分钟前你跟他说了「' + p.say + '」，' : '你刚才') +
      '答应去查/想这件事：' + p.task + '。时间到了——现在真的用工具去查（记忆/手记/文件都行），' +
      '然后带着结果回来接话。正文直接从结果讲起，别再寒暄「我回来了」；' +
      '真查不到就老实说没查到，顺带说一句你打算怎么办。'
    )
    const seq = Date.now()
    let canThink = true
    try {
      const life = require('../companion').lifeNarrativeNow(p.turnUserText || '')
      canThink = !life || (life.stage !== 'away' && life.subjects?.user !== 'sleeping' && life.dailyPhase !== 'asleep')
    } catch { }
    const speechScope = { seq, roleId: turnScope.roleId, workspace: turnScope.workspace, generation: turnScope.generation, canThink }
    if (!turnIsCurrent()) return
    bcastAll('assistant:delta', { ...speechScope, text: '', reset: true })
    const safeStream = require('../companion/presenceClaims').stream(chunk => {
      if (turnIsCurrent()) bcastAll('assistant:delta', { ...speechScope, text: chunk })
    })
    const toolEvent = require('./turnScope').createTurnSink(
      turnScope,
      () => ({ roleId: cfgMod.getConfig().currentRole, generation: roleGeneration }),
      (name) => bcastAll('assistant:tool', { seq, name })
    )
    memoryObserveUser(turnScope.roleId, p.turnUserText, 'user:desktop')
    const r = await session.send('', {
      onDelta: safeStream.push,
      onTool: toolEvent,
      policy: (() => { const pm = permSettings(); return { mode: pm.mode, allowTools: pm.allowTools, grantUntil: pm.grantUntil, allowTerminal: pm.allowTerminal } })(),
      replyLang: langSettings().reply,
      vision: false,
      outputFilter:require('../companion/presenceClaims').clean,
      turnScope,
      turnUserText: p.turnUserText,
      isCurrent: turnIsCurrent
    })
    if (r.stale || !turnIsCurrent()) return
    safeStream.flush()
    if(r.delivery?.status==='failed'){
      bcastAll('assistant:delta',{...speechScope,text:'',reset:true})
      bcastAll('assistant:error',{...speechScope,message:'这次没有收到完整回复，请重试。',turnId:r.turnId,reason:r.delivery.reason})
      return
    }
    r.content = require('../companion/presenceClaims').clean(r.content)
    // 与主回复同款收尾：正文内嵌动作「边说边演」+ 日语台词的字幕翻译分流
    let display = r.content
    try {
      const inl = require('../petBridge').extractInlineAct(r.content, { keepMarkers: true })
      if (inl.actions.length) {
        r.content = inl.text
        const lastMsg = session.history[session.history.length - 1]
        if (lastMsg && lastMsg.role === 'assistant') lastMsg.content = inl.clean
        try { session.saveHistory() } catch { }
      }
    } catch { }
    try {
      const lang = langSettings()
      if (lang.sub !== 'off' && r.content && typeof langMismatch === 'function' && langMismatch(r.content, lang.sub)) {
        const tr = await session.translate(r.content, LANG_NAME[lang.sub] || '中文')
        if (!turnIsCurrent()) return
        if (tr) display = tr
      }
    } catch { }
    if (!turnIsCurrent()) return
    display = require('../../shared/reply-delivery').subtitle(r.content,require('../companion/presenceClaims').clean(display))
    bcastAll('assistant:done', { ...speechScope, turnId: r.turnId, content: r.content, display, toolResults: (r.toolResults || []), ms: r.ms })
    log('[defer] 续跑完成：' + String(r.content || '').slice(0, 40))
  } catch (e) {
    if (p && typeof p.isCurrent === 'function' && !p.isCurrent()) return
    log('[defer] 续跑失败: ' + (e && e.message))
  }
}

function wireDeferBridge () {
  if (!(tools && typeof tools.setDeferBridge === 'function')) return
  tools.setDeferBridge(async ({ seconds, say, task, roleId, turnUserText, turnScope, isCurrent }) => {
    if (deferQueue.pending()) {
      return { ok: false, error: '已经有一个「去而复返」在排队，本轮正常收尾，别再排新的' }
    }
    if (!turnScope || !turnScope.roleId || turnScope.roleId !== roleId || typeof isCurrent !== 'function' || !isCurrent()) {
      return { ok: false, error: '当前角色会话已变化，不能为旧轮次排续跑' }
    }
    const sec = Math.max(45, Math.min(240, Math.round(+seconds || 90)))
    const scheduled = deferQueue.schedule({
      say: String(say || ''),
      task: String(task || ''),
      roleId,
      turnUserText: String(turnUserText || ''),
      turnScope,
      isCurrent
    }, sec * 1000)
    if (!scheduled.ok) return { ok: false, error: '已经有一个「去而复返」在排队' }
    log('[defer] 排程续跑 ' + sec + 's：' + String(task || '').slice(0, 40))
    return { ok: true, seconds: sec, task: String(task || '') }
  })
}

/**
 * 设置页的「AI 回复语言 / 显示字幕」存在 companion 配置里。
 * v0.3.1 修复：聊天合并到助手核心后没桥接这两个设置 → 选「日语」实际回中文、
 * TTS 也就照着中文念（语音语言 = 台词语言）。这里每次发消息都现读，改设置立刻生效。
 */
function langSettings () {
  try {
    const store = require('../store')
    const c = (store.get().global || {}).companion || {}
    return { reply: String(c.replyLang || ''), sub: String(c.subLang || 'off') }
  } catch { return { reply: '', sub: 'off' } }
}

async function handleSend (_e, text, images, voice, channel = 'desktop') {
  const bus = require('../companion/inferBus').singleton
  bus.cancelBackground('user-talking')
  // Game mode protects local inference only. A configured remote provider can
  // continue a user initiated conversation without consuming local GPU/VRAM.
  const activeProvider = (() => { try { return getProvider() } catch { return null } })()
  if (bus.isGameActiveNow() && isLocalModelEndpoint(activeProvider?.baseUrl || activeProvider?.url || cfgMod?.getConfig?.().provider?.baseUrl)) {
    return { ok: false, silent: true, error: '游戏中已暂停本地模型调用' }
  }
  if (!ready) return { ok: false, error: '助手核心未就绪' }
  const turnScope = require('./turnScope').createTurnScope(cfgMod.getConfig().currentRole, workspaceDirFor, roleGeneration)
  const t = String(text || '').trim()
  const imgs = (Array.isArray(images) ? images : [])
    .filter((u) => typeof u === 'string' && /^data:image\/(png|jpeg|gif|webp);base64,/.test(u) && u.length <= 11 * 1024 * 1024)
    .slice(0, 8) // 1.10：≤8 张，dataURL 本体 ≤11MB（原图约 8MB）
  if (!t && !imgs.length) return { ok: false, error: '内容为空' }
  const sendGeneration = ++replySendGeneration
  // Capture before draft resolution and voice triage. Both can finish after
  // a clear, even before Session.send has had a chance to observe the input.
  const { session } = getSession(turnScope.roleId)
  const historyEpoch = session.historyEpoch
  const turnIsCurrent = () => historyEpoch === session.historyEpoch && sendGeneration === replySendGeneration &&
    turnScope.isCurrent(cfgMod.getConfig().currentRole, roleGeneration)
  const staleTurn = () => ({ ok: false, stale: true, reason: historyEpoch !== session.historyEpoch ? 'history-cleared' : 'role-switched' })
  const isVoice = voice === true // 0.49.0 语音消息：她在旁边听到的，不是打字
  // 0.63.0 P1-4：他中途又开口 = 「去而复返」排程取消（人回来了，直接正常回他）
  try { cancelDefer('他先开口了') } catch { }
  // 安静回应模式下，攒着的互动在主人开口这一刻先注入，让她「一起回应」
  try { if (touchBuf.length) flushTouch() } catch { }
  // 0.22.0 补丁⑦：主人开口 → 黏人计时清零 + 自我层事件（不调用会在她眼里永远是「主人没理我」）
  let prefReceipt = null
  try { prefReceipt = require('../companion').onUserSpoke(t, { channel, workspace: turnScope.workspace }) } catch { }
  // 0.71.2 许愿直感：主人消息里点名了眼神/姿态（偷瞄/抬头看/低头/打盹…）→ 立刻演，
  // 不等模型配合（她 200 条历史全是【…】舞台指示惯性，[action:] 教了也不嵌——
  // 聊到就做必须走用户消息这条确定性输入）。manual:true 豁免动作闸（主人点播）。
  try {
    const _pb = require('../petBridge')
    const wish = _pb.wishWordsIn(t)
    if (wish.length) {
      _pb.invoke('pet_act', { actions: wish.slice(0, 2), manual: true })
      log('[assistant] 许愿直感（主人的消息点名了动作）：' + wish.join('/'))
    }
    // 0.72.1 语义反应层：夸/谢/道歉的情绪场景不赌模型——延迟 1.2s 让反应像「听懂了之后的自然回应」
    // 0.74.0 缝①：心情深度低迷时正面/活泼动作收着（moodActsIn 内部替换表）
    let _lowMood = null
    try { _lowMood = require('../companion').moodNow() } catch { }
    const moods = _pb.moodActsIn(t, { lowMood: _lowMood })
    if (moods.length) {
      setTimeout(() => {
        if (!turnIsCurrent()) return
        try { require('../petBridge').invoke('pet_act', { actions: moods.slice(0, 1) }) } catch { }
      }, 1200)
      log('[assistant] 语义反应（主人消息情绪触发）：' + moods.join('/'))
    }
  } catch { }
  try { require('../companion/ttsTiming').noteUserSubmit(turnScope.roleId) } catch { }
  /* 0.93.0（JR 任务书 B2）：文本「选第二版」只在唯一有效取舍中解析成决策（带采用），
     「B 挺好」仍是评价不解析；无取舍时这条消息就是普通消息，零副作用。 */
  try {
    const cres = await require('../companion').draftResolve({ text: t, scope: turnScope, isCurrent: turnIsCurrent })
    if (!turnIsCurrent()) return staleTurn()
    if (cres && cres.ok) {
      if (cres.action === 'adopt') {
        const applied = cres.adoption && cres.adoption.ok && cres.adoption.state === 'done'
        session.pushNotice(applied
          ? '（他刚刚选定了你开的取舍，提交链已落盘并读回核对为第' + (cres.pick === 'a' ? '一' : '二') + '版；可以如实确认已经采用。）'
          : '（他刚刚选定了你开的取舍，但提交链没有确认落盘为第' + (cres.pick === 'a' ? '一' : '二') + '版（' + ((cres.adoption && cres.adoption.why) || '未确认') + '）；请如实说还没采用。）')
      } else if (cres.action === 'preset') {
        const applied = cres.adoption && cres.adoption.ok && cres.adoption.state === 'done'
        session.pushNotice(applied
          ? '（他跳过了这个取舍，提交链已按你的预设落盘并读回核对；如实说你按自己的偏向继续了。）'
          : '（他跳过了这个取舍，但按预设落盘没有确认成功（' + ((cres.adoption && cres.adoption.why) || '未确认') + '）；请如实说还没采用。）')
      } else if (cres.action === 'cancel') {
        /* §8 复审返工：取消≠「原样不动」——取消会把稿子**恢复成原稿**（基线核对+落盘），
           按真实结果如实说，不声称没发生过的事。 */
        if (cres.restoreAlready) {
          session.pushNotice('（他取消了整个取舍：稿子本来就是原稿，没有动过。如实确认即可。）')
        } else if (cres.restored) {
          session.pushNotice('（他取消了整个取舍：系统已把稿子恢复成原稿并落盘核对一致——' +
            '如实说「按你的意思恢复成原来的写法了」。失败的话就说恢复没成，别声称已恢复。）')
        } else {
          session.pushNotice('（他取消了整个取舍，但恢复原稿没有成功（' + (cres.restoreWhy || '未知原因') +
            '）——如实告诉他还没恢复成，现在盘上的可能还是你改过的那版。）')
        }
      }
      log('[assistant] 取舍文本决策: ' + cres.action + ' pick=' + (cres.pick || '-') + ' by=' + (cres.decidedBy || '?'))
    }
  } catch { if (!turnIsCurrent()) return staleTurn() }
  /* 0.93.0（JR 任务书 A1/A2）：聊天块注入——他指选的段落（一次性、改稿即失效）、
     她上一轮指认的承接、开着的取舍邀请（每个取舍只注入一次）、上轮指认失败的如实说明。 */
  try {
    for (const blk of (require('../companion').draftChatBlocks() || [])) {
      if (blk) session.pushNotice(blk)
    }
  } catch { }
  // 0.80.0 常态语音分诊（主人拍板「不是每一句都回，自己判断需不需要回/能不能回」）：
  // 语音消息先进三层闸——睡着=没听见 / 游戏中=留痕不接 / 本地小模型判 reply|ack|listen。
  // 分诊不通过就安静返回（留痕进 ambient 日），不进云端不进历史；判 reply 才走下面的全量链路。
  // 注意：这必须在 pushNotice 之前——静默轮不该给下一轮留通知尾巴。
  if (isVoice) {
    try {
      const tri = require('../companion/triage')
      const gaming = (() => { try { return require('../fullscreen').isFull() } catch { return false } })()
      let ctxLines = []
      try {
        ctxLines = (session.history || []).slice(-4).map((m) =>
          (String(m.role) === 'user' ? '他' : '你') + '：' + String(m.content || '').slice(0, 60))
      } catch { }
      // 本地小模型判读（0.78.2 evoCheck 同一条 localLlm 通道；不可用=保守回退 reply）
      const judge = async (prompt) => {
        try {
          const r = await require('../companion').chatForWatch({ messages: [{ role: 'user', content: prompt }], temperature: 0.1 })
          return String((r && r.content) || '')
        } catch { return '' }
      }
      const v = await tri.judgeUtterance(t, ctxLines, judge, { gaming })
      if (!turnIsCurrent()) return staleTurn()
      if (v !== 'reply') {
        log('[voice] 分诊 ' + v + '（' + (gaming ? '游戏中' : '常驻') + '）：' + t.slice(0, 40))
        if (v === 'listen' || v === 'ack') tri.noteAmbient(t, v) // 睡着=没听见，连留痕都不做
        if (v === 'ack') { try { require('../petBridge').bcastCmd({ kind: 'softack' }) } catch { } }
        return { ok: true, silent: true }
      }
    } catch { if (!turnIsCurrent()) return staleTurn() } // 仅当前轮可回退到全量回话
  }
  const lifeProj = (() => {
    try { return require('../companion').lifeNarrativeNow(t) } catch { return null }
  })()
  if (!lifeProj || !lifeProj.suppressDeskActivity) {
    // 0.33.0 自我状态感知：主人开口时把「她此刻在干嘛」也告诉她自己——
    // 走动 / 坐卡片 / 被拎着 / 趴窗台……以前这些只是状态机在转，她自己没意识
    try {
      const act = require('../companion/pet').describeActivity()
      if (act) session.pushNotice('（你此刻的状态：' + act + '）')
    } catch { }
    // 0.84.0 阶段 4：身体与注意力一致——她正写着东西/忙着自己的事/在休息时，
    // 话要对得上（不许一边说「我在写手记」一边其实已经停下；也不许把休息说成在忙）。
    try {
      const at = require('../companion').attentionLineNow(t)
      if (at) session.pushNotice('（' + at + '）')
    } catch { }
  }
  /* 0.87.0 主线 C1：这一轮该怎么回。
     以前所有输入都走同一条长回答模板——随口感叹被追问、分享被转成建议清单、
     明确求助被安慰一顿。判定是确定性的（意图词 + 句式 + 长度），不是随机数：
     明确求助即使很短也判 task，情绪表达即使很长也先接内容、不转建议。
     同时它决定这一轮要不要让位（B2）：短回应不占忙碌，她手上的活动继续。 */
  let replyFormInfo = { form: 'talk', why: 'default', brief: false }
  try {
    const rf = require('../companion/replyForm')
    replyFormInfo = rf.classify({ text: t, voice: isVoice })
    const h = rf.hint(replyFormInfo.form)
    if (h) session.pushNotice('（' + h + '）')
    log('[chat] 回应形式: ' + replyFormInfo.form + '（' + replyFormInfo.why + '）')
  } catch { }
  /* 0.87.0 主线 D2 / 0.88.0 R4：他说的是「怎么相处」，就真的改行为——不再只写进记忆。
     只提取明确的祈使（别/少/不要/多 + 提醒/追问/说话），并要求有持续语境；
     纠正（「其实你可以多说一点」）要结合刚存下的那条；引述/假设句不落盘。
     偏好带场景：工作时段说的只在工作时段生效。 */
  try {
    const pref = require('../companion/interactionPref')
    const ws = turnScope.workspace
    const early = typeof prefReceipt !== 'undefined' && prefReceipt && prefReceipt.workspace === ws ? prefReceipt : null
    const storedPrefs = pref.load(ws)
    const got = early ? early.items.map(x => x.item) : pref.extract(t, { items: storedPrefs.items, now: Date.now() })
    const receipts = early ? early.items.map(x => x.receipt || {}) : got.map(it => pref.apply(ws, it, { source: 'chat', now: Date.now() }))
    const failedPrefScopes = new Set()
    const committedPrefs = []
    for (let i = 0; i < got.length; i++) {
      const it = got[i], receipt = receipts[i] || {}
      if (receipt.ok && (receipt.committed || receipt.skipped || receipt.unchanged)) {
        if (receipt.committed) committedPrefs.push(it)
      }
      else {
        failedPrefScopes.add(it.scope)
        log('[chat] 相处偏好未保存: ' + it.label + '（' + (receipt.error || '保存未确认') + '）')
        session.pushNotice('（他本轮明确提出新的相处要求：' + it.label + '；原话「' + it.evidence + '」。' +
          '这次改动尚未可靠保存，本轮按新要求回应，不再拿对应旧要求限制或责怪他；' +
          '但不要说已经长期记住、已经恢复或以后一定生效。如需说明，坦率说这次还没可靠记下。）')
      }
    }
    if (committedPrefs.length) log('[chat] 相处偏好: ' + committedPrefs.map((x) => x.label).join('、'))
    if (!storedPrefs.ok && !got.length) {
      session.pushNotice('（旧相处要求目前无法可靠读取，不能把缺少记录说成没有约定；' +
        '先回应他本轮明确的新要求，不猜撤销对象，也不要声称已长期记下或已取消旧约定。）')
      log('[chat] 相处偏好读取失败: ' + (storedPrefs.error || '读取未确认'))
    }
    /* question 作用面的真实消费者：这一轮不许在结尾再追问。
       （greeting 在 watch 的时间事件闸里，nudge 在 chatter 间隔里，proactive 在小屏自语里） */
    const qGaming = (() => { try { return !!require('../companion/inferBus').singleton.isGamePeriod() } catch { return false } })()
    const qp = failedPrefScopes.has('question') ? { level: 'normal' }
      : pref.allows(ws, 'question', Date.now(), { scene: pref.liveSceneNow({ gaming: qGaming }) })
    if (qp.level === 'less') session.pushNotice('（他说过少追问：这一轮不要在结尾再问一句，也别追同一个话题。）')
    if (qp.level === 'more') session.pushNotice('（他希望多问一点：可以就他刚才说的细节多问一句。）')
    /* 0.89.0 A2：他对她成果的明确评价 → projects.feedback 落账（确定性提取，不猜语气）。
       后续影响（下一个项目选题偏置/回味或退位）由 projects 与 echoHint 承担。 */
    try {
      const cp = require('../companion')
      const pj = typeof cp.projectsNow === 'function' ? cp.projectsNow() : null
      if (pj && typeof pj.feedback === 'function') {
        const titles = []
        try {
          if (typeof pj.recentTitles === 'function') titles.push(...pj.recentTitles(4))
          else {
            const a = pj.active()
            if (a && a.title) titles.push(a.title)
          }
        } catch { }
        const fb = require('../companion/workFeedback').extract(t, titles)
        if (fb) {
          const r = pj.feedback(fb.title, fb.kind, { evidence: t.slice(0, 80), now: Date.now() })
          if (r.ok) log('[chat] 成果反馈: ' + fb.kind + ' 《' + r.title + '》')
        }
      }
    } catch { }
  } catch { }
  // 0.74.0 缝②惦记实时层：她此刻心里正惦记什么（手头的活动/牵挂/说好的约定）——
  // 回话可以自然带出来。之前「惦记」只有事后形态（日记/做梦），聊天的当下她
  // 永远像一台只对输入做反应的机器。
  // 0.88.0 R6：带上他这句原文——话题相关门用它决定手头的项目要不要进这一轮。
  try {
    if (!lifeProj || !lifeProj.suppressDeskActivity) {
      const pre = require('../companion').preoccNow(Date.now(), t)
      if (pre) session.pushNotice(pre)
    }
  } catch { }
  // 0.80.0 ambient 回响：今天他身边说过、她没接的话——注入让她能自然接上
  // （「你刚才在跟谁打电话呀」这种活人感瞬间，素材就来自这里）
  try {
    const amb = require('../companion/triage').recentAmbient(3)
    if (amb) session.pushNotice(amb)
  } catch { }
  if (isVoice) {
    // 0.49.0 语音场景（主人拍板「不是有声音就回应」）：她在旁边听人说话，
    // 不是每句都接。判定权给她自己——只把场面的性质讲清楚。
    // 0.49.3 措辞改「事实式」：21:35 真机实锤她回「传过来的只有文字。声音还没到」
    // —— hear 环境通道的 12 秒窗没扫到刚才那段人声（采样窗错过说话尾音），
    // 她的自我感知=很安静，于是否了「你在听」的定义式话术。能走到这里=麦克风
    // 链路真收进了他的声音，这是铁的事实；文字只是她听清的部分。
    session.pushNotice(
      '（他刚刚在你旁边开口说话了——你的耳朵真实收到了这个声音，下面的文字就是你听清的部分，' +
      '不是他打的字。真人听人说话不是每句都接：' +
      '随口的语气词、自言自语、明显不需要你接的话——只输出 <listen>，别的什么都不要写；' +
      '只需要一点反应的就回一个很短的字（如「嗯」「哦？」）；' +
      '正经问你、叫你、托你做事的，才像平时一样回话。）'
    )
  }
  const lang = langSettings()
  const perm = permSettings()
  const comp = companionCfg()
  // 每次发消息都按当前 provider/模型刷新一次视觉能力（用户可能刚换了模型）
  if (tools && typeof tools.setCuaVision === 'function') tools.setCuaVision(cuaSettings().vision)
  const seq = Date.now()
  const speechScope = { seq, roleId: turnScope.roleId, workspace: turnScope.workspace, generation: turnScope.generation }
  // Read the existing lifecycle projection; a direct reply while away/asleep
  // must not start a contradictory desk-side thinking gesture.
  const canThink = !lifeProj || (lifeProj.stage !== 'away' && lifeProj.subjects?.user !== 'sleeping' && lifeProj.dailyPhase !== 'asleep')
  bcastAll('assistant:delta', { ...speechScope, text: '', reset: true, canThink })
  /* 0.92.0（PC07，任务书 C5）：她自己正在暂离时他来消息——先把真实状态注入（她不在这块
     屏幕前），回应在暂离情境里进行；要不要提前回桌前由她决定（⟦back⟧ 标记）。 */
  let activeResumeId = ''
  try {
    const raBlock = (lifeProj && lifeProj.chatNotice)
      ? lifeProj.chatNotice
      : require('../companion').roleAwayChatBlock()
    if (raBlock && (!lifeProj || lifeProj.stage === 'away')) session.pushNotice(raBlock)
    if (lifeProj && (lifeProj.stage === 'returned' || lifeProj.stage === 'recalled')) {
      activeResumeId = String(lifeProj.resumeId || '')
    }
  } catch { }
  /* 0.86.0 A2：有效请求已确定要回话（语音分诊在上面已经排除了 listen/ack/asleep），
     这一段进入共享生命周期——活动让位、思考动作、聊完续接都由 chatLife 的事件统一做。 */
  if (!turnIsCurrent()) return staleTurn()
  const chatTurn = chatLife.begin('assistant', { brief: !!replyFormInfo.brief })
  let chatResult = 'done'
  try {
    const safeStream = require('../companion/presenceClaims').stream(chunk => {
      if (turnIsCurrent()) bcastAll('assistant:delta', { seq, text: chunk })
    })
    const toolEvent = require('./turnScope').createTurnSink(
      turnScope,
      () => ({ roleId: cfgMod.getConfig().currentRole, generation: roleGeneration }),
      (name) => bcastAll('assistant:tool', { seq, name })
    )
    const r = await session.send(t, {
      focusChannel: isVoice && channel === 'desktop' ? 'voice' : channel,
      onDelta: safeStream.push,
      onTool: toolEvent,
      turnScope,
      turnUserText: t,
      isCurrent: turnIsCurrent,
      confirmFn,
      // 0.45.92 之前这里漏了 allowTerminal —— permSettings 算出来了、registry 也在等它，
      // 唯独没人传。结果「终端命令单独询问」这个开关是死的：关了照样每条命令问一次。
      // 0.45.93 用户明确要求「不需要询问我是否执行」：开关关掉就是一条都不问（原先我加的
      // 「危险命令仍问一次」也算打扰，撤掉了——他要的是不被打断，风险由他自己认）。
      policy: { mode: perm.mode, allowTools: perm.allowTools, grantUntil: perm.grantUntil, allowTerminal: perm.allowTerminal },
      replyLang: lang.reply,
      // 截图要不要发给模型：纯文本模型 / 用户关掉了「允许截屏看桌面」就纯文本跑。
      // 模型本身读不了图时也直接关掉——否则每轮都要先吃一次 400 再降级重跑。
      vision: (comp.visionOn !== false) && cuaSettings().vision,
      images: imgs,
      allowListen:isVoice,outputFilter:require('../companion/presenceClaims').clean
    })
    if (!turnIsCurrent()) {
      chatResult = 'cancelled'
      return staleTurn()
    }
    safeStream.flush()
    if(r.delivery?.status==='failed'){
      chatResult='failed'
      log('[assistant] no deliverable reply turn='+r.turnId+' reason='+r.delivery.reason)
      bcastAll('assistant:delta',{...speechScope,text:'',reset:true})
      bcastAll('assistant:error',{seq,message:'这次没有收到完整回复，请重试。',reason:r.delivery.reason,turnId:r.turnId})
      return {ok:false,error:'这次没有收到完整回复，请重试。',delivery:r.delivery,turnId:r.turnId}
    }
    // 0.92.0（阶段 A / PC01/PC10-b）：暂离意图标记在**一切下游处理前**剥下——
    // 标记不能进乱码重写/翻译/字幕/朗读/历史（peelActMarks 同款纪律）。剥下的
    // 结构化信息（marker/back）随送达回调交给 companion 对账。
    // 0.96.0 Ordinary chat cannot manufacture a return experience. Authoritative user facts are in the prompt.
    const returnSafe = require('../companion/presenceClaims').clean(r.content)
    if (returnSafe !== r.content) {
      r.content = returnSafe
      const last = session.history[session.history.length - 1]
      if (last && last.role === 'assistant') { last.content = returnSafe; delete last.sub; session.saveHistory() }
    }
    let awayPeeled = { bare: r.content, changed: false, marker: null, back: false }
    try {
      awayPeeled = require('../companion/awayIntent').peelMarker(r.content)
      if (awayPeeled.changed) {
        r.content = awayPeeled.bare
        const lastMsg = session.history[session.history.length - 1]
        if (lastMsg && lastMsg.role === 'assistant') {
          lastMsg.content = awayPeeled.bare
          try { session.saveHistory() } catch { }
        }
        log('[assistant] 暂离意图标记已剥（kind=' + (awayPeeled.marker && awayPeeled.marker.kind) + ' back=' + awayPeeled.back + '）')
      }
    } catch { }
    /* 0.93.0（JR 任务书 A2）：她的指认标记 ⟦point:片段ID⟧ 在一切下游处理前剥下
       （标记不进乱码重写/翻译/字幕/朗读/历史——awayIntent 同款纪律）。宿主按
       快照验 ID、取原文、请求滚动与高亮；渲染端回报实际呈现才算「已呈现」
       （假 ID/查看器不在 → 下一轮如实告知，不记已呈现）。 */
    try {
      const dptMod = require('../companion/draftPoint')
      const pp = dptMod.peelPoint(r.content)
      if (pp.changed) {
        r.content = pp.bare
        const lastMsg = session.history[session.history.length - 1]
        if (lastMsg && lastMsg.role === 'assistant') {
          lastMsg.content = pp.bare
          try { session.saveHistory() } catch { }
        }
        const results = require('../companion').draftSubmitPoints(pp.ids)
        log('[assistant] 她的指认已提交（' + results.map((x) => x.fragId + ':' + (x.ok ? '高亮请求中' : x.why)).join(', ') + '）')
      }
    } catch { }
    // 0.45.34 正文内嵌 <pet_act> 接住：模型（deepseek 系）偶尔不发 function call，
    // 把动作写成正文 XML——解析出来真播，从台词/字幕/历史里剥掉，别把标签显示出去
    // 0.52.2 边说边演：keepMarkers 把动作按原位置折成 ⟦act:…⟧ 标记随台词下发，
    // 渲染层朗读流水线念到那段才执行（原先这里立刻全播——话还没开口动作先演完了）。
    // 历史存干净文本（inl.clean），标记只活在本次广播里。
    try {
      const inl = require('../petBridge').extractInlineAct(r.content, { keepMarkers: true })
      if (inl.actions.length) {
        r.content = inl.text
        const lastMsg = session.history[session.history.length - 1]
        if (lastMsg && lastMsg.role === 'assistant') lastMsg.content = inl.clean
        try { session.saveHistory() } catch { }
        log('[assistant] 正文内嵌动作已随台词下发（边说边演）：' + inl.actions.join('/'))
        // 0.71.4 许愿词即时直发：⟦act:⟧ 标记的朗读流水线链路太长（乱码重写折返/分句对齐），
        // 18:41 真机实锤许愿词下发后渲染层整轮没消费——许愿要的是「聊到就演」，不等朗读。
        // 只直发官方驱动词（重复触发只是重采样注视目标，无二次播放突兀），普通词仍走标记。
        try {
          const wishOnly = inl.actions.filter((w) => /^action:drv:/i.test(w))
          if (wishOnly.length) require('../petBridge').invoke('pet_act', { actions: wishOnly.slice(0, 2), chat: true })
        } catch { }
      }
    } catch { }
    // 0.72.3 她自己的回复情绪也配动作：回复里含情绪词（ありがと/嬉しい/驚き…）→ 主进程
    // 直发官方驱动。动作闸 5 分钟/词冷却兜底防刷屏（【…】指示已提取过的词会撞冷却自然跳过）。
    try {
      const _pbM = require('../petBridge')
      let _lowMood2 = null
      try { _lowMood2 = require('../companion').moodNow() } catch { }
      const rm = _pbM.moodActsIn(r.content, { lowMood: _lowMood2 })
      if (rm.length) {
        _pbM.invoke('pet_act', { actions: rm.slice(0, 1), chat: true })
        log('[assistant] 回复情绪反应：' + rm.join('/'))
      }
    } catch { }
    // 0.64.7 省略号硬闸补漏：0.64.6 只接了 companion/chatter/im 三出口，漏了这条
    // [assistant] 主聊天链（20:54 实锤句首「……そう言ってもらえるのは」原样进历史）——
    // 同款剥法；台词、译文 sub、历史 content 三处同步剥（历史存干净文本）。
    try {
      const sp = require('../../shared/speech')
      const stripped = sp.stripEllipsis(r.content)
      if (stripped !== r.content) {
        r.content = stripped
        const lastMsg0 = session.history[session.history.length - 1]
        if (lastMsg0 && lastMsg0.role === 'assistant') {
          lastMsg0.content = sp.stripEllipsis(String(lastMsg0.content || ''))
          if (lastMsg0.sub) lastMsg0.sub = sp.stripEllipsis(String(lastMsg0.sub))
          try { session.saveHistory() } catch { }
        }
      }
    } catch { }
    // 0.49.0 <listen> 协议：语音消息她决定不接话。历史里保留原样（她的选择要留在
    // 镜子里），但广播带 silent 标记，气泡/朗读侧安静跳过；记账也跳（没有回复可记）。
    const silentReply = isVoice && String(r.content || '').trim() === '<listen>'
    if (silentReply) log('[assistant] 语音消息她决定不接话（<listen>）：' + t.slice(0, 30))
    // 0.46.77 回复链乱码守卫（链路×2）：0.46.76 只装了自主收尾链，16:33 实锤回复里
    // 也出「九十（かな）分」这种夹生注音——同一守卫复用到回复。ja 模式检出简体字形/
    // 假名注音括注 → 重写一次（守卫内部失败保留原文）。重写要同步回历史，否则回看
    // 聊天记录还是乱码（对齐上面内嵌动作改历史的做法）。
    if (!silentReply && lang.reply === 'ja' && r.content) {
      try {
        const cc = companionCfg()
        // 0.65.0 乱码重写会洗掉动作标记（11-14 21:01 实锤：下发害羞 → 重写把
        // ⟦act:害羞⟧ 当乱码洗没 → 广播无标记 → 渲染层整段路径 → 动作没演）。
        // 重写输入先剥标记（LLM 别照抄标记），输出后按原顺序折回开头。
        const peeled = require('../petBridge').peelActMarks(r.content)
        const clean = await require('../companion/autonomy').detangleCloseLine(
          peeled.bare,
          { replyLang: 'ja', apiBaseUrl: cc.apiBaseUrl, apiKey: cc.apiKey, apiModel: cc.apiModel },
          log
        )
        if (!turnIsCurrent()) {
          chatResult = 'cancelled'
          return staleTurn()
        }
        if (clean && clean !== peeled.bare) {
          r.content = peeled.rewrap(clean)
          const lastMsg = session.history[session.history.length - 1]
          if (lastMsg && lastMsg.role === 'assistant') {
            lastMsg.content = clean
            try { session.saveHistory() } catch { }
          }
        }
      } catch { }
    }
    // Final host filters/markers can also consume all text. Never publish/save
    // an empty role line or turn a stream fragment into a spoken final reply.
    const outlet=require('../../shared/reply-delivery')
    if(!silentReply&&!outlet.visible(r.content)){
      chatResult='failed'
      session.history=session.history.filter(m=>m.turnId!==r.turnId)
      session.saveHistory()
      bcastAll('assistant:delta',{seq,text:'',reset:true})
      bcastAll('assistant:error',{seq,message:'回复处理后没有可显示的内容，请重试。',reason:'filtered-empty',turnId:r.turnId})
      log('[assistant] final filtered-empty turn='+r.turnId)
      return {ok:false,error:'回复处理后没有可显示的内容，请重试。',turnId:r.turnId}
    }
    // 台词（content，朗读用）与字幕（display，显示用）分流：
    // 回复语言=日语 + 显示字幕=中文 → 说日语、气泡/聊天窗显示中文
    let display = r.content
    const subName = LANG_NAME[lang.sub]
    const willTranslate = !silentReply && subName && r.content && langMismatch && langMismatch(r.content, lang.sub)
    // The body is now final. Only subtitle waiting overlaps speech; model deltas
    // and every whole-body rewrite have already finished.
    const questionReceipt = !silentReply && (channel === 'desktop' || channel === 'voice')
      ? questionReceipts.register({ scope: { ...questionScope(), ...speechScope, turnId: r.turnId }, content: r.content, finalized: r.delivery?.status === 'delivered' && r.delivery?.reason === 'text', senders: questionSenders() }) : null
    const speechCfg = companionCfg()
    // Host-authorized final-text stage: once the complete, filtered response has
    // passed the terminal delivery gate, API TTS may start before subtitle
    // translation finishes. Ordinary model deltas never reach this event. The
    // renderer's plan controller still requires the exact same finalized body
    // on assistant:done, so a later rewrite/scope change cancels the unspoken
    // tail instead of replaying a whole reply.
    const apiSpeechEligible = Array.isArray(r.toolResults) && r.toolResults.length === 0 &&
      speechCfg.ttsMode === 'api' && speechCfg.readReply !== false
    const baseSpeechPlan = apiSpeechEligible
      ? require('../../shared/assistant-speech-plan').freezePlan(r, r.content, speechScope) : null
    const speechPlan = baseSpeechPlan ? Object.freeze({ ...baseSpeechPlan, ...(questionReceipt ? { questionReceipt } : {}) }) : null
    if (speechPlan && turnIsCurrent()) bcastAll('assistant:speech-plan', speechPlan)
    if (willTranslate) {
      let tr = ''
      try { tr = await session.translate(r.content, subName) }
      catch (err) { log('[assistant] 字幕翻译失败，保留完整正文: ' + String(err?.message || err)) }
      if (!turnIsCurrent()) {
        chatResult = 'cancelled'
        return staleTurn()
      }
      if (tr) {
        // 0.64.9 译文剥内嵌标记：翻译模型会照搬 content 里的 ⟦act:害羞⟧（20:54 实锤
        // sub 原样显示标记）——字幕/历史 sub 都要剥，标记只活在朗读流水线里
        display = require('../../shared/reply-delivery').subtitle(r.content,require('../companion/presenceClaims').clean(tr.replace(/⟦act:[^⟧]*⟧/g, '').replace(/\s{2,}/g, ' ').trim()))
        // 历史里也带字幕：回看聊天记录时台词 + 译文都在
        const last = session.history[session.history.length - 1]
        if (last && last.role === 'assistant') {
          last.sub = display
          try { session.saveHistory() } catch {}
        }
      }
    }
    display=outlet.subtitle(r.content,String(display||'').replace(/⟦act:[^⟧]*⟧/g,'').trim())
    bcastAll('assistant:done', { ...speechScope, turnId:r.turnId, content: silentReply ? '' : r.content, display: silentReply ? '' : display, silent: silentReply, ...(questionReceipt ? { questionReceipt } : {}), ...(speechPlan ? { speechPlan } : {}), toolResults: r.toolResults, ms: r.ms })
    // 0.90.0（DC 任务书 B/DC02）→ 0.92.0 v2（PC01/PC03）：回复已送达 → 提交暂离意图。
    // 「意图和回复一起交付」：结构化标记（已在出口剥下）优先，中日双语 NL 兜底；
    // seq = 本轮 assistant:done 的轮次身份，companion 侧按它对账（重复/迟到轮拒绝）。
    if (!silentReply && r.content) {
      if (r.delivery?.status === 'delivered' && r.delivery.reason === 'text' && turnIsCurrent()) {
        session.conversationFocus?.delivered(r.turnId, Date.now())
      }
      try {
        require('../companion').noteAssistantReply(r.content, {
          display,
          seq,
          lang: lang.reply,
          marker: awayPeeled.marker,
          back: awayPeeled.back,
          consumedResumeId: activeResumeId
        })
      } catch { }
    }
    // 长期记忆：每轮完整回复后本地提取 + 攒轮次（每 4 轮 LLM 整理，对齐参考 memory_framework）
    // 0.49.0 静默轮（<listen>）没有回复可记，记账三件全跳
    if (!silentReply) {
      memoryExtract(turnScope.roleId, t, r.content, r.sourceUserAt)
      // 第 1 期 风格 few-shot：真实对话对入池（环形 200 条，注入时取最近几条）
      try { require('../companion').noteExchange(t, r.content) } catch { }
      // 0.46.75 回复记账（对齐 companion 链 inner.noteReply）：11-08 实锤他连发两条消息，
      // 第二条回复把第一条的开头内容原样又讲了一遍——回复链的镜子里从来没有她自己的
      // 回复，因为只有 companion 链记了账。不记账 → recentVoices 照不到 → 复读无人拦。
      try { require('../companion/inner').noteReply(r.content) } catch { }
    }
    log('[assistant] 回复语言=' + (lang.reply || 'auto') + ' 字幕=' + lang.sub + (display !== r.content ? '（已翻译）' : '') + ' ms=' + r.ms)
    return { ok: true, ...r, display }
  } catch (err) {
    if (!turnIsCurrent()) {
      chatResult = 'cancelled'
      return staleTurn()
    }
    chatResult = (err && err.name === 'AbortError') ? 'cancelled' : 'failed'
    log('[assistant] send 失败:', err.message)
    bcastAll('assistant:error', { seq, message: err.message })
    return { ok: false, error: err.message }
  } finally {
    /* 0.86.0 A2：只有当前轮的 end 能释放忙碌；失败/取消也一定走到这里，
       不会把「她在写东西」永久卡在让位状态。 */
    try { chatLife.end(chatTurn, chatResult) } catch { }
  }
}

/** 切换激活角色（持久化 + 预热会话）——IPC 与托盘共用 */
function switchRole (id) {
  const role = roles.get(id)
  if (!role) return { ok: false, error: '角色不存在' }
  cancelDefer('角色切换')
  roleGeneration++
  const cfg = cfgMod.getConfig()
  cfg.currentRole = id
  cfgMod.saveConfig()
  /* 0.88.1 R8-4：换角色先把注意力快照清掉。旧角色的「正在说/正在写」如果不作废，
     新角色一开口，动作出口会按上一个角色的状态裁决（该拦的拦、该放的没放）。 */
  try { require('../companion').attentionReset() } catch { }
  /* 0.88.1 收尾返工：在途聊天轮次一并作废。否则旧角色那轮的迟到 end 仍算合法回调——
     它会把活动「续接」回新角色身上（chatLife.reset 后迟到 end 一律 no-turn，
     生命周期对「角色切换」的契约本来就是这条，宿主此前没接）。 */
  try { chatLife.reset('role-switch') } catch { }
  /* 0.90.0（DC 任务书 B/DC04）：旧角色的暂离状态一并收尾——roleAway 按角色隔离，
     切角色后旧状态不得被新角色的回调误用（end 带身份+token 双校验，迟到回调进不来）。 */
  try { require('../companion').onRoleSwitched() } catch { }
  /* 0.94.0：旧角色的触摸合并窗口一并清掉——在途的「摸头 ×3」不该算到新角色头上。 */
  try {
    if (touchTimer) { clearTimeout(touchTimer); touchTimer = null }
    touchBuf.length = 0
    touchSeen.clear()
  } catch { }
  try { getSession(id) } catch {} // 预热会话
  log('[assistant] 切换角色 → ' + id)
  return { ok: true, currentRole: id }
}

function registerIpc () {
  ipcMain.handle('assistant:send', handleSend)
  ipcMain.handle('assistant:reply-delivery', (event, receipt) => questionReceipts.acknowledge(event, receipt))
  ipcMain.handle('assistant:state', () => {
    const cfg = cfgMod.getConfig()
    return {
      provider: cfgMod.describeProvider(cfg.provider),
      currentRole: cfg.currentRole,
      roles: roles.list().map(({ id, name, persona, builtin }) => ({
        id, name, builtin, persona: String(persona || '').slice(0, 80)
      })),
      memoryTopK: cfg.memoryTopK,
      languageGuard: cfg.languageGuard
    }
  })
  ipcMain.handle('assistant:switch-role', (_e, id) => switchRole(id))
  /** 0.18.0 第一批：上下文圆环 —— 当前会话估算 token / 厂商上限 / 折叠阈值 */
  ipcMain.handle('assistant:context', () => {
    try {
      const { session } = getSession()
      const vi = session.vendorInfo ? session.vendorInfo() : { ctx: 0 }
      const tokens = session.estTokens ? session.estTokens() : 0
      const limit = vi && vi.ctx ? vi.ctx : 0
      const threshold = limit ? Math.round(limit * 0.85) : 0
      return {
        tokens,
        limit,
        threshold,
        ratio: limit ? Math.min(1, tokens / limit) : 0,
        folded: Math.max(0, (session.history || []).filter((m) => m && m.internal).length)
      }
    } catch (err) { return { tokens: 0, limit: 0, threshold: 0, ratio: 0, folded: 0, error: String(err && err.message) } }
  })
  ipcMain.handle('assistant:save-role', (_e, def) => {
    try { return { ok: true, role: roles.save(def) } } catch (err) { return { ok: false, error: err.message } }
  })
  /**
   * 角色同步（形象/声音侧 → 对话侧）：只覆盖 id/name/persona/worldInfo，
   * 其余字段（params/tools/builtin）沿用磁盘上已有角色，避免把用户配置抹掉。
   * 这样「角色管理」里改的人设就是聊天时真正生效的人格，不再是两套角色。
   */
  ipcMain.handle('assistant:sync-role', (_e, def) => {
    try {
      const old = roles.get(def && def.id) || {}
      const merged = { ...old, id: def.id, name: def.name != null ? def.name : old.name, persona: def.persona != null ? def.persona : old.persona }
      if (Array.isArray(def.worldInfo)) merged.worldInfo = def.worldInfo
      // 0.18.0 第二批：角色卡上的系统提示词（追加 / 替换人设）
      if (def.systemPrompt !== undefined) merged.systemPrompt = String(def.systemPrompt || '').slice(0, 20000)
      if (def.systemReplace !== undefined) merged.systemReplace = !!def.systemReplace
      const saved = roles.save(merged)
      // 人格或提示词真的变了才重建会话缓存（避免在生成中白白丢掉上下文）
      if (old.persona !== saved.persona || old.name !== saved.name ||
        String(old.systemPrompt || '') !== String(saved.systemPrompt || '') ||
        !!old.systemReplace !== !!saved.systemReplace) sessions.delete(saved.id)
      return { ok: true, role: saved }
    } catch (err) { return { ok: false, error: err.message } }
  })
  ipcMain.handle('assistant:delete-role', (_e, id) => {
    try {
      roles.remove(id)
      sessions.delete(id)
      if (cfgMod.getConfig().currentRole === id) {
        const cfg = cfgMod.getConfig()
        cfg.currentRole = 'assistant'
        cfgMod.saveConfig()
      }
      return { ok: true }
    } catch (err) { return { ok: false, error: err.message } }
  })
  ipcMain.handle('assistant:history', () => {
    try {
      const { session } = getSession()
      // 只回给界面「能读的对话」：
      //  - tool 角色是发给模型的工具结果（JSON 字符串），界面上渲染出来是乱码般的文本
      //  - 带 toolCalls 的 assistant 消息 content 为空，渲染出来是空白气泡
      // 两者以前都被当成 AI 消息渲染 → 历史看起来像「没记录 / 记坏了」。
      return session.history
        .filter((m) => (m.role === 'user' || m.role === 'assistant') && !m.internal && String(m.content || '').trim())
        .map(({ role, content, sub, at }) => ({ role, content, sub: sub || '', at }))
    } catch (err) { return { error: err.message } }
  })
  ipcMain.handle('assistant:clear-history', () => {
    const { session } = getSession()
    try {
      session.clearHistory()
    } finally {
      // clearHistory invalidates in-flight work even if saving the empty log
      // fails. Unwind the existing composers now, never from a late response.
      questionReceipts.invalidate()
      bcastAll('assistant:done', { historyCleared: true, silent: true, content: '', display: '' })
    }
    return { ok: true }
  })
  ipcMain.handle('assistant:memory-list', (_e, roleId) => memory.list(roleId || cfgMod.getConfig().currentRole))
  ipcMain.handle('assistant:memory-add', (_e, roleId, text) => {
    try { return { ok: true, fact: memory.add(roleId || cfgMod.getConfig().currentRole, text) } } catch (err) { return { ok: false, error: err.message } }
  })
  ipcMain.handle('assistant:memory-remove', (_e, roleId, factId) => ({ ok: memory.remove(roleId || cfgMod.getConfig().currentRole, factId) }))
  ipcMain.handle('assistant:memory-clear', (_e, roleId) => { memory.clear(roleId || cfgMod.getConfig().currentRole); return { ok: true } })

  /* ---------------- 0.93.0（JR 任务书）：共享指向与共同选择的 IPC ----------------
   * 「指给她看」显式入口（面板按钮）：展示当前项目草稿 + 短时指选态；
   * 取舍按钮决策（显式按钮为确定入口）；面板查询当前取舍。 */
  ipcMain.handle('assistant:point-entry', () => {
    try { return require('../companion').draftPointEntry() } catch (err) { return { ok: false, why: err.message } }
  })
  ipcMain.handle('assistant:choice-resolve', (_e, o) => {
    try { return require('../companion').draftResolve(o || {}) } catch (err) { return { ok: false, why: err.message } }
  })
  ipcMain.handle('assistant:choice-now', () => {
    try { return { ok: true, choice: require('../companion').draftChoiceNow() } } catch (err) { return { ok: false, error: err.message } }
  })
  ipcMain.handle('assistant:choice-presented', (_e, receipt) => {
    try { return require('../companion').draftChoicePresented(receipt || {}) } catch (err) { return { ok: false, why: err.message } }
  })

  /* ---------------- S4：记忆工作区（PARTNER.md + Git 历史/回滚，按角色分目录） ---------------- */
  ipcMain.handle('assistant:partner-get', () => {
    try {
      const cur = cfgMod.getConfig().currentRole
      const role = roles.get(cur)
      return {
        ok: true,
        content: partner.readDoc(cur),
        dir: partner.workspaceDir(cur),
        git: partner.gitAvailable(),
        files: partner.listPartnerFiles(cur),
        history: partner.history(60, cur),
        roleName: role && role.name,
        roleEdited: !!(role && role.builtinOverride)
      }
    } catch (err) { return { ok: false, error: err.message } }
  })
  ipcMain.handle('assistant:partner-save', (_e, text) => {
    try {
      const r = partner.writeDoc(text, { message: '你编辑了 PARTNER.md', scope: cfgMod.getConfig().currentRole })
      return { ok: true, commit: r.hash ? r.hash.slice(0, 7) : null }
    } catch (err) { return { ok: false, error: err.message } }
  })
  ipcMain.handle('assistant:partner-show', (_e, hash) => {
    try { return { ok: true, content: partner.showAt(hash, cfgMod.getConfig().currentRole) } } catch (err) { return { ok: false, error: err.message } }
  })
  ipcMain.handle('assistant:partner-revert', (_e, hash) => {
    try {
      const r = partner.revertTo(hash, cfgMod.getConfig().currentRole)
      return { ok: true, content: r.content, commit: r.hash ? r.hash.slice(0, 7) : null }
    } catch (err) { return { ok: false, error: err.message } }
  })
  ipcMain.handle('assistant:provider-get', () => cfgMod.describeProvider())
  ipcMain.handle('assistant:provider-set', (_e, patch) => providerSet(patch || {}))
  // 0.18.0 第二批：系统提示词预览——把「此刻真正发给模型的那一大段」原样给界面看，
  // 让用户能确认自己的追加提示词生效了、记忆注入长什么样（只读，不落盘）。
  ipcMain.handle('assistant:preview-system', (_e, roleId) => {
    try {
      const { session, id } = getSession(roleId)
      return { ok: true, role: id, system: session.buildSystem('') }
    } catch (err) { return { ok: false, error: err.message } }
  })
  // 0.18.0 第二批：联网搜索配置（web_search 后端）。key 与地址只落本地 config.json，不上传。
  ipcMain.handle('assistant:web-get', () => {
    try {
      const w = (cfgMod.getConfig().web) || {}
      return { ok: true, web: { provider: w.provider || 'duckduckgo', searxngUrl: w.searxngUrl || '', tavilyKey: w.tavilyKey ? '***' + String(w.tavilyKey).slice(-4) : '', maxResults: w.maxResults || 5 } }
    } catch (err) { return { ok: false, error: err.message } }
  })
  ipcMain.handle('assistant:web-set', (_e, patch) => {
    try {
      const cfg = cfgMod.getConfig()
      const cur = cfg.web || {}
      const p = patch && typeof patch === 'object' ? patch : {}
      const next = { ...cur }
      if (['duckduckgo', 'bing', 'searxng', 'tavily'].includes(p.provider)) next.provider = p.provider
      if (typeof p.searxngUrl === 'string') next.searxngUrl = p.searxngUrl.trim().slice(0, 500)
      // 脱敏回传（***abcd）不覆盖真 key
      if (typeof p.tavilyKey === 'string' && !/^\*\*\*/.test(p.tavilyKey)) next.tavilyKey = p.tavilyKey.trim().slice(0, 200)
      if (p.maxResults !== undefined) next.maxResults = Math.min(Math.max(Number(p.maxResults) || 5, 1), 10)
      cfg.web = next
      cfgMod.saveConfig()
      log('[assistant] 联网搜索配置已更新 provider=' + next.provider)
      return { ok: true }
    } catch (err) { return { ok: false, error: err.message } }
  })
  // S7：厂商预设表（渲染层设置页下拉用，选中即回填 baseUrl/模型/取 Key 地址）
  ipcMain.handle('assistant:vendors', () => (vendorMod ? vendorMod.VENDORS : []))
  // 1.5/1.9：思考力度档位下发 + 用量/成本汇总（单价取当前厂商估算）
  ipcMain.handle('assistant:provider-extras', async () => {
    const p = cfgMod.getConfig().provider || {}
    const v = vendorMod ? vendorMod.vendorByBaseUrl(p.baseUrl) : null
    // 1.3：当前 provider 是 ChatGPT 账号接入时，把登录状态一并带给设置页
    let chatgpt = null
    if (p.type === 'chatgpt') {
      try { chatgpt = await require('./chatgptAuth').status() } catch {}
    }
    return {
      reasoningEffort: p.reasoningEffort || 'none',
      effortModels: vendorMod && v ? vendorMod.effortModelsOf(v.id) : [],
      vision: vendorMod && v ? v.vision.includes(String(p.model || '').trim()) : null,
      chatgpt
    }
  })
  let usageMod = null
  ipcMain.handle('assistant:usage', async (_e, opts) => {
    try {
      if (!usageMod) usageMod = await import(IMP(CORE_ROOT + 'core/usage.js'))
      const p = cfgMod.getConfig().provider || {}
      const v = vendorMod ? vendorMod.vendorByBaseUrl(p.baseUrl) : null
      const price = vendorMod && v ? vendorMod.priceOf(v.id) : null
      // 0.25.0 用量页：按「每个模型各自的单价」算钱，换过厂商/模型的历史花费才不会算错
      let modelPrices = null
      if (vendorMod && Array.isArray(vendorMod.VENDORS)) {
        modelPrices = {}
        for (const ven of vendorMod.VENDORS) {
          const pr = vendorMod.priceOf(ven.id)
          if (!pr) continue
          for (const m of (ven.models || [])) modelPrices[m] = pr
        }
      }
      const o = opts && typeof opts === 'object' ? opts : {}
      const report = usageMod.usageReport({
        from: o.from,
        to: o.to,
        granularity: o.granularity,
        groupBy: o.groupBy,
        price,
        modelPrices,
        currency: o.currency || 'CNY',
        rate: Number(o.rate) > 0 ? Number(o.rate) : 7.2
      })
      return { ok: true, ...usageMod.usageSummary({ days: 7, price }), model: p.model, report }
    } catch (e) { return { ok: false, error: e.message } }
  })
  // 7.8：开机自启（登录时启动；用户级，不写注册表 Run 之外的东西）
  ipcMain.handle('assistant:autostart-get', () => ({ enabled: app.getLoginItemSettings().openAtLogin }))
  ipcMain.handle('assistant:autostart-set', (_e, on) => {
    app.setLoginItemSettings({ openAtLogin: !!on, path: process.execPath })
    return { enabled: app.getLoginItemSettings().openAtLogin }
  })

  /* ---------------- S6：电脑操作开关 / 风险告知（规格 4.6） ---------------- */
  ipcMain.handle('assistant:cua-state', () => {
    const s = cuaSettings()
    const perm = permSettings()
    let engine = false
    try { engine = require('../cua').isRunning() } catch {}
    return { ...s, permMode: perm.mode, engine }
  })
  ipcMain.handle('assistant:cua-set', (_e, patch) => {
    const p = patch || {}
    try {
      if (p.acks || p.enabled !== undefined) {
        const r = setCuaEnabled(p.enabled === undefined ? cuaSettings().enabled : !!p.enabled, p.acks)
        if (!r.ok) return r
      }
      if (p.permMode) {
        const mode = PERM_MODES.includes(String(p.permMode)) ? String(p.permMode) : 'ask-once'
        const store = require('../store')
        store.patchGlobal({ companion: { ...companionCfg(), permMode: mode } })
      }
      return { ok: true, ...cuaSettings(), permMode: permSettings().mode }
    } catch (err) { return { ok: false, error: err.message } }
  })
  // 排障：跑一次引擎自检（截图 + 窗口枚举 + 空闲），把结果给界面看
  ipcMain.handle('assistant:cua-selftest', async () => {
    try {
      const cua = require('../cua')
      const idle = await cua.invoke('idle', {})
      const wins = await cua.invoke('windows', {})
      return { ok: true, engine: cua.isRunning(), idleMs: idle && idle.idleMs, windows: wins && wins.count }
    } catch (err) {
      return { ok: false, error: err.message }
    }
  })
  ipcMain.handle('assistant:import-creds', () => {
    try {
      const store = require('../store')
      const comp = (store.get().global || {}).companion || {}
      if (!comp.apiKey) return { ok: false, error: 'companion 配置里没有可导入的 API Key' }
      return providerSet({ apiKey: comp.apiKey, baseUrl: comp.apiBaseUrl, model: comp.apiModel })
    } catch (err) { return { ok: false, error: err.message } }
  })
}

/**
 * 工具 open_computer_panel：把聊天窗带到前台并自动展开「电脑」面板。
 * 开关本身必须用户手点（三条风险确认是安全设计，不能由模型代劳），
 * 但「找入口」这一步不该把用户卡死 —— 模型可以带路。
 */
async function openCuaPanel () {
  try {
    const w = createWindow()
    if (!w) return { ok: false, error: '聊天窗打不开' }
    // 窗口刚创建时页面还没加载，晚一点再发；已就绪时这条 send 也会正常到达
    setTimeout(() => {
      try { if (w && !w.isDestroyed()) w.webContents.send('assistant:open-cua-panel') } catch {}
    }, 500)
    return { ok: true, note: '聊天窗已带到前台并展开「电脑」面板，等用户勾选三条风险后打开开关' }
  } catch (e) {
    return { ok: false, error: e.message }
  }
}

/** 助手聊天窗（新交互入口，区别于 legacy companion 窗） */
function createWindow () {
  if (assistantWin && !assistantWin.isDestroyed()) {
    if (!assistantWin.isVisible()) assistantWin.show()
    assistantWin.focus()
    return assistantWin
  }
  assistantWin = new BrowserWindow({
    width: 520, height: 740,
    minWidth: 420, minHeight: 560,
    frame: false,
    backgroundColor: '#14161d',
    resizable: true,
    show: false,
    title: 'Partner.execute(me);',
    webPreferences: {
      preload: path.join(__dirname, '../../preload/assistant.js'),
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false
    }
  })
  assistantWin.loadFile(path.join(__dirname, '../../renderer/assistant/index.html'))
  assistantWin.once('ready-to-show', () => assistantWin.show())
  assistantWin.on('closed', () => { assistantWin = null })
  return assistantWin
}

/** 托盘角色子菜单数据（未就绪返回空，托盘只显示基础项） */
function trayRoles () {
  if (!ready) return []
  try {
    const cfg = cfgMod.getConfig()
    return roles.list().map((r) => ({ id: r.id, name: r.name, current: r.id === cfg.currentRole }))
  } catch { return [] }
}

/**
 * S8：给「刷B站值班轮」一个独立 provider（跟聊天同一套厂商配置，但会话完全隔离 ——
 * 值班那一轮跑在另一个「人」身上，不该往聊天气泡里冒话）。
 * core 未就绪 / 未配 key 时返回 null，duty 侧自己兜住。
 */
function getProvider () {
  try {
    if (!ready || !modelsMod || !cfgMod) return null
    const p = cfgMod.getConfig().provider
    if (!p || !p.apiKey) return null
    return modelsMod.createProvider(p)
  } catch { return null }
}

/**
 * S11：IM 接入上下文 —— 群聊/私聊大脑用的人设材料。
 * 不传 roleId 用当前桌面角色（「同一个她」），传了就用指定角色（群聊独立人设）。
 * PARTNER.md 每次现读：桌面端改完记忆，群里下一句话就生效。
 */
function getContext (roleId) {
  if (!ready || !roles) return null
  const cfg = cfgMod.getConfig()
  const id = roleId || cfg.currentRole
  const role = roles.get(id)
  if (!role) return null
  let partnerDoc = ''
  // 记忆跟角色卡走：读该角色自己的记忆工作区（群聊多角色各自独立）
  try {
    partnerDoc = partner.readDoc(id) || ''
    if (!partnerDoc) {
      // 该角色还没有自己的记忆工作区 → 惰性初始化（旧 JSON 事实也按角色各自迁；
      // 旧全局目录只允许迁给当前桌面角色，防止被群聊角色误吞）
      let legacy = []
      try { legacy = memory.list(id) } catch {}
      partner.ensureWorkspace({ roleName: role.name, legacyFacts: legacy, scope: id, migrateDir: id === cfg.currentRole })
      partnerDoc = partner.readDoc(id) || ''
    }
  } catch { }
  return {
    currentRole: cfg.currentRole,
    roleName: role.name,
    persona: role.persona || '',
    partnerDoc: memory.projectText(id,String(partnerDoc)),
    projectMemory: text => memory.projectText(id,text)
  }
}

function listRoles () {
  if (!ready || !roles) return []
  try { return roles.list().map((r) => ({ id: r.id, name: r.name })) } catch { return [] }
}

/* ---- S10 World 扩展的三条桥（core ESM 里的工具表 / 会话提示词注入） ---- */
let sessRef = null
// 0.34.0：陪看白板（字幕 → 提示词）。companion 注册得比 init 早，所以先存着，init 时补挂。
let pendingLive = null
// 0.46.28：生活线回调同款 pending（companion 注册早于核心 init 时先存，init 后补挂）
let pendingLife = null

/** 0.34.0 陪看白板：每轮现取一段「你正在看的字幕」，空串不注入；commit 在一轮答完后推进游标 */
function setLiveContext (fn, commitFn) {
  pendingLive = [fn, commitFn]
  try { if (sessRef && sessRef.setLiveContext) sessRef.setLiveContext(fn, commitFn) } catch { }
}

/** 0.46.28 她的生活线/作息/仪式感：companion 注册「每轮现算」回调（作息/目标/天数都会变） */
function setLifeBlocks (fn) {
  pendingLife = fn
  try { if (sessRef && sessRef.setLifeBlocks) sessRef.setLifeBlocks(fn) } catch { }
}

function registerTool (def) {
  if (!tools || typeof tools.register !== 'function') throw new Error('助手核心还没就绪')
  tools.register(def)
}

function unregisterTool (name) {
  if (!tools || typeof tools.unregister !== 'function') return false
  return tools.unregister(name)
}

function setWorldPrompts (fn) {
  try { if (sessRef && sessRef.setWorldPrompts) sessRef.setWorldPrompts(fn) } catch { }
}

/** 0.45.27 追加式世界段：QQ 场合说明等用这个，不跟 world 扩展抢 setWorldPrompts 的单槽 */
function addWorldPrompts (fn) {
  try { if (sessRef && sessRef.addWorldPrompts) sessRef.addWorldPrompts(fn) } catch { }
}

/* ---- 0.18.0 M8：长期记忆账本桥（对齐参考 memory_framework，记忆从聊天自动产生） ---- */

/** 用户资料（自设：称呼/自画像/关系定位/互动偏好/需要避开）→ 会话提示词整段注入 */
function setUserProfile (text) {
  try { if (sessRef && sessRef.setUserProfileText) sessRef.setUserProfileText(text) } catch { }
}

/** 外部发言（屏幕陪伴主动搭话 / 时间观念 / 闹钟）写入当前会话历史并广播 —— 总聊天框能看到她说的话
 *  display 是字幕（subLang 翻译结果），聊天窗显示字幕、history 保留台词 + sub
 *  external:true 让桌宠 overlay 跳过气泡与朗读——那些已经由 pet_say 播过了，
 *  再走一遍 assistant:done 会变成同一句话朗读两次（双声道）。 */
function pushExternalReply (text, display) {
  // 0.64.7 省略号硬闸补漏：气泡/搭话链入账口同款剥法（台词与字幕都剥）
  let t = String(text || '').trim()
  let d = String(display || '').trim()
  try {
    const sp = require('../../shared/speech')
    const t2 = sp.stripEllipsis(t)
    const d2 = d ? sp.stripEllipsis(d) : d
    if (t2 !== t || d2 !== d) { t = t2; d = d2 }
  } catch { }
  if (!t || !ready) return { ok: false }
  try {
    const { session } = getSession()
    session.history.push({ role: 'assistant', content: t, ...(d ? { sub: d } : {}), at: Date.now(), via: 'proactive' })
    try { session.saveHistory() } catch { }
    bcastAll('assistant:done', { seq: Date.now(), content: d || t, display: d, raw: t, toolResults: [], external: true })
    return { ok: true }
  } catch (err) { return { ok: false, error: err && err.message } }
}

/** 0.45.26 全出口入账：任何通道她说的话/发生的往来都能写进当前会话历史——
 *  桌宠气泡对话、碎碎念旁白、自主活动收尾汇报、QQ 私聊……一个不漏。
 *  via 标记来源（qq/pet/chatter/autonomy/proactive），条目 external:true；assistant 台词可带 sub 字幕。
 *  主人的要求（10-30）：所有功能中涉及到的行为聊天都必须进记忆。
 *  0.45.27 场合可见：qq/pet 通道的条目带（QQ）/（气泡）前缀——上下文组装只发 role/content，
 *  via 字段模型看不到；不带前缀她就不知道那几条消息是 QQ 上发生的（真机实锤 22:28「QQ の中身は見えない」）。
 *  0.45.98 改成「标注只在请求里加」：以前把（QQ）写进 content，模型照抄进回复，
 *  QQ 对面直接看到「（QQ）好，六点…」。现在 content 只存台词本身，via 保留在字段里，
 *  session.messages() 组装上下文时再给 user 侧补 [QQ]/[桌面] 标注（见那边的注释）。 */
function ledgerNote ({ via, user, assistant: aText, self, sub }) {
  try {
    if (!ready) return { ok: false }
    const { session } = getSession()
    const at = Date.now()
    const v = String(via || 'ext')
    if (user) session.history.push({ role: 'user', content: String(user), at, external: true, via: v })
    if (aText) session.history.push({ role: 'assistant', content: String(aText), ...(sub ? { sub: String(sub) } : {}), at: at + 1, external: true, via: v })
    if (self) session.history.push({ role: 'assistant', content: String(self), at: at + 2, external: true, via: v }) // self 自带说明（如 reach 的「我用 QQ 发消息找他」），不加 tag
    try { session.saveHistory() } catch { }
    return { ok: true }
  } catch (err) { return { ok: false, error: err && err.message } }
}

/** 0.45.25 QQ 与本体同一本账：qqNote 现在是 ledgerNote 的 qq 通道别名 */
function qqNote (o) { return ledgerNote(Object.assign({ via: 'qq' }, o)) }

/** 0.64.2 自语入账延迟修复的第二半：译文回来后给刚入账的那条补 sub。
 *  入账现在「先写原文、译文后补」——找最后一条同 via 且无 sub 的同文 assistant 条目打补丁。
 *  找不到（已被裁剪/重复调用）就静默放弃，不影响任何主流程。 */
function ledgerPatchSub ({ via, assistant: aText, sub }) {
  try {
    if (!ready || !aText || !sub || String(sub) === String(aText)) return { ok: false }
    const { session } = getSession()
    const hist = session.history || []
    for (let i = hist.length - 1; i >= 0; i--) {
      const m = hist[i]
      if (m && m.role === 'assistant' && m.via === String(via || 'chatter') &&
          m.content === String(aText)) {
        if (m.sub) return { ok: false } // 已有译文（重复竞速），不覆盖
        m.sub = String(sub)
        try { session.saveHistory() } catch { }
        return { ok: true }
      }
    }
    return { ok: false }
  } catch (err) { return { ok: false, error: err && err.message } }
}

/** 本体（assistant 会话）最近 n 条纯文本往来，给 QQ 侧当上下文（剥掉工具链/图片消息） */
function historyTail (n) {
  try {
    const { session } = getSession()
    return (session.history || [])
      .filter((m) => m && !m.internal && (m.role === 'user' || m.role === 'assistant') &&
        typeof m.content === 'string' && m.content.trim())
      .slice(-(Number(n) || 16))
      .map((m) => ({ role: m.role, content: String(m.content).slice(0, 300) }))
  } catch { return [] }
}

/** 聊天完成钩子：本地提取事实 + 攒轮次；每 4 个用户轮次由 LLM 整理成最近/长期记忆 */
function memoryObserveUser(roleId,text,source='user:qq') {
  if(!ready||!memory)return null
  const id=roleId||cfgMod.getConfig().currentRole
  const result=memory.observeUser(id,text,{source})
  require('../companion/memory').observeUser(id,text,{source})
  return result
}
function memoryExtract (roleId, userText, assistantText, sourceUserAt) {
  try {
    const bus = require('../companion/inferBus').singleton
    if (!ready || !memory) return []
    const id = roleId || cfgMod.getConfig().currentRole
    const added = memory.extractTurn(id, userText, assistantText, Date.now(), sourceUserAt)
    const prov = getProvider()
    if (prov && typeof prov.chat === 'function') {
      // Local extraction/recall is in-memory and safe during a game. Only the
      // optional consolidation request is subject to the local-model gate.
      memory.maybeConsolidate(id, {
        complete: async (messages) => {
          const p = getProvider()
          if (bus.isGameActiveNow() && isLocalModelEndpoint(p?.baseUrl || p?.url)) return ''
          const r = await bus.guard(signal => prov.chat({ messages, signal, background: true }), {local: isLocalModelEndpoint(prov.baseUrl || prov.url)})
          return r && r.content
        }
      }).catch(() => { })
    }
    return added
  } catch { return [] }
}

function memoryFacts (roleId) {
  try { return ready && memory ? memory.list(roleId || cfgMod.getConfig().currentRole) : [] } catch { return [] }
}

/** 手动写入一条（旧角色卡记忆迁移 / 设置页添加用；核心账本自动去重） */
function memoryAddFact (roleId, text, opts) {
  try {
    if (!ready || !memory) return null
    return memory.add(roleId || cfgMod.getConfig().currentRole, text, opts || {})
  } catch { return null }
}

function memoryRemoveFact (roleId, factId) {
  try { return ready && memory ? memory.remove(roleId || cfgMod.getConfig().currentRole, factId) : false } catch { return false }
}

function memoryRemoveBySeq (roleId, seq) {
  try { return ready && memory ? memory.removeBySeq(roleId || cfgMod.getConfig().currentRole, seq) : false } catch { return false }
}

/** IM 注入用：相关长期记忆 + 最近记忆，拼成一段可直接进 system 的文本 */
function memoryRecallText (roleId, query, k = 5) {
  try {
    if (!ready || !memory) return ''
    const id = roleId || cfgMod.getConfig().currentRole
    const recent = memory.recent(id, 2)
    // 复用只读的分级回忆，转发上下文不产生新经历。
    const hits = memory.recallForPrompt(id, query || '', k)
    const lines = []
    for (const r of recent) lines.push('- ' + r.text)
    for (const f of hits) lines.push('- ' + f.shown)
    return lines.length ? '【你记得的事（自然带入，别背出来）】\n' + lines.join('\n') : ''
  } catch { return '' }
}

/** 0.22.0 每日衰减落盘（桌宠定时器调） */
function memoryDecaySweep (roleId) {
  try {
    if (!memory) return 0
    const id = roleId || cfgMod.getConfig().currentRole
    return memory.decaySweep(id) || 0
  } catch { return 0 }
}

/** 角色工作区路径（自我层 self/ 建在它下面；partner 还没就绪时按同样规则自己拼）。
 *  0.95.0：提到顶层——触摸事实层（noteTouch）也要按角色工作区落盘，裸调 exports
 *  属性会 ReferenceError（audit 实锤）。 */
function workspaceDirFor (roleId) {
  const id = String(roleId || '')
  if (!id) return ''
  try { if (partner) return partner.workspaceDir(id) } catch { }
  try {
    const safe = id.replace(/[^\w.-]/g, '_') || 'default'
    return path.join(dataRoot || app.getPath('userData'), 'assistant', 'workspaces', safe)
  } catch { return '' }
}

module.exports = { init, setAssistantWin, getSession, switchRole, createWindow, openCuaPanel, trayRoles, noteTouch, normTouch, noteSelfAct, isReady: () => ready, getProvider, getContext, listRoles, registerTool, unregisterTool, setWorldPrompts, addWorldPrompts, setLiveContext, setLifeBlocks, setUserProfile, pushExternalReply, qqNote, ledgerNote, ledgerPatchSub, historyTail, memoryObserveUser, memoryExtract, memoryAddFact, memoryFacts, memoryRemoveFact, memoryRemoveBySeq, memoryRecallText, memoryDecaySweep,
  /** 0.24.0 随身服务用：编程式发一条消息（等价 assistant:send，走同一条管线，桌面端能看到全过程） */
  send: (text, images, opts = {}) => handleSend(null, text, images, false, opts.channel || 'desktop'),
  workspaceDirFor,
  /**
   * 0.24.0 电脑画像：印象 / 判断写进工作区后提交（记忆仓库历史只增不减）。
   * 提交失败不影响对话，只是这一段不进版本历史。
   */
  commitWorkspace: (message) => {
    try {
      if (!partner) return false
      const cur = cfgMod.getConfig().currentRole
      partner.commitAll(message || '更新电脑画像', undefined, cur)
      return true
    } catch { return false }
  },
  /**
   * 0.24.0 画像→长期记忆：把「关于他」的事实写进 PARTNER.md 的「长期事实」。
   * 做梦审查批准后由 companion 调（她不直接碰记忆仓库），写完自动提交。
   * 返回 false 表示没写（没就绪/内容为空/已经记过/写文件异常），调用方记日志即可。
   */
  rememberFact: (text, roleId) => {
    if (!partner) return false
    let factGuard = null
    try { factGuard = require('../factGuard') } catch { }
    return createRememberFactWriter({
      partner,
      factGuard,
      currentRole: () => cfgMod.getConfig().currentRole,
      log
    })(text, roleId)
  } }
