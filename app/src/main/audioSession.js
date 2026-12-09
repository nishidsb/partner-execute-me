'use strict'
/**
 * 音频会话探测（0.55.0）：此刻是不是有程序在**放声音**。
 *
 * 为什么需要它（主人 18:54「还有东西是没有做的吗」→ 都做吧）：
 * 0.54.10/11 的「屏幕在用」只有两条证据——①前台全屏 ②听感（麦克风/系统回环）有持续声。
 * 两条都有洞：
 *   ① 窗口化看视频/直播 → 不是全屏，第一条不认；
 *   ② 戴耳机 或 系统静音 → 麦克风采不到任何东西（她自己也是用麦克风听的），第二条不认。
 * 于是「窗口化 + 耳机/静音」这两个最常见的看片姿势，仍然会被判「主人离开了」。
 *
 * 本轮证据：WASAPI 的**音频会话状态**（IAudioSessionManager2 → IAudioSessionControl2.GetState）。
 * - 它是「有没有流在往渲染端点送数据」，与音量/静音/戴不戴耳机**全都无关**——
 *   静音看片、耳机看片、窗口化看片，会话都是 Active（1）。
 * - 暂停/关掉的播放器会变 Inactive（0），所以不会像「播放器进程还开着」那样虚报。
 * - **必须排掉自己**：她说话走同一套渲染端点，不排除就是「她说话 → 判定主人在 → 更爱说话」的自激。
 *
 * 实现与 fullscreen.js 同款：常驻 PowerShell 子进程（Add-Type 内联 C# 做 COM 互操作），
 * user32/kernel32 之外不引第三方依赖；进程死了自动重生；拿不到就静默降级为「不知道」，
 * 绝不把在场判定拖挂（`playing()` 返回 ok:false，调用方按「没有这条证据」处理）。
 */
const { spawn } = require('node:child_process')
const { log } = require('./logger')

const PS_SCRIPT = `
$ErrorActionPreference = 'SilentlyContinue'
Add-Type -TypeDefinition @'
using System;
using System.Text;
using System.Diagnostics;
using System.Runtime.InteropServices;

namespace Ryza {
  public static class AudioSessions {
    [ComImport, Guid("BCDE0395-E52F-467C-8E3D-C4579291692E")]
    class MMDeviceEnumerator { }

    [ComImport, Guid("A95664D2-9614-4F35-A746-DE8DB63617E6"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IMMDeviceEnumerator {
      int EnumAudioEndpoints(int dataFlow, int stateMask, out IntPtr devices);
      int GetDefaultAudioEndpoint(int dataFlow, int role, out IMMDevice device);
      int GetDevice([MarshalAs(UnmanagedType.LPWStr)] string id, out IMMDevice device);
      int RegisterEndpointNotificationCallback(IntPtr client);
      int UnregisterEndpointNotificationCallback(IntPtr client);
    }

    [ComImport, Guid("D666063F-1587-4E43-81F1-B948E807363F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IMMDevice {
      int Activate(ref Guid iid, int clsCtx, IntPtr activationParams, [MarshalAs(UnmanagedType.IUnknown)] out object iface);
      int OpenPropertyStore(int access, out IntPtr props);
      int GetId([MarshalAs(UnmanagedType.LPWStr)] out string id);
      int GetState(out int state);
    }

    [ComImport, Guid("77AA99A0-1BD6-484F-8BC7-2C654C9A9B6F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IAudioSessionManager2 {
      int GetAudioSessionControl(IntPtr audioSessionGuid, int streamFlags, out IntPtr sessionControl);
      int GetSimpleAudioVolume(IntPtr audioSessionGuid, int streamFlags, out IntPtr audioVolume);
      int GetSessionEnumerator(out IAudioSessionEnumerator sessionEnum);
      int RegisterSessionNotification(IntPtr sessionNotification);
      int UnregisterSessionNotification(IntPtr sessionNotification);
      int RegisterDuckNotification([MarshalAs(UnmanagedType.LPWStr)] string sessionId, IntPtr duckNotification);
      int UnregisterDuckNotification(IntPtr duckNotification);
    }

    [ComImport, Guid("E2F5BB11-0570-40CA-ACDD-3AA01277DEE8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IAudioSessionEnumerator {
      int GetCount(out int sessionCount);
      int GetSession(int index, out IAudioSessionControl2 session);
    }

    // 继承 IAudioSessionControl：基接口 9 个方法必须按序补齐，否则 QueryInterface 后调用会错位
    [ComImport, Guid("BFB7FF88-7239-4FC9-8FA2-07C950BE9C6D"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IAudioSessionControl2 {
      int GetState(out int state);
      int GetDisplayName([MarshalAs(UnmanagedType.LPWStr)] out string name);
      int SetDisplayName([MarshalAs(UnmanagedType.LPWStr)] string name, IntPtr eventContext);
      int GetIconPath([MarshalAs(UnmanagedType.LPWStr)] out string path);
      int SetIconPath([MarshalAs(UnmanagedType.LPWStr)] string path, IntPtr eventContext);
      int GetGroupingParam(out Guid groupingParam);
      int SetGroupingParam(ref Guid groupingParam, IntPtr eventContext);
      int RegisterAudioSessionNotification(IntPtr newNotifications);
      int UnregisterAudioSessionNotification(IntPtr newNotifications);
      int GetSessionIdentifier([MarshalAs(UnmanagedType.LPWStr)] out string retVal);
      int GetSessionInstanceIdentifier([MarshalAs(UnmanagedType.LPWStr)] out string retVal);
      int GetProcessId(out uint retVal);
      int IsSystemSoundsSession();
      int SetDuckingPreference(bool optOut);
    }

    /// <summary>返回 "K|活跃会话数|pid:进程名;pid:进程名"。异常返回 "ERR|原因"。</summary>
    public static string Probe () {
      StringBuilder sb = new StringBuilder();
      IMMDevice dev = null;
      try {
        var enumerator = (IMMDeviceEnumerator)(new MMDeviceEnumerator());
        // eRender(0) + eMultimedia(1)：和主人听声音用的是同一个端点
        int hr = enumerator.GetDefaultAudioEndpoint(0, 1, out dev);
        if (hr != 0 || dev == null) return "ERR|noendpoint";
        Guid iid = typeof(IAudioSessionManager2).GUID;
        object raw;
        // CLSCTX_ALL = 23
        hr = dev.Activate(ref iid, 23, IntPtr.Zero, out raw);
        if (hr != 0 || raw == null) return "ERR|noactivate";
        var mgr = (IAudioSessionManager2)raw;
        IAudioSessionEnumerator se;
        hr = mgr.GetSessionEnumerator(out se);
        if (hr != 0 || se == null) return "ERR|noenum";
        int n = 0;
        se.GetCount(out n);
        int active = 0;
        for (int i = 0; i < n; i++) {
          IAudioSessionControl2 s = null;
          try {
            if (se.GetSession(i, out s) != 0 || s == null) continue;
            int st;
            if (s.GetState(out st) != 0) continue;
            // 1 = AudioSessionStateActive：有流在往端点送数据（静音/耳机/后台窗口都算）
            if (st != 1) continue;
            uint pid = 0;
            s.GetProcessId(out pid);
            active++;
            string pname = "";
            try { if (pid > 0) pname = Process.GetProcessById((int)pid).ProcessName; } catch { }
            sb.Append(pid).Append(':').Append(pname.Replace(';', '_').Replace('|', '_')).Append(';');
          } catch { } finally {
            if (s != null) { try { Marshal.ReleaseComObject(s); } catch { } }
          }
        }
        return "K|" + active + "|" + sb.ToString();
      } catch (Exception e) {
        return "ERR|" + e.GetType().Name;
      } finally {
        if (dev != null) { try { Marshal.ReleaseComObject(dev); } catch { } }
      }
    }
  }
}
'@
$last = ''
$tick = 0
$memTick = 0
$memCap = 200MB
while ($true) {
  $line = ''
  try { $line = [Ryza.AudioSessions]::Probe() } catch { $line = 'ERR|probe' }
  # 只在「有没有人在放」与「放的是谁」变化时输出；另每 15 秒补一次心跳，主进程据此判新鲜度
  if ($line -ne $last) { $last = $line; Write-Output $line; $tick = 0 }
  else { $tick++; if ($tick -ge 5) { $tick = 0; Write-Output $line } }
  Start-Sleep -Seconds 3
  # 常驻进程内存看门狗（PS 5.1 不把堆还给系统）：越限自退，主进程 5 秒后重生
  $memTick++
  if ($memTick -ge 20) {
    $memTick = 0
    try {
      if ([System.Diagnostics.Process]::GetCurrentProcess().PrivateMemorySize64 -gt $memCap) { break }
    } catch { }
  }
}
`

let proc = null
let restartTimer = null
let stopped = false
let startedAt = 0
/* 最近一次成功采样：{ at, active:number, apps:[{pid,name}] }；ok:false 表示「这条证据现在不可用」 */
let last = null

/** 解析一行协议："K|2|1234:chrome;5678:potplayer;" → { kind:'ok', active, apps }
 *  "ERR|noendpoint" → { kind:'err', err }。进程名里可能有冒号，只按第一个冒号切。 */
function parseLine (line) {
  const s = String(line || '').trim()
  if (!s) return null
  const parts = s.split('|')
  if (parts[0] === 'ERR') return { kind: 'err', err: parts[1] || 'unknown' }
  if (parts[0] !== 'K') return null
  const active = Number(parts[1]) || 0
  const apps = []
  for (const item of String(parts[2] || '').split(';')) {
    if (!item) continue
    const i = item.indexOf(':')
    if (i < 0) continue
    const pid = Number(item.slice(0, i)) || 0
    const name = item.slice(i + 1)
    if (pid) apps.push({ pid, name })
  }
  return { kind: 'ok', active, apps }
}

/** 应用一行采样到状态里（顺带在「有没有人在放」翻边时留痕） */
function applyLine (line) {
  const r = parseLine(line)
  if (!r) return
  if (r.kind === 'err') {
    // 拿不到端点/枚举失败：诚实降级（不当成「没在放」也不当成「在放」）
    if (!last || last.err !== r.err) log('[audio] 会话探测不可用（降级为不采信这条证据）: ' + r.err)
    last = { at: Date.now(), active: 0, apps: [], err: r.err }
    return
  }
  const prevActive = last && !last.err ? last.active : 0
  last = { at: Date.now(), active: r.active, apps: r.apps, err: '' }
  if (r.active > 0 && prevActive === 0) {
    const who = r.apps.map((a) => a.name || a.pid).filter(Boolean).slice(0, 3).join('/')
    log('[audio] 有程序在放声音：' + (who || '未知') + '（' + r.active + ' 个活跃会话）→ 屏幕在用')
  } else if (r.active === 0 && prevActive > 0) {
    log('[audio] 声音停了（会话全部静默）')
  }
}

function start () {
  if (proc || stopped) return
  try {
    const encoded = Buffer.from(PS_SCRIPT, 'utf16le').toString('base64')
    proc = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore']
    })
    startedAt = Date.now()
    let buf = ''
    proc.stdout.on('data', (d) => {
      buf += d.toString('utf8')
      const lines = buf.split(/\r?\n/)
      buf = lines.pop() || ''
      for (const l of lines) applyLine(l)
    })
    proc.on('error', (e) => { log('[audio] 探测进程启动失败（降级）:', e && e.message); proc = null })
    proc.on('exit', () => {
      proc = null
      last = null
      if (!stopped) { restartTimer = setTimeout(() => { restartTimer = null; start() }, 5000) }
    })
    log('[audio] 音频会话探测已启动')
  } catch (e) {
    log('[audio] 启动异常（降级）:', e && e.message)
    proc = null
  }
}

function stop () {
  stopped = true
  clearTimeout(restartTimer)
  if (proc) { try { proc.kill() } catch { } proc = null }
  last = null
}

/**
 * 纯判定（可单测）：给定一次采样、自己的进程表、新鲜度，回答「除她以外还有人在放吗」。
 * 拿不到采样 / 采样过期 / 上次探测报错 → ok:false（这条证据此刻不可用，调用方按「没有」处理）。
 */
function decide (sample, opts, nowMs) {
  const o = opts || {}
  const staleMs = Number(o.staleMs) || 20000
  if (!sample || !sample.at || ((Number(nowMs) || Date.now()) - sample.at) > staleMs) return { ok: false, active: false, apps: [] }
  if (sample.err) return { ok: false, active: false, apps: [] }
  const own = Array.isArray(o.ownPids) ? o.ownPids.map(Number).filter((x) => x > 0) : []
  const others = (Array.isArray(sample.apps) ? sample.apps : []).filter((a) => a && !own.includes(Number(a.pid)))
  return { ok: true, active: others.length > 0, apps: others }
}

/**
 * 此刻有没有程序在放声音（**不含她自己**）。
 * @param {{ownPids?:number[], staleMs?:number}} [opts] ownPids 传进来才排自己——
 *   她说话走同一套渲染端点，不排就是自激。排不掉时宁可返回 false（宁可判离开，不要自激）。
 * @returns {{ok:boolean, active:boolean, apps:Array<{pid:number,name:string}>}}
 */
function playing (opts) {
  return decide(last, opts, Date.now())
}

function status () {
  return {
    running: !!proc,
    sinceMs: startedAt ? Date.now() - startedAt : 0,
    active: last && !last.err ? last.active : 0,
    err: last && last.err ? last.err : '',
    ageMs: last && last.at ? Date.now() - last.at : -1
  }
}

/** 应用自己的进程号（从音频会话里排自己用）；拿不到返回空数组 */
function ownPids () {
  try {
    const { app } = require('electron')
    const list = (app && app.getAppMetrics && app.getAppMetrics()) || []
    return list.map((m) => Number(m && m.pid)).filter((n) => n > 0)
  } catch { return [] }
}

/** 便捷口：「除她以外，还有程序在放声音吗」——排不掉自己就返回 false（宁判离开，不自激） */
function playingExcludingSelf (opts) {
  const own = ownPids()
  if (!own.length) return { ok: false, active: false, apps: [] }
  return playing(Object.assign({}, opts, { ownPids: own }))
}

module.exports = {
  start, stop, playing, decide, parseLine, applyLine, playingExcludingSelf, status, ownPids
}
