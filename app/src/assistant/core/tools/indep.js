/**
 * 0.98.0 独立输入七工具（规格 4.19）
 *
 * 与 CUA 十二工具互补：CUA 走 SendInput 真实光标（一次只能动一个地方，
 * 主人的键鼠会被占用）；本组走 **UIA / 窗口消息**，按目标 hwnd 定向投递，
 * 不动主人的真实光标、不抢键盘焦点。核心只声明 schema + risk，
 * 执行交给宿主注入的 bridge（src/main/indepInput/index.js → PowerShell sidecar）。
 *
 * 坐标约定：全部是**屏幕物理像素坐标**（indep_windows 返回的 rect 同一坐标系），
 * 不是截图缩放坐标——CUA 的截图映射在这里不适用。
 *
 * risk 分级：
 *   low    indep_windows / indep_status —— 只读
 *   medium 其余 —— 会真的操作别的窗口，按「电脑操作权限」同档确认
 */
import { register } from './registry.js'

let bridge = null

/** 宿主注入：fn(name, args) → Promise<result> */
export function setIndepBridge (fn) { bridge = typeof fn === 'function' ? fn : null }
export function hasIndep () { return !!bridge }

async function call (name, args) {
  if (!bridge) throw new Error('独立输入暂时不可用（宿主未接线）')
  return await bridge(name, args)
}

const HWND = {
  hwnd: { type: 'number', description: '目标窗口句柄：必须先用 indep_windows 拿到，不给 hwnd 会被拒绝' }
}

register({
  name: 'indep_windows',
  description: '列出当前打开着的窗口（标题 / hwnd / 进程 / 位置矩形 / 是否前台）。这是独立输入的入口：想「不打扰主人操作某个窗口」时先调它拿 hwnd。',
  parameters: {
    type: 'object',
    properties: { includeMinimized: { type: 'string', description: '"true" 连最小化窗口一起列' } },
    required: []
  },
  risk: 'low',
  exec: async ({ includeMinimized }) => call('indep_windows', { includeMinimized })
})

register({
  name: 'indep_click',
  description: '【独立输入】向指定窗口发一次点击（UIA / 窗口消息）：不移动主人的真实鼠标、不抢焦点，主人同时在打字也不受影响。x/y 是屏幕物理像素坐标（indep_windows 的 rect 同一坐标系），必须在目标窗口范围内。',
  parameters: {
    type: 'object',
    properties: {
      ...HWND,
      x: { type: 'number', description: '屏幕坐标 x（目标窗口内）' },
      y: { type: 'number', description: '屏幕坐标 y（目标窗口内）' },
      button: { type: 'string', description: 'left / right / middle，默认 left' },
      count: { type: 'number', description: '1 或 2（双击），默认 1' }
    },
    required: ['hwnd', 'x', 'y']
  },
  risk: 'medium',
  exec: async (a) => call('indep_click', a)
})

register({
  name: 'indep_type',
  description: '【独立输入】向指定窗口的输入框写入文本（WM_SETTEXT / UIA Value / WM_CHAR）：不聚焦窗口、不动主人的键盘。配合 indep_click 先点中目标输入框效果最好。',
  parameters: {
    type: 'object',
    properties: {
      ...HWND,
      text: { type: 'string', description: '要写入的文本' },
      replace: { type: 'string', description: '"true" 覆盖原有内容；默认追加' }
    },
    required: ['hwnd', 'text']
  },
  risk: 'medium',
  exec: async (a) => call('indep_type', a)
})

register({
  name: 'indep_key',
  description: '【独立输入】向指定窗口投递组合键（ctrl+s / enter / esc / ctrl+f 等，用 + 连接）：不切前台、不抢焦点。适合对后台窗口做快捷键操作。',
  parameters: {
    type: 'object',
    properties: { ...HWND, keys: { type: 'string', description: '组合键，例如 ctrl+s、enter' } },
    required: ['hwnd', 'keys']
  },
  risk: 'medium',
  exec: async (a) => call('indep_key', a)
})

register({
  name: 'indep_scroll',
  description: '【独立输入】向指定窗口发滚轮消息：不动主人的滚轮。delta 一格 120，负数向上滚。',
  parameters: {
    type: 'object',
    properties: {
      ...HWND,
      delta: { type: 'number', description: '滚动量，一格 120，负=向上，默认 -120' },
      x: { type: 'number', description: '可选：滚动位置 x（屏幕坐标）' },
      y: { type: 'number', description: '可选：滚动位置 y（屏幕坐标）' }
    },
    required: ['hwnd']
  },
  risk: 'medium',
  exec: async (a) => call('indep_scroll', a)
})

register({
  name: 'indep_move',
  description: '把「Ryza 的小光标」移到屏幕某处给主人看（真实鼠标不动）。操作前后用她指一下目标，主人就知道她在动哪个窗口。',
  parameters: {
    type: 'object',
    properties: {
      x: { type: 'number', description: '屏幕坐标 x' },
      y: { type: 'number', description: '屏幕坐标 y' }
    },
    required: ['x', 'y']
  },
  risk: 'medium',
  exec: async ({ x, y }) => call('indep_move', { x, y })
})

register({
  name: 'indep_status',
  description: '看独立输入通道的状态：sidecar 是否就绪、是否被主人暂停（Ctrl+Alt+Q）、AI 光标当前状态。被暂停时后续动作会拒绝执行，要如实告诉主人。',
  parameters: { type: 'object', properties: {}, required: [] },
  risk: 'low',
  exec: async () => call('indep_status', {})
})

/* ---------------- 提示词 ---------------- */
const INDEP_PROMPT = '【独立输入——她自己的手，不打扰主人】除真实光标那套工具外，你还有 indep_* 七工具：\n' +
  '- 原理：按目标窗口 hwnd 定向投递 UIA / 窗口消息，**不动主人的真实鼠标、不抢键盘焦点**；主人同时在用电脑也不冲突；\n' +
  '- 流程：先 indep_windows 拿 hwnd → indep_click 点目标位置（屏幕物理像素坐标）→ indep_type 写文本 / indep_key 发快捷键 / indep_scroll 滚动；\n' +
  '- 什么时候用：主人正忙着自己的事（在打字/开会/玩游戏），但又要你顺手在另一个窗口做事（回个消息、点个按钮、导出个文件）——这正是独立输入的用武之地；不要用真实光标那套去抢；\n' +
  '- indep_move 会把你的小光标指过去给主人看，操作前指一下更贴心；\n' +
  '- 返回 paused:true 说明主人按了 Ctrl+Alt+Q 暂停你，必须停下等主人说继续；\n' +
  '- 部分程序（游戏、部分 Chromium 输入框）会忽略窗口消息导致收不到，此时如实说明并建议等主人空闲时改用真实光标工具。'

export function indepPrompt () { return INDEP_PROMPT }
