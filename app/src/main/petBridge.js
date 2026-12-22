'use strict'
/**
 * S3 · 桌宠六工具的宿主实现（Electron 主进程侧）
 *
 * 助手核心（纯 ESM、零依赖）只声明工具，真正动作在这里落地：
 *  - pet_say / pet_ask / pet_act / pet_quiet → 广播 pet:cmd 给角色所在的那块屏
 *  - pet_move_to → 直接驱动 companion/pet 的走动（位置状态本来就在主进程）
 *  - pet_set → 写 companion 配置并通知渲染层（大小/气泡/字号/主题/音效/称呼）
 *
 * 设计原则：所有「说话、表情、走动」都由渲染层执行，主进程不做第二套坐标/动画，
 * 避免两块屏各播一次（双声道）与两处状态互相打架。
 */
const store = require('./store')
const { log } = require('./logger')

/** 提问气泡等回答的最长时间：超时按「没回答」返回，避免工具循环卡死 */
const ASK_TIMEOUT_MS = 60000
const SAY_MAX_CHARS = 600
const DISPLAY_TRANSPORT_TIMEOUT_MS = 4500
// The renderer bounds synthesis preparation at 240s. A real speech-requested
// handshake can enter this window once; retries/duplicate receipts cannot renew it.
const VOICE_PREPARE_TIMEOUT_MS = 240000

let bcastFn = null
let continuity = null
function setContinuity (host) { continuity = host || null }
let pendingAsk = null // { id, resolve }
let quietTimer = null
let quietUntil = 0

/** main 启动时注入：向全部 overlay 窗口广播（与 pet 模块共用同一条通道） */
function attach ({ bcast } = {}) {
  bcastFn = typeof bcast === 'function' ? bcast : null
}

function bcast (ch, data) {
  try { if (bcastFn) bcastFn(ch, data) } catch (e) { log('[petBridge] 广播失败:', e && e.message) }
}

function petCfg () {
  const g = store.get()
  return (g.global && g.global.companion) || {}
}

function patchPetCfg (patch) {
  store.patchGlobal({ companion: { ...petCfg(), ...patch } })
}

/** 配置变更推给渲染层（大小/气泡/字号/主题/音效/安静） */
function pushPetConfig (extra) {
  const c = petCfg()
  bcast('pet:config', {
    scale: c.petScale,
    replyLang: c.replyLang,
    readReply: c.readReply,
    bubbleScale: c.petBubbleScale,
    fontScale: c.petFontScale,
    theme: c.petTheme,
    sound: c.petSound,
    quiet: Date.now() < quietUntil,
    // 0.19.0 回应模式：安静模式下渲染层只演动作、不出触摸反应语
    reactionMode: c.reactionMode || 'active',
    reactionTypes: Array.isArray(c.reactionTypes) ? c.reactionTypes : null,
    ...(extra || {})
  })
}

/* ------------------------------------------------------------ pet_say */

/** 把标记里的词拆成动作词（逗号/顿号/空格都算分隔） */
function splitWords (s) {
  return String(s || '').split(/[,，、\s]+/).map((w) => w.trim()).filter(Boolean)
}

const diagnosticPermit = Symbol('local-diagnostic-output')
const preparedPermit = Symbol('prepared-narration-output')
function normalizeSayText (script) {
  const out = []
  const src = String(script || '')
  // preserve legitimate titles like 【第一版·...】; strip stage directions
  const stripped = src
    .replace(/【([^】]*)】/g, (m, body) => (/^(?:第[一二三四五六七八九十0-9]+(?:版|章|卷|部|集|回))/.test(body) ? m : ' '))
    .replace(/\[(?:action|expr|expression|actions|动作|行动|表情)\s*[:：][^\]]*\]/gi, ' ')
    .replace(/<(?:pet_act|expr|exprs|expression|actions)[^>]*>[\s\S]*?<\/[^>]+>/gi, ' ')
    .replace(/<[^>]*>/g, ' ')
  return stripped.replace(/\s+/g, ' ').trim().slice(0, SAY_MAX_CHARS)
}
async function say ({ script, speech, vol, dmHold, returnEventId, continuityKind, awaitDisplay, source, traceId, diagnosticAudio, preparedVoice, permit, displayText, sourceCurrent } = {}) {
  try { if(typeof sourceCurrent==='function'&&sourceCurrent()!==true)return{displayed:false,suppressed:true,reason:'stale-source'} } catch { return{displayed:false,suppressed:true,reason:'stale-source'} }
  // Older stage/proactive callers have no decision trace; keep all of this
  // request's receipts linkable without storing any text in diagnostics.
  if (typeof traceId !== 'string' || !/^[\w:.-]{1,140}$/.test(traceId)) traceId = 'pet:' + require('node:crypto').randomUUID()
  source = source || 'pet'
  if(permit!==diagnosticPermit)diagnosticAudio=undefined
  if(permit!==preparedPermit)preparedVoice=undefined
  const raw = String(script || '')
  if (!raw.trim()) throw new Error('script 为空：至少要说一句话或做一个动作')
  try {
    const host = continuity
    if (!host && require('./companion/presenceClaims').claimsReturn(raw)) return {suppressed:true,reason:'no-return-event'}
    if (host) {
    if (host.userSleepActive() && !['alarm','study'].includes(continuityKind)) return { suppressed: true, reason: 'user-sleep' }
    if (require('./companion/presenceClaims').claimsReturn(raw) && !host.returnEventValid(returnEventId)) return { suppressed: true, reason: 'no-return-event' }
    }
  } catch { if (require('./companion/presenceClaims').claimsReturn(raw)) return { suppressed: true, reason: 'no-return-event' } }
  // 0.98.53-rc.27-b39：正文内嵌动作/表情提取（【...】不再限 2 个，认不出的舞台描写也剥离）
  const lead = []
  const stageOfRaw = INLINE_PRESETS ? null : null
  // 【...】必须先走 extractInlineAct 语义（保留正经标题）；simple bracket refs only as actions
  for (const m of raw.matchAll(/【([^】]*)】/g)) {
    const body = m[1]
    if (/^(?:第[一二三四五六七八九十0-9]+(?:版|章|卷|部|集|回))/.test(body)) continue
    if (INLINE_PRESETS.isStageDirectionBody(body)) continue // handled by extractInlineAct below
    lead.push(...splitWords(body))
  }
  const inline = []
  for (const m of raw.matchAll(/<([^>]*)>/g)) inline.push(...splitWords(m[1]))
  // 0.98.53-rc.27-b39：pet_say 的内联标记（[action:] / [expr:] / 【动作:】 / <expr>）
  // 由 extractInlineAct 统一提取为 cmd.lead，供渲染层即使在静音/纯字幕路径也执行。
  try {
    const inl = extractInlineAct(raw, { keepMarkers: false })
    if (inl.actions && inl.actions.length) lead.push(...inl.actions)
  } catch {}
  const text = normalizeSayText(raw)
  if (!text && !lead.length && !inline.length) throw new Error('script 里没有任何内容')
  // 一次说话会打断上一个没答的提问（与参考项目一致：新说/新问替换旧问题）
  if (pendingAsk) finishAsk({ answered: false, reason: '被新的说话打断' })
  // 0.38.0 弹幕层开着（游戏模式）：话走弹幕，气泡不再冒出来挡画面。
  // dm 标记让渲染层知道「这条已经有人显示了」，它只管演动作。
  let dm = false
  try { dm = require('./danmaku').isOn() } catch { }
  // 0.46.22 dmHold：调用方要先把这句话翻译好再上弹幕（原文几秒就飞出屏幕，
  // 事后 replaceLast 追不上——0.46.20 的补丁用户实测「弹幕还是没有翻译」）。
  // true = 这里先不推弹幕，由调用方拿到译文后自己 dk.say（失败/超时兜底推原文）。
  const holdDm = !!(dmHold && dm && text)
  const volN = Number(vol)
  // 0.46.77 播完回传：每句 say 带一个自增 seq，渲染层语音真结束（onended/onerror/
  // 被打断）时回发 pet:voice-done{seq}——多句独白/自语靠它等「真播完」，不再靠
  // estimateSeconds 估时（那只算朗读时长，没算 Fish 合成的 10~30s 网络延迟，
  // 11-08 16:02 实锤独白 1/2 与 2/2 只隔 5s、第一句语音 14s 后才合成完）。
  const seq = ++saySeq
  let context = ''
  try { context = continuity ? continuity.outputContext() : '' } catch { }
  const deliveryKey = require('node:crypto').randomUUID()
  sayContexts.set(seq, { context, returnEventId, continuityKind, deliveryKey, source, traceId, speech: speech !== false, prepared: !!preparedVoice, sourceCurrent:typeof sourceCurrent==='function'?sourceCurrent:null })
  if (sayContexts.size > 128) sayContexts.delete(sayContexts.keys().next().value)
  /* 0.87.0 主线 B1：「她正在说」这一档以前不存在，于是说到一半时身体会随手演一个
     不相干的动作。只统计**要出声**的那句——纯字幕（speech:false）不会回 voice-done，
     算进来会让她永远卡在「正在说」。 */
  if (speech !== false) {
    lastSpeakSeq = seq
    armVoiceTimer(seq)
  }
  const receipt = awaitDisplay ? waitDisplayed(seq, DISPLAY_TRANSPORT_TIMEOUT_MS) : null
  bcast('pet:cmd', { kind: 'say', seq, deliveryKey, text, lead, inline, speak: speech !== false, dm, diagnosticAudio, preparedVoice,
    ...(typeof sourceCurrent==='function'?{sourceBound:true}:{}),
    vol: Number.isFinite(volN) ? Math.min(1, Math.max(0.05, volN)) : undefined })
  /* 命令发出去之后再通知「开始」：此刻 speaking() 已为 true，注意力重算会落到 speaking */
  if (speech !== false) voiceEvent('start', seq, { phase: 'transport', audible: false })
  if (dm && text && !holdDm) {
    try { require('./danmaku').say(displayText||text, { seq, deliveryKey, ...(typeof sourceCurrent==='function'?{sourceBound:true}:{}) }) } catch (e) { log('[petBridge] 弹幕推送失败:', e && e.message) }
  }
  const secs = Math.max(2, Math.ceil(text.length / 6))
  const confirmed = receipt ? await receipt : { displayed: false }
  return {
    ...confirmed,
    said: text || undefined,
    actions: lead.concat(inline),
    dmHeld: holdDm || undefined,
    seq,
    estimateSeconds: secs,
    note: text ? (confirmed.displayed ? '渲染层已确认显示' : '命令已发送；尚无显示确认') : '只播了动作，没有说话'
  }
}

/* 0.46.77 播完回传（主进程侧）：渲染层 voiceSettle 触发时发 pet:voice-done{seq}，
 * waitVoiceDone(seq, falseAfterMs) 让调用方等到「那句真播完」。信号没来（语音关、
 * 合成失败前崩、旧渲染层）→ falseAfter 到点返回 false，调用方退回估时等待。 */
let saySeq = 0
const sayContexts = new Map()
const displayWaiters = new Map()
const deliveryState = new Map()
function settleDisplayed (seq, result) {
  const waiter = displayWaiters.get(seq)
  if (!waiter) return false
  displayWaiters.delete(seq)
  clearTimeout(waiter.timer)
  waiter.resolve(result)
  return true
}
function displayTimeout (seq, reason) {
  const result = { ...(deliveryState.get(seq) || {}), displayed: false, playbackStarted: false, reason }
  if (!settleDisplayed(seq, result)) return
  if (seq === lastSpeakSeq && voiceDoneSeq < seq) voiceDone({ seq, reason: 'error' })
}
function waitDisplayed (seq, timeoutMs) {
  return new Promise(resolve => {
    const timer = setTimeout(() => displayTimeout(seq, 'transport-failed'), timeoutMs)
    displayWaiters.set(seq, { resolve, timer, preparing: false })
  })
}
function waitForSpeechPreparation (seq) {
  const waiter = displayWaiters.get(seq)
  if (!waiter || waiter.preparing) return
  waiter.preparing = true
  clearTimeout(waiter.timer)
  waiter.timer = setTimeout(() => displayTimeout(seq, 'timeout'), VOICE_PREPARE_TIMEOUT_MS)
}
function notePlayingSegment (seq, context, payload, state, first) {
  if (!context.speech || seq !== saySeq || seq !== lastSpeakSeq || voiceDoneSeq >= seq || state.audioFailed || state.audioInterrupted) return false
  const index = payload.segmentIndex, count = payload.segmentCount
  const dynamic = payload.dynamic === true
  const dynamicSessionId = typeof payload.sessionId === 'string' && payload.sessionId.length <= 128 ? payload.sessionId : ''
  if (dynamic) {
    // v2 dynamic runs do not know their final count until host seal.  Keep
    // the real onplaying frontier and bind every receipt to one session;
    // finalCount is accepted only through voiceDone after seal.
    if (!dynamicSessionId || !Number.isInteger(index) || index < 0 || (first ? index !== 0 : index !== state.segmentIndex + 1)) return false
    if (first) {
      state.dynamic = true
      state.dynamicSessionId = dynamicSessionId
      state.segmentIndex = index
      state.segmentCount = null
    } else if (!state.dynamic || state.dynamicSessionId !== dynamicSessionId || index <= state.segmentIndex) return false
    if (!first) state.segmentIndex = index
    armVoiceTimer(seq, VOICE_HARD_TIMEOUT_MS, 'playing')
    voiceEvent('start', seq, { phase: 'playing', audible: true, dynamic: true, sessionId: dynamicSessionId, segmentIndex: index })
    return true
  }
  const validSegment = Number.isInteger(index) && Number.isInteger(count) && count > 0 && count <= 512 && index >= 0 && index < count
  // A batch declares its count on its first real playback receipt. Later
  // receipts cannot invent a batch, change its size, or renew an old segment.
  const newSegment = validSegment && (first || (count === state.segmentCount && index > state.segmentIndex))
  if (!first && !newSegment) return false
  if (newSegment) {
    state.segmentIndex = index
    state.segmentCount = count
  }
  armVoiceTimer(seq, VOICE_HARD_TIMEOUT_MS, 'playing')
  voiceEvent('start', seq, {
    phase: 'playing', audible: true,
    ...(newSegment ? { segmentIndex: index, segmentCount: count } : {})
  })
  return true
}
function deliveryCurrent (payload) {
  try {
    const p=payload||{},seq=Number(p.seq),c=sayContexts.get(seq)
    if(!c||p.deliveryKey!==c.deliveryKey||(continuity&&c.context!==continuity.outputContext()))return false
    return !c.sourceCurrent||(seq===saySeq&&c.sourceCurrent()===true)
  } catch { return false }
}
function deliveryAck (payload) {
  const p=payload||{}, seq=Number(p.seq), c=sayContexts.get(seq)
  if(!c || p.deliveryKey!==c.deliveryKey)return false
  if(continuity && c.context!==continuity.outputContext())return false
  if(c.sourceCurrent&&!deliveryCurrent(p)){
    settleDisplayed(seq,{displayed:false,playbackStarted:false,reason:'stale-source'})
    if(c.speech&&seq===lastSpeakSeq)voiceDone({seq,interrupted:true,reason:'stale-source'})
    return false
  }
  if(!['displayed','speech-requested','playback-started','playback-finished','failed','interrupted'].includes(p.phase))return false
  const state=deliveryState.get(seq)||{displayed:false,speechRequested:false,playbackStarted:false}
  state.phases=state.phases||[]
  if(p.phase==='playback-started'&&(!c.speech||seq!==saySeq||seq!==lastSpeakSeq||voiceDoneSeq>=seq||state.audioFailed||state.audioInterrupted))return false
  if(state.phases.includes(p.phase)){
    // Every Audio.onplaying can report its real batch segment. Advancing the
    // playing watchdog is not a second delivery receipt or a second "said".
    if(p.phase==='playback-started'){
      const advanced = notePlayingSegment(seq,c,p,state,false)
      if (p.dynamic === true) return advanced
    }
    return true
  }
  if(p.phase==='playback-finished'&&(state.audioFailed||state.audioInterrupted))return false
  if(p.phase==='failed'&&p.reason==='tts-failed')state.audioFailed=true
  if(p.phase==='interrupted')state.audioInterrupted=true
  state.phases.push(p.phase)
  if(p.phase==='displayed')state.displayed=true
  if(p.phase==='speech-requested'){
    state.speechRequested=true
    // A stale command or text-only surface cannot reserve the current voice or
    // extend a display wait. No receipt here claims display or audible speech.
    if(c.speech && seq===saySeq && seq===lastSpeakSeq && voiceDoneSeq<seq && !state.playbackStarted && !state.audioFailed && !state.audioInterrupted){
      waitForSpeechPreparation(seq)
      armVoiceTimer(seq, VOICE_PREPARE_TIMEOUT_MS, 'preparing')
    }
  }
  if(p.phase==='playback-started'){
    state.playbackStarted=true
    state.voiceOutcome='playing'
    notePlayingSegment(seq,c,p,state,true)
  }
  deliveryState.set(seq,state);if(deliveryState.size>128)deliveryState.delete(deliveryState.keys().next().value)
  require('./companion/expressionDelivery').singleton.record({phase:p.phase,seq,source:c.source,traceId:c.traceId,role:c.context,reason:p.reason})
  const displayFailed=p.phase==='interrupted'||(p.phase==='failed'&&['transport-failed','stale','tts-failed','cancelled','interrupt','error','timeout'].includes(p.reason))
  if(state.displayed||state.playbackStarted||displayFailed){
    settleDisplayed(seq, {...state, reason:p.reason})
  }
  if(displayFailed && c.speech && seq===lastSpeakSeq && voiceDoneSeq<seq){
    voiceDone({ seq, interrupted:p.phase==='interrupted', reason:p.phase==='interrupted'?'interrupt':'error' })
  }
  return true
}
function trustedDeliverySender(url){
  try{
    const value=new URL(String(url||''));if(value.protocol!=='file:')return false
    const path=require('node:path'),file=path.resolve(require('node:url').fileURLToPath(value)).toLowerCase()
    return ['overlay/index.html','danmaku/fly.html','danmaku/box.html'].some(p=>file===path.resolve(__dirname,'../renderer',p).toLowerCase())
  }catch{return false}
}
function bindPreparedSpeechRequest (payload) {
  const p=payload||{},seq=Number(p.seq),c=sayContexts.get(seq),state=deliveryState.get(seq)
  if(!c?.prepared||!c.speech||p.phase!=='speech-requested'||p.deliveryKey!==c.deliveryKey||seq!==saySeq||seq!==lastSpeakSeq||voiceDoneSeq>=seq)return false
  if(continuity&&c.context!==continuity.outputContext())return false
  if(!state?.speechRequested||state.audioFailed||state.audioInterrupted)return false
  if(typeof p.requestId!=='string'||!p.requestId||p.requestId.length>160)return false
  if(c.preparedRequestId&&c.preparedRequestId!==p.requestId)return false
  c.preparedRequestId=p.requestId
  return true
}
let voiceDoneSeq = 0
/* 最近一次请求朗读的句子；准备与实际播放的时间边界另存。 */
let lastSpeakSeq = 0
/* 0.84.0 阶段 4：哪一句是「被主人开口打断」的。多句自语/独白靠它判断
   「这句没播完就断了 → 后面几句别再冒出来」——以前被中断也回 done，
   调用方以为播完了，接着念下一句，旧台词过几秒又响一遍。 */
let lastInterruptSeq = 0
const voiceDoneWaiters = []

/* ── 0.88.1 R8-2：语音生命周期对外通知 ────────────────────────────
 * 注意力快照（attentionState）只有一条更新路径，而语音起止以前根本没通知它，
 * 于是「她正在说」只存在于 petBridge.speaking() 里，动作出口读到的还是 idle。
 * 这里在语音真正开始/播完/被打断/失败/超时各发一个带 seq 的事件，
 * 由 companion/voiceAttention 转成一次注意力重算（不直接改状态）。 */
const VOICE_HARD_TIMEOUT_MS = 90 * 1000   // 未握手的旧链与实际播放的兜底
let voiceHook = null
let lastVoiceEvent = null
let voiceTimer = null
let voicePhase = 'idle'
let voiceDeadline = 0
let staleVoiceDone = 0

function onVoiceLifecycle (fn) {
  voiceHook = typeof fn === 'function' ? fn : null
  return !!voiceHook
}

function voiceEvent (type, seq, extra) {
  lastVoiceEvent = Object.assign({ type: String(type), seq: Number(seq) || 0, at: Date.now() }, extra || {})
  if (voiceHook) {
    try { voiceHook(lastVoiceEvent) } catch (e) { log('[petBridge] 语音状态通知失败:', e && e.message) }
  }
  return lastVoiceEvent
}

function clearVoiceTimer () {
  if (voiceTimer) { clearTimeout(voiceTimer); voiceTimer = null }
}

/** 释放无回传的语音占用；超时不代表实际开口或播放完成。 */
function armVoiceTimer (seq, timeoutMs = VOICE_HARD_TIMEOUT_MS, phase = 'transport') {
  clearVoiceTimer()
  voicePhase = phase
  voiceDeadline = Date.now() + timeoutMs
  voiceTimer = setTimeout(() => {
    voiceTimer = null
    if (!seq || seq !== lastSpeakSeq) return
    if (voiceDoneSeq >= seq) return
    voiceDoneSeq = seq
    const state = deliveryState.get(seq) || {}
    if (!['ended', 'failed', 'interrupted', 'timeout'].includes(state.voiceOutcome)) state.voiceOutcome = 'timeout'
    deliveryState.set(seq, state)
    voicePhase = 'timed-out'
    voiceDeadline = 0
    log('[petBridge] 语音 ' + seq + ' 在' + phase + '阶段超过 ' + Math.round(timeoutMs / 1000) + ' 秒未完成，释放等待（不代表已播放）')
    settleDisplayed(seq, { ...(deliveryState.get(seq) || {}), displayed: false, playbackStarted: false, reason: 'timeout' })
    voiceEvent('timeout', seq, { phase, audible: phase === 'playing', reason: 'timeout' })
  }, timeoutMs)
  /* 不把进程钉在这儿：单测与退出流程都不该被这个定时器拖住 */
  if (voiceTimer.unref) voiceTimer.unref()
}

/**
 * 渲染层回传「这句语音结束了」。这是唯一入口（IPC 与测试都走它）。
 * 规则：**旧句的迟到回传不许影响新句**——s < lastSpeakSeq 时只结算等待者，
 * 不通知注意力（否则新句刚进 speaking 就会被旧事件重算成 idle）。
 */
function voiceDone (payload) {
  const p = payload || {}
  const s = Number(p.seq) || 0
  if (s <= 0 || s > lastSpeakSeq) return false
  const interrupted = !!p.interrupted
  const reason = String(p.reason || '')
  const state = deliveryState.get(s) || {}
  if (p.dynamic === true) {
    const finalCount = Number(p.finalCount)
    if (!state.dynamic || state.dynamicFinalCount || typeof p.sessionId !== 'string' || p.sessionId !== state.dynamicSessionId ||
        !Number.isInteger(finalCount) || finalCount <= 0 || finalCount > 512 || state.segmentIndex !== finalCount - 1 || reason !== 'ended') return false
    state.dynamicFinalCount = finalCount
  }
  if (!['ended', 'failed', 'interrupted', 'timeout'].includes(state.voiceOutcome)) {
    state.voiceOutcome = interrupted ? 'interrupted' : reason === 'ended' && state.playbackStarted && !state.audioFailed && !state.audioInterrupted ? 'ended' : 'failed'
    deliveryState.set(s, state)
  }
  if (interrupted && s > lastInterruptSeq) lastInterruptSeq = s
  const stale = s > 0 && s < lastSpeakSeq
  if (s > voiceDoneSeq) voiceDoneSeq = s
  if (stale) {
    staleVoiceDone++
    log('[petBridge] 旧句 ' + s + ' 的播完回传迟到了（当前 ' + lastSpeakSeq + '），不影响当前状态')
  } else {
    if (voiceTimer && s >= lastSpeakSeq) clearVoiceTimer()
    const kind = interrupted ? 'interrupt' : (reason === 'error' ? 'fail' : 'done')
    voicePhase = kind
    voiceDeadline = 0
    if (interrupted || reason === 'error') settleDisplayed(s, { ...(deliveryState.get(s) || {}), displayed: false, playbackStarted: false, reason: interrupted ? 'interrupt' : 'tts-failed' })
    voiceEvent(kind, s, { interrupted, reason, phase: voicePhase, audible: false })
  }
  for (let i = voiceDoneWaiters.length - 1; i >= 0; i--) {
    if (voiceDoneWaiters[i].seq <= voiceDoneSeq) {
      const w = voiceDoneWaiters.splice(i, 1)[0]
      try { w.res(true) } catch { }
    }
  }
  return !stale
}

/* 0.47.0 注册加环境闸：本模块在主进程被 require 时 electron.ipcMain 一定在；
 * 但纯 node（单测等）require('electron') 拿到的是 exe 路径字符串，.ipcMain 是
 * undefined——0.46.77 起顶层注册把 spine-actions 等纯 node 单测整个炸掉。
 * 测试环境不注册：单测不测 IPC 收发，只要模块能安全加载。 */
try {
  const ei = require('electron')
  if (ei && ei.ipcMain) {
    ei.ipcMain.on('pet:delivery', (e, p) => {
      const url=String(e.sender?.getURL?.()||'')
      if(trustedDeliverySender(url))deliveryAck(p)
    })
    ei.ipcMain.on('pet:voice-done', (_e, p) => {
      voiceDone(p || {})
    })
    if(typeof ei.ipcMain.handle==='function')ei.ipcMain.handle('pet:delivery-current',(e,p)=>trustedDeliverySender(String(e.sender?.getURL?.()||''))&&deliveryCurrent(p))
  }
} catch { }
/** Compatibility busy predicate used by attention/action arbitration. It reserves
 * the voice during transport/preparation too; voiceStats.phase distinguishes
 * these states from real playback. A valid handshake gets one bounded 240s
 * preparation window, then playback uses a 90s watchdog renewed only by a new
 * real onplaying segment with stable, bounded batch identity. */
function speaking () {
  if (!lastSpeakSeq) return false
  if (voiceDoneSeq >= lastSpeakSeq) return false
  return Date.now() < voiceDeadline
}

/** 0.84.0：这句是不是被「他开口」打断的（true=没播完就断了，别当成说完了） */
function wasInterrupted (seq) {
  const s = Number(seq) || 0
  return !!s && s <= lastInterruptSeq
}

function voiceOutcome (seq) {
  const s = Number(seq) || 0
  const context = sayContexts.get(s)
  if (!context || (continuity && context.context !== continuity.outputContext())) return { status: 'stale' }
  return { status: deliveryState.get(s)?.voiceOutcome || 'pending', seq: s }
}

function waitVoiceDone (seq, falseAfterMs) {
  const s = Number(seq) || 0
  if (!s || s <= voiceDoneSeq) return Promise.resolve(true)
  return new Promise((res) => {
    const w = { seq: s, res }
    voiceDoneWaiters.push(w)
    setTimeout(() => {
      const i = voiceDoneWaiters.indexOf(w)
      if (i >= 0) { voiceDoneWaiters.splice(i, 1); try { res(false) } catch { } }
    }, Math.max(1000, Number(falseAfterMs) || 20000))
  })
}

/* ------------------------------------------------------------ pet_ask */

function finishAsk (result) {
  if (!pendingAsk) return false
  const p = pendingAsk
  pendingAsk = null
  clearTimeout(p.timer)
  bcast('pet:cmd', { kind: 'ask-dismiss', id: p.id })
  try { p.resolve(result) } catch {}
  return true
}

async function ask ({ question, options, allowOwnAnswer } = {}) {
  const q = String(question || '').trim()
  if (!q) throw new Error('question 为空')
  const opts = (Array.isArray(options) ? options : [])
    .map((s) => String(s || '').trim().slice(0, 40))
    .filter(Boolean)
    .slice(0, 3)
  if (!opts.length) throw new Error('options 至少要有一个选项')
  if (pendingAsk) finishAsk({ answered: false, reason: '被新的提问替换' })
  const id = 'ask-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 6)
  return await new Promise((resolve) => {
    const timer = setTimeout(() => {
      if (!pendingAsk || pendingAsk.id !== id) return
      pendingAsk = null
      bcast('pet:cmd', { kind: 'ask-dismiss', id })
      resolve({ answered: false, reason: '对方 ' + Math.round(ASK_TIMEOUT_MS / 1000) + ' 秒内没有回答' })
    }, ASK_TIMEOUT_MS)
    pendingAsk = { id, timer, resolve }
    bcast('pet:cmd', {
      kind: 'ask',
      id,
      question: q,
      options: opts,
      allowOwnAnswer: allowOwnAnswer !== false
    })
  })
}

/** 渲染层回报答案（点选项 / 自己写 / 关掉气泡） */
function answerAsk ({ id, answer } = {}) {
  if (!pendingAsk || pendingAsk.id !== id) return false
  const a = String(answer == null ? '' : answer).trim()
  finishAsk(a ? { answered: true, answer: a } : { answered: false, reason: '对方关掉了问题' })
  return true
}

/* ------------------------------------------------------- pet_move_to */

async function moveTo ({ to, run } = {}) {
  const pet = require('./companion/pet')
  if (typeof pet.moveToFraction !== 'function') throw new Error('伙伴模块不支持走动（版本过旧）')
  if (to === undefined || to === null || to === '') throw new Error('to 必填')
  const r = await pet.moveToFraction(to, !!run)
  if (!r || r.ok !== true) {
    return { ok: false, reason: (r && r.reason) || '没有走到目标', x: r && r.x }
  }
  return { ok: true, x: r.x, ms: r.ms, mode: run ? 'run' : 'walk' }
}

/* ---------------------------------------------------------- pet_act */

/* 0.45.35 坐/站是「状态」不是一次性动画（主人 2026-10-31：坐下是持续动作，还要找卡片联动）：
 * 这两类词不进动作广播，改走主进程 pet 状态机——坐下优先找 AuraDesk 卡片联动、
 * 持续坐姿直到被打断；站起来退出任何坐姿。其余动作词照旧播一次性动画。 */
const ACT_SIT_RE = /坐下|坐好|坐下来|坐下來|坐地上|坐着|坐著|瘫坐|癱坐|歇会儿|歇會兒|歇会|坐会儿|坐會兒/
const ACT_STAND_RE = /^(起来|起來|站起来|站起來|站好|起身|别坐了|別坐了|不要坐了)$/
/* 0.75.0 家具词：躺/盹 → 走到床边打盹；沙发 → 窝沙发。旧路径 grp_wish_01 是自造动画
 * 时代的组号，撤销后 741 骨架里不存在 → 播了等于没播（渲染层静默丢弃），必须改走
 * 主进程状态机 furnitureCommand（真走过去、真坐下低头闭眼）。 */
const ACT_NAP_RE = /躺下|躺会儿|躺會兒|躺一会|躺一會|躺一下|躺着|躺著|打盹|犯困|小睡|眯一会|眯一會|去床上|上床睡|横になる|寝転が|ゴロン/
const ACT_SOFA_RE = /沙发|沙發|ソファ/

/* 0.71.1 许愿词直通（pet_act 工具词 → 官方姿态驱动）：模型只会用它工具描述里见过的词，
 * 描述里教的是中文许愿词，这里归一成渲染层 playActionWord 认的 'action:drv:<id>'
 * （playSemanticAction → wishDrive，gesture.json DriverDefs 实时驱动，不烤进 skel）。 */
/* 0.76.0 P0 可见性跃迁：纯 gaze 五词全部升级三明治复合值（身体姿态+gaze 微调）。
 * gaze 通道物理上限（头 roll 13.7°≈30px、aim≈6px）实测「注意不到」——身体姿态
 * 从坐姿 96 官方组里挑轮廓级可见的组合：
 *   偷瞄=手搭凉棚(fg_108 左手放眼睛附近)+斜眼视线
 *   抬头看=向后仰(eh_40)+抬头视线
 *   低头看=托腮沉思(fg_106 左手放下巴附近)+低头视线
 *   别开眼=遮嘴别扭(fg_107 左手放嘴边)+眼神躲闪
 *   东张西望=转动肩膀(b_01)+左右扫视
 * 复合值由 wishWordsIn 拆词（身体/gaze 各走一次 playActionWord，同帧叠加）。 */
const WISH_ACT_MAP = [
  /* 0.72.0 语义修正 + 可见度实测（wish-sim.js 真骨架标定）：
   * sad 系官方全是「抬头求饶」(pitch 负)，低头=官方 見下し 的 tease_h_1(pitch+0.30 roll+0.55)；
   * 歪头可见度最大的是首傾げ变体(roll 0.55~0.80)；偷瞄选 head 驱动(eye 驱动头不动不明显)。 */
  [/偷瞄|瞟一眼|斜眼|偷偷看|チラ見|チラッ|チラリ|盗み見|横目/, 'action:grp_fg_108+action:drv:neutral_l_1'],
  [/抬头看|仰视|仰着头看|上目线|上目遣い|見上げ|顔を上げ|顔上げ|抬头|仰起头|仰起脸/, 'action:grp_eh_40+action:drv:cuddle_h_1'],
  /* 視線/目を 后面常插 少し/そっと/ふと 等副词（真机 18:33 实锤「視線を少し落として」
   * 因「少し」隔断没匹配）——用 {0,4} 容忍副词插入，主体动词必须贴上。 */
  [/低头看|垂下眼|目光向下|俯视|見下し|見下ろ|視線[^【】]{0,4}(落と|伏せ|下げ)|目を(落と|伏せ)|俯く|うつむ|低头|视线向下|垂着眼/, 'action:grp_fg_106+action:drv:tease_h_1'],
  [/看别处|扭过头|别过脸|不理你|そっぽ|横を向|顔を背け|目を(逸ら|そら|細めず)|視線[^【】]{0,4}(逸|そ|外|ずら)|别开眼|移开视线/, 'action:grp_fg_107+action:drv:shy_h_1'],
  [/东张西望|四处看|左右张望|見回|きょろきょろ|辺りを見|四周看/, 'action:grp_b_01+action:drv:neutral_l_2'],
  /* 0.73.0 坐立不安升级为官方可见组合（eh_11 摇晃+弹动全存在；含扭捏的 eh_15/25 因
   * H_005 缺失弃用），纯眼神类仍走 gaze */
  [/坐立不安|扭来扭去|躁动|浑身不自在|そわそわ|落ち着か/, 'action:grp_eh_11']
]
function mapWishWord (w) {
  for (const [re, v] of WISH_ACT_MAP) if (re.test(w)) return v
  return w
}
/* 0.71.2 许愿直感：扫主人消息本身——他点名了眼神/姿态（偷瞄/抬头看/打盹…）就返回
 * 对应动作词（去重、保序）。她 200 条历史全是【…】舞台指示惯性、[action:] 教了也不嵌
 * （0.46.9/0.46.13 两次实锤），聊到就做必须走用户消息这条确定性输入。 */
function wishWordsIn (text) {
  const t = String(text || '')
  const out = []
  for (const [re, v] of WISH_ACT_MAP) {
    if (re.test(t)) {
      /* 0.76.0 三明治复合值拆词：身体组合 + gaze 各走一次 playActionWord 同帧叠加 */
      for (const part of String(v).split('+')) {
        const p = part.trim()
        if (p && !out.includes(p)) out.push(p)
      }
    }
  }
  if (/打盹|犯困|小睡|眯一会|瞇一會|打个盹|打個盹/.test(t) && !out.includes('打盹')) out.push('打盹')
  /* 0.75.0 家具直感：主人点名的生活动作（去床上躺会儿/沙发上歇会）——躺/盹词经 act()
   * 走 furnitureCommand('bed')（真走到床边低头闭眼），沙发词走 sitOnCommand 的沙发联动 */
  if (/床上躺|躺一下|躺会儿|躺會兒|躺一会|躺一會|去床上|打盹|小睡|眯一会|犯困|横にな/.test(t) && !out.includes('躺下')) out.push('躺下')
  /* 0.75.8 修：沙发词必须保留「沙发」字样——之前降级成通用「坐下」，act() 路由里
   * sofas 过滤器（ACT_SOFA_RE）永远接不到，实际走的是 sits 分支（17:33 真机实锤：
   * 「去沙发上歇会儿」在床上时被 sitOnCommand already:true 拦死，沙发路由零触发）。 */
  if (/沙发|沙發|ソファ/.test(t) && !out.includes('沙发')) out.push('沙发')
  return out
}

/* 0.72.1 语义反应层：夸/谢/道歉这类情绪场景不能再赌模型嵌标签（19:11 真机实锤：
 * 用户连夸三轮、模型只嵌「轻笑/真诚回应」这类旧词，drv 标签零次）——主进程按消息
 * 情绪直接选官方驱动，确定性触发。不走 manual 豁免：动作闸 5 分钟/词冷却防复读。
 * 0.73.0 可见性跃迁（20:55 拍板）：gaze 通道物理上限（头 roll 13.7°≈30px、aim≈6px）
 * 实测「注意不到」——八类反应全部升级为 spine-words 官方动画组合（轮廓级可见），
 * 复合值用 + 分隔：身体组合 + facial 特效（渲染端 playSemanticAction 分词处理）。
 * 组合全部来自官方 MotionGroups 中文标签（能抄就别自造）。 */
const MOOD_ACTS = [
  /* 难过/道歉：官方扭捏段 H_005 在本皮肤缺失（motion-catalog 实测 H 只有 001~003），
   * 改「低头 gaze（wish-sim 实测 12.8° 头倾，可见）+ 泪贴片」 */
  [/对不起|抱歉|是我的错|原谅我|ごめん|すまな|謝る|难过|伤心|委屈|つらい|悲しい|落ち込/, 'action:drv:tease_h_1+facial_add_tear_001_on'],
  [/谢谢|感谢|多谢|感謝|ありがと|サンキュ/, 'action:grp_fg_004+facial_add_blush_001_on'],
  [/好看|好美|漂亮|可爱|可爱い|綺麗|きれい|美しい|優しい|喜欢|爱你|大好き|好乖|厉害|好棒|真棒|最棒|天才|上手|すごい|えらい/, 'action:grp_fg_004+facial_add_blush_001_on'],
  [/冗談|からか|いじり|いたずら|玩笑|逗你|逗我|捉弄|调戏|坏心眼/, 'action:grp_fg_g_006'],
  [/哈哈|笑死|太逗|真逗|好笑|面白い|ウケる/, 'action:grp_eh_11'],
  [/嬉しい|嬉しか|楽しい|やった|わーい|おめでとう|恭喜|庆祝|太好了|よかった|楽しみ/, 'action:grp_eh_11+facial_add_blush_001_on'],
  [/驚|びっくり|ドキッ|うそ|嘘ー?|真的假的|不会吧|なんだって/, 'action:grp_eh_61+facial_add_sweat_on'],
  [/なんで|どうして|どうしよう|難しい|考えて|为什么|怎么办|让我想|想想|有点难|好难/, 'action:grp_fg_g_009'],
  [/怒|ムカつ|ふざけんな|プンプン|哼|不理你了|生气了/, 'action:grp_fg_001']
]
/* 0.74.0 缝①（mood→行为）：心情深度低迷（<0.2）时正面/活泼的身体动作收着——
 * 真人心情差时被夸不会雀跃地背后交握，只会红着脸别开眼；笑不出来；爪子举不起。
 * 脸红/汗/泪是生理反应照常保留；负面情绪（道歉/难过）本来就是低落态，不抑制。 */
const MOOD_LOW_SUBSTITUTION = {
  'action:grp_fg_004': 'facial_add_blush_001_on', // 背后交握 → 只留脸红
  'action:grp_eh_11': '',                         // 大笑 → 笑不出来
  'action:grp_fg_g_006': '',                      // 猫爪 → 举不起
  'action:grp_eh_61': 'facial_add_sweat_on'       // 后仰 → 只留汗
}
function moodActsIn (text, opts) {
  const t = String(text || '')
  const out = []
  const neg = /不喜欢|讨厌|不觉得|并不|别这样|烦/.test(t)
  const lowRaw = opts && opts.lowMood != null ? Number(opts.lowMood) : NaN
  const subdued = Number.isFinite(lowRaw) && lowRaw < 0.2
  for (const [re, v] of MOOD_ACTS) {
    if (re.test(t) && !out.includes(v)) {
      let val = v
      if (neg && /grp_fg_004/.test(val)) continue // 否定句不触发害羞反应
      // 0.73.0 复合值拆词：身体组合 + facial 特效各走一次 playActionWord
      // 0.74.0 缝①：低迷收着按段替换（身体组合段换/收掉，特效段保留）
      for (const part of val.split('+')) {
        let p = part
        if (subdued && Object.prototype.hasOwnProperty.call(MOOD_LOW_SUBSTITUTION, p)) {
          p = MOOD_LOW_SUBSTITUTION[p]   // 空串=这个动作收掉
        }
        if (p && !out.includes(p)) out.push(p)
      }
    }
  }
  return out
}

/* 0.45.43 动作闸（用户：动作过于重复频繁）：
 * 同一个动作词 5 分钟冷却 + 每分钟最多播 2 个；只管聊天链路的一次性动作词
 * （坐/站是状态机命令，不受闸）。被滤掉不报错——动作本来就是锦上添花。
 * 手动测试面板传 manual:true 豁免（点播就要响）。 */
const ACT_GOV = { lastAt: {}, minute: [] }
/** 0.98.53-rc.27-b39：聊天正文明确携带的动作/表情（flags.chat）放宽为每轮直接放行：
 * 同词 5 分钟 / 每分钟 2 个的旧闸只拦高频背景自发反应，不再误杀当前轮对话里的动作表情。 */
function governActions (words, flags) {
  const now = Date.now()
  const bypass = !!(flags && (flags.chat === true || flags.manual === true))
  ACT_GOV.minute = ACT_GOV.minute.filter((t) => now - t < 60 * 1000)
  const out = []
  for (const w of words) {
    if (!bypass) {
      if (ACT_GOV.minute.length >= 2) break
      if (now - (ACT_GOV.lastAt[w] || 0) < 5 * 60 * 1000) continue
    }
    ACT_GOV.lastAt[w] = now
    ACT_GOV.minute.push(now)
    out.push(w)
  }
  return out
}

/* 0.45.71 修：形参解构后函数体里还在用 args.manual → ReferenceError「args is not defined」，
 * 0.45.43 加动作闸那天起，她每次 pet_act 坐下/站起来都直接抛错（日志 10-31 09:28、12:34、23:42 三次实锤）。
 * 形参必须是 args 本体，解构挪进函数体。 */
async function act (args = {}) {
  const { actions } = args || {}
  const list = (Array.isArray(actions) ? actions : [])
    .map((w) => String(w || '').trim())
    .filter(Boolean)
    .map(mapWishWord)
    .slice(0, 6)
  if (!list.length) throw new Error('actions 为空')
  /* 0.88.0 R5：动作出口的最终裁决。注意力在听/说/想的时候，随机姿态与恢复补演
     不该再往她身上叠；与台词同步的手势（expression）照常。
     0.88.1 R8-4：手动点播不再「跳过裁决」，而是走登记在册的 manual-act 出口——
     仍然照播（保住用户亲手点的权限语义），但它是显式例外，不是免检通道。 */
  const manual = !!(args && args.manual)
  try {
    const gate = require('./companion/actionGate')
    const state = require('./companion/attentionState').stateNow()
    const wantsPosture = list.some((w) => ACT_SIT_RE.test(w) || ACT_STAND_RE.test(w) || ACT_SOFA_RE.test(w) || ACT_NAP_RE.test(w) || /躺|睡|趴/.test(w))
    const outlet = manual ? 'manual-act' : (wantsPosture ? 'furniture' : 'tool-act')
    const r = gate.allow({ outlet, state, at: Date.now(), now: Date.now(), manual })
    if (!r.ok) {
      log('[petBridge] 动作被注意力拦下：' + r.why + '（出口 ' + outlet + '，当前 ' + state + '）' + list.join('/'))
      return { played: [], note: '现在不适合做这个动作（' + r.why + '）', blocked: r.why, outlet }
    }
  } catch (e) {
    log('[petBridge] 动作裁决不可用（' + String(e && e.message).slice(0, 60) + '），按原样播放')
  }
  const pet = (() => { try { return require('./companion/pet') } catch { return null } })()
  const sits = list.filter((w) => ACT_SIT_RE.test(w) && !/躺|睡|趴/.test(w))
  const stands = list.filter((w) => ACT_STAND_RE.test(w))
  /* 0.75.0 家具词在坐/站之前路由（「去沙发上坐会儿」同时命中 ACT_SIT_RE 的「坐会儿」，
   * 但语义是走过去窝沙发，优先级必须更高）；无家具（furnitureCommand 返回 null）时
   * 落回旧路径——躺词照旧透传（741 骨架里没有 grp_wish_01，渲染层会静默丢弃，无害）。 */
  const naps = list.filter((w) => ACT_NAP_RE.test(w))
  const sofas = list.filter((w) => ACT_SOFA_RE.test(w) && !ACT_NAP_RE.test(w))
  let sitResult = null
  const rest = []
  const consumed = new Set() // 被状态机接管的词（不再广播成一次性动作）
  for (const w of list) {
    if (sits.includes(w) || stands.includes(w)) consumed.add(w)
    if (naps.includes(w) || sofas.includes(w)) consumed.add(w)
    if (!consumed.has(w)) rest.push(w)
  }
  if (stands.length && pet && typeof pet.standOnCommand === 'function') {
    sitResult = pet.standOnCommand()
    log('[petBridge] pet_act 站起来 →', JSON.stringify(sitResult))
  }
  // 0.75.0 家具：躺/盹 → 床；沙发 → 沙发。null=本机没家具 → 落回旧路径
  if (!sitResult && naps.length && pet && typeof pet.furnitureCommand === 'function') {
    const r = pet.furnitureCommand('bed')
    if (r) { sitResult = r; log('[petBridge] pet_act 躺/打盹 →', JSON.stringify(r)) }
  }
  /* 0.75.7 无家具兜底（主人拍板）：AI 床/沙发画风不符已下线，床在 3D 化路上
   * （莱莎2 模型提取）——躺/盹词先落「副屏右下角真睡着」（锁右下角，坐姿闭眼睡到被叫起） */
  if (!sitResult && naps.length && pet && typeof pet.napOnCommand === 'function') {
    const r = pet.napOnCommand()
    if (r) { sitResult = r; log('[petBridge] pet_act 躺/打盹 → 副屏右下角', JSON.stringify(r)) }
  }
  if (!sitResult && sofas.length && pet && typeof pet.furnitureCommand === 'function') {
    const r = pet.furnitureCommand('sofa')
    if (r) { sitResult = r; log('[petBridge] pet_act 沙发 →', JSON.stringify(r)) }
  }
  if (!sitResult && sits.length && pet && typeof pet.sitOnCommand === 'function') {
    sitResult = pet.sitOnCommand()
    log('[petBridge] pet_act 坐下 →', JSON.stringify(sitResult))
  }
  if (sitResult) {
    // 坐/站/家具已由状态机接管；剩余的普通动作词过闸后照旧播
    const restG = (args && (args.manual || args.chat)) ? rest : governActions(rest, { chat: !!(args && args.chat) })
    if (restG.length) bcast('pet:cmd', { kind: 'act', actions: restG })
    return { played: list.filter((w) => !consumed.has(w) || restG.includes(w)), sit: sitResult, note: '坐/站/家具由状态机处理（持续姿态）' }
  }
  if (sits.length || stands.length || naps.length || sofas.length) {
    // pet 模块不在（极端兜底）：坐/站/家具词照旧透传给 overlay
    bcast('pet:cmd', { kind: 'act', actions: list })
    return { played: list, note: '动作已开始播放（不等待播完）' }
  }
  const governed = (args && (args.manual || args.chat)) ? list : governActions(list, { chat: !!(args && args.chat) })
  if (!governed.length) {
    log('[petBridge] 动作闸收着了：' + list.join('/'))
    return { played: [], note: '动作太密/太重复，这次收着没播' }
  }
  bcast('pet:cmd', { kind: 'act', actions: governed })
  return { played: governed, note: '动作已开始播放（不等待播完）' }
}

/* ---------------------------------------------------------- pet_set */

const ROAM_MAP = { free: 'lively', calm: 'calm', off: 'off' }

async function set (args = {}) {
  const applied = {}
  const unsupported = []

  if (args.roam != null) {
    const mode = ROAM_MAP[String(args.roam)]
    if (!mode) throw new Error('roam 只能是 free / calm / off')
    patchPetCfg({ petWalk: mode })
    try { require('./companion/pet').refreshBehavior() } catch {}
    applied.roam = args.roam
  }
  if (args.scale != null) {
    const s = Math.max(0.6, Math.min(2, Number(args.scale) || 1))
    patchPetCfg({ petScale: s })
    applied.scale = s
  }
  if (args.bubbleSize != null) {
    const s = Math.max(0.7, Math.min(1.6, Number(args.bubbleSize) || 1))
    patchPetCfg({ petBubbleScale: s })
    applied.bubbleSize = s
  }
  if (args.fontSize != null) {
    const s = Math.max(0.7, Math.min(1.6, Number(args.fontSize) || 1))
    patchPetCfg({ petFontScale: s })
    applied.fontSize = s
  }
  if (args.theme != null) {
    if (!['dark', 'light'].includes(String(args.theme))) throw new Error('theme 只能是 dark / light')
    patchPetCfg({ petTheme: String(args.theme) })
    applied.theme = String(args.theme)
  }
  if (args.sound != null) {
    patchPetCfg({ petSound: !!args.sound })
    applied.sound = !!args.sound
  }
  if (args.user != null) {
    const u = String(args.user).trim().slice(0, 16)
    if (!u) throw new Error('user 不能为空')
    patchPetCfg({ petUser: u })
    applied.user = u
  }
  if (args.snoreSeconds != null) {
    // 睡着时长：先落配置，等「睡觉」动作阶段再生效
    const s = Math.max(0, Math.min(3600, Number(args.snoreSeconds) || 0))
    patchPetCfg({ petSnoreSeconds: s })
    applied.snoreSeconds = s
  }
  for (const k of ['figure', 'scheme', 'hoverButtons']) {
    if (args[k] != null) unsupported.push(k)
  }
  if (!Object.keys(applied).length && !unsupported.length) throw new Error('没有要修改的项')
  pushPetConfig()
  return {
    applied,
    unsupported,
    note: unsupported.length ? '这些项要等形象包 / 悬停按钮阶段才支持：' + unsupported.join(', ') : '已生效'
  }
}

/* -------------------------------------------------------- pet_quiet */

function clearQuiet () {
  clearTimeout(quietTimer)
  quietTimer = null
  quietUntil = 0
  try { require('./companion/pet').setQuiet(false) } catch {}
}

async function quiet ({ minutes, sound, roam } = {}) {
  const m = Number(minutes)
  if (!isFinite(m) || m < 0) throw new Error('minutes 必须是不小于 0 的数字')
  if (m === 0) {
    clearQuiet()
    bcast('pet:cmd', { kind: 'quiet', on: false })
    pushPetConfig({ quiet: false })
    return { quiet: false, note: '已结束安静' }
  }
  const mins = Math.min(1440, m)
  clearTimeout(quietTimer)
  quietUntil = Date.now() + mins * 60000
  try { require('./companion/pet').setQuiet(true) } catch (e) { log('[petBridge] 暂停走动失败:', e && e.message) }
  bcast('pet:cmd', { kind: 'quiet', on: true, sound: !!sound, minutes: mins })
  pushPetConfig({ quiet: true })
  quietTimer = setTimeout(() => {
    quietTimer = null
    quietUntil = 0
    try { require('./companion/pet').setQuiet(false) } catch {}
    bcast('pet:cmd', { kind: 'quiet', on: false })
    pushPetConfig({ quiet: false })
    log('[petBridge] 安静结束，恢复声音与走动')
  }, mins * 60000)
  return { quiet: true, minutes: mins, sound: !!sound, roam: roam || 'off' }
}

/* ------------------------------------------------------------ 字幕补丁 */

/**
 * 主动台词的译文补丁（看屏陪伴 / 时间观念 / 闹钟）：
 * 台词先按原语言开口（朗读已经是原语言），翻译回来再把气泡文字换成字幕。
 * 只改显示，不动 TTS、不重置气泡停留时间（语音还没念完）。
 * 0.47.2 skipDm：调用方已经把**译文**用 dk.say 推过弹幕（dmHold 扣住的那条）。
 * 这时再 replaceLast(整句) 会把弹幕按句号切出的最后一条覆盖成全句——
 * 前半句在弹幕盒里出现两遍，看起来像她把同一句话说了两次（11-08 22:01 实锤：
 * 盒子里「手边已经切到另一个画面了。」×2，日志里生成只有一次）。
 */
function subtitle ({ text, skipDm, seq } = {}) {
  const auth = sayContexts.get(Number(seq))
  if (auth) {
    try { if (continuity && auth.context !== continuity.outputContext()) return { ok: false, reason: 'stale-context' } } catch { return { ok: false, reason: 'unknown-context' } }
    if(auth.sourceCurrent&&!deliveryCurrent({seq,deliveryKey:auth.deliveryKey}))return{ok:false,reason:'stale-source'}
  }
  const t = require('./companion/presenceClaims').clean(String(text || '').trim(), !!(auth && auth.returnEventId))
  if (!t) return { ok: false }
  /* 0.84.0：字幕带上它属于哪一句（seq）。渲染层据此丢弃「上一句的迟到译文」——
     被打断/换句后，旧译文不许过几秒又贴到气泡上。 */
  bcast('pet:cmd', { kind: 'say-sub', text: t.slice(0, SAY_MAX_CHARS), seq: Number(seq) || 0 })
  // 弹幕层开着时，弹幕那边也要跟着换字（不然弹幕还是原语言、气泡没了就永远读不到译文）
  if (!skipDm) { try { require('./danmaku').replaceLast(t) } catch {} }
  return { ok: true }
}

/* ------------------------------------------------- 正文内嵌动作标记（0.45.34）
 * 真机事故（用户 2026-10-31 00:30）：模型（deepseek 系）不发 function call，
 * 把 pet_act 写成正文里的 <pet_act><actions>["坐下"]</actions></pet_act>——
 * 没人解析就原样显示（用户看到一堆「错误」标签），动作也没播（「坐不下」）。
 * 出口统一接住：解析出动作词、从文本里剥掉。调用方决定要不要真播。 */
function parseActWords (body) {
  const s = String(body || '').trim()
  if (!s) return []
  let arr = null
  try { const j = JSON.parse(s); if (Array.isArray(j)) arr = j } catch { }
  if (!arr) arr = s.replace(/】\s*【/g, '，') // 【坐下】【摇头】连写先拆开
    .replace(/^[\[\]“”"'，、\s]+|[\[\]“”"'，、\s]+$/g, '').split(/[,，、\n]+/)
  return arr
    .map((x) => String(x).trim().replace(/^["'【】\[\]\s]+|["'【】\[\]\s]+$/g, ''))
    .filter(Boolean)
    .slice(0, 6)
}

/* 0.64.7 英文畸变名→中文动作词：她被新词表教的是【中文动作词】，但历史 few-shot 里
 * 拷着旧 [action:shy]/【动作:shy】格式（11-14 20:32 实锤），渲染层 SPINE_WORD_MAP 零英文键，
 * 英文语义只能走 pet.js 旧英文表（部分回退泛用 oneshot）。归一前先翻成中文词走新词表。 */
const ACT_EN2ZH = {
  shy: '害羞', acknowledge: '真诚回应', disagree: '不服气', think: '思考',
  explain: '介绍', excited: '兴奋', wave: '挥手', surprised: '吓一跳',
  comfort: '抱抱', playful: '俏皮', invite: '邀请'
}
const actZhOf = (v) => ACT_EN2ZH[v] || null
const INLINE_PRESETS = require('../shared/expression-presets')

function extractInlineAct (text, opts) {
  const keepMarkers = opts && opts.keepMarkers === true
  const repl = (words) => (keepMarkers && words && words.length) ? '⟦act:' + words.join('/') + '⟧' : ' '
  const actions = []
  let t = String(text || '')
  const zhOf = actZhOf
  const pushAct = (w) => { const v = String(w || '').trim(); if (v && !actions.includes(v)) actions.push(v) }
  const pushExprWords = (raw) => {
    for (const part of INLINE_PRESETS.splitExprList(raw)) {
      const word = String(part || '').trim()
      if (!word) continue
      const isFacialAlias = !!INLINE_PRESETS.resolveExpression(word) && !INLINE_PRESETS.matchPresetIds(word).length
      if (isFacialAlias) { pushAct(INLINE_PRESETS.resolveExpression(word)); continue }
      const preset = INLINE_PRESETS.resolvePreset(word)
      if (preset) { pushAct('preset:' + preset.id); continue }
      const fx = INLINE_PRESETS.resolveExpression(word)
      if (fx) { pushAct(fx); continue }
      const zh = zhOf(word.toLowerCase())
      if (zh) { pushAct(zh); continue }
      if (/^grp_[a-z0-9_]+$/i.test(word)) { pushAct('action:' + word); continue }
      if (/^drv:[\w.-]+$/i.test(word)) { pushAct('action:' + word); continue }
      if (/^action:/i.test(word)) { pushAct(word); continue }
      pushAct(word)
    }
  }
  const pushActToken = (raw) => {
    const word = String(raw || '').trim()
    if (!word) return
    const tagged = /^(?:动作|行动|行动)\s*[:：]\s*(.+)$/.exec(word)
    if (tagged) {
      const v = tagged[1].trim().toLowerCase()
      const zh = zhOf(v)
      if (zh) { pushAct(zh); return }
      if (/^grp_/.test(v) || /^drv:/.test(v)) { pushAct('action:' + v); return }
      if (/^[a-z_]+$/.test(v)) { pushAct('action:' + v); return }
      pushAct(tagged[1].trim()); return
    }
    const exprTagged = /^(?:表情|神态)\s*[:：]\s*(.+)$/.exec(word)
    if (exprTagged) { pushExprWords(exprTagged[1]); return }
    if (/^action:/i.test(word)) { pushAct(word); return }
    if (/^grp_[a-z0-9_]+$/i.test(word)) { pushAct('action:' + word); return }
    if (/^drv:[\w.-]+$/i.test(word)) { pushAct('action:' + word); return }
    if (/^facial_/i.test(word)) { pushAct(word); return }
    if (/^preset:/i.test(word)) { pushAct(word); return }
    const zh = zhOf(word.toLowerCase())
    if (zh) { pushAct(zh); return }
    if (/^[a-z_]+$/i.test(word)) { pushAct('action:' + word); return }
    pushAct(word)
  }
  // 0.98.53-rc.27-b39：任意标识符样 [action:xxx]（含未知语义）一律剥掉，不显示成乱码；
  // 非标识符（含空格/符号的普通方括号文本）原样保留不误伤（0.46.9 契约）。
  t = t.replace(/\[action\s*:\s*([^\[\]\r\n]+)\]/gi, (m, raw) => {
    const v = String(raw || '').trim()
    const low = v.toLowerCase()
    if (/^[a-z_][a-z0-9_]*$/i.test(low)) {
      const zh = zhOf(low)
      if (zh) { pushAct(zh); return repl([zh]) }
      pushAct('action:' + low); return repl(['action:' + low])
    }
    if (/^grp_[a-z0-9_]+$/i.test(v) || /^drv:[\w.-]+$/i.test(low)) {
      pushAct('action:' + v); return repl(['action:' + v])
    }
    if (/[+/,，、]/.test(v) && v.split(/[+/,，、]/).every((x) => /^(?:[a-z_][\w.-]*|drv:[\w.-]+)$/i.test(x.trim()))) {
      const before = actions.length
      const parts = v.split(/[+/,，、]/).filter(Boolean)
      for (const p of parts) {
        const pv = p.trim()
        const preset = INLINE_PRESETS.resolvePreset(pv)
        if (preset && !/^drv:/i.test(pv)) pushAct('preset:' + preset.id)
        else if (/^drv:/i.test(pv)) pushAct('action:' + pv.toLowerCase())
        else pushExprWords(pv)
      }
      return repl(actions.slice(before))
    }
    return m
  })
  // 0.98.53-rc.27-b39：[expr:...] [expression:...] [表情:...]
  t = t.replace(/\[(?:expr|expression|表情|神态)\s*[:：]\s*([^\[\]\r\n]+)\]/gi, (m, raw) => {
    const before = actions.length
    pushExprWords(raw)
    return repl(actions.slice(before))
  })
  // 0.46.43 畸变裸标签（0.64.7 回归）：模型偶尔把 [action:shy] 写丢前缀成 [shy]，
  // 只认 11 个正牌语义标签的裸写，其它方括号词（[mock]/markdown）一律不碰。
  t = t.replace(/\[\s*(acknowledge|disagree|think|explain|excited|wave|shy|surprised|comfort|playful|invite)\s*\]/gi, (m, v) => {
    const zh = zhOf(String(v).toLowerCase())
    if (zh) { pushAct(zh); return repl([zh]) }
    const act = String(v).toLowerCase()
    pushAct('action:' + act)
    return repl(['action:' + act])
  })
  // 0.98.53-rc.27-b39：【动作:...】/【行动:...】（全角畸变）——含未知标识符一律剥掉
  t = t.replace(/【\s*(?:动作|行动)\s*[:：]\s*([^\【】\r\n]+)\s*】/gi, (m, raw) => {
    const v = String(raw || '').trim()
    const low = v.toLowerCase()
    if (/^[a-z_][a-z0-9_]*$/i.test(low)) {
      const zh = zhOf(low)
      if (zh) { pushAct(zh); return repl([zh]) }
      pushAct('action:' + low); return repl(['action:' + low])
    }
    if (/^grp_[a-z0-9_]+$/i.test(v) || /^drv:[\w.-]+$/i.test(low)) { pushAct('action:' + v); return repl(['action:' + v]) }
    return m
  })
  t = t.replace(/【\s*(?:表情|神态)\s*[:：]\s*([^【】\r\n]+)\s*】/gi, (m, raw) => {
    const before = actions.length
    pushExprWords(raw)
    return repl(actions.slice(before))
  })
  /* 0.46.13 舞台指示兜底映射（用户两天第三次「手势还是没动」后的换路打法）：
   * 模型（deepseek 系、日语人格）在正文里写的是【少し照れる】【少し首をかしげる】
   * 这类舞台指示，[action:] 语法喂了每轮也不理——200 条历史全是【…】惯性，指令压不过。
   * 与其继续喂规则，不如把她的既有习惯当输入：识别【…】内的日/中动作关键词，
   * 映射成语义标签（11 标签计划，真机 /act 四路径已验证）或词表里有的中文动作词，
   * 并从正文剥掉（顺带 TTS 不再念出「【少し照れる】」）。认不出关键词的【…】
   * 原样保留（可能是正经强调文本，不误伤）。每条回复最多取 2 个（动作闸之外的第二道限）。
   * 词/标签都必须是渲染层已验证存在的：语义标签走 playSemanticAction 计划，
   * 中文词走 SPINE_WORD_MAP（278 词覆盖 95+53 组）。 */
  const STAGE_DIR_ACTIONS = [
    /* 0.71.3 补她的害羞高频写法（18:33 实锤被夸时写【耳が熱くなる】【口元を押さえる】全漏）： */
    [/照れ|恥ずか|テレ|耳が熱|顔が熱|頬が熱|火照|赤ら|赤面|口元を?押さ|口を覆|手で口|害羞|脸红|耳朵发热|捂嘴/, 'action:shy'],
    /* 0.72.1 补她的暖笑高频写法（19:11 真机【少し目を細めて】【口元をゆるめて】漏接） */
    [/目を細|口元を?ゆる|目尻を?下げ|笑みがこぼ|眼角弯|眯起眼笑/, '轻笑'],
    [/頷|うなず|点头|そうだね|わかった/, 'action:acknowledge'],
    [/首を振|いやいや|うんうん|摇头|不同意|不行/, 'action:disagree'],
    [/首をかし|首を傾|かしげ|歪头|考え|思案|思考|沉思|琢磨/, 'action:think'],
    [/驚き|驚く|びく|びっくり|ドキッ|はっと|吓一跳|惊讶|惊慌|慌张/, 'action:surprised'],
    [/手を振|手を揺|挥着手|挥手|バイバイ|じゃあね|またね/, 'action:wave'],
    [/いたずら|悪戯|ニヤ|にやり|俏皮|得意|得逞/, 'action:playful'],
    [/嬉し|楽しい|わーい|やった|兴奋|激动/, 'action:excited'],
    [/元気出|なでなで|安慰|摸摸|加油/, 'action:comfort'],
    [/こっち|おいで|招手|过来|邀请/, 'action:invite'],
    [/説明|说明|解説|解释|你看啊/, 'action:explain'],
    /* 0.46.14 补漏：真机 21:55 【少し笑う】没接住——「笑う」不在旧表（只有微笑/笑み），
     * 而这正是她最高频的舞台指示。注意顺序：ふふっ 是笑声语气归俏皮、笑う 归轻笑。 */
    [/笑う|笑っ|笑顔|くすり|くすっ|ふふ|微笑|笑み|にっこり|轻笑|偷笑|嘿嘿/, '轻笑'],
    [/目を丸|まじまじ|瞪|凝视/, 'action:surprised'],
    [/腕を組|抱臂|双臂交叉/, '抱臂'],
    [/頬杖|托腮/, '托腮'],
    [/伸び|伸懒腰/, '伸懒腰'],
    [/拍手|鼓掌|パチパチ/, '拍手'],
    [/耳打ち|内緒|悄悄话|耳语/, '悄悄话'],
    [/ガッツ|握拳|打气/, '加油'],
    [/座る|腰を下ろ|坐下/, '坐下'],
    [/立ち上が|站起来|起身/, '站起来'],
    /* 0.64.5 动作组扩容：词表源 AgentAtelierR docs/RYZA_MOTION_GROUP_CATALOG.md（148 组），
     * 渲染层 SPINE_WORD_MAP 本就全量能播——瓶颈是这里的关键词表太窄。补的都是
     * 她对话里真实出现过/高概率出现的舞台指示。动作闸（5 分钟冷却/分钟 2 个）不变。 */
    [/考え込|熟考|頭を抱|眉間|揉眉|太阳穴|困扰|头疼|愁/, '思索'],
    [/紹介|绍介|介绍|指差|指し示|指向|指了指|指的是/, '介绍'],
    [/よろこ|わくわく|興奮|ときめ|兴奋|乐得|拳を握|攥拳|搓手/, '兴奋'],
    [/肩を回|肩をほぐ|肩が凝|肩凝|转动肩|转肩|揉肩|肩膀酸/, '转动肩膀'],
    [/あぐら|脚を組|跷腿|盘腿|坐姿换了|换了个坐法/, '盘腿姿态'],
    [/身を乗り出|乗り出し|詰め寄|凑近|凑上前|凑过来|探头/, '靠近倾听'],
    [/後ずさ|たじろ|うんざり|后仰|往后退|退后半步|拉开距离|缩了缩/, '拉开距离'],
    [/手を差し出|差し出し|递给|递过去|递来|递上手/, '递手'],
    [/背中で手|背後で組|背手|背着手|双手背后|手在背后/, '双手在背后交握'],
    [/ねだる|図々|とぼけ|不服气|撅嘴|撇嘴|哼了一声/, '不服气'],
    [/関心|興味|耳を傾|倾耳|竖起耳朵|听得认真|认真听/, '感兴趣'],
    [/頷き返|合わせて笑|跟着笑|一起笑|笑了出来|大笑/, '轻笑'],
    /* 0.71.0 许愿动作（官方件组装，零自造动画）：躺下→官方驱动低头(sad_l_1)+官方闭眼表情
     * 的打盹组合（词表 grp_wish_01）；侧身走已移除——两套骨架均无 locomotion 动画（实锤）。 */
    [/横になる|寝転が|ゴロン|躺下|侧躺|打盹|犯困|小睡|眯一会|倒头就睡/, '躺下'],
    /* 0.71.0 官方姿态驱动许愿（gesture.json DriverDefs 94 条，渲染层 spine-drivers.js 实时执行）：
     * [action:drv:<id>] 直达官方弧度规格的注视/倾斜/身体跟随。
     * 0.71.2 词源统一：视线类中/日关键词在数组外直接复用模块级 WISH_ACT_MAP
     * （她的真实习惯是【日本語舞台指示】——顔を上げて/目を逸らす这类动词高频出现）。 */
  ]
  for (const [re, w] of WISH_ACT_MAP) STAGE_DIR_ACTIONS.push([re, w])
  // 0.98.53-rc.27-b39：【...】舞台指示不再有 14 字/前 2 个限制：
  // 凡属角色动作/神态/表情描写的【...】一律提取动作与表情语义并从正文剥离；
  // 正经标题/书名（【第一版·...】等）保留不误剥。
  t = t.replace(/【([^【】]*)】/g, (m, body) => {
    if (INLINE_PRESETS.isTitleBody(body)) return m
    const before = actions.length
    let staged = false
    for (const [re, w] of STAGE_DIR_ACTIONS) {
      if (re.test(body)) {
        if (/^action:/.test(w) && /[+]/.test(w)) pushAct(w)
        else if (/^action:/.test(w)) pushAct(zhOf(w.slice(7)) || w)
        else pushAct(w)
        staged = true
        break
      }
    }
    if (!staged) {
      const fx = INLINE_PRESETS.resolveExpression(body)
      if (fx) pushAct(fx)
      for (const id of INLINE_PRESETS.matchPresetIds(body)) pushAct('preset:' + id)
    }
    if (actions.length > before) return repl(actions.slice(before))
    if (INLINE_PRESETS.isStageMarkerBody(body)) return ' '
    return m
  })
  // 带标准 <actions> 包装的（容许漏写收尾标签）
  t = t.replace(/<pet_act>\s*<actions>([\s\S]*?)<\/actions>\s*(?:<\/pet_act>)?/gi, (m, body) => {
    const w = parseActWords(body)
    const before = actions.length
    for (const x of w) pushActToken(x)
    return repl(actions.slice(before).length ? actions.slice(before) : w)
  })
  // 裸 <pet_act>坐下</pet_act> / <pet_act>【坐下】【摇头】</pet_act>
  t = t.replace(/<pet_act>([\s\S]*?)<\/pet_act>/gi, (m, body) => {
    const w = parseActWords(body)
    const before = actions.length
    for (const x of w) pushActToken(x)
    return repl(actions.slice(before).length ? actions.slice(before) : w)
  })
  // <expr>...</expr> / <expression>...</expression> / <actions>...</actions>
  t = t.replace(/<(?:expr|exprs|expression|actions)>([\s\S]*?)<\/(?:expr|exprs|expression|actions)>/gi, (m, body) => {
    const before = actions.length
    pushExprWords(body)
    return repl(actions.slice(before))
  })
  // 漏了收尾标签的残尾巴（<pet_act>/<expr> 开头直到文本末尾）
  t = t.replace(/<pet_act>\s*(?:<actions>)?([\s\S]*)$/i, (m, body) => {
    const w = parseActWords(body)
    const before = actions.length
    for (const x of w) pushActToken(x)
    return repl(actions.slice(before).length ? actions.slice(before) : w)
  })
  t = t.replace(/<(?:expr|exprs|expression)>([\s\S]*)$/i, (m, body) => {
    const before = actions.length
    pushExprWords(body)
    return repl(actions.slice(before))
  })
  t = t.replace(/\s{2,}/g, ' ').trim()
  // 0.64.7 出口统一翻译：STAGE_DIR 等路径仍直接产 action:english（如【少し照れる】→
  // action:shy），渲染层英文计划表部分回退泛用 oneshot——统一翻成中文词走 SPINE_WORD_MAP
  const acts = actions.map((a) => (a.indexOf('action:') === 0 ? (actZhOf(a.slice(7).toLowerCase()) || a) : a))
  if (!keepMarkers) return { text: t, actions: acts }
  // 相邻标记合并（模型一句话里连写两个动作，别让渲染层拆两段空台词）
  for (let i = 0; i < 3; i++) {
    t = t.replace(/⟦act:([^⟧]*)⟧\s*⟦act:([^⟧]*)⟧/g, (m, a, b) => '⟦act:' + a + '/' + b + '⟧')
  }
  const clean = t.replace(/⟦act:[^⟧]*⟧/g, '').replace(/\s{2,}/g, ' ').trim()
  return { text: t, clean, actions: acts }
}

/* 0.65.0 乱码重写洗掉动作标记（11-14 21:01 实锤）：assistant 主链先 extractInlineAct
 * 折好 ⟦act:害羞⟧ 标记，随后 0.46.77 乱码守卫把整句（含标记）丢给 LLM 重写——
 * 重写输出把标记当乱码洗没，广播无标记 → 渲染层整段路径 → 动作没演。
 * peelActMarks = 重写前的护送：剥下标记存序号，重写完 rewrap 按原顺序折回输出开头
 *（渲染层 splitSpeechScript 段 0 开口瞬间演）。纯函数，测试可锁。 */
function peelActMarks (text) {
  const marks = []
  const bare = String(text || '')
    .replace(/⟦act:[^⟧]*⟧/g, (m) => { marks.push(m); return '' })
    .replace(/\s{2,}/g, ' ').trim()
  return {
    bare,
    marks,
    rewrap: (out) => marks.length ? marks.join('') + String(out || '').trim() : String(out || '').trim()
  }
}

/* ------------------------------------------------------------- 入口 */

async function invoke (name, args, context) {
  switch (name) {
    case 'pet_say': return say(args)
    case 'pet_ask': return ask(args)
    case 'pet_move_to': return moveTo(args)
    case 'pet_act': return act(args)
    case 'pet_set': return set(args)
    case 'pet_quiet': return quiet(args)
    // 0.46.28 生活线三工具（她自己的目标：定/看/更新 → companion/goals.js 按工作区落盘）
    case 'goal_set': {
      const r = require('./companion').goalAdd(args || {}, context)
      if (!r || !r.ok) throw new Error((r && r.error) || '目标没记上')
      return { ok: true, id: r.goal.id, title: r.goal.title, status: r.goal.status }
    }
    case 'goal_list': {
      const list = require('./companion').goalList(context)
      return {
        count: list.length,
        goals: list.map((g) => ({
          id: g.id, title: g.title, status: g.status, stuck: !!g.stuck,
          detail: g.detail || '',
          latest: g.progress && g.progress.length ? g.progress[g.progress.length - 1].note : ''
        }))
      }
    }
    case 'goal_update': {
      const a = args || {}
      const r = a.action === 'progress'
        ? require('./companion').goalProgress(a, context)
        : require('./companion').goalClose({ ...a, status: a.action === 'abandon' ? 'abandon' : 'done' }, context)
      if (!r || !r.ok) throw new Error((r && r.error) || '没更新上')
      return { ok: true }
    }
    // 0.46.31 看视频：关键词/链接 → 视频信息+字幕全文（companion/biliWatch.js 薄接线刷B站模块）
    case 'bili_watch':
      return require('./companion/biliWatch').biliWatch(args || {})
    // 0.45.93 主动发 QQ：立刻发 / 排一条 / 查 / 取消（她答应了就要真发得出去）
    case 'qq_send': {
      const t = String((args && args.text) || '').trim()
      if (!t) throw new Error('要发的内容是空的')
      const r = await require('./companion').qqSendNow(t, 'qq_send')
      if (!r || !r.ok) throw new Error((r && r.error) || '没发出去')
      return { ok: true, sent: true, text: r.text, at: new Date(r.at).toLocaleTimeString('zh-CN', { hour12: false }) }
    }
    // 0.62.0 镜子：她主动看一眼自己（需要时才看——镔定的，没有定时器）
    case 'pet_look_self': {
      const r = await require('./companion/selfLook').look('她主动要看')
      if (!r.ok) return { ok: false, note: r.reason }
      return { ok: true, what_you_saw: r.text, cached: !!r.cached }
    }
    // 0.45.71 学习监督：真实聊天通道的 study_* 也走这条桥（懒加载，理由同上）
    case 'study_start':
    case 'study_peek':
    case 'study_stop':
      return require('./companion').studyTool(name, args || {})
    default: throw new Error('未知的伙伴工具: ' + name)
  }
}

function registerIpc () {
  const { ipcMain } = require('electron')
  ipcMain.on('pet:ask-answer', (_e, payload) => {
    const ok = answerAsk(payload || {})
    if (!ok) log('[petBridge] 收到过期的提问回答:', payload && payload.id)
  })
}

module.exports = { attach, setContinuity, invoke, registerIpc, answerAsk, pushPetConfig, subtitle, extractInlineAct, peelActMarks, waitVoiceDone, wasInterrupted, speaking, isQuiet: () => Date.now() < quietUntil, ACT_EN2ZH, wishWordsIn, moodActsIn, mapWishWord,
  deliveryAck, deliveryCurrent, trustedDeliverySender, bindPreparedSpeechRequest, diagnosticSay: args => say({...args,permit:diagnosticPermit}), preparedSay: (args, voice) => say({...args,preparedVoice:voice,permit:preparedPermit}), normalizeSayText, voiceOutcome, deliveryStatus: seq => ({...(deliveryState.get(Number(seq))||{})}),
  /* 0.88.1 R8-2：语音生命周期（注意力唯一入口靠它重算）+ 回传入口 + 诊断快照 */
  onVoiceLifecycle, voiceDone, VOICE_HARD_TIMEOUT_MS,
  voiceStats: () => ({ saySeq, lastSpeakSeq, voiceDoneSeq, lastInterruptSeq, staleVoiceDone, phase: voicePhase, deadline: voiceDeadline, lastEvent: lastVoiceEvent }),
  /* 0.80.0 常态语音分诊：triage 的 ack 走这条广播（渲染层 pet:cmd switch 出「嗯」） */
  bcastCmd: (data) => bcast('pet:cmd', data) }
