# AuraDesk - keyboard / focus-text recorder (resident worker)
#
# ASCII only: Windows PowerShell 5.1 parses .ps1 as ANSI when there is no BOM.
#
# Two independent threads, both started from here:
#   1) WH_KEYBOARD_LL hook  -> one line per keydown, delivered on stdout
#   2) UI Automation poll   -> one line per focus snapshot, delivered on stdout
#      0.51.1 打字门控：UIA 查询焦点元素是跨进程调用，前台是 Chromium 系浏览器
#      （Edge/Chrome，树大且查询在浏览器 UI 线程上伺服）时，一次查询可以把浏览器
#      UI 线程阻塞几百 ms 到数秒——期间鼠标点击全部派发不进去，表现就是「点其他
#      程序正常、点浏览器像左键失灵」（0.51.0 真机实锤）。所以：只有最近 15s 内
#      有键盘输入才做 UIA 快照；空闲时仅对非 Chromium 前台做 15s 一次的廉价基线
#      快照，Chromium 前台+空闲 = 完全不碰。
#
# Line protocol on stdout (Node parses, tab-free, '|' separated):
#   R|ready
#   E|<ts>|<vk>|<mods>|<char>|<exe>|<window title>      keydown (title is last: may contain '|')
#   X|<json>                                            focus snapshot, see Keys.UiAJson
#   Z|<msg>                                             worker-side complaint (never contains text)
#
# Why UIA on top of the hook: WH_KEYBOARD_LL gives virtual key codes only, so an
# IME-composed Chinese word never shows up as itself (you get the pinyin keys).
# Reading the focused control's ValuePattern is the only way to keep the real text.
#
# Nothing is written to disk here. This process only emits events; the Node side
# decides what to store, and drops everything while a password field has focus.
param()

$ErrorActionPreference = 'SilentlyContinue'
try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch {}

$code = @"
using System;
using System.Text;
using System.Collections.Generic;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Threading;
using System.Windows.Automation;

namespace AuraKeys {

  public static class W32 {
    public delegate IntPtr HookProc(int nCode, IntPtr wParam, IntPtr lParam);

    [DllImport("user32.dll", SetLastError=true)] public static extern IntPtr SetWindowsHookExW(int idHook, HookProc lpfn, IntPtr hMod, uint dwThreadId);
    [DllImport("user32.dll")] public static extern bool UnhookWindowsHookEx(IntPtr hhk);
    [DllImport("user32.dll")] public static extern IntPtr CallNextHookEx(IntPtr hhk, int nCode, IntPtr wParam, IntPtr lParam);
    [DllImport("user32.dll")] public static extern int GetMessage(out MSG lpMsg, IntPtr hWnd, uint wMsgFilterMin, uint wMsgFilterMax);
    [DllImport("kernel32.dll")] public static extern IntPtr GetModuleHandleW(string lpModuleName);
    [DllImport("user32.dll")] public static extern short GetAsyncKeyState(int vKey);
    [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
    [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowTextW(IntPtr hWnd, StringBuilder s, int n);
    [DllImport("user32.dll")] public static extern IntPtr GetKeyboardLayout(uint idThread);
    [DllImport("user32.dll")] public static extern int ToUnicodeEx(uint wVirtKey, uint wScanCode, byte[] lpKeyState, StringBuilder pwszBuff, int cchBuff, uint wFlags, IntPtr dwhkl);
    [DllImport("user32.dll")] public static extern uint MapVirtualKeyW(uint uCode, uint uMapType);

    [StructLayout(LayoutKind.Sequential)] public struct MSG {
      public IntPtr hwnd; public uint message; public IntPtr wParam; public IntPtr lParam;
      public uint time; public int ptX; public int ptY;
    }
  }

  public static class Out {
    static readonly object gate = new object();
    public static void Line(string s) {
      lock (gate) {
        try { Console.Out.Write(s); Console.Out.Write("\n"); Console.Out.Flush(); } catch { }
      }
    }
  }

  public static class Keys {
    const int WH_KEYBOARD_LL = 13;
    const int WM_KEYDOWN = 0x100, WM_SYSKEYDOWN = 0x104;

    static IntPtr hook = IntPtr.Zero;
    static W32.HookProc proc;          // must stay reachable, otherwise the GC eats the callback
    static volatile bool running = false;
    // 0.96.1: fixed single-producer/single-consumer ring. Hook callbacks must
    // never query UIA/process metadata, decode characters, or wait for stdout.
    struct KeyEvent { public int Vk,Sc; public long At; }
    static readonly KeyEvent[] queue = new KeyEvent[256];
    static int readAt=0,writeAt=0;
    static void Consume() {
      Out.Line("R|hook"); // stdout belongs to the consumer, never the hook pump
      while(running) {
        int r=Volatile.Read(ref readAt);
        if(r==Volatile.Read(ref writeAt)){Thread.Sleep(10);continue;}
        KeyEvent e=queue[r];Volatile.Write(ref readAt,(r+1)%queue.Length);
        RefreshMeta();string ch=CharOf(e.Vk,e.Sc);
        string title=(lastTitle??"").Replace("\r"," ").Replace("\n"," ");
        Out.Line("E|"+e.At+"|"+e.Vk+"|"+e.Sc+"|"+ch+"|"+(lastExe??"")+"|"+title);
      }
    }

    static IntPtr lastHwnd = IntPtr.Zero;
    static string lastExe = "";
    static string lastTitle = "";
    static long lastMetaAt = 0;

    /* ---- 0.51.1 typing gate (fix: browser left-click felt dead) ----
       Cb refreshes lastKeyAt on every keydown; the UIA loop only queries the
       focused element within 15 s of the last keypress. */
    const long TYPING_GATE_MS = 15000;      // keep snapshotting this long after the last key (final text diff must land)
    const long IDLE_BASELINE_MS = 15000;    // idle baseline snapshot interval for non-Chromium foregrounds
    static long lastKeyAt = 0;   // long cannot be volatile in C# (CS0677); staleness is fine, the gate re-checks every 1 s
    static long lastIdleSnapAt = 0;
    /* Chromium-family foreground process names: never queried while idle or
       outside the typing window (huge a11y tree; each cross-process query is
       serviced on the browser UI thread and can block it for seconds, which
       ate mouse clicks). firefox is not Chromium but its accessibility tree
       is equally heavy, so it is on the list too. */
    static readonly System.Collections.Generic.HashSet<string> HEAVY_A11Y =
      new System.Collections.Generic.HashSet<string>(new string[] {
        "msedge", "msedgewebview2", "chrome", "chromium", "brave", "opera",
        "vivaldi", "arc", "firefox", "waterfox" });

    static bool HeavyForeground () {
      try { RefreshMeta(); } catch { }
      if (string.IsNullOrEmpty(lastExe)) return false;   // no exe name -> treat as light (query rather than miss)
      return HEAVY_A11Y.Contains(lastExe.ToLower());
    }

    public static bool Running { get { return running; } }

    static bool Down(int vk) { return (W32.GetAsyncKeyState(vk) & 0x8000) != 0; }
    static bool Toggled(int vk) { return (W32.GetAsyncKeyState(vk) & 0x0001) != 0; }

    static long Now() { return (long)(DateTime.UtcNow - new DateTime(1970, 1, 1, 0, 0, 0, DateTimeKind.Utc)).TotalMilliseconds; }

    /* Foreground exe + title. Cached for 900 ms: a burst of typing would otherwise
       hit Process.GetProcessById once per key. */
    static void RefreshMeta() {
      long t = Now();
      IntPtr h = W32.GetForegroundWindow();
      if (h == lastHwnd && (t - lastMetaAt) < 900) return;
      lastHwnd = h;
      lastMetaAt = t;
      lastExe = ""; lastTitle = "";
      if (h == IntPtr.Zero) return;
      try {
        var sb = new StringBuilder(300);
        W32.GetWindowTextW(h, sb, 300);
        lastTitle = sb.ToString();
      } catch { }
      try {
        uint pid;
        W32.GetWindowThreadProcessId(h, out pid);
        using (var p = Process.GetProcessById((int)pid)) { lastExe = p.ProcessName; }
      } catch { }
    }

    static string CharOf(int vk, int sc) {
      try {
        byte[] st = new byte[256];
        if (Down(0x10) || Down(0xA0) || Down(0xA1)) st[0x10] = 0x80;
        if (Down(0x11) || Down(0xA2) || Down(0xA3)) st[0x11] = 0x80;
        if (Down(0x12) || Down(0xA4) || Down(0xA5)) st[0x12] = 0x80;
        if (Toggled(0x14)) st[0x14] = 0x01;
        var sb = new StringBuilder(8);
        // Layout must come from the window that owns the focus, not from this thread,
        // otherwise a 104-key US layout would decode everything typed in a JP window.
        uint tid = 0;
        W32.GetWindowThreadProcessId(W32.GetForegroundWindow(), out tid);
        IntPtr hkl = W32.GetKeyboardLayout(tid);
        // flags 0x04 = do not modify keyboard state, so dead keys cannot poison the IME.
        int n = W32.ToUnicodeEx((uint)vk, (uint)sc, st, sb, 8, 4, hkl);
        if (n <= 0) return "";
        string s = sb.ToString();
        if (s.Length > n) s = s.Substring(0, n);
        // drop control chars; keep the key identity in vk
        var keep = new StringBuilder();
        for (int i = 0; i < s.Length; i++) { char c = s[i]; if (c >= 32) keep.Append(c); }
        return keep.ToString();
      } catch { return ""; }
    }

    static IntPtr Cb(int nCode, IntPtr wParam, IntPtr lParam) {
      try {
        if (nCode >= 0) {
          int msg = (int)wParam;
          if (msg == WM_KEYDOWN || msg == WM_SYSKEYDOWN) {
            // 0.96.0 injected typing is the role/device, not the user's typing fact.
            if ((Marshal.ReadInt32(lParam, 8) & 0x10) != 0) return W32.CallNextHookEx(hook, nCode, wParam, lParam);
            int vk = Marshal.ReadInt32(lParam);
            int sc = Marshal.ReadInt32(lParam, 4) & 0xFF;
            lastKeyAt = Now();   // 0.51.1: feed the typing gate
            int next=(writeAt+1)%queue.Length;
            if(next!=Volatile.Read(ref readAt)) {
              queue[writeAt]=new KeyEvent { Vk=vk,Sc=sc,At=lastKeyAt };
              Volatile.Write(ref writeAt,next);
            }
          }
        }
      } catch { }
      return W32.CallNextHookEx(hook, nCode, wParam, lParam);
    }

    public static void Start() {
      if (running) return;
      proc = Cb;
      var th = new Thread(delegate() {
        try {
          hook = W32.SetWindowsHookExW(WH_KEYBOARD_LL, proc, W32.GetModuleHandleW(null), 0);
          if (hook == IntPtr.Zero) {
            Out.Line("Z|hook-install-failed err=" + Marshal.GetLastWin32Error());
            return;
          }
          running = true;
          var consumer=new Thread(Consume);consumer.IsBackground=true;consumer.Start();
          W32.MSG m;
          while (W32.GetMessage(out m, IntPtr.Zero, 0, 0) > 0) { }
          running = false;
        } catch (Exception e) { Out.Line("Z|hook-thread " + e.GetType().Name); }
      });
      th.IsBackground = true;
      th.SetApartmentState(ApartmentState.STA);
      th.Start();
    }

    public static void Stop() {
      try { if (hook != IntPtr.Zero) W32.UnhookWindowsHookEx(hook); } catch { }
      hook = IntPtr.Zero;
      running = false;
    }

    /* ---- UI Automation: what is actually in the box he is typing into ---- */

    static long lastCost = 0;
    static volatile bool uiaOn = true;

    static string J(string s) {
      if (s == null) return "null";
      var sb = new StringBuilder("\"");
      for (int i = 0; i < s.Length; i++) {
        char c = s[i];
        if (c == '"') sb.Append("\\\"");
        else if (c == '\\') sb.Append("\\\\");
        else if (c == '\n') sb.Append("\\n");
        else if (c == '\r') sb.Append("\\r");
        else if (c == '\t') sb.Append("\\t");
        else if (c < 0x20) sb.Append("\\u").Append(((int)c).ToString("x4"));
        else sb.Append(c);
      }
      sb.Append("\"");
      return sb.ToString();
    }

    static string Snapshot() {
      long t0 = Now();
      AutomationElement ae = AutomationElement.FocusedElement;
      if (ae == null) return null;

      bool pw = false;
      try { pw = (bool)ae.GetCurrentPropertyValue(AutomationElement.IsPasswordProperty); } catch { }

      string ct = "";
      try { ct = ae.Current.ControlType.ProgrammaticName; } catch { }
      if (ct != null) ct = ct.Replace("ControlType.", "");

      if (pw) {
        RefreshMeta();
        return "{\"t\":" + t0 + ",\"pw\":1,\"a\":" + J(lastExe) + ",\"w\":" + J(lastTitle) + "}";
      }

      /* Only editable-ish controls are worth a round trip. Reading a whole document
         (TextPattern.DocumentRange) costs hundreds of ms on Chromium and returns the
         page body, not what he typed, so we ask for the visible range instead. */
      string text = null;
      object vp;
      if (ae.TryGetCurrentPattern(ValuePattern.Pattern, out vp)) {
        try { text = ((ValuePattern)vp).Current.Value; } catch { }
      }
      if (text == null) {
        object tp;
        if (ae.TryGetCurrentPattern(TextPattern.Pattern, out tp)) {
          try {
            // TextPatternRange lives in System.Windows.Automation.Text, which we do not `using`
            System.Windows.Automation.Text.TextPatternRange[] rs = ((TextPattern)tp).GetVisibleRanges();
            if (rs != null && rs.Length > 0) text = rs[0].GetText(400);
          } catch { }
        }
      }

      RefreshMeta();
      long cost = Now() - t0;
      lastCost = cost;
      var json = new StringBuilder();
      json.Append("{\"t\":").Append(t0)
          .Append(",\"pw\":0,\"a\":").Append(J(lastExe))
          .Append(",\"w\":").Append(J(lastTitle))
          .Append(",\"ct\":").Append(J(ct))
          .Append(",\"ms\":").Append(cost)
          .Append(",\"x\":").Append(J(text)).Append("}");
      return json.ToString();
    }

    public static void StartUia() {
      var th = new Thread(delegate() {
        Thread.Sleep(1200);   // let the hook settle first; UIA init is the slow part
        while (uiaOn) {
          try {
            /* 0.51.1 typing gate: outside the typing window never touch the
               focused element. While idle, take a cheap baseline snapshot only
               when the foreground is NOT a Chromium-family browser (keeps the
               prevText baseline fresh so the first diff after typing resumes
               is not thrown away as a "document switch"); Chromium foreground
               + idle = hands off completely (this is what ate browser clicks).
               The gate itself is checked every 1 s (pure in-memory compare,
               zero UIA calls), so typing resumes are picked up within ~1 s. */
            if (Now() - lastKeyAt > TYPING_GATE_MS) {
              long now = Now();
              if (now - lastIdleSnapAt >= IDLE_BASELINE_MS && !HeavyForeground()) {
                lastIdleSnapAt = now;
                string baseSnap = Snapshot();
                if (baseSnap != null) Out.Line("X|" + baseSnap);
              }
              Thread.Sleep(1000);
              continue;
            }
            string s = Snapshot();
            if (s != null) Out.Line("X|" + s);
          } catch (Exception e) { Out.Line("Z|uia " + e.GetType().Name); }
          /* Self-throttling: a slow target (Chromium with a huge page) must not turn
             into a busy loop. Nothing faster than 3 s, nothing slower than 60 s. */
          long napL = lastCost * 4 + 1500;
          if (napL < 3000) napL = 3000;
          if (napL > 60000) napL = 60000;
          lastCost = 0;
          Thread.Sleep((int)napL);
        }
      });
      th.IsBackground = true;
      th.SetApartmentState(ApartmentState.STA);
      th.Start();
    }

    public static void StopUia() { uiaOn = false; }
  }
}
"@

try {
  Add-Type -AssemblyName UIAutomationClient
  Add-Type -AssemblyName UIAutomationTypes
  Add-Type -TypeDefinition $code -ReferencedAssemblies UIAutomationClient, UIAutomationTypes
} catch {
  $msg = $_.Exception.Message
  # Dig through every ErrorRecord on the stack: Add-Type buries the actual
  # compiler errors (file line / error text) a few levels deep.
  foreach ($e in @($Error)) {
    try {
      $msg = $msg + ' ||| ' + $e.ToString()
      $to = $e.TargetObject
      if ($to -is [System.CodeDom.Compiler.CompilerError[]]) {
        foreach ($ce in $to) { $msg = $msg + ' CE:' + $ce.Line + ':' + $ce.ErrorText }
      }
      $ex = $e.Exception
      while ($ex) {
        if ($ex.InnerExceptions) {
          foreach ($x in $ex.InnerExceptions) { $msg = $msg + ' || ' + $x.Message }
        }
        if ($ex.InnerException -eq $ex) { break }
        $ex = $ex.InnerException
      }
    } catch { }
  }
  [Console]::Out.WriteLine("Z|compile-failed " + $msg)
  [Console]::Out.Flush()
  exit 1
}

[AuraKeys.Keys]::StartUia()
[AuraKeys.Keys]::Start()

# Main thread just idles on stdin: 'quit' (or a closed pipe) shuts everything down.
while ($true) {
  $line = [Console]::In.ReadLine()
  if ($null -eq $line) { break }
  if ($line.Trim() -eq 'quit') { break }
  if ($line.Trim() -eq 'ping') { [Console]::Out.WriteLine("P|pong"); [Console]::Out.Flush() }
}

[AuraKeys.Keys]::StopUia()
[AuraKeys.Keys]::Stop()
