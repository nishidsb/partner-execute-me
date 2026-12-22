'use strict'
/**
 * 她的小屏幕·场景驱动器（0.51.0）
 *
 * 主人拍板：活人感不只靠对话，还要她有「看得见的自己的生活」——挂机/主人
 * 玩游戏时，她就在自己的小屏幕（stage.js 窗口）里看B站、翻自己的文件夹、
 * 写点东西、打盹。主人能全程看到活动过程和她的思考，而她的手永远不碰
 * 主人的键鼠（这个模块里没有任何 cua/robot/焦点操作——硬保证，见测试）。
 *
 * 与自主活动（autonomy）的关系（主人拍板「两者共存」）：
 *   - autonomy（真开浏览器/动键鼠那套）保留但默认关；
 *   - stage 是新的默认活动形态：真实数据、零控制权、全屏游戏上也可见。
 *
 * 她的自语走 sayNarration（气泡+低音量+字幕+账本，一本账原则），一场最多
 * SAY_MAX 句——她在过自己的日子，不是在跟主人搭话（陪伴≠索取注意力）。
 */
const fs = require('node:fs')
const path = require('node:path')
const { performance } = require('node:perf_hooks') // 0.94.1 F03：本场时长用单调时钟（挂钟会被 NTP/休眠拨动）
const dayflow = require('./dayflow')   // 0.62.1 写手记也要知道现在几点、距上次隔了多久
const localGrounding = require('./localGrounding')
const writingProvenance = require('./writingProvenance')
const writingClaimReview = require('./writingClaimReview')
const activityPick = require('./activityPick')   // 0.84.0 阶段 4：活动选择唯一入口
const vitality = require('./vitality')           // 0.94.0 T 线一：负荷/恢复/进展连续状态（时间推动她的生活）
const afterglow = require('./afterglow')         // H1.5：情绪/压力余温只读投影 → 下一场偏向与轻歇时长
const attemptFeedback = require('./attemptFeedback') // H1.6：写作真实失败 → 下一场先等多久（只读既有活动账本）
const subject = require('./subject')             // 0.87.0 主线 A1：她在做的是「哪一件具体的事」
const projectWrite = require('./projectWrite')   // 0.87.0 主线 A2：项目写作场的阶段动作
const workfile = require('./workfile')           // 0.88.0 R1：模型可见范围 vs 允许修改范围
const workCommit = require('./workCommit')       // 0.88.0 R1：可验证的落盘提交协议

const TICK_MS = 60 * 1000          // 60s 一查
const FIRST_DELAY_MS = TICK_MS  // 静态待机立即可见，首个轻量检查在一分钟后
const COOLDOWN_MIN = 20            // 场间隔 20~60 分钟（轻量活动，比 autonomy 密些）
const COOLDOWN_MAX = 60
const DAILY_MAX = 8                // 桌面在场的常规自语场次上限，轻量展示不随之停摆
const SAY_MAX = 3                  // 一场最多几句自语
const NOTE_FILE = '小屏幕手记.md'
const NOTE_MAX_BYTES = 400 * 1024
function projectOutputTarget(space, relative) {
  try {
    if(!space||typeof relative!=='string'||!relative||path.isAbsolute(relative)||relative.includes('\0'))return{ok:false,reason:'unsafe-path'}
    const root=path.resolve(space),abs=path.resolve(root,relative),r=path.relative(root,abs)
    if(!r||path.isAbsolute(r)||r==='..'||r.startsWith('..'+path.sep))return{ok:false,reason:'unsafe-path'}
    const parts=r.split(path.sep);let cursor=root,missing=false
    if(fs.lstatSync(root).isSymbolicLink()||!fs.statSync(root).isDirectory())return{ok:false,reason:'unsafe-root'}
    for(let i=0;i<parts.length-1;i++){
      cursor=path.join(cursor,parts[i]);if(missing)continue
      try{const st=fs.lstatSync(cursor);if(st.isSymbolicLink()||!st.isDirectory())return{ok:false,reason:'unsafe-parent'}}catch(e){if(e?.code==='ENOENT'||e?.code==='ENOTDIR'){missing=true;continue}return{ok:false,reason:'path-read-failed'}}
    }
    if(missing)return{ok:true,abs,exists:false}
    try{const st=fs.lstatSync(abs);if(st.isSymbolicLink()||!st.isFile())return{ok:false,reason:'unsafe-target'};return{ok:true,abs,exists:true}}catch(e){if(e?.code==='ENOENT'||e?.code==='ENOTDIR')return{ok:true,abs,exists:false};return{ok:false,reason:'path-read-failed'}}
  }catch{return{ok:false,reason:'path-read-failed'}}
}
function projectOutputMatches(space,relative,evidence) {
  const target=projectOutputTarget(space,relative)
  if(!target.ok)return false
  if(!evidence?.exists)return !target.exists
  if(!target.exists)return false
  try{
    const current=require('./activity').artifactSnapshot(target.abs,space)
    return current.bytes===evidence.bytes&&current.sha256===evidence.sha256&&current.mtime===evidence.mtime
  }catch{return false}
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const rnd = (lo, hi) => lo + Math.floor(Math.random() * (hi - lo + 1))

/** 0.58.1 手记正文归一：chatStream 系返回 {content, toolResults}，只取 content。
 *  拿不到正文（空 / "[object Object]" 这类占位符）就返回 ''——**宁可这一轮不写，
 *  也不许把占位符记进她的本子**。见下方 sceneWrite 的实锤注释。 */
function noteBodyOf (r) {
  const s = String((r && typeof r === 'object' ? r.content : r) || '').trim()
  if (!s) return ''
  if (/^\[object [A-Za-z]+\]$/.test(s)) return ''
  return s
}

// A scene owns one route and (if applicable) a single cloud budget token.
// Admission denials are a courtesy yield when the user's presence/game/system
// state changes; they are not a failed writing attempt. Keep this classification
// at the writer boundary so every scene (note, phase and project) shares it.
const WRITING_YIELD_WHY = new Set([
  'writing-yield', 'human-return', 'user-talking', 'user-interrupt', 'game',
  'game-yield', 'resource-busy', 'busy', 'focused', 'user-sleep', 'sleep',
  'system-paused', 'cancelled', 'stopped', 'role-switch', 'activity-changed',
  'space-changed', 'presence-unknown', 'runtime-unavailable', 'writing-unavailable',
  'provider-unavailable', 'user-present', 'stage-unavailable', 'paused', 'locked',
  'input-unavailable', 'input-unknown', 'model-admission-unavailable', 'full-screen', 'fullscreen'
])
function writingYieldWhy (why) {
  const value = String(why || '').trim()
  if (value === 'local-4b-writing-unavailable') return 'writing-unavailable'
  if (WRITING_YIELD_WHY.has(value)) return value
  // localTalkTask prefixes route-level reasons in its result; do not let those
  // environmental reasons become a synthetic local-writing-paused failure.
  if (/^(?:local-4b-writing-)?(?:game(?:-yield)?|resource-busy|user-(?:talking|interrupt)|human-return|presence-unknown|system-paused|cancelled|stopped|provider-unavailable|writing-unavailable)$/.test(value)) return value.replace(/^local-4b-writing-/, '')
  return ''
}
function markWritingYield (ctx, why, gateDenied = false) {
  const value = gateDenied ? String(why || 'writing-yield').slice(0, 80) : writingYieldWhy(why)
  if (!value) return false
  ctx.interrupted = ctx.interrupted || value
  ctx.pausedNote = ctx.pausedNote || '当前写作在检查点先让位（' + value + '），此前进度保留'
  return true
}
async function writeUnit (ctx, args) {
  if (!ctx.writer) {
    markWritingYield(ctx, 'writing-unavailable')
    throw Error('writing-unavailable')
  }
  const signal = AbortSignal.any([ctx.controller.signal, args.signal].filter(Boolean))
  try { signal.throwIfAborted() } catch (e) { markWritingYield(ctx, ctx.interrupted || e?.message); throw e }
  // Remember every denial at its source. A writer may catch a denied admission
  // and return after the gate reopens; it still cannot adopt that output.
  const gateOf = args.runtimeAdmission || ctx.writingGate
  const runtimeAdmission = () => {
    const gate = gateOf?.() || { ok: false, why: 'writing-yield' }
    if (!gate.ok) markWritingYield(ctx, gate.why, true)
    return gate
  }
  const admitted = runtimeAdmission()
  if (!admitted.ok) throw Error('writing-yield')
  let r
  try {
    r = await ctx.writer.write({ ...args, signal, runtimeAdmission, taskKind: 'writing',
      onDelta: text => {
        const gate = ctx.writingGate()
        if (!signal.aborted && gate.ok && !ctx.interrupted) args.onDelta?.(text)
        else if (!gate.ok) markWritingYield(ctx, gate.why, true)
      } })
  } catch (error) {
    if (error?.code === 'WRITING_YIELD') markWritingYield(ctx, error.why, true)
    else markWritingYield(ctx, error?.message)
    // An adapter's transport wrapper must not hide a currently denied gate.
    runtimeAdmission()
    throw error
  }
  // A gate can close during the final provider chunk and reopen before the
  // promise resolves. The first observed yield still owns this write; never
  // let a late successful result cross the save boundary.
  if (ctx.interrupted) throw Error('writing-yield')
  try { signal.throwIfAborted() } catch (e) { markWritingYield(ctx, ctx.interrupted || e?.message); throw e }
  const finalGate = ctx.writingGate()
  if (!finalGate.ok) {
    markWritingYield(ctx, finalGate.why, true)
    throw Error('writing-yield')
  }
  if (r?.yielded === true) { markWritingYield(ctx, r.yieldWhy || r.reason, true); throw Error('writing-yield') }
  if (r && r.reason) {
    const why = writingYieldWhy(r.reason)
    if (why) { markWritingYield(ctx, why); throw Error('writing-yield') }
    throw new Error('local-4b-writing-' + String(r.reason).slice(0, 48))
  }
  if (r?.localTask && r.localTask.stopConfirmed !== true) throw new Error('local-4b-writing-stop-unconfirmed')
  if (r?.localTask?.finishReason && r.localTask.finishReason !== 'stop') throw new Error('local-4b-writing-output-incomplete')
  if (noteBodyOf(r).length > 12000) throw new Error('local-4b-writing-output-overflow')
  return r
}

function create (deps) {
  const cfgGet = deps.cfgGet || (() => ({}))
  const localFree = () => typeof deps.localFree === "function" ? deps.localFree() : cfgGet().talkFreeOn === true
  const log = deps.log || (() => { })
  /* 0.88.0 R4：随机源注入（偏好压制那 70% 要能被确定性复验，不许靠概率赌测试绿） */
  const rand = typeof deps.rand === 'function' ? deps.rand : Math.random
  const stage = deps.stage // main/stage.js 模块（注入以便测试）
  const llm = deps.llm
  const llmCfg = deps.llmCfg || (() => null)
  const wsDir = deps.wsDir || (() => '')
  const spaceDir = deps.spaceDir || (() => '')
  const sharedBlock = deps.sharedBlock || (() => '')   // 0.52.3 记忆接线（宿主注入，与主聊天链路同源）
  /* 0.87.0 主线 A1：跨天项目（她在写的那一件具体的事）。
     以前小屏的写字场完全不看 projects——每场都是往手记追加一段随笔，
     三场下来是三段互不相干的东西，不是「一个作品在推进」。
     取不到（测试/未接线）就退回原来的随笔模式，行为与 0.86.0 一致。 */
  const projectsOf = deps.projects || (() => null)
  function activeProject () {
    try {
      const pj = projectsOf()
      if (!pj || typeof pj.active !== 'function') return null
      const a = pj.active()
      return (a && a.title) ? a : null
    } catch { return null }
  }
  // 0.53.0 统一闸+占用：sleepQuiet/busy/gameOn 收口 sparkBus（原 isBusy/sleepQuiet/autonomyBusy 三闭包拼闸退役）
  const spark = deps.spark || require('./sparkBus').singleton
  // 0.82.0 任务书阶段 2：活动投影（唯一权威）。她「在小屏做了什么、做到哪」
  // 以前只活在 runSession 的局部 ctx 里，一场结束就蒸发，聊天侧完全看不见。
  // 这里包一层把工作区目录固定绑上，场景代码只写业务字段，不操心落盘路径。
  const actRaw = deps.activity || require('./activity')
  const actDir = () => { try { return wsDir() || '' } catch { return '' } }
  /* 0.86.0（第二轮 C3）：所有调用都可以显式带 dir —— 这一场开始时固定的那份工作区。
     不传才退回「现在的工作区」（old 行为）。在途活动跨角色切换时必须传。 */
  const act = {
    STALE_MS: actRaw.STALE_MS,
    current: (dir) => actRaw.current(dir || actDir()),
    begin: (o) => actRaw.begin(Object.assign({ dir: actDir(), now:()=>now() }, o || {})),
    step: (id, o) => actRaw.step(id, Object.assign({ dir: actDir(), now:()=>now() }, o || {})),
    finish: (id, o) => actRaw.finish(id, Object.assign({ dir: actDir(), now:()=>now() }, o || {}))
  }
  const say = deps.say // async (text) => rr —— 宿主接 sayNarration
  const waitVoiceDone = deps.waitVoiceDone || (() => Promise.resolve(true))
  const fetchImpl = deps.fetchImpl || globalThis.fetch
  const now = deps.now || (() => Date.now())
  const monoNow = deps.monotonicNow || (()=>performance.now())
  const sleepImpl = deps.sleep || ((ms) => new Promise((r) => setTimeout(r, ms)))
  let measuredCtx = null, preparing = null
  async function sleep (ms) {
    const ctx = measuredCtx, start = monoNow()
    try {
      if (deps.sleep || !ctx) return await sleepImpl(ms)
      await require('node:timers/promises').setTimeout(ms, null, { signal: ctx.controller.signal })
    } finally { if (ctx) ctx.intervalMs += Math.max(0, monoNow() - start) }
  }

  const st = {
    timer: null,
    running: false,
    epoch: 0,        // 0.86.0 C3：stop() 之后在途那一场不再改全局计数/下次时间
    nextAt: now() + FIRST_DELAY_MS,
    today: 0,
    lastKinds: [],   // 0.84.0：最近几场做了什么（避免连着三场同一个地方）
    dayKey: ''
  }

  function rollDay () {
    const k = new Date(now()).toDateString()
    if (k !== st.dayKey) { st.dayKey = k; st.today = 0 }
  }

  /** 深夜判断走注入的挂钟（测试桩可固定时刻——0.47.3 chatter 清醒闸挂钟老坑） */
  function night () {
    const h = new Date(now()).getHours()
    return h >= 23 || h < 5
  }

  function journal (row) {
    try {
      const ws = wsDir()
      if (!ws) return
      const dir = path.join(ws, 'pc', 'autonomy')
      fs.mkdirSync(dir, { recursive: true })
      fs.appendFileSync(path.join(dir, 'journal.jsonl'), JSON.stringify(Object.assign({ t: now() }, row)) + '\n')
    } catch { }
  }

  /* 0.84.0 阶段 4：打断优先级收口在这里。
     他开口/正在聊天 = 手上的活动让位（以前场景里只有 await sleep，一觉睡到底：
     主人在跟她说要紧事，小屏幕还在自顾自翻页，回过神来又冒一句上一场的自语）。
     分段睡，每 500ms 看一眼；让位时返回 false，场景自己收尾成 paused（进度留着）。 */
  const userBusy = deps.userBusy || (() => false)
  function userWantsMe () { try { return !!userBusy() } catch { return false } }
  function yieldForUser (ctx) {
    const gate = ctx ? workAllowed(ctx) : { ok: !userWantsMe(), why: 'user-talking' }
    if (gate.ok) return false
    if (ctx) {
      ctx.interrupted = ctx.interrupted || gate.why
      ctx.pausedNote = ctx.pausedNote || '当前活动在检查点让位（' + gate.why + '），此前进度保留'
    }
    return true
  }
  async function snooze (ms) {
    let left = Math.max(0, Number(ms) || 0)
    if (!left) return !yieldForUser(measuredCtx)
    let guard = 0
    while (left > 0 && guard++ < 600) {
      const step = Math.min(500, left)
      await sleep(step)
      left -= step
      if (yieldForUser(measuredCtx)) return false
    }
    return !yieldForUser(measuredCtx)
  }

  // Do not keep stage ownership while an interrupted display or audio
  // acknowledgement is outstanding. A late acknowledgement cannot revive it.
  async function waitNarration (ctx, result) {
    const signal = ctx.controller.signal
    let cancel
    const cancelled = new Promise(resolve => { cancel = () => resolve(null) })
    signal.addEventListener('abort', cancel, { once: true })
    if (signal.aborted) cancel()
    try { return await Promise.race([cancelled, result]) }
    finally { signal.removeEventListener('abort', cancel) }
  }

  /** 她自语一句：小屏幕底部回显 + sayNarration（气泡/低音量/字幕/入账）。一场限 SAY_MAX 句 */
  async function speak (text, ctx) {
    const t = String(text || '').trim()
    if (!t) return null
    if (yieldForUser(ctx)) return null
    if (!localFree() && (ctx?.said >= SAY_MAX || (!ctx?.away && st.today >= DAILY_MAX))) return null
    if (ctx?.interrupted) return null
    /* 0.89.0 E2：旁白不许声称身体做不到的现实动作（走出房间/端茶递水/拥抱…）。
       命中就整句咽回去——不改写她的台词，也不降低裁决标准；宁可少说，不穿帮。 */
    try {
      const hit = require('./bodyCap').claimsImpossible(t)
      if (hit) {
        log('[stage] 台词声称身体做不到的事（' + hit + '），这句咽回去：' + t.slice(0, 24))
        return null
      }
    } catch { }
    if(deps.expressionGate){
      const gate=deps.expressionGate()
      if(!gate.ok){
        if(['busy','focused','resource-busy'].includes(gate.why)&&deps.deferLine)deps.deferLine(t,ctx)
        return null
      }
    }
    /* 0.87.0 D2 / 0.88.0 R4：他说过「最近安静一点」→ 她的自语真的收着（活照做，话少说）。
       不是全静音：留三成，否则「少说」变成「永远不说」，那也不是他要的。
       场景判定与 chatter 同源（工作时段说的只在工作时段收着）。 */
    try {
      const pf = require('./interactionPref')
      const pv = pf.allows((ctx && ctx.ws) || wsDir(), 'proactive', Date.now(), { scene: activeScene() })
      if (pv.level === 'less' && rand() > 0.3) {
        log('[stage] 他要求安静一点（' + pv.scene + '），这句自语收着了：' + t.slice(0, 24))
        return null
      }
    } catch { }
    let rr = null
    ctx.heavy = true
    ctx.input = deps.inputSource?.snapshot()
    try {
      try {
        rr = await waitNarration(ctx, say(t, { speech: cfgGet().stageVoiceOn !== false, source: 'stage',
          sourceCurrent: () => !ctx.controller.signal.aborted && ctx.epoch === st.epoch }))
      } catch { }
      if (yieldForUser(ctx)) return null
      if (!rr || !(rr.displayed || rr.playbackStarted)) return rr
      ctx.said++
      stage.line(t)
      if (rr.speech && rr.seq) {
        // Keep the input guard through playback. A receipt may arrive after a real keypress.
        try { await waitNarration(ctx, waitVoiceDone(rr.seq, 20000)) } catch { }
        if (yieldForUser(ctx)) return null
        try {
          if (typeof deps.wasInterrupted === 'function' && deps.wasInterrupted(rr.seq)) {
            ctx.said = SAY_MAX
            ctx.interrupted = ctx.interrupted || 'user-interrupt'
            return null
          }
        } catch { }
        return rr
      }
    } finally { ctx.heavy = false }
    await sleep(1800) // 气泡纯展示：留点阅读时间再推进
    return rr
  }

  /** LLM 一小句自语（chatOnce：本地优先，8s 超时——慢了就让她安静干活） */
  async function quickLine (prompt, ctx) {
    if (yieldForUser(ctx) || (!ctx.away && !localFree() && st.today >= DAILY_MAX)) return ''
    const c = llmCfg() || {}
    if (!llm || (!localFree() && (!c || !c.baseUrl || !c.model || !c.apiKey))) return ''
    try {
      // 0.54.1 真机实锤（11-10 21:20/21:35 两场 bili 只演不说话）：云端 deepseek-flash
      // 是思考模型，max_tokens 120 全烧在 reasoning_content（usage 实证 reasoning_tokens=120），
      // 正文一字未出 finish=length；chatOnceImpl 的 3 倍重试（360）也不够思考用，照样空——
      // quickLine 静默返回 ''，台词整条跳过。修=预算提到思考模型够用（800，重试上限也够）、
      // 超时放宽到 20s（思考要几秒）；空回复显形日志（静默成功没法分诊，老教训）。
      const _tw = performance.now() // 0.94.1 F03：模型等待时长入 ctx（等待≠有效投入）
      ctx.heavy = true
      ctx.input = deps.inputSource?.snapshot()
      const out = await llm.chatOnce({
        signal: ctx.controller.signal,
        baseUrl: c.baseUrl, apiKey: c.apiKey, model: c.model,
        temperature: 0.9, maxTokens: 800, timeoutMs: 20000,
        messages: [
          { role: 'system', content: [(c.replyLang === 'ja' ? '日本語で' : '用中文') + '、一人称で短く。地の文のみ、記号や【】<>は禁止。',
            typeof deps.selfBlock === 'function' ? deps.selfBlock() : ''].filter(Boolean).join('\n') },
          { role: 'user', content: prompt + '\n（自分に言い聞かせるような独り言をひとつ、25字以内で）' }
        ]
      })
      if (ctx && typeof ctx === 'object') ctx.waitMs = (ctx.waitMs || 0) + (monoNow() - _tw)
      if (yieldForUser(ctx)) return ''
      const line = String(out || '').trim().replace(/^["「『]+|["」』]+$/g, '').slice(0, 60)
      if (!line) log('[stage] 台词为空（模型空回/思考烧光预算），本场自语跳过')
      return line
    } catch (e) {
      log('[stage] 自语生成失败（静默跳过）: ' + String(e && e.message).slice(0, 80))
      return ''
    } finally { ctx.heavy = false }
  }

  /* ---------------- 场景①刷B站（真实热门数据） ---------------- */

  async function fetchBiliPopular (ctx) {
    const url = 'https://api.bilibili.com/x/web-interface/popular?ps=24'
    const res = await fetchImpl(url, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36',
        Referer: 'https://www.bilibili.com/'
      },
      signal: AbortSignal.any([AbortSignal.timeout(10000), ctx.controller.signal])
    })
    const j = await res.json()
    if (!j || j.code !== 0 || !j.data || !Array.isArray(j.data.list)) throw new Error('bili popular HTTP ' + (j && j.code))
    return j.data.list.map((v, i) => ({
      i,
      bvid: v.bvid || '',
      title: String(v.title || '').replace(/<[^>]+>/g, ''),
      owner: String(v.owner && v.owner.name || ''),
      play: Number(v.stat && v.stat.view || 0),
      danmaku: Number(v.stat && v.stat.danmaku || 0),
      desc: String(v.desc || '').slice(0, 80)
    }))
  }

  const fmtPlay = (n) => n >= 10000 ? (n / 10000).toFixed(1) + '万' : String(n)
  const toItems = (list, selIdx) => list.map((v, k) => ({
    i: v.i != null ? v.i : k,
    bvid: v.bvid, title: v.title, sel: k === selIdx,
    meta: (v.owner ? v.owner + ' · ' : '') + fmtPlay(v.play || 0) + '播放'
  }))

  async function sceneBili (ctx) {
    ctx.heavy = true
    const list = await fetchBiliPopular(ctx)
    ctx.heavy = false
    if (yieldForUser(ctx)) return ''
    log('[stage] B站热门拉到 ' + list.length + ' 条')
    const first = list.slice(0, 6)
    stage.scene({ kind: 'bili', title: '正在看B站热门', items: toItems(first) })
    stage.thinking('正在刷热门…')
    if (!(await snooze(6000))) { ctx.interrupted = ctx.interrupted || 'user-talking'; ctx.pausedNote = ctx.pausedNote || '这一场做到一半被叫停（没有落盘的新东西，下一次重新开）'; return '' }
    // 往下滚一屏
    stage.scene({ kind: 'bili', title: '正在看B站热门', items: toItems(list.slice(6, 12)) })
    stage.thinking('往下翻了翻…')
    if (!(await snooze(5000))) { ctx.interrupted = ctx.interrupted || 'user-talking'; ctx.pausedNote = ctx.pausedNote || '这一场做到一半被叫停（没有落盘的新东西，下一次重新开）'; return '' }
    // 挑一个「点开」看看简介
    const pick = list[rnd(0, Math.min(11, list.length - 1))]
    stage.scene({ kind: 'bili', title: '正在看B站热门', items: toItems(list.slice(0, 12), list.indexOf(pick)) })
    stage.thinking('「' + pick.title.slice(0, 18) + '」好像有意思…')
    /* 0.82.0 感知深度：这一场只翻了列表、看了标题和简介，**没点开视频**。
       投影里必须写 depth='listed'，否则聊天里她会把「看到个标题」说成「看了个视频」。 */
    try {
      act.step(ctx.aid, { dir: ctx.dir,
        text: '刷 B 站热门，停在《' + pick.title.slice(0, 24) + '》（UP：' + pick.owner + '）',
        nextStep: '接着往下翻，或者挑一个真的点开看',
        depth: 'listed',
        sourceEventIds: ['stage:bili:' + (pick.bvid || pick.i)]
      })
    } catch { }
    const line = await quickLine('我在刷B站热门，看到这个视频：《' + pick.title + '》（UP:' + pick.owner + '，' + fmtPlay(pick.play) + '播放）简介：' + pick.desc, ctx)
    if (line) await speak(line, ctx)
    if (!(await snooze(6000))) { ctx.interrupted = ctx.interrupted || 'user-talking'; ctx.pausedNote = ctx.pausedNote || '这一场做到一半被叫停（没有落盘的新东西，下一次重新开）'; return '' }
    return '刷了会儿B站热门，停在《' + pick.title.slice(0, 24) + '》'
  }

  /* ---------------- 场景②翻自己的文件夹（真实文件） ---------------- */

  function listSpaceFiles (dir = spaceDir()) {
    if (!dir) return []
    let names = []
    try { names = fs.readdirSync(dir) } catch { return [] }
    const out = []
    for (const n of names) {
      if (!/\.(md|txt|log)$/i.test(n)) continue
      try {
        const p = path.join(dir, n)
        const stt = fs.statSync(p)
        if (!stt.isFile()) continue
        out.push({ name: n, path: p, size: stt.size, mtime: stt.mtimeMs })
      } catch { }
    }
    out.sort((a, b) => b.mtime - a.mtime)
    return out.slice(0, 6)
  }

  function saveMaterialResult (ctx, result) {
    if (yieldForUser(ctx)) return false
    try {
      const saved = actRaw.noteMaterialResult(ctx.aid, { dir: ctx.dir, now: now(),
        sourceSha256: ctx.material.sha256, ...result })
      if (saved) return true
    } catch { }
    ctx.failed = 'material-result-save-failed'
    return false
  }

  // 选择、预览后、收尾均核对同一来源。读回执已持久化后，来源变化只能阻止
  // 本场完成，不能将已经发生的阅读改写为失败或消耗一次新的重试。
  function checkedMaterial (ctx) {
    if (yieldForUser(ctx)) return null
    let actual
    try { actual = readMaterial(ctx.space, ctx.material.relative) } catch { }
    if (activityPick.materialSourceSame(actual, ctx.material)) return actual
    ctx.failed = actual ? 'source-revision-changed' : 'source-unavailable'
    if (!ctx.readRecorded) saveMaterialResult(ctx, { status: 'blocked', reason: ctx.failed })
    return null
  }

  async function sceneFiles (ctx) {
    const files = ctx.material ? [{ name: ctx.material.relative, path: path.join(ctx.space, ctx.material.relative), size: ctx.material.bytes, mtime: ctx.material.mtime }]
      : listSpaceFiles(ctx.space)
    if (!files.length) return '' // 地盘空着：换别的场景
    stage.scene({
      kind: 'files',
      title: '在翻自己的文件夹',
      items: files.map((f) => ({ name: f.name, size: f.size >= 1024 ? (f.size / 1024).toFixed(1) + 'KB' : f.size + 'B' }))
    })
    stage.thinking(ctx.material ? '看看这份材料的开头…' : '看看自己写过什么…')
    if (!(await snooze(5000))) { ctx.interrupted = ctx.interrupted || 'user-talking'; ctx.pausedNote = ctx.pausedNote || '这一场做到一半被叫停（没有落盘的新东西，下一次重新开）'; return '' }
    // 打开最近写的那份读一段
    const f = files[0]
    let body = ''
    if (ctx.material) {
      const actual = checkedMaterial(ctx)
      if (!actual) return ''
      body = actual.body.slice(0, 600)
    } else {
      try { body = fs.readFileSync(f.path, 'utf8').slice(0, 600) } catch { }
    }
    if (!body) return ''
    if (ctx.material && yieldForUser(ctx)) return ''
    stage.fileView({ name: f.name, body })
    stage.thinking((ctx.material ? '在读《' : '重读《') + f.name + '》…')
    if (ctx.material && !checkedMaterial(ctx)) return ''
    // 只读了开头 600 字 → depth='skimmed'（读过，但没读完整份）
    try {
      const stepped = act.step(ctx.aid, { dir: ctx.dir,
        text: '打开并读了《' + f.name + '》的开头摘录（文件内容不证明作者亲历）',
        nextStep: ctx.material ? '核对开头摘录的来源和阅读记录' : '把剩下没看完的部分看完',
        artifactRef: { path: f.path, bytes: f.size, mtime: f.mtime },
        depth: 'skimmed',
        sourceEventIds: ['stage:files:' + f.name]
      })
      if (ctx.material && !stepped) { ctx.failed = 'material-step-save-failed'; return '' }
    } catch { if (ctx.material) { ctx.failed = 'material-step-save-failed'; return '' } }
    if (ctx.material) {
      if (!saveMaterialResult(ctx, { status: 'read', readChars: body.length })) return ''
      ctx.readRecorded = true
    }
    const line = await quickLine('【实际数字活动】打开并读了文件《' + f.name + '》的开头。\n【作品正文摘录（不是作者亲历）】\n' + body.slice(0, 160) +
      '\n可以自然谈这段作品的表达或想法；正文只证明文件里写了这些字，不证明我真实做过其中的动作、身处其中的环境或拥有其中的物品，不把虚构故事变成自己的经历。', ctx)
    if (line) await speak(line, ctx)
    if (!(await snooze(6000))) { ctx.interrupted = ctx.interrupted || 'user-talking'; ctx.pausedNote = ctx.pausedNote || '这一场做到一半被叫停（没有落盘的新东西，下一次重新开）'; return '' }
    return ctx.material ? '读了《' + f.name + '》的开头摘录（不表示全文读完）' : '翻了翻自己的文件夹，重读了《' + f.name + '》'
  }

  /* ---------------- 场景③写字（真实落盘，按场限额） ---------------- */

  async function readMasterNote () {
    try {
      const cc = cfgGet().cocreate
      if (!cc || cc.on === false || !cc.file) return ''
      return fs.readFileSync(cc.file, 'utf8').slice(0, 1200)
    } catch { return '' }
  }

  function ownsActivity (ctx, p) {
    if (!p) return false
    // A writing checkpoint can become model input. It needs positive identity
    // in production. Older lightweight activities can lack an owner field.
    if (deps.writer && p.kind === 'write') return p.roleId === ctx.roleId && p.workspace === ctx.dir
    return (!p.roleId || p.roleId === ctx.roleId) && (!p.workspace || p.workspace === ctx.dir)
  }
  function currentRun (ctx) {
    const p = act.current(ctx.dir)
    return ownsActivity(ctx, p) && p.activityId === ctx.aid && p.status === 'running'
  }
  function workScopeAllowed(ctx, poll = false){
    if (ctx.controller?.signal.aborted) return { ok:false, why:ctx.interrupted || 'cancelled' }
    if (ctx.input && (ctx.away || ctx.scene === 'write' || ctx.heavy) && deps.inputSource.snapshot().humanSeq > ctx.input.humanSeq) return { ok:false, why:'human-return' }
    if(ctx.epoch!==undefined&&ctx.epoch!==st.epoch)return{ok:false,why:st.invalidationWhy||'stopped'}
    if(ctx.roleId!==String(deps.roleId?.()||'')||ctx.dir!==wsDir())return{ok:false,why:'role-switch'}
    if(ctx.material && ctx.space !== spaceDir())return{ok:false,why:'space-changed'}
    if(cfgGet().petPaused===true||cfgGet().stageOn===false)return{ok:false,why:'system-paused'}
    if (!poll && ctx.aid && !currentRun(ctx)) return {ok:false,why:'activity-changed'}
    if(userWantsMe())return{ok:false,why:'user-talking'}
    return{ok:true}
  }
  function workAllowed(ctx, poll = false){
    const scope=workScopeAllowed(ctx, poll);if(!scope.ok)return scope
    try{
      const gates=spark.readGates?.()||{}
      if(gates.gameOn || gates.sleepQuiet || gates.busy)return{ok:false,why:gates.gameOn?'game':gates.busy?'user-talking':'user-sleep'}
      if(deps.workGate)return deps.workGate({running:ctx.localTaskPhase===true})||{ok:false,why:'presence-unknown'}
      return{ok:true}
    }catch{return{ok:false,why:'presence-unknown'}}
  }
  const shaOf = text => require('node:crypto').createHash('sha256').update(text).digest('hex')
  function noteGrounding(ctx,p) {
    const saved=p?.workPlan?.grounding
    if(saved&&(typeof saved.evidence!=='string'||shaOf(saved.evidence)!==saved.sha256)){
      ctx.failed='grounding-snapshot-invalid';return null
    }
    // A restored source snapshot retains its original scope and source times.
    // Legacy mixed evidence is reference material only, never a new observation.
    const loaded = writingProvenance.read(saved?.evidence, {roleId:ctx.roleId,workspace:ctx.dir})
    if (!loaded.ok && loaded.reason !== 'legacy-untyped-evidence') {ctx.failed='grounding-snapshot-invalid';return null}
    const bundle = loaded.ok ? loaded.bundle : writingProvenance.legacyBundle(saved?.evidence || '', {
      roleId:ctx.roleId,workspace:ctx.dir,capturedAt:Number(saved?.at)||now()
    })
    return {mode:'personal-note',roleId:ctx.roleId,workspace:ctx.dir,sourceBundle:bundle,evidence:writingProvenance.serialize(bundle)}
  }
  function captureNoteGrounding (ctx, {memo,flow,masterNote,prevNotes,nowBlock}) {
    const capturedAt=now(), scope={roleId:ctx.roleId,workspace:ctx.dir,capturedAt}
    const quotedMaterials=[]
    // All external shared sources remain quotes, even if their text labels itself
    // "real". Only this host's operation/time adapters create actor evidence.
    const supplied=typeof deps.writingSources==='function'?deps.writingSources():null
    if(supplied&&Array.isArray(supplied.sources))quotedMaterials.push(...supplied.sources)
    else if(memo)quotedMaterials.push({kind:'legacy-mixed',subject:'unknown',domain:'reported',sourceAt:null,content:memo,ref:'sharedBlock'})
    const selfContext = typeof deps.selfBlock === 'function' ? String(deps.selfBlock() || '') : ''
    if (selfContext) quotedMaterials.push({kind:'character-state',subject:ctx.roleId,domain:'reported',sourceAt:capturedAt,content:selfContext,ref:'self.promptBlock'})
    if(flow)quotedMaterials.push({kind:'activity-report',subject:ctx.roleId,domain:'reported',sourceAt:null,content:flow,ref:'dayflow'})
    if(masterNote)quotedMaterials.push({kind:'user-document',subject:'user',domain:'document',sourceAt:null,content:masterNote,ref:String(cfgGet().cocreate?.file||'shared-note')})
    if(prevNotes)quotedMaterials.push({kind:'character-work',subject:ctx.roleId,domain:'document',sourceAt:null,content:prevNotes,ref:path.join(ctx.space,NOTE_FILE)})
    const bundle=writingProvenance.createBundle({...scope,quotedMaterials,actorEvidence:[
      {kind:'host-operation',subject:ctx.roleId,domain:'digital-operation',sourceAt:capturedAt,content:'【当前真实活动】正在电脑上的小屏幕写数字手记。',ref:ctx.aid},
      {kind:'host-time',subject:ctx.roleId,domain:'time',sourceAt:capturedAt,content:nowBlock,ref:'host-clock'}
    ]})
    return {mode:'personal-note',roleId:ctx.roleId,workspace:ctx.dir,sourceBundle:bundle,evidence:writingProvenance.serialize(bundle)}
  }
  function checkNote(ctx,text,spec) {
    if(!spec)return false
    const verdict=localGrounding.validate(text,spec)
    if(verdict.ok)return true
    ctx.failed=verdict.reason||'unsupported-detail'
    log('[stage] 本次手记有未经材料支持的细节，保留此前检查点：'+(verdict.claims||[]).map(x=>x.kind).join('、'))
    return false
  }
  function phaseDelay(p, phase, chars) {
    const expected = Math.max(1, Number(p.workPlan.expectedMs) || 0)
    if (p.kind === 'cook') return expected / 3
    const shares = { draft: 0.6, reread: 0.2, revise: 0.15, close: 0.05 }
    return expected * (shares[phase] || 0) * (chars == null ? 1 : Math.min(1, chars / p.workPlan.targetChars))
  }
  function awaitNext(ctx, p) {
    ctx.incomplete = true
    ctx.nextAt = Math.max(now() + TICK_MS, Number(p?.workPlan?.nextAt) || 0)
    ctx.pausedNote = '这段进展已保存，歇一会儿再继续' 
    return ''
  }
  async function phaseModel(ctx, messages, options = {}) {
    if (yieldForUser(ctx)) return ''
    const start = monoNow()
    try {
      const result = await writeUnit(ctx, { maxTokens: 2048, ...options, messages })
      if (yieldForUser(ctx)) return ''
      return noteBodyOf(result)
    } catch (e) {
      if (!ctx.interrupted) { ctx.failed = ctx.failed || 'gen-failed'; ctx.failNote = ctx.failNote || String(e.message).slice(0, 100) }
      return ''
    } finally { ctx.waitMs += Math.max(0, monoNow() - start) }
  }
  function recordPhase(ctx, p, phase, extra = {}) {
    const nextAt = now() + phaseDelay(p, phase)
    const saved = actRaw.notePhase(ctx.aid, { dir: ctx.dir, phase, now: now(), nextAt,
      inputSha256: p.workPlan.phases?.at(-1)?.outputSha256 || p.workPlan.draftBaseSha256 || shaOf(''),
      outputSha256: act.current(ctx.dir)?.artifactRef?.sha256,
      activeMs:Math.max(0,monoNow()-ctx.phaseStartMono-ctx.waitMs-ctx.intervalMs),modelWaitMs:ctx.waitMs,...extra })
    if (!saved) { ctx.failed = 'phase-save-failed'; return null }
    ctx.progressed = true; return saved
  }
  function claimContext(ctx,p,unit,grounding,revision=p.workPlan.claimRevision??0){
    return writingClaimReview.createContext({body:unit,sourceBundle:grounding.sourceBundle,
      roleId:ctx.roleId,workspace:ctx.dir,activityId:ctx.aid,revision})
  }
  function savedClaimReview(ctx,p,unit,grounding,receipt=p.workPlan.claimReview,revision=p.workPlan.claimRevision??0){
    try{return writingClaimReview.validateAggregateReceipt(receipt,claimContext(ctx,p,unit,grounding,revision))}
    catch{return{ok:false,formatValid:false,reason:'claim-review-binding-invalid'}}
  }
  async function reviewClaims(ctx,p,unit,grounding,revision=p.workPlan.claimRevision??0){
    const context=claimContext(ctx,p,unit,grounding,revision),results=[]
    const progress = p.workPlan.claimProgress
    const saved = progress?.receipts || []
    const windows = writingClaimReview.windows(context,{maxChars:1000}).flatMap(window => {
      if ((!ctx.writer?.cloud && !progress) || window.unitIds.length <= 10) return [window]
      const parts = []
      for (let i = 0; i < window.unitIds.length; i += 10) parts.push(writingClaimReview.windowOf(context,window.unitIds.slice(i,i+10)))
      return parts
    })
    if (progress && (progress.revision !== revision || progress.artifact !== p.artifactRef?.sha256 ||
        !Array.isArray(saved) || saved.length > windows.length)) { ctx.failed='review-checkpoint-invalid';return null }
    for(const [index,window] of windows.entries()){
      if (index < saved.length) {
        const prior = writingClaimReview.validateReceipt(saved[index],window)
        if (!prior.formatValid || !prior.coverageKnown) { ctx.failed='review-checkpoint-invalid';return null }
        results.push(prior)
        continue
      }
      if (ctx.writer?.remaining?.() === 0) {
        ctx.incomplete = true
        ctx.pausedNote = '这几段的来源已核对，下一场从余下的段落继续'
        return null
      }
      const text=await phaseModel(ctx,writingClaimReview.renderObjectPrompt(window),{temperature:0.1,jsonMode:true,
        jsonSchema:writingClaimReview.objectPartsWireSchema(window)})
      if(!text)return null
      const parsed=writingClaimReview.parseReview(text,window)
      if(!parsed.formatValid||!parsed.coverageKnown){ctx.failed=parsed.reason||'review-format-invalid';return null}
      results.push(parsed)
      if (ctx.writer?.cloud && index + 1 < windows.length) {
        if (yieldForUser(ctx)) return null
        const checkpoint = actRaw.checkpointReview(ctx.aid, {dir:ctx.dir, now:now(), revision,
          receipts:results.map(r=>r.receipt), correction:revision > (p.workPlan.claimRevision??0) && !p.workPlan.pendingPhase ? unit : null})
        if (!checkpoint) { ctx.failed='review-checkpoint-save-failed';return null }
      }
    }
    const reviewed=writingClaimReview.aggregate(context,results)
    if(!reviewed.formatValid||!reviewed.coverageKnown){ctx.failed=reviewed.reason||'review-coverage-invalid';return null}
    return reviewed
  }
  function reviewFinding(reviewed){
    const receipts=reviewed.receipt.receipts
    const issue=reviewed.receipt.issues[0],editorial=receipts.map(r=>r.editorial).find(r=>r?.noIssues===false)
    return{finding:issue?.quote||editorial?.quote||'',reason:[...reviewed.receipt.issues.map(x=>x.reason+': '+x.explanation),
      ...receipts.map(r=>r.editorial?.reason).filter(Boolean)].join('；').slice(0,2000)||'逐句来源归属及编辑检查完成'}
  }
  function preserveReviewCandidate(ctx,p,{body,nextUnit,reviewed,revision,reason}){
    const scoped=workfile.replaceScoped(body,p.workPlan.chunks,nextUnit)
    const saved=scoped.ok&&actRaw.noteReviewCandidate?.(ctx.aid,{dir:ctx.dir,next:scoped.next,chunks:scoped.chunks,
      claimReview:reviewed?.receipt||null,claimRevision:revision,reason:reason||ctx.failed||'source-review-unresolved',now:now()})
    if(!saved){ctx.failed='review-candidate-save-failed';return false}
    ctx.failed='source-review-unresolved';return true
  }
  function resolveRevision(ctx,p){
    const pending=p.workPlan.pendingPhase,file=p.artifactRef?.path
    if(!pending||!file)return null
    const candidate=workfile.scopedBody(pending.next,pending.chunks)
    if(candidate===null){ctx.failed='work-scope-invalid';return null}
    const grounding=noteGrounding(ctx,p)
    if(!checkNote(ctx,candidate,grounding))return null
    if(pending.sourceReviewVersion!==1||!savedClaimReview(ctx,p,candidate,grounding,pending.claimReview,pending.claimRevision).ok){ctx.failed='source-review-required';return null}
    const before=readWorkFile(file),sha=shaOf(before)
    if(![pending.beforeSha256,pending.afterSha256].includes(sha)||shaOf(pending.next)!==pending.afterSha256){ctx.failed='phase-artifact-conflict';return null}
    const gate=workAllowed(ctx);if(!gate.ok){ctx.interrupted=gate.why;return null}
    if(sha===pending.beforeSha256){
      const committed=workCommit.commit({abs:file,before,next:pending.next,io:deps.workIo})
      if(!committed.ok){ctx.failed='save-failed';return null}
    }
    const projected=act.step(ctx.aid,{dir:ctx.dir,artifactRef:actRaw.artifactSnapshot(file,ctx.space),depth:'written',text:'按重读发现修改了本次手记'})
    if(!projected){ctx.failed='phase-save-failed';return null}
    return recordPhase(ctx,projected,'revise',{changed:true,reason:pending.reason,chunks:pending.chunks,modelWaitMs:pending.modelWaitMs,activeMs:pending.activeMs,
      sourceReviewVersion:1,claimReview:pending.claimReview,claimRevision:pending.claimRevision})
  }
  function correctionReady (p) {
    const plan = p.workPlan, progress = plan.claimProgress, attempt = plan.correctionAttempt
    return attempt?.status === 'started' && typeof progress?.correction === 'string' && !!progress.correction &&
      progress.correctionSha256 === shaOf(progress.correction) && progress.revision === (plan.claimRevision ?? 0) + 1 &&
      progress.artifact === p.artifactRef?.sha256 && attempt.beforeSha256 === progress.artifact && attempt.claimRevision === progress.revision
  }
  function blockedDraft (p) {
    const plan = p?.workPlan
    if (!plan || p.goal?.type === 'project') return false
    if (plan.reviewCandidate || plan.legacySourceReviewBlocked || plan.pendingPhase?.status === 'needs-review') return true
    if (plan.pendingPhase) return false
    if (plan.phases?.length === 2 && plan.correctionAttempt && !correctionReady(p)) return true
    return ['review-checkpoint-invalid','source-review-required','source-review-unresolved','grounding-snapshot-invalid'].includes(p.pauseWhy)
  }
  async function reviewNote(ctx, p) {
    if(!actRaw.claimReviewContract?.(p)?.valid){ctx.failed='source-review-required';return ''}
    if(p.workPlan.reviewCandidate||p.workPlan.legacySourceReviewBlocked){ctx.failed='source-review-unresolved';return ''}
    if(p.workPlan.pendingPhase){
      const pending=p.workPlan.pendingPhase
      if(pending.status==='needs-review'){ctx.failed='source-review-unresolved';return ''}
      if(pending.sourceReviewVersion!==1){
        // Old crash recovery already owns these exact candidate bytes. Review
        // that candidate once; never regenerate it or commit an unreviewed body.
        const contract=actRaw.claimReviewContract?.(p)
        if(!contract||!contract.valid||contract.required||pending.claimReviewAttempted){ctx.failed='source-review-required';return ''}
        const candidate=workfile.scopedBody(pending.next,pending.chunks),grounding=noteGrounding(ctx,p)
        if(candidate===null||!grounding){ctx.failed=ctx.failed||'work-scope-invalid';return ''}
        const revision=(p.workPlan.claimRevision??0)+1
        let reviewed=null
        if(checkNote(ctx,candidate,grounding))reviewed=await reviewClaims(ctx,p,candidate,grounding,revision)
        if(ctx.interrupted || ctx.incomplete)return ''
        const attached=actRaw.attachPendingClaimReview?.(ctx.aid,{dir:ctx.dir,sourceReviewVersion:1,claimReview:reviewed?.receipt||null,
          claimRevision:revision,reviewFailure:ctx.failed||reviewed?.reason||'source-review-unresolved',now:now()})
        if(!attached){ctx.failed='phase-save-failed';return ''}
        if(!reviewed?.ok){ctx.failed='source-review-unresolved';return ''}
        p=attached
      }
      const saved=resolveRevision(ctx,p);return saved?awaitNext(ctx,saved):''
    }
    if (!actRaw.artifactValid(p.artifactRef)) { ctx.failed = 'artifact-stale'; return '' }
    if(p.workPlan.phases.at(-1)?.outputSha256!==p.artifactRef.sha256){ctx.failed='phase-artifact-conflict';return ''}
    const body = fs.readFileSync(p.artifactRef.path, 'utf8'), unit = workfile.scopedBody(body, p.workPlan.chunks)
    if (unit === null) { ctx.failed = 'work-scope-invalid'; return '' }
    const grounding=noteGrounding(ctx,p)
    if(!checkNote(ctx,unit,grounding))return ''
    const phases = p.workPlan.phases || [], phase = ['draft','reread','revise','close'][phases.length]
    // Pending/reviewCandidate recovery above has priority. A reserved corrective
    // generation without either durable candidate cannot be repeated after a
    // malformed answer, cancellation, provider failure or process crash.
    const progress = p.workPlan.claimProgress
    const correction = progress?.correction
    if (phase==='revise' && p.workPlan.correctionAttempt && !correctionReady(p)) {ctx.failed='correction-attempt-unresolved';return ''}
    // Legacy reread verdicts have no source coverage. Review unchanged bytes
    // once and persist that result without inventing a new artifact or phase.
    if(phases.length>=2&&p.workPlan.sourceReviewVersion!==1){
      const contract=actRaw.claimReviewContract?.(p)
      if(!contract||!contract.valid||contract.required){ctx.failed='source-review-required';return ''}
      const reviewed=await reviewClaims(ctx,p,unit,grounding)
      if(!reviewed)return ''
      if(readWorkFile(p.artifactRef.path)!==body){ctx.failed='artifact-conflict';return ''}
      const saved=actRaw.noteClaimReview?.(ctx.aid,{dir:ctx.dir,sourceReviewVersion:1,claimReview:reviewed.receipt,claimRevision:p.workPlan.claimRevision??0,now:now()})
      if(!saved){ctx.failed='phase-save-failed';return ''}
      if(!reviewed.ok){ctx.failed='source-review-unresolved';return ''}
      p=saved
    }
    if(phases.length>=2){
      const reviewed=savedClaimReview(ctx,p,unit,grounding)
      if(!reviewed.formatValid||!reviewed.coverageKnown||(phase!=='revise'&&!reviewed.ok)){ctx.failed='source-review-unresolved';return ''}
    }
    if (!phase) {
      if (actRaw.completeEvidence(p, now())) { ctx.completionEvidence = { type: 'work-unit-complete', source: 'saved-phase-receipts', version: 2 }; return '这一篇手记已完成起稿、重读、修改取舍和收尾' }
      return awaitNext(ctx, p)
    }
    stage.fileView({name: path.basename(p.artifactRef.path), body: unit.slice(0, 2400)})
    if (phase === 'reread') {
      const reviewed=await reviewClaims(ctx,p,unit,grounding)
      if(!reviewed)return ''
      if (readWorkFile(p.artifactRef.path) !== body) { ctx.failed = 'artifact-conflict'; return '' }
      const finding=reviewFinding(reviewed)
      const saved = recordPhase(ctx, p, phase, {...finding,noIssues:reviewed.ok,sourceReviewVersion:1,
        claimReview:reviewed.receipt,claimRevision:p.workPlan.claimRevision??0,checks:['本次正文逐句覆盖与来源领域已检查，语义分类仍为模型判断']})
      return saved ? awaitNext(ctx, saved) : ''
    }
    if (phase === 'revise') {
      const review = phases.find(x => x.phase === 'reread')
      let nextUnit = unit, reason = review.reason
      if (!review.noIssues && correction) nextUnit = correction
      else if (!review.noIssues) {
        const reserved=actRaw.noteCorrectionAttempt?.(ctx.aid,{dir:ctx.dir,status:'started',now:now()})
        if(!reserved){ctx.failed='correction-attempt-save-failed';return ''}
        const plan = workfile.planOf({body:unit,stage:'revise',found:'「'+review.finding+'」'})
        const text = await phaseModel(ctx, [
          {role:'system',content:plan.mode==='full'?'依据重读发现修改完整正文，直接输出修改后全文，不输出标题或说明。':'只输出【找】原文片段\n【换】修改后的片段，不修改窗口外内容。'},
          {role:'user',content:writingProvenance.render(grounding.sourceBundle)+'\n作者经历只可依据作者证据的对应领域；引用材料只证明原话和原文。不要把原文、故事或他人的经历变成作者亲历。\n发现：'+review.finding+'；理由：'+review.reason+'\n原文：\n'+plan.visible}])
        if (!text) return ''
        const rejectCorrection=why=>{
          const saved=actRaw.noteCorrectionAttempt?.(ctx.aid,{dir:ctx.dir,status:'invalid-output',raw:text,reason:why,now:now()})
          ctx.failed=saved?why:'correction-attempt-save-failed'
          return ''
        }
        if (plan.mode === 'full') {
          const checked = workfile.checkFull(text, unit)
          if (!checked.ok) return rejectCorrection('revision-invalid')
          nextUnit = text
        } else {
          const parsed = workfile.readPatch(text), changed = parsed.ok && workfile.applyPatch(unit, parsed.patch)
          if (!changed?.ok) return rejectCorrection('revision-invalid')
          nextUnit = changed.next
        }
        if (unit === nextUnit) return rejectCorrection('revision-no-change')
      }
      if(!checkNote(ctx,nextUnit,grounding)){
        if(!review.noIssues)preserveReviewCandidate(ctx,p,{body,nextUnit,revision:(p.workPlan.claimRevision??0)+1,reason:ctx.failed})
        return ''
      }
      if (!workAllowed(ctx).ok) { ctx.interrupted = workAllowed(ctx).why; return '' }
      const scoped = review.noIssues ? {ok:true,next:body,chunks:p.workPlan.chunks} : workfile.replaceScoped(body, p.workPlan.chunks, nextUnit)
      if (!scoped.ok) { ctx.failed = scoped.why; return '' }
      if(!review.noIssues){
        const revision=(p.workPlan.claimRevision??0)+1,reviewed=await reviewClaims(ctx,p,nextUnit,grounding,revision)
        if(ctx.incomplete || ctx.interrupted)return ''
        if(!reviewed||!reviewed.ok){preserveReviewCandidate(ctx,p,{body,nextUnit,reviewed,revision,reason:ctx.failed||reviewed?.reason});return ''}
        if(readWorkFile(p.artifactRef.path)!==body){ctx.failed='artifact-conflict';return ''}
        const prepared=actRaw.stageRevision(ctx.aid,{dir:ctx.dir,next:scoped.next,chunks:scoped.chunks,reason,now:now(),modelWaitMs:ctx.waitMs,activeMs:Math.max(0,monoNow()-ctx.phaseStartMono-ctx.waitMs-ctx.intervalMs),
          sourceReviewVersion:1,claimReview:reviewed.receipt,claimRevision:revision})
        if(!prepared){ctx.failed='phase-save-failed';return ''}
        const saved=resolveRevision(ctx,prepared)
        return saved?awaitNext(ctx,saved):''
      }
      const committed = workCommit.commit({abs:p.artifactRef.path,before:body,next:scoped.next,io:deps.workIo})
      if (!committed.ok) { ctx.failed = 'save-failed'; return '' }
      const ref = actRaw.artifactSnapshot(p.artifactRef.path, ctx.space)
      act.step(ctx.aid, {dir:ctx.dir,artifactRef:ref,depth:'written',text:review.noIssues?'重读后保留原稿：'+reason:'按重读发现修改了本次手记'})
      const saved = recordPhase(ctx, p, phase, {changed:!review.noIssues,reason,chunks:scoped.chunks,
        sourceReviewVersion:1,claimReview:p.workPlan.claimReview,claimRevision:p.workPlan.claimRevision??0})
      return saved ? awaitNext(ctx, saved) : ''
    }
    if (phase === 'close') {
      if (!unit.trim() || workfile.looksTruncated(unit)) { ctx.failed = 'close-check-failed'; return '' }
      const saved = recordPhase(ctx, p, phase, {checks:['本次正文范围和SHA一致','起稿、重读与修改取舍凭证完整','括号完整且正文非空'],
        sourceReviewVersion:1,claimReview:p.workPlan.claimReview,claimRevision:p.workPlan.claimRevision??0})
      return saved ? awaitNext(ctx, saved) : ''
    }
    ctx.failed = 'draft-receipt-missing'; return ''
  }

  async function sceneWrite (ctx, resumeFrom) {
    const dir = ctx.space || spaceDir()
    if (!dir) return ''
    stage.scene({ kind: 'write', title: '在自己的小本本上写字' })
    const savedUnit=act.current(ctx.dir)
    if(savedUnit?.workPlan?.phases?.length) return reviewNote(ctx,savedUnit)
    const draftFile=path.join(dir,NOTE_FILE),draftBefore=readWorkFile(draftFile)
    if(savedUnit?.artifactRef&&!actRaw.artifactValid(savedUnit.artifactRef)){ctx.failed='artifact-stale';return ''}
    const masterNote = Math.random() < 0.3 ? await readMasterNote() : ''
    if (masterNote) {
      stage.thinking('先看看他写的进展…')
      if (!(await snooze(3500))) { ctx.interrupted = ctx.interrupted || 'user-talking'; ctx.pausedNote = ctx.pausedNote || '这一场做到一半被叫停（没有落盘的新东西，下一次重新开）'; return '' }
    }
    stage.thinking('提笔…')
    const ws = ctx.ws || wsDir() || ''
    // 0.62.1 时间流逝：距上次写手记/做事/说话的真实间隔
    let flow = ''
    try { flow = dayflow.flowBlockOf(ws, Date.now()) } catch { }
    const taste = (() => { try { return ((deps.tastes && deps.tastes()) || []).map(t => typeof t === 'string' ? t : (t.polarity === 'dislike' ? '不喜欢：' : '喜欢：') + String(t.what || '')) } catch { return [] } })()
    // 0.52.3 记忆接线：此前小本本只有 3 条喜恶可参考，模型没素材只能编
    // 「第一次拨通视频电话」这类从未发生的事（主人 11-10 反馈「像上网抄的作文」）。
    // 现在注入真实记忆+最近聊天（宿主 sharedBlock）+ 自己的旧手记（连续性）。
    const memo = (() => { try { return [String(sharedBlock() || ''), deps.selfBlock?.() || ''].filter(Boolean).join('\n') } catch { return '' } })()
    const prevNotes = (() => {
      try {
        const p = path.join(dir, NOTE_FILE)
        if (!fs.existsSync(p)) return ''
        const t = fs.readFileSync(p, 'utf8').trim()
        return t ? t.slice(-600) : ''
      } catch { return '' }
    })()
    const workPlan=act.current(ctx.dir)?.workPlan||actRaw.estimateWork?.({kind:'write'})||{targetChars:1000}
    const remaining=Math.max(1,workPlan.targetChars-(Number(workPlan.writtenChars)||0))
    const nowBlock=dayflow.nowBlockOf(now())
    let grounding
    try {grounding=savedUnit?.workPlan?.grounding?noteGrounding(ctx,savedUnit):captureNoteGrounding(ctx,{memo,flow,masterNote,prevNotes,nowBlock})}
    catch {ctx.failed='grounding-source-invalid';return ''}
    if(!grounding)return ''
    const groundingEvidence=grounding.evidence
    const prompt = '写一段你此刻真正想留下的个人手记：围绕下面材料中一个具体的想法或选择写一个完整片段。接着已有念头往前走，不把写作任务本身当作故事。' +
      '\n'+writingProvenance.render(grounding.sourceBundle)+
      (taste.length?'\n【自己最近牵挂的事，只表示喜好与想法】'+taste.slice(0,3).join('、'):'')+
      (resumeFrom?'\n【已保存的写作检查点，不是经历来源】'+String(resumeFrom.progress?.text||resumeFrom.nextStep||'').slice(0,120):'')+
      '\n素材没有其他经历时，可以写对这个想法的犹豫、自己的选择或接下来想做的事。过去写过多少字、完成几篇或花了多久，只能引用原始材料里的已核实记录。不用解释自己由代码构成。直接写简体中文正文。'
    if (!ctx.writer) {
      markWritingYield(ctx, 'writing-unavailable')
      ctx.pausedNote = ctx.pausedNote || '当前没有开放写作通道，先保留原稿检查点'
      return ''
    }
    let full = ''
    let partial = ''   // 0.87.0 E06：让位时如实记「写到哪」——这段没落盘，但检查点是可信的
    // The session owns the single input subscription and cancellation timer.
    const requestStart=monoNow()
    try {
      const r = await writeUnit(ctx, {
        maxTokens:Math.max(1024,Math.min(4096,Math.ceil(remaining*2))),
        temperature: 0.9,
        grounding,
        messages: [
          { role:'system',content:'你是莱莎，用第一人称写自己的个人手记。作者经历只来自冻结来源包内作者证据的对应领域；引用材料仅证明说过的话或原文，故事、旧手记和别人的经历不能变成你的亲历。你可以表达感受、想法与选择。没有材料支持的具体经历、身体动作和环境细节不要编造。全文简体中文，自然具体，直接输出正文。' },
          { role: 'user', content: prompt }
        ],
        onDelta: (t) => { try { if (t) { partial += t; stage.appendText(t) } } catch { } }
      })
      /* 0.58.1 真机实锤（主人 11-12 12:00「你把角色的小屏幕手记的内容全删了」）：
         chatStreamImpl 返回的是 {content, toolResults}，不是字符串。这里原先直接把整个
         对象赋给 full，`String(full)` 就得到 "[object Object]"——她写在屏幕上的字是真的，
         落进文件的却是一条 15 字的占位符，已经攒了 10 条（11-09 05:43 起，每条约 2~3h）。
         全项目只有这一处没取 .content（其余调用点都取了），所以只有手记是坏的。 */
      full = noteBodyOf(r)
    } catch (e) {
      const yielded = writingYieldWhy(e?.message)
      if (ctx.interrupted || yielded || ctx.controller.signal.aborted) {
        if (yielded) markWritingYield(ctx, yielded)
        log('[stage] 当前在场/资源状态变化，写作先让位（这一段不落盘，下次接着写）')
        ctx.interrupted = ctx.interrupted || yielded || 'user-talking'
        /* E06：让位的检查点写进投影——「写到一半、这段没落盘」是真话，
           下一场据此接着写（而不是当成第一次提笔，也不是假装写过）。 */
        ctx.pausedNote = ctx.pausedNote || ('写到一半被打断：已经起了 ' + partial.length + ' 字（这段没落盘）')
        return ''
      }
      log('[stage] 写作流失败: ' + String(e && e.message).slice(0, 90))
      ctx.failed = 'gen-failed'
      ctx.failNote = '写作未完成，保留上次已保存进度'
      return ''
    } finally {
      ctx.waitMs+=Math.max(0,monoNow()-requestStart)
    }
    const gateAfter=workAllowed(ctx)
    if(!gateAfter.ok){ctx.interrupted=gateAfter.why;return ''}
    /* 双保险：不是正文就不许落盘（丢一条，也别再往她本子上写 "[object Object]"） */
    if (!full || /^\[object [A-Za-z]+\]$/.test(full)) {
      ctx.failed = 'empty-output'
      log('[stage] 手记正文不合法（' + (full ? full.slice(0, 40) : '空') + '），本轮不写')
      return ''
    }
    if(!checkNote(ctx,full,grounding))return ''
    /* 真实落盘：小屏幕手记（追加日期头，大小守卫）。
       0.86.0（第二轮 C1）：**保存成功才算写完**。以前落盘失败只打一行日志，
       下面的 step 照样登记「写了…」+ depth:'written'，界面还会说「写好了」——
       磁盘写不进去，账本里却多了一段她从没写出来的成果。 */
    const notePath = path.join(dir, NOTE_FILE)
    const block = (() => {
      const dt = new Date(now())
      const p2 = (n) => String(n).padStart(2, '0')
      const day = dt.getFullYear() + '-' + p2(dt.getMonth() + 1) + '-' + p2(dt.getDate())
      return '\n## ' + day + ' ' + p2(dt.getHours()) + ':' + p2(dt.getMinutes()) + '\n' + full + '\n'
    })()
    let saved = false
    let saveErr = ''
    try {
      fs.mkdirSync(dir, { recursive: true })
      /* 轮转：旧件按时间戳归档，别覆盖上一份 old——覆盖式 rename 会连唯一那份备份一起吃掉。
         轮转失败也算保存失败：接下来要追加的那份会撞上超大文件，不能装作成功。 */
      if(Buffer.byteLength(draftBefore+block)>NOTE_MAX_BYTES)throw Error('note-too-large')
      const before=draftBefore
      const prior=act.current(ctx.dir)?.workPlan?.chunks||[]
      const sha=require('node:crypto').createHash('sha256').update(full).digest('hex')
      if(prior.some(c=>c.sha256===sha)){ctx.failed='duplicate-output';return ''}
      // Back up bytes without inheriting a failed read-only target's attribute;
      // otherwise making the target writable still leaves .prev unwriteable.
      const noteIo={...deps.workIo,copyFile:deps.workIo?.copyFile||((from,to)=>fs.writeFileSync(to,fs.readFileSync(from)))}
      const result=workCommit.commit({abs:notePath,before,next:before+block,io:noteIo})
      if(!result.ok)throw Error(result.why)
      if(fs.readFileSync(notePath,'utf8')!==before+block)throw Error('readback-mismatch')
      saved = true
    } catch (e) {
      saveErr = String((e && e.message) || e).slice(0, 160)
      // workCommit owns rollback. A conflict may be somebody else's edit;
      // truncating here would destroy their bytes after a correctly refused commit.
      log('[stage] 手记落盘失败（保留上次完整检查点，这次不算写完）：' + saveErr)
    }
    if (!saved) {
      /* 不登记 written / 不推进产物引用；交给收尾按 paused(save-failed) 处理，
         她从「写到哪」的上下文里看到的仍是上一次真正写成功的那段。 */
      ctx.failed = 'save-failed'
      ctx.failNote = saveErr
      return ''
    }
    ctx.progressed = true // 0.94.0 T 线一：手记真实落盘 = 产物变化（不是自称写完）
    /* 0.82.0 关键进展落投影：写了什么（正文开头）、写到哪（文件真实字节数）、下一步。
       这样「刚写到哪」能答出实际文本和位置，artifactRef 也能被查证（不是她自称写了）。 */
    try {
      let bytes = 0
      let mtime = 0
      try { const s = fs.statSync(notePath); bytes = s.size; mtime = s.mtimeMs } catch { }
      act.step(ctx.aid, { dir: ctx.dir,
        text: '在《' + NOTE_FILE + '》里写了「' + full.slice(0, 40).replace(/\s+/g, ' ') + '…」',
        nextStep: '下次接着这个地方往下写（这一篇还没收尾）',
        artifactRef: actRaw.artifactSnapshot(notePath,dir),
        depth: 'written',
        sourceEventIds: ['stage:write:' + new Date(now()).toISOString().slice(0, 16)]
      })
    } catch (e) { log('[stage] 进展落投影失败（文件已保存）：' + String(e && e.message).slice(0, 80)) }
    /* 保存成功之后的展示失败不影响「已经写进文件」这个事实（任务书 C1 的第五行）。 */
    try { stage.thinking('片段已保存，过一会儿再重读。') } catch { }
    let written=actRaw.noteWritten?.(ctx.aid,{dir:ctx.dir,text:full,baseSha256:shaOf(draftBefore),groundingEvidence,sourceReviewVersion:1,now:now(),nextAt:now()+phaseDelay(savedUnit,'draft',(full.match(/[\u3400-\u9fff]/g)||[]).length)})
    if(!written){ctx.failed='phase-save-failed';return ''}
    if(written.workPlan.writtenChars>=written.workPlan.targetChars){
      written=recordPhase(ctx,written,'draft',{nextAt:now()+phaseDelay(written,'draft',(full.match(/[\u3400-\u9fff]/g)||[]).length)})
      if(!written)return ''
    }
    return awaitNext(ctx,written)
  }

  /* ---------------- 场景③b 项目写作场（同一件事跨场推进，0.87.0 主线 A2） ----------------
     与上面 sceneWrite 的分工：
       · 有进行中的跨天项目 → 走这里：每一步都是对**同一个对象**的真实动作
         （定方向 → 写初稿 → 重读 → 改 → 收尾），产物落在她地盘里的一份作品文件；
       · 没有项目（未接线/测试/项目已收）→ 退回 sceneWrite，行为与 0.86.0 一致。
     这样「连续三场围绕同一具体对象形成真实进展」是产品行为，不是提示词许愿。 */

  function readWorkFile (abs) {
    try { return fs.readFileSync(abs, 'utf8') } catch { return '' }
  }

  /** 上一次重读时记下的「想改的地方」（落进 project.notes，跨场可续） */
  function foundOf (proj) {
    const notes = Array.isArray(proj && proj.notes) ? proj.notes : []
    for (let i = notes.length - 1; i >= 0; i--) {
      const m = /发现一处想改的[：:](.+)$/.exec(String(notes[i] || ''))
      if (m) return String(m[1]).trim().slice(0, 200)
    }
    return ''
  }

  async function sceneProjectWrite (ctx, proj) {
    const space = ctx.space || spaceDir()
    const pj = projectsOf()
    if (!space || !pj || typeof pj.record !== 'function') return ''
    const rel = projectWrite.fileRelOf(proj)
    const abs = path.join(space, rel)
    const body0 = readWorkFile(abs)
    /* 该重读/该改的时候文件却不在（被删、或从没落过盘）：这一步退回动笔，
       绝不假装在读一份不存在的稿子（任务书 C1 的口径同样适用）。 */
    let stepKey = projectWrite.stageOf(proj)
    if (stepKey !== 'plan' && stepKey !== 'draft' && !body0) {
      log('[stage] 作品文件不在（' + rel + '），「' + projectWrite.labelOf(proj, stepKey) + '」改成动笔')
      stepKey = 'draft'
    }
    const materials = require('./projectMaterials')
    const decisions = require('./projectDecisions')
    const structured = decisions.required(proj.type, stepKey)
    let materialDecision = null
    let materialSnapshot = null
    const materialScope = () => ({ project: proj, roleId: ctx.roleId, workspace: ctx.dir, space })
    const materialsCurrent = () => {
      if (!materialSnapshot) return true
      const checked = materials.validate(materialSnapshot, materialScope())
      if (!checked.ok) { ctx.failed = checked.reason; ctx.failNote = checked.detail || checked.reason; return false }
      return true
    }
    if (materials.requires(proj.type)) {
      if (proj.materialSnapshot !== undefined) {
        const existing = materials.validate(proj.materialSnapshot, materialScope())
        if (!existing.ok) {
          // A stale source is never silently replaced. The role can explicitly
          // choose a subset of a newly captured, still-current material set.
          const stored=materials.validateRecord(proj.materialSnapshot,materialScope())
          if(!stored.ok){ctx.failed=stored.reason;ctx.failNote=stored.detail||stored.reason;return ''}
          const fresh=materials.capture({...materialScope(),exclude:rel,now:now()})
          if(!fresh.ok){ctx.failed=fresh.reason;ctx.failNote=fresh.detail||fresh.reason;return ''}
          const sourceKey=s=>s.path+'\0'+s.sha256
          const oldSources=new Set(proj.materialSnapshot.sources.map(sourceKey)),newSources=new Set(fresh.snapshot.sources.map(sourceKey))
          if(oldSources.size===newSources.size&&Array.from(oldSources).every(key=>newSources.has(key))){ctx.failed=existing.reason;ctx.failNote=existing.detail||existing.reason;return ''}
          stage.scene({kind:'write',title:subject.stageTitleOf(subject.snapshot({project:proj,now:now()}))||'核对项目材料'})
          stage.thinking('旧材料有变化，先决定要不要按当前内容重新选。')
          if(!ctx.writer){markWritingYield(ctx,'writing-unavailable');ctx.pausedNote=ctx.pausedNote||'当前没有开放选材通道，旧材料和检查点先保留';return ''}
          ctx.localTaskPhase=true
          const requestStart=monoNow()
          let result
          const oldRel=rel,oldDigest=proj.materialSnapshot.inputSha256,previousOutput={path:rel,exists:false}
          try{
            try{
              const stat=fs.lstatSync(abs)
              if(stat.isSymbolicLink()||!stat.isFile()){ctx.failed='project-material-artifact-unsafe';return ''}
              const ref=require('./activity').artifactSnapshot(abs,space),bytes=fs.readFileSync(abs)
              if(ref.bytes!==bytes.length||ref.sha256!==shaOf(bytes)){ctx.failed='project-material-artifact-conflict';return ''}
              previousOutput.exists=true;previousOutput.bytes=bytes.length;previousOutput.sha256=ref.sha256;previousOutput.mtime=ref.mtime
            }catch(e){if(!require('./workCommit').isMissing(e)){ctx.failed='project-material-artifact-read-failed';ctx.failNote=String(e?.message||e).slice(0,100);return ''}}
            const response=await writeUnit(ctx,{
              jsonMode:true,maxTokens:2048,temperature:0.2,
              runtimeAdmission:()=>{const gate=workScopeAllowed(ctx);if(!gate.ok)return gate;const current=materials.validate(fresh.snapshot,materialScope());return current.ok?{ok:true}:{ok:false,why:current.reason}},
              messages:[
                {role:'system',content:projectWrite.systemPromptOf(proj,stepKey)+'\n只完成同题材料重新选择或明确暂缓，不生成项目正文。不能改变项目标题、题目、角色或工作区。'},
                {role:'user',content:decisions.reselectionPrompt(proj,proj.materialSnapshot,fresh.snapshot,stepKey)}
              ]
            })
            result=noteBodyOf(response)
          }catch(e){
            const yielded=writingYieldWhy(e?.message)
            if(ctx.interrupted||yielded||ctx.controller.signal.aborted){if(yielded)markWritingYield(ctx,yielded);ctx.interrupted=ctx.interrupted||yielded||'user-talking';ctx.pausedNote=ctx.pausedNote||'同题重新选材被打断，旧材料绑定和产物仍保留';return ''}
            ctx.failed=ctx.failed||'project-reselection-failed';ctx.failNote=ctx.failNote||String(e?.message||e).slice(0,120);return ''
          }finally{ctx.waitMs+=Math.max(0,monoNow()-requestStart)}
          if(!materials.validate(fresh.snapshot,materialScope()).ok){ctx.failed='project-materials-stale';ctx.failNote='重新选择返回后当前材料发生变化';return ''}
          const selected=decisions.validateReselection(result,proj,proj.materialSnapshot,fresh.snapshot,stepKey)
          if(!selected.ok){ctx.failed=selected.reason;ctx.failNote=selected.reason;return ''}
          if(selected.action==='stay-paused'){ctx.incomplete=true;ctx.pausedNote='我先留着原来的材料，再想想是否要换用新内容';return ''}
          const outputId=require('node:crypto').randomUUID(),nextProject={...proj,materialOutputId:outputId},nextRel=projectWrite.fileRelOf(nextProject)
          const target=projectOutputTarget(space,nextRel)
          if(!target.ok||target.exists){ctx.failed=target.ok?'project-material-output-collision':'project-material-output-unsafe';ctx.failNote=target.reason||nextRel;return ''}
          if(!workAllowed(ctx).ok){ctx.interrupted=workAllowed(ctx).why;return ''}
          if(!materials.validate(fresh.snapshot,materialScope()).ok){ctx.failed='project-materials-stale';return ''}
          if(!projectOutputMatches(space,oldRel,previousOutput)){ctx.failed='project-material-artifact-conflict';ctx.failNote='旧产物在重新选择期间发生变化';return ''}
          const saved=typeof pj.reselectMaterials==='function'&&pj.reselectMaterials(fresh.snapshot,{
            version:1,action:selected.action,projectId:proj.id,projectRevision:proj.revision,type:proj.type,title:proj.title,stage:stepKey,
            previousInputSha256:oldDigest,currentInputSha256:fresh.snapshot.inputSha256,reason:selected.reason,sources:selected.sources
          },{projectId:proj.id,revision:proj.revision,roleId:ctx.roleId,spaceDir:space,materialOutputId:outputId,currentOutputRel:oldRel,nextOutputRel:nextRel,nextOutputExists:target.exists,artifactEvidence:previousOutput,now:now()})
          if(!saved?.ok){ctx.failed=saved?.reason||'project-reselection-unavailable';ctx.failNote=ctx.failed;return ''}
          ctx.progressed=true;ctx.incomplete=true;ctx.pausedNote='同一主题已按当前材料重新选好；旧材料和清单仍留在原处，下次从新材料重新开始。'
          try{stage.thinking('我把旧材料和清单留在原处，先按这次选中的新材料重新开始。')}catch{}
          try{stage.appendText('已按当前材料完成重新选材；旧清单仍保留。')}catch{}
          return ''
        }
        materialSnapshot = proj.materialSnapshot
        if (!materialsCurrent()) return ''
      } else {
        const captured = materials.capture({ ...materialScope(), exclude: rel, now: now() })
        if (!captured.ok) {
          // Questions/criteria may precede sources; collecting or comparing may not.
          if (captured.reason !== 'project-materials-empty' || stepKey !== 'plan') {
            ctx.failed = captured.reason; ctx.failNote = captured.detail || captured.reason; return ''
          }
        } else {
          if (!workAllowed(ctx).ok) { ctx.interrupted = workAllowed(ctx).why; return '' }
          const saved = typeof pj.prepareMaterials === 'function' && pj.prepareMaterials(captured.snapshot,
            { projectId: proj.id, revision: proj.revision, roleId: ctx.roleId, spaceDir: space })
          if (!saved?.ok) { ctx.failed = saved?.reason || 'project-materials-preparation-unavailable'; return '' }
          proj = saved.project
          materialSnapshot = saved.snapshot
        }
      }
    }
    let stageAdmission = null
    if (materials.requires(proj.type)) {
      const admitted = typeof pj.prepareStage === 'function' && pj.prepareStage({ projectId:proj.id, revision:proj.revision, roleId:ctx.roleId, spaceDir:space })
      if (!admitted?.ok || admitted.stage !== stepKey) { ctx.failed=admitted?.reason || 'project-stage-admission'; return '' }
      stageAdmission = admitted.token
    }
    const snap = subject.snapshot({ project: proj, now: now() })
    stage.scene({ kind: 'write', title: subject.stageTitleOf(snap) || '在自己的小本本上写字' })
    stage.thinking(projectWrite.labelOf(proj, stepKey) + '…')
    /* 0.88.0 R1：先算清「模型能看到多少」和「允许改多少」，再决定文件怎么落。
       0.87.0 的写法是只给模型前 2400 字，却用它的输出覆盖整篇——
       长作品的后面部分是模型从没见过的内容，会被删掉。 */
    const foundNow = foundOf(proj)
    const plan = workfile.planOf({ body: body0, stage: stepKey, found: foundNow })
    if (stepKey === 'reread' || stepKey === 'revise' || stepKey === 'close') {
      try { stage.fileView({ name: path.basename(rel), body: plan.visible }) } catch { }
      if (!(await snooze(3000))) { ctx.interrupted = ctx.interrupted || 'user-talking'; ctx.pausedNote = ctx.pausedNote || '这一场做到一半被叫停（没有落盘的新东西，下一次重新开）'; return '' }
    }

    if (!ctx.writer) {
      markWritingYield(ctx, 'writing-unavailable')
      ctx.pausedNote = ctx.pausedNote || '当前没有开放写作通道，先保留原稿检查点'
      return ''
    }
    const prevBody = plan.visible
    let flow = ''
    try { flow = dayflow.flowBlockOf(ctx.ws || wsDir() || '', Date.now()) } catch { }
    const memo = (() => { try { return [String(sharedBlock() || ''), deps.selfBlock?.() || ''].filter(Boolean).join('\n') } catch { return '' } })()
    const tastes = (() => { try { return ((deps.tastes && deps.tastes()) || []).map(t => typeof t === 'string' ? t : (t.polarity === 'dislike' ? '不喜欢：' : '喜欢：') + String(t.what || '')) } catch { return [] } })()
    const masterNote = stepKey === 'plan' || stepKey === 'draft' ? await readMasterNote() : ''
    /* 0.89.0 A1：整理/收集类的清单要对着地盘里的真实文件写——把真实文件名注入
       提示词（最多 8 个名字），模型不许编造磁盘上没有的东西。 */
    const spaceFiles = materialSnapshot ? materialSnapshot.sources.map(f => f.path + '（' + f.bytes + 'B）')
      : projectWrite.needsFilesBlock(proj.type) ? listSpaceFiles().map(f => f.name + '（' + f.size + 'B）') : []
    let prompt = projectWrite.buildPrompt({
      project: proj,
      stage: stepKey,
      plan,
      prevBody,
      found: foundNow,
      extras: { nowBlock: dayflow.nowBlockOf(Date.now()), flowBlock: flow, memo, tastes, masterNote, files: spaceFiles }
    })
    if (materials.requires(proj.type)) prompt += '\n\n' + materials.render(materialSnapshot)
    if (structured) prompt += '\n\n' + decisions.prompt(materialSnapshot, proj.type, stepKey)
    if (masterNote) {
      stage.thinking('先看看他写的进展…')
      if (!(await snooze(2500))) { ctx.interrupted = ctx.interrupted || 'user-talking'; ctx.pausedNote = ctx.pausedNote || '这一场做到一半被叫停（没有落盘的新东西，下一次重新开）'; return '' }
    }
    stage.thinking(projectWrite.labelOf(proj, stepKey) + '…')

    ctx.localTaskPhase = true
    const requestStart=monoNow()
    let text = ''
    let part = ''
    try {
      if (!materialsCurrent()) return ''
      const r = await writeUnit(ctx, {
        runtimeAdmission: () => { const gate = workScopeAllowed(ctx); return !gate.ok ? gate : materialsCurrent() ? {ok:true} : {ok:false,why:ctx.failed} },
        jsonMode: structured,
        maxTokens:structured ? 4096 : Math.max(1024,Math.min(4096,Math.ceil(Math.max(600,plan.visible.length)*1.5))),
        temperature: stepKey === 'reread' ? 0.6 : 0.9,
        messages: [
          { role: 'system', content: projectWrite.systemPromptOf(proj, stepKey) + (materials.requires(proj.type) ? '\n' + materials.POLICY : '') },
          { role: 'user', content: prompt }
        ],
        onDelta: (t) => { try { if (t) { part += t; if (!structured) stage.appendText(t) } } catch { } }
      })
      text = noteBodyOf(r)
    } catch (e) {
      const yielded = writingYieldWhy(e?.message)
      if (ctx.interrupted || yielded || ctx.controller.signal.aborted) {
        if (yielded) markWritingYield(ctx, yielded)
        log('[stage] 当前在场/资源状态变化，项目写作先让位（不落盘，下次接着来）')
        ctx.interrupted = ctx.interrupted || yielded || 'user-talking'
        ctx.pausedNote = ctx.pausedNote || ('《' + String(proj.title || '').slice(0, 20) + '》写到「' + projectWrite.labelOf(proj, stepKey) + '」这一步被你叫停（已起 ' + part.length + ' 字，这段没落盘）')
        return ''
      }
      log('[stage] 项目场生成失败: ' + String(e && e.message).slice(0, 90))
      ctx.failed = ctx.failed || 'gen-failed'
      ctx.failNote = ctx.failNote || String(e && e.message).slice(0, 120)
      return ''
    } finally { ctx.waitMs+=Math.max(0,monoNow()-requestStart) }
    if (!materialsCurrent()) return ''
    if (!text) {
      /* 模型这一场什么都没给：不是「没素材」，是这一轮没做成。
         记成 paused(empty-output)，别跟「没有地盘」混成同一档（返工 R1-4）。 */
      log('[stage] 项目场正文为空，本场不记账')
      ctx.failed = 'empty-output'
      ctx.failNote = '这一场没有输出内容'
      return ''
    }

    if (structured) {
      const checked = decisions.validate(text, materialSnapshot, proj.type, stepKey)
      if (!checked.ok) { ctx.failed = checked.reason; ctx.failNote = checked.reason; return '' }
      materialDecision = checked.decision
      text = decisions.render(materialDecision, materialSnapshot)
      // A closing choice cannot replace the decisions actually written in the
      // previous revision, nor certify a manually edited/unbound artifact.
      if (stepKey === 'close' && body0 !== '# ' + String(proj.title || '作品') + '\n\n' + text.trim() + '\n') {
        ctx.failed = 'project-decision-uncommitted'; ctx.failNote = ctx.failed; return ''
      }
    }

    /* 落盘：只有 draft / revise 会真的写文件。
       · draft  → 追加（前面已有的字一字不动），重复提交不重复追加；
       · revise → 全文不长时整篇重写（先校验完整性）；全文很长时**局部替换**
         （模型只输出【找】/【换】，我们在完整原文里定位，窗口外逐字保留）；
       · 所有写入都过 workCommit：冲突检测 → 写临时文件 → 读回校验 → 备份 →
       原子替换 → 读回确认。任何一步失败都不覆盖上一份可信正文，也不推进阶段。 */
    let wrote = false
    let fileChanged = false
    if (!workAllowed(ctx).ok) {ctx.interrupted=workAllowed(ctx).why;return ''}
    if (!materialsCurrent()) return ''
    if (projectWrite.writesFile(stepKey)) {
      const head = '# ' + String(proj.title || '作品') + '\n\n'
      let next = ''
      if (structured) {
        // A complete bounded index is rendered by the host from checked IDs.
        // Never append or reuse unverified model prose from an older artifact.
        next = head + text.trim() + '\n'
      } else if (stepKey === 'draft') {
        const m = workfile.mergeAppend(body0, text)
        if (m.empty) { log('[stage] 追加内容为空，不落盘'); return '' }
        if (m.dup) {
          /* 上一场已经写进文件、只是记账没走完（重试）：不重复追加，继续走记账 */
          log('[stage] 这段已经写进作品文件了（重试幂等，不重复追加）')
          next = body0
        } else {
          next = body0 ? m.next : (head + text.trim() + '\n')
        }
      } else if (plan.mode === 'full') {
        const chk = workfile.checkFull(text, body0)
        if (!chk.ok) {
          log('[stage] 改稿输出不合格（' + chk.why + '），原稿保持不动：' + chk.chars + ' 字')
          ctx.failed = 'save-failed'
          ctx.failNote = '改稿输出不合格（' + chk.why + '），原稿没动'
          return ''
        }
        next = head + text.trim() + '\n'
      } else {
        /* 局部修改：解析【找】/【换】→ 在**完整原文**上定位替换。
           0.88.1 R8-1 A：漏【换】/空【换】/被截断一律拒绝——以前漏【换】会被当成
           「把这段删掉」，正文静默少一截。 */
        const pr = workfile.readPatch(text)
        if (!pr.ok) {
          log('[stage] 改稿补丁不合格（' + pr.why + '），原稿保持不动：' + pr.keys.join('/'))
          ctx.failed = 'save-failed'
          ctx.failNote = '改稿补丁不合格（' + pr.why + '），原稿没动'
          return ''
        }
        const patch = pr.patch
        const ap = workfile.applyPatch(body0, patch)
        if (!ap.ok) {
          log('[stage] 改稿定位失败（' + ap.why + '，命中 ' + ap.count + ' 处），原稿保持不动')
          ctx.failed = 'save-failed'
          ctx.failNote = '改稿定位失败（' + ap.why + '），原稿没动'
          return ''
        }
        next = ap.next
        fileChanged = ap.changed
        if (!ap.changed) log('[stage] 这一处改完和原来一样（照实记「没动」）')
      }
      if (next.length > NOTE_MAX_BYTES) {
        log('[stage] 作品文件会超过上限（' + next.length + 'B），这场不写')
        ctx.failed = 'too-large'
        return ''
      }
      const res = workCommit.commit({ abs, before: body0, next, io: deps.workIo })
      if (!res.ok) {
        log('[stage] 作品没写成（' + res.why + (res.detail ? '：' + res.detail : '') + '），上一份稿子还在')
        ctx.failed = 'save-failed'
        ctx.failNote = res.why + (res.detail ? '：' + res.detail : '')
        return ''
      }
      wrote = res.wrote || res.why === 'no-change'
      fileChanged = fileChanged || (stepKey !== 'draft' && res.wrote)
      /* 0.93.0（JR 任务书 B1）：改稿**真改动**后，原稿（.prev/提交前正文）与新版
         都真实留存——这是「同一片段 A/B 两版」的真实来源，两版都在才开取舍。
         开不了（每日上限/重复事件）就如实记原因，旧版仍在 .prev 可比较。
         draftPoint 内部记录偏好（她刚改的，默认偏新版）与理由（这次想改的问题）。 */
      if (fileChanged && stepKey !== 'draft') {
        try {
          deps.draftOfferFromRevise && deps.draftOfferFromRevise({
            rel,
            before: body0,
            next,
            reason: foundOf(proj) || ''
          })
        } catch { }
      }
    }

    /* 记账：投影写具体对象与阶段；projects.record 负责推进 noteIdx / 记 notes /
       校验产物 / 处理她自己声明的完成（硬闸在 projects，不在这里重写一遍）。 */
    /* 重读这一场的正文本身就是「想改的那一处」，直接当成 found 交给 outcomeOf。
       以前先算「没找出要改的」再追加一句，会拼出「这次没找出要改的，发现一处想改的：…」
       这种自相矛盾的汇报（0.87.0 集中体验回放第 4 步暴露）。 */
    const foundText = stepKey === 'reread' ? text.trim() : ''
    const noFound = !foundText || /没(有)?(找出|发现)|没什么要改|没有问题/u.test(foundText)
    const outcome = projectWrite.outcomeOf({
      stage: stepKey,
      chars: text.length,
      project: proj,
      body: text,
      found: noFound ? '' : foundText,
      /* 「改没改」只看文件真实差异，不看模型怎么自称（局部修改时模型输出是两行指令） */
      changed: fileChanged || (stepKey === 'draft' && wrote)
    })
    /* 0.94.0 T 线一：进展只认产物/记录的真实变化——写入、改稿落盘、
       重读且真的找到了想改的地方（notes 有新增）都算；同义重述、自称成功不算。 */
    ctx.progressed = !!(wrote || fileChanged || (stepKey === 'reread' && foundText))
    const line = outcome
    try {
      act.step(ctx.aid, {
        dir: ctx.dir,
        subject: String(proj.title || '').slice(0, 60),
        step: projectWrite.labelOf(proj, stepKey),
        text: line.slice(0, 160),
        nextStep: projectWrite.nextHintOf(proj, stepKey) || '',
        ...(wrote ? { artifactRef: (() => { try { const s = fs.statSync(abs); return { path: abs, bytes: s.size, mtime: s.mtimeMs } } catch { return null } })() } : {}),
        depth: wrote ? 'written' : (stepKey === 'reread' ? 'skimmed' : 'none'),
        sourceEventIds: ['stage:proj:' + (proj.type || '') + ':' + stepKey + ':' + now()]
      })
    } catch (e) { log('[stage] 项目进展落投影失败（文件已保存）：' + String(e && e.message).slice(0, 80)) }

    let rec = null
    try {
      if(stepKey==='close'&&readWorkFile(abs)!==body0){ctx.failed='artifact-conflict';return ''}
      const parsed = { clean: line, artifacts: wrote ? [rel] : [], status: '', newTitle: '', mood: '' }
      if (stepKey === 'close' && materialDecision) {
        parsed.status = { finished: '完成', paused: '搁置', continue: '继续' }[materialDecision.status]
      } else if (stepKey === 'close') {
        const pc = require('./projects').parseClose(text)
        parsed.status = pc.status
        parsed.mood = pc.mood
        if (pc.clean) parsed.clean = pc.clean
      }
      if(!workAllowed(ctx).ok){ctx.interrupted=workAllowed(ctx).why;return ''}
      if (!materialsCurrent()) return ''
      rec = pj.record(line, parsed, { spaceDir: space,roleId:ctx.roleId, projectId:proj.id, revision:proj.revision, stage:stepKey, stageAdmission, ...(materialDecision ? { materialDecision } : {}) })
    } catch (e) { log('[stage] 项目记账失败（活动投影已写）：' + String(e && e.message).slice(0, 80)) }
    if (rec && rec.blocked) {
      log('[stage] 想收尾但硬闸没让过：' + rec.blocked)
      try { stage.thinking('还差一点，先不算做完。') } catch { }
    }
    if (rec && rec.finished) {
      log('[stage] 项目完成：《' + rec.finished.title + '》')
      try { stage.thinking('这篇真的做完了。') } catch { }
    }
    if (structured && rec && !rec.blocked) {
      // fileView belongs to the inactive files scene. Publish the checked host
      // view to the write paper only after the project accepted this revision.
      try { stage.appendText(decisions.render(materialDecision, materialSnapshot, { view:true })) } catch { }
    }
    if (wrote) {
      try { stage.fileView({ name: path.basename(rel), body: readWorkFile(abs).slice(0, 2400) }) } catch { }
      try { stage.thinking('存进去了。') } catch { }
    }
    if (rec && rec.finished) {
      const evidence=require('./projects').completionEvidence(rec.finished)
      if(!evidence||!require('./projects').validCompletion(act.current(ctx.dir),evidence)){ctx.failed='project-evidence-invalid';return ''}
      ctx.completionEvidence=evidence
      act.step(ctx.aid,{dir:ctx.dir,artifactRef:evidence.artifacts[0],completionEvidence:evidence})
      return '把《' + rec.finished.title + '》做完了'
    }
    await sleep(2500)
    ctx.incomplete=true
    ctx.pausedNote=outcome
    if(rec?.blocked){ctx.failed=rec.blocked;ctx.incomplete=false}
    return outcome
  }

  /* ---------------- 场景④打盹（深夜/兜底，零消耗） ---------------- */

  async function sceneDaze (ctx) {
    stage.scene({ kind: 'daze', title: '趴着打盹', text: night() ? '夜深了…趴着眯一会' : '发会儿呆' })
    stage.thinking('')
    /* H1.5：余温未散（afterglow-settle）时只歇一小会儿；其余与原先 90~150s 完全一致。 */
    const span = afterglow.dazeRange(ctx.afterglow)
    if (!(await snooze(rnd(span[0], span[1]) * 1000))) { ctx.interrupted = ctx.interrupted || 'user-talking'; ctx.pausedNote = ctx.pausedNote || '这一场做到一半被叫停（没有落盘的新东西，下一次重新开）'; return '' }
    return night() ? '夜里趴着眯了一会儿' : '发了会儿呆'
  }

  /* ---------------- 调度 ---------------- */

  /* 0.84.0 阶段 4：场景选择收口到 activityPick（唯一入口）。
     以前这里是四个 Math.random 区间 + 一处「六成概率回去接着做」——
     接不接得上靠骰子，近期真投入过什么完全不影响选择。 */
  // Selection and execution use this same bounded source reader. No link can
  // leave the character's space; a filename/mtime alone is not readable work.
  function readMaterial (space, relative) {
    if (!space || typeof relative !== 'string' || path.isAbsolute(relative) || relative.includes('\0') ||
      !/\.(md|txt|log)$/i.test(relative)) return null
    const root = path.resolve(space), abs = path.resolve(root, relative), rel = path.relative(root, abs)
    if (!rel || rel.startsWith('..' + path.sep) || rel === '..' || path.isAbsolute(rel)) return null
    let cursor = root
    if (fs.lstatSync(root).isSymbolicLink()) return null
    for (const part of rel.split(path.sep)) {
      cursor = path.join(cursor, part)
      if (fs.lstatSync(cursor).isSymbolicLink()) return null
    }
    const stat = fs.statSync(abs)
    if (!stat.isFile() || stat.size <= 0 || stat.size > 256 * 1024) return null
    const realRoot = fs.realpathSync(root), real = fs.realpathSync(abs)
    const actualRel = path.relative(realRoot, real)
    if (actualRel === '..' || actualRel.startsWith('..' + path.sep) || path.isAbsolute(actualRel)) return null
    const bytes = fs.readFileSync(real)
    if (bytes.length !== stat.size || bytes.length > 256 * 1024) return null
    const body = bytes.toString('utf8')
    if (!body.slice(0, 600).trim() || body.includes('\0') || body.includes('\ufffd')) return null
    return { space: realRoot, relative: rel.split(path.sep).join('/'), bytes: bytes.length, mtime: stat.mtimeMs,
      sha256: shaOf(bytes), body }
  }

  function readableMaterials (space) {
    const out = [], names = []
    if (!space) return out
    for (const dir of [space, path.join(space, '莱莎的作品')]) {
      let files = []
      try {
        const stat = fs.lstatSync(dir)
        if (!stat.isDirectory() || stat.isSymbolicLink()) {
          if (dir === space) return out
          continue
        }
        files = fs.readdirSync(dir).slice(0, 200)
      } catch { if (dir === space) return out; continue }
      for (const name of files) {
        if (!/\.(md|txt|log)$/i.test(name)) continue
        const rel = path.relative(space, path.join(dir, name))
        try {
          const stat = fs.lstatSync(path.join(dir, name))
          if (!stat.isFile() || stat.isSymbolicLink() || stat.size <= 0 || stat.size > 256 * 1024) continue
          names.push({ relative: rel, bytes: stat.size, mtime: stat.mtimeMs })
        } catch { }
      }
    }
    names.sort((a, b) => b.mtime - a.mtime || a.relative.localeCompare(b.relative))
    let readBytes = 0
    for (const source of names.slice(0, 32)) {
      if (readBytes + source.bytes > 2 * 1024 * 1024) break
      readBytes += source.bytes
      try { const m = readMaterial(space, source.relative); if (m) { delete m.body; out.push(m) } } catch { }
    }
    return out
  }

  /* 她此刻的场景（工作/休息/说不好）——偏好只在对应场景生效 */
  function activeScene () {
    try {
      let gaming = false
      try { gaming = !!spark.readGates().gameOn } catch { }
      return require('./interactionPref').liveSceneNow({ gaming })
    } catch { return 'other' }
  }

  function pickPlan (isNight, history, dir, writeAvailable, deferred) {
    let cur = null
    let hist = Array.isArray(history) ? history : []
    try { cur = act.current(dir) } catch { }
    if (!hist.length) { try { hist = actRaw.recent({ dir: dir || actDir(), since: now() - 3 * 86400e3, limit: 80 }) } catch { } }
    let gaming = false
    try { gaming = !!spark.readGates().gameOn } catch { }
    /* 0.94.0 T 线一：先结算她的负荷/恢复/停滞状态并裁决（按工作区隔离，
       切角色不串）。light 时 activityPick 直接选轻活动——检查点转轻的依据
       在 gate.why/label 里，跟着投影 reason 落账。 */
    let vitalityGate = null
    try {
      const v = vitality.load(dir || actDir())
      const g = vitality.gateOf(v, now())
      vitality.save(dir || actDir(), v)
      if (g.mode === 'light') vitalityGate = g
    } catch { }
    const space = (() => { try { return spaceDir() } catch { return '' } })()
    const materials = isNight || gaming || vitalityGate ? [] : readableMaterials(space)
    const materialResults = (materials.length && actRaw.materialHistory?.({ dir: dir || actDir() })) || { rows: hist, coveredSince: 0 }
    /* H1.5：这一场开始前读一次余温（只读，不落盘）。读不到/损坏 → null → 原行为。 */
    let trace = null
    try { trace = afterglow.build({ wsDir: dir || actDir(), now: now() }) } catch { }
    /* H1.6：这份暂停稿若刚连着没写成，按既有账本给出等待/放缓建议（只读，不落盘）。
       当前投影被轻场景（如余温短歇）暂时占着时，经原 deferredWrite 指针找回同一份稿子。 */
    let attempt = null
    const ws0 = dir || actDir()
    try {
      /* 未完成的轻歇（paused daze 等）仍挂着原稿指针时，attempt 要读原暂停稿，
         否则失败链会被误当成已清零，下一场绕过尚未用掉的轻歇直接恢复写作。 */
      let attCur = (cur && cur.status === 'paused' && cur.kind === 'write') ? cur : null
      if (!attCur) {
        const rid = (() => { try { return String((deps.roleId && deps.roleId()) || '') } catch { return '' } })()
        if (rid) attCur = actRaw.deferredWrite?.(ws0, rid, false, now()) || null
      }
      attempt = attemptFeedback.build({ wsDir: ws0, now: now(), current: attCur || undefined })
    } catch { }
    /* H1.6-giveup：同一份普通手记连续 5 次真实失败 → 由既有 activity.finish 明确记为「先放下」
       （abandoned/repeated-failures），保留已写下的进度与产物；随后这一场按 pick 的既有放下分支
       先轻歇一场，再自然去做别的事。项目稿不在这里自动放弃。 */
    if (attempt && attempt.abandon && cur && cur.status === 'paused' && cur.kind === 'write' && cur.activityId === attempt.activityId && cur.goal?.type !== 'project') {
      try {
        const left = actRaw.finish(cur.activityId, { dir: ws0, status: 'abandoned', why: 'repeated-failures', text: attempt.label, now: now() })
        if (left) {
          try { if (typeof deps.noteActivityOutcome === 'function') deps.noteActivityOutcome(left) } catch { }
          cur = actRaw.current(ws0) || left
          attempt = attemptFeedback.build({ wsDir: ws0, now: now(), current: cur })
        }
      } catch { }
    }
    return activityPick.pick({
      now: now(),
      isNight: !!isNight,
      gaming,
      current: deferred || cur,
      writeAvailable,
      history: hist,
      lastKinds: st.lastKinds,
      /* 0.87.0 A1：有具体事项时，「恢复」要恢复的是**这件事**；
         阶段已经满足的事项不该无限续（任务书 A3：避免被旧任务永久锁住）。 */
      project: activeProject(),
      materials,
      materialHistory: materialResults.rows,
      materialCoveredSince: materialResults.coveredSince,
      goals: (() => { try { return materials.length ? deps.goals?.()?.listRaw() || [] : [] } catch { return [] } })(),
      tastes: (() => { try { return deps.tastes?.() || [] } catch { return [] } })(),
      vitalityGate,
      afterglow: trace,
      attempt,
      rand
    })
  }

  function pickScene (isNight) {
    return pickPlan(isNight).kind
  }

  // Cook is explicitly a character simulation. Phase completion, not deadline,
  // creates its evidence; no real kitchen/food or sensors are asserted.
  async function sceneCook(ctx) {
    const recipe = path.join(ctx.space, '模拟食谱.md'), recipeBody = readWorkFile(recipe)
    if (!recipeBody.trim() || !['准备','烹饪','完成'].every(p => recipeBody.includes(p))) { ctx.failed = 'no-recipe'; return '' }
    const p = act.current(ctx.dir), phases = p.workPlan.phases || [], phase = ['prepare','cook','complete'][phases.length]
    if (phases.length && phases[0].sourceSha256 !== shaOf(recipeBody)) { ctx.failed = 'recipe-changed'; return '' }
    if (!phase) {
      if (actRaw.completeEvidence(p, now())) { ctx.completionEvidence = {type:'simulation-complete',source:'saved-phase-receipts',version:2}; return '桌宠模拟做饭的三个阶段及收尾核对已完成' }
      return awaitNext(ctx,p)
    }
    const file = path.join(ctx.space,'模拟做饭-'+ctx.aid+'.md'), before = readWorkFile(file)
    if(shaOf(before)!==(phases.at(-1)?.outputSha256||shaOf(''))){ctx.failed='phase-artifact-conflict';return ''}
    if (p.artifactRef && !actRaw.artifactValid(p.artifactRef)) { ctx.failed='artifact-stale'; return '' }
    const text = await phaseModel(ctx,[
      {role:'system',content:'这是桌宠自己的模拟做饭。始终明确模拟，不声称现实厨房经历。依据模拟食谱记录当前阶段的具体操作与核对结果，80至200字，不跳到后续阶段。'},
      {role:'user',content:'本阶段：'+phase+'\n模拟食谱：\n'+recipeBody.slice(0,3000)}],{maxTokens:1024})
    if (!text) return ''
    if (readWorkFile(recipe) !== recipeBody) { ctx.failed = 'recipe-changed'; return '' }
    if ((text.match(/[\u3400-\u9fff]/g)||[]).length < 40) { ctx.failed='empty-output'; return '' }
    const next = before+'\n## '+phase+'（桌宠模拟）\n'+text+'\n'
    const result = workCommit.commit({abs:file,before,next,io:deps.workIo})
    if (!result.ok) { ctx.failed='save-failed'; return '' }
    act.step(ctx.aid,{dir:ctx.dir,artifactRef:actRaw.artifactSnapshot(file,ctx.space),depth:'simulated',text:'已记录桌宠模拟阶段：'+phase})
    const saved = recordPhase(ctx,p,phase,{inputSha256:shaOf(before),sourceSha256:shaOf(recipeBody),reason:'依据模拟食谱记录本阶段结果',checks:['本阶段记录已保存','模拟食谱未发生变化']})
    return saved ? awaitNext(ctx,saved) : ''
  }

  async function runSession () {
    if(st.running)return
    const away = !!deps.isAway?.()
    const isNight = !away && night() && !(deps.awake && deps.awake())
    /* 0.86.0（第二轮 C3）：这一场的身份在开始时**固定一次**——
       活动投影目录、她的小空间、角色工作区、角色 id。
       之后所有读写/日志/收尾都用这份；切了角色，在途结果仍写回原角色那边
       （以前每个调用点都现读 wsDir()/spaceDir()，切完角色就写到新角色头上）。 */
    const sess = {
      dir: (() => { try { return actDir() } catch { return '' } })(),
      space: (() => { try { return spaceDir() } catch { return '' } })(),
      ws: (() => { try { return wsDir() } catch { return '' } })(),
      roleId: (() => { try { return String((deps.roleId && deps.roleId()) || '') } catch { return '' } })()
    }
    const initialGate=workAllowed({...sess,epoch:st.epoch})
    // Persisted completion is bookkeeping only. A missing presence reading
    // cannot change its age or justify a new activity. Hard gates still win.
    if (!initialGate.ok && initialGate.why !== 'presence-unknown') {
      st.lastWorkGate = initialGate
      try { spark.release('stage') } catch {}
      return
    }
    const pendingWork = act.current(sess.dir)
    if (pendingWork && !ownsActivity(sess, pendingWork)) {
      st.lastWorkGate = { ok: false, why: 'activity-owner-changed' }
      try { spark.release('stage') } catch {}
      return
    }
    // A process can exit after projects.json commits close but before activity
    // records it. Recover only that same goal/revision, at its original time.
    try{
      const p=pendingWork
      if(p&&p.status!=='done'&&p.status!=='abandoned'&&p.goal?.type==='project'&&p.roleId===sess.roleId&&p.workspace===sess.dir){
        const authority=require('./projects'),done=authority.load(sess.dir).done.find(d=>d.id===p.goal.projectId),e=authority.completionEvidence(done)
        if(e&&authority.validCompletion(p,e)){
          if(p.status==='paused')actRaw.resume(p.activityId,{dir:sess.dir,now:now()})
          act.step(p.activityId,{dir:sess.dir,artifactRef:e.artifacts[0],completionEvidence:e,now:e.finishedAt})
          act.finish(p.activityId,{dir:sess.dir,status:'done',completionEvidence:e,now:e.finishedAt,text:'项目终态与最终产物已核对（恢复已完成记录）'})
          try{spark.release('stage')}catch{}
          return
        }
      }
    }catch(e){log('[stage] 完成记录恢复失败：'+String(e.message).slice(0,100))}
    if (!initialGate.ok) {
      st.lastWorkGate = initialGate
      try { spark.release('stage') } catch {}
      return
    }
    if (pendingWork?.kind === 'cook' && pendingWork.workPlan?.version === 2 && ['paused','running'].includes(pendingWork.status) && !actRaw.readyPhase(pendingWork,now())) {
      st.nextAt=pendingWork.workPlan.nextAt
      try{spark.release('stage')}catch{}
      return
    }
    let selected = null
    try { selected = deps.writer?.route() } catch {}
    const deferred = actRaw.deferredWrite?.(sess.dir, sess.roleId)
    const pendingWrite = deferred || (pendingWork?.kind === 'write' && ['paused', 'running'].includes(pendingWork.status) ? pendingWork : null)
    const ready = pendingWrite?.workPlan?.version !== 2 || actRaw.readyPhase(pendingWrite, now())
    const writeAvailable = ready && (deps.writer ? !!selected && !blockedDraft(pendingWrite) : typeof llm?.chatStreamWriting === 'function')
    const resumable = writeAvailable && deferred && activityPick.resumeCandidate(deferred, now())
    if (!ready && !deps.writer) {
      st.nextAt = pendingWrite.workPlan.nextAt
      try { spark.release('stage') } catch {}
      return
    }
    /* 先清账：停太久没再碰的活动明确放弃（记理由），别让她被旧任务永久锁住。
       这一步必须在选场景之前——否则「搁了三天的写字」还会被当成待续接的。
       历史也在这里读一次：既给「兴趣变了」判（同一件事最近放弃过两次），也给选择层。 */
    let hist = []
    try { hist = actRaw.recent({ dir: sess.dir, since: now() - 7 * 86400e3, limit: 120 }) } catch { }
    try {
      const leftover = act.current(sess.dir)
      const v = activityPick.shouldAbandon(leftover, { now: now(), history: hist })
      if (v.abandon && ownsActivity(sess, leftover)) {
        act.finish(leftover.activityId, { dir: sess.dir, status: 'abandoned', why: v.why, text: v.note })
        log('[stage] 放弃搁置的活动：' + activityPick.kindLabel(leftover.kind) + '（' + v.note + '）')
      }
    } catch (e) { log('[stage] 搁置判定失败: ' + (e && e.message)) }
    // deps.pickScene 只给测试用（强制某个场景，避免靠 Math.random 碰运气）
    const plan = deps.pickScene
      ? { kind: String(deps.pickScene(isNight)), tier: 0, why: 'injected', resumeFrom: null, label: '' }
      : pickPlan(isNight, hist, sess.dir, writeAvailable, resumable)
    if (plan.kind === 'write' && !plan.wait && !writeAvailable && deps.writer) Object.assign(plan, {kind:'daze', why:'write-unavailable', resumeFrom:null})
    const scene = plan.kind
    st.lastPlan = { kind: plan.kind, tier: plan.tier, why: plan.why, label: plan.label || '' }
    if (plan.wait) {
      st.nextAt = Math.max(now() + TICK_MS, Math.min(now() + 20 * 60 * 1000, plan.retryAt || now() + TICK_MS))
      try { spark.release('stage') } catch { }
      return
    }
    const ctx = {
      epoch:st.epoch, controller: new AbortController(), input: deps.inputSource?.snapshot(), away,
      writer: scene === 'write' && deps.writer ? deps.writer.open(selected)
        : llm?.chatStreamWriting && { write: args => llm.chatStreamWriting(args) },
      said: 0, scene, aid: '', interrupted: '', failed: '', failNote: '',
      progressed: false, /* 0.94.0 T 线一：本场产物是否真实变化（wrote/fileChanged/有记录的重读发现） */
      waitMs: 0, /* 0.94.1 F03：模型/网络/IO 等待累计——等待不是有效投入 */
      intervalMs:0,phaseStartMono:monoNow(),
      dir: sess.dir, space: sess.space, ws: sess.ws, roleId: sess.roleId,
      material: plan.material || null,
      afterglow: String(plan.afterglow || '')   // H1.5：只有余温偏向真正改了这一场才带（如 afterglow-settle）
    }
    ctx.writingGate = () => {
      const gate = workScopeAllowed(ctx)
      if (!gate.ok) markWritingYield(ctx, gate.why, true)
      return gate
    }
    const t0Mono = performance.now() // Legacy rest scenes retain their duration accounting.
    const workStartMono=monoNow()
    measuredCtx=ctx
    st.running = true
    const check = () => {
      if (ctx.controller.signal.aborted) return
      const gate = workAllowed(ctx, true)
      if (!gate.ok) interrupt(ctx, gate.why)
    }
    const offInput = deps.inputSource?.on?.('snapshot', sample => {
      if ((ctx.away || ctx.scene === 'write' || ctx.heavy) && sample.humanSeq > ctx.input?.humanSeq) interrupt(ctx, 'human-return')
    })
    const monitor = setInterval(check, 250)
    const myEpoch = st.epoch || 0   // 0.86.0 C3：这一场属于哪一代（stop() 之后旧的别再改全局）
    rollDay() // 跨天清零（清零要在计数前——finally 里清会把刚记的账抹掉）
    st.lastKinds = (Array.isArray(st.lastKinds) ? st.lastKinds : []).concat(scene).slice(-6)
    /* 0.82.0 续接：上一场同类活动如果是「被打断/被关机打断」留下的，
       把它的 nextStep 带进这一场——她不是每次从零开始，而是接着上次的地方做。 */
    let resumeFrom = plan.resumeFrom || null
    if (!resumeFrom && !plan.material) {
      try {
        const prev = act.current(ctx.dir)
        if (prev && prev.goal?.type !== 'material-reading' && prev.kind === scene && (prev.status === 'paused' || prev.status === 'running') &&
            now() - (Number(prev.updatedAt) || 0) <= activityPick.RESUME_FRESH_MS) resumeFrom = prev
      } catch { }
    }
    /* 活动投影开账：reason 记录「为什么做这件事」，跑完由场景逐步补 progress/nextStep */
    /* 0.87.0 A1：这一场围绕哪一件具体的事（写场才带；没有项目就空着，不编） */
    const ap0 = scene === 'write' ? activeProject() : null
    if(resumeFrom&&((resumeFrom.goal?.type==='project') !== !!ap0 || (ap0&&resumeFrom.goal?.projectId!==ap0.id)))resumeFrom=null
    try {
      if (resumeFrom && !ownsActivity(ctx, resumeFrom)) throw Error('activity-owner-changed')
      if (resumeFrom && resumeFrom.activityId === deferred?.activityId && !actRaw.deferredWrite(ctx.dir, ctx.roleId, true, now())) throw Error('deferred-write-stale')
      const currentResume = act.current(ctx.dir)
      if (currentResume && !ownsActivity(ctx, currentResume)) throw Error('activity-owner-changed')
      if(resumeFrom&&currentResume&&currentResume.activityId===resumeFrom.activityId&&['paused','running'].includes(currentResume.status)){
        actRaw.prepareWork?.(currentResume.activityId,{dir:ctx.dir,now:now(),rand})
        const resumed=currentResume.status==='running'?currentResume:actRaw.resume(currentResume.activityId,{dir:ctx.dir,now:now()});if(resumed?.status==='running')ctx.aid=currentResume.activityId
      }else ctx.aid = act.begin({
        deferWrite: scene !== 'write' && !!pendingWrite,
        targetChars:ap0?.targetChars ?? deps.writeTargetChars, now:now(),supervised:['write','cook'].includes(scene),rand,
        goal:plan.goal || (ap0?{type:'project',projectId:ap0.id}:{type:scene==='write'?'work-unit':scene==='cook'?'simulation':'activity'}),
        kind: scene,
        roleId: ctx.roleId,
        workspace: ctx.dir,
        subject: plan.material ? plan.material.relative : ap0 ? String(ap0.title || '').slice(0, 80) : '',
        step: ap0 ? projectWrite.labelOf(ap0, projectWrite.stageOf(ap0)) : '',
        /* 0.94.0 T 线一：检查点转轻的依据跟着这场活动落账（换活动不能只换不说为什么） */
        reason: (plan.why === 'fatigue-checkpoint' || plan.why === 'overloaded')
          ? String(plan.label || '先歇一歇').slice(0, 120) + '（依据：' + plan.why + '）'
          : (ap0 && ap0.why ? String(ap0.why).slice(0, 160) : plan.label || reasonOf(scene, isNight)),
        nextStep: plan.goal?.nextStep || (resumeFrom ? String(resumeFrom.nextStep || resumeFrom.progress && resumeFrom.progress.text || '') : ''),
        sourceEventIds: ['stage:scene:' + scene + ':' + now(), ...(plan.material ? ['material:' + plan.material.sha256] : [])],
        initialText: resumeFrom ? ('上一场停在这里：' + String((resumeFrom.progress && resumeFrom.progress.text) || '') ) : ''
      }).activityId
    } catch { }
    log('[stage] 场景开始: ' + scene + (isNight ? '（夜间轻场景）' : '') +
      (resumeFrom ? '（接上次没做完的）' : '') +
      (plan.label ? '｜' + plan.label + '（tier' + plan.tier + '/' + plan.why + '）' : ''))
    try {
      if(!ctx.aid){ctx.failed='activity-save-failed';return}
      check()
      ctx.controller.signal.throwIfAborted()
      try { stage.start() } catch { }
      let summary = ''
      if (scene === 'bili') summary = await sceneBili(ctx)
      else if (scene === 'files') summary = await sceneFiles(ctx)
      else if (scene === 'write') {
        /* 0.87.0 主线 A1/A2：有具体事项就推进它，没有才写随笔。
           同一件事跨场推进（plan→draft→reread→revise→close）由 projectWrite 定序。 */
        const ap = activeProject()
        summary = ap0 ? await sceneProjectWrite(ctx, ap0) : await sceneWrite(ctx, resumeFrom)
      } else if(scene==='cook')summary=await sceneCook(ctx)
      else summary = await sceneDaze(ctx)
      const finalGate=workAllowed(ctx)
      if(!finalGate.ok)ctx.interrupted=finalGate.why
      if (!currentRun(ctx)) { ctx.interrupted = 'activity-changed'; return }
      if (ctx.material && !ctx.interrupted && !ctx.failed) checkedMaterial(ctx)
      if (summary && !ctx.failed && !ctx.interrupted && !ctx.incomplete && (st.epoch || 0) === myEpoch) {
        const finished=act.finish(ctx.aid,{dir:ctx.dir,status:'done',text:summary,waitMs:ctx.waitMs,completionEvidence:ctx.completionEvidence})
        if(finished?.status==='done'){
          journal({ kind: 'stage', scene, line: summary })
          log('[stage] 场景完成: ' + summary.slice(0, 80))
          st.today++
          /* H1.5：这一场真的歇完了 → 由 needs 原 owner 退掉被打断的扫兴残量（结果反过来改变状态）。
             只认真正完成的 daze：被打断/失败/空转都不结算；且只在角色仍在原工作区时记回原 owner。 */
          if (scene === 'daze' && ctx.dir === actDir()) { try { deps.needs?.rest?.() } catch { } }
        }else{ctx.failed='activity-save-failed';log('[stage] 完成记录未保存，不登记完成')}
      } else if (ctx.interrupted || (ctx.incomplete&&!ctx.failed) || (st.epoch || 0) !== myEpoch) {
        ctx.interrupted=ctx.interrupted||(ctx.incomplete?'work-unit-pending':'role-switch')
        /* 让位不是失败：他开口了，她把手上的事停在这里，进度留着下次接 */
        log('[stage] 这一场先停在这里（' + ctx.interrupted + '），进度已保留')
        try {
          act.finish(ctx.aid, {
            dir: ctx.dir, status: 'paused', why: ctx.interrupted, waitMs:ctx.waitMs,
            // 0.87.0 E06：让位的检查点 —— 下一场据此判断「接着上次」还是重新开始
            text: ctx.pausedNote || undefined
          })
        } catch { }
      } else if (ctx.failed) {
        /* 0.86.0 C1：产物没保存成功 → 不记 done、不写产物引用。
           记 paused（保留此前可信检查点），界面/投影/候选一致地「这次没写成」。 */
        log('[stage] 这一场没做成（' + ctx.failed + (ctx.failNote ? '：' + ctx.failNote : '') + '），不算完成')
        try {
          const failedProj = act.finish(ctx.aid, {
            dir: ctx.dir,
            status: 'paused',
            waitMs:ctx.waitMs,
            why: ctx.failed,
            text: ctx.material ? '这次读取或结果保存未完成（' + ctx.failed + '），保留来源检查点'
              : '这次没写进去（' + (ctx.failNote || '保存失败') + '），上次写好的还在'
          })
          /* H1.6-trouble：真实失败已落成 paused 检查点后，通知宿主登记有界可提困难候选；
             宿主未注入或非写作/项目稿时本回调无副作用。 */
          try { if (failedProj && typeof deps.noteActivityOutcome === 'function') deps.noteActivityOutcome(failedProj) } catch { }
        } catch { }
      } else {
        log('[stage] 场景空转（无数据/无地盘），不记账')
        try { act.finish(ctx.aid, { dir: ctx.dir, status: 'abandoned', why: 'no-material', text: '这一场没做成（没素材/没地盘）' }) } catch { }
      }
    } catch (e) {
      log('[stage] 场景异常: ' + String(e && e.message).slice(0, 120))
      ctx.interrupted = ctx.interrupted || 'interrupted'
      try { if (currentRun(ctx)) act.finish(ctx.aid, { dir: ctx.dir, status: 'paused', why: ctx.interrupted }) } catch { }
    } finally {
      clearInterval(monitor)
      offInput?.()
      try { ctx.writer?.finish?.(!!(ctx.failed || ctx.interrupted)) } catch { log('[stage] 预算收尾失败，保留已预扣场次') }
      measuredCtx=null
      st.running = false
      try { stage.done() } catch { }
      try { stage.thinking('') } catch {}
      try { spark.release('stage') } catch { }
      /* 0.86.0 C3：被 stop() 过的那一代只收尾自己的产物，不动这一代的活动计数与排期 */
      if ((st.epoch || 0) === myEpoch) {
        st.running = false
        st.nextAt = ctx.incomplete&&!ctx.failed ? Math.max(now()+TICK_MS,ctx.nextAt||0,Number(act.current(sess.dir)?.workPlan?.nextAt)||0) : now()+rnd(COOLDOWN_MIN,COOLDOWN_MAX)*60*1000
        /* 0.94.0 T 线一：本场有效投入入账（负荷/恢复/停滞按 elapsed 与产物变化结算）。
           ctx.failed 直接作 outcome：gen-failed=网络/模型、save-failed=磁盘、
           empty-output=空转——这三种都不算「创作卡住」，不动 stall。 */
        try {
          const v = vitality.load(sess.dir)
          vitality.noteActivity(v, {
            kind: scene,
            ms: Math.max(0, Math.round(performance.now() - t0Mono)), // 0.94.1 F03：单调时钟计量，不裸用挂钟差值
            waitMs: Math.max(0, Math.round(ctx.waitMs || 0)), // 0.94.1 F03：模型/IO 等待不是有效投入
            ...(['write','cook'].includes(scene)?{ms:Math.max(0,monoNow()-workStartMono),activeMs:scene==='cook'?0:Math.max(0,monoNow()-workStartMono-ctx.waitMs-ctx.intervalMs),intervalMs:ctx.intervalMs,modelWaitMs:ctx.waitMs,simulationMs:0,offlineMs:0}:{}),
            progressed: !!ctx.progressed,
            outcome: ctx.failed || '',
            subject: ap0 ? String(ap0.title || '').slice(0, 80) : '', // 0.94.1 F02：停滞/投入按具体事项区分
            now: now()
          })
          vitality.save(sess.dir, v)
        } catch { }
      }
    }
  }

  /** 这场为什么做（reason 字段；写给投影，也是她答「为什么在弄这个」的底气） */
  function reasonOf (scene, isNight) {
    if (isNight) return '夜深了，做点不费神的事'
    if (scene === 'write') return '有些话攒着想写下来'
    if (scene === 'bili') return '想看看最近有什么好玩的东西'
    if (scene === 'files') return '想翻翻自己以前写的东西'
    return '发会儿呆'
  }

  function tick () {
    if (st.running || preparing) return
    if (cfgGet().stageOn === false || cfgGet().petPaused === true) return
    // 0.53.0 统一闸：晚安静默/主人忙碌/全屏游戏在 sparkBus 一处裁决；autonomy 占用时让位
    const g = spark.claim('stage', 'normal', { intent: 'stage-scene', ttlMs: 12 * 60 * 1000 })
    if (!g.ok) {
      if (!String(g.why).startsWith('gate:')) log('[stage] 让位: ' + g.why)
      return
    }
    rollDay()
    if (now() < st.nextAt) { spark.release('stage'); return }
    const prepare = async () => {
      const ctrl = preparing = new AbortController()
      const first = deps.inputSource?.snapshot()
      const off = deps.inputSource?.on?.('snapshot', s => {
        if (s.humanSeq > first?.humanSeq) ctrl.abort()
      })
      try {
        await deps.refreshLocal(ctrl.signal)
      } catch { /* offline local endpoint still permits lightweight work */ }
      finally { off?.(); preparing = null }
      if (ctrl.signal.aborted || deps.inputSource?.snapshot().humanSeq > first?.humanSeq) {
        spark.release('stage')
        return
      }
      return runSession()
    }
    const job = deps.refreshLocal ? prepare() : runSession()
    job.catch((e) => { log('[stage] tick 异常: ' + (e && e.message)); st.running = false; try { spark.release('stage') } catch { } })
  }

  function start () {
    if (st.timer) return
    st.timer = setInterval(tick, TICK_MS)
    log('[stage] 调度启动（' + COOLDOWN_MIN + '~' + COOLDOWN_MAX + ' 分钟一场，桌面常规自语限前 ' + DAILY_MAX + ' 场）')
  }

  /* 0.84.0 阶段 4「聊天结束后活动能合理恢复」：
     她刚才因为主人开口而停下（paused/user-talking），聊完就别让她干等着过完整的
     冷却期——把下一场提前到现在，下一次 tick 就会接着上次的进度做。
     只对「被对话打断」的暂停生效，正常做完的不会因此连着开。 */
  function resumeSoon (why) {
    try {
      const p = act.current()
      if (!p || p.status !== 'paused') return false
      if (String(p.pauseWhy) !== 'user-talking' && String(p.pauseWhy) !== 'user-interrupt') return false
      st.nextAt = now()
      log('[stage] 你们聊完了，把「' + activityPick.kindLabel(p.kind) + '」放回日程（' + (why || 'chat-done') + '）')
      return true
    } catch { return false }
  }

  function interrupt (ctx, why) {
    if (!ctx || ctx.controller.signal.aborted) return
    ctx.interrupted = why
    ctx.controller.abort(Error(why))
  }
  function stop () {
    if (st.timer) { clearInterval(st.timer); st.timer = null }
    invalidate('stopped')
  }
  function invalidate (why = 'role-switch') {
    st.epoch++; st.invalidationWhy = why; st.nextAt = now()
    preparing?.abort()
    interrupt(measuredCtx, why)
  }

  function yieldLocal (why = 'game') {
    // A cloud request does not compete with the game for local compute. Keep
    // its activity/controller intact; local routes still stop immediately.
    const c = llmCfg() || {}
    const remote = c.baseUrl && !require('../../shared/model-endpoint').isLocalModelEndpoint(c.baseUrl)
    if (measuredCtx?.writer?.cloud === true || (remote && measuredCtx?.scene !== 'write' && !measuredCtx?.localTaskPhase)) return
    invalidate(why)
  }

  function status () {
    return {
      running: st.running,
      today: st.today,
      nextAt: st.nextAt,
      night: night(),
      lastPlan: st.lastPlan || null
    }
  }

  return { start, stop, tick, status, runSession, resumeSoon, invalidate, yieldLocal }
}

module.exports = { create, TICK_MS, COOLDOWN_MIN, COOLDOWN_MAX, DAILY_MAX, SAY_MAX, NOTE_FILE, noteBodyOf }
