/**
 * blankRound — 留白回合（FEATURE_054 ③，根命题导读 §1.0.1 的核心新零件）
 *
 * 2026-11-10 主人拍板：「看得见的地方就调用云端，看不见就调用本地，
 * 调用本地时不可影响我玩游戏……只要在我看不到的时候做出了让我意外的事也算完成。」
 *
 * 与既有自主活动（autonomy 场景池/素材注入/审查闸/stage 场景）的**本质区别**：
 * away 态触发时**不给场景池、不给素材、不给话题**——只给三样：
 *   1. 她的记忆库（recall_memory / remember）
 *   2. 只读的电脑感知工具（看时间/瞄屏幕/看前台窗口/翻自己的手记）
 *   3. 一句话：「这段时间是你的。想干嘛就干嘛，做完写进手记。」
 * 产出不过查重、不过泄压、不过任何事前审查，直接落进小屏幕手记。
 *
 * 仅存的红线（安全底线，不是框架审查）：工具层守卫照常（不碰主人文件、不出本机、
 * 不删东西）；单回合顶格 15 分钟（模型调用自身超时兜底）；产出**必须**写进手记
 * ——手记是留痕不是审查，也是主人发现「意外」的唯一入口。
 *
 * 调度：away + 随机不均匀间隔（2.2~3.6h，一夜约 2~3 次，rhythm 同款人类式抖动）
 * + 每日上限 3。模型**只走本地**（不在场 = 零云端消耗；本地不在线就跳过本轮）。
 * 晚安静默尊重：她说过晚安就是睡了，睡着的人不做事。
 * 风险备忘（FEATURE_054 §6）：prompt 是「最少的提示词」——写太具体就又进框架了，
 * 只许写红线和「写进手记」两件事，其余交给模型。手感不对再调，不要一上来加约束。
 */
'use strict'
const fs = require('fs')
const path = require('node:path')
const presence = require('./presenceState')   // FEATURE_054 ①：三态汇聚（gaming > away > present）

const TICK_MS = 60 * 1000
const AWAY_SEC_DEFAULT = 15 * 60
const CAP_DAILY = 3
const INTERVAL_MIN_MS = 2.2 * 60 * 60 * 1000
const INTERVAL_MAX_MS = 3.6 * 60 * 60 * 1000
const RETRY_LOCAL_OFFLINE_MS = 10 * 60 * 1000
const NOTE_FILE = '小屏幕手记.md'
const NOTE_MAX_BYTES = 48 * 1024

/** 只放行只读感知类工具（launch/type/click 这类能动电脑的一律不进留白回合） */
const READ_ONLY_TOOL_RE = /^(get_time|list_running|see_screen|screen_now|recall_memory)$/

function create (deps) {
  const d = deps || {}
  const log = d.log || (() => { })
  const cfgGet = d.cfgGet || (() => ({}))
  const idleSec = d.idleSec || (() => 0)
  const inputHealthy = typeof d.inputHealthy === 'function' ? d.inputHealthy : () => true
  const busy = d.busy || (() => false)
  const gameOn = d.gameOn || (() => { try { return require('../gameMode').state().on } catch { return false } })
  const sleepQuiet = d.sleepQuiet || (() => false)
  const locked = d.locked || (() => false)
  /* 0.54.12 屏幕在用（全屏看视频 / 系统还在出声）：与欢迎链同一口径、同一衰减。
     不接这条=主人看电影两小时被当离开，她跑留白回合抢显卡还自言自语。 */
  const inUse = d.inUse || (() => { try { return presence.inUseAt(idleSec()) } catch { return false } })
  const localPick = d.localPick || (() => null)                      // () => {baseUrl,apiKey,model}|null
  const chatStream = d.chatStream || (() => Promise.resolve(''))     // 本地-only 调用（不回落云端）
  const toolDefs = d.toolDefs || (() => [])
  const toolExec = d.toolExec || (() => '')
  const wsDir = d.wsDir || (() => '')
  const scopeNow = typeof d.scopeNow === 'function' ? d.scopeNow : () => ({ workspace: wsDir() || '', roleId: '' })
  const spark = d.spark || null
  const now = d.now || Date.now
  const rand = d.rand || Math.random
  const setTickInterval = d.setInterval || setInterval
  const clearTickInterval = d.clearInterval || clearInterval

  let timer = null
  let running = false
  let nextAt = 0
  let todayCount = 0
  let dayKey = ''
  let lastWhy = ''
  let epoch = 0
  let timerEpoch = 0
  let activeRun = null

  function captureScope () {
    const source = scopeNow() || {}
    const workspace = String(source.workspace || '')
    const custom = String((cfgGet() || {}).autonomyDir || '').trim()
    return Object.freeze({
      roleId: String(source.roleId || ''), workspace, epoch,
      spaceDir: custom || (workspace ? path.join(workspace, 'her-space') : '')
    })
  }

  function scopeCurrent (scope) {
    if (!scope || scope.epoch !== epoch) return false
    const current = captureScope()
    return current.roleId === scope.roleId && current.workspace === scope.workspace && current.spaceDir === scope.spaceDir
  }

  // Invalidation does not claim the provider stopped. Keep the in-flight round
  // occupied until its promise settles; an old result can never publish again.
  function invalidate () {
    epoch++
    try { if (activeRun) activeRun.controller.abort() } catch { }
  }

  // This lane needs a healthy input source before interpreting its idle age as
  // an away window. Unknown device input is not evidence that the user left.
  function workGate () {
    const c = cfgGet() || {}
    if (c.blankRoundOn === false) return 'off'
    if (c.petPaused === true) return 'paused'
    if (locked()) return 'locked'
    if (sleepQuiet()) return 'sleep'
    if (gameOn()) return 'game'
    if (busy()) return 'busy'
    if (!inputHealthy()) return 'input-unavailable'
    const idle = Number(idleSec())
    if (!Number.isFinite(idle) || idle < 0) return 'input-unknown'
    const m = Number(c.blankIdleMin)
    const awaySec = Number.isFinite(m) && m > 0 ? m * 60 : AWAY_SEC_DEFAULT
    const state = presence.resolveState({ idleSec: idle, gameOn: false, locked: false, awaySec, inUse: inUse() })
    return state === 'away' ? '' : state === 'unknown' ? 'input-unknown' : 'present'
  }

  function rollDay () {
    const dt = new Date(now())
    const k = dt.getFullYear() + '-' + (dt.getMonth() + 1) + '-' + dt.getDate()
    if (k !== dayKey) { dayKey = k; todayCount = 0 }
  }

  /** 人类式不均匀间隔（rhythm 同款）：默认 2.2~3.6h；传 ms 则钉死（重试/测试用） */
  function scheduleNext (ms) {
    if (typeof ms === 'number') { nextAt = now() + ms; return }
    nextAt = now() + INTERVAL_MIN_MS + Math.floor(rand() * (INTERVAL_MAX_MS - INTERVAL_MIN_MS))
  }

  function spaceDir () {
    const c = cfgGet() || {}
    const custom = String(c.autonomyDir || '').trim()
    const ws = wsDir() || ''
    return custom || (ws ? path.join(ws, 'her-space') : '')
  }

  /** 产出落盘：小屏幕手记（留痕不是审查——主人发现「意外」的唯一入口） */
  function writeMemo (text, scope) {
    if (scope && !scopeCurrent(scope)) return false
    const dir = scope ? scope.spaceDir : spaceDir()
    if (!dir) return false
    /* 0.58.1：非正文字符串一律不落盘（"[object Object]" 那种占位符是最难察觉的一种坏）
       ——写字场景曾因直接 String(整个返回值对象) 往本子里写了 10 条占位符。 */
    const body = String(typeof text === 'string' ? text : ((text && text.content) || '')).trim()
    if (!body || /^\[object [A-Za-z]+\]$/.test(body)) {
      log('[blank] 手记正文不合法（' + (body ? body.slice(0, 30) : '空') + '），本轮不写')
      return false
    }
    try {
      fs.mkdirSync(dir, { recursive: true })
      const p = path.join(dir, NOTE_FILE)
      /* 轮转按时间戳归档，别覆盖上一份 old */
      try {
        if (fs.statSync(p).size > NOTE_MAX_BYTES) {
          fs.renameSync(p, path.join(dir, '小屏幕手记.old-' + new Date(now()).toISOString().slice(0, 10) + '.md'))
        }
      } catch { }
      const dt = new Date(now())
      const p2 = (n) => String(n).padStart(2, '0')
      const head = dt.getFullYear() + '-' + p2(dt.getMonth() + 1) + '-' + p2(dt.getDate()) +
        ' ' + p2(dt.getHours()) + ':' + p2(dt.getMinutes())
      fs.appendFileSync(p, '\n## ' + head + ' · 留白\n' + body + '\n', 'utf8')
      return true
    } catch (e) { log('[blank] 手记落盘失败: ' + (e && e.message)); return false }
  }

  /** 留白回合独有只读工具：翻自己的手记 */
  function execTool (name, args, scope) {
    if (scope && !scopeCurrent(scope)) return '本轮已失效，不再读取或写入角色资料。'
    if (scope) {
      const denied = workGate()
      if (denied) {
        try { if (activeRun) activeRun.controller.abort() } catch { }
        return '本轮已暂停（' + denied + '），不再读取或写入角色资料。'
      }
    }
    const allowed = new Set(defs().map(t => t && t.function && t.function.name).filter(Boolean))
    if (!allowed.has(String(name || ''))) return '这个工具没有提供给留白回合。'
    if (name === 'read_own_note') {
      try {
        const p = path.join(scope ? scope.spaceDir : spaceDir(), NOTE_FILE)
        const t = fs.existsSync(p) ? fs.readFileSync(p, 'utf8').trim() : ''
        return t ? t.slice(-1200) : '（手记还是空的）'
      } catch (e) { return '手记读不了: ' + (e && e.message) }
    }
    return toolExec(name, args, scope)
  }

  /** 工具面 = 记忆库 + 只读感知 + 翻手记。能动电脑的工具一律不给（红线的一部分）。 */
  function defs () {
    const ro = (toolDefs() || []).filter((t) => t && t.function && READ_ONLY_TOOL_RE.test(t.function.name))
    return [...ro, {
      type: 'function',
      function: {
        name: 'read_own_note',
        description: '翻你自己最近写过的小屏幕手记（只读）',
        parameters: { type: 'object', properties: {}, required: [] }
      }
    }]
  }

  /** 跑一回合留白。调 前闸 全过才会进来（见 tick）。 */
  async function runRound () {
    if (running) return { ok: false, why: 'busy', written: false }
    const denied = workGate()
    if (denied) { lastWhy = denied; return { ok: false, why: denied, written: false } }
    const sourceScope = captureScope()
    const local = localPick('auto')
    if (!local || !local.baseUrl || !local.model) {
      lastWhy = 'local-offline'
      log('[blank] 本地模型不在线，本轮跳过（不在场=零云端消耗）')
      scheduleNext(RETRY_LOCAL_OFFLINE_MS)
      return { ok: false, why: 'local-offline' }
    }
    if (!/^qwen3\.5:4b(?:$|[-:])/i.test(String(local.model)) ||
      !/^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):\d+\/v1\/?$/.test(String(local.baseUrl))) {
      lastWhy = 'provider-unavailable'
      scheduleNext(RETRY_LOCAL_OFFLINE_MS)
      return { ok: false, why: 'provider-unavailable', written: false }
    }
    if (spark) {
      const cg = spark.claim('blank', 'normal', { intent: 'blank-round', ttlMs: 16 * 60 * 1000 })
      if (!cg.ok) { lastWhy = 'spark:' + cg.why; log('[blank] spark 让位: ' + cg.why); scheduleNext(); return { ok: false, why: cg.why } }
    }
    running = true
    const run = { scope: sourceScope, controller: new AbortController() }
    activeRun = run
    try {
      const c = cfgGet() || {}
      const lang = c.replyLang === 'en' ? '英文' : c.replyLang === 'ja' ? '日语' : '简体中文'
      /* 风险备忘：这是「最少的提示词」。不给场景、不给素材、不给话题建议——
         多写一句「你可以试试…」就又是在替她决定。红线+手记，就这两件事。 */
      const prompt = '这段时间是你的。想干嘛就干嘛，做完写进手记。\n' +
        '（可用的只读工具以本轮清单为准，可以查已提供的资料、翻自己以前写的手记；没有提供的能力就不能声称做过。' +
        '要用工具就去用，别凭空编。红线只有安全三条：不碰他的文件、不出这台电脑、不删任何东西——这不是审查，是底线。' +
        '时间最多一刻钟，够你做一件小事。）\n' +
        '现在就做。做完把手记正文直接输出（' + lang + '，100~300字，写给你自己，不要标题不要解释）。'
      let full = '', providerReason = ''
      try {
        const r = await chatStream({
          baseUrl: local.baseUrl, apiKey: local.apiKey || '', model: local.model,
          temperature: 0.95,
          messages: [
            { role: 'system', content: '你是莱莎。此刻房间里只有你一个人。' },
            { role: 'user', content: prompt }
          ],
          tools: defs(),
          toolExec: (name, args) => execTool(name, args, sourceScope),
          runtimeAdmission: () => {
            if (!scopeCurrent(sourceScope)) return { ok: false, why: 'stale-scope' }
            const why = workGate()
            return why ? { ok: false, why } : { ok: true }
          },
          signal: run.controller.signal,
          maxRounds: 6
        })
        providerReason = String((r && (r.reason || (r.localTask && r.localTask.discarded && r.localTask.reason))) || '').slice(0, 120)
        if (!providerReason) full = String((r && r.content) || '').trim()
      } catch (e) {
        providerReason = 'provider-failed'
        log('[blank] 本地生成失败: ' + String(e && e.message).slice(0, 90))
      }
      if (!scopeCurrent(sourceScope)) {
        lastWhy = 'stale-scope'
        log('[blank] 本轮角色/工作区或生命周期已变更，迟到产出不写入手记')
        scheduleNext()
        return { ok: false, why: 'stale-scope', written: false }
      }
      if (providerReason === 'stop-unconfirmed') {
        lastWhy = providerReason
        scheduleNext()
        return { ok: false, why: providerReason, written: false }
      }
      const blocked = workGate()
      if (blocked) {
        lastWhy = blocked
        scheduleNext()
        return { ok: false, why: blocked, written: false }
      }
      if (providerReason) {
        lastWhy = providerReason
        scheduleNext()
        return { ok: false, why: providerReason, written: false }
      }
      if (!full) { lastWhy = 'empty'; log('[blank] 本轮无产出，手记不写'); scheduleNext(); return { ok: false, why: 'empty' } }
      const written = writeMemo(full, sourceScope)
      if (!written) {
        lastWhy = 'write-failed'
        scheduleNext()
        return { ok: false, why: 'write-failed', written: false }
      }
      todayCount++
      lastWhy = 'done'
      scheduleNext()   // 回合收尾重排：否则 nextAt 还在过去，下一分钟立刻又开一回合连打到上限
      log('[blank] 留白回合完成（' + full.length + ' 字' + (written ? '，已进手记' : '，落盘失败') + '）')
      try { if (typeof d.onDone === 'function') d.onDone(full) } catch { }
      return { ok: true, chars: full.length, written }
    } finally {
      running = false
      if (activeRun === run) activeRun = null
      try { if (spark) spark.release('blank') } catch { }
    }
  }

  /** 每分钟一查。闸序：开关 → 每日上限 → 到点 → away → 游戏/忙/晚安静默。 */
  async function tick () {
    if (running) return
    const denied = workGate()
    if (denied) { lastWhy = denied; return }
    rollDay()
    if (todayCount >= CAP_DAILY) { lastWhy = 'cap'; return }
    if (now() < nextAt) { lastWhy = 'wait'; return }
    return runRound()
  }

  function start () {
    stop()
    scheduleNext()
    const scheduledEpoch = timerEpoch
    timer = setTickInterval(() => {
      if (timer === null || scheduledEpoch !== timerEpoch) return
      return tick().catch((e) => log('[blank] tick 异常: ' + (e && e.message)))
    }, TICK_MS)
    if (timer.unref) timer.unref()
    log('[blank] 留白回合已挂上（away + 随机 2.2~3.6h，每日至多 ' + CAP_DAILY + ' 回，全本地）')
  }

  function stop () {
    timerEpoch++
    if (timer) { clearTickInterval(timer); timer = null }
    invalidate()
  }

  function status () {
    return { nextAt, todayCount, running, lastWhy, dayKey }
  }

  return { tick, runRound, start, stop, invalidate, status, writeMemo, defs, execTool, scheduleNext, _spaceDir: spaceDir }
}

module.exports = {
  create, NOTE_FILE, NOTE_MAX_BYTES, AWAY_SEC_DEFAULT, CAP_DAILY,
  INTERVAL_MIN_MS, INTERVAL_MAX_MS, RETRY_LOCAL_OFFLINE_MS
}
