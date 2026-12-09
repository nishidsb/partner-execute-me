'use strict'
/**
 * NapCat 自动守护（0.45.21）——「她自己连 QQ，不用主人伺候」的最后一块
 *
 * ── 背景 ────────────────────────────────────────────────────────
 * reach.js 让她能主动在 QQ 上找主人，im.js 是 OneBot 客户端，连本机
 * ws://127.0.0.1:3001。但 OneBot 只是个协议，中间需要一个「协议端」
 * （NapCat）真正挂着 QQ 号收发消息。之前协议端要主人手动开——断了就断
 * 了，她永远够不着 QQ。本模块让她自己把桥拉起来。
 *
 * ── 行为 ────────────────────────────────────────────────────────
 * im 连接失败时调 ensureSpawned()：
 *   1. 3001 端口已通 → 有人挂着（可能是主人手动开的），不碰
 *   2. 配置了 napcatCmd 且 napcatAutoStart → 以 detached 方式拉起
 *      NapCatWinBootMain.exe（带 quick 登录号参数，登录过一次就免扫码）
 *   3. 自己记录 pid，进程还活着就不重复拉；应用退出不杀它（detached），
 *      下次开机她照常自己拉（若已死）
 *
 * 一次性准备（主人的部分，只做一次）：
 *   ① 跑一次 napcat.bat 扫码登录 ② NapCat WebUI 里开正向 WS 端口 3001
 *   ③ 之后 quick 登录参数 = QQ 号，全部交给守护
 */

const net = require('node:net')
const { spawn } = require('node:child_process')
const fs = require('node:fs')
const path = require('node:path')
const { randomUUID } = require('node:crypto')

const STATE_FILE = () => {
  try { return path.join(require('electron').app.getPath('userData'), 'napcat-guard.json') } catch { return '' }
}

/** pid 活着但端口不通超过这么久 → 认为是僵尸（QQ 重登换了进程），允许重拉 */
const STALE_MS = 10 * 60 * 1000
/** 0.54.4 stale 重拉封顶：11-11 实锤 NapCat 自己起不来（没登录/WS 没开）时，
 * 每 10 分钟 spawn-stale 一次 = 一晚上 40+ 个 QQ 控制台窗口。连续重拉超过
 * MAX_STALE_RETRIES 次端口仍不通 → 判「协议端自己起不来」，进入 STALE_COOLDOWN
 * 冷却（期间不再拉，等主人看一眼 NapCat 窗口）；端口恢复或冷却到期自动重开一轮。 */
const MAX_STALE_RETRIES = 3
const STALE_COOLDOWN_MS = 2 * 60 * 60 * 1000

function portOpen (host, port, timeoutMs) {
  return new Promise((resolve) => {
    const s = net.connect({ host, port })
    const done = (ok) => { try { s.destroy() } catch { } resolve(!!ok) }
    s.setTimeout(Number(timeoutMs) || 1500)
    s.once('connect', () => done(true))
    s.once('timeout', () => done(false))
    s.once('error', () => done(false))
  })
}

/** 从 ws://127.0.0.1:3001/x 解析 host/port（非本机地址不守护——remote 的桥不该由我们拉） */
function parseLocalWs (wsUrl) {
  try {
    const u = new URL(String(wsUrl || ''))
    if (u.protocol !== 'ws:' && u.protocol !== 'wss:') return null
    const host = u.hostname
    if (!['127.0.0.1', 'localhost', '::1'].includes(host)) return null
    const port = Number(u.port) || (u.protocol === 'wss:' ? 443 : 80)
    return { host, port }
  } catch { return null }
}

function readState () {
  const file = STATE_FILE()
  if (!file) return { pid: 0, readError: 'state-path-unavailable' }
  let text
  try { text = fs.readFileSync(file, 'utf8') } catch (error) {
    return error && error.code === 'ENOENT' ? { pid: 0 } : { pid: 0, readError: String(error && error.code || 'read-failed') }
  }
  let state
  try { state = JSON.parse(text) } catch { return { pid: 0, readError: 'json-invalid' } }
  if (!state || !Number.isInteger(state.pid) || state.pid < 0 ||
      !['at', 'staleRetries', 'cooldownUntil'].every(key => state[key] === undefined ||
        (Number.isFinite(state[key]) && state[key] >= 0))) return { pid: 0, readError: 'state-invalid' }
  return state
}
function writeState (st) {
  const file = STATE_FILE()
  if (!file) return false
  const temp = file + '.' + process.pid + '.' + randomUUID() + '.tmp'
  try {
    fs.writeFileSync(temp, JSON.stringify(st), { encoding: 'utf8', flag: 'wx' })
    fs.renameSync(temp, file)
    return true
  } catch { return false } finally {
    try { fs.unlinkSync(temp) } catch { }
  }
}
function pidAlive (pid) {
  const p = Number(pid) || 0
  if (!p) return false
  try { process.kill(p, 0); return true } catch { return false }
}

/** 0.97.6 弹窗修复：spawn 用的 windowsHide 只管到 bootmain 本身；bootmain 注入的
 * QQ 带 --enable-logging，会自己开一个标题为「QQ.exe 全路径」的控制台窗口——
 * 11-23 主人实锤每次重拉都弹黑框。spawn 成功后按标题把这类控制台藏掉
 * （EnumWindows+ShowWindow(SW_HIDE)，只动标题=napcat 目录下 exe 全路径的窗口，
 * QQ 登录 GUI/主界面窗口标题不含 exe 路径，不受影响）。 */
function consoleTitlesOf (napcatCmd) {
  const cmd = String(napcatCmd || '').trim()
  if (!cmd) return []
  const dir = path.dirname(cmd)
  return [path.join(dir, 'QQ.exe'), path.join(dir, 'NapCatWinBootMain.exe')]
}

function buildConsoleHidePs (titles) {
  const lit = (s) => "'" + String(s).replace(/'/g, "''") + "'"
  return [
    "Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; using System.Text;",
    'public class NapHide {',
    'public delegate bool EnumProc(IntPtr h, IntPtr p);',
    '[DllImport(\"user32.dll\")] public static extern bool EnumWindows(EnumProc cb, IntPtr p);',
    '[DllImport(\"user32.dll\")] public static extern int GetWindowText(IntPtr h, StringBuilder s, int n);',
    '[DllImport(\"user32.dll\")] public static extern bool ShowWindow(IntPtr h, int cmd);',
    '[DllImport(\"user32.dll\")] public static extern bool IsWindowVisible(IntPtr h);',
    "}'",
    '$pat = @(' + titles.map(lit).join(',') + ')',
    '$script:hits = 0',
    '$cb = [NapHide+EnumProc]{ param($h,$p)',
    '  if ([NapHide]::IsWindowVisible($h)) {',
    '    $sb = New-Object System.Text.StringBuilder 512',
    '    [void][NapHide]::GetWindowText($h,$sb,512)',
    '    $t = $sb.ToString()',
    '    foreach ($p in $pat) { if ($t -clike ("*" + $p + "*")) { [void][NapHide]::ShowWindow($h,0); $script:hits++ } }',
    '  }',
    '  return $true',
    '}',
    '[void][NapHide]::EnumWindows($cb,[IntPtr]::Zero)',
    'Write-Output ("hidden=" + $script:hits)'
  ].join('\n')
}

function hideSpawnedConsoles (napcatCmd, log) {
  const titles = consoleTitlesOf(napcatCmd)
  if (!titles.length) return
  const { execFile } = require('node:child_process')
  const ps = buildConsoleHidePs(titles)
  // QQ 由 bootmain 异步拉起，控制台出现有先后：多兜几轮（3s/8s/20s）
  for (const delay of [3000, 8000, 20000]) {
    const t = setTimeout(() => {
      try {
        execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps],
          { windowsHide: true, timeout: 15000, stdio: 'ignore' }, () => { })
      } catch { /* 藏窗口失败不影响守护 */ }
    }, delay)
    try { t.unref() } catch { }
  }
  if (log) log('[napcat] 已排定控制台窗口隐藏（3s/8s/20s 三轮，标题=' + titles[0] + '）')
}

/** 0.54.6 清场：拉新实例前先杀掉所有旧的（bootmain + NapCat 注入的 QQ）。
 * 11-12 实锤：spawn-stale 时代旧实例从不清理——一晚上叠了 4 个 bootmain + 11 个 QQ。
 * 判别法照抄官方 napcat.kill.qq.bat：NapCat 注入的 QQ 带 --enable-logging 命令行参数，
 * 主人自己开的 QQ 没有这个参数，绝不误杀。 */
function killStaleInstances () {
  const { execSync } = require('node:child_process')
  let killed = 0
  try {
    execSync('taskkill /F /IM NapCatWinBootMain.exe', { windowsHide: true, timeout: 8000, stdio: 'ignore' })
    killed++
  } catch { /* 本来就没有就不算 */ }
  try {
    // 0.54.7 这台 Win11 已经移除 wmic.exe——旧 wmic 查询每次都静默失败（清场只杀了 bootmain），
    // QQ 实例照旧堆积。改用 PowerShell Get-CimInstance，判别法不变：只杀带 --enable-logging 的
    const out = execSync(
      "powershell -NoProfile -Command \"Get-CimInstance Win32_Process | Where-Object { $_.Name -eq 'QQ.exe' -and $_.CommandLine -like '*--enable-logging*' } | Select-Object -ExpandProperty ProcessId\"",
      { windowsHide: true, timeout: 15000 }
    ).toString()
    for (const line of out.split(/\r?\n/)) {
      const p = line.trim()
      if (/^\d+$/.test(p)) {
        try { execSync('taskkill /F /PID ' + p + ' /T', { windowsHide: true, timeout: 8000, stdio: 'ignore' }); killed++ } catch { }
      }
    }
  } catch { /* PS 查询失败就跳过（bootmain 已杀，QQ 留给下一轮） */ }
  return killed
}

/**
 * 单步判定（纯逻辑，供测试）：该不该拉起
 * @returns {'skip-port-open'|'skip-no-cmd'|'skip-autostart-off'|'skip-alive'|'skip-not-local'|'skip-cooldown'|'stale-capped'|'spawn'|'spawn-stale'}
 *
 * 0.45.72 `spawn-stale`：进程活着 ≠ 服务活着。
 * 11-01 实测：NapCat 引导器 pid 一直活着，但它注入的 QQ 在凌晨 4:55 重登换了进程，
 * 3001 端口直接 ECONNREFUSED；而状态文件里 pid 还在 → 以前永远 skip-alive，
 * 于是「她说了要去 QQ 找他」这件事物理上根本发不出去。现在按上次拉起时间兜底：
 * 活着但超过 10 分钟还端口不通，就再拉一次。
 *
 * 0.54.4 `skip-cooldown` / `stale-capped`：spawn-stale 不许无限连发——
 * 连续 MAX_STALE_RETRIES 次重拉后端口仍不通（NapCat 没登录/WS 没开这类「重拉治不了」的病），
 * 返回 stale-capped 让 ensureSpawned 写入冷却期；冷却期内一律 skip-cooldown。
 */
function decide ({ wsUrl, napcatCmd, napcatAutoStart, portReachable, state, now }) {
  const local = parseLocalWs(wsUrl)
  if (!local) return 'skip-not-local'
  if (portReachable) return 'skip-port-open'
  if (!napcatCmd) return 'skip-no-cmd'
  if (napcatAutoStart === false) return 'skip-autostart-off'
  const st = state || {}
  const t = (Number(now) || Date.now())
  if ((Number(st.cooldownUntil) || 0) > t) return 'skip-cooldown'
  const at = Number(st.at) || 0
  const alive = pidAlive(st.pid)
  const stale = at > 0 && t - at > STALE_MS
  if (alive && !stale) return 'skip-alive'
  if (alive && stale) {
    return ((Number(st.staleRetries) || 0) >= MAX_STALE_RETRIES) ? 'stale-capped' : 'spawn-stale'
  }
  return 'spawn'
}

function create ({ getCfg, getRoleId = () => '', log = () => { } }) {
  let spawning = false
  let knownState = null, stateUnconfirmed = false
  const saveState = state => {
    knownState = state
    const saved = writeState(state)
    if (!saved && !stateUnconfirmed) log('[napcat] 守护状态保存未确认，保留当前进程记录，不重复拉起')
    stateUnconfirmed = !saved
    return saved
  }
  return {
    /** im 连接失败时调用：需要就拉起 NapCat（幂等，不会重复 spawn） */
    async ensureSpawned () {
      const c = getCfg() || {}
      const cfgKey = JSON.stringify([c.wsUrl, c.napcatCmd, c.napcatArgs, c.napcatAutoStart])
      const local = parseLocalWs(c.wsUrl)
      const portReachable = local ? await portOpen(local.host, local.port, 1200) : false
      const current = getCfg() || {}
      if (cfgKey !== JSON.stringify([current.wsUrl, current.napcatCmd, current.napcatArgs, current.napcatAutoStart])) {
        return { ok: false, why: 'config-changed' }
      }
      let state = readState()
      if (stateUnconfirmed && knownState && pidAlive(knownState.pid)) {
        // Retry only the state bytes for the process we already launched.
        // Neither the external action nor its selfLedger event is replayed.
        state = knownState
        saveState(state)
      }
      if (state.readError) {
        log('[napcat] 守护状态不可读，暂不拉起：' + state.readError)
        return { ok: false, why: 'state-unreadable' }
      }
      // 0.54.4 端口通了 = 协议端活了：清掉 stale 计数和冷却，重开正常巡检
      if (portReachable && (state.staleRetries || state.cooldownUntil)) {
        saveState({ pid: state.pid, at: state.at })
      }
      const verdict = decide({
        wsUrl: c.wsUrl, napcatCmd: c.napcatCmd, napcatAutoStart: c.napcatAutoStart,
        portReachable, state
      })
      if (verdict !== 'spawn' && verdict !== 'spawn-stale' && verdict !== 'stale-capped') {
        return { ok: false, why: verdict }
      }
      if (verdict === 'spawn-stale') {
        log('[napcat] 进程活着但 3001 不通超过 10 分钟（QQ 大概重登过），重新拉起协议端')
      }
      if (verdict === 'spawn' || verdict === 'spawn-stale') {
        // 0.54.6 重拉计数只在下面的 spawn 落笔时写一次（旧写法先写 +1 再被 spawn 用旧值
        // 覆盖回去，staleRetries 永远 0，封顶冷却永远到不了——11-12 下午无限重拉实锤）；
        // 顺手清场：旧实例不杀会一直叠（一晚上 4 bootmain + 11 QQ 实锤）
        const cleaned = killStaleInstances()
        if (cleaned) log('[napcat] 清场：清掉 ' + cleaned + ' 个旧实例（bootmain/带 logging 标记的 QQ）再拉新的，不叠罗汉')
      }
      if (verdict === 'stale-capped') {
        // 只在第一次进入冷却时写状态+出日志（幂等：冷却期内每次巡检都会走到这，
        // cooldownUntil 已在将来，decide 会在上面就 skip-cooldown 拦掉，到不了这）
        log('[napcat] 连续 ' + MAX_STALE_RETRIES + ' 次重拉 3001 仍不通——协议端多半没登录或没开正向 WS，' +
          Math.round(STALE_COOLDOWN_MS / 60000) + ' 分钟内不再重拉（主人检查 NapCat 窗口/扫码后我会自动恢复）')
        saveState({ pid: state.pid, at: state.at, staleRetries: 0, cooldownUntil: Date.now() + STALE_COOLDOWN_MS })
        return { ok: false, why: 'stale-capped' }
      }
      if (spawning) return { ok: false, why: 'skip-spawning' }
      spawning = true
      try {
        const args = String(c.napcatArgs || '').split(' ').filter(Boolean)
        const child = spawn(c.napcatCmd, args, {
          cwd: path.dirname(c.napcatCmd),
          detached: true,
          stdio: 'ignore',
          windowsHide: true
        })
        child.unref()
        // 0.54.6 spawn-stale 计数 +1 在这里一次写对（重拉路径累加，全新路径清零）
        saveState({
          pid: child.pid, at: Date.now(),
          staleRetries: verdict === 'spawn-stale' ? (Number(state.staleRetries) || 0) + 1 : 0,
          cooldownUntil: 0
        })
        log('[napcat] 已拉起协议端 pid=' + child.pid + '（首次需在 NapCat 里扫码登录并开 3001 正向 WS）')
        hideSpawnedConsoles(c.napcatCmd, log)
        // 0.98.1 入她自己的账：系统代做的重拉不再静默，她聊起来能当自己的经历讲
        try {
          let roleId=''
          try { roleId=String(getRoleId()||'') } catch {}
          const receipt = require('../companion/selfLedger').recordResult(
            verdict === 'spawn-stale' ? '我发现 QQ 后台掉线了，把它重新拉起来了' : '我把 QQ 的协议端（后台）启动好了',
            { roleId }
          )
          if (!receipt.persisted) log('[napcat] 亲手经历保存未确认：' + (receipt.errorCode || receipt.reason || receipt.mode))
        } catch (error) { log('[napcat] 亲手经历保存未确认：' + (error && error.message)) }
        return { ok: true, pid: child.pid }
      } catch (err) {
        log('[napcat] 拉起失败: ' + (err && err.message))
        return { ok: false, why: 'spawn-error', err: err && err.message }
      } finally {
        spawning = false
      }
    },
    status () {
      const c = getCfg() || {}
      const st = readState()
      return { cmd: c.napcatCmd || '', autoStart: c.napcatAutoStart !== false, pidAlive: pidAlive(st.pid), pid: st.pid || 0 }
    }
  }
}

module.exports = { decide, parseLocalWs, portOpen, pidAlive, killStaleInstances, create, readState, writeState, consoleTitlesOf, buildConsoleHidePs }
