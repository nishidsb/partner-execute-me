'use strict'
/**
 * 0.50.0 本地大模型自动路由（主人 23:21 拍板：副手+备胎，端点 Ollama）
 *
 * 她自己按情况调本地大模型，主人不再需要在设置里切换模型槽：
 *  - 副手位：旁路小活（语义判读/记忆提炼这类 chatOnce）本地在线就优先走本地，省 token；
 *  - 备胎位：云端失败（429/5xx/断网/超时）时主对话自动切本地顶上，云端恢复自动切回
 *    （无状态——每次调用本来就先走云端，不存在要复位的切换状态）。
 *
 * 端点：OpenAI 兼容 /v1（Ollama 默认 http://127.0.0.1:11434/v1）。
 * 探测：GET /models，在线缓存 30s；失败冷却 60s（不给死端点刷请求）。
 * 选模：自动发现——过滤嵌入类模型（embed/bge/nomic/bert…），配置名优先，否则取第一个。
 * 本地不在线 = 一切照旧走云端，对她完全无感。
 */
const { log } = require('../logger')
const llm = require('./llm')
const inferBus = require('./inferBus').singleton   // 0.53.1 推理仲裁：url/model 推送给 keep_alive 心跳

let CFG = { on: true, url: 'http://127.0.0.1:11434/v1', model: '' }

function configure (c) {
  CFG = {
    on: !c || c.on !== false,
    url: String((c && c.url) || 'http://127.0.0.1:11434/v1').trim(),
    model: String((c && c.model) || '').trim(),
    // 0.54.4 auto/fallback 参数量上限（默认 9b：10GB 显存 Vulkan 卡的安全线，配置可覆盖）
    maxAutoB: Number(c && c.maxAutoB) > 0 ? Number(c.maxAutoB) : AUTO_MAX_B_DEFAULT
  }
  inferBus.setLocal(CFG.url, CFG.model)
}

/** 0.54.4 auto/fallback 池：参数量 ≤ 上限（解析不出参数量的不拦——宁可用错也别漏用） */
function autoPool (models) {
  const cap = CFG.maxAutoB || AUTO_MAX_B_DEFAULT
  const pool = (models || []).filter((m) => { const b = sizeOfB(m); return b <= cap })
  return pool.length ? pool : (models || [])
}

const UP_TTL_MS = 30000       // 在线：30s 内不重探
const DOWN_COOLDOWN_MS = 60000 // 离线：60s 内不重探（死端点不刷）
const EMBED_RE = /embed|bge|nomic|bert|minilm|rerank|e5-|gte-/i // 嵌入类模型不能对话
const SIZE_RE = /(\d+(?:\.\d+)?)\s*b\b/i   // 模型名里的参数量（qwen3.8:27b → 27）
const VL_RE = /-vl|vision/i                 // 视觉模型当文本用没问题，但同尺寸下排后
/* 0.54.3 游戏期「小模型自由支配」上限（主人拍板「4b 的话完全可以自由支配」）：
 * 全屏游戏时 27b（16.5GB，真机实锤总占用 18.4GB/显存只装下 6.6GB）必须让位，
 * 但 ≤5b 的小模型只有 ~3GB，游戏帧数扛得住——side 判读等小活照跑不误。 */
const GAME_LIGHT_MAX_B = 5
/* 0.54.4 auto/fallback 选模显存上限（11-12 实锤）：挂机活动挑了 qwen3.8:27b（17GB）
 * 在 10GB 显存 + Vulkan 的卡上必然 CPU/GPU 混合推理 → 超时/aborted，还把 inferBus
 * llm 槽占死（反复「等槽超 90s 放行并发」）。参数量超过上限的不进 auto/fallback 池，
 * fallback=显式配置名不受限（主人自己点的名他负责）。 */
const AUTO_MAX_B_DEFAULT = 9

let lastProbeAt = 0
let lastOk = false
let usableModels = []   // 0.50.1 按参数量降序（同尺寸 vl 靠后）——side 取最小求快，auto/fallback 取最大求质量
let pickedModel = ''
let probing = null

/* 0.76.0 游戏期驻留快照（A 卡 Vulkan 崩溃链根治，2026-11-16 取证实锤）：
 * 旧设计「游戏期 side 小活可用 ≤5b 小模型」漏算了冷加载的现实——游戏把磁盘 IO/显存
 * 吃满，加载 >8s side 预算→客户端断开→Ollama aborting load→下个小活再试……
 * 全程零成功纯空转（11/14 晚 server-4.log 十次 aborting load 实锤），每次循环都是
 * 一轮 Vulkan 大块显存申请，最终 device lost→llama-server 崩（WER 同桶 4 次），
 * 硬死机（11/15 00:06）也大概率同源。修法：游戏期只准用「已驻留」的模型——
 * /api/ps 快照（45s TTL，3s 超时，fetch 不触发加载）里没有的直接回 null 走云端。
 * pick 保持同步签名：快照异步刷新，首查为空宁可不跑（游戏期少一次判读无感）。 */
let gameResident = { at: 0, names: [] }
const GAME_RESIDENT_TTL_MS = 45 * 1000
function refreshGameResident () {
  const now = Date.now()
  if (now - gameResident.at < GAME_RESIDENT_TTL_MS) return
  gameResident.at = now   // 先占位防并发重入；失败也按空名单走（宁缺毋滥）
  const root = String(CFG.url || '').replace(/\/v1\/?$/, '').replace(/\/+$/, '')
  if (!root.includes(':11434')) return
  fetch(root + '/api/ps', { signal: AbortSignal.timeout ? AbortSignal.timeout(3000) : undefined })
    .then((r) => r.ok ? r.json() : Promise.reject(new Error('HTTP ' + r.status)))
    .then((j) => { gameResident = { at: Date.now(), names: ((j && j.models) || []).map((m) => String(m.name)) } })
    .catch(() => { gameResident = { at: Date.now(), names: [] } })
}

function sizeOfB (name) {
  const m = SIZE_RE.exec(String(name))
  return m ? parseFloat(m[1]) : 0
}

/** 探测端点并自动选模。缓存期内直接返回已知状态（force=true 强制重探）。 */
async function probe ({ force = false } = {}) {
  const now = Date.now()
  if (!force && now - lastProbeAt < (lastOk ? UP_TTL_MS : DOWN_COOLDOWN_MS)) return lastOk
  if (probing) return probing
  probing = (async () => {
    try {
      const models = await llm.listModels({ baseUrl: CFG.url, apiKey: '' })
      const usable = (models || []).filter((m) => !EMBED_RE.test(String(m)))
      if (usable.length) {
        lastOk = true
        // 0.50.1 参数量大在前（27b 优先于 4b）；同尺寸视觉模型靠后。配置名显式指定时无脑优先。
        usable.sort((a, b) => (sizeOfB(b) - sizeOfB(a)) ||
          ((VL_RE.test(a) ? 1 : 0) - (VL_RE.test(b) ? 1 : 0)))
        usableModels = usable
        // 0.54.4 默认选中也要过显存上限：pickedModel 喂给 inferBus 心跳，
        // 27b 当默认值会让心跳反复冷加载 17GB（显存暴涨祸及游戏期清理）
        pickedModel = (CFG.model && usable.includes(CFG.model)) ? CFG.model : autoPool(usable)[0]
        log('[localLlm] 本地端点在线（' + usable.length + ' 个可用模型），选用 ' + pickedModel)
        inferBus.setLocal(CFG.url, pickedModel)   // 0.53.1 心跳跟着选中的模型走
      } else {
        lastOk = false
        usableModels = []
        pickedModel = ''
        if ((models || []).length) log('[localLlm] 端点在线但只有嵌入类模型，不用于对话')
      }
    } catch {
      if (lastOk) log('[localLlm] 本地端点掉线，全部走云端')
      lastOk = false
      usableModels = []
      pickedModel = ''
    }
    lastProbeAt = Date.now()
    return lastOk
  })()
  try {
    return await probing
  } finally {
    probing = null
  }
}

/** 路由取参：本地可用给 {baseUrl, apiKey:'', model}，否则 null。
 *  0.50.1 分角色选模：显式配置名永远最优先；没配置时——
 *  - side（副手判读，8s 硬超时）取最小模型求快，大模型思考就把预算吃光必超时；
 *  - auto（挂机活动）/fallback（云端失败顶上主对话）取最大模型求质量，不在乎慢。
 *  只读缓存状态：在线 TTL 内给参数；离线冷却内直接 null；
 *  缓存过期则后台刷新（不阻塞调用方，先按已知状态走——本地真死了调用方自己会回落）。 */
function pick (role) {
  if (!CFG.on || !CFG.url) return null
  // 0.54.3 游戏期分级（替代 0.54.2 的一刀切 null）：大模型（>5b）让位，小模型（≤5b）
  // 只服务 side 级小活——判读/意译照常，27b 的挂机活动/聊天备胎在游戏期一律不用。
  // 小模型用完按 Ollama 默认 5min 自然滑出 + inferBus 清理器兜底，不会在游戏期堆积。
  if (inferBus.gameHold()) {
    if (role !== 'side' || !lastOk) return null
    const lights = usableModels.filter((m) => !VL_RE.test(m) && sizeOfB(m) > 0 && sizeOfB(m) <= GAME_LIGHT_MAX_B)
    if (!lights.length) return null
    const light = lights[lights.length - 1]
    // 0.76.0 游戏期只准用已驻留的模型（Vulkan device lost 崩溃链根治）：不在显存里
    // 就回 null——绝不在游戏期触发冷加载（加载必超 8s 预算=纯空转+显存抖动）。
    refreshGameResident()
    const resident = gameResident.names.some((n) => n === light || n.startsWith(light))
    if (!resident) return null
    return { baseUrl: CFG.url, apiKey: '', model: light, gameLight: true }
  }
  const fresh = Date.now() - lastProbeAt < (lastOk ? UP_TTL_MS : DOWN_COOLDOWN_MS)
  if (!fresh) probe().catch(() => { })
  if (!lastOk || !usableModels.length) return null
  let model = pickedModel
  if (!CFG.model) {
    if (role === 'side') {
      // 判读求快：参数量最小的纯文本模型（视觉模型让它干视觉的活）
      const pool = usableModels.filter((m) => !VL_RE.test(m))
      model = pool[pool.length - 1] || usableModels[usableModels.length - 1]
    } else {
      // 挂机活动/备胎求质量（不在乎慢）：参数量最大——但只在上限池内挑，
      // 显存放不下的大模型不是「慢」，是超时烧槽（0.54.4）
      model = autoPool(usableModels)[0]
    }
  }
  return { baseUrl: CFG.url, apiKey: '', model }
}

/** UI 状态（设置页探测按钮/状态行） */
function stats () {
  return { on: CFG.on, url: CFG.url, model: CFG.model, online: lastOk, picked: pickedModel, probedAt: lastProbeAt }
}

// This task uses the existing 4B text model only; never silently choose another
// larger model or the dedicated 0.8B coarse-classification backend.
function pickTalk () {
  const selected=pick('auto')
  if(!selected)return null
  const model=usableModels.find(m=>/^qwen3\.5:4b(?:$|[-:])/i.test(m))
  return model?{...selected,model}:null
}
module.exports = { configure, probe, pick, pickTalk, stats, _resetGameResident: () => { gameResident = { at: 0, names: [] } } }
