'use strict'
/**
 * AI 伴侣 · LLM 客户端
 * OpenAI 兼容 Chat Completions（SSE 流式）。远程 API 与本地部署模型
 * （Ollama / LM Studio / vLLM 等 /v1 兼容端点）走同一协议，只差 baseURL。
 * 支持工具调用（function calling），工具由 tools.js 执行后回填继续生成。
 */
const { log } = require('../logger')
const inferBus = require('./inferBus').singleton   // 0.53.1 推理仲裁：本地大活进 GPU 槽/小活让路
const { isLocalModelEndpoint: isLocalEndpoint } = require('../../shared/model-endpoint')

/** 瞬态错误（服务过载 429/5xx、网关抖动）→ 值得退避重试；流式已吐字就不重试（避免重复说话）。
 *  0.45.11：deepseek 高峰期一场活动第一轮就被 503 打断整场报废（真机日志实证），加上韧性。 */
const RETRYABLE_STATUS = new Set([429, 500, 502, 503, 504])
const RETRY_DELAYS_MS = [2000, 6000, 15000]

/* 0.58.4 本地端点关掉思考：qwen3.5 这类带 thinking 的模型会先吐几百上千字
 * 思维链（真机实测：一句 20 字的自言自语，reasoning 写了 804 字符、正文空、
 * 耗时 15 秒）；侧判读 8 秒预算必被吃光（日志「本地判读失败（aborted）→ 回落云端」），
 * 嘀咕线 90 秒死线也照样超时。Ollama 的 OpenAI 兼容层认 reasoning_effort:'none'
 * （chat_template_kwargs / think 字段在 /v1 这条路都不生效，实测），云端的
 * 同名参数各家语义不一，所以只在本地端点加。 */
function localExtra (baseUrl) {
  return isLocalEndpoint(baseUrl) ? { reasoning_effort: 'none' } : null
}

function wait (ms, signal) { return require('node:timers/promises').setTimeout(ms, null, { signal }) }

/* 0.50.0 本地大模型自动路由（主人拍板：副手+备胎）。0.50.1 加挂机位。
 * ROUTER 由 companion/index.js 注入（localLlm.pick）：本地在线才给参数，不在线 null。
 *  - side：旁路小活（chatOnce=判读/记忆提炼）本地优先，本地失败回落云端；
 *  - fallback：主对话（chatStream=她的声音）云主本地备——云端失败且流没吐过字才切
 *    （吐过字再切=同一句话说两遍；主人主动中断也绝不切）；
 *  - auto：挂机活动（chatStreamAuto=自主活动/嘀咕/日记/做梦/自语台词）本地优先，
 *    本地失败回落云端——她一个人的时候不烧云端 token。 */
// Cover direct adapter users as well as routed calls. The outer lease also spans
// retries and fallback decisions, so cancellation cannot become a new request.
function guarded (fn, background = true) {
  return args => inferBus.guard(signal => fn({ ...args, signal }), {
    signal: args.signal,
    background: args.background ?? background,
    local: isLocalEndpoint(args.baseUrl)
  })
}
const chatStreamImpl = guarded(streamRequest)
const chatOnceImpl = guarded(onceRequest)
let ROUTER = null
function setRouter (r) { ROUTER = r || null }

/**
 * 打开一次补全请求；瞬态错误/网络抖动在收到响应头之前重试。
 * 已建立流（res.ok）之后发生的事不在本函数管辖内——那之后重试有重复说话风险。
 */
async function openCompletion ({ url, headers, body, signal, label, noRetry = false, beforeRequest, background = true }) {
  let lastErr = null
  for (let attempt = 0; attempt <= (noRetry ? 0 : RETRY_DELAYS_MS.length); attempt++) {
    if (attempt > 0) {
      const delay = RETRY_DELAYS_MS[attempt - 1]
      log(`[llm] ${label}瞬态错误（${lastErr && lastErr.status || '网络'}），${Math.round(delay / 1000)}s 后重试（第 ${attempt}/${RETRY_DELAYS_MS.length} 次）`)
      await wait(delay, signal)
      if (signal && signal.aborted) throw lastErr || new Error('aborted')
    }
    signal?.throwIfAborted()
    if (isLocalEndpoint(url) && (background ? inferBus.isGamePeriod() : inferBus.isGameActiveNow())) throw Error('game-yield')
    const requestBody = JSON.stringify(body)
    // Admission can change inside a completed tool or retry wait. Check at the
    // actual submission boundary; a gate failure is not a transport retry.
    if (typeof beforeRequest === 'function') beforeRequest()
    signal?.throwIfAborted()
    if (isLocalEndpoint(url) && (background ? inferBus.isGamePeriod() : inferBus.isGameActiveNow())) throw Error('game-yield')
    try {
      const res = await fetch(url, { method: 'POST', headers, signal, body: requestBody, ...(noRetry && { redirect: 'error' }) })
      if (res.ok) return res
      const text = await res.text().catch(() => '')
      const err = new Error(`LLM ${res.status}: ${text.slice(0, 300)}`)
      err.status = res.status
      lastErr = err
      if (!RETRYABLE_STATUS.has(res.status)) throw err   // 401/400 这类重试也没用，直接抛
    } catch (e) {
      if (e && e.status && !RETRYABLE_STATUS.has(e.status)) throw e  // 不可重试的 HTTP 错
      lastErr = e
      if (signal && signal.aborted) throw e              // 主动中断（主人回来/超时）绝不重试
      // 网络抖动（fetch TypeError 等）→ 走下一轮重试
    }
  }
  throw (lastErr || new Error('LLM 请求失败'))
}

/**
 * 流式对话。onDelta(text) 逐段回调；遇到工具调用时执行 tools 并自动续轮。
 * 返回 { content, toolResults }
 */
async function streamRequest ({ baseUrl, apiKey, model, messages, temperature = 0.8, tools, toolExec, signal, onDelta, maxRounds = 4, extra, requireTerminal = false, noRetry = false, beforeRequest, background = true }) {
  const base = String(baseUrl || '').replace(/\/+$/, '')
  const url = /\/chat\/completions$/.test(base) ? base : base + '/chat/completions'
  const headers = { 'Content-Type': 'application/json' }
  if (apiKey) headers.Authorization = 'Bearer ' + apiKey

  const roundMessages = [...messages]
  const toolResults = []
  const finishReasons = []
  let content = ''
  const roundLimit = Math.max(1, Number(maxRounds) || 4)

  for (let round = 0; round < roundLimit; round++) {
    if (requireTerminal && signal && signal.aborted) throw new Error('aborted')
    // extra 先摊开再写关键字段：调用方只能加参数（reasoning_effort/max_tokens…），
    // 覆盖不了 model/messages/stream 这些协议骨架
    const body = { ...(extra && typeof extra === 'object' ? extra : {}), model, messages: roundMessages, temperature, stream: true }
    if (tools && tools.length) body.tools = tools
    // A failed strict POST may still be running on the server. Its caller must
    // prove that request stopped before another submission can be attempted.
    const res = await openCompletion({ url, headers, body, signal, label: 'chatStream ', noRetry: noRetry || requireTerminal, beforeRequest, background })
    // SSE 解析
    let buf = ''
    let roundContent = ''
    /* 0.45.66 thinking 模式必须把思维链带回去。
     * 真机实测（tools/vision-probe.js 同款探针脚本）：只发 assistant{tool_calls} 不回传
     * reasoning_content，DeepSeek 直接 400「The reasoning_content in the thinking mode
     * must be passed back to the API」。而本文件原先压根不读这个字段——意味着任何
     * 工具调用走到第二轮都可能整体失败（她「记住」「看屏」「开程序」全在工具链上）。
     * 这里把流里的思维链攒起来，回填 assistant 消息时原样带上。 */
    let roundReasoning = ''
    const calls = [] // { id, name, arguments }
    let roundTerminal = false
    let roundFinish = ''
    let streamChars = 0
    const reader = res.body.getReader()
    const dec = new TextDecoder()
    function consumeLine (line) {
        if (!line.startsWith('data:')) return
        const data = line.slice(5).trim()
        if (!data) return
        if (data === '[DONE]') { roundTerminal = true; return }
        let j
        try { j = JSON.parse(data) } catch {
          if (requireTerminal) throw new Error('local-malformed-stream')
          return
        }
        if (requireTerminal && j.error) throw new Error('local-provider-error')
        const choice = j.choices && j.choices[0]
        const d = (choice && choice.delta) || {}
        // 思维链（DeepSeek 用 reasoning_content，部分网关叫 reasoning）：只攒不回显，
        // 下一轮随 assistant 消息带回去，否则 thinking 模式会 400
        const rsn = d.reasoning_content || d.reasoning
        if (typeof rsn === 'string' && rsn) roundReasoning += rsn
        if (d.content) {
          roundContent += d.content
          if (requireTerminal && content.length + roundContent.length > 4000) throw new Error('local-output-overflow')
          try { onDelta && onDelta(d.content) } catch {}
        }
        const tc = d.tool_calls
        if (Array.isArray(tc)) {
          for (const c of tc) {
            const idx = c.index != null ? c.index : 0
            if (requireTerminal && (!Number.isInteger(idx) || idx < 0 || idx >= 12)) throw new Error('local-malformed-stream')
            if (!calls[idx]) calls[idx] = { id: c.id || '', name: '', arguments: '' }
            if (c.id) calls[idx].id = c.id
            if (c.function && c.function.name) calls[idx].name += c.function.name
            if (c.function && c.function.arguments) calls[idx].arguments += c.function.arguments
            if (requireTerminal && (calls[idx].name.length > 120 || calls[idx].arguments.length > 16000 || calls[idx].id.length > 160)) throw new Error('local-output-overflow')
          }
        }
        if (choice && choice.finish_reason != null) {
          roundTerminal = true
          roundFinish = String(choice.finish_reason)
        }
    }
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        const text = dec.decode(value, { stream: true })
        streamChars += text.length
        if (requireTerminal && streamChars > 1000000) throw new Error('local-output-overflow')
        buf += text
        let i
        while ((i = buf.indexOf('\n')) >= 0) {
          consumeLine(buf.slice(0, i).trim())
          buf = buf.slice(i + 1)
        }
      }
      buf += dec.decode()
      if (buf.trim()) consumeLine(buf.trim())
    } finally {
      try { if (typeof reader.cancel === 'function') await reader.cancel() } catch {}
    }
    if (requireTerminal && !roundTerminal) throw new Error('LLM stream ended without terminal marker')
    // A length/refusal terminal is proof of stopped generation, but never proof
    // that tool arguments or the final artifact are complete.
    if (requireTerminal && roundFinish !== (calls.length ? 'tool_calls' : 'stop')) throw new Error('local-output-incomplete')
    if (requireTerminal && calls.some(c => !c || !c.name)) throw new Error('local-malformed-stream')
    if (requireTerminal && calls.length && round + 1 >= roundLimit) throw new Error('local-output-incomplete')
    finishReasons.push(roundFinish)
    content += roundContent
    if (!calls.length) break // 没有工具调用，对话结束

    // 工具调用轮：执行并回填
    const assistantMsg = {
      role: 'assistant',
      content: roundContent || null,
      tool_calls: calls.map((c) => ({
        id: c.id || 'call_' + round, type: 'function',
        function: { name: c.name, arguments: c.arguments || '{}' }
      }))
    }
    // thinking 模式要求原样带回思维链（空串也别塞，非 thinking 模型会当成未知字段）
    if (roundReasoning) assistantMsg.reasoning_content = roundReasoning
    roundMessages.push(assistantMsg)
    for (const c of calls) {
      if (signal && signal.aborted) throw new Error('aborted')
      let result
      try {
        const args = JSON.parse(c.arguments || '{}')
        result = toolExec ? await toolExec(c.name, args) : '工具不可用'
      } catch (err) {
        result = '工具执行失败: ' + (err && err.message)
      }
      // 工具返回 { text, image }（如 see_screen 截屏）→ 组装多模态 tool 消息。
      // cua 返回的 image 已是完整 dataURL（data:image/png;base64,...）——直接用，
      // 再拼前缀会变成「data:image/jpeg;base64,data:image/png;base64,...」双前缀，
      // API 报 Invalid base64 data 400（0.45.0 挡 3 真机踩中）。
      let toolContent = String(result)
      if (result && typeof result === 'object' && result.image) {
        const url = /^data:image\//.test(String(result.image))
          ? String(result.image)
          : 'data:image/png;base64,' + result.image
        toolContent = [
          { type: 'text', text: result.text || '截图如下' },
          { type: 'image_url', image_url: { url } }
        ]
      }
      log('[companion] 工具', c.name, '->', String(typeof result === 'object' ? result.text : result).slice(0, 200))
      toolResults.push({ name: c.name, result: typeof result === 'object' ? (result.text || '') : String(result) })
      roundMessages.push({ role: 'tool', tool_call_id: c.id || 'call_' + round, content: toolContent })
    }
  }
  return { content, toolResults, finishReasons, finishReason: finishReasons[finishReasons.length - 1] || '' }
}

/** 0.50.0 主对话：云主本地备。云端在流吐字前失败（429/5xx/断网/超时）→ 本地顶上；
 *  吐过字后失败不切（重复说话风险）；主人主动中断（signal.aborted）不切。 */
async function chatStream (args) {
  if (!ROUTER || typeof ROUTER.fallback !== 'function') return chatStreamImpl(args)
  let emitted = false
  const wrapped = args.onDelta ? (t) => { emitted = true; return args.onDelta(t) } : undefined
  try {
    return await chatStreamImpl({ ...args, onDelta: wrapped })
  } catch (err) {
    if ((args.signal && args.signal.aborted) || emitted || inferBus.isGamePeriod()) throw err
    const fb = ROUTER.fallback()
    if (!fb) throw err
    log('[llm] 云端失败（' + String(err && err.message || err).slice(0, 90) + '）→ 本地模型顶上（' + fb.model + '）')
    // 0.53.1 备胎本地也是 GPU 大活：进槽与 TTS/ASR 互斥
    return inferBus.run('llm', signal => chatStreamImpl({ ...args, signal, baseUrl: fb.baseUrl, apiKey: fb.apiKey, model: fb.model, extra: args.extra || localExtra(fb.baseUrl) }), { maxWaitMs: 90 * 1000, signal: args.signal, background: args.background, local: true })
  }
}

/** 0.50.1 挂机位（主人 11-09 拍板：晚上挂机/早上用电脑前/挂机不动时都走本地）。
 *  她一个人活动（自主活动/嘀咕/好奇心/日记/做梦/各类自语台词）不该烧云端 token——
 *  本地在线直接走本地，本地失败回落云端；主人主动中断（signal.aborted）不回落。
 *  与 chatStream（云主本地备，主对话质量优先）互补；字幕翻译不走这里（实时+质量敏感）。 */
async function chatStreamAuto (args) {
  const side = !inferBus.isGamePeriod() && ROUTER && typeof ROUTER.auto === 'function' ? ROUTER.auto() : null
  if (side) {
    try {
      log('[llm] 挂机活动走本地模型（' + side.model + '）')
      // 0.53.1 GPU 大活互斥：本地生成进槽（与 TTS/ASR 不同时抢卡），排队等更高优先级清完
      return await inferBus.run('llm', signal => chatStreamImpl({ ...args, signal, baseUrl: side.baseUrl, apiKey: side.apiKey, model: side.model, extra: args.extra || localExtra(side.baseUrl) }), { maxWaitMs: 90 * 1000, signal: args.signal, background: args.background, local: true })
    } catch (err) {
      if (args.signal?.aborted || (isLocalEndpoint(args.baseUrl) && inferBus.isGamePeriod())) throw err
      log('[llm] 本地挂机活动失败（' + String(err && err.message || err).slice(0, 90) + '）→ 回落云端')
    }
  }
  return chatStreamImpl(args)
}

/**
 * 一次性短问答（非流式）。
 *
 * 用途：不生成对话、只要一个判断的小任务（0.36.0 的语义判读器）。
 * 跟 chatStream 的区别：不需要 SSE、不需要工具、token 上限压得很小、
 * 自带硬超时（判读是旁路，慢了一律当失败，绝不能拖住主对话）。
 *
 * @returns {Promise<string>} 模型输出原文（空串表示没拿到内容，调用方应回退）
 */
async function onceRequest ({ baseUrl, apiKey, model, messages, temperature = 0, maxTokens = 220, timeoutMs = 8000, extra, signal, background = true }) {
  const base = String(baseUrl || '').replace(/\/+$/, '')
  if (!base || !model) throw new Error('判读器缺少 baseUrl/model')
  const url = /\/chat\/completions$/.test(base) ? base : base + '/chat/completions'
  const headers = { 'Content-Type': 'application/json' }
  if (apiKey) headers.Authorization = 'Bearer ' + apiKey

  const ctrl = new AbortController()
  const linked = AbortSignal.any([ctrl.signal, signal].filter(Boolean))
  const timer = setTimeout(() => { try { ctrl.abort() } catch { } }, Math.max(1000, Number(timeoutMs) || 8000))
  try {
    // 复用 openCompletion 的瞬态重试：硬超时（ctrl.abort）一旦触发 signal.aborted
    // 就不再重试，总时长封顶仍是 timeoutMs——旁路「慢了一律当失败」的语义不变。
    const res = await openCompletion({ url, headers, body: {
      ...(extra && typeof extra === 'object' ? extra : {}),
      model,
      messages,
      temperature,
      max_tokens: Math.max(32, Number(maxTokens) || 220),
      stream: false
    }, signal: linked, label: 'chatOnce ', background })
    const parse = (j) => {
      const c = j && j.choices && j.choices[0]
      return {
        out: String((c && ((c.message && c.message.content) || c.text)) || '').trim(),
        fin: (c && c.finish_reason) || ''
      }
    }
    let p = parse(await res.json())
    // 0.46.4 reasoning 模型（deepseek 等）会先吐 reasoning_content 再给正文：
    // 小预算调用经常思考就把 max_tokens 吃光，正文一字未出（finish_reason=length），
    // 表现为「模型空回复」——经历沉淀上线以来 0 次成功（全日志实证）。空 + length
    // 时原地用 3 倍预算重试一次；真·空回复（stop）不重试，照旧返回。
    // 0.54.1 重试上限 1200 → 1600：真机实锤 deepseek-flash 思考一句 25 字的自语就烧
    // 120+ tokens reasoning，360 的重试照样思考烧光再空一轮——上限不够思考模型用。
    if (!p.out && p.fin === 'length') {
      const res2 = await openCompletion({ url, headers, body: {
        model,
        messages,
        temperature,
        max_tokens: Math.min(1600, Math.max(64, (Math.max(32, Number(maxTokens) || 220)) * 3)),
        stream: false
      }, signal: linked, label: 'chatOnce 预算重试 ', background })
      p = parse(await res2.json())
    }
    return p.out
  } finally {
    clearTimeout(timer)
  }
}

/** 0.50.0 旁路小活：本地优先（副手位）。本地失败回落云端；云端没配也一样——
 *  本地在线时就算 apiBaseUrl 空着，判读/记忆提炼也能干活（以前直接抛「缺 baseUrl」）。
 *  0.53.1 小活让路：本地侧判读不进 GPU 槽立即跑（8s 预算不能排队）；llm 大活会等它清空。 */
async function chatOnce (args) {
  const side = !inferBus.isGamePeriod() && ROUTER && typeof ROUTER.side === 'function' ? ROUTER.side() : null
  if (side) {
    try {
      return await inferBus.runSide(signal => chatOnceImpl({ ...args, signal, baseUrl: side.baseUrl, apiKey: side.apiKey, model: side.model, extra: args.extra || localExtra(side.baseUrl) }), { signal: args.signal, background: args.background, local: true })
    } catch (err) {
      if (args.signal?.aborted || (isLocalEndpoint(args.baseUrl) && inferBus.isGamePeriod())) throw err
      log('[llm] 本地判读失败（' + String(err && err.message || err).slice(0, 90) + '）→ 回落云端')
    }
  }
  return chatOnceImpl(args)
}

/** 模型列表（本地端点 /v1/models），失败返回空数组 */
async function listModels ({ baseUrl, apiKey, signal }) {
  const base = String(baseUrl || '').replace(/\/+$/, '')
  const url = /\/models$/.test(base) ? base : base + '/models'
  try {
    const headers = {}
    if (apiKey) headers.Authorization = 'Bearer ' + apiKey
    const res = await fetch(url, { headers, signal: AbortSignal.any([signal, AbortSignal.timeout(3500)]) })
    if (!res.ok) return []
    const j = await res.json()
    return (j.data || []).map((m) => m.id).filter(Boolean)
  } catch {
    return []
  }
}

module.exports = {
  chatStream: guarded(args => chatStream({ background: false, ...args }), false),
  chatStreamAuto: guarded(chatStreamAuto), chatOnce: guarded(chatOnce),
  chatStreamImpl, chatOnceImpl, setRouter, listModels: guarded(listModels), localExtra, RETRY_DELAYS_MS
}
