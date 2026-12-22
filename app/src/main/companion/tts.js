'use strict'
/**
 * AI 伴侣 · TTS
 * provider=openai：OpenAI 兼容 /v1/audio/speech —— OpenAI、本地 fish-speech /
 *   IndexTTS 的 OpenAI 兼容服务都能接。合成 mp3 存临时文件，渲染层播放。
 * provider=fish：Fish Audio 官方 /v1/tts（https://api.fish.audio/v1/tts），
 *   支持 voice model reference_id、模型选择（s2.1-pro-free 等）、WAV/MP3、
 *   延迟策略、Drama 3 情绪标签增强（感情程度 / 句内演出密度）、ASMR 音色。
 * provider=gptsovits：GPT-SoVITS api_v2（http://127.0.0.1:9880/tts），
 *   本地运行零费用，可带参考音频克隆音色，返回 wav。
 * browser 模式：渲染层 speechSynthesis（Windows 自带中文语音，零配置）。
 */
const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')
const { app, net, session } = require('electron')
const { log } = require('../logger')
// 0.45.98 朗读只念台词：剥掉「（QQ）」前缀和拼在后面的括号译文
// （用户 11-02：TTS 变成日语念一遍、中文念一遍——那段中文其实是字幕，不该念）。
const { plainText } = require('../../shared/reply-text')
const { createEndpointLane } = require('./ttsEndpointLane')
const { isLocalModelEndpoint } = require('../../shared/model-endpoint')
const ttsTiming = require('./ttsTiming')
const gsvWarmedEndpoints = new Set()

function throwIfAborted (signal) {
  if (!signal || !signal.aborted) return
  const error = new Error('TTS cancelled')
  error.name = 'AbortError'
  error.code = 'ABORT_ERR'
  throw error
}

/* 语音请求走独立 session：系统代理可能是「API 中转网关」，会接管 api.fish.audio
   并替换 Authorization（实测 Fish 收到的 key 与发送的不一致 → 401）。
   独立 session 可配置：跟随系统 / 强制直连 / 自定义代理规则。 */
let ttsSession = null
function getTtsSession () {
  if (!ttsSession) ttsSession = session.fromPartition('companion-tts-net')
  return ttsSession
}
/** 0.54.4 直连备用 session：系统代理挂掉（ERR_PROXY_CONNECTION_FAILED）时，
 * 云端合成全链死透——本地 IndexTTS 兜底要烧 240s 超时，她整段整段没声音。
 * 11-11 实锤：主日志两次 Fish 请求死在代理上（[tts] 全链失败…ERR_PROXY_CONNECTION_FAILED）。
 * 独立 direct session（不碰用户配置的 ttsProxy 模式，请求级临时改道）。 */
let ttsDirectSession = null
function getTtsDirectSession () {
  if (!ttsDirectSession) {
    ttsDirectSession = session.fromPartition('companion-tts-net-direct')
    ttsDirectSession.setProxy({ mode: 'direct', bypassList: ['localhost', '127.0.0.1', '<local>'] }).catch(() => { })
  }
  return ttsDirectSession
}
function setTtsProxy (mode) {
  const ses = getTtsSession()
  const m = String(mode || '').trim()
  const bypass = { session: ses, bypassList: ['localhost', '127.0.0.1', '<local>'] }
  if (!m || m === 'system') return ses.setProxy({ mode: 'system', ...bypass })
  if (m === 'direct') return ses.setProxy({ mode: 'direct', ...bypass })
  return ses.setProxy({ proxyRules: m, ...bypass })
}
/** 主进程 net.fetch + 专用 session（不走系统默认代理链路）。
 * v0.22.1 超时保护：之前没有超时，Fish 偶发网络挂起时请求永远不返回——
 * 日志表现为「fish key 长度=…」之后既没有「合成 bytes」也没有「Fish 非 2xx」，
 * 聊天回复/主动台词就没声音（触摸语音恰好赶上网络正常所以有声）。
 * 30s 后主动放弃 → 上层 catch → 返回 {ok:false} → 渲染层回退系统语音。 */
const TTS_TIMEOUT_MS = 30 * 1000
const GSV_TRANSPORT_TIMEOUT_MS = 180 * 1000
async function nfetch (url, opts = {}) {
  const { _timeoutMs = TTS_TIMEOUT_MS, ...requestOptions } = opts
  delete requestOptions._direct
  // 0.46.48 外部取消信号与超时并存（AbortSignal.any）——不能因为接了取消就把 30s 超时丢了
  const timeout = AbortSignal.timeout(_timeoutMs)
  const signal = requestOptions.signal ? AbortSignal.any([requestOptions.signal, timeout]) : timeout
  return net.fetch(url, {
    ...requestOptions,
    session: opts._direct ? getTtsDirectSession() : getTtsSession(),
    signal
  })
}

let gsvEndpointLane = null
function gsvLane () {
  if (gsvEndpointLane) return gsvEndpointLane
  const stateFile = path.join(app.getPath('userData'), 'companion', 'tts-endpoint-lane.json')
  gsvEndpointLane = createEndpointLane({
    load: () => {
      try { return JSON.parse(fs.readFileSync(stateFile, 'utf8')) } catch (error) {
        if (error.code === 'ENOENT') return null
        throw error
      }
    },
    save: state => {
      fs.mkdirSync(path.dirname(stateFile), { recursive: true })
      const pendingFile = stateFile + '.' + crypto.randomUUID() + '.tmp'
      try {
        fs.writeFileSync(pendingFile, JSON.stringify(state), 'utf8')
        fs.renameSync(pendingFile, stateFile)
      } catch (error) {
        try { fs.rmSync(pendingFile, { force: true }) } catch { }
        throw error
      }
    }
  })
  return gsvEndpointLane
}

let dir = null
function tmpDir () {
  if (!dir) {
    dir = path.join(app.getPath('userData'), 'companion', 'tts')
    fs.mkdirSync(dir, { recursive: true })
    // 清理超过 50 个的旧音频
    try {
      const files = fs.readdirSync(dir).map((f) => ({
        f, t: fs.statSync(path.join(dir, f)).mtimeMs
      })).sort((a, b) => b.t - a.t)
      files.slice(50).forEach((x) => fs.rmSync(path.join(dir, x.f), { force: true }))
    } catch {}
  }
  return dir
}

/** 朗读文本清洗（主人 2026-10-31 反馈：说话没必要连动作也念出来）：
 * 【动作/神态】括段只给气泡和动作链路看，TTS 一律剥掉只念台词。
 * 0.45.98 再去掉「（QQ）」前缀和结尾那段括号译文（那是给人看的字幕，不是台词）。
 * 若剥完全空（整条回复都是动作）则退回原文，避免拿空文本去合成报错。 */
/* 0.65.2 裸旁白剥离（11-14 21:14 实锤）：她把第三人称旁白和台词**裸写在一起**——
 * 「顔を少し横に傾けたが、すぐに元に戻し、声も少し下げて言った。「たっく、…」」
 * ——旁白没用【】包裹，spokenOnly 只剥【…】拦不住，整段连旁白带「言った（说道）」
 * 全进 TTS 被念出来（镔 21:43「把动作也当成tts了」）。0.64.2 拍板：旁白留进气泡
 * （文字间表达动作是保留价值），TTS 只念台词；0.64.9 硬规则只是教——0.46.13 教训
 * 历史惯性压过指令，出口接住：出现「叙述+说话引导动词+引号台词」结构 → 只留引号内容。 */
const NARRATE_LEAD_RE = /言った|言いました|言って|呟いた|呟いて|尋ねた|答えた|続けた|声を下げ|声を落と|小さな声で|说道|低声说|开口道|嘀咕道|轻声说/
function stripNarrationLead (t) {
  const s = String(t || '')
  if (!/[「『]/.test(s)) return s
  const qi = s.search(/[「『]/)
  if (qi <= 0) return s                     // 引号打头 = 本来就是纯台词
  if (!NARRATE_LEAD_RE.test(s.slice(0, qi))) return s   // 前缀没有说话引导 = 不是旁白结构
  const quotes = [...s.matchAll(/[「『]([^「」『』]+)[」』]/g)].map((m) => m[1]).join(' ')
  return quotes.trim() || s                 // 引号内容全空则不动（宁要原话不要哑）
}

function spokenOnly (text) {
  const src = String(text || '')
  const clean = plainText(src)
  // 0.52.2 ⟦act:…⟧ 内联动作标记只演不念（keepMarkers 模式下标记随正文走，到这里必须剥干净）
  const t = clean.replace(/⟦act:[^⟧]*⟧/g, ' ').replace(/【[^】]*】/g, ' ').replace(/\s{2,}/g, ' ').trim()
  // 0.65.2 裸旁白（无【】的第三人称叙述+引号台词）→ 只念引号里的台词
  return stripNarrationLead(t) || clean.trim() || src.trim()
}

/** 合成语音，返回 { url, env }，失败抛错（调用方按现有策略回退 browser TTS）
 * 0.54.4 代理失败直连重试：系统代理进程死掉时 Chromium 链路报
 * net::ERR_PROXY_CONNECTION_FAILED，直接判死太亏——直连重试一次，多数家庭网络
 * 根本不需要代理就能到 Fish。_direct 标记防死循环（直连再失败就真失败了）。 */
async function speak (opts) {
  // Keep a local-only fast gate in this module. This protects direct callers
  // even when the shared arbitration policy is being used for a remote TTS
  // request and prevents local CPU TTS from being selected during a game.
  const base = String(opts?.baseUrl || '')
  const localEndpoint = isLocalModelEndpoint(base)
  if (localEndpoint) {
    try { if (require('./inferBus').singleton.isGameActiveNow?.()) throw Error('game-yield') } catch (e) {
      if (e && e.message === 'game-yield') throw e
    }
  }
  return require('./inferBus').singleton.guard(signal => speakRequest({ ...opts, signal }), {
    signal: opts.signal, background: false, local: localEndpoint
  })
}
async function speakRequest (opts) {
  throwIfAborted(opts.signal)
  const cid = opts.correlationId ? String(opts.correlationId) : ''
  const text = spokenOnly(opts.text)
  const fn = opts.provider === 'fish' ? speakFish
    : opts.provider === 'gptsovits' ? speakGptSovits : speakOpenAI
  if (cid) ttsTiming.setMeta(cid, { provider: opts.provider || 'openai' })
  let err = null
  try {
    return await fn({ ...opts, text })
  } catch (e) {
    err = e
    if (opts.signal && opts.signal.aborted) throwIfAborted(opts.signal)
    if (e && /^TTS_(?:BACKEND_STOP_UNCONFIRMED|ENDPOINT_STATE_UNAVAILABLE)$/.test(e.code)) throw e
    if (!opts._direct && /ERR_PROXY/i.test(String((e && e.message) || ''))) {
      log('[tts] 代理链路失败（' + (e && e.message) + '），绕过代理直连重试')
      try {
        return await fn({ ...opts, text, _direct: true })
      } catch (e2) { err = e2 }
    }
  }
  throwIfAborted(opts.signal)
  // 0.66.0 回退链第一级：云端链全灭（Fish 断供/代理死/401）→ 本地 GPT-SoVITS api_v2 兜底。
  // fallback 由调用方注入（gsvFallbackOf(c)）；refAudio 等指向 9880 python 进程可见的路径。
  const fb = opts.fallback
  // A cloud TTS outage must not silently start a local GPT-SoVITS/IndexTTS
  // process during a foreground game. The local fallback is still used in
  // ordinary desktop periods, preserving the existing voice contract.
  let gameActive = false
  try { gameActive = !!require('./inferBus').singleton.isGameActiveNow?.() } catch {}
  if (fb && fb.baseUrl && !(gameActive && isLocalModelEndpoint(fb.baseUrl))) {
    try {
      log('[tts] 主链失败（' + ((err && err.message) || err) + '），回退本地 GPT-SoVITS：' + fb.baseUrl)
      if (cid) ttsTiming.setMeta(cid, { provider: 'gptsovits-fallback' })
      throwIfAborted(opts.signal)
      const audio = await speakGptSovits({ ...fb, text, speed: opts.speed, signal: opts.signal, correlationId: cid })
      throwIfAborted(opts.signal)
      // Synthesis prepares an audio file; only the renderer can confirm actual
      // playback. A memory-save failure must never repeat the synthesis.
      if (audio && audio.url) {
        try {
          const saved = require('./selfLedger').record('我这边云端的声音出了问题，这段语音已用本地声音准备好了', { roleId: opts.roleId })
          if (!saved) log('[tts] 亲手经历保存未确认，保留已准备好的语音')
        } catch (error) { log('[tts] 亲手经历保存未确认：' + (error && error.message)) }
      }
      return audio
    } catch (fbErr) {
      if (opts.signal && opts.signal.aborted) throwIfAborted(opts.signal)
      if (fbErr && /^TTS_(?:BACKEND_STOP_UNCONFIRMED|ENDPOINT_STATE_UNAVAILABLE)$/.test(fbErr.code)) throw fbErr
      log('[tts] 本地回退也失败（' + ((fbErr && fbErr.message) || fbErr) + '），放弃——渲染层回退系统语音')
    }
  }
  throw err
}

async function writeAudio (buf, ext, key, signal, precomputedEnv = null) {
  throwIfAborted(signal)
  if (buf.length < 512) throw new Error('TTS 返回内容过短')
  const file = path.join(tmpDir(), crypto.createHash('md5').update(key + Date.now()).digest('hex').slice(0, 12) + ext)
  fs.writeFileSync(file, buf)
  log('[companion-tts] 合成', buf.length, 'bytes', ext)
  // 0.46.63 口型包络：wav 才有 PCM 可解析（mp3 跳过，渲染层走正弦兜底）；已解析包络直接复用，避免二次解码
  let env = precomputedEnv || null
  if (!env && ext === '.wav') {
    try { env = require('./envelope').envelopeFromWav(buf) } catch { }
  }
  return { url: require('node:url').pathToFileURL(file).href, env }
}

async function speakOpenAI ({ baseUrl, apiKey, model = 'tts-1', voice = 'alloy', speed = 1, text, signal }) {
  const base = String(baseUrl || '').replace(/\/+$/, '')
  const url = /\/audio\/speech$/.test(base) ? base : base + '/audio/speech'
  const headers = { 'Content-Type': 'application/json' }
  if (apiKey) headers.Authorization = 'Bearer ' + apiKey
  const res = await nfetch(url, {
    method: 'POST', headers,
    body: JSON.stringify({ model, voice, input: String(text).slice(0, 1000), speed, response_format: 'mp3' }),
    signal
  })
  if (!res.ok) {
    const t = await res.text().catch(() => '')
    throw new Error('TTS ' + res.status + ': ' + t.slice(0, 200))
  }
  const audio = Buffer.from(await res.arrayBuffer())
  throwIfAborted(signal)
  return writeAudio(audio, '.mp3', text, signal)
}

/**
 * Fish Audio 官方 TTS（照抄参考应用的配置面板）：
 * POST https://api.fish.audio/v1/tts
 *   { text, reference_id, format: wav|mp3, chunk_length, normalize, latency, model }
 * 感情程度 → temperature 映射（参考 tts_emotion_intensity：0.55~0.90）；
 * 句内情绪演出密度 → Drama 3 标签增强（<emphasis>/<soft>… + [情绪] 提示）。
 * 文本含 [asmr]/[耳语] 提示时改用 ASMR 音色 reference_id，并开 normalize_loudness。
 * 语速 Fish API 不支持 → 返回 { url, speed } 由渲染层 playbackRate 实现。
 */
async function speakFish (opts) {
  const {
    baseUrl, apiKey, fishModel, voiceId = '', asmrVoiceId = '',
    format = 'wav', latency = 'normal', text, speed = 1,
    feeling = 0, tagDensity = 0, signal, correlationId = ''
  } = opts
  // 只认 fishModel（设置页 Fish 区块填的 s2.1-pro-free 等）；
  // 绝不能读通用 model 字段——调用方会传 OpenAI 的 'tts-1'，Fish 不认识导致 401
  const model = String(fishModel || 's2.1-pro-free')
  if (!apiKey) throw new Error('Fish Audio 需要填 API Key')
  if (!voiceId) throw new Error('Fish Audio 需要填 Voice model ID / reference_id')
  // key 指纹诊断（不落盘完整 key）：确认实际发送的 key 与用户填写的一致
  log('[companion-tts] fish key 长度=' + String(apiKey).length + ' 尾4位=…' + String(apiKey).slice(-4),
    '模型=' + model, 'voiceId 尾4位=…' + String(voiceId).slice(-4))
  const url = String(baseUrl || 'https://api.fish.audio/v1/tts').replace(/\/+$/, '')
  const endpoint = /\/tts$/.test(url) ? url : url + '/tts'
  // 文本清洗（参考 tts_text_normalizer）：LLM 输出里的标点/省略号怪癖直接进 TTS 会被读得很怪
  const cleaned = normalizeFishText(String(text).slice(0, 1200))
  const enhanced = enhanceFishText(cleaned, Number(feeling) || 0, Number(tagDensity) || 0)
  // 文本带 ASMR / 耳语提示且配置了 ASMR 音色 → 换音色 + 开响度均衡（参考 normalize_loudness）
  const useAsmr = /\[asmr\]|\[耳语\]/i.test(enhanced) && asmrVoiceId
  // 感情程度 0~100 → Fish temperature 0.55~0.90（参考 TtsEmotionIntensity 五档的连续版）
  const feeling01 = Math.max(0, Math.min(100, Number(feeling) || 0)) / 100
  const temperature = Number((0.55 + feeling01 * 0.35).toFixed(2))
  const body = {
    text: enhanced,
    reference_id: useAsmr ? asmrVoiceId : voiceId,
    format: format === 'mp3' ? 'mp3' : 'wav',
    chunk_length: 250,
    normalize: true,
    temperature,
    normalize_loudness: !!useAsmr,
    latency: latency === 'balanced' ? 'balanced' : 'normal'
  }
  const synthStartedAt = Date.now()
  // 关键：Fish Audio 的模型选择是 HTTP 请求头（不是 body 字段）——放 body 会被忽略，
  // 请求按默认付费模型计费 → 402「Insufficient API credit」；
  // 放 header 才能让 s2.1-pro-free 免费模型生效（参考项目实测 $0.00 调用）
  const cid = String(correlationId || '')
  if (cid) {
    ttsTiming.setMeta(cid, { attempts: 1 })
    ttsTiming.mark(cid, 'synthSubmit')
  }
  const res = await nfetch(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + apiKey, model: String(model || 's2.1-pro-free') },
    body: JSON.stringify(body),
    signal
  })
  if (!res.ok) {
    const t = await res.text().catch(() => '')
    // 完整落盘 Fish 的原始响应（含 request_id）+ 实际请求端点：区分「请求没到达官方」vs「官方拒绝」
    log('[companion-tts] Fish 非 2xx:', res.status, '端点=' + endpoint, '响应体=' + t.slice(0, 400))
    let msg = t.slice(0, 200)
    try {
      const j = JSON.parse(t)
      if (res.status === 402 || /insufficient/i.test(t)) {
        msg = 'Fish API 余额不足——API 额度与网页平台积分独立计费，请到 https://fish.audio/app/developers 查看或充值'
      } else if (res.status === 401) {
        msg = 'API Key 无效——请到 fish.audio 的 API Keys 页面重新复制完整 key'
      } else if (j.message) msg = j.message
    } catch {}
    throw new Error('Fish Audio ' + res.status + ': ' + msg)
  }
  const audio = Buffer.from(await res.arrayBuffer())
  throwIfAborted(signal)
  const r = await writeAudio(audio, body.format === 'mp3' ? '.mp3' : '.wav', text, signal)
  if (cid) ttsTiming.noteSlow(cid, Date.now() - synthStartedAt, 'fish')
  if (cid) ttsTiming.mark(cid, 'audioReady')
  // 计费取证：Fish 若在响应头回传实际计费模型/余额，落盘备查（主人反馈「积分动了」时对照）
  try {
    const h = {}
    for (const [k, v] of res.headers) {
      if (/model|billing|credit|quota|usage|remaining|balance/i.test(k)) h[k] = v
    }
    log('[companion-tts] Fish 成功响应取证: 请求模型=' + model + (Object.keys(h).length ? ' 响应头=' + JSON.stringify(h) : ' （响应头无计费字段）'))
  } catch { }
  return { ...r, speed: Math.max(0.5, Math.min(2, Number(speed) || 1)) }
}

/**
 * TTS 文本清洗（参考 tts_text_normalizer 简化版）：LLM 输出的标点怪癖会严重影响朗读观感。
 * - 压缩重复标点（！！！→！！、？？？→？？、！！！？→！！？）
 * - 修省略号（。。。/..→…；省略号后的つ/っ误读交给模型 normalize）
 * - 连续演出标签去重、[停顿] 标签设上限（每 80 字最多 3 个，参考暂停上限）
 */
function normalizeFishText (text) {
  let t = String(text || '').trim()
  if (!t) return t
  // 省略号归一
  t = t.replace(/。{2,}|．{2,}|\.{3,}|…{2,}/g, '……')
  // 压缩重复句尾标点：同种标点最多连用 2 个
  t = t.replace(/([！!?？～~])\1{2,}/g, '$1$1')
  // 逗号/顿号最多连用 1 个
  t = t.replace(/([，,、])\1+/g, '$1')
  // 连续演出/暂停标签去重（如 [停顿][停顿] / <soft><soft>）
  t = t.replace(/(\[(?:停顿|pause|呼吸|breath)\]\s*){2,}/gi, '$1')
  t = t.replace(/(<(?:soft|emphasis|whisper)>)(\s*\1)+/gi, '$1')
  // [停顿] 上限：每 80 字最多 3 个，超出部分删掉
  let pauseCount = 0
  t = t.replace(/\[停顿\]/g, () => {
    pauseCount++
    return pauseCount <= Math.max(3, Math.floor(t.length / 80) * 3) ? '[停顿]' : '，'
  })
  return t
}

/**
 * Drama 3 情绪标签增强（参考 AgentAtelierR fish_drama3_tags 的思路简化版）：
 * - 感情程度 feeling (0~100)：越高越倾向给整句加强调/轻语类包裹
 * - 句内演出密度 tagDensity (0~100)：控制对感叹/疑问/停顿句插 <emphasis>、[停顿] 等的频率
 * 不改变文本语义，只加 Fish Drama 3 认识的控制标签。
 */
function enhanceFishText (text, feeling, density) {
  let t = String(text || '').trim()
  if (!t || (feeling <= 0 && density <= 0)) return t
  const sentences = t.split(/(?<=[。！？!?；;\n])/).filter(Boolean)
  const f = Math.max(0, Math.min(100, feeling)) / 100
  const d = Math.max(0, Math.min(100, density)) / 100
  const out = sentences.map((s, i) => {
    let piece = s
    if (density > 0 && d > 0 && i % Math.max(1, Math.round(1 / Math.max(0.15, d))) === 0) {
      // 按密度挑句子插演出标签：感叹→<emphasis>，问句→轻柔提示，长句→停顿
      if (/[！!]/.test(s)) piece = '<emphasis>' + piece + '</emphasis>'
      else if (/[？?]/.test(s) && d > 0.4) piece = '<soft>' + piece + '</soft>'
      else if (piece.length > 18 && d > 0.6) piece = piece.replace(/，/, '，[停顿]，')
    }
    return piece
  })
  t = out.join('')
  if (feeling > 0 && f > 0.55) t = '[充满感情]' + t
  else if (feeling > 0 && f > 0.25) t = '[温柔]' + t
  return t
}

/** 0.66.2 本地合成音频体检：短句偶发「弱起/早停」（Fish 在时被主链掩盖，Fish 挂后显形：
 * 22:23 实锤段1 rms=[110,214,162,81,35,15,0,0,0,706,2423,4802,...] 前 0.6s 几乎无声、段2 只念半截）。
 * 口径：有声毫秒（rawRms > 峰值×12% 的 20ms 帧）vs 按字数期望时长（~130ms/字，下限 400ms）。
 * 解析失败返回 null（不拦，宁要原样不要误伤）。 */
function expectedMsOf (text) {
  return Math.max(400, String(text || '').length * 130)
}
function auditGsvAudioWithEnv (buf, text) {
  try {
    const parsed = require('./envelope').envelopeFromWav(buf)
    if (!parsed || !parsed.rawRms || !parsed.rawRms.length) return null
    const rms = parsed.rawRms
    const peak = Math.max(...rms)
    if (!(peak > 0)) return { voicedMs: 0, expectedMs: expectedMsOf(text), env: parsed }
    const thr = peak * 0.12
    return { voicedMs: rms.filter((v) => v > thr).length * parsed.frameMs, expectedMs: expectedMsOf(text), env: parsed }
  } catch { return null }
}
function auditGsvAudio (buf, text) {
  const res = auditGsvAudioWithEnv(buf, text)
  if (!res) return null
  return { voicedMs: res.voicedMs, expectedMs: res.expectedMs }
}

/** GPT-SoVITS api_v2：POST /tts，JSON 参数，返回 wav 音频流。
 * 0.66.2 合成后体检，不过（有声 < 期望 55%）自动重试一次、两版取有声更足的——宁要弱不要哑。 */
async function speakGptSovits ({ baseUrl, text, refAudio, textLang, promptText, promptLang, speed = 1, signal, localOnly = false, correlationId = '' }) {
  const base = String(baseUrl || '').replace(/\/+$/, '')
  const url = /\/tts$/.test(base) ? base : base + '/tts'
  const t0 = String(text).slice(0, 1000)
  // 0.66.3 出口语言护栏：文本含假名 → 必须按日语合成。text_lang 传错（如历史配置 'zh'）
  // 会让 api_v2 中文前端剥光假名、日文汉字按拼音读 → 「像中文又不像中文」的胡乱音节。
  let lang = textLang || 'zh'
  if (/[\u3040-\u309f\u30a0-\u30ff]/.test(t0) && lang !== 'ja') {
    log('[tts] 文本含假名但 text_lang=' + lang + '，出口强制改 ja（防音系错配）')
    lang = 'ja'
  }
  // 0.66.4 机械音消除采样参数（0.66.4 A/B 实锤：默认 temp1.0 是机械感主犯，B/C/D 降温后镔听「都不明显」；
  // C 确定性解码无额外收益且 91s 太慢、D 关并行无感 → 定案 B 配方：temp 0.6 + top_p 0.9 + cut0）。
  // 切分自适应：应用侧分句批量链的段通常 ≤60 字走 cut0 消拼接断裂；超长文本（IM/整段链）
  // 回退 cut5 防 CPU 内存暴涨与超长推理。
  const cut = t0.length <= 120 ? 'cut0' : 'cut5'
  const body = JSON.stringify({
    text: t0,
    text_lang: lang,
    ref_audio_path: String(refAudio || ''),
    prompt_text: String(promptText || ''),
    prompt_lang: promptLang || 'zh',
    temperature: 0.6,
    top_p: 0.9,
    top_k: 15,
    text_split_method: cut,
    speed_factor: Math.max(0.6, Math.min(1.65, Number(speed) || 1)),
    media_type: 'wav',
    streaming_mode: false
  })
  if (!refAudio) throw new Error('GPT-SoVITS 需要参考音频路径（设置里填 ref_audio_path）')
  const isLoopback = isLocalModelEndpoint(url)
  const useDirect = !!(localOnly || isLoopback)
  const cid = String(correlationId || '')
  if (cid) ttsTiming.setMeta(cid, { mode: gsvWarmedEndpoints.has(url) ? 'warm' : 'cold' })
  let best = null
  for (let attempt = 1; attempt <= 2; attempt++) {
    throwIfAborted(signal)
    if (cid) ttsTiming.setMeta(cid, { attempts: attempt })
    // User cancellation detaches delivery, not this submitted HTTP transport.
    // Keep ownership through the complete body; failure quarantines the endpoint.
    const gameAbort = new AbortController()
    const localBus = require('./inferBus').singleton
    if (isLoopback && localBus.isGameActiveNow?.()) throw Error('game-yield')
    const stop = isLoopback ? localBus.onGame?.(() => gameAbort.abort(Error('game-yield'))) : null
    let response
    try {
      response = await gsvLane().run(url, async () => {
        const res = await nfetch(url, {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body,
          _timeoutMs: GSV_TRANSPORT_TIMEOUT_MS,
          // User cancellation retains transport ownership for the established
          // lane contract. Entering a game is different: abort the local
          // request immediately, then quarantine an unconfirmed backend.
          ...(isLoopback ? { signal: gameAbort.signal } : {}),
          ...(useDirect ? { _direct: true } : {}),
          ...(localOnly ? { redirect: 'error' } : {})
        })
        if (!res.ok) return { ok: false, status: res.status, text: await res.text() }
        return { ok: true, buf: Buffer.from(await res.arrayBuffer()) }
      }, { signal, onTiming: cid ? (stage) => ttsTiming.mark(cid, stage) : undefined })
    } finally { stop?.() }
    throwIfAborted(signal)
    if (!response.ok) throw new Error('GPT-SoVITS ' + response.status + ': ' + response.text.slice(0, 200))
    const buf = response.buf
    const audit = auditGsvAudioWithEnv(buf, text)
    const ratio = audit ? audit.voicedMs / audit.expectedMs : 1
    if (!best || ratio > best.ratio) best = { buf, ratio, audit, env: audit && audit.env ? audit.env : null }
    if (best.ratio >= 0.55) {
      gsvWarmedEndpoints.add(url)
      const ready = await writeAudio(best.buf, '.wav', text, signal, best.env)
      if (cid) ttsTiming.mark(cid, 'audioReady')
      return ready
    }
    if (attempt < 2) {
      log('[tts] 本地合成体检不过（有声 ' + (audit ? Math.round(audit.voicedMs) : '?') + 'ms < 期望 ≥' +
        (audit ? Math.round(audit.expectedMs * 0.55) : '?') + 'ms），重试一次')
    }
  }
  log('[tts] 本地合成重试后仍偏空，用有声更足的一版（宁要弱不要哑）')
  gsvWarmedEndpoints.add(url)
  const ready = await writeAudio(best.buf, '.wav', text, signal, best.env)
  if (cid) ttsTiming.mark(cid, 'audioReady')
  return ready
}

/** Fish Audio 我的声音库（设置页「获取我的声音列表」用）：GET /model?self=true */
async function listFishVoices (apiKey) {
  if (!apiKey) throw new Error('需要先填 Fish Audio API Key')
  return require('./inferBus').singleton.guard(signal => fetchFishVoices(apiKey, signal), { background: false, local: false })
}
async function fetchFishVoices (apiKey, signal) {
  const res = await nfetch('https://api.fish.audio/model?self=true&page_size=100', {
    signal, headers: { Authorization: 'Bearer ' + apiKey }
  })
  if (!res.ok) {
    const t = await res.text().catch(() => '')
    throw new Error('Fish Audio ' + res.status + ': ' + t.slice(0, 200))
  }
  const j = await res.json()
  const items = Array.isArray(j.items) ? j.items : (Array.isArray(j) ? j : [])
  return items.map((m) => ({ id: m._id || m.id, title: m.title || '未命名声音' })).filter((x) => x.id)
}

module.exports = { speak, spokenOnly, stripNarrationLead, enhanceFishText, listFishVoices, setTtsProxy, tmpDir, auditGsvAudio, expectedMsOf }
