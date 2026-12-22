/**
 * inferBus — 本地推理资源仲裁器（0.53.1 第三批⑧，思路抄 AIRI coordinator/load-queue，MIT）
 *
 * 真问题（接线前现状）：
 *   - Ollama 无 keep_alive：模型被卸载 → 下次冷启动 30s+（她「反应慢」的直接来源之一）
 *   - TTS / ASR / Ollama 各自为政抢 GPU：大活同时起，互相卡（延迟就是活人感）
 *   - 副手 8s 预算的小活可能排在 30s 大活后面白白超时
 *
 * 规则（AIRI load-queue 的莱莎化）：
 *   - GPU 互斥槽（1 个）：tts(10) / asr(5) / llm(1)，等待者按优先级+先来后到出队，
 *     运行中的不打断；maxWait 放行防饿死（宁可偶尔撞一下也不要卡死）
 *   - 小活让路：side（8s 硬预算判读）不进槽立即跑；llm 大活会等 side 清空再上
 *   - keep_alive 心跳：每 4 分钟对 Ollama 原生口 POST /api/generate {model, keep_alive:'45m'}
 *     （无 prompt = 只驻留不生成，Ollama 官方 FAQ 的驻留姿势）；连续失败自动停（非 Ollama 端点不刷）
 */
'use strict'
const { log } = require('../logger')
const { isLocalModelEndpoint: isLocalEndpoint } = require('../../shared/model-endpoint')

const PRIORITY = { tts: 10, asr: 5, llm: 1 }
const MAX_WAIT_MS_DEFAULT = 60 * 1000
const KEEPALIVE_INTERVAL_MS = 4 * 60 * 1000
const KEEPALIVE_TTL = '45m'
/* 0.54.3 定时内存清理（主人拍板「多小模型交替使用……记得要做定时的内存清理，避免一直堆积」）：
 * 多模型轮换的代价就是堆积——27b 驻留 45m、小模型用过默认滑出 5min、嵌入类常驻，
 * 全加起来显存/内存就被吃穿了（真机实锤：27b 总占用 18.4GB 里显存只装下 6.6GB，
 * 其余全压内存）。清理器每 30min 查 /api/ps（Ollama 已加载清单，带 size_vram），
 * 白名单外全部 keep_alive:0 卸载：非游戏期只留主力，游戏期禁止查询及清扫。
 * 正在生成的请求不受影响（keep_alive 只管空闲驻留时长，Ollama 生成完才卸）。 */
const SWEEP_INTERVAL_MS = 30 * 60 * 1000

let fetchImpl = globalThis.fetch
function setFetch (f) { fetchImpl = f || globalThis.fetch } // 测试注入

/* ---------------- GPU 互斥槽 ---------------- */

function createSlot () {
  let holder = null                    // {kind}
  const waiters = []                   // [{kind, resolve, at}]
  function pump () {
    if (holder || !waiters.length) return
    waiters.sort((a, b) => ((PRIORITY[b.kind] || 0) - (PRIORITY[a.kind] || 0)) || (a.at - b.at))
    const w = waiters.shift()
    holder = { kind: w.kind }
    w.promoted = true
    if (w.timer) clearTimeout(w.timer)   // 提升后必须清防饿死定时器（ref'd，否则吊住事件循环 60s）
    w.resolve()
  }
  return {
    /** 占槽。返回 {ok, bypass, release}；maxWait 超时放行（bypass=true，记日志防饿死） */
    async acquire (kind, { maxWaitMs = MAX_WAIT_MS_DEFAULT, strict = false, signal } = {}) {
      if (signal?.aborted) return { ok: false, bypass: false, reason: 'cancelled', release: () => {} }
      const at = Date.now()
      if (!holder && !waiters.length) {
        holder = { kind }
        return { ok: true, bypass: false, waited: 0, release: () => { holder = null; pump() } }
      }
      const entry = { kind, at, promoted: false, timedOut: false, timer: null, cancelled: false }
      let abort
      await new Promise((resolve) => {
        entry.resolve = resolve
        waiters.push(entry)
        abort = () => {
          if (entry.promoted) return
          const i = waiters.indexOf(entry)
          if (i >= 0) waiters.splice(i, 1)
          clearTimeout(entry.timer); entry.cancelled = true; resolve()
        }
        signal?.addEventListener('abort', abort, { once: true })
        entry.timer = setTimeout(() => {
          if (entry.promoted) return
          const i = waiters.indexOf(entry)
          if (i >= 0) waiters.splice(i, 1)
          entry.timedOut = true
          resolve()
        }, Math.max(20, Number(maxWaitMs) || MAX_WAIT_MS_DEFAULT))
        // 注意：这个 timer 不能 unref——等待中的 acquire promise 不维持事件循环，
        // unref 会让进程在放行/提升前就退出（测试里表现为整个套件被 cancelled）；
        // 但提升/超时后必须 clearTimeout（pump 与下方超时回调各清一次）
      })
      signal?.removeEventListener('abort', abort)
      if (entry.cancelled) return { ok: false, bypass: false, reason: 'cancelled', release: () => {} }
      if (entry.timedOut && strict) return { ok: false, bypass: false, reason: 'resource-timeout', release: () => {} }
      if (entry.timedOut) return { ok: false, bypass: true, release: () => {} } // 没等到 → 放行并发跑
      return { ok: true, bypass: false, waited: Date.now() - at, release: () => { holder = null; pump() } }
    },
    status () { return { holder: holder && holder.kind, waiting: waiters.map((w) => w.kind) } }
  }
}

/* ---------------- 总线单例 ---------------- */

function createInferBus () {
  const slot = createSlot()
  // 0.97.0: automatic vision reserves a strict boundary around legacy/bypass work.
  // Existing unrelated callers keep their policy; none can overlap this reservation.
  let autoVision = false
  let computeActive = 0
  let backgroundStopUnknown = false
  async function waitUntil (predicate, { maxWaitMs = 1500, signal } = {}) {
    const deadline = Date.now() + maxWaitMs
    while (!predicate()) {
      if (signal?.aborted || Date.now() >= deadline) return false
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    return !signal?.aborted
  }
  let sideActive = 0
  let sideWaiters = []                 // llm 大活等 side 清空
  let local = { url: '', model: '' }   // localLlm 推送
  let kaTimer = null
  let kaFails = 0
  /* 0.54.2 游戏探针（index.js 注入 isGameHeavy 闭包）：真机实锤「打开程序时打开游戏直接
   * 卡死」——心跳的 keep_alive ping 本身就会触发 27b 完整冷加载（10+GB 显存暴涨+磁盘满载），
   * 撞上游戏启动抢显存 = 系统级卡死。gameMode 只有四个人工入口，主人自己开游戏永远不会
   * 触发 setGameMode——所以推理层自己感知：探针为真时不驻留、不冷加载，让模型按 Ollama
   * 默认 keep_alive 自然滑出显存。 */
  let gameProbe = null
  let gameActiveProbe = null
  let gameMode = false                 // FEATURE_054 ②：游戏模式 = 显存让位
  let sweepTimer = null
  /* 0.73.1 游戏退出延迟重驻留（21:00 实锤）：gameAuto 的 3 分钟宽限一到就立即重驻留，
   * 但主人切出来回个消息再回游戏是常态——游戏运行时反复申请/释放显存（20:02~21:04
   * 一小时横跳 8 次），A 卡驱动最怕这种抖动（当天 19:00 星铁崩 + 19:15 llama-server
   * 崩 e06d7363、11/13·11/15 两次硬死机）。改成延迟确认：退出 10 分钟没回场才恢复
   * 驻留；期间再进游戏则取消。心跳同样延迟启动（4 分钟一跳也会触发冷加载）。 */
  const GAME_EXIT_RESIDENT_MS = 10 * 60 * 1000
  let resumeTimer = null

  // Sticky protection covers short focus drops. Entering it performs no I/O.
  const GAME_SESSION_HOLD_MS = 10 * 60 * 1000
  let gameHoldMs = GAME_SESSION_HOLD_MS
  let gameSticky = { on: false, at: 0 }
  let blocked = false
  const pending = new Set()
  const gameListeners = new Set()
  function cancel (reason, all = false) {
    for (const job of [...pending]) {
      // Entering a game only interrupts work that can consume local GPU/CPU.
      // A remote provider is independent of the game render budget. Human
      // return still cancels every background job (cloud included).
      if ((all || job.background) && (reason !== 'game-yield' || job.blockOnGame)) job.ctrl.abort(new Error(reason))
    }
  }
  function observeInput (source, onHuman) {
    let seq = source.snapshot().humanSeq
    return source.on('snapshot', s => {
      if (s.humanSeq <= seq || !Number.isSafeInteger(s.humanSeq)) return
      seq = s.humanSeq
      cancel('human-return')
      onHuman?.()
    })
  }
  function probeSticky () {
    let raw = false
    try { raw = !!gameProbe?.() } catch { }
    const now = Date.now()
    if (raw) gameSticky = { on: true, at: now }
    else if (gameSticky.on && now - gameSticky.at >= gameHoldMs) gameSticky.on = false
    return gameSticky.on
  }
  // A lease starts before any queue wait and ends after the response body. Link
  // cancellation both to the owner and to foreground events, including cloud I/O.
  async function guard (fn, { signal, background = true, local = true } = {}) {
    const blockOnGame = local !== false
    const blockedNow = () => {
      if (!blockOnGame) return false
      return background ? isGamePeriod() : isGameActiveNow()
    }
    if (blockedNow()) throw Error('game-yield')
    signal?.throwIfAborted?.()
    if (signal?.aborted) throw Error('cancelled')
    const job = { ctrl: new AbortController(), background, blockOnGame }
    const linked = signal ? AbortSignal.any([signal, job.ctrl.signal]) : job.ctrl.signal
    pending.add(job)
    try {
      const result = await fn(linked)
      linked.throwIfAborted()
      if (blockedNow()) throw Error('game-yield')
      return result
    } finally { pending.delete(job) }
  }

  function pumpSide () {
    if (sideActive > 0 || !sideWaiters.length) return
    sideWaiters.splice(0).forEach((r) => r())
  }

  /** 0.54.3 此刻是否游戏让位期（人工 gameMode 或 0.78.3 粘性探针判定；含退游后 10min 后台保持期） */
  function isGamePeriod () {
    const on = gameMode || probeSticky()
    if (on !== blocked) {
      blocked = on
      if (on) {
        cancel('game-yield', true)
        for (const fn of gameListeners) { try { fn() } catch {} }
      }
    }
    return on
  }

  /** 活跃游戏判定（不含退游后 10min 后台保持期）：仅用于用户主动发起的前台聊天与语音输入 */
  function isGameActiveNow () {
    // 仍同步刷新粘性态，保证进游戏首拍照常触发 onGame 与后台取消
    isGamePeriod()
    if (gameActiveProbe) {
      try { return !!gameActiveProbe() } catch { return false }
    }
    if (gameMode) return true
    try { return !!gameProbe?.() } catch { return false }
  }

  /** 0.54.3 定时内存清理：查 /api/ps，白名单外已加载模型全部 keep_alive:0 卸载 */
  async function sweepMemory () {
    if (isGamePeriod()) return
    return guard(sweep)
  }
  async function sweep (signal) {
    const url = String(local.url || '')
    if (!url || !local.model || !url.includes(':11434')) return
    const root = url.replace(/\/v1\/?$/, '').replace(/\/+$/, '')
    const res = await fetchImpl(root + '/api/ps', {
      signal: AbortSignal.any([signal, AbortSignal.timeout(8000)])
    })
    if (!res.ok) return
    const j = await res.json()
    const loaded = (j && j.models) || []
    const keep = new Set([local.model])
    let freed = 0
    const victims = []
    for (const m of loaded) {
      if (keep.has(m.name)) continue
      victims.push(m.name)
      freed += Number(m.size_vram) || 0
    }
    if (!victims.length) return
    for (const name of victims) {
      if (signal.aborted || isGamePeriod()) return
      try {
        await fetchImpl(root + '/api/generate', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ model: name, keep_alive: 0 }),
          signal: AbortSignal.any([signal, AbortSignal.timeout(8000)])
        })
      } catch (e) {
        log('[inferBus] 内存清理卸载 ' + name + ' 失败（下轮再试）: ' + String(e && e.message).slice(0, 60))
      }
    }
    log('[inferBus] 内存清理：卸载 ' + victims.join('、') + '（释放约 ' + (Math.round(freed / 1073741824 * 10) / 10) + 'GB 显存' + '，只留主力 ' + local.model + '）')
  }

  function startSweeper () {
    if (sweepTimer) return
    sweepTimer = setInterval(() => { sweepMemory().catch(() => { }) }, SWEEP_INTERVAL_MS)
    if (sweepTimer.unref) sweepTimer.unref()   // 定时器不吊进程（inferBus 防饿死定时器的老坑同款）
  }
  function stopSweeper () {
    if (sweepTimer) { clearInterval(sweepTimer); sweepTimer = null }
  }

  async function waitSideClear (maxWaitMs, signal) {
    if (sideActive === 0 || signal?.aborted) return
    await new Promise(resolve => {
      const finish = () => {
        clearTimeout(timer)
        signal?.removeEventListener('abort', finish)
        sideWaiters = sideWaiters.filter(fn => fn !== finish)
        resolve()
      }
      const timer = setTimeout(finish, Math.max(1000, maxWaitMs))
      sideWaiters.push(finish)
      signal?.addEventListener('abort', finish, { once: true })
    })
  }

  /** keep_alive 心跳：仅 Ollama 原生口（/v1 结尾剥成根）；连续 2 次失败自动停 */
  async function heartbeatOnce () {
    if (isGamePeriod()) return
    return guard(heartbeat)
  }
  async function heartbeat (signal) {
    if (autoVision) return // automatic vision never creates a keep-alive or overlaps one
    const url = String(local.url || '')
    if (!url || !local.model || !url.includes(':11434')) return
    if (isGamePeriod() || signal.aborted) return
    const root = url.replace(/\/v1\/?$/, '').replace(/\/+$/, '')
    computeActive++
    try {
      const res = await fetchImpl(root + '/api/generate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: local.model, keep_alive: KEEPALIVE_TTL }),
        signal: AbortSignal.any([signal, AbortSignal.timeout(8000)])
      })
      if (!res.ok) throw new Error('HTTP ' + res.status)
      kaFails = 0
    } catch (e) {
      if (signal.aborted) return
      if (++kaFails >= 2) {
        log('[inferBus] keep_alive 心跳连续失败（' + String(e && e.message).slice(0, 60) + '），自动停（非 Ollama 端点?）')
        if (kaTimer) { clearInterval(kaTimer); kaTimer = null }
      }
    } finally { computeActive-- }
  }

  async function runInSlot (kind, fn, opts) {
    if (!await waitUntil(() => !autoVision, { maxWaitMs: opts.maxWaitMs || MAX_WAIT_MS_DEFAULT, signal: opts.signal })) throw Error('inferBus automatic vision reserved')
    if (kind === 'llm') await waitSideClear(opts.maxWaitMs || MAX_WAIT_MS_DEFAULT, opts.signal)
    const h = await slot.acquire(kind, opts)
    const blockedNow = opts.local === false
      ? false
      : (opts.background !== false ? isGamePeriod() : isGameActiveNow())
    if (opts.signal.aborted || blockedNow) { h.release(); throw Error('cancelled') }
    if (autoVision) {
      h.release()
      if (!await waitUntil(() => !autoVision, { maxWaitMs: opts.maxWaitMs || MAX_WAIT_MS_DEFAULT, signal: opts.signal })) throw Error('inferBus automatic vision reserved')
      return runInSlot(kind, fn, opts)
    }
    if (h.bypass) log('[inferBus] ' + kind + ' 等槽超 ' + Math.round((opts.maxWaitMs || MAX_WAIT_MS_DEFAULT) / 1000) + 's，放行并发（防饿死）')
    if (!h.ok && !h.bypass) throw Error('inferBus ' + (h.reason || 'resource-timeout'))
    computeActive++
    try { return await fn(opts.signal) } finally { computeActive--; try { h.release() } catch { } }
  }

  async function runVision (fn, opts) {
    if(backgroundStopUnknown)return{ok:false,reason:'background-stop-unconfirmed',backendStopped:true,otherBackendStopped:false}
    if (autoVision) return { ok: false, reason: 'single-flight', backendStopped: true }
    if (isGamePeriod() || opts.signal?.aborted || opts.allowed?.() === false) return { ok: false, reason: 'yield', backendStopped: true }
    autoVision = true
    let h
    try {
      if (!await waitUntil(() => computeActive === 0 && sideActive === 0, opts)) return { ok: false, reason: 'resource-timeout', backendStopped: true }
      h = await slot.acquire('vision-auto', { ...opts, strict: true })
      if (!h.ok) return { ok: false, reason: h.reason, backendStopped: true }
      if (!await waitUntil(() => computeActive === 0 && sideActive === 0, opts)) return { ok: false, reason: 'resource-timeout', backendStopped: true }
      if (isGamePeriod() || opts.signal?.aborted || opts.allowed?.() === false) return { ok: false, reason: 'yield', backendStopped: true }
      return await fn(opts.signal)
    } finally { h?.release(); autoVision = false }
  }

  const bus = {
    guard, observeInput,
    cancelBackground: reason => cancel(reason || 'user-talking'),
    onGame (fn) { gameListeners.add(fn); return () => gameListeners.delete(fn) },
    /** localLlm 推送本地端点状态（url/model 变化时调） */
    setLocal (url, model) {
      const u = String(url || '').trim()
      const m = String(model || '').trim()
      if (u === local.url && m === local.model) return
      local = { url: u, model: m }
      if (!u || !m) {
        stopSweeper()
        clearInterval(kaTimer); kaTimer = null
        clearTimeout(resumeTimer); resumeTimer = null
        return
      }
      if (!gameMode && !kaTimer && !resumeTimer) {
        kaTimer = setInterval(() => { heartbeatOnce().catch(() => { }) }, KEEPALIVE_INTERVAL_MS)
        if (kaTimer.unref) kaTimer.unref()
        log('[inferBus] keep_alive 心跳启动（每 4min 驻留 ' + m + '）')
      }
      if (u && m) startSweeper()   // 0.54.3 本地端点在线才开清理器
    },

    /** GPU 大活：tts/asr/llm 进互斥槽；llm 另外等 side 小活清空 */
    async run (kind, fn, opts = {}) {
      const bg = opts.background ?? kind === 'llm'
      if (opts.local === false) return guard(fn, { ...opts, background: bg, local: false })
      return guard(signal => runInSlot(kind, fn, { ...opts, background: bg, signal }), { ...opts, background: bg, local: opts.local !== false })
    },

    async runSide (fn, opts = {}) {
      if (opts.local === false) return guard(fn, { ...opts, local: false })
      return guard(async signal => {
        while (autoVision) {
          if (!await waitUntil(() => !autoVision, { maxWaitMs: MAX_WAIT_MS_DEFAULT, signal })) throw Error('inferBus automatic vision reserved')
        }
        signal.throwIfAborted()
        sideActive++
        try { return await fn(signal) } finally { sideActive--; pumpSide() }
      }, { ...opts, local: opts.local !== false })
    },

    async runAutoVision (fn, opts = {}) {
      if (isGamePeriod() || opts.signal?.aborted) return { ok: false, reason: 'yield', backendStopped: true }
      let started = false
      try {
        return await guard(signal => runVision(s => { started = true; return fn(s) }, { ...opts, signal }), opts)
      } catch (error) {
        if (isGamePeriod() || opts.signal?.aborted || error.message === 'human-return') return { ok: false, reason: 'yield', backendStopped: !started }
        throw error
      }
    },

    isGamePeriod,
    isGameActiveNow,
    setGameActiveProbe (fn) {
      gameActiveProbe = typeof fn === 'function' ? fn : null
    },
    async setGameMode (on) {
      if (!!on === gameMode) return { gameMode, noop: true }
      // Mode transitions can span hours without a fresh foreground event.
      // Start the same protection window at the real exit, not the entry.
      if (gameMode && !on) gameSticky = { on: true, at: Date.now() }
      gameMode = !!on
      isGamePeriod()
      clearTimeout(resumeTimer); resumeTimer = null
      if (gameMode) {
        clearInterval(kaTimer); kaTimer = null
      } else if (local.url && local.model) {
        resumeTimer = setTimeout(() => {
          resumeTimer = null
          if (gameMode || !local.url || !local.model) return
          kaFails = 0
          if (!kaTimer) {
            kaTimer = setInterval(() => { heartbeatOnce().catch(() => {}) }, KEEPALIVE_INTERVAL_MS)
            kaTimer.unref?.()
          }
          heartbeatOnce().catch(() => {})
        }, GAME_EXIT_RESIDENT_MS)
        resumeTimer.unref?.()
      }
      return { gameMode }
    },

    /** 0.54.2 注入游戏探针（返回 true = 主人正在玩游戏）。心跳与冷加载都看它。
     *  0.78.3 opts.holdMs 可调粘性保持时长（测试用 0 立即回落）；注入时重置粘性状态。 */
    setGameProbe (fn, opts) {
      gameProbe = typeof fn === 'function' ? fn : null
      if (opts && Number(opts.holdMs) >= 0) gameHoldMs = Number(opts.holdMs)
      else gameHoldMs = GAME_SESSION_HOLD_MS
      gameSticky = { on: false, at: 0 }
    },
    /** 0.54.2 游戏态查询（localLlm 冷加载闸用；探针未注入 = 不在游戏；0.78.3 粘性判定） */
    gameHold () {
      return isGamePeriod()
    },

    setBackgroundStopUnknown (on) { backgroundStopUnknown=!!on },
    status () { return { ...slot.status(), sideActive, autoVision, computeActive, backgroundStopUnknown, local: { ...local }, keepAlive: !!kaTimer, gameMode } },
    /** 0.55.0 退出时收干净：内存清理定时器 + keep_alive 心跳。
     *  不收的话关了程序还可能 ping 一次把模型重新驻留回显存（正要关机时最没必要的一件事）。 */
    stop () {
      cancel('stopped', true)
      stopSweeper()
      if (kaTimer) { clearInterval(kaTimer); kaTimer = null }
      if (resumeTimer) { clearTimeout(resumeTimer); resumeTimer = null }
    },
    _reset () {
      bus.stop(); sideActive = 0; sideWaiters = []; kaFails = 0; gameMode = false; gameProbe = null; gameActiveProbe = null
      blocked = false; gameSticky = { on: false, at: 0 }; gameHoldMs = GAME_SESSION_HOLD_MS
      local = { url: '', model: '' }; gameListeners.clear()
    },
    _heartbeatOnce: heartbeatOnce,
    _sweepMemory: sweepMemory,
    _setFetch: setFetch
  }
  return bus
}

const singleton = createInferBus()
module.exports = { singleton, createInferBus, createSlot, PRIORITY, KEEPALIVE_INTERVAL_MS, isLocalEndpoint }
