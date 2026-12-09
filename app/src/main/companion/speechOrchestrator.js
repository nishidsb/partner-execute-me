'use strict'
/**
 * speechOrchestrator —— 语音编排与会话路由域（R1-3 从 companion/index.js 拆出）
 *
 * 原则：
 *  · 导入无副作用：不在 require() 时注册 IPC 或启动合成任务。
 *  · 复用既有 speechSession、ttsEndpointLane（经由 tts.js）与 ttsTiming；
 *    保持既有 generation、owner、取消、字幕/动作/送达紧前检查顺序。
 */

function createSpeechOrchestrator ({
  ipcMain,
  cfg,
  character,
  curRoleId,
  getCurWsDir,
  tts,
  ttsLocal,
  ttsTiming,
  speechSessionMod,
  resolveTtsRoute,
  cardVoiceParams,
  spokenOnly,
  subtitleFor,
  translateLine,
  langMismatch,
  getInferBus = () => require('./inferBus').singleton,
  getNarrationPreparation = () => null,
  getPetBridge = () => require('../petBridge'),
  bcast,
  log = () => { }
} = {}) {
  let speakRunSeq = 0
  let speakAbortCtl = null
  let speakOwner = null
  let speakBatchSeq = 0
  let speakBatchRun = null
  const imSpeechRuns = new Map()
  const speechOwnerSources = new WeakSet()

  function captureSpeechOwner (event, requestId) {
    const sender = event.sender
    if (!speechOwnerSources.has(sender)) {
      speechOwnerSources.add(sender)
      // Read the current owner at event time: a reused window can have started a
      // newer request since these listeners were first installed.
      const invalidate = reason => {
        speechSessions?.cancelSender(sender.id, reason)
        if (!speakOwner || speakOwner.senderRef !== sender) return
        cancelSpeech(reason, speakOwner)
      }
      sender.on('destroyed', () => invalidate('speech-owner-destroyed'))
      sender.on('render-process-gone', () => invalidate('speech-owner-crashed'))
      sender.on('did-start-navigation', (_event, _url, isInPlace, isMainFrame) => {
        if (isMainFrame && !isInPlace) invalidate('speech-owner-navigated')
      })
    }
    return { senderId: sender.id, requestId, senderRef: sender }
  }

  function capturePreparedSpeechOwner (event, payload) {
    const bridge = getPetBridge()
    if (!bridge.trustedDeliverySender(String(event.sender?.getURL?.() || '')) || !bridge.deliveryAck(payload) || !bridge.bindPreparedSpeechRequest(payload)) return false
    speakOwner = captureSpeechOwner(event, payload.requestId)
    return true
  }

  function cancelSpeech (reason = 'cancelled', owner = null) {
    const activeOwner = !!(owner && speakOwner && owner.senderId === speakOwner.senderId && owner.requestId === speakOwner.requestId)
    const stagingOwner = owner && speechSessions?.hasOwner(owner)
    if (owner && !activeOwner && !stagingOwner) return false
    if (typeof speakBatchRun !== 'undefined' && speakBatchRun && (!owner || activeOwner)) speakBatchRun.cancelled = true
    if (owner) speechSessions?.cancelOwner(owner, reason)
    else speechSessions?.cancelAll(reason)
    // An unsealed session owns no TTS run yet. Cancelling its staging owner must
    // not abort a different renderer's active batch or prepared-audio handoff.
    if (owner && !activeOwner) return true
    const prep = getNarrationPreparation()
    if (prep) prep.invalidate(reason)
    const cancellingReqId = speakOwner && speakOwner.requestId ? String(speakOwner.requestId) : ''
    speakRunSeq++
    try { speakAbortCtl?.abort() } catch { }
    speakAbortCtl = null
    speakOwner = null
    if (cancellingReqId) {
      try { ttsTiming.cancel(cancellingReqId, reason) } catch { }
    }
    try { ttsLocal.cancelPending(reason) } catch { }
    if (!owner) {
      for (const controller of imSpeechRuns.values()) controller.abort()
      imSpeechRuns.clear()
      bcast('companion:speech-cancel', { reason })
    }
    return true
  }

  function speechScopeCurrent (generation, roleId, workspace, signal) {
    return generation === speakRunSeq && !signal.aborted && roleId === curRoleId() && workspace === getCurWsDir()
  }

  function speakBatchProgress (payload, owner) {
    const run = speakBatchRun
    if (!run || !owner || run.owner?.senderId !== owner.senderId || run.owner?.requestId !== owner.requestId || payload?.id !== run.id) return false
    if (run.sessionId ? payload?.sessionId !== run.sessionId : payload?.sessionId != null) return false
    return run.advance(payload.i)
  }

  function registerSpeechSessionIpc (ipcMain) {
    ipcMain.handle('companion:speech-session-open', async (e, requestId, options = {}) => {
      const owner = captureSpeechOwner(e, requestId)
      return options && options.dynamic === true
        ? speechSessions.openDynamic(owner)
        : speechSessions.open(owner)
    })
    ipcMain.handle('companion:speech-session-append', (e, payload = {}) => speechSessions.append(
      captureSpeechOwner(e, payload.requestId), payload.sessionId, payload.index, payload.segment, payload.previousPrefixSha256
    ))
    ipcMain.handle('companion:speech-session-seal', async (e, payload = {}) => speechSessions.seal(
      captureSpeechOwner(e, payload.requestId), payload.sessionId, payload.finalCount, payload.finalPrefixSha256
    ))
    ipcMain.on('companion:speakBatchProgress', (e, payload) => {
      return speakBatchProgress(payload, { senderId: e.sender.id, requestId: payload?.requestId })
    })
    ipcMain.on('companion:speech-cancel', (e, requestId) => {
      if (typeof requestId === 'string' && requestId) cancelSpeech('renderer-interrupt', { senderId: e.sender.id, requestId })
    })
  }

  function registerSpeechIpc (targetIpcMain = ipcMain) {
    const ipcMainRef = targetIpcMain
    if (!ipcMainRef) return
    const bindHandlers = (ipcMain) => {
      // 触摸反应语音：短语合成（200 字内）
      ipcMain.handle('companion:tts', async (e, text, requestId) => speakWithCurrentConfig(text, captureSpeechOwner(e, requestId), { source: 'touch' }))
      // AI 回复朗读：整段合成（v0.5.0 起助手核心回复也要发声）
      ipcMain.handle('companion:speak', async (e, text, requestId) => speakWithCurrentConfig(text, captureSpeechOwner(e, requestId)))
      // 0.52.2 分句批量合成（边说边演流水线的合成侧）
      ipcMain.handle('companion:speakBatch', async (e, segments, requestId) => speakBatchStart(segments, captureSpeechOwner(e, requestId)))
      registerSpeechSessionIpc(ipcMain)
      // Prepared audio does not call a synthesis IPC. Its authenticated existing
      // speech-requested receipt must still bind the actual playing window/token.
      ipcMain.on('pet:delivery', (e, payload) => capturePreparedSpeechOwner(e, payload))
      ipcMain.on('companion:tts-timing', (_e, payload) => {
        try {
          const p = payload || {}
          const id = String(p.requestId || '')
          if (!id) return
          if (p.phase === 'onplaying') {
            ttsTiming.mark(id, 'onplaying')
            if (Number.isFinite(Number(p.playerPrepareMs))) {
              ttsTiming.setMeta(id, { playerPrepareMs: Number(p.playerPrepareMs) })
            }
            const snap = ttsTiming.summary(id)
            if (snap && snap.line) log(snap.line)
          } else if (p.phase === 'end') {
            ttsTiming.finish(id, p.reason || 'played')
          } else if (p.phase === 'cancel' || p.phase === 'failed') {
            ttsTiming.cancel(id, p.reason || p.phase)
          }
        } catch { }
      })
    }
    bindHandlers(ipcMainRef)
  }

  function ttsSlotRun (fn, signal) {
    return getInferBus().run('tts', fn, { maxWaitMs: 90 * 1000, signal })
  }

  function gsvFallbackOf (c) {
    if (!c || c.ttsGsvFallback === false) return null
    if ((c.ttsProvider || 'openai') === 'gptsovits') return null
    const textLang = c.gsvTextLang || (c.replyLang === 'ja' ? 'ja' : 'zh')
    return {
      baseUrl: c.gsvBaseUrl || 'http://127.0.0.1:9880',
      refAudio: c.gsvRefAudio || 'E:/ryza-tts/dereverb/genki3_ref.wav',
      promptText: c.gsvRefText || 'よーし、冒険の準備はばっちり、行こう、新しい遺跡へ',
      textLang,
      promptLang: 'ja'
    }
  }

  function ttsRouteConfig (c) {
    let route = null
    let error = null
    try { route = resolveTtsRoute(c) } catch (err) { error = err }
    return {
      route,
      error,
      options: error ? null : {
        provider: route ? route.provider : (c.ttsProvider || 'openai'),
        baseUrl: route ? route.baseUrl : (c.ttsProvider === 'fish' ? (c.fishBaseUrl || 'https://api.fish.audio/v1/tts') : (c.ttsBaseUrl || c.apiBaseUrl)),
        apiKey: route ? '' : (c.ttsProvider === 'fish' ? (c.fishApiKey || c.ttsApiKey || c.apiKey) : (c.ttsApiKey || c.apiKey)),
        refAudio: route ? route.refAudio : c.ttsRefAudio,
        textLang: route ? route.textLang : c.ttsTextLang,
        promptText: route ? route.promptText : c.ttsPromptText,
        promptLang: route ? route.promptLang : c.ttsPromptLang,
        localOnly: !!route?.localPreferred,
        fallback: route ? null : gsvFallbackOf(c)
      }
    }
  }

  async function _synthesizeOne (spoken, c, ac, isCurrent, roleId, correlationId = '') {
    if (!isCurrent() || ac.signal.aborted) return { ok: false, stale: true, lang: c.replyLang || 'zh' }
    let voiced = spoken
    {
      const rl = String(c.replyLang || '').trim()
      const nm = { zh: '中文', en: '英文', ja: '日文' }[rl] || ''
      if (nm && voiced && voiced.trim() && langMismatch(voiced, rl)) {
        try {
          const fixed = await translateLine(c, voiced, nm, ac.signal)
          if (fixed && !langMismatch(fixed, rl)) {
            log('[tts] 语种守卫：台词不是' + nm + '（' + voiced.slice(0, 24) + '），重写后合成')
            voiced = fixed
          } else if (fixed) {
            log('[tts] 语种守卫：重写结果仍不符（按原文合成）')
          }
        } catch { }
        // 重写期间被新一轮朗读顶掉 → 不再合成
        if (!isCurrent()) return { ok: false, stale: true, lang: c.replyLang || 'zh' }
      }
    }
    let localRoute = null
    try {
      const routeConfig = ttsRouteConfig(c)
      if (routeConfig.error) throw routeConfig.error
      localRoute = routeConfig.route
      const r = await tts.speak({
        roleId,
        ...routeConfig.options,
        model: c.ttsModel || 'tts-1',
        // 音色跟角色卡走（当前卡优先，全局 ttsVoice 只兜底）
        ...cardVoiceParams(c, character.get()),
        fishModel: c.fishModel, asmrVoiceId: c.fishAsmrVoiceId,
        format: c.fishFormat, latency: c.fishLatency, feeling: c.fishFeeling, tagDensity: c.fishTagDensity,
        speed: c.ttsSpeed || 1, text: voiced,
        signal: ac.signal,
        correlationId
      })
      if (!isCurrent()) return { ok: false, stale: true, lang: c.replyLang || 'zh' }
      return { ok: true, url: r.url, env: r.env, speed: r.speed, lang: c.replyLang || 'zh' }
    } catch (err) {
      if (!isCurrent() || ac.signal.aborted) return { ok: false, stale: true, lang: c.replyLang || 'zh' }
      if (localRoute || c.ttsLocalPreferred === true || ['TTS_BACKEND_STOP_UNCONFIRMED', 'TTS_ENDPOINT_STATE_UNAVAILABLE'].includes(err?.code)) {
        log('[tts] 本地 GPT-SoVITS 优先路径失败，保持当前音色不再切换：' + ((err && err.message) || err))
        return { ok: false, fallback: false, message: '本地语音合成失败：' + ((err && err.message) || err), lang: c.replyLang || 'zh' }
      }
      if (c.sovitsOn !== false) {
        try {
          const sv = await ttsSlotRun(() => {
            if (!isCurrent() || ac.signal.aborted) throw Object.assign(new Error('TTS cancelled'), { name: 'AbortError' })
            return ttsLocal.synthesizeSovits(spoken, c.replyLang || 'zh', () => c, { correlationId })
          }, ac.signal)
          if (!isCurrent()) return { ok: false, stale: true, lang: c.replyLang || 'zh' }
          return { ok: true, url: sv.url, env: sv.env, lang: c.replyLang || 'zh', local: true }
        } catch (e2) {
          log('[tts-local] SoVITS 回退失败: ' + (e2 && e2.message))
        }
      }
      if (c.indexTtsOn !== false) {
        if (!isCurrent() || ac.signal.aborted) return { ok: false, stale: true, lang: c.replyLang || 'zh' }
        try {
          const loc = await ttsSlotRun(() => {
            if (!isCurrent() || ac.signal.aborted) throw Object.assign(new Error('TTS cancelled'), { name: 'AbortError' })
            return ttsLocal.synthesize(spoken, c.replyLang || 'zh', () => c)
          }, ac.signal)
          if (!isCurrent()) return { ok: false, stale: true, lang: c.replyLang || 'zh' }
          return { ok: true, url: loc.url, env: loc.env, lang: c.replyLang || 'zh', local: true }
        } catch (e2) {
          log('[tts-local] IndexTTS 回退失败: ' + (e2 && e2.message))
        }
      }
      if (c.ttsMode === 'api') {
        log('[tts] 全链失败，按 0.46.56 规则保持安静（不落系统语音）：' + err.message)
        return { ok: false, fallback: false, message: '语音合成失败：' + err.message, lang: c.replyLang || 'zh' }
      }
      return { ok: false, fallback: true, message: err.message, lang: c.replyLang || 'zh' }
    }
  }

  async function synthesizeOne (spoken, c, ac, isCurrent, roleId, correlationId = '') {
    return _synthesizeOne(spoken, c, ac, isCurrent, roleId, correlationId)
  }

  function sysVoiceName () {
    const cur = character.get() || null
    return (cur && cur.voice && cur.voice.sysVoiceName) || cfg().sysVoiceName || ''
  }

  async function speakWithCurrentConfig (text, owner = null, { source = 'speech' } = {}) {
    const prep = getNarrationPreparation()
    if (prep) prep.invalidate('new-speech-request')
    const roleId = curRoleId()
    const workspace = getCurWsDir()
    const my = ++speakRunSeq
    try { if (speakAbortCtl) speakAbortCtl.abort() } catch { }
    const ac = new AbortController()
    speakAbortCtl = ac
    speakOwner = owner
    try { ttsLocal.cancelPending('朗读已被新的打断') } catch { }
    const c = cfg()
    let spoken = spokenOnly(String(text || ''))
    if (c.openccOn) {
      try {
        const OpenCC = require('opencc-js')
        const t2s = OpenCC.Converter({ from: 't', to: 'cn' })
        spoken = t2s(spoken)
      } catch (e) { log('[opencc] 转换失败，按原文朗读: ' + e.message) }
    }
    if (c.ttsMode !== 'api') {
      const cur = character.get() || null
      const voiceName = (cur && cur.voice && cur.voice.sysVoiceName) || c.sysVoiceName || ''
      return { ok: false, fallback: true, message: '语音合成未启用（当前为系统语音/关闭）', lang: c.replyLang || 'zh', voiceName }
    }
    const correlationId = (owner && owner.requestId) ? String(owner.requestId) : ('speak-' + my)
    ttsTiming.start(correlationId, {
      roleId,
      charLength: spoken.length,
      provider: c.ttsLocalPreferred ? 'gptsovits' : (c.ttsProvider || 'openai'),
      source,
      consumeUserSubmit: source !== 'touch'
    })
    ttsTiming.mark(correlationId, 'textReady')
    const r = await synthesizeOne(spoken, c, ac, () => speechScopeCurrent(my, roleId, workspace, ac.signal), roleId, correlationId)
    if (r && r.ok) return { ok: true, url: r.url, env: r.env, speed: r.speed, lang: c.replyLang || 'zh', voiceName: sysVoiceName() }
    if (r && r.stale) {
      ttsTiming.cancel(correlationId, 'stale')
      return { ok: false, stale: true, lang: c.replyLang || 'zh', voiceName: sysVoiceName() }
    }
    ttsTiming.cancel(correlationId, 'synth-failed')
    return { ...r, voiceName: sysVoiceName() }
  }

  async function speakBatchStart (segments, owner = null, sessionId = null, options = {}) {
    const dynamic = options?.dynamic === true
    speechSessions?.cancelOthers(sessionId, 'superseded-by-new-batch')
    const prep = getNarrationPreparation()
    if (prep) prep.invalidate('new-speech-batch')
    const roleId = curRoleId()
    const workspace = getCurWsDir()
    const my = ++speakRunSeq
    try { if (speakAbortCtl) speakAbortCtl.abort() } catch { }
    const ac = new AbortController()
    speakAbortCtl = ac
    speakOwner = owner
    try { ttsLocal.cancelPending('朗读已被新的打断') } catch { }
    const c = cfg()
    const configKey = value => {
      const source = value || {}
      const keys = Object.keys(source).filter(key => /tts|sovits|fish|apiKey|apiUrl|opencc|replyLang|sysVoice/i.test(key)).sort()
      return JSON.stringify(keys.map(key => [key, source[key]]))
    }
    const runConfigKey = dynamic ? configKey(c) : ''
    let run = null
    const isCurrent = () => {
      let valid = speechScopeCurrent(my, roleId, workspace, ac.signal)
      if (valid && dynamic) {
        try { valid = configKey(cfg()) === runConfigKey } catch { valid = false }
      }
      if (!valid && dynamic && run) run.cancel('speech-scope-changed')
      return valid
    }
    const id = ++speakBatchSeq
    const list = (Array.isArray(segments) ? segments : [])
      .map((s) => spokenOnly(String(s || '')))
    // Reject an invalid payload explicitly; never silently discard the tail of a reply.
    if (list.length > 512 || list.some(s => s.length > 2000) || list.reduce((n, s) => n + s.length, 0) > 32000) {
      return { ok: false, id, count: 0, message: '语音脚本过长', fallback: false }
    }
    // 注意：空段（纯动作段 say=''）必须保留占位——渲染层按段号对齐动作，过滤会错位
    if (c.openccOn) {
      try {
        const OpenCC = require('opencc-js')
        const t2s = OpenCC.Converter({ from: 't', to: 'cn' })
        for (let i = 0; i < list.length; i++) list[i] = t2s(list[i])
      } catch (e) { log('[opencc] 批量转换失败，按原文朗读: ' + e.message) }
    }
    if (c.ttsMode !== 'api' || (!list.length && !dynamic)) {
      return { ok: false, id, count: list.length, fallback: c.ttsMode !== 'api', lang: c.replyLang || 'zh', voiceName: sysVoiceName() }
    }
    let next = 0
    let consumed = -1
    const windowSize = 3 // At most the current segment and two prepared/in-flight successors.
    const creditWaiters = new Set()
    const appendWaiters = new Set()
    let workersDone = false
    const wake = () => {
      for (const resolve of creditWaiters) resolve()
      creditWaiters.clear()
      for (const resolve of appendWaiters) resolve()
      appendWaiters.clear()
    }
    const maybeRetireRun = () => {
      if (workersDone && (run.cancelled || (run.sealed && Number.isInteger(run.finalCount) && consumed >= run.finalCount - 1)) && speakBatchRun === run) {
        speakBatchRun = null
      }
    }
    ac.signal.addEventListener('abort', wake, { once: true })
    run = {
      id, owner, sessionId, generation: my, dynamic, sealed: !dynamic, finalCount: dynamic ? null : list.length, cancelled: false,
      advance: i => {
        if (!isCurrent() || !Number.isInteger(i) || i !== consumed + 1 || i >= list.length || i >= next) return false
        consumed = i
        log('[tts-trace] phase=playback-credit batch=' + id + ' segment=' + i)
        maybeRetireRun()
        wake()
        return true
      },
      append: (index, segment) => {
        if (!dynamic || run.sealed || run.cancelled || !isCurrent() || index !== list.length) return false
        if (!segment || typeof segment.say !== 'string' || segment.say.length > 2000 || list.length >= 512 || list.reduce((total, value) => total + value.length, 0) + segment.say.length > 32000) return false
        let say = spokenOnly(segment.say)
        if (c.openccOn) {
          try { say = require('opencc-js').Converter({ from: 't', to: 'cn' })(say) } catch (e) { log('[opencc] 流式段转换失败，按原文朗读: ' + e.message) }
        }
        list.push(say)
        wake()
        return true
      },
      seal: finalCount => {
        if (!dynamic || run.sealed || run.cancelled || !isCurrent() || !Number.isInteger(finalCount) || finalCount !== list.length || finalCount <= 0) return null
        run.sealed = true
        run.finalCount = finalCount
        maybeRetireRun()
        wake()
        return { ok: true, id, count: finalCount, dynamic: true, ...(sessionId ? { sessionId } : {}), lang: c.replyLang || 'zh', voiceName: sysVoiceName() }
      },
      cancel: reason => {
        if (run.cancelled || (speakBatchRun !== run && my !== speakRunSeq)) return false
        run.cancelled = true
        if (my === speakRunSeq) {
          speakRunSeq++
          try { ac.abort(reason || 'speech-session-cancelled') } catch { ac.abort() }
          if (speakAbortCtl === ac) speakAbortCtl = null
          if (speakOwner?.senderId === owner?.senderId && speakOwner?.requestId === owner?.requestId) speakOwner = null
          try { ttsLocal.cancelPending(reason || 'speech-session-cancelled') } catch {}
        } else {
          try { ac.abort(reason || 'speech-session-cancelled') } catch { ac.abort() }
        }
        wake()
        return true
      }
    }
    speakBatchRun = run
    const emit = (i, payload) => { try { bcast('companion:speakSeg', { id, i, ...(sessionId ? { sessionId } : {}), ...payload }) } catch { } }
    const worker = async () => {
      while (isCurrent()) {
        while (next >= list.length && !run.sealed && isCurrent()) {
          await new Promise(resolve => appendWaiters.add(resolve))
        }
        if (!isCurrent() || (next >= list.length && run.sealed)) return
        while (next >= Math.max(windowSize, consumed + windowSize) && isCurrent()) {
          await new Promise(resolve => creditWaiters.add(resolve))
        }
        if (!isCurrent()) return
        if (next >= list.length) continue
        const i = next++
        if (!list[i] || !list[i].trim()) { log('[tts-diag] 段 ' + i + ' 为空（纯动作段占位）'); emit(i, { err: 'empty' }); continue } // 空段：占位回执（动作在渲染层段首照演）
        try {
          const startedAt = Date.now()
          log('[tts-trace] phase=synth-start batch=' + id + ' segment=' + i + ' chars=' + list[i].length)
          // Translation does not delay audio. A late subtitle can update only its own playing segment.
          Promise.resolve().then(() => {
            if (!isCurrent()) return ''
            return subtitleFor(list[i], { config: c, signal: ac.signal })
          }).then(caption => {
            if (caption && isCurrent()) emit(i, { caption })
          }).catch(() => {})
          const r = await synthesizeOne(list[i], c, ac, isCurrent, roleId)
          log('[tts-trace] phase=synth-ready batch=' + id + ' segment=' + i + ' elapsedMs=' + (Date.now() - startedAt) + ' ok=' + !!r?.ok)
          log('[tts-diag] 段 ' + i + ' 合成返回 ok=' + (r && r.ok) + ' err=' + ((r && (r.message || r.err)) || (r && r.stale && 'stale') || '-'))
          if (!isCurrent()) return
          if (r.ok) emit(i, { url: r.url, speed: r.speed, env: r.env, local: !!r.local })
          else emit(i, { err: r.message || (r.stale ? 'stale' : 'synth-failed') })
        } catch (e) {
          log('[tts-diag] 段 ' + i + ' 合成抛异常: ' + String((e && e.message) || e))
          if (!isCurrent()) return
          emit(i, { err: String((e && e.message) || e) })
        }
      }
    }
    // 当前本地 pipeline 持有可变参考缓存，一次只提交一段，播放与下一段合成仍可重叠。
    const n = dynamic ? (c.ttsLocalPreferred === true || c.ttsProvider === 'gptsovits' ? 1 : 2)
      : Math.min(c.ttsLocalPreferred === true || c.ttsProvider === 'gptsovits' ? 1 : 2, list.length)
    Promise.all(Array.from({ length: n }, () => worker())).catch(() => {}).finally(() => {
      ac.signal.removeEventListener('abort', wake)
      workersDone = true
      maybeRetireRun()
    })
    log('[tts-batch] 分句合成启动 id=' + id + ' 段数=' + (dynamic ? 'dynamic' : list.length) +
      ' 段长=[' + list.map((s) => (s || '').length).join(',') + '] provider=' + (c.ttsProvider || 'openai') + ' ttsMode=' + c.ttsMode)
    return { ok: true, id, count: list.length, ...(dynamic ? { dynamic: true } : {}), ...(sessionId ? { sessionId } : {}), lang: c.replyLang || 'zh', voiceName: sysVoiceName() }
  }

  function currentSpeechSessionScope () {
    const c = cfg() || {}
    const relevant = {}
    for (const key of Object.keys(c).filter(k => /tts|sovits|fish|apiKey|apiUrl|opencc|replyLang|sysVoice/i.test(k)).sort()) relevant[key] = c[key]
    const fingerprint = require('node:crypto').createHash('sha256').update(JSON.stringify(relevant)).digest('hex')
    return { roleId: curRoleId(), workspace: getCurWsDir(), configFingerprint: fingerprint }
  }

  const speechSessions = speechSessionMod.createController({
    currentScope: currentSpeechSessionScope,
    startBatch: (segments, owner, sessionId) => speakBatchStart(segments, owner, sessionId),
    startDynamicBatch: (owner, sessionId) => speakBatchStart([], owner, sessionId, { dynamic: true }),
    appendDynamicBatch: (batch, index, segment) => {
      const run = speakBatchRun
      return !!(run && run.id === batch?.id && run.sessionId === batch?.sessionId && run.append(index, segment))
    },
    sealDynamicBatch: (batch, finalCount) => {
      const run = speakBatchRun
      return run && run.id === batch?.id && run.sessionId === batch?.sessionId ? run.seal(finalCount) : null
    },
    cancelDynamicBatch: (batch, reason) => {
      const run = speakBatchRun
      if (run && run.id === batch?.id && run.sessionId === batch?.sessionId) run.cancel(reason)
    }
  })

  async function imSynthesize (text, roleId) {
    const c = cfg()
    if (!c || c.ttsMode !== 'api') return { ok: false, reason: 'browser-tts' }
    const clean = String(text || '').trim()
    if (!clean) return { ok: false, reason: 'empty' }
    let char = null
    try { char = character.list().find((x) => x.id === roleId) || null } catch { }
    const routeConfig = ttsRouteConfig(c)
    if (routeConfig.error) return { ok: false, reason: 'invalid-local-route', message: routeConfig.error.message }
    const speechKey = String(roleId || '')
    imSpeechRuns.get(speechKey)?.abort()
    const controller = new AbortController()
    imSpeechRuns.set(speechKey, controller)
    let audio
    try {
      audio = await tts.speak({
        roleId,
        ...routeConfig.options,
        model: c.ttsModel || 'tts-1',
        ...cardVoiceParams(c, char),
        fishModel: c.fishModel, asmrVoiceId: c.fishAsmrVoiceId,
        format: c.fishFormat, latency: c.fishLatency, feeling: c.fishFeeling, tagDensity: c.fishTagDensity,
        speed: c.ttsSpeed || 1, text: clean, signal: controller.signal
      })
      if (controller.signal.aborted) return { ok: false, reason: 'cancelled' }
    } catch (err) {
      if (controller.signal.aborted) return { ok: false, reason: 'cancelled' }
      throw err
    } finally {
      if (imSpeechRuns.get(speechKey) === controller) imSpeechRuns.delete(speechKey)
    }
    if (!audio || !audio.url) return { ok: false, reason: 'synth-failed' }
    const { fileURLToPath } = require('node:url')
    let localPath = String(audio.url)
    try { localPath = fileURLToPath(audio.url) } catch { }
    return { ok: true, path: localPath, speed: audio.speed || 1 }
  }

  return {
    registerSpeechIpc,
    cancelSpeech,
    synthesizeOne,
    speakWithCurrentConfig,
    speakBatchStart,
    ttsRouteConfig,
    imSynthesize
  }
}

module.exports = { createSpeechOrchestrator }
