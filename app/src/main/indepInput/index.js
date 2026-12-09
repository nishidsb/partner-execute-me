/**
 * 0.98.0 独立输入（Ryza 自己的光标通道）
 *
 * 设计参考：dsh-independent-input v0.2.0（github.com/dongcaodeliyu/dsh-independent-input，MIT）。
 * 与现有 CUA（SendInput 真实光标）互补：本模块走 **UIA / 窗口消息**，按目标 hwnd 定向投递，
 * 不动主人的真实光标、不抢键盘焦点——主人打字/用鼠标时 Ryza 也能同时在别的窗口操作。
 *
 * 形态：PowerShell 5.1 STA sidecar（resources/indep-input/sidecar.ps1，内含 C# Add-Type 编译
 * 约 2-5 秒，懒启动后常驻）。通信 = stdin/stdout 每行一条 JSON，与 inputSourceWorker 的
 * JSON 行协议先例同构。sidecar 自带：
 *   - AI 光标覆盖层（15 状态自动切换、点击穿透、不抢焦点；主人 Ctrl+Alt+Q 可全局暂停）
 *   - 低级键鼠钩子：检测到主人真实输入时自动让位
 *   - physical 物理通道硬禁用（physical-mouse-forbidden）
 *
 * 门禁：工具可见性走 registry gate（companionCfg().indepEnabled，默认关），
 * 见 assistant/index.js 的接线段。
 */

const { spawn } = require('child_process')
const path = require('path')
const { unpackedPath } = require('../util')

const SIDECAR = unpackedPath(path.join(__dirname, '..', 'resources', 'indep-input', 'sidecar.ps1'))
const RESOURCES_DIR = unpackedPath(path.join(__dirname, '..', 'resources', 'indep-input'))

/** 工具名 → sidecar cmd 映射（tools/indep.js 只声明 schema，这里负责换协议） */
const CMD_MAP = {
  indep_windows: 'windows',
  indep_click: 'click',
  indep_type: 'type',
  indep_key: 'key',
  indep_scroll: 'scroll',
  indep_move: 'move',
  indep_status: 'status'
}

/** 需要 hwnd 的动作（独立输入的硬前提：不给 hwnd 一律拒绝） */
const NEEDS_HWND = new Set(['indep_click', 'indep_type', 'indep_key', 'indep_scroll'])

/**
 * 纯校验（供测试）：把工具调用整理成 sidecar 请求负载。
 * 返回 { cmd, payload }；不合法直接 throw，错误信息面向模型可读。
 */
function validateAction (name, args) {
  const cmd = CMD_MAP[name]
  if (!cmd) throw new Error(`未知独立输入动作：${name}`)
  const a = args || {}
  const need = NEEDS_HWND.has(name)
  const hwnd = Number(a.hwnd)
  if (need) {
    if (!Number.isFinite(hwnd) || hwnd <= 0) {
      throw new Error('必须先调 indep_windows 拿到目标窗口的 hwnd 再操作——不给 hwnd 会点到主人正在用的窗口')
    }
  } else if (a.hwnd !== undefined && !(Number.isFinite(hwnd) && hwnd > 0)) {
    throw new Error('hwnd 非法（应为 indep_windows 返回的正整数）')
  }
  const payload = {}
  if (need || a.hwnd !== undefined) payload.hwnd = Math.round(hwnd)
  if (cmd === 'click' || cmd === 'move') {
    const x = Number(a.x); const y = Number(a.y)
    if (!Number.isFinite(x) || !Number.isFinite(y)) throw new Error(`${cmd} 需要屏幕坐标 x/y（indep_windows 返回的 rect 同一坐标系）`)
    payload.x = Math.round(x)
    payload.y = Math.round(y)
  }
  if (cmd === 'click') {
    if (a.button !== undefined) payload.button = String(a.button)
    if (a.count !== undefined) payload.count = Math.max(1, Math.min(2, Math.round(Number(a.count) || 1)))
  }
  if (cmd === 'type') {
    const text = String(a.text == null ? '' : a.text)
    if (!text) throw new Error('type 的 text 不能为空')
    payload.text = text
    if (a.replace !== undefined) payload.replace = a.replace === true || a.replace === 'true'
  }
  if (cmd === 'key') {
    const keys = String(a.keys == null ? '' : a.keys).trim()
    if (!keys) throw new Error('key 需要组合键，例如 ctrl+s / enter')
    payload.keys = keys
  }
  if (cmd === 'scroll') {
    payload.delta = Math.round(Number(a.delta == null ? -120 : a.delta)) // 一格 120，负=向上
    if (a.x !== undefined && a.y !== undefined) {
      const x = Number(a.x); const y = Number(a.y)
      if (Number.isFinite(x) && Number.isFinite(y)) { payload.x = Math.round(x); payload.y = Math.round(y) }
    }
  }
  return { cmd, payload }
}

class IndepEngine {
  constructor () {
    this.proc = null
    this.ready = false
    this.starting = null
    this.seq = 0
    this.pending = new Map()
    this.buf = ''
    this.stderrTail = ''
    this.stopping = false
    this.lastErrorAt = 0
  }

  async ensure () {
    if (this.ready && this.proc && this.proc.exitCode === null) return
    if (this.stopping) throw new Error('独立输入正在关闭')
    if (this.starting) return this.starting
    this.starting = this.start().finally(() => { this.starting = null })
    return this.starting
  }

  start () {
    this.stopping = false
    this.killProc()
    this.ready = false
    this.buf = ''
    this.stderrTail = ''
    const ps = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    const proc = spawn(ps, [
      '-NoLogo', '-NoProfile', '-NonInteractive', '-STA',
      '-ExecutionPolicy', 'Bypass', '-File', SIDECAR
    ], {
      windowsHide: true, // 0.98.0：和 napcat-guard 同款纪律，绝不让 sidecar 弹黑框
      cwd: RESOURCES_DIR, // sidecar 用 $PSScriptRoot\assets\cursors 找光标素材，cwd 只是兜底
      stdio: ['pipe', 'pipe', 'pipe']
    })
    this.proc = proc
    proc.stdout.setEncoding('utf8')
    proc.stdout.on('data', (chunk) => this.onData(chunk))
    proc.stderr.setEncoding('utf8')
    proc.stderr.on('data', (chunk) => { this.stderrTail = (this.stderrTail + chunk).slice(-8000) })
    proc.on('error', (err) => this.failAll(new Error(`独立输入 sidecar 启动失败：${err.message}`)))
    proc.on('exit', (code, signal) => {
      this.ready = false
      this.proc = null
      const detail = this.stderrTail ? `\n${this.stderrTail.slice(-1200)}` : ''
      this.failAll(new Error(`独立输入 sidecar 退出（code=${code} signal=${signal}）${detail}`))
    })
    return new Promise((resolve, reject) => {
      const t0 = Date.now()
      const tick = () => {
        if (this.ready) return resolve()
        if (!this.proc || this.proc.exitCode !== null) {
          return reject(new Error(`独立输入 sidecar 没起来：${(this.stderrTail || '进程已退出').slice(-600)}`))
        }
        if (Date.now() - t0 > 40000) {
          this.killProc()
          return reject(new Error('独立输入 sidecar 启动超时（C# 编译 40s 未完成）'))
        }
        setTimeout(tick, 80)
      }
      tick()
    })
  }

  onData (chunk) {
    this.buf += chunk
    let idx
    while ((idx = this.buf.indexOf('\n')) >= 0) {
      const line = this.buf.slice(0, idx).trim()
      this.buf = this.buf.slice(idx + 1)
      if (!line) continue
      let msg
      try { msg = JSON.parse(line) } catch { continue } // 非 JSON 行（意外输出）直接丢
      if (msg.event === 'ready') { this.ready = true; continue }
      const p = this.pending.get(msg.id)
      if (!p) continue
      this.pending.delete(msg.id)
      clearTimeout(p.timer)
      if (msg.ok) p.resolve(msg.result)
      else p.reject(new Error(String(msg.error || '独立输入 sidecar 返回错误')))
    }
  }

  failAll (err) {
    this.lastErrorAt = Date.now()
    for (const [, p] of this.pending) { clearTimeout(p.timer); p.reject(err) }
    this.pending.clear()
  }

  async request (cmd, payload = {}, timeoutMs = 30000) {
    await this.ensure()
    const id = ++this.seq
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`独立输入超时：${cmd}`))
      }, timeoutMs)
      this.pending.set(id, { resolve, reject, timer })
      try {
        this.proc.stdin.write(JSON.stringify({ id, cmd, ...payload }) + '\n')
      } catch (err) {
        this.pending.delete(id)
        clearTimeout(timer)
        reject(err)
      }
    })
  }

  killProc () {
    const proc = this.proc
    this.proc = null
    this.ready = false
    if (!proc) return
    try { proc.stdin.end() } catch { }
    try { proc.kill() } catch { }
  }

  stop () {
    if (this.stopping) return
    this.stopping = true
    const proc = this.proc
    this.proc = null
    this.ready = false
    if (!proc) return
    try { proc.stdin.write(JSON.stringify({ id: ++this.seq, cmd: 'shutdown' }) + '\n') } catch { }
    const t = setTimeout(() => { try { proc.kill() } catch { } }, 800)
    if (t.unref) t.unref()
  }
}

const engine = new IndepEngine()

/** 给宿主桥的统一入口：tools/indep.js 的 exec 全部走到这 */
async function invoke (name, args) {
  const { cmd, payload } = validateAction(name, args)
  const r = await engine.request(cmd, payload, cmd === 'windows' ? 20000 : 30000)
  // 给模型一句固定提醒：这套通道从不碰主人的键鼠
  if (r && typeof r === 'object' && !r.note && (cmd === 'click' || cmd === 'type' || cmd === 'key' || cmd === 'scroll')) {
    r.note = '已通过窗口消息定向投递，主人的真实光标与焦点不受影响'
  }
  return r
}

function stop () { engine.stop() }

module.exports = { invoke, stop, validateAction, CMD_MAP, NEEDS_HWND, _engine: engine }
