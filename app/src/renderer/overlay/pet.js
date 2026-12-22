'use strict'
;(function () {
/* 伙伴 · overlay 内嵌渲染
 * 独立透明 BrowserWindow 在本机被 Chromium 挂起合成器（画面冻结在第 1 帧，
 * 所有开关均无效），而桌面层 overlay 窗口合成正常——所以角色直接渲染在这里。
 * 逻辑与 companion/pet 窗口版本一致：立绘 / Spine（多运行时版本锁定）/ VRM。
 */
const $ = (id) => document.getElementById(id)
const basename = (p) => String(p || '').replace(/\\/g, '/').split('/').pop()
/* 诊断日志开关：心跳/位图 dump 都要读画布像素（getImageData 是真菊花），
 * 每 2 秒两次在高分屏上会把 GPU 读回拖慢整机光标。默认关，排障时在控制台
 * 执行 `window.__ryzaTrace = 1` 再重载即可打开。 */
const TRACE = () => !!window.__ryzaTrace

let vrmRuntime = null
let spineRuntime = null
let spineVideoLoadGeneration = 0
let spineRafStarted = false
let currentSig = ''
let generating = false
let petVoiceSendSeq = 0

/* 语音输入可能被主进程本地分诊静默/过期拦截，因而没有 assistant:done/error。
 * 这些返回只负责释放本轮 renderer 忙碌闸；真正的回复仍由 assistant 事件收口。 */
function sendPetVoice (text) {
  const my = ++petVoiceSendSeq
  const settle = (result) => {
    if (my !== petVoiceSendSeq) return
    if (result && (result.silent === true || result.stale === true || result.ok === false)) generating = false
  }
  try {
    Promise.resolve(window.aura.petChatSend(text, true)).then(settle, () => {
      if (my === petVoiceSendSeq) generating = false
    })
  } catch {
    if (my === petVoiceSendSeq) generating = false
  }
}

function isCanvasFlippedX (el) {
  if (!el) return false
  const inline = el.style?.transform || ''
  if (/scaleX\(\s*-1(?:\.0+)?\s*\)/i.test(inline)) return true
  const computed = getComputedStyle(el).transform || inline
  if (/scaleX\(\s*-1(?:\.0+)?\s*\)/i.test(computed)) return true
  const matrix = computed.match(/^matrix(?:3d)?\(\s*([^,]+)/i)
  return !!matrix && Number(matrix[1]) < 0
}

// ---- 伙伴增强状态 ----
let petScale = 0 // 0 = 尚未从设置读取
let wishDriveStart = null // spine 加载后注入：官方姿态驱动许愿（gesture.json DriverDefs）
let wishDriveStop = null // 仅由创建者 owner 取消其尚未自然结束的许愿姿态
let onTapHook = null // spine 加载后注入：轻点角色触发触摸反应
let resetPendingTouch = () => {}
let hideInputPanel = () => {}
/* 0.94.0（B 任务书）：触摸命中调试与骨架代次 */
let hitDebug = false            // 开发者叠层开关（config.global.companion.debugHitOverlay）
let lastHitFx = null            // 最近一次命中的 {regions, hit, at}（叠层绘制用）
let spineLoadGen = 0            // 骨架加载代次（重载+1，随触摸事件上报，宿主可判姿态过期）
let cursorScreen = null // 主进程广播的全局光标（屏幕坐标）
let cursorMoveAt = 0 // 最近一次光标移动时间（视线跟踪的保持/释放）
let positionChat = () => {} // v0.3.1 修复：由 setupChat 赋值，setupDrag 等外部作用域引用不再 ReferenceError
let positionBubble = () => {} // 同理：位置更新回调里要跟着角色重贴气泡
let positionAsk = () => {} // S3：提问气泡同样要跟着角色走

/* 合成器活性探针：rAF 只在合成器调度 BeginFrame 时触发。
 * 若 rAF 计数不涨而 setInterval 正常 → 合成器被挂起（画面冻结的真凶） */
let rafCount = 0
;(function probeRaf () { rafCount++; requestAnimationFrame(probeRaf) })()
function liveness () {
  return ' rAF=' + rafCount + ' vis=' + document.visibilityState
}

/* 忙/闲判定（Coopanion RESTING_FPS 同款）：走动/拖拽/说话/悬停=忙，其余=闲。
 * 忙时满帧，闲时渲染循环降到低帧率——待机呼吸在 15fps 下肉眼无差，GPU 直接省一半。
 * 给 spine 循环与 vrmStage 共用，所以放在模块级。 */
/* 部位 → 反应动作词表已于 0.95.0 移入 shared/touchReactions.js（可追溯反应表，
 * 旧六类键 breast/weast/arm_l/arm_r 在其入口归一；任意 motion_touch 兜底已删除——
 * 现场实锤腿/手被播成摸肚子）。语音词表见 speakTouch。 */
/* 0.94.0（B 任务书）：canonical 部位 → 旧动作/语音词表键。
 * 动作素材仍是 6 处（BB 时代录的）；新部位（face/shoulder/palm/thigh/calf/foot/
 * private_area）没有专属动作，走 motion_touch 兜底 + body 语音兜底——
 * **缺动作不缺感知**：部位上报永远先于动作播放。 */
function legacyKeyOf (part, side) {
  if (part === 'chest') return 'breast'
  if (part === 'waist') return 'weast'
  if (part === 'arm') return side === 'left' ? 'arm_l' : 'arm_r'
  if (part === 'head' || part === 'body') return part
  return 'body'
}
/** 播部位触摸反应动作（摸完接回 idle）。spineAnimCtx 由 showSpine 在骨架就绪后赋值。
 *  0.95.0 F3：反应表裁决（shared/touchReactions）——头/胸/腰/手臂用各自录制的
 *  专属动作；其余部位播表情轨中性反馈（眨眼），**绝不**拿数组里第一条 motion_touch
 *  伪装专属动作（现场实锤：腿/手被播成摸肚子）。缺一切反馈 = suppress，感知不丢。 */
function playTouchMotion (part, side) {
  // 形象包（无骨骼素材）：走程序化姿态，摸哪儿就动哪儿
  if (figureLoop && typeof figureLoop.play === 'function') {
    const word = part === 'head' ? 'blush' : (part === 'arm_l' || part === 'arm_r' ? 'wave' : part === 'weast' ? 'jump' : 'shy')
    if (figureLoop.play(word)) return { kind: 'figure' }
  }
  const ctx = spineAnimCtx
  if (!ctx || !ctx.state || !ctx.anims || !ctx.idle) return null
  if (ctx.video?.busy()) return null
  if (ctx.video?.owns()) ctx.video.restore()
  const TR = window.RyzaTouchReactions
  if (!TR) return null
  const r = TR.resolve(part, side || 'unknown', ctx.anims.map((x) => x.name))
  if (!r || r.kind === 'suppress') return null
  try {
    // 0.95.1 与手势链同款平滑混入（叠加层硬切会跳变）
    if (!ctx.mixWired) { try { ctx.state.data.defaultMix = 0.2 } catch {} ; ctx.mixWired = true }
    ctx.state.setAnimation(r.track, r.name, false)
    if (/^(foot|calf|thigh)$/.test(part) && ctx.posture) {
      const duration = Number(ctx.anims.find(a => a.name === r.name)?.duration) || 1.2
      ctx.posture.suspend(duration * 1000 + (r.track === 0 ? 200 : 4350))
    }
    if (r.track === 0) {
      ctx.state.addAnimation(0, spineIdleBackfillName(ctx), true, 0)
    } else {
      // 0.95.1 labeled 级叠加层（motion_add 晃脚/膝盖/亮掌）：播完保持 4s 再淡出，
      // 晃脚/摆手这类动作才有存在感（手势链 body 分支同款节奏）；定时器可重入。
      ctx.touchBodyTimers = ctx.touchBodyTimers || {}
      clearTimeout(ctx.touchBodyTimers[r.track])
      const ba = (ctx.anims || []).find((x) => x.name === r.name)
      const bd = Number(ba && ba.duration) || 1.2
      ctx.touchBodyTimers[r.track] = setTimeout(() => { try { ctx.state.setEmptyAnimation(r.track, 0.35) } catch {} }, Math.max(1500, bd * 1000 + 4000))
    }
    return r
  } catch (e) { console.warn('[pet-ov] 触摸动作播放失败:', e && e.message); return null }
}
/* ---- 0.52.0 Spine 空闲池轮换（对齐 VRM 侧 0.45.52 待机池）----
   idle 不再永远是同一条：池内随机换（避开当前这条）。硬保证：
   只有轨0 此刻真的在播池内 idle 才换（oneshot/触摸反应播一半绝不拦腰打断）；
   拖拽/走路时不换；气泡/说话不拦（说话时身体本来就在播 idle，换条待机反而更活）。 */
let idleRotateAt = 0
function scheduleIdleRotate () { idleRotateAt = Date.now() + 30000 + Math.floor(Math.random() * 60000) }

/* ---- 0.52.0 情绪→表情底色 ----
   needs.deflated（被打断自主活动的扫兴残量）映射 facial 轨的默认表情：
   ≥40 找「低落/难过」系，≥20 找「无奈/流汗」系；当前骨架没有对应动画就静默跳过。
   LLM 显式发词（playSpineAction face 分支）永远优先——faceTimer 活着时不抢；
   没残量就不上表情——不装模作样。 */
let faceHint = null          // 主进程 60s 广播的 deflated 值
let faceHintAppliedAt = 0
let touchReactionHint = { roleId: '', moodTier: 'neutral', annoyedLevel: '' }
function currentTouchHint () {
  return !touchReactionHint.roleId || touchReactionHint.roleId === postureCharacter
    ? touchReactionHint : { moodTier: 'neutral', annoyedLevel: '' }
}
const MOOD_FACES = [
  { min: 40, re: /^facial_add_tear_on$|facial.*(sad|down|gloomy|tear)|^facial_eye_00[3-9]_active$/i },
  { min: 20, re: /^facial_add_sweat_on$|facial.*(sweat|waver|awkward)/i }
]
function applyMoodFace (ctx) {
  if (!ctx || !ctx.state) return
  if (ctx.video?.owns()) return
  if (ctx.faceTimer) return                      // 显式表情在场，不抢
  if (Date.now() - faceHintAppliedAt < 90 * 1000) return
  const hint = currentTouchHint()
  const d = Number(faceHint) || 0
  const tiers = []
  if (hint.annoyedLevel === 'high' || hint.annoyedLevel === 'mid') tiers.push(MOOD_FACES[1])
  if (hint.moodTier === 'low') tiers.push(MOOD_FACES[0])
  if (!tiers.length) { if (d < 20) return }
  tiers.push(...MOOD_FACES.filter(tier => d >= tier.min))
  const anims = ctx.anims || []
  for (const tier of tiers) {
    const hit = anims.find((a) => tier.re.test(a.name))
    if (!hit) continue
    try {
      const duration = Number(hit.duration)
      const isPatch = Number.isFinite(duration) && duration === 0
      ctx.state.setAnimation(5, hit.name, isPatch)
      const timer = setTimeout(() => {
        if (ctx.faceTimer !== timer) return // 迟到回调无权清掉显式表情或新动画。
        ctx.faceTimer = null
        if (ctx.video?.owns()) return
        try { ctx.state.setEmptyAnimation(5, 0.35) } catch {}
      }, isPatch ? 6000 : Math.max(1500, (duration || 2.5) * 1000 + 800))
      ctx.faceTimer = timer
      faceHintAppliedAt = Date.now()
      console.warn('[pet-ov] 情绪表情底色 deflated=' + d + ' → ' + hit.name)
    } catch { }
    return
  }
}

function spineIdleBackfillName (ctx) {
  // 「接回 idle」共用：池≥2 时换一条没在播的，单条池维持原样
  if (!ctx || !ctx.idle) return ctx && ctx.idle && ctx.idle.name
  const pool = ctx.idlePool || [ctx.idle]
  if (pool.length < 2) return ctx.idle.name
  const cands = pool.filter((a) => a.name !== ctx.lastIdleName)
  const pick = cands[Math.floor(Math.random() * cands.length)] || pool[0]
  ctx.lastIdleName = pick.name
  return pick.name
}
function idleRotateTick () {
  const ctx = spineAnimCtx
  if (!ctx || !ctx.state) return
  if (ctx.video?.owns()) return
  if (Date.now() < idleRotateAt) return
  scheduleIdleRotate()
  applyMoodFace(ctx)              // 情绪表情底色：与身体 idle 轮换同一节拍，互不干扰
  const pool = ctx.idlePool || []
  if (pool.length < 2) return
  if (window.__petDragging || window.__petDragActive) return
  const stage = document.getElementById('petStage')
  if (stage && stage.classList.contains('is-walking')) return
  const cur = window.SPINE_RUNTIME_COMPAT.currentTrack(ctx.state, 0)
  const curName = cur && cur.animation && cur.animation.name
  if (!curName || !pool.some((a) => a.name === curName)) return
  const cands = pool.filter((a) => a.name !== curName)
  if (!cands.length) return
  const pick = cands[Math.floor(Math.random() * cands.length)]
  try {
    ctx.state.setAnimation(0, pick.name, true)
    // 0.52.1 交叉淡化：idle→idle 姿势差异大，裸 setAnimation 是 mix=0 硬切（观感跳变）。
    // 轮换单独用更长的淡化（0.45s）让姿势自然过渡；其他切路的 defaultMix 在加载处接线。
    const cur2 = window.SPINE_RUNTIME_COMPAT.currentTrack(ctx.state, 0)
    if (cur2) { try { cur2.mixDuration = 0.45 } catch { } }
    ctx.lastIdleName = pick.name
    console.warn('[pet-ov] idle 轮换 → ' + pick.name + '（池 ' + pool.length + ' 条，淡化 0.45s）')
    spontaneousFidget()
  } catch { }
}
setInterval(idleRotateTick, 15000)

/* ---- 0.76.0 P0 可见性跃迁：自发小动作常驻层 ----
   「待机」从 29 条 idle 循环升级成 idle + 身体小动作：idle 轮换节拍上 40% 概率
   叠一层官方姿态组（C 系脚晃荡、E 系轻晃/弹动、B 系转肩/伸懒腰…坐姿 96 组里
   挑的低噪组）。硬闸：只在轨0 真在播 idle 时才会被调到（睡眠/家具打盹的 sleep
   idle 不在池里，天然不会打扰）；身体轨 1..3 有残留动画时不叠（不和动作词打架）；
   90s 冷却防手舞足蹈。 */
/* 0.76.1 姿态组按骨架模式分池（第一版全填坐姿组号+重载后 mode 卡 stand → 全缺实锤）：
   坐姿池=C 系脚晃荡/E 系轻晃弹动/B 系转肩伸懒腰/双手叠腿；站姿池=E 系摇晃/F 系抱臂摸脸 */
const FIDGET_GRPS = {
  sit: ['grp_c_01', 'grp_c_03', 'grp_eh_10', 'grp_eh_20', 'grp_eh_30', 'grp_b_01', 'grp_b_12', 'grp_fg_022', 'grp_fg_016'],
  stand: ['grp_eh_11', 'grp_eh_21', 'grp_eh_31', 'grp_fg_002', 'grp_fg_g_009']
}
let lastFidgetAt = 0
function spontaneousFidget () {
  if (Math.random() > 0.4) return
  const now = Date.now()
  if (now - lastFidgetAt < 90 * 1000) return
  const ctx = spineAnimCtx
  if (!ctx || !ctx.state) return
  for (const tr of [1, 2, 3]) {
    const a = window.SPINE_RUNTIME_COMPAT.currentTrack(ctx.state, tr)
    // spine 的 setEmptyAnimation 也是真 Animation 对象（name='<empty>'）——只有非空动画才算残留
    if (a && a.animation && a.animation.name !== '<empty>') return
  }
  const sk = spineSkelMode === 'sit' ? 'sit' : 'stand'
  const cat = window.SPINE_GROUP_CATALOG || {}
  // 0.98.3 盘腿期间自发小动作换兼容池（主人 11-24：盘腿随心意，别让 fidget 把它掐了）：
  // C 系（双脚晃荡/膝盖开合）是垂腿坐姿的腿部动画——盘腿时播既打架又触发不兼容退出；
  // 剔除后剩 B 系（转肩/伸懒腰）/E 系（身体轻晃）/FG 系（手位），全是上半身组，盘腿不动。
  const fidgetPool = (FIDGET_GRPS[sk] || []).filter((g) => !(crossedLegsWanted && /^grp_c_/.test(g)))
  const cands = fidgetPool.filter((g) => {
    const gi = cat[sk] && cat[sk][g]
    return gi && (gi.anims || []).some((n) => /^drv:/i.test(n) || spineAnimByName(n))
  })
  if (!cands.length) { console.warn('[pet-ov] 自发小动作：姿态组全缺（skel=' + sk + '）'); return }
  const g = cands[Math.floor(Math.random() * cands.length)]
  if (playSemanticAction(g)) { lastFidgetAt = now; console.warn('[pet-ov] 自发小动作 →', g) }
  else console.warn('[pet-ov] 自发小动作失败 →', g, 'skel=' + sk)
}

function petBusy () {
  if (spineAnimCtx?.video?.busy()) return true
  if (window.__petDragging || window.__petDragActive) return true
  const stage = document.getElementById('petStage')
  if (stage && stage.classList.contains('is-walking')) return true
  const bubble = document.getElementById('petBubble')
  if (bubble && !bubble.hidden) return true
  const chat = document.getElementById('petChat')
  if (chat && !chat.hidden) return true
  const ask = document.getElementById('petAsk')
  if (ask && !ask.hidden) return true
  return false
}

/* ---- 语音播放：全局单实例（新语音开始时打断上一条，杜绝重叠回声） ---- */
let nowPlaying = null
let voiceSettle = null // 当前播放的「结束回调」：onended/onerror/被 stopVoice 打断时都触发一次
let curSaySeq = 0      // 0.46.77 当前这句 say 的序号——播完时随 pet:voice-done 回传主进程
let staleSubSeq = 0    // 0.84.0 他开口那一刻的 seq：这之前的译文一律算过期（不许贴到新气泡）
let voiceSettleSeq = 0 // 0.46.77 voiceSettle 对应那句的 seq（被打断时回传的仍是正在结束的那句）
let voiceSettleFinal = true
const petDeliveryKeys = new Map()
function reportPetDelivery (seq, phase, reason, details = {}) {
  const deliveryKey=petDeliveryKeys.get(seq)
  if(!deliveryKey)return
  try { window.aura.petDelivery({seq,deliveryKey,phase,reason,...details}) } catch {}
}
function settleVoice (interrupted, reason) {
  if (!voiceSettle) return
  const fn = voiceSettle
  voiceSettle = null
  try { fn(interrupted, reason) } catch {}
  // 0.46.77 播完回传：多句独白/自语等这句真播完再接下一句（主进程 waitVoiceDone）
  // 0.84.0：带上 interrupted——被打断 ≠ 说完了，主进程据此不再念后面的句子
  // 0.88.1（R8-2）：带上 reason——主进程要能分开「正常播完 / 播失败 / 被打断」，
  //   以前 onerror 与 onended 传的是同一个形态，语音失败永远被当成正常结束。
  if (voiceSettleFinal || interrupted || reason==='error') {
    const phase=interrupted?'interrupted':reason==='ended'?'playback-finished':'failed'
    reportPetDelivery(voiceSettleSeq,phase,interrupted?'interrupt':reason==='ended'?'ended':'tts-failed')
    try { if (voiceSettleSeq>0 && window.aura.petVoiceDone) window.aura.petVoiceDone({ seq: voiceSettleSeq, interrupted: !!interrupted, reason: String(reason || (interrupted ? 'interrupt' : 'ended')) }) } catch {}
  }
}
/** 说话口型：3D 角色在语音播放期间张嘴（VRM expressionManager 的 aa 预设）。
 *  普通 GLB / 立绘没这个能力，内部会自己跳过。
 *  0.46.61：Spine 也有口型了——模型自带 facial_mouth_XXX_active 70 个嘴形动画
 *  （参考项目 AgentAtelierR 同款能力），语音播放期间在 6 号轨（最高轨）循环换嘴形。 */
function setTalking (on) {
  // 0.56.7 诊断：主人 11-11「说话时嘴还是闭着的」——三套形象（VRM/形象包/Spine）
  // 各自的开关都要看得见，否则只能猜是哪一层没接上。
  console.warn('[pet-ov] 口型 setTalking(' + on + ') vrm=' + !!vrmRuntime +
    ' figure=' + !!figureLoop + ' spine=' + !!(spineAnimCtx && spineAnimCtx.state))
  if (vrmRuntime && vrmRuntime.setTalk) { try { vrmRuntime.setTalk(on) } catch {} }
  // 0.41.0：形象包也有口型了（包里画了 part:'mouth' 的层才看得见）
  if (figureLoop && figureLoop.setTalk) { try { figureLoop.setTalk(on) } catch {} }
  spineTalk(on)
}

/* ---- Spine 说话口型（0.46.63 照抄参考项目 AgentAtelierR 同款机制）----
   参考 lib/src/character_lipsync.dart + chat_screen._sampleSpeechEnvelope：
   1) 主进程合成 wav 时提取 20ms 帧振幅包络（audio_envelope.dart 同款算法，随 IPC 带回）
   2) 把一个「scrub 嘴型动画」（facial_mouth_XXX_scrub_XX，内含完整开合周期）放上
      专用轨 6 并冻结（timeScale=0），按音频能量拖播放头：time = duration × 开合度（≤48%）
   3) 无包络（mp3/系统语音）：参考项目同款正弦兜底（5.2Hz、28% 相位闭嘴）
   0.46.61/62 的「轮换/节奏引擎」降级为无 scrub 动画骨架的兜底。 */
let spineTalkTimer = null
let spineTalkActive = false
let spineTalkGestureTimer = null
let spineTalkEnv = null          // 当前语音的振幅包络 { frameMs, values, rawRms }
let spineTalkDynamics = null     // 口型动态状态（attack/release/闭嘴保持）
let spineTalkAudio = null        // 正在播的 <audio>（取 currentTime 定位包络）
let spineTalkStartMs = 0         // 无 audio 时的时间基准
/* 0.58.0：不再往动画轨上塞 scrub。口型是一组参数（开口度→下巴/上唇位移＋两张嘴图二选一），
   每帧在 state.apply 之后由 stepMouth 直接写到骨架上，见 shared/lipsync.js 顶部说明。 */
let spineMouthPack = null
/* 说话时的自动小动作（用户 11-06：参考项目说话时会自然做动作）。保守版：
   只挑「轻声/倾听/轻快」类轻量手势（权威词表解析，站/坐骨架自适应），~9-15s
   随机一档、35% 概率才动——说话时手上有小动作，不是抽风。 */
const TALK_GESTURE_WORDS = ['轻声回应', '安静回应', '轻快回应', '轻幅问候']
function spineTalkGestureTick () {
  if (Math.random() > 0.35) return
  const w = TALK_GESTURE_WORDS[Math.floor(Math.random() * TALK_GESTURE_WORDS.length)]
  const hit = resolveSpineWord(w)
  if (hit && hit.combo && hit.combo.length) playSpineAction(hit.combo)
}
/* 包络采样 + 口型动态（character_lipsync.dart 逐行移植，默认参数）
   0.56.9 修标定：LIP.rmsCeiling 原为 1（假设音频满幅≈1.0），但真机实测 fish/sovits
   返回的 wav 其 rawRms 中位只有 0.006~0.009、峰值 0.03（≈ -30dBFS），
   于是 db 恒在 -40 附近，target≤0.27，开口度峰值只有 0.12~0.14——
   播放头只推到 scrub 动画的 12%，视觉上就是「嘴一直闭着」（11-12 真机日志：
   `开口度=0.00 播放头=0ms/1000ms` 连续刷屏）。
   改为**每段音频自标定**：取该段 rawRms 的 95 分位当 0dB，各 TTS 引擎输出电平
   差 20dB 也能落在同一口径。 */
const LIP = { dipThreshold: 0.1, ratio: 0.1, minHoldMs: 50, refWindowMs: 500, floorDb: -40, ceilingDb: -3, attackMs: 20, releaseMs: 60 }
function lipSample (posMs) {
  const env = spineTalkEnv
  if (!env || !env.values || !env.values.length) return 0
  const frame = env.frameMs || 20
  const exact = posMs / frame
  const lower = Math.max(0, Math.min(env.values.length - 1, Math.floor(exact)))
  const upper = Math.min(env.values.length - 1, lower + 1)
  const energy = env.values[lower] + (env.values[upper] - env.values[lower]) * (exact - Math.floor(exact))
  if (!spineTalkDynamics) return energy
  const d = spineTalkDynamics
  if (d.prev != null && posMs < d.prev) { d.prev = null; d.openness = 0; d.closedUntil = 0 } // 倒带 → 重置
  d.prev = posMs
  // 本段音频的 0dB 参考（惰性算一次）：95 分位 RMS
  if (!d.rmsRef) {
    const arr = env.rawRms
    if (arr && arr.length) {
      const s = [...arr].sort((a, b) => a - b)
      d.rmsRef = Math.max(0.000001, s[Math.min(s.length - 1, Math.floor(s.length * 0.95))])
    } else d.rmsRef = 1
  }
  // 参考窗（500ms）内峰值：能量下探 = 音节间隙 → 闭嘴
  const startIdx = Math.max(0, lower - Math.ceil(LIP.refWindowMs / frame))
  let reference = 0
  for (let i = startIdx; i <= lower; i++) reference = Math.max(reference, env.values[i])
  const inAudio = posMs < frame * env.values.length
  const closed = !inAudio || energy < LIP.dipThreshold || (reference > LIP.dipThreshold && energy < reference * LIP.ratio)
  if (closed) d.closedUntil = Math.max(d.closedUntil, posMs + LIP.minHoldMs)
  let target = 0
  if (!closed && posMs >= d.closedUntil && env.rawRms && env.rawRms.length === env.values.length) {
    const rms = Math.min(1, Math.max(0.000001, env.rawRms[lower]))
    const db = 20 * Math.log(rms / d.rmsRef) / Math.LN10
    target = Math.max(0, Math.min(1, (db - LIP.floorDb) / (LIP.ceilingDb - LIP.floorDb)))
  }
  const deltaMs = d.lastPos == null ? frame : Math.min(100000, Math.max(0, posMs - d.lastPos))
  d.lastPos = posMs
  const resp = target > d.openness ? LIP.attackMs : Math.max(LIP.releaseMs, closed ? 60 : 0)
  d.openness += (target - d.openness) * (1 - Math.exp(-deltaMs / Math.max(1, resp)))
  if (target === 0 && d.openness < 0.005) d.openness = 0
  return Math.max(0, Math.min(1, d.openness))
}
function spineTalk (on) {
  const ctx = spineAnimCtx
  if (!ctx || !ctx.state) { console.warn('[pet-ov] 口型 spine 无骨架上下文，跳过'); spineTalkStop(); return }
  if (ctx.video?.owns()) return
  if (on) {
    if (spineTalkActive) { console.warn('[pet-ov] 口型 spine 上一轮未收尾（active 残留），本次不重启'); return }
    try { spineExprMixer?.setTalkActive?.(true) } catch {}
    /* 0.57.x 的三次翻车都在这段：先写 entry.time（4.x 是哑字段）、再用「开口度×时长」
       线性推播放头（0.02s 就张满）、最后改用曲线反查（中等音量落到片尾那一帧）。
       真机反馈「像是把所有张嘴的动作一起放了」，根子在 scrub 这条动画本身：
       它带换脸(039_face)、清舌头/口水槽，嘴形还只有「0s 闭 / 0.02s 张」两帧，
       拖播放头就是在两张图之间 33ms 一次横跳。
       现在口型不经过动画轨：开口度就是参数，直接写下巴/上唇骨骼 + 二选一切嘴图。 */
    const pack = window.SpineLipSync ? window.SpineLipSync.buildPack(ctx.skeleton, ctx.anims) : null
    if (!pack) {
      console.warn('[pet-ov] 口型 spine 跳过：这套骨架没有 idle/active 嘴形对（' +
        ((ctx.anims || []).length) + ' 条动画）')
      return
    }
    console.warn('[pet-ov] 口型 spine 就绪：闭嘴=' + pack.closed + ' 张嘴=' + pack.open +
      ' 下巴行程=' + (pack.dropY * 2.6).toFixed(1) + ' 包络=' + (spineTalkEnv ? '有' : '无'))
    spineMouthPack = pack
    spineTalkActive = true
    spineTalkStartMs = performance.now()
    spineTalkDynamics = { prev: null, lastPos: null, openness: 0, closedUntil: 0, rmsRef: 0 }
    let dbg = 0
    const tick = () => {
      if (!spineTalkActive) return
      const cc = spineAnimCtx
      if (!cc || !cc.state) { spineTalkStop(); return }
      // 能量：有包络按播放位置采样；没有走参考项目正弦兜底
      let open // 0..1 开口度（1 = 张到最大）
      let dbgPos = 0
      let dbgEnergy = -1
      if (spineTalkEnv) {
        const posMs = spineTalkAudio && spineTalkAudio.currentTime
          ? spineTalkAudio.currentTime * 1000
          : (performance.now() - spineTalkStartMs)
        const energy = lipSample(posMs)
        dbgPos = posMs
        dbgEnergy = energy
        // 底下 8% 是气声/底噪，掐掉；0.78 次方让中等音量的嘴张得更明显（人说话不是线性）
        open = energy < 0.08 ? 0 : Math.min(1, Math.pow((energy - 0.08) / 0.92, 0.78))
      } else {
        const seconds = spineTalkAudio && spineTalkAudio.currentTime
          ? spineTalkAudio.currentTime
          : (performance.now() - spineTalkStartMs) / 1000
        const phase = (seconds * 5.2) % 1
        const shut = phase < 0.28
        const pulse = shut ? 0 : Math.abs(Math.sin((phase - 0.28) / 0.72 * Math.PI))
        open = shut ? 0 : 0.5 + pulse * 0.5
      }
      if (window.SpineLipSync) window.SpineLipSync.setTarget(spineMouthPack, open)
      if (dbg < 12 && ++dbg % 3 === 0) {
        /* 下巴世界坐标：唯一「骗不了自己」的读数——前面几版都能把开口度打印得漂漂亮亮，
           但骨架压根没动。这里直接读渲染用的那副骨架，动了才算真动。 */
        let jawY = '-'
        let att = '-'
        try {
          /* 局部 y 才是我们写进去的那个量（worldY 还会被父骨骼旋转/缩放折过去，看着像没动） */
          const b = cc.skeleton && cc.skeleton.bones.find((x) => x.data && x.data.name === 'face_mouth_btm')
          if (b) jawY = Number(b.y).toFixed(2) + '/world ' + b.worldY.toFixed(1)
          const s = cc.skeleton && cc.skeleton.slots.find((x) => x.data && x.data.name === '034_face_mouth')
          if (s && s.attachment) att = s.attachment.name
        } catch { }
        console.warn('[pet-ov] 口型 tick 开口度=' + open.toFixed(2) +
          ' 包络=' + (dbgEnergy < 0 ? '正弦兜底' : dbgEnergy.toFixed(2)) +
          ' 音频位置=' + Math.round(dbgPos) + 'ms' +
          ' 目标=' + (spineMouthPack ? spineMouthPack.open01.toFixed(2) : '-') +
          ' 嘴形=' + att +
          ' 下巴y=' + jawY)
      }
    }
    tick()
    spineTalkTimer = setInterval(tick, 33)   // ~30fps 更新开口度（每帧插值在 stepMouth）
    if (!spineTalkGestureTimer) {
      spineTalkGestureTimer = setInterval(spineTalkGestureTick, 9000 + Math.floor(Math.random() * 6000))
    }
    return
  }
  spineTalkStop()
}
function spineTalkStop () {
  if (spineTalkGestureTimer) { clearInterval(spineTalkGestureTimer); spineTalkGestureTimer = null }
  spineTalkActive = false
  try { spineExprMixer?.setTalkActive?.(false) } catch {}
  spineTalkEnv = null
  spineTalkAudio = null
  spineTalkDynamics = null
  if (spineTalkTimer) { clearInterval(spineTalkTimer); spineTalkTimer = null }
  const ctx = spineAnimCtx
  if (window.SpineLipSync) window.SpineLipSync.release(spineMouthPack, ctx && ctx.skeleton)
  spineMouthPack = null
}
/** 每帧口型：必须在 state.apply 之后、updateWorldTransform 之前调用——
 *  否则本帧的骨骼/嘴形会被动画重新写回去（说话时看着就没动）。 */
function stepMouth (dt) {
  if (spineAnimCtx?.video?.owns()) return
  const pack = spineMouthPack
  if (!pack || !spineTalkActive) return
  const ctx = spineAnimCtx
  if (!ctx || !ctx.skeleton || !window.SpineLipSync) return
  window.SpineLipSync.apply(ctx.skeleton, pack, (dt || 0) * 1000, performance.now())
}
/** 播放一段语音；返回 Promise，在播放结束/失败/被打断时 resolve（气泡靠它跟语音对齐） */
function playVoice (url, speed, vol, env, delivery = {}) {
  return new Promise((resolve) => {
    try {
      if (nowPlaying) { nowPlaying.pause(); nowPlaying = null }
      settleVoice(true, 'interrupt') // 上一段被打断 → 它的等待者立即收尾（并按「被打断」回传）
      const reqId = String(delivery.requestId || '')
      const monoNow = () => (typeof performance !== 'undefined' && typeof performance.now === 'function' ? performance.now() : Date.now())
      const playerPrepareStart = monoNow()
      const a = new Audio(url)
      if (speed && speed !== 1) a.playbackRate = speed
      // 0.46.11 嘀咕音量：自言自语用低音量播（缺省 1 = 正常说话）
      const v = Number(vol)
      if (Number.isFinite(v)) a.volume = Math.min(1, Math.max(0.05, v))
      nowPlaying = a
      // 0.46.63 口型：包络随 IPC 带回；scrub 播放头按 audio.currentTime 定位
      spineTalkEnv = env && env.values && env.values.length ? env : null
      spineTalkAudio = a
      let done = false
      const finish = (interrupted, reason) => {
        if (done) return
        done = true
        if (nowPlaying === a) nowPlaying = null
        setTalking(false)
        if (reqId) {
          try {
            window.aura?.ttsTimingEvent?.({
              requestId: reqId,
              phase: interrupted ? 'cancel' : (reason === 'ended' ? 'end' : 'failed'),
              reason: String(reason || (interrupted ? 'interrupt' : 'ended'))
            })
          } catch {}
        }
        resolve({ completed: !interrupted && reason === 'ended', reason: reason || 'interrupt' })
      }
      voiceSettle = finish
      voiceSettleSeq = Number(delivery.seq)||0
       // Dynamic streams settle through the v2 final-count receipt after seal
       // and the ended frontier; an individual segment must not finish the
       // parent voice run even when it happened to be the current tail.
       voiceSettleFinal = delivery.dynamic !== true && delivery.final !== false
      const complete = (interrupted, reason) => { if(voiceSettle===finish)settleVoice(interrupted,reason) }
      let started = false
      a.onplaying = () => {
        if (voiceSettle !== finish || started) return
        started = true
        const announce=()=>{
          if(voiceSettle!==finish||nowPlaying!==a)return
          setTalking(true)
          if (reqId) {
            try {
              window.aura?.ttsTimingEvent?.({
                requestId: reqId,
                phase: 'onplaying',
                playerPrepareMs: Math.max(0, Math.round(monoNow() - playerPrepareStart))
              })
            } catch {}
          }
          try { delivery.onStart?.() } catch {}
          reportPetDelivery(Number(delivery.seq)||0,'playback-started','delivered', {segmentIndex:delivery.segmentIndex,segmentCount:delivery.segmentCount})
        }
        if(typeof delivery.canPlay==='function')Promise.resolve().then(()=>delivery.canPlay()).then(ok=>{
          if(voiceSettle!==finish||nowPlaying!==a)return
          if(ok===true)announce()
          else{a.pause();reportPetDelivery(Number(delivery.seq)||0,'failed','stale-source');complete(true,'stale-source')}
        }).catch(()=>{if(voiceSettle===finish){a.pause();complete(true,'stale-source')}})
        else announce()
      }
      a.onended = () => complete(false, 'ended')
      a.onerror = () => complete(false, 'error')
      const play=()=>{if(voiceSettle===finish&&nowPlaying===a)a.play().catch(()=>complete(false,'error'))}
      if(typeof delivery.canPlay==='function'){
        Promise.resolve().then(()=>delivery.canPlay()).then(ok=>{
          if(voiceSettle!==finish||nowPlaying!==a)return
          if(ok===true)play()
          else{a.pause();reportPetDelivery(Number(delivery.seq)||0,'failed','stale-source');complete(true,'stale-source')}
        }).catch(()=>{if(voiceSettle===finish){a.pause();reportPetDelivery(Number(delivery.seq)||0,'failed','stale-source');complete(true,'stale-source')}})
      }else play()
    } catch { reportPetDelivery(Number(delivery.seq)||0,'failed','tts-failed');resolve() }
  })
}
/** 立刻停止当前语音（发送新消息/新的语音反馈时用） */
function stopVoice () {
  try {
    if (nowPlaying) { nowPlaying.pause(); nowPlaying = null }
    settleVoice(true, 'interrupt')
    if (window.speechSynthesis) speechSynthesis.cancel()
  } catch {}
}
/* ---- 触摸反应语音（对齐参考项目 tap_voice：不同部位不同反应语，随机变体）。
   短语语言跟「AI 回复语言」设置走（pet:config 广播 / petSpeak 返回的 lang），与朗读音色解耦 ---- */
const TOUCH_VOICE = {
  zh: {
    face: ['嗯？脸上有什么吗', '轻一点，脸颊也会痒呀'],
    shoulder: ['嗯？叫我吗', '肩膀借你靠一下也行'],
    palm: ['是想牵手吗', '手心有点痒呢'],
    thigh: ['腿上也会痒的，轻一点', '别一直戳腿啦'],
    calf: ['小腿怎么了吗', '这里也很怕痒呀'],
    foot: ['咦，碰到脚了', '小心，别绊到啦'],
    private_area: ['那里不可以碰，请停下', '请尊重我的边界'],
    firm: ['好啦，先停一下，轻一点', '一直戳会不舒服的'],
    head: ['唔…不要揉头啦，头发会乱掉的', '嗯？摸头的话……就饶你这一次', '呜…头要被摸开了啦'],
    arm_l: ['咦，拉我的左手做什么呀', '手手不能随便牵哦'],
    arm_r: ['右手要用来拿东西的，别抓着不放啦', '咦？右臂怎么了吗'],
    body: ['别戳了啦，好痒的', '有什么话就好好说嘛'],
    breast: ['请、请自重！那里不可以！', '再碰那里真的要生气了哦'],
    weast: ['腰、腰不可以随便碰！', '戳腰是想让我跳起来吗'],
    /* S2：拖拽/抛掷语义（对齐参考项目 grab/drop/throw/crash） */
    grab: ['呀，突然被拎起来了…', '唔…要抱我去哪儿呀'],
    drop: ['放、放我下来啦', '嗯…这里还行，就这么待着吧'],
    throw: ['哇啊——别扔我！', '要、要飞出去了——！'],
    crash: ['呜…撞到了啦', '头好晕…下次轻一点嘛']
  },
  ja: {
    face: ['ん？顔に何かついてる？', 'ほっぺは優しくね'],
    shoulder: ['ん？呼んだ？', '肩なら少し貸してあげる'],
    palm: ['手、繋ぎたいの？', '手のひら、くすぐったいよ'],
    thigh: ['脚もくすぐったいから、優しくね', '脚をつつくのはほどほどにね'],
    calf: ['ふくらはぎ、どうしたの？', 'そこもくすぐったいよ'],
    foot: ['あ、足に触れたね', 'つまずかないようにね'],
    private_area: ['そこは触らないで、やめてね', '私の境界も大切にしてね'],
    firm: ['もう、少し休ませて。優しくね', '何度もつつかれると困るよ'],
    head: ['ん…頭を撫でないで〜髪が乱れちゃう', 'えっ？頭なら…まあ今回だけ許してあげる', 'うぅ…頭がぐしゃぐしゃになっちゃう'],
    arm_l: ['わっ、急に左手引っ張らないでよ', '手は勝手に繋いじゃダメだよ？'],
    arm_r: ['右手は物を持つのに使うの！離して〜', 'え、右腕がどうかした？'],
    body: ['つつかないで〜くすぐったいってば', '何か話があるなら、ちゃんと言ってよね'],
    breast: ['ちょっ、ダメ！そこは触っちゃダメ！', '本当に怒るからね！'],
    weast: ['お、お腹は駄目〜！くすぐったい！', 'つつくと飛び上がっちゃうでしょ！'],
    grab: ['わっ、急に持ち上げないで〜！', 'え、どこに連れて行くの…？'],
    drop: ['お、おろしてよ〜', 'うん…ここならいいかな'],
    throw: ['わああっ、投げないでー！', '飛、飛んでいっちゃうー！'],
    crash: ['うぅ…ぶつかっちゃった', '頭がくらくらする…次は優しくしてね']
  },
  en: {
    face: ['Hmm? Is something on my face?', 'Gently, my cheeks tickle too.'],
    shoulder: ['Hmm? Did you need me?', 'You can lean on my shoulder a little.'],
    palm: ['Want to hold hands?', 'My palm tickles a little.'],
    thigh: ['My legs tickle too. Gently, please.', 'Ease up on poking my leg.'],
    calf: ['Something wrong with my calf?', 'That tickles too.'],
    foot: ['Oh, you touched my foot.', 'Careful, do not trip.'],
    private_area: ['Please stop. Do not touch there.', 'Please respect my boundaries.'],
    firm: ['Okay, give me a moment. Gently, please.', 'All that poking is uncomfortable.'],
    head: ['Hey, stop ruffling my hair!', 'Hmm? Okay, just this once...', 'Ah, you are messing up my hair!'],
    arm_l: ['Why are you pulling my arm?', 'You cannot just grab my hand, okay?'],
    arm_r: ['I need this hand for things! Let go~', 'Is something wrong with my arm?'],
    body: ['Stop poking me, that tickles!', 'If you have something to say, just say it.'],
    breast: ['P-please! That is not okay!', 'Touch there again and I will be mad!'],
    weast: ['N-not the waist! That tickles!', 'Poke me there and I will jump, I swear!'],
    grab: ['Whoa, warn me before you pick me up!', 'H-hey, where are we going?'],
    drop: ['P-put me down already~', 'Hmm, this spot is fine I guess'],
    throw: ['Waaah, do not throw me!', 'I-I am flying——!'],
    crash: ['Oof… I hit something', 'My head is spinning… be gentler next time']
  }
}
let touchLang = 'zh'
/* 0.19.0 回应模式：安静模式只演动作、不出反应语；自定义模式只对勾选的类别出声。
   部位→类别映射必须与主进程 src/main/companion/reaction.js 一致（test/reaction.test.js 会断言）。 */
const TAP_CATEGORY = {
  head: 'pet', body: 'poke', weast: 'poke', breast: 'poke', arm_l: 'poke', arm_r: 'poke',
  grab: 'drop', drop: 'drop', throw: 'throw', crash: 'throw'
}
let reactionMode = 'active'
let reactionTypes = null
// Only a short same-part gesture window; lasting mood belongs to self.js.
let touchBurst = { part: '', at: 0, count: 0 }
let touchVoiceAt = 0
function touchExpression (part, motion) {
  const ctx = spineAnimCtx
  if (!ctx?.state || ctx.video?.owns() || ctx.faceTimer) return
  // round17 的中性反馈已经占用轨 5；同帧再写一次会把官方动作覆盖掉。
  if (motion && Number(motion.track) === 5) return
  const hint = currentTouchHint()
  const firm = hint.annoyedLevel === 'high' || hint.annoyedLevel === 'mid'
  const patterns = firm
    ? [/facial.*(angry|pout|awkward)/i, /^facial_add_sweat(?:_[\w-]+)?_on$/i, /facial.*sweat/i]
    : [/^facial_eye_00\d_active$/i, /facial.*(smile|blush|blink)/i, /^facial_add_blush(?:_[\w-]+)?_on$/i]
  const anim = patterns.reduce((found, re) => found || (ctx.anims || []).find(a => re.test(a.name)), null)
  if (!anim) return
  try {
    const patchLoop = /^facial_add_(?:blush|sweat)(?:_[\w-]+)?_on$/i.test(anim.name) && Number(anim.duration) === 0
    ctx.state.setAnimation(5, anim.name, patchLoop)
    ctx.state.addEmptyAnimation(5, 0.25, Math.max(0.6, Number(anim.duration) || 1.2))
  } catch {}
}
function reactNow (part) {
  if (reactionMode === 'active') return true
  const cat = TAP_CATEGORY[part] || 'poke'
  if (reactionMode === 'custom') {
    const list = Array.isArray(reactionTypes) && reactionTypes.length ? reactionTypes : ['pet', 'poke', 'throw', 'drop']
    return list.includes(cat)
  }
  return false // quiet：当场不出声，主进程会记着等下次开口
}
function speakTouch (part, categoryKey, motion) {
  const now = Date.now()
  touchBurst = touchBurst.part === part && now - touchBurst.at < 3000
    ? { part, at: now, count: touchBurst.count + 1 } : { part, at: now, count: 1 }
  touchExpression(part, motion)
  if (!petHosted) return // 触摸反应语只由角色所在屏播报（否则两块屏各合成一次 = 双声道）
  if (!reactNow(categoryKey || part)) return // 回应模式：安静/未勾选的类别，只演动作不出声
  if (isQuiet()) return // pet_quiet 期间不出声（触摸反馈只有动作）
  if (generating || nowPlaying || (speechRequestId && !String(speechRequestId).includes('-touch-')) || (window.speechSynthesis && speechSynthesis.speaking)) return
  if (touchVoiceAt && now - touchVoiceAt < 2200) return
  const set = TOUCH_VOICE[touchLang] || TOUCH_VOICE.zh
  const sensitive = /^(chest|waist|private_area|thigh|breast|weast)$/.test(part)
  const firm = currentTouchHint().annoyedLevel === 'high' || (sensitive && touchBurst.count > 1)
  const lines = firm && part !== 'private_area' ? set.firm : (set[part] || set[categoryKey] || set.body)
  if (!lines || !window.aura || !window.aura.petSpeak) return
  const text = lines[Math.floor(Math.random() * lines.length)]
  touchVoiceAt = now
  cancelSpeechPlayback()
  const my = readSeq
  const requestId = speechRequestId = String(Date.now()) + '-touch-' + my + '-' + Math.random().toString(36).slice(2)
  window.aura.petSpeak(text, requestId).then((r) => {
    if (my !== readSeq || !petHosted || isQuiet()) return
    // 主进程把当前回复语言带回，触摸短语语种保持同步
    if (r && r.lang && TOUCH_VOICE[r.lang]) touchLang = r.lang
    if (r && r.ok && r.url) return playVoice(r.url, r.speed, undefined, r.env)
    // 未配置 API TTS → 系统 voice 念一遍（保持有反馈，语种跟当前语言）
    if (r && r.fallback && window.speechSynthesis) {
      try {
        speechSynthesis.cancel()
        const u = new SpeechSynthesisUtterance(text)
        u.lang = { zh: 'zh-CN', ja: 'ja-JP', en: 'en-US' }[touchLang] || 'zh-CN'
        // 音色：主进程带回的 voiceName（角色卡优先）精确匹配；匹配不到再按语言挑
        const voices = speechSynthesis.getVoices()
        const byName = r.voiceName && voices.find((x) => x.name === r.voiceName)
        const picked = byName || voices.find((x) => x.lang && String(x.lang).toLowerCase().replace('_', '-').startsWith(u.lang.slice(0, 2)))
        if (picked) u.voice = picked
        speechSynthesis.speak(u)
      } catch {}
    }
  }).catch(() => {})
}

/* ---------- 状态气泡（对齐参考项目 status.ts / pet-status.ts）
 * 14 种 kind 由工具名映射而来，三段时序：think 延迟 0.6s 出现 / 每条最少显示 1.2s / 0.2s 淡出。
 * 少任何一段都会「一闪而过」或「快速切换闪烁」。 */
const STATUS_KINDS = {
  think: { ico: '💭', text: '在想…' },
  read: { ico: '📖', text: '在读' },
  browse: { ico: '🗂', text: '在翻' },
  search: { ico: '🔍', text: '在找' },
  write: { ico: '✍', text: '在写' },
  delete: { ico: '🗑', text: '在删' },
  save: { ico: '💾', text: '在存' },
  look: { ico: '👀', text: '在看屏幕' },
  click: { ico: '🖱', text: '在操作' },
  scroll: { ico: '🖲', text: '在滚动' },
  type: { ico: '⌨', text: '在输入' },
  wait: { ico: '⏳', text: '稍等' },
  alarm: { ico: '⏰', text: '提醒' },
  work: { ico: '⚙', text: '在忙' },
  // S3：伙伴六工具的状态（让模型的动作在状态气泡上看得见）
  say: { ico: '💬', text: '在说' },
  ask: { ico: '❓', text: '在问' },
  act: { ico: '✨', text: '表演中' },
  walk: { ico: '🚶', text: '走过去' },
  quiet: { ico: '🤫', text: '安静中' }
}
/* 工具名 → kind（未识别一律 work，与参考项目默认一致） */
const TOOL_KIND = {
  see_screen: 'look', open_url: 'browse', exec_command: 'work',
  calc: 'think', get_time: 'wait', system_info: 'look',
  remember: 'write', forget: 'delete', recall_memory: 'search',
  read_file: 'read', write_file: 'write', list_files: 'browse', grep_files: 'search',
  launch_program: 'work', list_running: 'browse', set_volume: 'work', show_desktop: 'work',
  // S3
  pet_say: 'say', pet_ask: 'ask', pet_act: 'act', pet_move_to: 'walk',
  pet_set: 'work', pet_quiet: 'quiet'
}
const STATUS_DELAY_MS = 600
const STATUS_MIN_MS = 1200
const STATUS_FADE_MS = 200
let statusState = { kind: '', detail: '', shownAt: 0, delayT: 0, fadeT: 0, hideT: 0, visible: false, repoT: 0 }

function statusPos () {
  const el = $('petStatus')
  const stage = $('petStage')
  if (!el || !stage || el.hidden) return
  const r = stage.getBoundingClientRect()
  const w = el.offsetWidth || 120
  let x = r.left + r.width * 0.72
  x = Math.max(8, Math.min(window.innerWidth - w - 8, x))
  let y = r.top + Math.max(8, r.height * 0.12)
  el.style.left = Math.round(x) + 'px'
  el.style.top = Math.round(y) + 'px'
}
function statusPaint (kind, detail) {
  const el = $('petStatus')
  const ico = $('petStatusIco')
  const txt = $('petStatusText')
  const meta = STATUS_KINDS[kind] || STATUS_KINDS.work
  if (!el || !ico || !txt) return
  clearTimeout(statusState.fadeT)
  clearTimeout(statusState.hideT)
  el.classList.remove('fading')
  el.hidden = false
  ico.textContent = meta.ico
  txt.textContent = meta.text + (detail ? ' ' + String(detail).slice(0, 14) : '')
  statusState.visible = true
  statusState.shownAt = performance.now()
  requestAnimationFrame(statusPos)
  if (!statusState.repoT) {
    // 拖拽/换屏时舞台在动，轻量跟随（仅可见时跑）
    statusState.repoT = setInterval(() => { if (statusState.visible) statusPos() }, 250)
  }
}
function statusSet (kind, detail) {
  const el = $('petStatus')
  if (!el) return
  if (!petStatusBubble) return // 设置里关掉了状态气泡
  if (!petHosted) return // 状态气泡同样只画在角色所在的那块屏
  const k = STATUS_KINDS[kind] ? kind : 'work'
  const d = detail ? String(detail) : ''
  clearTimeout(statusState.delayT)
  // 已经显示就不偏移计时，只换文案（避免同类状态反复闪）
  if (statusState.visible && statusState.kind === k) {
    if (d && d !== statusState.detail) { statusState.detail = d; statusPaint(k, d) }
    return
  }
  statusState.kind = k
  statusState.detail = d
  if (!statusState.visible && k === 'think') {
    statusState.delayT = setTimeout(() => statusPaint(k, d), STATUS_DELAY_MS)
  } else {
    statusPaint(k, d)
  }
}
function statusClear () {
  clearTimeout(statusState.delayT)
  statusState.kind = ''
  statusState.detail = ''
  if (!statusState.visible) return
  const wait = Math.max(0, STATUS_MIN_MS - (performance.now() - statusState.shownAt))
  statusState.fadeT = setTimeout(() => {
    const el = $('petStatus')
    if (!el) return
    el.classList.add('fading')
    statusState.fadeT = setTimeout(() => {
      el.hidden = true
      el.classList.remove('fading')
      statusState.visible = false
    }, STATUS_FADE_MS)
  }, wait)
}
/* ---------- AI 回复朗读（对齐参考项目「会说话的伙伴」核心体验）
 * 助手核心的回复此前只有文字气泡、没有声音；这里把正文清洗后走 TTS，失败回退系统语音。 */
let readReply = true // 设置项「朗读 AI 回复」，默认开（用户澄清气泡音≠朗读，保持原默认）
function cleanForSpeech (text) {
  return window.replyText.speechText(text)
}
/** 0.52.2 分句脚本：把带 ⟦act:…⟧ 标记的台词切成朗读段。
 *  句界 = 。！？…\n（含收尾标点）；超 64 字在逗号/顿号/空格处补切；
 *  标记折进「下一段」的 acts——那段开口的瞬间执行动作（边说边演）。
 *  返回 [{ say, acts:[] }...]，say 可为空串（纯动作段，不发音只演）。 */
function splitSpeechScript (text) {
  try { if (window.speechScript && typeof window.speechScript.splitSpeechScript === 'function') return window.speechScript.splitSpeechScript(text) } catch {}
  return [{ say: String(text || ''), acts: [] }]
}

/** Extract ⟦act:...⟧ action words from the raw reply regardless of TTS state. */
function extractReplyActs (text) {
  try {
    if (window.speechScript && typeof window.speechScript.actsOf === 'function') return window.speechScript.actsOf(text)
  } catch {}
  const out = []
  try {
    for (const seg of splitSpeechScript(String(text || ''))) {
      for (const a of (seg.acts || [])) { const w = String(a || '').trim(); if (w && !out.includes(w)) out.push(w) }
    }
  } catch {}
  return out
}

/** 0.52.2 分句流水线：批量合成（主进程并发 2 路）+ 逐段顺序播 + 段首动作。
 *  返回 true=流水线接管完成；false=批量通道不可用（调用方落整段兜底）。 */
function speakScriptBatch (script, vol, my, deliverySeq, requestId, onCaption, options = {}) {
  return new Promise((resolve) => {
    script = Array.isArray(script) ? script.slice() : []
    const dynamic = options && options.dynamic === true
    let sealed = !dynamic
    let finalCount = dynamic ? null : script.length
    let prefixSha256 = null
    let appendTail = Promise.resolve()
    const streamWaiters = new Set()
    const wakeStream = () => { for (const resolveWait of streamWaiters) resolveWait(); streamWaiters.clear() }
    const waitStream = () => new Promise(resolveWait => streamWaiters.add(resolveWait))
    let settled = false
    const cancel = () => { wakeStream(); finish(false) }
    const finish = (v) => { if (!settled) { settled = true; wakeStream(); speechCancelWaiters.delete(cancel); try { off && off() } catch { } clearTimeout(guard); resolve(v) } }
    let batch = null
    const early = []
    const got = {}
    const captions = {}
    const captionRevision = {}
    let playingI = -1
    let nextI = 0
    let endedFrontier = -1
    let finalReceiptSent = false
    let draining = false
    let off = null
    let sessionId = null
    let guard
    const armGuard = () => {
      clearTimeout(guard)
      guard = setTimeout(() => {
        try { window.aura.cancelSpeech(requestId) } catch {}
        reportPetDelivery(deliverySeq, 'failed', 'tts-failed')
        stopVoice()
        // Once accepted, never replay an already spoken prefix as a whole-reply fallback.
        finish(!!batch)
      }, 240000)
    }
    const progress = i => { try { window.aura.speakBatchProgress?.(batch.id, i, requestId, sessionId) } catch {} }
    const maybeFinalizeDynamic = () => {
      if (!dynamic || !sealed || finalReceiptSent || !Number.isInteger(finalCount) || endedFrontier < finalCount - 1) return
      finalReceiptSent = true
      try { window.aura.petVoiceDone?.({ seq: deliverySeq, dynamic: true, sessionId, finalCount, reason: 'ended' }) } catch {}
    }
    armGuard()
    speechCancelWaiters.add(cancel)
    try { off = window.aura.onSpeakSeg(onSeg) } catch (e) { return finish(false) }
    function onSeg ({ id, sessionId: eventSessionId, i, url, speed, env, err, caption }) {
      if (settled) return
      if (my !== readSeq) return finish(false)     // 新一轮朗读已开始
      if (sessionId && eventSessionId !== sessionId) return
      if (!batch) { if (early.length < script.length * 2 + 16) early.push({ id, i, url, speed, env, err, caption }); return }
      if (id !== batch.id) return                 // 上一轮批量的残段 → 丢
      if (!Number.isInteger(i) || i < 0 || i >= script.length) return
      if (caption) {
        captions[i] = caption
        const revision=captionRevision[i]=(captionRevision[i]||0)+1
        if (playingI === i) {
          const update=()=>{if(!settled&&my===readSeq&&playingI===i&&captionRevision[i]===revision){try{onCaption?.(caption,i)}catch{}}}
          if(typeof options.sourceCurrent==='function')Promise.resolve().then(()=>options.sourceCurrent()).then(ok=>{if(ok===true)update()}).catch(()=>{})
          else update()
        }
        if (!url && !err) return
      }
      if (i < nextI || got[i]) return // Duplicate transport events cannot replay a segment.
      got[i] = url ? { url, speed, env } : { err: err || 'synth-failed' }
      drain()
    }
    async function drain () {
      if (draining) return
      draining = true
      try {
        while (true) {
          if (settled || my !== readSeq) return finish(false)
          const cur = got[nextI]
          if (!cur) {
            // In a dynamic session an empty tail is an expected backpressure
            // state.  Keep the same drain loop parked until append or seal;
            // ending here would incorrectly emit voice-done for a prefix.
            if (dynamic && !sealed && nextI >= script.length) { await waitStream(); continue }
            return
          }
          nextI++
          const i = nextI - 1
          delete got[i]
          const seg = script[i] || { acts: [] }
          let opened = false
          const open = () => {
            if (settled || my !== readSeq || opened) return
            opened = true
            playingI = i
            armGuard()
            progress(i)
            if (seg.acts && seg.acts.length) { try { playActions(seg.acts) } catch {} }
            if (seg.say) { try { options.onPlayingUnit?.(seg.say, i); onCaption?.(captions[i] || seg.caption || seg.say, i) } catch {} }
          }
          let playback
            if (!cur.err) playback = await playVoice(cur.url, cur.speed, vol, cur.env, {
              seq: deliverySeq,
              requestId,
              canPlay:options.sourceCurrent,
              final: dynamic ? (sealed && Number.isInteger(finalCount) && nextI >= finalCount) : nextI >= script.length,
              onStart: open,
              segmentIndex: i,
              // A dynamic run has no legitimate final count until seal.
              segmentCount: dynamic ? (sealed ? finalCount : null) : script.length,
              ...(dynamic ? { dynamic: true, sessionId } : {})
            })
          else if (cur.err === 'empty') open() // Action-only placeholders still release their queue credit.
          else reportPetDelivery(deliverySeq,'failed','tts-failed')
          if (settled || my !== readSeq) return finish(false)
          if ((cur.err && cur.err !== 'empty') || (playback && !playback.completed)) {
            // Do not skip a failed sentence and then speak a disconnected tail.
            try { window.aura.cancelSpeech(requestId) } catch {}
            return finish(true)
          }
          if (!opened) progress(i)
          playingI = -1
           if (!cur.err && playback?.completed) { endedFrontier = Math.max(endedFrontier, i); maybeFinalizeDynamic() }
          delete captions[i]
          armGuard()
           if ((!dynamic && nextI >= script.length) ||
               (dynamic && sealed && Number.isInteger(finalCount) && nextI >= finalCount)) return finish(true)
        }
      } finally { draining = false }
    }
    ;(async () => {
      let r = null
      // 空段（纯动作段）也按占位发——段号必须与 script 对齐，主进程会回 empty 回执
      const aura = window.aura || {}
      const cancelOpenSession = () => { try { aura.cancelSpeech?.(requestId) } catch {} }
      if (typeof aura.openSpeechSession === 'function' &&
          typeof aura.appendSpeechSession === 'function' &&
          typeof aura.sealSpeechSession === 'function') {
        if (dynamic) {
          // Dynamic mode is an explicit host-owned stream.  The initial
          // script is appended through the same session as later segments;
          // no model delta is implicitly granted playback permission.
          const initial = script.slice()
          script.length = 0
          let opened = null
          try { opened = await aura.openSpeechSession(requestId, { dynamic: true }) } catch { cancelOpenSession(); return finish(false) }
          if (!opened || !opened.ok || opened.version !== 1 || typeof opened.sessionId !== 'string' ||
              typeof opened.prefixSha256 !== 'string' || !Number.isSafeInteger(opened.batchId)) {
            return finish(opened?.fallback === true ? false : true)
          }
          sessionId = opened.sessionId
          prefixSha256 = opened.prefixSha256
          const revokeDynamic = () => { cancelOpenSession(); cancel() }
          // Dynamic open already owns the host batch.  Synthesis events can
          // arrive before the first append IPC resolves, so install the
          // matching identity before publishing any segment.
          batch = { ok: true, id: opened.batchId, count: null, dynamic: true, sessionId }
          speechBatchCaptions = true
          const append = (segment, requestedIndex = script.length) => {
            const task = appendTail.then(async () => {
              if (settled || my !== readSeq || sealed || requestedIndex !== script.length) {
                return { ok: false, stale: true, reason: 'dynamic-append-order' }
              }
              const index = script.length
              script.push(segment)
              let appended = null
              try { appended = await aura.appendSpeechSession(sessionId, index, segment, prefixSha256, requestId) } catch {}
              if (!appended || !appended.ok || appended.version !== 1 || appended.sessionId !== sessionId ||
                  appended.index !== index || typeof appended.prefixSha256 !== 'string') {
                script.pop()
                if (appended?.stale) revokeDynamic()
                return appended || { ok: false, stale: true, reason: 'dynamic-append-failed' }
              }
              prefixSha256 = appended.prefixSha256
              wakeStream()
              drain()
              return appended
            })
            appendTail = task.catch(() => {})
            return task
          }
          const seal = async (requestedCount = script.length) => {
            await appendTail
            if (settled || my !== readSeq || sealed || requestedCount !== script.length || requestedCount <= 0) {
              return { ok: false, stale: true, reason: 'dynamic-seal-order' }
            }
            let result = null
            try { result = await aura.sealSpeechSession(sessionId, requestedCount, prefixSha256, requestId) } catch {
              try { result = await aura.sealSpeechSession(sessionId, requestedCount, prefixSha256, requestId) } catch { return { ok: false, stale: true, reason: 'dynamic-seal-failed' } }
            }
            if (!result || result.stale || result.fallback === true || !result.ok || result.sessionId !== sessionId || result.count !== requestedCount) {
              if (result?.stale) revokeDynamic()
              return result || { ok: false, stale: true, reason: 'dynamic-seal-failed' }
            }
            sealed = true
            finalCount = requestedCount
            batch.count = requestedCount
            maybeFinalizeDynamic()
            wakeStream()
            drain()
            return result
          }
          for (const segment of initial) {
            const appended = await append(segment)
            if (!appended?.ok) { revokeDynamic(); return finish(false) }
          }
          const controller = { sessionId, batchId: opened.batchId, append, seal, cancel: revokeDynamic }
          try { options.onDynamicReady?.(controller) } catch { revokeDynamic(); return finish(false) }
          if (options.autoSeal === true) {
            const result = await seal(script.length)
            if (!result?.ok) return finish(result?.stale ? true : false)
          }
          drain()
          return
        }
        let opened = null
        try { opened = await aura.openSpeechSession(requestId) } catch { cancelOpenSession(); return finish(false) }
        if (!opened) return finish(false)
        if (!opened.ok || opened.version !== 1 || typeof opened.sessionId !== 'string' ||
            typeof opened.prefixSha256 !== 'string') return finish(opened.fallback === true ? false : true)
        sessionId = opened.sessionId
        let staticPrefixSha256 = opened.prefixSha256
        for (let i = 0; i < script.length; i++) {
          if (settled || my !== readSeq) return finish(false)
          let appended = null
          try { appended = await aura.appendSpeechSession(sessionId, i, script[i], staticPrefixSha256, requestId) } catch { cancelOpenSession(); return finish(false) }
          if (!appended) { cancelOpenSession(); return finish(false) }
          if (!appended.ok || appended.version !== 1 || appended.sessionId !== sessionId ||
              appended.index !== i || typeof appended.prefixSha256 !== 'string') {
            if (appended?.fallback === true) { cancelOpenSession(); return finish(false) }
            cancelOpenSession()
            return finish(true)
          }
          staticPrefixSha256 = appended.prefixSha256
        }
          try { r = await aura.sealSpeechSession(sessionId, script.length, staticPrefixSha256, requestId) } catch {
          // seal may have reached the host before IPC failed. Its host result is
          // idempotent, so retry the same identity once; never fall back to a
          // second whole-reply synthesis after an ambiguous seal.
            try { r = await aura.sealSpeechSession(sessionId, script.length, staticPrefixSha256, requestId) } catch { return finish(true) }
        }
        if (r?.stale) return finish(true)
        if (r?.fallback === true) return finish(false)
        if (!r) return finish(true)
      } else {
        // Compatibility with an older preload. New builds route confirmed text
        // through the authenticated host-owned session above.
        try { r = await aura.speakBatch?.(script.map((s) => s.say), requestId) } catch { }
      }
      if (my !== readSeq) return finish(false)
      if (settled) return
      if (!r || !r.ok || !r.count) return finish(false)   // 批量通道没开/没段 → 落整段兜底
      if (r.count !== script.length || (sessionId && r.sessionId !== sessionId)) { try { window.aura.cancelSpeech(requestId) } catch {}; return finish(true) }
      batch = r
      speechBatchCaptions = true
      for (const segment of early.splice(0)) onSeg(segment)
      if (got[0]) drain()                                  // 段 0 在 handler 返回前就合成完了
    })()
  })
}

/** 朗读代次（0.46.48）：新一轮朗读意图出现时——
 *  ① 立刻打断正在播的旧语音（聊天都到后面了别再念前面的）；
 *  ② 旧轮次的合成结果回来直接丢弃不播（防旧结果反杀新朗读）。 */
let assistantSpeechCancel = () => {}
let readSeq = 0
let speechRequestId = null
let speechBatchCaptions = false
const speechCancelWaiters = new Set()
function cancelSpeechPlayback (notify = true, keepAssistantPlan = false) {
  if (!keepAssistantPlan) assistantSpeechCancel()
  readSeq++
  const requestId = speechRequestId
  speechRequestId = null
  speechBatchCaptions = false
  for (const cancel of [...speechCancelWaiters]) cancel()
  stopVoice()
  if (notify && requestId) { try { window.aura.cancelSpeech(requestId) } catch { } }
}
if (window.aura.onSpeechCancel) window.aura.onSpeechCancel(() => cancelSpeechPlayback(false))
/** 朗读一段回复；返回 Promise，在「真的念完」时 resolve（气泡靠它决定何时淡出）
 *  0.46.11 opts.vol：嘀咕音量（0.05~1，自言自语专用；缺省 = 正常音量）
 *  0.52.2 边说边演：回复带 ⟦act:…⟧ 标记或超 1 句 → 走分句流水线（段首动作在开口瞬间执行）；
 *  单句无动作 → 原整段路径零变化。流水线不可用 → 整段兜底，行为永不劣化。 */
async function speakReplyText (content, opts) {
  const deliverySeq=Number(opts && opts.seq)||0
  if (!petHosted) return false // 非宿主屏不朗读（多屏时会和宿主屏叠成双声道）
  if (isQuiet()) return false // pet_quiet 期间不出声（气泡照常显示，只是不念）
  cancelSpeechPlayback(true, opts?.speechPlan === true || opts?.singleParagraph === true)
  const my = readSeq
  const sourceCurrent=typeof opts?.sourceCurrent==='function'?async()=>{
    try{return my===readSeq&&petHosted&&!isQuiet()&&await opts.sourceCurrent()===true&&my===readSeq&&petHosted&&!isQuiet()}catch{return false}
  }:undefined
  const requestId = speechRequestId = String(Date.now()) + '-' + my + '-' + Math.random().toString(36).slice(2)
  try {
  const vol = opts ? opts.vol : undefined
  const onCaption = opts?.onCaption
  const text = cleanForSpeech(content)
  reportPetDelivery(deliverySeq,'speech-requested','delivered',{requestId})
  if (!text || !window.aura || (!opts?.preparedVoice && !window.aura.speakReply)) return false
  const sysVoiceFallback = async (r) => {
    try { if(sourceCurrent&&await sourceCurrent()!==true)return false } catch { return false }
    /* 0.46.56 系统语音兜底只在「用户主动选了系统语音模式」（r.fallback）时用。
       旧代码无条件念——真机实锤（11-06 投诉「fish 正常，系统 TTS 也在说，
       还比 fish 快，说的全是台词」）：两块屏的窗口都会跑到这里，合成竞速输掉的
       那块收到 stale（fish 正在另一块屏正常播），照样把全文用 Windows 嗓抢念
       一遍——它不用等合成所以总是更快。stale/失败一律闭嘴。 */
    if (r && !r.stale && r.fallback && window.speechSynthesis) {
      return await new Promise((resolve) => {
        try {
          if (my !== readSeq) return resolve(false) // 合成/等待期间来了新朗读 → 作废
          speechSynthesis.cancel()
          const u = new SpeechSynthesisUtterance(text.slice(0, 600))
          u.lang = { zh: 'zh-CN', ja: 'ja-JP', en: 'en-US' }[touchLang] || 'zh-CN'
          const vFall = Number(vol)
          if (Number.isFinite(vFall)) u.volume = Math.min(1, Math.max(0.05, vFall))
          // 音色：主进程带回的 voiceName（角色卡优先）精确匹配；匹配不到再按语言挑
          const voices = speechSynthesis.getVoices()
          const byName = r && r.voiceName && voices.find((x) => x.name === r.voiceName)
          const picked = byName || voices.find((x) => x.lang && String(x.lang).toLowerCase().replace('_', '-').startsWith(u.lang.slice(0, 2)))
          if (picked) u.voice = picked
          let done = false
          const finish = () => { if (done) return; done = true; setTalking(false); resolve(true) }
          voiceSettle=finish;voiceSettleSeq=deliverySeq;voiceSettleFinal=true
          const complete = (interrupted,reason) => { if(voiceSettle===finish)settleVoice(interrupted,reason) }
          u.onstart = () => {
            const announce=()=>{if(my===readSeq&&voiceSettle===finish){setTalking(true);try{opts?.onPlayingUnit?.(u.text,0);onCaption?.(opts?.display||text)}catch{};reportPetDelivery(deliverySeq,'playback-started','delivered')}}
            if(sourceCurrent)Promise.resolve().then(()=>sourceCurrent()).then(ok=>{
              if(voiceSettle!==finish)return
              if(ok===true)announce()
              else{speechSynthesis.cancel();reportPetDelivery(deliverySeq,'failed','stale-source');complete(true,'stale-source')}
            }).catch(()=>{if(voiceSettle===finish){speechSynthesis.cancel();complete(true,'stale-source')}})
            else announce()
          }
          u.onend = () => complete(false,'ended')
          u.onerror = () => complete(false,'error')
          // 兜底：个别 Windows 语音不触发 onend，按字数估时（约 5 字/秒）+8s 强制收尾，避免气泡永久挂着
          setTimeout(()=>complete(false,'timeout'), Math.min(180000, 8000 + text.length * 220))
          speechSynthesis.speak(u)
        } catch { resolve(false) }
      })
    }
    return false
  }
  const wholeText = text.replace(/⟦act:[^⟧]*⟧/g, ' ').replace(/\s{2,}/g, ' ').trim()
  const script = splitSpeechScript(text)
  if (script.length === 1 && opts?.display) script[0].caption = opts.display
  // 0.71.4 诊断留痕：18:41 实锤标记下发后动作整轮没消费——查标记是在哪一环丢的
  try {
    const actDump = script.map((s) => s.acts && s.acts.length ? '[' + s.acts.join('/') + ']' : '').filter(Boolean).join(' ')
    if (actDump) console.warn('[pet-ov] 朗读脚本动作段：', actDump, '段数=' + script.length)
  } catch { }
  const hasActs = script.some((s) => s.acts && s.acts.length)
  // A private narration preparation is already synthesized in the main process.
  // Consuming it must not start a second synthesis or change the chosen voice.
  if (opts?.preparedVoice) {
    const voice = opts.preparedVoice
    if (typeof voice.url !== 'string' || !voice.url || script.length !== 1 || !script[0].say || my !== readSeq || !petHosted || isQuiet()) {
      reportPetDelivery(deliverySeq,'failed','tts-failed')
      return false
    }
    const playback = await playVoice(voice.url, voice.speed, vol, voice.env, {seq:deliverySeq,requestId,canPlay:sourceCurrent,onStart:() => {
      if (my !== readSeq || !petHosted) return
      if (hasActs) { try { playActions(script.flatMap(s => s.acts)) } catch {} }
      try { opts?.onPlayingUnit?.(wholeText, 0); onCaption?.(voice.caption || opts?.display || wholeText) } catch {}
    }})
    return !!playback?.completed
  }
  // Main-chat final-text plans synthesize the complete cleaned reply as one
  // audio file.  The sentence batch is still useful for autonomous speech,
  // but its per-sentence playback handoff can sound like repeated gasps.
  if (!opts?.singleParagraph && (window.aura.openSpeechSession || window.aura.speakBatch) && script.length) {
    const ok = await speakScriptBatch(script, vol, my, deliverySeq, requestId, onCaption,{sourceCurrent,onPlayingUnit:opts?.onPlayingUnit})
    if (ok || my !== readSeq) return ok
    // 流水线没跑成（批量通道不可用）→ 落整段兜底
  }
  let r = null
  try { r = await window.aura.speakReply(wholeText, requestId) } catch {}
  if (my !== readSeq) return false // 合成期间来了新朗读 → 这份作废
  if (r && r.ok && r.url) {
    await playVoice(r.url, r.speed, vol, r.env, {seq:deliverySeq,requestId,canPlay:sourceCurrent,onStart:() => {
      if (my !== readSeq) return
      if (hasActs) { try { playActions(script.flatMap(s => s.acts)) } catch {} }
      try { opts?.onPlayingUnit?.(wholeText, 0); onCaption?.(opts?.display || wholeText) } catch {}
    }})
    return true
  }
  const fallback=await sysVoiceFallback(r)
  if(!fallback)reportPetDelivery(deliverySeq,'failed','tts-failed')
  return fallback
  } finally {
    // The identifier means synthesis/playback is in flight, not the last reply.
    // A late old task must never release a newer task's touch guard.
    if (speechRequestId === requestId) speechRequestId = null
  }
}

function gazeInfluence () {
  const elapsed = performance.now() - cursorMoveAt
  if (!cursorMoveAt) return 0
  if (elapsed <= 1500) return 1
  const p = (elapsed - 1500) / 700
  if (p >= 1) return 0
  const r = 1 - p
  return r * r * (3 - 2 * r)
}

/* ---------------- S3：气泡外观（模型 via pet_set / 设置页） ----------------
 * 两路输入：petSettings() 返回的是 companion 配置（petBubbleScale…），
 * pet:config 广播用的是短名（bubbleScale…），这里统一吃。 */
let petSound = true
/* 0.45.39 MMD 路线：动作词 → VRMA 文件映射（词=文件名主干或 config.petVrmaActs 手动配）。
 * main 启动时扫 %APPDATA%/motions/*.vrma 生成默认映射随 pet:config 广播。 */
let vrmaActMap = {}
/* 0.18.0 第一批：音效 / 说话声 / 状态气泡 / 输入气泡 / 帧率 / 暂停 */
const FX_KINDS = ['move', 'touch', 'face', 'alarm', 'ui', 'snore']
/* 0.45.38 默认只留交互类音效（触摸/摸头/闹钟）——move（自动溜达开步嘟）/ui/snore
   是无交互自动触发的（用户拍板：气泡音=那声自动短嘟，默认关闭），要的话设置页勾回来 */
let petSoundKinds = ['touch', 'face', 'alarm']
let petSpeechOn = false
let petSpeechPitch = 'mid'
let petSpeechRate = 'mid'
let petStatusBubble = true
let petInputBubble = true
let petPaused = false
let petFps = 30
let fxCtx = null
let lastFxAt = 0

/** 合成音效（零素材）：按类别给不同波形/频率/时长，全部走一个 AudioContext */
function fx (kind) {
  if (!petSound || petPaused) return
  if (!petSoundKinds.includes(kind)) return
  const now = performance.now()
  if (now - lastFxAt < 40) return // 防连环触发糊成一片
  lastFxAt = now
  try {
    if (!fxCtx) fxCtx = new (window.AudioContext || window.webkitAudioContext)()
    if (fxCtx.state === 'suspended') fxCtx.resume().catch(() => {})
    const t0 = fxCtx.currentTime
    const spec = {
      move: { f: 300, d: 0.05, type: 'sine', g: 0.05 },
      touch: { f: 520, d: 0.08, type: 'sine', g: 0.09 },
      face: { f: 780, d: 0.06, type: 'triangle', g: 0.05 },
      alarm: { f: 880, d: 0.14, type: 'square', g: 0.07, repeat: 3 },
      ui: { f: 620, d: 0.04, type: 'square', g: 0.04 },
      snore: { f: 150, d: 0.5, type: 'triangle', g: 0.05 }
    }[kind]
    if (!spec) return
    const count = spec.repeat || 1
    for (let i = 0; i < count; i++) {
      const t = t0 + i * (spec.d + 0.06)
      const osc = fxCtx.createOscillator()
      const gain = fxCtx.createGain()
      osc.type = spec.type
      osc.frequency.setValueAtTime(spec.f, t)
      gain.gain.setValueAtTime(0, t)
      gain.gain.linearRampToValueAtTime(spec.g, t + 0.01)
      gain.gain.exponentialRampToValueAtTime(0.0001, t + spec.d)
      osc.connect(gain).connect(fxCtx.destination)
      osc.start(t)
      osc.stop(t + spec.d + 0.02)
    }
  } catch { }
}

/** 说话声：气泡每多出几个字就「哔」一声（音高/语速按设置，带一点随机起伏） */
let blipAt = 0
function speechBlips (n) {
  if (!petSpeechOn || !petSound || petPaused) return
  if (nowPlaying) return // TTS 正在念 → 不加噪
  const pitchBase = { low: 260, mid: 360, high: 480 }[petSpeechPitch] || 360
  const gap = { low: 110, mid: 78, high: 55 }[petSpeechRate] || 78
  try {
    if (!fxCtx) fxCtx = new (window.AudioContext || window.webkitAudioContext)()
    if (fxCtx.state === 'suspended') fxCtx.resume().catch(() => {})
    const now = performance.now()
    const count = Math.min(6, Math.max(0, n))
    for (let i = 0; i < count; i++) {
      const at = Math.max(now, blipAt) + gap
      if (at - now > 700) break
      blipAt = at
      const f = pitchBase * (0.92 + Math.random() * 0.18)
      const t = fxCtx.currentTime + (at - now) / 1000
      const osc = fxCtx.createOscillator()
      const gain = fxCtx.createGain()
      osc.type = 'sine'
      osc.frequency.setValueAtTime(f, t)
      osc.frequency.linearRampToValueAtTime(f * 0.9, t + 0.05)
      gain.gain.setValueAtTime(0, t)
      gain.gain.linearRampToValueAtTime(0.045, t + 0.008)
      gain.gain.exponentialRampToValueAtTime(0.0001, t + 0.06)
      osc.connect(gain).connect(fxCtx.destination)
      osc.start(t)
      osc.stop(t + 0.08)
    }
  } catch { }
}

function applyPetLook (c) {
  if (!c) return
  const bubble = c.petBubbleScale != null ? c.petBubbleScale : c.bubbleScale
  const font = c.petFontScale != null ? c.petFontScale : c.fontScale
  const theme = c.petTheme || c.theme
  const sound = c.petSound != null ? c.petSound : c.sound
  if (bubble != null) document.documentElement.style.setProperty('--pet-bubble-scale', String(bubble))
  if (font != null) document.documentElement.style.setProperty('--pet-font-scale', String(font))
  if (theme) document.body.dataset.petTheme = String(theme)
  if (sound != null) petSound = !!sound
  // 0.18.0 第一批
  if (Array.isArray(c.petSoundKinds)) petSoundKinds = c.petSoundKinds.filter((k) => FX_KINDS.includes(k))
  if (c.petVrmaActs && typeof c.petVrmaActs === 'object') {
    vrmaActMap = c.petVrmaActs
    petDiagOnce('vrma-map', 'petVrmaActs 收到: ' + Object.keys(c.petVrmaActs).length + ' 项 walk=' + (c.petVrmaActs.walk ? '有' : '无'))
  } else if ('petVrmaActs' in c) {
    petDiagOnce('vrma-empty', 'petVrmaActs 为空/未生成（motions 目录扫描失败？）')
  }
  // 0.45.44：config 晚于模型就绪时，这里补挂走路 VRMA（wireWalkMotion 自身幂等）
  wireWalkMotion()
  // 0.45.52：待机池 VRMA 预载（同款幂等策略）
  wireIdleVrmas()
  if (c.petSpeechOn != null) petSpeechOn = !!c.petSpeechOn
  if (c.petSpeechPitch) petSpeechPitch = c.petSpeechPitch
  if (c.petSpeechRate) petSpeechRate = c.petSpeechRate
  if (c.petStatusBubble != null) {
    petStatusBubble = !!c.petStatusBubble
    if (!petStatusBubble) statusClear()
  }
  if (c.petInputBubble != null && !c.petInputBubble) {
    petInputBubble = false
    hideInputPanel()
  } else if (c.petInputBubble != null) petInputBubble = true
  if (c.petFps != null) petFps = Number(c.petFps) || 30
  if (c.debugHitOverlay != null) hitDebug = !!c.debugHitOverlay // B 任务书 §5.2 开发叠层（生产默认关）
  if (c.petPaused != null) {
    petPaused = !!c.petPaused
    document.body.classList.toggle('pet-paused', petPaused)
    const pb = $('petMenuPause')
    if (pb) pb.textContent = petPaused ? '▶ 继续' : '⏸ 暂停'
  }
  if (c.quiet != null) quietUntil = c.quiet ? Date.now() + 24 * 3600 * 1000 : 0
}

/* ---------------- S3：动作/表情播放（模型用 pet_act 与 pet_say 的标记驱动） ----------------
 * 只有 Spine 角色有动作词表；立绘/VRM 没有骨骼动画，用一档轻微的抖动反馈（仍算「已执行」）。
 * 表情走轨道 1（不打断身体动作），身体动作走轨道 0 并自动接回 idle。 */
let spineAnimCtx = null // { state, anims, idle, faceTimer, skelBase }
let quietUntil = 0 // pet_quiet：安静截止时间（主进程到点会再广播解除）
const presetMod = window.RyzaExpressionPresets

function isQuiet () { return Date.now() < quietUntil }

/* ---- 0.91.0 清醒眨眼（Spine 任务书 A）----
 * 资产在（facial_eye_002_active 闭眼贴片，打盹同款官方件）；此前缺的从来是播放调度
 * ——清醒分支没有任何眼睑关键帧播放。现在轨 7（高于表情轨 5）专用：
 * 闭眼贴片短促一放（110ms 可见闭合）→ 清轨 90ms 混回 setup 睁眼；
 * 闭合后回到原表情（轨 5 表情原样保留），口型/注视/身体动作各有控制边界互不侵入。
 * 打盹/真睡着（napShow.on）与 hidden 绝不眨（A2：睡着的闭眼优先，定时眨眼不许
 * 把睡着的角色睁开来）。调度逻辑在 shared/spine-blink.js（时钟/随机源可注入）；
 * 宿主只保留一套有效调度：骨架重载走代次失效（A3）。 */
let blinkSkelGen = 0
let blinkSched = null
function blinkGate () {
  if (!spineAnimCtx || !spineAnimCtx.state) return false
  if (spineAnimCtx.video?.owns()) return false
  if (napShow.on) return false            // 打盹/真睡着：闭眼优先
  if (document.hidden) return false       // 看不见的窗口不值得动眼皮
  if (spineExprMixer && spineExprMixer.eyeHeld && spineExprMixer.eyeHeld()) return false
  return !!spineAnimByName('facial_eye_002_active')
}
function blinkApply (spec) {
  const ctx = spineAnimCtx
  if (!ctx || !ctx.state) return false
  const myGen = blinkSkelGen
  try {
    ctx.state.setAnimation(spec.track, spec.closeAnim, false)
    setTimeout(() => {
      // 骨架换了人（重载/换肤/姿态切换）→ 旧清轨回调自弃，不许往新骨架上写
      if (myGen !== blinkSkelGen || spineAnimCtx !== ctx) return
      try { ctx.state.setEmptyAnimation(spec.track, (spec.openMs || 90) / 1000) } catch {}
    }, spec.closeMs || 110)
    return true
  } catch { return false }
}
function startBlinkScheduler () {
  try {
    if (!window.SpineBlink) return        // 开源构建少脚本：优雅降级（只是不眨，不崩）
    if (!blinkSched) blinkSched = window.SpineBlink.createBlinkScheduler({ canBlink: blinkGate, apply: blinkApply })
    blinkSched.start()
  } catch (e) { console.warn('[pet-ov] 眨眼调度启动失败:', e && e.message) }
}
function stopBlinkScheduler () {
  if (blinkSched) { try { blinkSched.stop() } catch { } }
}

/* ---- 0.45.90 Spine 动作全量接入（AgentAtelierR 素材 + 权威中文词典） ----
 * 坐卡/命令坐下时整个骨架切到坐姿版（0001_01，867 条动画，含拍手/比耶/耳语/伸懒腰等），
 * 站姿骨架（0001_99，164 条）做日常待机。词→动画组映射来自 spine-words.js（资源 Label 译注）。 */
let spineSkelMode = 'stand' // 'stand' | 'sit'
let crossedLegsWanted = false
let postureCharacter = ''
function restoreCrossedLegs () {
  if (spineAnimCtx?.video?.owns()) return
  if (crossedLegsWanted && spineSkelMode === 'sit' && spineAnimCtx && spineAnimCtx.posture) spineAnimCtx.posture.enter('sit', true)
}
window.addEventListener('storage', (event) => {
  if (event.key !== window.SpinePosture.STORAGE_KEY || !postureCharacter) return
  crossedLegsWanted = window.SpinePosture.recall(window.localStorage, postureCharacter)
  if (crossedLegsWanted) restoreCrossedLegs()
  else if (spineAnimCtx && spineAnimCtx.posture) spineAnimCtx.posture.exit()
})
function exitCrossedLegs (reason = 'explicit-uncross') {
  if (crossedLegsWanted) console.warn('[pet-posture] exit reason=' + reason + ' mode=' + spineSkelMode)
  crossedLegsWanted = false
  window.SpinePosture.remember(window.localStorage, postureCharacter, false)
  if (spineAnimCtx && spineAnimCtx.posture) spineAnimCtx.posture.exit()
  return true
}
/** 0.45.91 当前姿势真正该用的骨架。不同皮肤不换（坐下换衣服=用户报的「自动换成其他皮肤」） */
function spineSkelFor (v, mode) {
  const mod = window.SPINE_SKIN
  if (mod && typeof mod.pickSkel === 'function') {
    return mod.pickSkel({ mode: mode || spineSkelMode, spine: (v && v.spine) || {} })
  }
  // 兜底：没有共享模块时按老逻辑（同皮肤判定缺席，宁可沿用站姿也不换装）
  return { skel: v && v.spine && v.spine.skel, atlas: v && v.spine && v.spine.atlas, png: v && v.spine && v.spine.png, switched: false, reason: 'no-module' }
}
/* 骨架切换串行化：sit→stand→sit 连发时原来几个 dispose/showVisual 会互相插队，
 * 最后一个跑完的未必是最后请求的那个（皮肤就停在了错的姿势上）。 */
let skelSwitchChain = Promise.resolve()
let pendingSkelMode = null // 0.76.0 重载/新窗时骨架还没就绪，目标模式先记账，加载完补切
function applySpineSkelMode (mode) {
  if (mode !== 'sit') exitCrossedLegs('pose-' + mode)
  pendingSkelMode = mode
  skelSwitchChain = skelSwitchChain.then(() => doApplySpineSkelMode(mode)).catch((e) => {
    console.warn('[pet-ov] 骨架切换失败', mode, e && e.message)
  })
  return skelSwitchChain
}
async function doApplySpineSkelMode (mode) {
  if (!spineAnimCtx) return // 没跑 spine（立绘/VRM）时忽略
  if (spineAnimCtx.video) {
    const changed = spineSkelMode !== mode
    spineSkelMode = mode
    if (changed) spineAnimCtx.video.pose(mode)
    return
  }
  if (spineSkelMode === mode) { restoreCrossedLegs(); return }
  try {
    const st = await window.aura.petState()
    const v = st && st.char && st.char.visual
    if (!(v && v.spine)) return
    const cur = spineSkelFor(v, spineSkelMode)
    const next = spineSkelFor(v, mode)
    spineSkelMode = mode
    // 同一套皮肤（或没有坐姿骨架）：只记姿势，不重载骨架 → 不会换衣服
    if (String(cur.skel) === String(next.skel)) {
      restoreCrossedLegs()
      console.warn('[pet-ov] spine 姿势 → ' + mode + '（沿用当前皮肤：' + next.reason + '）')
      return
    }
    disposeSpine()
    await showVisual(st.char)
    console.warn('[pet-ov] spine 骨架切换 →', mode, '(' + next.reason + ')')
  } catch (e) { console.warn('[pet-ov] 骨架切换失败', mode, e && e.message) }
}

function spineAnimByName (n) {
  return (spineAnimCtx && spineAnimCtx.anims || []).find((a) => a.name === n) || null
}

/** 播一条 spine 动作（自动分轨）：
 *  facial_* → 轨 5（表情，短时淡出）；motion_oneshot_* 与许愿动作 motion_A_9xx（0.66.6，基础层全身替换）→ 轨 0（一次性，接回 idle）；
 *  其余（motion_add、motion_touch、effect 等叠加层）→ 轨 1..3 叠在 idle 上，保持几秒后淡出。 */
function playSpineAction (names) {
  const ctx = spineAnimCtx
  if (!ctx || !ctx.state) return false
  // 0.98.53-rc.27-b39：预置表情套件（preset:xxx / 中英文神态词命中）→ 身体手势+drv+眉/眼/嘴/特效 全套联动
  const presetMod = window.RyzaExpressionPresets
  const expanded = []
  for (const raw of (names || [])) {
    const n = String(raw || '').trim()
    if (!n) continue
    const p = presetMod && !/^facial_|^motion_|^drv:/i.test(n) ? presetMod.resolvePreset(n) : null
    if (p) {
      for (const a of presetMod.presetAnimations(p)) if (!expanded.includes(a)) expanded.push(a)
      const faceOnly = spineExprMixer ? { fx: p.fx, brow: p.brow, eye: p.eye, mouth: p.mouth } : null
      if (faceOnly) { try { spineExprMixer.set({ ...faceOnly, holdMs: 6000 }) } catch {} }
      if (p.body && p.body.length) {
        try { playSpineAction([...p.body, ...(p.driver ? ['drv:' + p.driver] : [])]) } catch {}
      }
      continue
    }
    expanded.push(n)
  }
  // 0.98.53-rc.27-b39：面部动画不预先过滤，统一交给下方多轨混合器按通道分层处理。
  names = expanded
  if (!names.length) return true
  if (ctx.video) {
    if (names.includes('video_restore_official')) return ctx.video.restore()
    const videoName = names.find(name => window.SpineVideoProfile.LABELS[name])
    if (videoName) return ctx.video.play(videoName)
    if (ctx.video.busy()) return true
    // 0.98.53-rc.27-b39：停在静态尾帧（sit_to_stand 等）或无播放中的视频流 → 自动回官方 Spine 骨架，
    // 不再让静态视频层吞掉聊天动作/表情/眨眼/口型。
    if (ctx.video.owns()) ctx.video.restore()
  }
  if (names.some(n => window.SpinePosture.CROSS.test(n))) {
    const ok = ctx.posture && ctx.posture.enter(spineSkelMode)
    if (ok) { crossedLegsWanted = true; window.SpinePosture.remember(window.localStorage, postureCharacter, true); console.warn('[pet-posture] enter mode=' + spineSkelMode + ' timelines=' + ctx.posture.snapshot().timelineCount) }
    return !!ok
  }
  // Explicit alternate seated-leg pose / full-body locomotion replaces intent;
  // ordinary upper-body gestures and facial animations leave it intact.
  // 0.98.3 收窄（主人 11-24：盘腿是随心意的姿态，正常持续十几分钟）：只有垂腿坐姿的
  // 腿部动画（C_001~C_009）和全身替换动画（A_9xx）才真与盘腿冲突要退；I/J 族官方语义
  // 就是「盘腿姿态的小调整」（grp_i_02/j_02 活动左/右侧盘腿），不再误退。
  if (names.some(n => /^motion_add_C_00[1-9]_active$/.test(n) || /^motion_A_9\d\d_/.test(n))) exitCrossedLegs('incompatible-' + names.join('+'))
  try {
    if (!ctx.mixWired) { try { ctx.state.data.defaultMix = 0.2 } catch {} ; ctx.mixWired = true }
    const face = [], oneshot = [], body = [], wish = []
    for (const n of names) {
      // 0.71.0 官方姿态驱动许愿（gesture.json DriverDefs）：[drv:shy_h_1] 实时驱动 aim/roll 控制骨
      if (/^drv:/i.test(n)) wish.push(n)
      else if (/^facial/i.test(n) || /blush|tear|sweat/i.test(n)) face.push(n)
      // 0.66.6 许愿动作（spine-motion 编排产物）也是基础层全身替换动画（A 系），
      // 必须走轨 0 接回 idle，不能落进下面的叠加轨 1..3——叠加轨只该给 motion_add 摆姿类。
      else if (/^motion_oneshot/i.test(n) || /^motion_A_9\d\d_/.test(n)) oneshot.push(n)
      else body.push(n)
    }
    if (wish.length) {
      if (!wishDriveStart) console.warn('[pet-ov] 许愿驱动未就绪（骨架未加载）:', wish[0])
      else wishDriveStart(wish[0].slice(4))
    }
    if (face.length) {
      // 0.98.53-rc.27-b39：面部表情走多轨混合器（特效轨5/眉9/眼10/嘴11 互不覆盖）。
      const ch = { fx: null, brow: null, eye: null, mouth: null }
      for (const n of face) {
        const c = spineExprMixer?.classify ? spineExprMixer.classify(n) : (/facial_add_/i.test(n) ? 'fx' : null)
        if (c && !ch[c]) ch[c] = n
      }
      if (spineExprMixer) {
        if (Object.values(ch).some(Boolean)) {
          const res = spineExprMixer.set({ ...ch, holdMs: 6000 })
          if (res.applied.length) clearTimeout(ctx.faceTimer)
        } else {
          // 兼容旧调用：非 channel 的 facial_* 仍放轨5，按原时长清轨
          ctx.state.setAnimation(5, face[0], false)
          clearTimeout(ctx.faceTimer)
          ctx.faceTimer = null
          const timer = setTimeout(() => { try { ctx.state.setEmptyAnimation(5, 0.3) } catch {} finally { if (ctx.faceTimer === timer) ctx.faceTimer = null } }, 6000)
          ctx.faceTimer = timer
        }
      } else {
        ctx.state.setAnimation(5, face[0], false)
        clearTimeout(ctx.faceTimer)
        const timer = setTimeout(() => { try { ctx.state.setEmptyAnimation(5, 0.3) } catch {} finally { if (ctx.faceTimer === timer) ctx.faceTimer = null } }, 6000)
        ctx.faceTimer = timer
      }
    }
    if (oneshot.length) {
      ctx.state.setAnimation(0, oneshot[0], false)
      if (ctx.idle) ctx.state.addAnimation(0, spineIdleBackfillName(ctx), true, 0)
    }
    // 0.46.15 轨道优先级修正：组合里数组首位才是主手势（如害羞 grp_fg_111 = 遮嘴 F_030 + 支撑 G_051），
    // Spine 高轨完全盖过共享骨骼的低轨——此前主手势在 1 号最低轨、G_051「右手放腿上」支撑在 2 号轨，
    // 共享骨骼被支撑动画压住，观感就成了「只是把手放腿上」（真机用户实测：害羞/托腮/叉腰/挥手全中招）。
    // 反转分配：主手势上最高轨（3），支撑手位落低轨。
    body.slice(0, 3).forEach((n, i) => {
      const tr = 3 - i
      ctx.state.setAnimation(tr, n, false)
      ctx.bodyTimers = ctx.bodyTimers || {}
      clearTimeout(ctx.bodyTimers[tr])
      const ba = spineAnimByName(n)
      const bd = Number(ba && ba.duration) || 1.2
      // 叠加层多为「摆姿」类：播完保持 4s 再淡出，叉腰/抱臂这类才有存在感
      ctx.bodyTimers[tr] = setTimeout(() => { try { ctx.state.setEmptyAnimation(tr, 0.35) } catch {} }, Math.max(1500, bd * 1000 + 4000))
    })
    try { window.aura.reportError && window.aura.reportError('pet-act', '播放: ' + names.join(' + ') + (face.length ? ' +表情' + face[0] : '')) } catch { }
    return true
  } catch (e) { console.warn('[pet-ov] spine 动作播放失败', names.join('/'), e && e.message); return false }
}

/** 组动画解析：先取当前目录组；0008_01 等原生坐姿骨架缺失组用官方 F/G/E 映射补齐。 */
function spineGroupNames (mode, gid) {
  const info = (window.SPINE_GROUP_CATALOG || {})[mode] && window.SPINE_GROUP_CATALOG[mode][gid]
  const own = info && (info.anims || []).filter((n) => /^drv:/i.test(n) || spineAnimByName(n))
  if (own && own.length) return own
  const ov = presetMod && presetMod.GROUP_OVERRIDES_0008 && presetMod.GROUP_OVERRIDES_0008[gid]
  if (ov) {
    const mapped = ov.filter((n) => /^drv:/i.test(n) || spineAnimByName(n))
    if (mapped.length) return mapped
  }
  return []
}

/** 词 → 动画组（spine-words.js 目录，站/坐骨架各试一次；只收当前骨架真有的动画） */
function resolveSpineWord (w) {
  const map = window.SPINE_WORD_MAP || {}
  const entry = map[w]
  if (!entry || !spineAnimCtx) return null
  const order = spineSkelMode === 'sit' ? ['sit', 'stand'] : ['stand', 'sit']
  for (const sk of order) {
    const gid = entry[sk]
    if (!gid) continue
    const names = spineGroupNames(sk, gid)
    if (!names.length) continue
    let dur = 0
    for (const n of names) { const a = spineAnimByName(n); if (a) dur = Math.max(dur, Number(a.duration) || 0) }
    return { name: names[0], combo: names, duration: dur }
  }
  return null
}

/* 语义词 → 动画名正则：兼容本机 motion_ 与 facial_ 前缀命名，以及参考项目那套词表 */
const ACTION_SEMANTICS = {
  wave: /motion_add_F_00[14]|wave|hello|挥手/i,
  happy: /motion_oneshot_D_00[12]|motion_add_E_001|happy|smile|开心/i,
  laugh: /motion_add_F_00[23]|laugh|笑/i,
  sad: /motion_oneshot_D_00[56]|sad|难过/i,
  cry: /facial_add_tear_on|tear|cry|哭/i,
  angry: /motion_oneshot_D_00[78]|angry|生气/i,
  shy: /motion_add_E_00[34]|shy|害羞/i,
  nod: /motion_add_G_00[12]|nod|点头/i,
  shake: /motion_add_G_00[34]|shake|摇头/i,
  think: /motion_oneshot_D_00[34]|think|思考/i,
  dance: /motion_add_H_00[12]|dance|跳舞/i,
  sleep: /motion_A_00[3-7]_idle|sleep|困/i,
  idle: /motion_[A-Z]_\d+_idle|idle|待机/i,
  blush: /facial_add_blush_on/i,
  sweat: /facial_add_sweat_on/i,
  /* 0.46.61 模型爱蹦的英文词补齐（11-06 19:04 实锤：excited/acknowledge 双双
     「未识别动作词」——LLM 不 always 按中文词表出牌，英文情绪词直接兜住） */
  excited: /motion_add_G_001|motion_add_E_00[12]|excited|兴奋/i,
  acknowledge: /motion_add_G_00[12]|acknowledge|认可|收到/i,
  surprised: /motion_oneshot_D_00[12]|surprised|惊讶/i,
  greet: /motion_add_F_00[14]|greet|welcome|问候/i,
  cheer: /motion_add_G_00[56]|cheer|鼓励|打气/i
}

function findAnim (word) {
  const ctx = spineAnimCtx
  if (!ctx) return null
  const w = String(word || '').trim()
  if (!w) return null
  // 0.45.90 目录词优先（挥手/拍手/叉腰…→ 权威词典映射的动画组）
  const viaMap = resolveSpineWord(w)
  if (viaMap) return viaMap
  const anims = ctx.anims || []
  const low = w.toLowerCase()
  const byName = anims.find((a) => a.name === w) ||
    anims.find((a) => a.name.toLowerCase() === low) ||
    anims.find((a) => a.name.toLowerCase().includes(low))
  if (byName) return byName
  const re = ACTION_SEMANTICS[low]
  return re ? (anims.find((a) => re.test(a.name)) || null) : null
}

/** 立绘 / VRM 的动作反馈：轻微一抖，让「做动作」至少看得见 */
function buzzAction () {
  const st = $('petStage')
  if (!st) return
  st.classList.remove('act-buzz')
  void st.offsetWidth // 强制回流，连点同一个词也能重播
  st.classList.add('act-buzz')
  clearTimeout(buzzAction.timer)
  buzzAction.timer = setTimeout(() => st.classList.remove('act-buzz'), 700)
}

/* 情绪词 → VRM 预设表情（three-vrm 统一名：happy / angry / sad / relaxed / surprised）。
 * 立绘靠抖动、Spine 靠骨骼动画，3D 用表情最自然；2 秒后自动回正。 */
const VRM_EMOTION = {
  happy: 'happy', laugh: 'happy', smile: 'happy', joy: 'happy', 开心: 'happy', 笑: 'happy',
  sad: 'sad', cry: 'sad', 难过: 'sad', 哭: 'sad',
  angry: 'angry', 生气: 'angry',
  shy: 'relaxed', blush: 'relaxed', sleep: 'relaxed', think: 'relaxed', 害羞: 'relaxed',
  surprise: 'surprised', surprised: 'surprised', 惊讶: 'surprised'
}
let vrmEmoTimer = null
function vrmEmotion (word) {
  if (!vrmRuntime || !vrmRuntime.expressions) return
  const name = VRM_EMOTION[String(word || '').trim().toLowerCase()]
  if (!name) return
  try { vrmRuntime.setExpression(name, 0.8) } catch { return }
  clearTimeout(vrmEmoTimer)
  vrmEmoTimer = setTimeout(() => {
    if (vrmRuntime && vrmRuntime.expressions) {
      try { vrmRuntime.setExpression(name, 0) } catch {}
    }
  }, 2000)
}

/* ---- VRM 触摸反应（0.31.0）：桌面轻点 3D 角色此前毫无反应——onTapHook 只有 Spine 会赋值。
   这里把 humanoid 骨骼投影到屏幕坐标做部位命中 → 播手势 + 表情；
   语音/音效/上报走既有通道：petTap → 主进程广播 pet:touch{kind:'tap'} → onPetTouch 播放 ---- */
const VRM_TAP_REACT = {
  head: { gesture: 'nod', emo: 'happy' },        // 摸头：开心点头
  breast: { gesture: 'coverFace', emo: 'shy' },  // 摸上身：捂脸害羞
  body: { gesture: 'lookDown', emo: 'surprise' },
  weast: { gesture: 'lookDown', emo: 'surprise' },
  arm_l: { gesture: 'lookAside', emo: 'shy' },
  arm_r: { gesture: 'lookAside', emo: 'shy' }
}
function vrmTapHit (cssX, cssY) {
  try {
    const rt = vrmRuntime
    if (!rt || !rt.alive || !rt.vrm || !rt.vrm.humanoid) return false
    const THREE = window.AuraLibs && window.AuraLibs.THREE
    const cam = rt.camera
    const el = rt.renderer && rt.renderer.domElement
    if (!THREE || !cam || !el) return false
    const rect = el.getBoundingClientRect()
    const x = cssX - rect.left
    const y = cssY - rect.top
    if (x < 0 || y < 0 || x > rect.width || y > rect.height) return false
    const h = rt.vrm.humanoid
    const anchor = (bone) => {
      let n = null
      try { n = h.getRawBoneNode(bone) } catch { n = null }
      if (!n || !n.getWorldPosition) return null
      try {
        n.updateWorldMatrix(true, false)
        const p = n.getWorldPosition(new THREE.Vector3()).project(cam)
        return { x: (p.x * 0.5 + 0.5) * rect.width, y: (-p.y * 0.5 + 0.5) * rect.height }
      } catch { return null }
    }
    const hips = anchor('hips')
    const head = anchor('head')
    if (!hips || !head) return false
    try { cam.updateMatrixWorld() } catch {}
    const hl = anchor('leftHand')
    const hr = anchor('rightHand')
    const torso = Math.abs(hips.y - head.y) || 200
    const dist = (a) => Math.hypot(a.x - x, a.y - y)
    let part = 'body'
    if (dist(head) < torso * 0.24 || y < head.y - torso * 0.1) part = 'head'
    else if (hl && dist(hl) < torso * 0.2) part = 'arm_l'
    else if (hr && dist(hr) < torso * 0.2) part = 'arm_r'
    else if (y < (hips.y + head.y) / 2) part = 'breast'
    else if (y > hips.y) part = 'weast'
    const react = VRM_TAP_REACT[part] || VRM_TAP_REACT.body
    vrmEmotion(react.emo)
    if (typeof rt.playGesture === 'function') {
      try { rt.playGesture(react.gesture) } catch {}
    }
    if (petHosted) { try { window.aura.petTap && window.aura.petTap(part) } catch {} }
    return true
  } catch { return false }
}

/* 动作词 → 程序化姿态（形象包没有骨骼素材，用姿态代替序列帧）。
 * 模型给的是中文/日文/英文都可能，所以按正则认，命不中就退回抖动。 */
const FIGURE_ACT_WORDS = [
  [/wave|挥手|手を振|打招呼|hello|hi\b|bye|拜拜|再见/i, 'wave'],
  [/nod|点头|うなず|頷/i, 'nod'],
  [/shake|摇头|首を振/i, 'shake'],
  [/jump|跳|蹦|ジャンプ/i, 'jump'],
  [/dance|跳舞|舞蹈|踊/i, 'dance'],
  [/sleep|困|睡|ねむ|眠|おやすみ/i, 'sleep'],
  [/cry|哭|泣|泪|涙/i, 'sad'],
  [/sad|难过|伤心|悲し|沮丧|失落/i, 'sad'],
  [/angry|生气|怒|不开心|むか/i, 'angry'],
  [/shy|害羞|脸红|照れ|不好意/i, 'shy'],
  [/blush|脸红/i, 'blush'],
  [/think|思考|想想|考え|沉思/i, 'think'],
  [/surprise|惊讶|吃惊|びっくり|惊/i, 'surprise'],
  [/sweat|汗|紧张|焦/i, 'sweat'],
  [/happy|smile|laugh|开心|高兴|笑|嬉し|楽/i, 'happy']
]
function figureActOf (word) {
  const w = String(word || '').trim()
  if (!w) return null
  for (const [re, act] of FIGURE_ACT_WORDS) if (re.test(w)) return act
  return null
}

/* 动作词 → 3D 程序化手势（0.30.0）。VRM 模型没有序列帧/Spine 骨骼动画，
   以前 pet_say 让角色「挥手」只会动表情 + 抖一下；现在接到 vrm-stage 的手势上。
   只在 st.rig 存在时生效（playGesture 内部判），普通 GLB / 立绘返回 false 继续走原流程。 */
const VRM_ACT_GESTURE = [
  // 顺序敏感：更具体的词放前面（比如「摇头」要先于「点头」判断不了没关系，两者词面不重叠）
  [/wave|挥手|手を振|打招呼|hello|\bhi\b|bye|拜拜|再见|欢迎|ようこそ/i, 'wave'],
  [/nod|点头|うなず|頷|嗯嗯|好的呢|了解|わかった/i, 'nod'],
  [/shake|摇头|首を振|不行|不好|不要|だめ|いや/i, 'shake'],
  [/clap|鼓掌|拍手|拍拍手|喝彩|ぱちぱち|拍拍/i, 'clap'],
  [/cheer|加油|欢呼|激动|やった|太好了|好耶|万岁|banzai|赞/i, 'cheer'],
  [/dance|跳舞|踊|jump|跳|蹦|happy|smile|laugh|开心|高兴|笑|嬉し|楽/i, 'bounce'],
  [/shy|害羞|脸红|照れ|blush|embarrass|捂脸|cry|哭|泣/i, 'coverFace'],
  [/think|思考|想想|考え|沉思|琢磨|让我想想/i, 'think'],
  [/cross|抱胸|抱臂|哼|ふん|不高兴|不满意|生气|怒/i, 'armsCross'],
  [/bow|鞠躬|お辞儀|谢谢|感谢|感謝|thanks|多谢/i, 'bow'],
  [/beckon|招手|过来|come here|おいで|这边/i, 'beckon'],
  [/hair|头发|髪|整了整/i, 'fixHair'],
  [/stretch|伸懒腰|のび|好累|疲れ|累/i, 'stretch'],
  [/sleep|困|睡|ねむ|眠|おやすみ|sad|难过|伤心|悲し|失落/i, 'lookDown'],
  [/look|看看|瞄|那边|哪里|見|視線/i, 'lookAside']
]
function vrmActGesture (word) {
  const w = String(word || '').trim()
  if (!w) return null
  for (const [re, id] of VRM_ACT_GESTURE) if (re.test(w)) return id
  return null
}

/* 动作词 → 官方 g1a 动画（0.32.0 全量烘入，按编号点播）。官方动画比程序化手势
   生动得多，匹配到就优先播；编号无语义名字，映射表靠 anim-sweep 连拍盘点填。
   直接传 gust_XXXXX 也行（playGesture 里已直通）。 */
const VRM_ACT_CLIPS = [
  // [ /正则/, 'gust_XXXXX' ] —— 官方动画比程序化手势优先；播失败自动落到下面的程序化手势
  [/banzai|万岁|萬歲|加油|欢呼|歡呼|やった|好耶/i, 'gust_00110'],   // 举拳过顶欢呼 4.5s
  [/睡觉|睡覺|躺平|躺下|累趴|睡吧|倒头就睡|ねむ/i, 'gust_01300'],   // 仰面躺倒 2.8s
  [/坐地上|坐地上休息|坐下来|坐下來|瘫坐|癱坐/i, 'gust_30231'],     // 就地瘫坐 3.0s
  [/说吧|听着|听着呢|聽著呢|你说|你說|嗯哼/i, 'gust_00900']         // 抱臂听人说话 2.1s
]

/* 0.41.0：动作词 → 语义池。
   369 个官方 clip 的编号没有名字，人工指认不可能全填；tools/anim-classify.js 读骨骼
   轨迹自动打了标签（躺/坐/蹲/跳/挥手/举手/迈步/转身），这里只声明「哪些词该演哪一类」，
   具体播哪一个由 anim-pool.js 从池子里挑（会避开刚播过的）。 */
const VRM_ACT_POOLS = [
  [/挥手|招手|打招呼|你好|您好|嗨|拜拜|再见|回頭見|回头见|bye/i, 'wave'],
  [/万岁|萬歲|欢呼|歡呼|加油|好耶|胜利|勝利|やった|太棒/i, 'armsUp'],
  [/躺|睡|趴|累|困|倒头|倒頭|ねむ/i, 'lie'],
  [/坐|歇|瘫|癱/i, 'sit'],
  [/蹲|抱膝/i, 'crouch'],
  [/跳|蹦|雀跃|雀躍/i, 'jump'],
  [/转圈|轉圈|转身|轉身|转个|轉個/i, 'turn']
]
const recentClips = []

/* 0.45.35 坐下 = 持续姿态不是一次性动画（主人 2026-10-31：坐下动作像摔倒，且坐下该一直坐着）。
 * 接程序化坐姿（与主进程 restOnCard/restInPlace 同一条 pet:pose 链路），一直坐着直到：
 * 走路开始 / 主进程 pose 广播 / 叫站起来 / 下一个需要站着的动作。 */
let actSit = false

/** 从语义池里挑一个官方 clip 播；播不上返回 false */
function playFromPool (name) {
  if (!vrmRuntime || typeof vrmRuntime.playClip !== 'function') return false
  const cat = window.AuraAnimCatalog
  const pool = window.AuraAnimPool
  if (!cat || !pool) return false
  const clip = pool.pick(name, { catalog: cat, avoid: recentClips })
  if (!clip || !vrmRuntime.playClip(clip)) return false
  recentClips.push(clip)
  if (recentClips.length > 6) recentClips.shift()
  return true
}

/** 0.46.9 语义动作（AgentAtelierR 自动调用规则 1:1）：
 * [action:think] 等标签 / [action:grp_fg_106] 直接组号 → 按当前骨架取计划动作组依次试播；
 * 全部选不中 → 回退 D 系一次性动画（motion_oneshot_D_*，轨0 接回 idle）。
 * 计划数据在 shared/spine-actions.js（1:1 抄自 character_performance.dart）。 */
function playSemanticAction (tag) {
  const t = String(tag || '').trim().toLowerCase()
  if (/^(uncross|舒腿|放下腿|取消盘腿)$/.test(t)) return exitCrossedLegs()
  if (!spineAnimCtx) return false
  if (spineAnimCtx.video && /^(sit|stand)$/.test(t)) {
    spineSkelMode = t; pendingSkelMode = t
    return spineAnimCtx.video.pose(t)
  }
  if (spineAnimCtx.video?.busy()) return true
  if (spineAnimCtx.video?.owns()) spineAnimCtx.video.restore()
  // 0.71.0 官方姿态驱动许愿：action:drv:shy_h_1 → gesture.json DriverDefs 实时驱动
  if (/^drv:[\w.-]+$/.test(t)) {
    if (!wishDriveStart) return false
    return wishDriveStart(t.slice(4))
  }
  // 0.73.0 facial 特效直通（moodActsIn 复合值的特效部分：facial_add_blush/sweat/tear）
  if (/^facial_\w+$/.test(t) && spineAnimByName(t)) return playSpineAction([t])
  if (/^grp_[a-z0-9_]+$/.test(t)) {
    /* 0.76.0 跨模式查找：坐/站共用同一副 0005_01 骨架（动画全在），只是目录按模式
     * 分表——站姿表缺 fg_106/eh_40 这类坐姿组，先前只能兜底。先查当前模式，
     * 再查另一模式（动画名 spineAnimByName 校验过才真播）。 */
    const cat = window.SPINE_GROUP_CATALOG || {}
    const sk = spineSkelMode === 'sit' ? 'sit' : 'stand'
    const modes = [sk, sk === 'sit' ? 'stand' : 'sit']
    let hasSlot = false
    for (const m of modes) {
      if (!((window.SPINE_GROUP_CATALOG || {})[m] && window.SPINE_GROUP_CATALOG[m][t])) continue
      hasSlot = true
      const names = spineGroupNames(m, t)
      if (names.length) { console.warn('[pet-ov] 语义动作[组]', t, '→', m, names[0]); return playSpineAction(names) }
    }
    if (hasSlot) {
      // 组存在但当前骨架缺动画（例如 0008_01 无 motion_add_B_*）→ 用官方映射补齐
      const mapped = spineGroupNames(sk, t)
      if (mapped.length) { console.warn('[pet-ov] 语义动作[组映射]', t, '→', sk, mapped[0]); return playSpineAction(mapped) }
    }
    /* 0.76.0 组号在本骨架缺失的兜底：退到「通用可见小动作」组（坐/站各挑存在的那组）。
     * 三明治复合词的身体段落空时她至少还有个可见动作，不会原地只动眼神。 */
    for (const g of (sk === 'sit' ? ['grp_eh_10', 'grp_c_01', 'grp_fg_022'] : ['grp_eh_11', 'grp_fg_002'])) {
      const gi = (window.SPINE_GROUP_CATALOG || {})[sk] && window.SPINE_GROUP_CATALOG[sk][g]
      const gn = gi && (gi.anims || []).filter((n) => /^drv:/i.test(n) || spineAnimByName(n))
      if (gn && gn.length) { console.warn('[pet-ov] 组', t, '本骨架缺失 → 兜底', g); return playSpineAction(gn) }
    }
    return false
  }
  const mode = spineSkelMode === 'sit' ? 'sit' : 'stand'
  const plan = ((window.SPINE_ACTION_PLANS || {})[mode] || {})[t]
  if (!plan) return false
  for (const gid of plan.groups || []) {
    const names = spineGroupNames(mode, gid)
    if (names.length) { console.warn('[pet-ov] 语义动作', t, '→', gid, names[0]); return playSpineAction(names) }
  }
  if (plan.oneShot && spineAnimByName(plan.oneShot)) {
    console.warn('[pet-ov] 语义动作', t, '→ 回退', plan.oneShot)
    return playSpineAction([plan.oneShot])
  }
  return false
}

/* 0.65.0 让位吞动作（11-14 21:01 实锤）：全屏让位收起角色时 onPetState 会
 * disposeSpine 拆掉骨架，台词标记到达时没得播也没人补——他退出游戏回来只看到
 * 她普通站着。收起期间到达的动作词暂存（最多 3 个，超 60 秒丢弃），角色回来
 * 1.2 秒内补演——搭话最高频场景就是他打游戏，之前每轮动作全被吞在这里。 */
let petSuspendHidden = false
let suspendActs = null
let suspendActsAt = 0
/* 0.84.0：他最近一次开口的时刻（渲染层本地判定，给「不补演旧动作」和「听姿」用） */
let userTalkingAt = 0
let userTalkingTickAt = 0
function stashSuspendActs (words) {
  const list = (words || []).map((w) => String(w || '').trim()).filter(Boolean)
  if (!list.length) return
  suspendActs = ((suspendActs || [])).concat(list).slice(-3)
  suspendActsAt = Date.now()
}
function replaySuspendActs () {
  const list = suspendActs
  suspendActs = null
  if (!list || !list.length || !spineAnimCtx) return
  /* 0.84.0：补演窗口 60s → 8s。一分钟前那句话的动作，现在补演就是「旧动作突然出现」，
     跟他此刻的对话毫无关系；而且他已经在说话时绝不补（他在讲，她不加戏）。 */
  if (Date.now() - suspendActsAt > 8000) return
  if (Date.now() - userTalkingAt < 4000) return
  setTimeout(() => { try { playActions(list, { priority: 'ambient', source: 'suspend-replay' }) } catch { } }, 1200)
}

/** 播一个动作词；返回是否真的播上了 */
function playActionWord (word) {
  const w0 = String(word || '').trim()
  // 0.76.0 三明治复合词兜底拆分：act()/mapWishWord 路径广播时不拆（只有 moodActsIn/
  // wishWordsIn 拆）——'action:grp_fg_106+action:drv:tease_h_1' 整串进来谁都匹配不上，
  // 渲染层在这里兜底拆开逐段播（身体段+gaze 段同帧叠加）。
  if (w0.includes('+') && /\+/.test(w0)) {
    const segs = w0.split('+').map((s) => s.trim()).filter(Boolean)
    let any = false
    for (const s of segs) { if (playActionWord(s)) any = true }
    return any
  }
  // 0.65.0 收起中（让位/未加载）：骨架不在，播了也白播——原词暂存等角色回来补演
  if (petSuspendHidden) { stashSuspendActs([w0]); return true }
  // 0.98.53-rc.27-b39：preset 词典优先（开心/害羞/惊讶/思考/叉腰/俏皮/委屈/困倦…全套身体+表情）
  if (presetMod && !/^(play|act|look|figure|motion|grp|facial|action:|drv:)/i.test(w0)) {
    const p = presetMod.resolvePreset(w0)
    if (p) return playSpineAction(['preset:' + p.id])
  }
  // 0.46.9 语义标签词（pet_act 里传来的 'action:think' / 'action:grp_fg_106'）
  if (/^action:/i.test(w0)) return playSemanticAction(w0.slice(7))
  vrmEmotion(w0)
  const w = String(word || '').trim()
  // 0.45.35 坐/站词接持续姿态；坐着时来别的动作先站起来再演
  if (vrmRuntime && typeof vrmRuntime.setPose === 'function') {
    if (/^(起来|起來|站起来|站起來|站好|起身|别坐了|別坐了)$/.test(w)) {
      actSit = false
      vrmRuntime.setPose('stand')
      return true
    }
    if (/坐|瘫|癱|歇/.test(w) && !/躺|睡|趴/.test(w)) {
      actSit = true
      vrmRuntime.setPose('sit')
      return true
    }
    if (actSit) { actSit = false; vrmRuntime.setPose('stand') }
  }
  // 0.45.45：【走路】词 = 真的溜达一段。此前只原地播 walk.vrma，观感上「没触发」；
  // roamNow 起一段真走动（pet:walk 广播会把坐姿切回站），步态走 VRMA 通道
  if (/^(走路|走两步|散个?步|步行|walk(ing)?)$/i.test(w)) {
    try { window.aura.petRoamNow && window.aura.petRoamNow() } catch { }
    return true
  }
  // 0.45.39 MMD 路线：配置了 VRMA 映射的词优先播 VRMA（比内置 clip/程序化手势自然得多）。
  // 播放是异步的，这里先应答 true 让聊天链路继续（播放失败只打日志）。
  if (vrmRuntime && typeof vrmRuntime.playVRMA === 'function' && vrmaActMap[w]) {
    const p = String(vrmaActMap[w])
    assetUrl(p).then((u) => vrmRuntime.playVRMA(u))
      .catch((e) => console.warn('[pet-ov] VRMA 播放失败', w, e && e.message))
    return true
  }
  // 0.32.0：官方动画优先（有映射/直接编号时），比程序化手势可读
  if (vrmRuntime && typeof vrmRuntime.playClip === 'function') {
    if (/^gust_\d+$/.test(w) && vrmRuntime.playClip(w)) return true
    // 0.45.89 官方烘入 clip / 语义池整体停用（主人 11-01 逐词实测：挥手/打招呼/万岁/加油/
    // 蹲下/躺下/睡觉/坐地上 手臂全坏——外张/左右镜像问题烘在 clip 数据里，运行时修不动）。
    // 这些词改走下面的程序化手势（手写代码驱动，实测没问题）。gust_XXXXX 直通编号保留给诊断。
    // 要恢复官方 clip：把 OFFICIAL_CLIPS_ON 改回 true。
    const OFFICIAL_CLIPS_ON = false
    if (OFFICIAL_CLIPS_ON) {
      for (const [re, clip] of VRM_ACT_CLIPS) {
        if (re.test(w) && vrmRuntime.playClip(clip)) return true
      }
      // 0.41.0：没核对过硬编号的动作词，按语义池挑（369 个官方 clip 都能派上用场）
      for (const [re, poolName] of VRM_ACT_POOLS) {
        if (re.test(w) && playFromPool(poolName)) return true
      }
    }
  }
  // 0.45.90：spine 骨骼动画最优先——中文词表/动画名直接命中就播，不再落到下面的抖动兜底。
  // （此前 spine 判定排在 VRM 手势之后，VRM 移除后中文词一个都匹配不上 =「全是无效动作」。）
  if (spineAnimCtx) {
    if (/^(uncross|舒腿|放下腿|取消盘腿)$/.test(word)) return exitCrossedLegs()
    const aSpine = findAnim(word)
    if (aSpine) {
      if (playSpineAction(aSpine.combo && aSpine.combo.length ? aSpine.combo : [aSpine.name])) return true
    }
  }
  // 3D 模型：动作词优先接到程序化手势（挥手/点头/轻跳……），比抖一下可读得多
  if (vrmRuntime && typeof vrmRuntime.playGesture === 'function') {
    const g = vrmActGesture(word)
    if (g && vrmRuntime.playGesture(g)) return true
  }
  // 形象包：先试程序化姿态（不需要骨骼素材），播上了就不用再抖
  if (figureLoop && typeof figureLoop.play === 'function') {
    const act = figureActOf(word)
    if (act && figureLoop.play(act)) return true
  }
  // 0.45.90 spine 上面已优先处理；到这里还没有可播的 → 轻抖反馈
  // 0.46.14 诊断留痕：以前这里静默 return false，动作测试面板点了没反应查不到原因
  try { window.aura.reportError && window.aura.reportError('pet-act', '未识别动作词: ' + w0) } catch { }
  buzzAction()
  return false
}

/** 顺序播放一串动作（间隔取动作自身时长，最多 2.2s）
 *
 *  0.84.0 阶段 4：动作收口成一条带优先级的队列。以前每个调用方各自 `playActions`，
 *  两条台词的动作会同时跑（线索：他打断她以后，上一条回复的【动作】过几秒又演一遍，
 *  跟她正在听的姿态撞在一起）。现在：
 *    · 新动作按优先级排队；同级/更低的排队项直接作废（不许两串动作叠着演）
 *    · 更高优先级（他开口 → interrupt）可以把正在播的那串在**下一个动作前**停住
 *    · 排队超过 ACT_TTL_MS 的动作丢掉（时过境迁就别补演）
 *  返回的 Promise 在这串动作播完或被取消时 resolve（调用方要等它就等）。 */
const ACT_PRIORITY = { interrupt: 4, say: 3, attention: 2, ambient: 1 }
const ACT_TTL_MS = 6000
let actEpoch = 0
let actQueue = []
let actPlaying = false
let actPlayingPriority = 0

/** 取消排队+正在播的动作。
 *  below=只丢优先级 ≤ below 的（默认 99=全丢） */
function cancelActs (why, below) {
  const cut = below == null ? 99 : below
  const before = actQueue.length
  actQueue = actQueue.filter((j) => j.priority > cut)
  actEpoch++   // 正在播的那串看到 epoch 变了就停在下一个动作前
  if (before !== actQueue.length) console.warn('[pet-ov] 取消 ' + (before - actQueue.length) + ' 个排队动作（' + why + '）')
}

async function drainActs () {
  if (actPlaying) return
  actPlaying = true
  try {
    while (actQueue.length) {
      const job = actQueue.shift()
      actPlayingPriority = job.priority
      if (Date.now() - job.at > ACT_TTL_MS) {
        console.warn('[pet-ov] 动作过期丢掉（' + (job.source || '?') + '，等了 ' + Math.round((Date.now() - job.at) / 1000) + 's）')
        try { job.resolve(job.played) } catch {}
        continue
      }
      const myEpoch = actEpoch
      for (const w of job.words) {
        if (myEpoch !== actEpoch) break
        if (Date.now() - job.at > ACT_TTL_MS) break
        const ok = playActionWord(w)
        job.played.push({ word: w, ok })
        const a = findAnim(w)
        const dur = a && Number(a.duration) ? Math.min(2.2, Math.max(0.5, a.duration)) : 0.8
        await new Promise((r) => setTimeout(r, dur * 1000))
      }
      try { job.resolve(job.played) } catch {}
    }
  } finally {
    actPlaying = false
    actPlayingPriority = 0
  }
}

function playActions (words, opts) {
  const list = (Array.isArray(words) ? words : []).map((w) => String(w || '').trim()).filter(Boolean)
  if (!list.length) return Promise.resolve([])
  const o = opts || {}
  const priority = ACT_PRIORITY[o.priority] != null ? ACT_PRIORITY[o.priority] : ACT_PRIORITY.say
  const job = { words: list, priority, at: Date.now(), source: String(o.source || ''), played: [], resolve: null }
  const done = new Promise((r) => { job.resolve = r })
  /* 抢占：比正在播的更高或同级 → 让正在播的停在下一个动作前；排队的同级/低优先作废 */
  if (actPlaying && priority >= actPlayingPriority) actEpoch++
  actQueue = actQueue.filter((j) => j.priority > priority)
  actQueue.push(job)
  if (!actPlaying) drainActs()
  return done
}

/* ---------------- 角色大小（设置可调） ---------------- */
async function applyScale (s, reload) {
  if (!isFinite(s) || s <= 0.1 || s > 4) return
  if (s === petScale) return
  petScale = s
  document.documentElement.style.setProperty('--pet-scale', String(s))
  try { syncVideoHeadroom() } catch {}
  try { if (spineRuntime && typeof spineRuntime.resize === 'function') spineRuntime.resize() } catch {}
  // 舞台尺寸变了 → 相机锁定失效，重建渲染
  if (reload && spineRuntime) {
    try {
      const st = await window.aura.petState()
      if (st && st.visible && st.char) { disposeSpine(); showVisual(st.char) }
    } catch {}
  }
}

async function assetUrl (p) { return p ? window.aura.assetUrl(p) : '' }

let spineLoading = null // { sig, gen, promise }：showSpine 单飞锁，防同帧双发互相 disposeSpine()
let spineExprMixer = null // 多轨面部表情混合器（眉/眼/嘴/特效）；disposeSpine 与测试切片需可见
let resetGaze = () => {} // WebGL 骨架加载后赋值（跨 setupChat 的单飞回调可用）
const bindResetGaze = (fn) => { resetGaze = typeof fn === 'function' ? fn : (() => {}) }
let syncVideoHeadroom = () => 0 // showSpine 加载 0008_01 后安装：按当前舞台高度重算 +22% headroom 与相机视口

function disposeSpine () {
  onTapHook = null
  resetPendingTouch()
  spineVideoLoadGeneration++
  if (typeof spineLoading !== 'undefined') spineLoading = null
  if (typeof spineExprMixer !== 'undefined' && spineExprMixer) { try { spineExprMixer.reset() } catch {} ; spineExprMixer = null }
  syncVideoHeadroom = () => 0
  if (spineAnimCtx?.video) spineAnimCtx.video.dispose()
  if (spineRuntime) { spineRuntime.render = false; spineRuntime = null }
  spineTalkStop()   // 0.46.61 口型定时器跟着骨架一起失效（旧 state 引用不能再摸）
  // 0.91.0 眨眼调度跟着骨架失效：代次+1（在途清轨回调自弃）+ 停排班（A3）
  blinkSkelGen++
  stopBlinkScheduler()
  // 动作词表跟着渲染器一起失效（否则换角色后还往旧 AnimationState 上 setAnimation）
  if (spineAnimCtx) {
    clearTimeout(spineAnimCtx.faceTimer)
    for (const timer of Object.values(spineAnimCtx.bodyTimers || {})) clearTimeout(timer)
    for (const timer of Object.values(spineAnimCtx.touchBodyTimers || {})) clearTimeout(timer)
    if (spineAnimCtx.posture) spineAnimCtx.posture.dispose()
    spineAnimCtx = null
  }
}

/* WebGL 上下文丢失自愈：主屏全屏游戏（星穹铁道等）挤压显存会把 overlay 的 GL 上下文顶掉
 * （CONTEXT_LOST_WEBGL → 拿死上下文重建时「Couldn't create shader」），角色从此消失，
 * 用户眼里的「伙伴闪退」。30s 冷却防反复抖动；重建失败（GPU 进程还在恢复）按 8s 退避重试最多 3 次。 */
let lastSpineRebuild = 0
let rebuildTimer = null
function rebuildSpineFromState (reason) {
  const now = Date.now()
  if (now - lastSpineRebuild < 30000) { console.warn('[pet-ov] 重建跳过（冷却内）:', reason); return }
  lastSpineRebuild = now
  const attempt = async (n) => {
    clearTimeout(rebuildTimer)
    try {
      const st = await window.aura.petState()
      if (!st || !st.visible || !st.char) return
      disposeSpine()
      await showVisual(st.char)
      if (spineRuntime) { console.warn('[pet-ov] 角色渲染已自愈重建（' + reason + '）'); return }
    } catch (e) { console.warn('[pet-ov] 重建失败#' + n + ':', e && e.message) }
    if (n < 3) rebuildTimer = setTimeout(() => attempt(n + 1), 8000)
    else console.warn('[pet-ov] 重建三次均失败，等下一次触发')
  }
  attempt(1)
}
function disposeVrm () {
  if (vrmRuntime) { try { vrmRuntime.dispose() } catch {} vrmRuntime = null }
  currentSig = ''
  walkMotionWired = '' // 换模型 = 新 mixer，walk.vrma 要重新预载
}

/* 形象包（API 2）：canvas 声明式绘制，呼吸/摇摆/眨眼由 figure-render 负责；
 * 0.26.0 起走路与动作词也交给它（程序化姿态，不依赖骨骼素材） */
let figureLoop = null
// 换形象/重建循环时要知道「现在是不是在走」，否则走动途中换包会站着不动
const walkState = { on: false, dir: 1, speed: 0 }
function disposeFigure () {
  if (figureLoop) { try { figureLoop.stop() } catch {} figureLoop = null }
}

async function showFigure (v) {
  const f = v && v.figure
  if (!f || !f.pack) { $('petFallback').hidden = false; return }
  if (!window.AuraFigure) { $('petFallback').hidden = false; return }
  // 图层/配色/贴图地址都在主进程算好（变量名→具体色值），渲染层只管画
  const payload = await window.aura.figureResolve(f.pack, f)
  if (!payload) { $('petFallback').hidden = false; return }
  const canvas = $('petFigureCanvas')
  if (!figureLoop) {
    figureLoop = window.AuraFigure.startLoop(canvas, payload, { interval: 50 })
    // 走动途中换形象：新循环要把当前走动状态接上
    if (walkState.on && typeof figureLoop.setWalk === 'function') figureLoop.setWalk(true, walkState.dir)
  } else {
    await figureLoop.update(payload)
  }
}

/* ---------------- 形象总入口 ---------------- */
async function showVisual (char) {
  const identity = String(char && char.id || '')
  if (postureCharacter !== identity) {
    if (typeof cancelSpeechPlayback === 'function') cancelSpeechPlayback()
    if (postureCharacter) exitCrossedLegs('character-change')
    if (typeof resetPendingTouch === 'function') resetPendingTouch()
    if (typeof hideInputPanel === 'function') hideInputPanel()
    postureCharacter = identity
    touchBurst = { part: '', at: 0, count: 0 }
    touchVoiceAt = 0
    petVoiceSendSeq++
    generating = false
    // A role hint can precede its visual while hidden. Keep that one tagged
    // snapshot; currentTouchHint rejects another role without owning mood state.
    crossedLegsWanted = window.SpinePosture.recall(window.localStorage, identity)
  }
  const v = (char && char.visual) || {}
  const mode = v.mode || 'still'
  const has = mode === 'figure'
    ? !!(v.figure && v.figure.pack)
    : mode === 'still' ? !!v.image : mode === 'spine' ? !!(v.spine && v.spine.atlas && v.spine.skel) : !!v.vrm
  if (!has) { $('petFallback').hidden = false; return }
  $('petFallback').hidden = true
  $('petStill').hidden = mode !== 'still'
  $('petSpineCanvas').hidden = mode !== 'spine'
  $('petVrmCanvas').hidden = mode !== 'vrm'
  $('petFigureCanvas').hidden = mode !== 'figure'
  if (mode !== 'spine') disposeSpine()
  if (mode !== 'vrm') disposeVrm()
  if (mode !== 'figure') disposeFigure()
  try {
    if (mode === 'still') {
      const url = await assetUrl(v.image)
      if (url) $('petStill').src = url
    } else if (mode === 'spine') {
      await showSpine(v)
    } else if (mode === 'vrm') {
      await showVrm(v)
    } else if (mode === 'figure') {
      await showFigure(v)
    }
  } catch (err) {
    console.error('[pet-ov]', err)
    $('petFallback').hidden = false
  }
}

/* 读骨架文件头部版本号，返回 "4.2" 主次版本 */
async function detectSpineVersion (skelUrl) {
  try {
    const res = await fetch(skelUrl)
    const buf = new Uint8Array(await res.arrayBuffer())
    let s = ''
    for (let i = 0; i < Math.min(buf.length, 160); i++) s += String.fromCharCode(buf[i])
    const m = s.match(/(\d+)\.(\d+)\.\d+/)
    return m ? m[1] + '.' + m[2] : null
  } catch { return null }
}

/* 消除逐三角形 clip 抗锯齿缝隙：三角形沿质心外扩 ~1.2 屏幕像素（u/v 不变） */
function patchSpineSeam (SPINE) {
  if (!SPINE || !SPINE.SkeletonRenderer || SPINE.SkeletonRenderer.prototype.__seamPatched) return
  SPINE.SkeletonRenderer.prototype.__seamPatched = true
  const orig = SPINE.SkeletonRenderer.prototype.drawTriangle
  SPINE.SkeletonRenderer.prototype.drawTriangle = function (img, x0, y0, u0, v0, x1, y1, u1, v1, x2, y2, u2, v2) {
    const s = this.__scale || 1
    const grow = 1.2 / (s || 1)
    const cx = (x0 + x1 + x2) / 3
    const cy = (y0 + y1 + y2) / 3
    const push = (px, py) => {
      const dx = px - cx
      const dy = py - cy
      const len = Math.hypot(dx, dy) || 1
      return [px + dx / len * grow, py + dy / len * grow]
    }
    ;[x0, y0] = push(x0, y0)
    ;[x1, y1] = push(x1, y1)
    ;[x2, y2] = push(x2, y2)
    orig.call(this, img, x0, y0, u0, v0, x1, y1, u1, v1, x2, y2, u2, v2)
  }
}

async function showSpine (v) {
  const libs = window.AuraLibs
  if (!libs || (!libs.SPINE && !libs.AuraSpine)) {
    // 开源版不含 Spine 运行时（再分发条款与开源协议不兼容）：优雅降级到兜底占位，不崩
    console.warn('[spine] 本构建不含 Spine 运行时（开源版默认移除）。持有授权可自行安装并 npm run libs 重建。')
    try { $('petFallback').hidden = false } catch {}
    return false
  }
  // 0.45.90 坐姿骨架：坐卡/命令坐下时切到 sitSkel，起身切回站姿。
  // 0.45.91 只允许「同一套皮肤」之间切（0001_99 ⇄ 0001_01）；主形象 0005_01 自带坐姿动作，
  // 不再为了坐下换成 0001_01 常服（用户报的「spine 有时候会自动换成其他皮肤」就是这个）。
  const pick = spineSkelFor(v, spineSkelMode)
  if (pick.skel && String(pick.skel) !== String(v.spine.skel)) {
    v = Object.assign({}, v, {
      spine: Object.assign({}, v.spine, { skel: pick.skel, atlas: pick.atlas, png: pick.png })
    })
  } else if (spineSkelMode === 'sit') {
    console.warn('[pet-ov] 坐下沿用当前皮肤（' + pick.reason + '），不换骨架')
  }
  const atlasUrl = await assetUrl(v.spine.atlas)
  const skelUrl = await assetUrl(v.spine.skel)
  console.warn('[pet-ov] showSpine mode=' + spineSkelMode + ' skel=' + String(v.spine.skel || '').replace(/.*[\\\\/]/, '') + ' url=' + (skelUrl ? 'ok' : '空'))
  const sig = atlasUrl + skelUrl
  if (spineRuntime && spineRuntime.sig === sig) return
  if (spineLoading && spineLoading.sig === sig && spineLoading.gen === spineVideoLoadGeneration) {
    return spineLoading.promise
  }
  currentSig = sig
  disposeSpine()
  const videoLoadGeneration = spineVideoLoadGeneration
  const isStaleLoad = () => videoLoadGeneration !== spineVideoLoadGeneration || petSuspendHidden
  const loadPromise = (async () => {
  const ver = await detectSpineVersion(skelUrl)
  if (isStaleLoad()) return false
  // 优先 WebGL 运行时（GPU 画 mesh，无逐三角形裁剪开销）；初始化失败降级 canvas
  let GL = libs.AuraSpineGL && ver && libs.AuraSpineGL[ver]
  let SPINE = GL || (libs.AuraSpine && ver && libs.AuraSpine[ver]) || libs.SPINE
  const canvas = $('petSpineCanvas')
  const scale = window.devicePixelRatio || 1
  canvas.width = canvas.clientWidth * scale
  canvas.height = canvas.clientHeight * scale
  /* 0.24.0 随身服务快帧通道：obs 不再用 capturePage 整窗回读（透明窗口实测约 500ms/帧
     → 手机端只有 2fps，卡顿根因），改为直接导出这张显示用 2D 画布——GL 路径每帧
     end() 后都 blit 到这里，内容常驻、随时可读，不需要 preserveDrawingBuffer。
     toBlob 异步编码不占渲染主线程；返回 null 时 obs 自动回退 capturePage。 */
  window.__ryzaObsFrame = function () {
    try {
      if (!canvas || !canvas.width || !canvas.height) return Promise.resolve(null)
      return new Promise((ok) => {
        try {
          canvas.toBlob((b) => {
            if (!b) return ok(null)
            const r = new FileReader()
            r.onload = () => ok(String(r.result))
            r.onerror = () => ok(null)
            r.readAsDataURL(b)
          }, 'image/png')
        } catch (e) { ok(null) }
      })
    } catch (e) { return Promise.resolve(null) }
  }
  /* 渲染循环诊断（obs 周期性取走打日志）：steps=runSpine 实跑次数（对墙上时间求导=真实帧率），
     hidden=页面是否被判隐藏（遮挡/宿主切换），w/h=画布当前物理尺寸 */
  window.__ryzaDiag = function () {
    return {
      steps: window.__ryzaSteps || 0,
      hidden: !!document.hidden,
      vis: document.visibilityState,
      w: canvas.width,
      h: canvas.height,
      posture: spineAnimCtx && spineAnimCtx.posture ? {
        ...spineAnimCtx.posture.snapshot(), wanted: crossedLegsWanted, mode: spineSkelMode,
        current: window.SPINE_RUNTIME_COMPAT.currentTrack(spineAnimCtx.state, window.SpinePosture.TRACK)?.animation?.name || null,
        legs: spineAnimCtx.skeleton.slots.filter(s => /leg_[LR]/.test(s.data.name)).map(s => [s.data.name, window.SPINE_RUNTIME_COMPAT.slotAttachment(s)?.name || null])
      } : null,
      ts: Date.now()
    }
  }
  let ctx = null
  let managedGl = null
  let glCanvas = null // GL 离屏画布：本机合成器对 WebGL canvas 的透明合成有薄纱 bug，GL 只画在这里
  let assetManager
  let useGL = false
  if (GL) {
    try {
      // GL 画在离屏 canvas，每帧 blit 到显示用 2D canvas（2D 的透明合成最可靠）。
      // 预乘管线 + 贴图上传预乘（PMA 混合配对）
      glCanvas = document.createElement('canvas')
      glCanvas.width = canvas.width
      glCanvas.height = canvas.height
      managedGl = new GL.ManagedWebGLRenderingContext(glCanvas, { alpha: true, premultipliedAlpha: true, antialias: false })
      managedGl.gl.pixelStorei(managedGl.gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true)
      // 上下文被全屏游戏挤掉（CONTEXT_LOST_WEBGL）时自愈：停旧渲染 + 拿当前角色整只重建
      glCanvas.addEventListener('webglcontextlost', (e) => {
        try { e.preventDefault() } catch { }
        console.warn('[pet-ov] WebGL 上下文丢失（多为主屏全屏游戏挤压显存）→ 自愈重建')
        if (spineRuntime) spineRuntime.render = false
        rebuildSpineFromState('webglcontextlost')
      })
      assetManager = new GL.AssetManager(managedGl, atlasUrl.replace(/[^/]*$/, ''))
      useGL = true
    } catch (e) {
      console.warn('[pet-ov] WebGL 初始化失败，降级 canvas:', e && e.message)
      GL = null
      glCanvas = null
      SPINE = (libs.AuraSpine && ver && libs.AuraSpine[ver]) || libs.SPINE
    }
  }
  if (!useGL) {
    patchSpineSeam(SPINE)
    ctx = canvas.getContext('2d', { willReadFrequently: false })
    assetManager = new SPINE.AssetManager(atlasUrl.replace(/[^/]*$/, ''))
  }
  console.warn('[pet-ov] 骨架版本', ver || '未知', '→ 运行时', useGL ? 'webgl ' + ver : (SPINE === libs.SPINE ? '4.3 canvas（兜底）' : ver + ' canvas'))
  // 贴图页预转 dataURL（绕开 Image+crossOrigin 对自定义协议的 CORS 拦截），失败走主进程兜底
  try {
    const atlasText = await (await fetch(atlasUrl)).text()
    if (isStaleLoad()) return false
    const prefix = atlasUrl.replace(/[^/]*$/, '')
    const diskDir = String(v.spine.atlas || '').replace(/\\/g, '/').replace(/[^/]*$/, '')
    const pages = [...new Set([...atlasText.matchAll(/([^\s"']+?\.(?:png|jpe?g|webp))/gi)].map((m) => m[1]))]
    for (const name of pages) {
      if (isStaleLoad()) return false
      try {
        const full = prefix + name
        let dataUrl = null
        for (let i = 0; i < 3 && !dataUrl; i++) {
          if (isStaleLoad()) return false
          try {
            const blob = await (await fetch(full)).blob()
            if (isStaleLoad()) return false
            dataUrl = await new Promise((ok, bad) => {
              const r = new FileReader()
              r.onload = () => ok(r.result)
              r.onerror = () => bad(new Error('readAsDataURL 失败'))
              r.readAsDataURL(blob)
            })
          } catch (e) {
            if (i === 2 && window.aura.assetData) {
              dataUrl = await window.aura.assetData(diskDir + name).catch(() => null)
            } else {
              await new Promise((ok) => setTimeout(ok, 200))
            }
          }
        }
        if (isStaleLoad()) return false
        if (!dataUrl) throw new Error('预载三次均失败')
        assetManager.downloader.rawDataUris[full] = dataUrl
        assetManager.downloader.rawDataUris[name] = dataUrl
      } catch (e) { console.warn('[pet-ov] 预载贴图失败', name, e.message) }
    }
  } catch (e) { console.warn('[pet-ov] atlas 预读失败', e.message) }
  if (isStaleLoad()) return false
  assetManager.loadTextureAtlas(basename(decodeURIComponent(atlasUrl)))
  const skelName = basename(decodeURIComponent(skelUrl))
  if (/\.json$/i.test(skelName)) assetManager.loadText(skelName)
  else assetManager.loadBinary(skelName)
  await new Promise((resolve, reject) => {
    const t0 = Date.now()
    const poll = () => {
      if (isStaleLoad()) { resolve(); return }
      if (assetManager.isLoadingComplete()) {
        const errs = Object.values(assetManager.errors || {})
        if (errs.length) reject(new Error('Spine 资源加载失败: ' + String(errs[0]).slice(0, 200)))
        else resolve()
      } else if (Date.now() - t0 > 15000) reject(new Error('Spine 资源加载超时'))
      else setTimeout(poll, 80)
    }
    poll()
  })
  if (isStaleLoad()) return false
  const atlas = assetManager.require(basename(decodeURIComponent(atlasUrl)))
  const skelData = assetManager.require(skelName)
  let skeletonData
  if (/\.json$/i.test(skelName)) {
    skeletonData = new SPINE.SkeletonJson(new SPINE.AtlasAttachmentLoader(atlas)).readSkeletonData(skelData)
  } else {
    skeletonData = new SPINE.SkeletonBinary(new SPINE.AtlasAttachmentLoader(atlas)).readSkeletonData(skelData)
  }
  let videoResources = null
  if (ver === '4.3' && window.SpineVideoProfile?.isTarget(v) && window.SpineVideoPlayer && window.SpineVideoMotions) {
    try {
      videoResources = await window.SpineVideoPlayer.load({ Spine: SPINE, data: skeletonData,
        baseURL: new URL('../../../resources/spine-video/0008_01/', document.baseURI).href,
        adapter: window.SpineVideoMotions,
        makeTexture: image => useGL ? new SPINE.GLTexture(managedGl, image, false) : new SPINE.CanvasTexture(image) })
      console.warn('[pet-ov] 已接入 0008_01 视频动作：' + videoResources.integration.animationNames.join(', '))
    } catch (error) {
      console.warn('[pet-ov] 视频动作加载失败，保留官方骨架：', error.message)
      skeletonData = /\.json$/i.test(skelName)
        ? new SPINE.SkeletonJson(new SPINE.AtlasAttachmentLoader(atlas)).readSkeletonData(skelData)
        : new SPINE.SkeletonBinary(new SPINE.AtlasAttachmentLoader(atlas)).readSkeletonData(skelData)
    }
  }
  if (isStaleLoad()) return false
  // Keep the existing projection and bottom anchor, with room above the stage
  // for the calibrated standing silhouette. The native seated size stays fixed.
  syncVideoHeadroom = () => {
    if (!videoResources || !canvas.parentElement) {
      canvas.style.height = ''; canvas.style.top = ''
      if (canvas.parentElement) canvas.parentElement.style.overflow = ''
      return 0
    }
    const videoHeadroom = Math.round(canvas.parentElement.clientHeight * 0.22)
    canvas.style.height = 'calc(100% + ' + videoHeadroom + 'px)'
    canvas.style.top = -videoHeadroom + 'px'
    canvas.parentElement.style.overflow = 'visible'
    return videoHeadroom
  }
  syncVideoHeadroom()
  let videoFade = null
  function fadeVideoToOfficial () {
    const copy = document.createElement('canvas')
    copy.width = canvas.width; copy.height = canvas.height
    copy.getContext('2d').drawImage(canvas, 0, 0)
    videoFade = { canvas: copy, at: performance.now() }
  }
  function drawVideoFade (context) {
    if (!videoFade) return
    const alpha = 1 - (performance.now() - videoFade.at) / 180
    if (alpha <= 0) { videoFade = null; return }
    context.save(); context.globalAlpha = alpha
    context.drawImage(videoFade.canvas, 0, 0, canvas.width, canvas.height)
    context.restore()
  }
  const skeleton = new SPINE.Skeleton(skeletonData)
  const skins = skeletonData.skins || []
  if (skins.length) {
    const pick = skins.find((s) => /default|base|normal/i.test(s.name)) || skins[skins.length - 1]
    skeleton.setSkin(skins.length > 1 ? pick : skins[0])
    window.SPINE_RUNTIME_COMPAT.resetSetupPoseSlots(skeleton)
  }
  // 所有 4.x 的 AnimationState 构造参数都是 AnimationStateData（不是 SkeletonData）
  const state = new SPINE.AnimationState(new SPINE.AnimationStateData(skeletonData))
  const anims = skeletonData.animations
  // 0.52.0 Spine 空闲池：全身待机往往不止一条——建池供定时轮换（静止不再=复读机循环）。
  // sleepIdleRe 排除「困意」系 idle（与 SLEEP_RE 同源），清醒轮换不选她们；池空则回退原单选逻辑。
  const sleepIdleRe = /motion_A_00[3-7]_idle/
  const idlePool = anims.filter((a) => /^motion_[A-Z]_\d+_idle$/i.test(a.name) && !sleepIdleRe.test(a.name))
  if (!idlePool.length) idlePool.push(...anims.filter((a) => /motion.*idle/i.test(a.name) && !sleepIdleRe.test(a.name)))
  // idle 选择：优先全身待机，眉毛/脸部/特效类幅度太小放最后兜底
  const idle = idlePool[0]
    || anims.find((a) => /^motion_[A-Z]_\d+_idle$/i.test(a.name))
    || anims.find((a) => /motion.*idle/i.test(a.name))
    || anims.find((a) => /stand|wait|待机/i.test(a.name))
    || anims.find((a) => /idle|待机/i.test(a.name) && !/facial|face|effect/i.test(a.name))
    || anims.find((a) => /idle|待机/i.test(a.name))
    || anims[0]
  console.warn('[pet-ov] 加载成功 → 播放', idle && idle.name, '（空闲池 ' + idlePool.length + ' 条：' + idlePool.map((a) => a.name).join(', ') + '）')
  if (idle) state.setAnimation(0, idle.name, true)
  // 0.52.1 交叉淡化在加载处就接线：此前 defaultMix 只在 playSpineAction 首次发动作时才设，
  // 加载后到第一次动作前的所有切换（触摸反应/接回 idle/空闲池轮换）都是 mix=0 硬切。
  // 0.2s 全局淡化；idle→idle 的轮换另在 idleRotateTick 加大到 0.45s（姿势差异大，需要更柔）。
  try { state.data.defaultMix = 0.2 } catch { }
  /* 0.56.7 换骨架时必须清掉口型状态机：
     旧 ctx 上的 scrub 播放头随骨架一起没了，但 spineTalkActive 还留在 true，
     而下一次 setTalking(true) 见到 active 就直接 return —— 结果是换了姿势/皮肤
     之后这一整句话都闭嘴，且不会自己恢复（要等一次 setTalking(false) 才解锁）。 */
  spineTalkActive = false
  spineTalkEnv = null
  spineTalkDynamics = null
  spineMouthPack = null   // 口型参数是绑在这副骨架上的，换骨架就作废
  if (spineTalkTimer) { try { clearInterval(spineTalkTimer); clearTimeout(spineTalkTimer) } catch {} spineTalkTimer = null }
  // S3：动作词表挂到模块级，供 pet_act / pet_say 标记使用
  spineAnimCtx = { state, anims, idle, idlePool, lastIdleName: idle && idle.name, faceTimer: null, skelBase: spineSkelMode, skeleton }
  // 0.98.53-rc.27-b39：多轨表情混合器（眉/眼/嘴/特效独立分轨；口型开时嘴型轨让位）
  if (window.SpineExpressions) {
    spineExprMixer = window.SpineExpressions.create({
      hasAnim: (n) => !!spineAnimByName(n),
      setAnimation: (track, anim, loop) => {
        if (anim) state.setAnimation(track, anim, !!loop)
        else state.setEmptyAnimation(track, 0.3)
      }
    })
  }
  spineAnimCtx.posture = window.SpinePosture.create(state, skeleton.data)
  if (videoResources) {
    const owner = spineAnimCtx
    owner.video = videoResources.bind(skeleton, state, {
      beforePlay () {
        videoFade = null
        blinkSkelGen++
        stopBlinkScheduler()
        spineTalkStop()
        clearTimeout(owner.faceTimer); owner.faceTimer = null
        for (const key of ['bodyTimers', 'touchBodyTimers']) {
          for (const timer of Object.values(owner[key] || {})) clearTimeout(timer)
          owner[key] = {}
        }
        owner.posture.exit(); owner.posture.dispose()
        // <empty> tracks are transient state, not named official animations.
        for (let track = 1; track < state.tracks.length; track++) state.clearTrack(track)
        const element = $('petSpineCanvas')
        if (element) { element.style.transform = ''; element.style.animation = 'none' }
      },
      afterRestore () {
        if (spineAnimCtx === owner) {
          fadeVideoToOfficial()
          const element = $('petSpineCanvas')
          if (element) element.style.animation = ''
          startBlinkScheduler(); restoreCrossedLegs(); scheduleIdleRotate()
        }
      },
      onPose (mode) { if (spineAnimCtx === owner) { spineSkelMode = mode; pendingSkelMode = mode; actSit = mode === 'sit' } },
      onError (error) { console.warn('[pet-ov] 视频动作已安全回退：', error.message) }
    })
    window.__ryzaVideoMotion = () => spineAnimCtx?.video?.snapshot() || null
  }
  if (crossedLegsWanted && spineSkelMode === 'sit') spineAnimCtx.posture.enter('sit', true)
  // 0.98.53-rc.27-b39：视频动作完成态不锁死表情/手型/眨眼/口型插槽（避免 sit_to_stand 尾帧锁死）。
  spineAnimCtx.videoUnlock = () => {
    const c = spineAnimCtx
    if (!c || !c.video) return false
    if (c.video.owns() && !c.video.busy()) c.video.restore()
    return true
  }
  // 0.91.0（A）：骨架就绪 → 清醒眨眼调度挂上（旧代作废，模块级只此一套）
  blinkSkelGen++
  startBlinkScheduler()
  // 0.76.0 骨架就绪后补切重载期间错过的姿态（pet:pose 早于骨架加载到达时被忽略）
  scheduleIdleRotate()
  // WebGL 与 2D Canvas 降级路径共用同一套触摸命中逆投影入口与 onTapHook 上报闭环
  let tapWorldFn = () => null
  // WebGL 路径：GPU 画 mesh，30fps 足够流畅且几乎不占主线程
  if (useGL) {
    const sceneRenderer = new GL.SceneRenderer(glCanvas, managedGl)
    // 显示画布用 2D 上下文接收离屏 GL 的 blit
    const ctx2d = canvas.getContext('2d', { willReadFrequently: false })
    const gl = managedGl.gl
    const offset = new SPINE.Vector2()
    const size = new SPINE.Vector2()
    // 相机锁定：包围盒按 setup pose 只算一次。
    // 动画（呼吸等）会持续改变包围盒，跟着重算会让角色看起来忽大忽小。
    // 必须先算一次世界变换再取包围盒——加载期骨架从未 updateWorldTransform，
    // 直接 getBounds 得到的是垃圾值 → zoom 错乱 → 角色碎片铺满画布（0.3.29 色块根因）
    // Physics.none：只按当前局部姿势（= setup pose）刷世界变换，不跑物理
    // （4.2 枚举是 none/reset/update/pose，没有 4.3 的 setup）
    skeleton.updateWorldTransform(SPINE.Physics ? SPINE.Physics.none : undefined)
    skeleton.getBounds(offset, size, [])
    const bw = size.x || 1
    const bh = size.y || 1
    const cam = sceneRenderer.camera
    cam.position.set(offset.x + bw / 2, offset.y + bh / 2, 0)
    // 画布尺寸自愈：初始化时 stage 可能是 hidden（角色锚点在另一块屏 → 跨屏宿主
    // 还没切过来），clientWidth=0 → canvas/glCanvas 全是 0 尺寸 → 每帧 drawImage
    // 抛「width or height of 0」且画面永远空白（v0.4.4 右屏空白的根因）。
    // 每帧检测 clientWidth 变化并重设画布+相机；宿主切换、缩放变更都走这里恢复
    const dpr = window.devicePixelRatio || 1
    let lastGLSize = ''
    function sizeGL () {
      const w = Math.max(1, Math.round(canvas.clientWidth * dpr))
      const h = Math.max(1, Math.round(canvas.clientHeight * dpr))
      if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h }
      if (glCanvas.width !== w || glCanvas.height !== h) { glCanvas.width = w; glCanvas.height = h }
      /* 跨屏「角色消失」的根因（0.3.0 补丁 4）：
       * ManagedWebGLRenderingContext 构造时会用「当时的 canvas 尺寸」复位 gl.viewport / scissor，
       * 而这块屏的舞台在启动时是 hidden（角色锚点在另一块屏）→ clientWidth=0 → canvas 被夹成 1x1，
       * 视口就被永久钉在左下角 1 个像素上。之后 canvas 尺寸自愈到正常值，但没人再设 viewport，
       * 于是全部三角形都被画进那 1 像素 → 读回来中心 alpha=0，画面完全透明。
       * 改 canvas.width 不会自动同步 viewport，这里必须每帧显式对齐（尺寸变了才动手，开销可忽略）。 */
      const sizeTag = w + 'x' + h
      if (sizeTag !== lastGLSize) {
        lastGLSize = sizeTag
        try {
          gl.viewport(0, 0, w, h)
          gl.scissor(0, 0, w, h) // 万一某处开了 SCISSOR_TEST，别被旧的 1x1 裁掉
        } catch (e) { console.warn('[pet-ov] 视口同步失败:', e.message) }
        if (w > 2 && h > 2) console.warn('[pet-ov] 画布重建 ' + sizeTag + ' → gl.viewport 已同步')
      }
      cam.setViewport(canvas.width, canvas.height)
      const baseHeight = videoResources ? canvas.parentElement.clientHeight * dpr : canvas.height
      let z = Math.max(bw / canvas.width, bh / baseHeight) / 0.95
      if (!isFinite(z) || z <= 0) z = 1
      cam.zoom = z
      if (videoResources) cam.position.set(offset.x + bw / 2, offset.y + bh / 2 + (canvas.height - baseHeight) * z / 2, 0)
    }
    sizeGL()
    /* ---- 视觉跟踪（参考 agentatelierR character_gaze.dart / chat_screen.dart） ----
     * 光标在骨架坐标里的方向，经指数平滑后平移 control_* 控制骨骼（IK 目标），
     * 在 state.apply 之后、updateWorldTransform 之前修改。*/
    const gnorm = (skeletonData.width || 1400) / 1400 // 参考项目的常量按其骨架宽度标定
    // 版本兼容：spine 4.3+ 才有 bone.pose（姿势对象），4.2 直接挂在 bone 上
    const POSE43 = !!(skeleton.bones && skeleton.bones.length && skeleton.bones[0].pose)
    const P = (b) => (POSE43 ? b.pose : b)
    const W = window.SPINE_RUNTIME_COMPAT.boneWorldPose
    const stage = document.getElementById('petStage')
    const aimHead = skeleton.findBone('control_aim_head')
    const aimBody = skeleton.findBone('control_aim_body')
    const rollHead = skeleton.findBone('control_roll_head')
    const rollNeck = skeleton.findBone('control_roll_neck')
    const rollBodyU = skeleton.findBone('control_roll_body_upper')
    const rollBodyL = skeleton.findBone('control_roll_body_lower')
    const aimEye = skeleton.findBone('control_aim_eye') || skeleton.findBone('control_eye') || skeleton.findBone('control_handle_eye')
    const eyes = ['eyeball_L', 'eyeball_R'].map((n) => skeleton.findBone(n)).filter(Boolean)
    for (const b of [aimHead, aimBody, rollHead, rollNeck, rollBodyU, rollBodyL, aimEye].concat(eyes)) {
      if (!b) continue
      b.__gx = P(b).x
      b.__gy = P(b).y
    }
    const gaze = { h: { x: 0, y: 0 }, b: { x: 0, y: 0 } }
    let gazeDbg = '-'
    /* 0.71.0 官方姿态驱动许愿（gesture.json DriverDefs，1:1 抄规格零自造）：
     * 聊天 [action:drv:shy_h_1] → 把注视/倾斜目标从光标切成官方弧度区间，
     * 按 transition/hold/repeat 节奏换目标，结束交还光标控制。 */
    let wishDrive = null
    // 薄纱取证：画布内容已证实干净而屏幕有薄纱 → 让程序自己枚举该区域的可见元素
    let veilScanned = false
    function scanVeil () {
      try {
        const r = stage.getBoundingClientRect()
        const probes = [[r.left + r.width / 2, r.top + 6], [r.left + 6, r.top + r.height / 2], [r.left + r.width / 2, r.top + r.height / 2]]
        const seen = new Set()
        const out = []
        for (const [x, y] of probes) {
          for (const el of document.elementsFromPoint(x, y)) {
            const cs = getComputedStyle(el)
            if (cs.display === 'none' || cs.visibility === 'hidden' || Number(cs.opacity) === 0) continue
            const key = (el.id || el.tagName + '.' + String(el.className).slice(0, 24)) +
              ' bg=' + cs.backgroundColor + ' op=' + cs.opacity +
              (cs.backdropFilter && cs.backdropFilter !== 'none' ? ' BACKDROP(' + cs.backdropFilter + ')' : '') +
              (el.id === 'petSpineCanvas' ? ' [显示画布]' : '')
            if (seen.has(key)) continue
            seen.add(key)
            out.push(key)
          }
        }
        console.warn('[pet-ov] 薄纱扫描:', out.join(' || ') || '(区域无可见元素)')
      } catch (e) { console.warn('[pet-ov] 薄纱扫描失败:', e.message) }
    }
    const _v = GL.Vector3 ? new GL.Vector3() : null
    function screenToSkeletonWorld (cssX, cssY) {
      const canvas = $('petSpineCanvas')
      if (!canvas) return null
      const r = canvas.getBoundingClientRect()
      if (!r.width || !r.height) return null
      // cssX/cssY 来自窗口 client 坐标；gaze 传全局光标前先减 screenX/Y。
      const Parts = window.RyzaSpineParts
      if (!Parts || typeof Parts.screenToWorld !== 'function') return null
      const p = Parts.screenToWorld({ cssX, cssY, rect: r, canvasWidth: canvas.width, canvasHeight: canvas.height,
        camX: cam && cam.position ? cam.position.x : 0, camY: cam && cam.position ? cam.position.y : 0,
        zoom: (cam && cam.zoom) || 1, flipX: isCanvasFlippedX(canvas) })
      if (!p) return null
      if (_v) { _v.x = p.x; _v.y = p.y; _v.z = 0; return _v }
      return { x: p.x, y: p.y, z: 0 }
    }
    tapWorldFn = screenToSkeletonWorld
    /* 0.94.0 B 任务书 §5.2：开发者命中叠层（debugHitOverlay 时把区域轮廓与最近命中
     * 画在 2D 画布上；生产默认关）。骨架→css 与 screenToSkeletonWorld 互逆，同一相机。 */
    function drawHitOverlayFx () {
      if (!lastHitFx || Date.now() - lastHitFx.at > 4000) return
      const canvas = $('petSpineCanvas')
      const Parts = window.RyzaSpineParts
      if (!canvas || !Parts || typeof Parts.worldToCanvas !== 'function') return
      const zoom = (cam && cam.zoom) || 1
      const camX = cam && cam.position ? cam.position.x : 0
      const camY = cam && cam.position ? cam.position.y : 0
      const toCanvas = (wx, wy) => Parts.worldToCanvas({ wx, wy, canvasWidth: canvas.width, canvasHeight: canvas.height, camX, camY, zoom })
      const flipped = isCanvasFlippedX(canvas)
      ctx2d.save()
      ctx2d.lineWidth = 1.2
      ctx2d.strokeStyle = 'rgba(0,255,204,0.85)'
      ctx2d.font = '11px sans-serif'
      ctx2d.fillStyle = 'rgba(0,255,204,0.95)'
      for (const reg of lastHitFx.regions) {
        if (reg.poly) {
          ctx2d.beginPath()
          for (let i = 0; i < reg.poly.length; i += 2) {
            const p = toCanvas(reg.poly[i], reg.poly[i + 1])
            i ? ctx2d.lineTo(p.x, p.y) : ctx2d.moveTo(p.x, p.y)
          }
          ctx2d.closePath(); ctx2d.stroke()
        } else if (reg.circle) {
          const c = toCanvas(reg.circle.cx, reg.circle.cy)
          ctx2d.beginPath(); ctx2d.arc(c.x, c.y, reg.circle.r / zoom, 0, Math.PI * 2); ctx2d.stroke()
        }
      }
      // 最近命中：名字打在命中点旁（tap 的 css 坐标没存，用区域标记 bone/质心代替）
      const h = lastHitFx.hit
      let ax = null, ay = null
      if (h.circle) { const c = toCanvas(h.circle.cx, h.circle.cy); ax = c.x; ay = c.y }
      else if (h.poly) { let sx = 0, sy = 0, n = 0; for (let i = 0; i < h.poly.length; i += 2) { sx += h.poly[i]; sy += h.poly[i + 1]; n++ } const c = toCanvas(sx / n, sy / n); ax = c.x; ay = c.y }
      if (ax != null) {
        ctx2d.fillStyle = 'rgba(255,225,77,0.95)'
        const label = 'hit: ' + h.part + (h.side && h.side !== 'unknown' ? ':' + h.side : '') + ' (' + h.source + ')'
        if (flipped) { ctx2d.translate(ax + 6, ay - 6); ctx2d.scale(-1, 1); ctx2d.fillText(label, 0, 0) } else ctx2d.fillText(label, ax + 6, ay - 6)
      }
      ctx2d.restore()
    }
    function resetGaze () {
      for (const b of [aimHead, aimBody, rollHead, rollNeck, rollBodyU, rollBodyL, aimEye].concat(eyes)) {
        if (!b) continue
        P(b).x = b.__gx
        P(b).y = b.__gy
      }
    }
    bindResetGaze(resetGaze)
    /* ---- 0.71.0 官方姿态驱动许愿（gesture.json DriverDefs，规格 1:1 抄官方零自造） ----
     * yaw/pitch/roll 弧度区间；pitch 负=上看/正=下看；driver:'eye'=眼动头轻跟；
     * followers=[{part,scale,delay}] 身体跟随；rollFollowSpeed 倾斜平滑速度。 */
    const DRV_SPECS = (window.SPINE_DRIVERS && window.SPINE_DRIVERS.specs) || []
    function resolveDriverSpec (id) {
      const q = String(id || '').trim()
      if (!DRV_SPECS.length || !q) return null
      const exact = DRV_SPECS.find((d) => d.id === q)
      if (exact) return exact
      const group = DRV_SPECS.filter((d) => d.id.indexOf(q) === 0)
      return group.length ? group[Math.floor(Math.random() * group.length)] : null
    }
    function rndRange (a, b) { return a + Math.random() * (b - a) }
    function wishSampleTarget (w) {
      const s = w.spec
      w.yaw = rndRange(s.yawMin, s.yawMax)
      w.pitch = rndRange(s.pitchMin, s.pitchMax)
      w.rollT = rndRange(s.rollMin, s.rollMax)
    }
    function wishBegin (id, owner = null) {
      const spec = resolveDriverSpec(id)
      if (!spec) { console.warn('[pet-ov] 许愿驱动未命中 spec:', id, '（specs=' + DRV_SPECS.length + '，SPINE_DRIVERS=' + (window.SPINE_DRIVERS ? '已加载' : '未加载') + '）'); return false }
      if (!aimHead) { console.warn('[pet-ov] 许愿驱动缺 control_aim_head 骨（当前骨架无注视控制骨）'); return false }
      /* 官方 followers → 各通道缩放；driver:'eye' 时头几乎不动（0.2） */
      let headScale = 1
      let bodyScale = 0.8
      let bodyDelay = 0.6
      if (spec.driver === 'eye') { headScale = 0.2; bodyScale = 0 }
      for (const f of spec.followers || []) {
        if (f.part === 'body') { bodyScale = f.scale; bodyDelay = f.delay }
        if (f.part === 'head') headScale = Math.min(headScale, Math.abs(f.scale))
      }
      wishDrive = {
        spec,
        owner,
        phase: 'trans',
        t: 0,
        reps: 2 + Math.floor(Math.random() * 2),
        trans: rndRange(spec.transitionMin, spec.transitionMax) * 1.3,
        hold: rndRange(spec.holdMin, spec.holdMax) * 2.2,
        rollT: 0,
        rollCur: 0,
        bodyNeg: bodyScale < 0,
        bodyDelay: Math.max(0.2, bodyDelay),
        mix: {
          eye: spec.driver === 'eye' ? 0.45 : 0.5,
          head: 1.0 * headScale,
          headY: 1.0 * headScale,
          body: 0.39 * Math.abs(bodyScale),
          bodyY: 0.27 * Math.abs(bodyScale)
        }
      }
      wishSampleTarget(wishDrive)
      gazeDbg = 'wish=' + spec.id
      console.warn('[pet-ov] 许愿驱动', spec.id, spec.description)
      try { window.aura.reportError && window.aura.reportError('pet-act', '许愿驱动: ' + spec.id + ' ' + (spec.description || '')) } catch { }
      return true
    }
    wishDriveStop = owner => {
      if (!wishDrive || wishDrive.owner !== owner) return false
      wishDrive = null
      resetGaze()
      gaze.h.x = gaze.h.y = gaze.b.x = gaze.b.y = 0
      gazeDbg = 'wish-stop'
      return true
    }
    function wishStep (dt) {
      const w = wishDrive
      const s = w.spec
      const c = Math.min(0.05, Math.max(0.001, dt))
      w.t += c
      if (w.phase === 'trans' && w.t >= w.trans) { w.phase = 'hold'; w.t = 0 } else if (w.phase === 'hold' && w.t >= w.hold) {
        w.reps -= 1
        if (w.reps <= 0) { w.phase = 'ret'; w.t = 0; w.rollT = 0; return true } /* 0.91.0 结束不瞬跳：平滑滑回 1.4s 再交还光标（0.72.2 是 0.8s，τ=0.3 下残差 ~7%，resetGaze 硬复位=收尾可见一抖；1.4s 残差 <1%） */
        w.phase = 'trans'
        w.t = 0
        w.trans = rndRange(s.transitionMin, s.transitionMax) * 1.3
        w.hold = rndRange(s.holdMin, s.holdMax) * 2.2
        wishSampleTarget(w)
      }
      if (w.phase === 'ret' && w.t >= 1.4) { wishDrive = null; return false }
      const kR = Math.min(1, (s.rollFollowSpeed || 5) * c)
      w.rollCur += (w.rollT - w.rollCur) * kR
      return true
    }
    /* 0.75.6 步态下线：0.75.4 的程序化步态只在走路骨架（常服站姿）上摆腿，
     * 走路骨架已按用户拍板删除（主形象全程泳装坐姿、坐着挪），随之退役。
     * 腿部 IK 结论留档：0001_99 站姿骨架 leg_L/leg_R 被 foot_L/foot_R 目标骨
     * IK（mix=1）控制，直写旋转会被 updateWorldTransform 阶段盖回——以后若
     * 复活步态必须先摘 IK 再写腿角。 */
    function stepGaze (dt) {
      /* 许愿驱动相位推进（结束→归零交还光标） */
      if (wishDrive && !wishStep(dt)) {
        wishDrive = null
        resetGaze()
        gaze.h.x = gaze.h.y = gaze.b.x = gaze.b.y = 0
        gazeDbg = 'wish-end'
        return
      }
      const infl = gazeInfluence()
      if (!wishDrive && infl <= 0) {
        if (gaze.h.x || gaze.h.y || gaze.b.x || gaze.b.y) { gaze.h.x = gaze.h.y = gaze.b.x = gaze.b.y = 0; resetGaze() }
        gazeDbg = 'infl=0'
        return
      }
      const face = skeleton.findBone('head')
      // cursorScreen 是全局屏幕坐标，先转窗口内坐标（多显示器可为负原点）
      const p = wishDrive ? null
        : (cursorScreen
          ? screenToSkeletonWorld(cursorScreen.x - (window.screenX || 0), cursorScreen.y - (window.screenY || 0))
          : null)
      if (!face || (!wishDrive && !p)) { gazeDbg = 'no-face-or-point'; return }
      const fx = W(face).worldX
      const fy = W(face).worldY
      // 参考 gazeControlOffset：方向保持，距离超过 maxDistance 后钳到 maxOffset=140
      const MAXD = 514.7 * gnorm
      const MAXOFF = 140 * gnorm
      let off
      let bodyOff
      let kH; let kB
      const c = Math.min(0.05, Math.max(0.001, dt))
      if (wishDrive) {
        /* 官方弧度规格 → 虚拟注视目标（pitch 负=上，正=下）。
         * 0.72.0 实测标定（tools/spine-motion/wish-sim.js 真骨架传递函数）：
         * control_aim_* 偏移 ~100 即饱和（脸部滑动 X±46/Y+37..-69 ≈6px 屏），
         * control_roll_head dx=100→头倾12.8°、200 饱和 13.7°（≈30px 屏，主可见通道）。
         * 故 aim 给满程单位、roll 增益 110→260（0.4rad→官方满程 13°）。 */
        const AIMX = 160 * gnorm; const AIMY = 185 * gnorm
        const w = wishDrive
        if (w.phase === 'ret') {
          /* 平滑归位：目标 0，roll 一并回中 */
          off = { dx: 0, dy: 0 }
          bodyOff = { dx: 0, dy: 0 }
          kH = 1 - Math.exp(-c / 0.3)
          kB = kH
          w.rollT = 0
        } else {
          off = {
            dx: Math.max(-142 * gnorm, Math.min(142 * gnorm, Math.sin(w.yaw) * AIMX)),
            dy: Math.max(-111 * gnorm, Math.min(111 * gnorm, -Math.sin(w.pitch) * AIMY))
          }
          const bm = w.mix.body / 0.39
          bodyOff = w.bodyNeg ? { dx: -off.dx * bm, dy: -off.dy * bm } : { dx: off.dx * bm, dy: off.dy * bm }
          kH = 1 - Math.exp(-c / Math.max(0.12, w.trans * 0.4))
          kB = 1 - Math.exp(-c / w.bodyDelay)
        }
      } else {
        const dx = p.x - fx
        const dy = p.y - fy
        const dist = Math.hypot(dx, dy) || 1
        const k = MAXOFF / Math.max(MAXD, dist)
        off = { dx: dx * k, dy: dy * k }
        bodyOff = off
        kH = 1 - Math.exp(-c / 0.1)
        kB = 1 - Math.exp(-c / 0.2)
      }
      gaze.h.x += (off.dx - gaze.h.x) * kH
      gaze.h.y += (off.dy - gaze.h.y) * kH
      gaze.b.x += (bodyOff.dx - gaze.b.x) * kB
      gaze.b.y += (bodyOff.dy - gaze.b.y) * kB
      // 世界偏移 → 该骨骼父骨骼局部空间（参考 _applyEyeGaze 的 worldToLocal 差值法）。
      // 控制骨骼的父链可能带旋转/镜像/缩放，直接把世界方向加进局部坐标会看错方向；
      // 父骨骼缩放 <1 时局部位移会被放大 → 必须钳制（否则一动鼠标就扭成麻花）
      const toLocal = (bone, odx, ody, maxLocal) => {
        const parent = bone.parent
        if (!parent) return { x: odx, y: ody }
        const a = W(parent).worldToLocal({ x: fx, y: fy })
        const b = W(parent).worldToLocal({ x: fx + odx, y: fy + ody })
        let lx = b.x - a.x
        let ly = b.y - a.y
        const len = Math.hypot(lx, ly)
        if (maxLocal > 0 && len > maxLocal) { lx = lx / len * maxLocal; ly = ly / len * maxLocal }
        return { x: lx, y: ly }
      }
      gazeDbg = 'cursor=' + (cursorScreen ? Math.round(cursorScreen.x) + ',' + Math.round(cursorScreen.y) : '-') +
        ' win=' + Math.round(window.screenX || 0) + ',' + Math.round(window.screenY || 0) +
        ' zoom=' + ((cam && cam.zoom) || 0).toFixed(2) +
        ' head=' + Math.round(fx) + ',' + Math.round(fy) +
        ' off=' + Math.round(gaze.h.x) + ',' + Math.round(gaze.h.y) +
        ' infl=' + infl.toFixed(2)
      // 眼球：偏移量 * 0.2（参考 _applyEyeGaze）；许愿时按官方 followers 缩放
      const mx = wishDrive ? wishDrive.mix : null
      const sEye = wishDrive ? 1 : infl
      let eyesMoved = false
      for (const e of eyes) {
        if (!e.parent) continue
        const l = toLocal(e, gaze.h.x, gaze.h.y, 40)
        P(e).x = e.__gx + l.x * sEye * (mx ? mx.eye : 0.2)
        P(e).y = e.__gy + l.y * sEye * (mx ? mx.eye : 0.2)
        eyesMoved = true
      }
      if (!eyesMoved && aimEye) {
        const l = toLocal(aimEye, gaze.h.x, gaze.h.y, 140)
        P(aimEye).x = aimEye.__gx + l.x * sEye
        P(aimEye).y = aimEye.__gy + l.y * sEye
      }
      const s = wishDrive ? 1 : infl
      let l
      if (aimHead) { l = toLocal(aimHead, gaze.h.x, gaze.h.y, 320); P(aimHead).x = aimHead.__gx + l.x * (mx ? mx.head : 0.34) * s; P(aimHead).y = aimHead.__gy + l.y * (mx ? mx.headY : 0.24) * s }
      if (aimBody) { l = toLocal(aimBody, gaze.b.x, gaze.b.y, 320); P(aimBody).x = aimBody.__gx + l.x * (mx ? mx.body : 0.39) * s; P(aimBody).y = aimBody.__gy + l.y * (mx ? mx.bodyY : 0.27) * s }
      if (rollHead) { l = toLocal(rollHead, gaze.h.x, gaze.h.y, 50); P(rollHead).x = rollHead.__gx + l.x * 0.29 * s }
      if (rollNeck) { l = toLocal(rollNeck, gaze.h.x, gaze.h.y, 30); P(rollNeck).x = rollNeck.__gx + l.x * 0.14 * s }
      if (rollBodyU) { l = toLocal(rollBodyU, gaze.b.x, gaze.b.y, 100); P(rollBodyU).x = rollBodyU.__gx + l.x * 0.57 * s }
      if (rollBodyL) { l = toLocal(rollBodyL, gaze.b.x, gaze.b.y, 45); P(rollBodyL).x = rollBodyL.__gx + l.x * 0.23 * s }
      /* 许愿 roll（官方弧度 → 控制骨横移，量级对齐既有光标通道：0.35rad ≈ 全幅侧偏） */
      if (wishDrive && wishDrive.rollCur) {
        const wr = wishDrive.rollCur * 160 * gnorm
        if (rollHead) { const lr = toLocal(rollHead, wr, 0, 260); P(rollHead).x += lr.x }
        if (rollNeck) { const lr = toLocal(rollNeck, wr * 0.5, 0, 130); P(rollNeck).x += lr.x }
        if (rollBodyU) { const lr = toLocal(rollBodyU, wr * 0.6, 0, 260); P(rollBodyU).x += lr.x }
        if (rollBodyL) { const lr = toLocal(rollBodyL, wr * 0.3, 0, 130); P(rollBodyL).x += lr.x }
      }
    }
    /* 供外层 playSpineAction / playSemanticAction 调用（spine 加载后注入） */
    wishDriveStart = wishBegin
    /* ---- 触摸反应（参考 tap_reaction.dart：BB_* 包围盒命中 → motion_touch 动作） ---- */
    const BB_PARTS = { BB_head: 'head', BB_body: 'body', BB_arm_L: 'arm_l', BB_arm_R: 'arm_r', BB_weast: 'weast', BB_breast: 'breast' }
    function polygonContains (verts, x, y) {
      if (!verts || verts.length < 6) return false
      let inside = false
      for (let i = 0, j = verts.length - 2; i < verts.length; j = i, i += 2) {
        const xi = verts[i], yi = verts[i + 1], xj = verts[j], yj = verts[j + 1]
        if (((yi > y) !== (yj > y)) && (x < (xj - xi) * (y - yi) / (yj - yi) + xi)) inside = !inside
      }
      return inside
    }
    function polygonArea (verts) {
      let a = 0
      for (let i = 0, j = verts.length - 2; i < verts.length; j = i, i += 2) a += verts[j] * verts[i + 1] - verts[i] * verts[j + 1]
      return Math.abs(a) / 2
    }
    spineRuntime = {
      sig,
      render: true,
      resize: sizeGL, // 宿主切换/取消隐藏时立刻按真实尺寸对齐画布与 gl.viewport
      step (dt) {
        // 上下文死亡检测：lost 事件偶尔不来（GPU 进程崩了连事件都发不出），每帧兜底查一次
        if (gl.isContextLost && gl.isContextLost()) {
          if (spineRuntime) spineRuntime.render = false
          rebuildSpineFromState('step检测到上下文丢失')
          return
        }
        sizeGL() // 每帧自检：hidden 时初始化的 0 尺寸 / 宿主切换后显示 / 缩放变更都在这里恢复
        if (skeleton.update) skeleton.update(dt)
        if (spineAnimCtx?.video?.owns()) {
          if (!spineAnimCtx.video.step(dt)) return
        } else {
          state.update(dt)
          // Apply official animation before gaze and lip movement.
          state.apply(skeleton)
          stepGaze(dt)
          stepMouth(dt)
        }
        skeleton.updateWorldTransform(SPINE.Physics ? SPINE.Physics.update : undefined)
        gl.clearColor(0, 0, 0, 0)
        gl.clear(gl.COLOR_BUFFER_BIT)
        sceneRenderer.begin()
        window.SPINE_RUNTIME_COMPAT.drawSkeleton(sceneRenderer, skeleton)
        sceneRenderer.end()
        // 离屏 GL → 显示 2D canvas 的 blit：必须在同一任务内紧跟 end()（无 preserveDrawingBuffer）
        ctx2d.clearRect(0, 0, canvas.width, canvas.height)
        ctx2d.drawImage(glCanvas, 0, 0)
        drawVideoFade(ctx2d)
        if (hitDebug) drawHitOverlayFx() // B 任务书 §5.2 开发者命中叠层（4s 后自动淡出停止）
        // 取证 dump：2D 画布随时可读，紧跟 blit 保证是本帧内容
        if (spineRuntime && spineRuntime.dump) {
          spineRuntime.dump = false
          try { window.aura.logImage('pet-canvas-' + Date.now() + '.png', canvas.toDataURL('image/png')) } catch {}
        }
      },
      // 诊断：trackTime 是否推进 + 角像素是否透明（区分「GL 缓冲不透明」vs「合成不吃 alpha」）
      heartbeat () {
        if (!veilScanned) { veilScanned = true; scanVeil() }
        const cur = window.SPINE_RUNTIME_COMPAT.currentTrack(state, 0)
        let px = ''
        try {
          const buf = new Uint8Array(4)
          const pts = [[2, 2], [canvas.width - 3, 2], [2, canvas.height - 3], [canvas.width - 3, canvas.height - 3], [Math.floor(canvas.width / 2), Math.floor(canvas.height / 2)]]
          const parts = []
          for (let i = 0; i < 5; i++) {
            const x = pts[i][0]
            const y = pts[i][1]
            gl.readPixels(x, y, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, buf)
            parts.push('a=' + buf[3] + (i === 4 ? ' rgb=' + buf[0] + ',' + buf[1] + ',' + buf[2] : ''))
          }
          px = ' 四角/中心:' + parts.join(' ')
        } catch (e) { px = ' 像素读取失败:' + e.message }
        return 'trackTime=' + (cur ? cur.trackTime.toFixed(2) : '-') +
          ' anim=' + (cur && cur.animation ? cur.animation.name : '-') +
          ' 画布=' + canvas.width + 'x' + canvas.height + px + liveness() +
          ' gaze[' + gazeDbg + ']'
      }
    }
  } else {
    // canvas 兜底路径（4.0/4.1 皮肤或 WebGL 不可用降级）
    const videoBounds = videoResources ? { offset: new SPINE.Vector2(), size: new SPINE.Vector2() } : null
    skeleton.updateWorldTransform(SPINE.Physics ? SPINE.Physics.none : undefined)
    const initOffset = new SPINE.Vector2()
    const initSize = new SPINE.Vector2()
    skeleton.getBounds(initOffset, initSize, [])
    if (videoBounds) {
      videoBounds.offset.set(initOffset.x, initOffset.y)
      videoBounds.size.set(initSize.x, initSize.y)
    }
    const computeCanvasTransform = (offset, size) => {
      const dpr = window.devicePixelRatio || 1
      const baseHeight = videoResources && canvas.parentElement ? canvas.parentElement.clientHeight * dpr : canvas.height
      const s = Math.min(canvas.width / (size.x || 1), baseHeight / (size.y || 1)) * 0.95
      const tx = (canvas.width - size.x * s) / 2 - offset.x * s
      const ty = canvas.height - 6 + offset.y * s
      return { tx, ty, s }
    }
    let lastCanvasXform = computeCanvasTransform(initOffset, initSize)
    tapWorldFn = (cssX, cssY) => {
      const c = $('petSpineCanvas')
      if (!c || !c.width || !c.height) return null
      const r = c.getBoundingClientRect()
      if (!r.width || !r.height) return null
      const xf = lastCanvasXform
      if (!xf || !isFinite(xf.s) || xf.s <= 0) return null
      let u = (cssX - r.left) / r.width
      if (isCanvasFlippedX(c)) u = 1 - u
      const v = (cssY - r.top) / r.height
      const px = u * c.width
      const py = v * c.height
      return { x: (px - xf.tx) / xf.s, y: (xf.ty - py) / xf.s, z: 0 }
    }
    spineRuntime = {
      sig,
      render: true,
      resize () {
        const w = Math.max(1, Math.round(canvas.clientWidth * (window.devicePixelRatio || 1)))
        const h = Math.max(1, Math.round(canvas.clientHeight * (window.devicePixelRatio || 1)))
        if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h }
        const offset = videoBounds ? videoBounds.offset : new SPINE.Vector2()
        const size = videoBounds ? videoBounds.size : new SPINE.Vector2()
        if (!videoBounds) skeleton.getBounds(offset, size, [])
        lastCanvasXform = computeCanvasTransform(offset, size)
      },
      step (dt) {
        // 画布尺寸自愈（同 GL 路径）：hidden 时初始化 → clientWidth=0 → 永远画不出东西
        {
          const w = Math.max(1, Math.round(canvas.clientWidth * (window.devicePixelRatio || 1)))
          const h = Math.max(1, Math.round(canvas.clientHeight * (window.devicePixelRatio || 1)))
          if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h }
        }
        if (spineAnimCtx?.video?.owns()) {
          if (!spineAnimCtx.video.step(dt)) return
        } else {
          state.update(dt)
          state.apply(skeleton)
          stepMouth(dt)
        }
        if (skeleton.update) skeleton.update(dt)
        skeleton.updateWorldTransform(SPINE.Physics ? SPINE.Physics.update : undefined)
        ctx.clearRect(0, 0, canvas.width, canvas.height)
        const offset = videoBounds ? videoBounds.offset : new SPINE.Vector2()
        const size = videoBounds ? videoBounds.size : new SPINE.Vector2()
        if (!videoBounds) skeleton.getBounds(offset, size, [])
        const xf = computeCanvasTransform(offset, size)
        lastCanvasXform = xf
        ctx.save()
        // spine 世界坐标 y 向上、canvas y 向下：必须翻转 y 并把 bounds 底边对到画布底
        ctx.translate(xf.tx, xf.ty)
        ctx.scale(xf.s, -xf.s)
        const renderer = new SPINE.SkeletonRenderer(ctx)
        // 默认 drawImages 只画 Region 四边形、跳过 Mesh → 必须 triangleRendering
        renderer.triangleRendering = !spineAnimCtx?.video?.owns()
        renderer.__scale = xf.s
        renderer.draw(skeleton)
        ctx.restore()
        drawVideoFade(ctx)
      },
      heartbeat () {
        const cur = window.SPINE_RUNTIME_COMPAT.currentTrack(state, 0)
        return 'trackTime=' + (cur ? cur.trackTime.toFixed(2) : '-') + ' 画布=' + canvas.width + 'x' + canvas.height + liveness()
      }
    }
  }
  /* ---- 触摸命中（0.94.0 B 任务书：感知与反馈解耦；WebGL 与 2D Canvas 共用）---- */
  const screenToSkeletonWorld = (cssX, cssY) => tapWorldFn(cssX, cssY)
  onTapHook = (cssX, cssY) => {
    try {
      const p = screenToSkeletonWorld(cssX, cssY)
      if (!p) return
      const Parts = window.RyzaSpineParts
      if (!Parts) return
      const offset = new SPINE.Vector2()
      const size = new SPINE.Vector2()
      skeleton.getBounds(offset, size, [])
      const regions = Parts.deriveRegions(SPINE, skeleton, { boundsH: size.y || (skeleton.data && skeleton.data.height) || 800 })
      const hit = Parts.hitTest(regions, p.x, p.y)
      if (!hit) return // 透明背景/无部位处：不触发也不上报
      if (hitDebug) lastHitFx = { regions, hit, at: Date.now() }
      let reactWhy = ''
      let reactName = ''
      try {
        const TR = window.RyzaTouchReactions
        if (TR) {
          const r = TR.resolve(hit.part, hit.side, anims.map((x) => x.name))
          if (r) {
            reactWhy = r.why || r.kind
            if (r.kind === 'anim') {
              reactName = r.name
            } else if (r.kind === 'neutral') {
              reactName = r.name
            }
          }
        }
      } catch (e2) { console.warn('[pet-ov] 触摸反馈裁决失败:', e2 && e2.message) }
      const eventId = 'tp' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7)
      if (petHosted) {
        try {
          window.aura.petTap && window.aura.petTap({
            eventId, part: hit.part, side: hit.side, type: 'tap',
            ts: Date.now(), poseGen: spineLoadGen, label: hit.label,
            source: hit.source, uncertain: hit.kind === 'bb',
            react: { name: reactName, why: reactWhy }
          })
        } catch { }
      }
      const touchMotion = playTouchMotion(hit.part, hit.side)
      const lk = legacyKeyOf(hit.part, hit.side)
      speakTouch(hit.part, lk, touchMotion)
    } catch (e) { console.warn('[pet-ov] 触摸反应失败:', e.message) }
  }
    spineLoadGen++ // 骨架重载 = 新代次（在途触摸事件的 poseGen 立刻过期）
  // Apply pending posture only after the camera has locked to the official bounds.
  if (pendingSkelMode && pendingSkelMode !== spineSkelMode) applySpineSkelMode(pendingSkelMode)
  if (walkState.on && spineAnimCtx?.video) spineAnimCtx.video.walk({ on: true, dir: walkState.dir, videoMotion: walkState.videoMotion })
  // 用 setInterval 驱动（rAF 已实测满帧率，但 40ms invalidate 兜底保留）。
  // dt 用真实间隔（0.3.26 前硬编码 1/60 而 interval 是 33ms，动画只有半速）
  if (!spineRafStarted) {
    spineRafStarted = true
    let errCount = 0
    let frames = 0
    let lastT = performance.now()
    // 忙/闲两档帧率（Coopanion RESTING_FPS 模式）：忙 = 设置里的帧率（默认 30），静止减半；
    // 窗口 hidden（非宿主屏的 overlay）时整帧跳过——看不见的模型不值得烧 GPU
    // The approved motion atlas is authored at 24 FPS. During that motion,
    // running the overlay at a 60/120 FPS preference only repeats the same
    // decoded frame while competing with atlas uploads. Cap the video path at
    // 24–30 FPS; ordinary Spine animation keeps the user's configured rate.
    const videoMs = () => {
      const configured = Number(petFps) || 30
      const fps = Math.max(24, Math.min(30, configured))
      return Math.max(33, Math.round(1000 / fps))
    }
    const busyMs = () => {
      if (spineAnimCtx?.video?.owns()) return videoMs()
      return Math.max(7, Math.round(1000 / (Number(petFps) || 30)))
    }
    const restMs = () => Math.max(16, Math.round(busyMs() * 2))
    let spineTimer = null
    // 首拍就按当前忙闲状态取间隔（之前这里残留了 SPINE_BUSY_MS 这个不存在的常量，
    // 一进渲染循环就 ReferenceError，整个角色画不出来）
    let spineMs = petBusy() ? busyMs() : restMs()
    const runSpine = () => {
      if (document.hidden) { lastT = performance.now(); return }
      window.__ryzaSteps = (window.__ryzaSteps || 0) + 1 // 渲染循环实测帧率探针（obs diag 用）
      if (spineRuntime && spineRuntime.render) {
        try {
          const now = performance.now()
          const dt = Math.min(0.1, (now - lastT) / 1000)
          lastT = now
          spineRuntime.step(dt)
          errCount = 0 // 本帧正常 → 连续异常计数清零
          // 心跳：只在诊断模式开（读画布像素 + 落盘很贵）
          if (TRACE() && ++frames % 60 === 0 && spineRuntime.heartbeat) {
            console.warn('[pet-ov] 心跳#' + frames, spineRuntime.heartbeat())
            // 取证：canvas 位图 dump（desktopCapturer 拍不到透明窗口，弃用 petSnapshot）
            if (frames === 60 || frames === 420) {
              try { if (spineRuntime) spineRuntime.dump = true } catch {}
            }
          }
        } catch (e) {
          if (++errCount <= 3) console.warn('[pet-ov] step 异常:', e.message)
          // 连续 5 帧异常（如「Couldn't create shader」）≈ 上下文已废但 lost 事件没来 → 自愈重建
          // （每 5 帧再触发一次没关系，rebuildSpineFromState 自带 30s 冷却）
          if (errCount % 5 === 0) rebuildSpineFromState('step连续异常: ' + (e && e.message))
        }
      }
      // 闲时降帧：本帧画完后改间隔，下一拍生效
      const want = petBusy() ? busyMs() : restMs()
      if (want !== spineMs) {
        spineMs = want
        clearInterval(spineTimer)
        spineTimer = setInterval(runSpine, want)
      }
    }
    spineTimer = setInterval(runSpine, spineMs)
  }
  return true
  })()
  spineLoading = { sig, gen: videoLoadGeneration, promise: loadPromise }
  try {
    return await loadPromise
  } finally {
    if (spineLoading && spineLoading.gen === videoLoadGeneration) spineLoading = null
  }
}

/* ---------------- 3D（VRM 0.x / 1.0 / 普通 GLB） ----------------
 * 具体渲染在 shared/vrm-stage.js：取景按包围盒、自带动画播放、眨眼、说话口型。
 * 伙伴这边额外要 preserveDrawingBuffer —— 热区用低分辨率 alpha 掩码收紧，
 * 没有它 drawImage(WebGL canvas) 在下一帧读到的是空画面 → 掩码失效退回矩形。 */
async function showVrm (v) {
  const url = await assetUrl(v.vrm)
  if (vrmRuntime && vrmRuntime.sig === url && vrmRuntime.alive) return
  disposeVrm()
  currentSig = url
  if (!window.AuraVrm) {
    console.error('[pet-ov] vrm-stage 未加载')
    $('petFallback').hidden = false
    return
  }
  const stage = window.AuraVrm.create({
    canvas: $('petVrmCanvas'),
    libs: window.AuraLibs,
    url,
    sig: url,
    // 0.18.0 第一批：跟随设置里的帧率（默认 30），静止时减半
    fps: Math.max(10, Number(petFps) || 30),
    restFps: Math.max(10, Math.round((Number(petFps) || 30) / 2)),
    isBusy: petBusy,
    preserveDrawingBuffer: true,
    // 0.33.0 自主动作上报：长待机小彩蛋是她自己做的，宿主屏转 pet:self-report
    // （每块屏都有 overlay，不按 petHosted 过滤会重复上报）
    onSelfAct: (kind) => {
      if (!petHosted) return
      try { window.aura.petSelfAct && window.aura.petSelfAct(kind) } catch { }
    },
    // 0.45.54 舞台诊断（站立窗口/待机动作名/手势）→ main.log 的 [renderer] pet-walk:
    // 只由宿主屏上报，避免两块屏各写一份
    onDiag: (msg) => { if (petHosted) petDiag(msg) }
  })
  vrmRuntime = stage
  try {
    await stage.ready
  } catch (err) {
    if (vrmRuntime === stage) disposeVrm()
    throw err
  }
  // 走动途中换模型：新舞台要把当前走动状态接上，否则会站着被平移
  if (walkState.on && typeof stage.setWalk === 'function') stage.setWalk(true, walkState.dir)
  // 0.45.44 走路接真 MMD 动作：motions/walk.vrma（动作词映射里的 walk 同一个文件）
  // 预载进走路通道；加载失败自动留在程序化摆腿，不影响别的
  wireWalkMotion()
  // 0.45.52 待机池 VRMA 预载（模型就绪路径）
  wireIdleVrmas()
}

/** 0.45.45 诊断：渲染层日志到不了 main.log，走路 VRMA 链路用 reportError 上报
 *  （主进程落到 [renderer] pet-walk: ... ，真机排查就有着落了） */
function petDiag (msg) {
  try { window.aura.reportError && window.aura.reportError('pet-walk', String(msg).slice(0, 300)) } catch { }
}
/** 同 petDiag 但按 key 节流（60s 内同一原因只报一次，防刷屏） */
const petDiagLast = {}
function petDiagOnce (key, msg) {
  const now = Date.now()
  if (petDiagLast[key] && now - petDiagLast[key] < 60000) return
  petDiagLast[key] = now
  petDiag('[' + key + '] ' + msg)
}

/** 0.45.52 待机池：motions/ 里的 VRMA 待机（待机* / idle* / 看手机 / 思考 / 张望）
 *  预载进 vrm-stage 轮换池，fidget 插播时随机挑一条播（真动捕质感的待机变化）。
 *  幂等：按文件名集合签名去重，模型/接口未就绪时不标记，下次再试。 */
let idleVrmasWired = ''
let idleVrmasFailed = false
function wireIdleVrmas () {
  try {
    if (!vrmRuntime) return
    if (typeof vrmRuntime.registerIdleVrma !== 'function') {
      petDiagOnce('no-idle-api', '待机池跳过：stage 上没有 registerIdleVrma API（vrm-stage 是旧版）')
      return
    }
    const names = Object.keys(vrmaActMap || {})
      .filter((k) => /^(待机|idle)/.test(k) || ['看手机', '思考', '张望', '张望B', '鼓掌'].indexOf(k) !== -1)
    const sig = names.slice().sort().join(',')
    // 0.45.53：有失败就允许重试（首波常撞上「模型未就绪」，0.45.52 靠第二个挂点
    // 才恢复纯属运气）。registerIdleVrma 按 URL 幂等，重试只补失败的，代价低。
    if (!names.length || (idleVrmasWired === sig && !idleVrmasFailed)) return
    idleVrmasWired = sig
    idleVrmasFailed = false
    petDiag('待机池预载(' + names.length + '): ' + names.join('/'))
    let loaded = 0
    for (const n of names) {
      assetUrl(vrmaActMap[n]).then((u) => {
        if (!u) { idleVrmasFailed = true; return }
        return vrmRuntime.registerIdleVrma(u).then((ok) => {
          if (!ok) { idleVrmasFailed = true; petDiag('待机池 ' + n + ' 预载失败（vrm-stage 端加载错误）') }
          else if (++loaded === names.length) petDiag('待机池就绪 ' + loaded + '/' + names.length)
          if (idleVrmasFailed) setTimeout(() => { try { wireIdleVrmas() } catch { } }, 5000)
        })
      }).catch((e) => { idleVrmasFailed = true; petDiag('待机池 ' + n + ' 预载失败: ' + (e && e.message)) })
    }
  } catch (e) { petDiag('wireIdleVrmas 异常: ' + (e && e.message)) }
}

/** 0.45.44 把 motions/walk.vrma 预载进 vrm-stage 的走路通道（幂等，config 与模型谁后就绪谁触发） */
let walkMotionWired = ''
function wireWalkMotion () {
  try {
    if (!vrmRuntime) {
      petDiagOnce('no-stage', '预载跳过：stage 未就绪（模型还没加载完）')
      return
    }
    if (typeof vrmRuntime.setWalkMotion !== 'function') {
      petDiagOnce('no-api', '预载跳过：stage 上没有 setWalkMotion API（vrm-stage 是旧版）')
      return
    }
    const f = vrmaActMap && vrmaActMap.walk
    if (!f) {
      petDiagOnce('no-map', '预载跳过：vrmaActMap.walk 缺失（词数 ' + Object.keys(vrmaActMap || {}).length + '）')
      return
    }
    if (walkMotionWired === f) return
    walkMotionWired = f
    petDiag('walk.vrma 预载开始')
    assetUrl(f).then((u) => {
      if (!u) { petDiag('walk.vrma assetUrl 为空（文件不存在？）: ' + f); walkMotionWired = ''; return }
      return vrmRuntime.setWalkMotion(u).then((ok) => {
        petDiag('walk.vrma 预载' + (ok ? '成功' : '失败（详见 vrm-stage 日志）'))
        if (!ok) walkMotionWired = ''
      })
    })
      .catch((e) => { petDiag('walk VRMA 预载失败: ' + (e && e.message)); walkMotionWired = '' })
  } catch (e) { petDiag('wireWalkMotion 异常: ' + (e && e.message)) }
}

/* ---------------- 0.75.8 家具：3D 渲染（莱莎2 提取资产） + 落位 + 打盹演出 ----------------
 * 素材事实：骨架 atlas 里没有任何家具贴图；AI 生成贴图因画风不符被主人否掉（已删）。
 * v2 资产 = 本体游戏文件提取的 glTF（assets/furn3d/，与角色同源美术），
 * 渲染在 furniture3d.js（three.js 正交相机，一帧即停）。3D 加载失败会上报主进程降级，
 * 家具整体隐藏——不做画风不符的 SVG 兜底（0.75.0~0.75.7 的教训）。 */
let furnData = null // 最近一次 pet:furniture 数据（resize 重算用）
let furnSig = '' // 上次已渲染的数据签名（广播重发去重——每次重建 canvas+WebGL 上下文会耗尽上下文）

function renderFurniture (d) {
  if (d) furnData = d
  const box = document.getElementById('petFurniture')
  if (!box) return
  // 0.98.53-rc.27-b39：bounded 模式由主进程独立静态有界家具小窗渲染，角色小窗内不再画家具。
  if (window.__overlayBounded) {
    furnSig = ''
    if (!box.hidden) { box.hidden = true; box.innerHTML = '' }
    return
  }
  const data = d || furnData
  const sig = data ? JSON.stringify(data) : ''
  // 诊断：家具广播是否到达、items 几件（14:12 真机出现「零日志静默」，取证用）
  console.warn('[furn3d] renderFurniture items=' + (data && Array.isArray(data.items) ? data.items.length : 'null') +
    ' displayId=' + (data && data.displayId) + ' mount=' + (typeof window.furn3dMount))
  if (!data || !Array.isArray(data.items) || !data.items.length) {
    furnSig = ''
    if (box.hidden) return
    box.hidden = true
    box.innerHTML = ''
    return
  }
  /* 0.75.8 去重：boot 后广播会连发数拍（自愈重发+屏就绪），内容没变就别重建——
   * 每次重建都是新 canvas+新 WebGLRenderer，反复触发会耗尽 WebGL 上下文（旧画布
   * 被浏览器逐出=家具凭空消失）。resize 时 window.screenX 变了签名照变，不受影响。 */
  if (sig === furnSig && !box.hidden) return
  furnSig = sig
  const wx = window.screenX
  const wy = window.screenY
  box.innerHTML = data.items.map((it) => {
    const kind = it.kind || 'sofa'
    const left = Math.round(it.x - wx)
    const top = Math.round(it.y - wy)
    const w = Math.round(it.w)
    const h = Math.round(it.h)
    return '<div class="furn" data-kind="' + kind + '" style="left:' + left + 'px;top:' + top + 'px;width:' + w + 'px;height:' + h + 'px"></div>'
  }).join('')
  box.hidden = false
  // 逐件挂 3D（异步；成功/失败都上报主进程，失败触发降级）
  for (const el of box.querySelectorAll('.furn')) {
    const kind = el.getAttribute('data-kind')
    if (kind && window.furn3dMount) { try { window.furn3dMount(el, kind) } catch (e) { console.warn('[furn3d] mount 异常', e) } }
  }
}

/* 打盹演出：低头驱动（官方 tease_h_1）开场一次，闭眼贴片（官方 facial_eye_002_active）
 * 每 6s 补一次——贴片是 0 时长 attachment 切换，动画轨清掉就回 setup 睁眼，
 * 循环补丁是让它整段打盹期间都闭着眼的最低成本办法（0.71 轮打盹同款官方件）。
 * 0.91.0（B2 消抖）：闭眼补贴不再借 playSemanticAction——那里会挂 6s faceTimer，
 * 与补贴循环同周期同拍（清轨开眼 vs 贴片闭眼抢轨 5），睡脸每 6s 闪一下。
 * 打盹期间轨 5 由 napShow 直管：补贴时清掉 faceTimer、不安排自动掀开；
 * 起身 setNapShow(false) 主动清轨（不依赖骨架重载兜底）。 */
const napShow = { on: false, timer: null }
function napCloseEyes () {
  try {
    if (!napShow.on || !spineAnimCtx || !spineAnimCtx.state) return
    if (!spineAnimByName('facial_eye_002_active')) return
    clearTimeout(spineAnimCtx.faceTimer)
    spineAnimCtx.faceTimer = null          // 闭眼期间谁也无权自动掀开（与眨眼闸门同优先级）
    spineAnimCtx.state.setAnimation(5, 'facial_eye_002_active', true)
  } catch {}
}
function setNapShow (on) {
  const next = !!on
  if (napShow.on === next) return
  napShow.on = next
  clearInterval(napShow.timer)
  napShow.timer = null
  if (!next) {
    // 起身：主动把轨 5 清回睁眼（多数情况骨架会随 pet:pose 换掉，这里兜不换骨架的路径）
    try {
      if (spineAnimCtx && spineAnimCtx.state) {
        clearTimeout(spineAnimCtx.faceTimer)
        spineAnimCtx.faceTimer = null
        spineAnimCtx.state.setEmptyAnimation(5, 0.25)
      }
    } catch { }
    return // 起身广播（pose stand）会把骨架切回站姿，闭眼贴片自然失效
  }
  try { playSemanticAction('action:drv:tease_h_1') } catch {}
  napCloseEyes()
  napShow.timer = setInterval(napCloseEyes, 6000)
}

/* ---------------- 悬停聊天（气泡回复）+ 语音捕捉 ---------------- */
function setupChat () {
  const stage = $('petStage')
  const panel = $('petChat')
  const bubble = $('petBubble')
  const input = $('petChatInput')
  const mic = $('petMic')
  const micDefaultTitle = mic?.title || ''
  const sendBtn = $('petSendBtn')
  if (!panel || !input || !stage) return
  let hideTimer = null
  let bubbleTimer = null

  /* ---- 悬停面板只做一件事：输入。回复一律走角色头顶的气泡 ----
   * 之前这里塞了一份"缩小版聊天框"（历史记录列表），与完整聊天界面重复且互相打架；
   * 聊天记录统一在主窗口里看，桌面上只保留一句话的气泡。 */
  // 旧的 petChatOpen 按钮已改名 petManageBtn（下方 setupChat 里绑定），这里不再重复。
  // 面板定位：贴角色正下方（水平居中），超出屏幕则夹回；下方放不下翻到角色上方
  // 赋值到模块级 positionChat（v0.3.1）：setupDrag 拖动跟随也要调用
  positionChat = function positionChat () {
    if (panel.hidden) return
    const r = stage.getBoundingClientRect()
    const pw = panel.offsetWidth || 300
    const ph = panel.offsetHeight || 120
    let x = r.left + r.width / 2 - pw / 2
    x = Math.max(8, Math.min(window.innerWidth - pw - 8, x))
    let y = r.bottom + 8
    if (y + ph > window.innerHeight - 8) y = Math.max(8, r.top - ph - 8)
    panel.style.left = Math.round(x) + 'px'
    panel.style.top = Math.round(y) + 'px'
  }
  // 气泡定位：贴角色头顶（水平居中），强制夹屏；放不下时移到角色下方
  positionBubble = function positionBubble () {
    if (bubble.hidden) return
    const r = stage.getBoundingClientRect()
    const bw = bubble.offsetWidth || 260
    const bh = bubble.offsetHeight || 60
    let x = r.left + r.width / 2 - bw / 2
    x = Math.max(8, Math.min(window.innerWidth - bw - 8, x))
    let y = r.top - bh - 10
    if (y < 8) y = Math.min(window.innerHeight - bh - 8, r.bottom + 10)
    bubble.style.left = Math.round(x) + 'px'
    bubble.style.top = Math.round(y) + 'px'
  }
  // 气泡显示/更新（流式期间不淡出），完成后停留默认 8 秒淡出（有语音时由 bubbleHoldVoice 接管）
  const BUBBLE_KEEP = 8000
  let bubbleSeq = 0
  let voiceBubbleOwner = 0
  /* 走动礼让：气泡在显示 / 悬停面板打开时暂停自主走动（说明话说到一半不该走开） */
  let holdBubble = false
  let holdPanel = false
  let holdAsk = false // S3：提问气泡打开时同样暂停自主走动（人还没回答，不该走开）
  let holdSent = null
  let lastBubbleText = ''
  function syncRoamHold () {
    const on = holdBubble || holdPanel || holdAsk
    if (on === holdSent) return
    holdSent = on
    try { window.aura.petRoamHold(on) } catch {}
  }
  function bubbleShow (text) {
    if (!petHosted) return // 角色不在这块屏 → 不画气泡（气泡只跟角色走）
    bubbleSeq++ // 新一轮气泡 → 之前挂着等语音的定时逻辑作废
    clearTimeout(bubbleTimer)
    bubble.classList.remove('fading')
    bubble.hidden = false
    // 0.52.2 ⟦act:…⟧ 内联动作标记只演不显示（气泡里出现标记字符非常出戏）；
    // 0.98.53-rc.27-b39：流式/终态气泡统一走过 replyDelivery.visible（裸标签/【舞台描写】不闪现）。
    let shown = String(text == null ? '' : text).replace(/⟦act:[^⟧]*⟧/g, '')
    try { if (window.replyDelivery && typeof window.replyDelivery.visible === 'function') shown = window.replyDelivery.visible(shown) } catch {}
    shown = shown.replace(/[ \t]{2,}/g, ' ')
    const nextText = shown
    // 0.18.0 第一批说话声：流式增量按「新增字数」打音节（替换整句时不补，避免刷屏）
    if (nextText.startsWith(lastBubbleText)) {
      const delta = nextText.length - lastBubbleText.length
      if (delta > 0) speechBlips(Math.min(delta, 3))
    }
    if (nextText.length < lastBubbleText.length || !nextText.startsWith(lastBubbleText)) {
      speechBlips(Math.min(2, nextText.length)) // 新一句：给两个起音
    }
    lastBubbleText = nextText
    bubble.textContent = nextText
    holdBubble = true
    syncRoamHold()
    // 长回复被 max-height 截断时，始终显示最新内容
    bubble.scrollTop = bubble.scrollHeight
    requestAnimationFrame(positionBubble)
  }
  function bubbleKeep (ms = BUBBLE_KEEP) {
    clearTimeout(bubbleTimer)
    bubbleTimer = setTimeout(() => {
      bubble.classList.add('fading')
      bubbleTimer = setTimeout(() => {
        bubble.hidden = true
        bubble.classList.remove('fading')
        holdBubble = false
        syncRoamHold()
      }, 400)
    }, ms)
  }
  /**
   * Speech captions are revealed by real onplaying, one segment at a time.
   * The chat window keeps the complete response independently.
   */
  async function bubbleHoldVoice (content, opts) {
    let my = ++bubbleSeq
    voiceBubbleOwner = 0
    let revealed = false
    let actionRunByBubble = !!opts?.inlineActsHandled
    const runBubbleActs = () => {
      if (actionRunByBubble) return
      const lineActs = extractReplyActs(content)
      if (!lineActs.length) return
      actionRunByBubble = true
      try { playActions(lineActs, { priority: 'say', source: 'inline-fallback' }) } catch {}
    }
    const showCaption = text => {
      if (my !== bubbleSeq || !petHosted || (opts?.isCurrentSpeechPlan && !opts.isCurrentSpeechPlan())) return
      // Once a caption was shown, a later translation must not resurrect a
      // bubble the user/new turn has already hidden.  The pre-playback path
      // still starts hidden with revealed=false and is therefore allowed.
      if (revealed && bubble.hidden) return false
      const caption = opts?.captionText ? opts.captionText(text) : text
      const sameCaption = revealed && !bubble.hidden && String(bubble.textContent || '') === String(caption)
      if (!sameCaption) bubbleShow(caption)
      revealed = true
      runBubbleActs()
      my = bubbleSeq
      voiceBubbleOwner = my
      if (!sameCaption) opts?.onDisplayed?.(caption)
      return true
    }
    opts?.onCaptionControl?.(text => {
      if (my !== bubbleSeq || !petHosted || (opts?.isCurrentSpeechPlan && !opts.isCurrentSpeechPlan())) return false
      return showCaption(text) === true
    })
    clearTimeout(bubbleTimer)
    if (readReply && !isQuiet() && content) {
      voiceBubbleOwner = my
      // A previous reply must not remain visible while the new one is preparing.
      bubble.hidden = true
      holdBubble = false
      syncRoamHold()
      try { await speakReplyText(content, { ...opts, onCaption: showCaption }) } catch {} finally {
        if (voiceBubbleOwner === my) voiceBubbleOwner = 0
      }
    } else if(content) {
      bubbleShow(opts?.display || content)
      revealed = true
      runBubbleActs()
      my = bubbleSeq
      opts?.onDisplayed?.(opts?.display || content)
      reportPetDelivery(Number(opts && opts.seq)||0,'failed','voice-off')
    }
    if (my !== bubbleSeq) return // 期间用户又发了新一轮 → 让新一轮接管气泡
    // Keep direct answers readable when speech fails entirely. An autonomous
    // candidate has a delivery seq and stays pending instead of being consumed by a failed prefetch.
    if (!revealed && content && !Number(opts?.seq) && !opts?.noTextFallback) { bubbleShow(opts?.display || content); opts?.onDisplayed?.(opts?.display || content) }
    bubbleKeep(1800) // 语音结束（或没有语音）后留 1.8s 收尾
  }

  const show = () => {
    if (!petInputBubble) return // 设置里关掉悬停输入条
    clearTimeout(hideTimer)
    panel.hidden = false
    // 悬停/输入中 → 暂停自主走动
    holdPanel = true
    syncRoamHold()
    // 面板贴角色正下方，强制夹在屏内（角色拖到边缘时也不会跑出屏幕）
    requestAnimationFrame(positionChat)
    // v0.4.7 闪红修复：这里绝不能 petChatFocus(true)！后台进程自动 focus() 会被
    // Windows 拒绝 → 任务栏按钮闪橙红（每次悬停角色都触发 = 「一直弹红」）。
    // 改为用户点击输入框时再放开键盘焦点（用户手势触发的前台切换会被放行）
  }
  // 初始窗口不可激活，首次点击可能没有 DOM 焦点。只补偿仍有效的那次用户操作。
  let focusSeq = 0
  let chatFocusWanted = false
  const cancelFocus = () => { focusSeq++ }
  const releaseFocusLease = () => {
    if (!chatFocusWanted) return
    chatFocusWanted = false
    cancelFocus()
    try { Promise.resolve(window.aura.petChatFocus(false)).catch(() => {}) } catch {}
  }
  const onDocumentPointerDown = (e) => {
    cancelFocus()
    // The first-pointer lease only protects movement to the newly opened chat.
    // Any pointer press outside the panel gives that click back to the desktop
    // from the next event onward instead of keeping the full overlay opaque.
    const insidePanel = typeof panel.contains === 'function'
      ? panel.contains(e.target)
      : (e.target === panel || e.target === input)
    let insideAsk = false
    try {
      const ask = document.getElementById('petAsk')
      insideAsk = !!ask && !ask.hidden && (typeof ask.contains === 'function' ? ask.contains(e.target) : e.target === ask)
    } catch {}
    if (chatFocusWanted && !insidePanel && !insideAsk) releaseFocusLease()
  }
  document.addEventListener('pointerdown', onDocumentPointerDown, true)
  window.addEventListener('blur', () => { if (chatFocusWanted) releaseFocusLease() })
  const focusInput = async (select = false, firstPointerLease = false) => {
    if (panel.hidden || !petHosted || petSuspendHidden) return
    const seq = ++focusSeq
    const owner = postureCharacter
    chatFocusWanted = true
    try {
      const accepted = await window.aura.petChatFocus(true, firstPointerLease)
      if (accepted === false) {
        if (seq === focusSeq) chatFocusWanted = false
        return
      }
      if (seq !== focusSeq || owner !== postureCharacter || !petHosted || petSuspendHidden ||
          panel.hidden || stage.hidden || !input.isConnected || document.hidden) {
        if (seq === focusSeq) releaseFocusLease()
        return
      }
      input.focus()
      if (select) input.select()
    } catch { if (seq === focusSeq) releaseFocusLease() }
  }
  input.addEventListener('pointerdown', e => { if (e.button === 0) return focusInput(false, false) })
  hideInputPanel = () => {
    cancelFocus()
    clearTimeout(hideTimer)
    if (chatFocusWanted) releaseFocusLease()
    if (panel.hidden && !holdPanel) return
    panel.hidden = true
    holdPanel = false
    syncRoamHold()
    if (document.activeElement === input) input.blur()
  }
  hostHooks.push(() => { if (!petHosted) hideInputPanel() })
  const maybeHide = e => {
    clearTimeout(hideTimer)
    // 仅跨越面板和角色之间的窄缝时续留，离开桥面仍由主进程 onHotLost 收起。
    if (e && typeof hitPetChatBridge === 'function' && hitPetChatBridge(e.clientX, e.clientY)) return
    cancelFocus()
    hideTimer = setTimeout(() => {
      if (document.activeElement !== input && !mic.classList.contains('on')) hideInputPanel()
    }, 1800)
  }
  stage.addEventListener('pointerenter', show)
  stage.addEventListener('pointerleave', maybeHide)
  panel.addEventListener('pointerenter', show)
  panel.addEventListener('pointerleave', maybeHide)
  // 0.45.29 光标离开热区（主进程 poll 翻回穿透）：穿透窗口收不到 pointerleave，
  // 输入条会永远挂着（用户报的「不悬停也一直存在」）——靠这条通知收起
  if (window.aura.onHotLost) window.aura.onHotLost(() => { maybeHide() })

  // ⚙ = 打开 Partner.execute(me); 主界面（完整聊天 + 角色/形象/语音都在同一个窗口里）
  const manageBtn = $('petManageBtn')
  if (manageBtn) manageBtn.addEventListener('click', () => { hideInputPanel(); try { window.aura.openAssistant() } catch {} })

  let chatSendSeq = 0
  const send = async () => {
    const t = input.value.trim()
    if (!t || generating) return
    input.value = ''
    input.style.height = 'auto'
    generating = true
    const mySend = ++chatSendSeq
    // 发送新消息即打断正在播的语音（对齐参考 _cancelSpeechPlayback）
    cancelSpeechPlayback()
    // 0.49.0 等待期什么都不显示（主人拍板：气泡只留她说话的）——她开口才出现气泡
    try {
      const res = await window.aura.petChatSend(t)
      if (res && res.ok === false && mySend === chatSendSeq) {
        generating = false
        if (!res.stale && (res.error || res.message)) {
          statusSet('work', String(res.error || res.message).slice(0, 40))
          setTimeout(() => { if (!generating && mySend === chatSendSeq) statusClear() }, 2400)
        }
      }
    } catch (e) {
      if (mySend === chatSendSeq) {
        generating = false
        statusSet('work', String((e && e.message) || '发送失败').slice(0, 40))
        setTimeout(() => { if (!generating && mySend === chatSendSeq) statusClear() }, 2400)
      }
    }
  }
  sendBtn.addEventListener('click', send)
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send() } })
  input.addEventListener('input', function () { this.style.height = 'auto'; this.style.height = Math.min(72, this.scrollHeight) + 'px' })

  /* ---- 助手核心联动：对话统一由 assistant:* 回流到头顶气泡 ---- */
  if (window.aura.onAssistantDelta) {
    function reportQuestion (ticket, phase, text) {
      if (!ticket || typeof window.aura.replyDelivery !== 'function' || !petHosted) return
      if (phase === 'playback-started') { Promise.resolve(window.aura.replyDelivery({ ...ticket, phase, unitText: text })).catch(() => {}); return }
      const owner = asstScope
      requestAnimationFrame(() => {
        if (owner !== asstScope || !petHosted || document.visibilityState !== 'visible' || !bubble.isConnected || bubble.hidden || String(bubble.textContent || '') !== String(text)) return
        const rect = bubble.getBoundingClientRect()
        if (rect.width > 0 && rect.height > 0) Promise.resolve(window.aura.replyDelivery({ ...ticket, phase: 'displayed' })).catch(() => {})
      })
    }
    let asstSeq = null
    let asstBuf = ''
    let asstScope = null
    let asstDoneTurnId = ''
    const SLOW_CAPTION_MS = 4500
    let thinkTimer = null
    let lastThinkAt = 0
    const clearThinkTimer = () => {
      if (thinkTimer && typeof clearTimeout === 'function') clearTimeout(thinkTimer)
      thinkTimer = null
    }
    const stopThinkingPose = owner => {
      const active = owner || asstScope
      if (!active || !active.thinkingPose) return
      if (typeof wishDriveStop === 'function') wishDriveStop(active)
      active.thinkingPose = false
      if (typeof resetGaze === 'function') resetGaze()
    }
    const canThink = () => petHosted && !isQuiet() &&
      (typeof napShow === 'undefined' || !napShow.on) &&
      (typeof petPaused === 'undefined' || !petPaused) &&
      (typeof petSuspendHidden === 'undefined' || !petSuspendHidden) &&
      typeof wishDriveStart === 'function' && typeof spineAnimCtx !== 'undefined' &&
      spineAnimCtx && !spineAnimCtx.video?.owns()
    const matchesAssistantScope = event => !!asstScope &&
      event.seq === asstScope.seq && event.roleId === asstScope.roleId &&
      event.workspace === asstScope.workspace && event.generation === asstScope.generation &&
      (!asstScope.turnId || event.turnId === asstScope.turnId) &&
      (!asstDoneTurnId || event.turnId === asstDoneTurnId)
    // One pending caption belongs to the exact active finalized plan; the
    // existing controller remains the authority for speech and cancellation.
    let pendingSpeechSubtitle = null
    const clearSpeechSubtitleTimer = active => {
      if (active && active.slowTimer && typeof clearTimeout === 'function') clearTimeout(active.slowTimer)
      if (active) active.slowTimer = null
    }
    const armSlowCaption = (active, text, ticket) => {
      if (!active || active.started || !active.live || typeof setTimeout !== 'function' || typeof active.refresh !== 'function') return
      if (!active.plan && (!active.turnId || !active.roleId || !active.workspace || !Number.isSafeInteger(active.generation))) return
      clearSpeechSubtitleTimer(active)
      const expected = String(text || '')
      active.slowTimer = setTimeout(() => {
        active.slowTimer = null
        if (!active.live || active.started || !active.isCurrentSpeechPlan() || !expected) return
        statusClear()
        active.refresh(expected)
      }, SLOW_CAPTION_MS)
    }
    const speechPlanController = window.assistantSpeechPlan?.createController({
      enabled: () => petHosted && readReply && !isQuiet(),
      visible: () => petHosted,
      play: (content, isCurrentSpeechPlan, plan) => {
        const active = pendingSpeechSubtitle = { plan, poseOwner: typeof asstScope !== 'undefined' ? asstScope : null, display: '', started: false, live: true, refresh: null, slowTimer: null, isCurrentSpeechPlan }
        return Promise.resolve(bubbleHoldVoice(content, {
          speechPlan: true, singleParagraph: true, noTextFallback: true, isCurrentSpeechPlan,
          captionText: text => active.display || text,
          onCaptionControl: refresh => { active.refresh = refresh },
          onPlayingUnit: text => { if (!active.live || !isCurrentSpeechPlan()) return; active.started = true; if (typeof clearSpeechSubtitleTimer === 'function') clearSpeechSubtitleTimer(active); if (typeof clearThinkTimer === 'function') clearThinkTimer(); if (typeof stopThinkingPose === 'function') stopThinkingPose(active.poseOwner); statusClear(); if (typeof resetGaze === 'function') resetGaze(); reportQuestion(plan?.questionReceipt, 'playback-started', text) },
          onDisplayed: text => { if (String(text) === String(active.display || content)) reportQuestion(plan?.questionReceipt, 'displayed', text) }
        })).finally(() => {
          active.live = false
          if (typeof clearSpeechSubtitleTimer === 'function') clearSpeechSubtitleTimer(active)
          if (typeof stopThinkingPose === 'function') stopThinkingPose(active.poseOwner)
          if (pendingSpeechSubtitle === active && isCurrentSpeechPlan()) statusClear()
        })
      },
      cancel: () => cancelSpeechPlayback(),
      conflict: reason => { console.warn('[assistant-speech]', reason); statusSet('work', '台词已变化，本轮语音已停止') }
    })
    assistantSpeechCancel = () => { speechPlanController?.revoke(); if (pendingSpeechSubtitle) pendingSpeechSubtitle.live = false; if (typeof clearSpeechSubtitleTimer === 'function') clearSpeechSubtitleTimer(pendingSpeechSubtitle); pendingSpeechSubtitle = null; clearThinkTimer(); if (typeof stopThinkingPose === 'function') stopThinkingPose(asstScope); if (typeof resetGaze === 'function') resetGaze(); statusClear() }
    if (window.aura.onAssistantSpeechPlan) window.aura.onAssistantSpeechPlan(plan => speechPlanController?.offer(plan))
    // 0.98.53-rc.27-b39：流式预显前先清洗（!readReply||isQuiet 时不再让裸标签/【舞台指示】闪现）
    const streamVisible = (raw) => {
      try { return window.replyDelivery && typeof window.replyDelivery.visible === 'function' ? window.replyDelivery.visible(raw) : String(raw || '') } catch { return String(raw || '') }
    }
    const bubbleHoldVoiceAsync = bubbleHoldVoice
    window.aura.onAssistantDelta(({ seq, text, reset, turnId, roleId, workspace, generation, canThink: allowThinking }) => {
      if (asstScope?.historyCleared && !reset) return
      if (reset || seq !== asstSeq) {
        generating = true
        if (typeof clearSpeechSubtitleTimer === 'function') clearSpeechSubtitleTimer(pendingSpeechSubtitle)
        pendingSpeechSubtitle = null
        cancelSpeechPlayback()
        asstSeq = seq
        asstScope = { seq, turnId, roleId, workspace, generation, allowThinking }
        asstDoneTurnId = ''
        speechPlanController?.reset({ seq, roleId, workspace, generation })
        asstBuf = String(text || '')
        statusSet('think')
        clearThinkTimer()
        if (allowThinking !== false && asstBuf.trim() !== '<listen>' && typeof setTimeout === 'function' && canThink() && Date.now() - lastThinkAt >= 6000) {
          lastThinkAt = Date.now()
          const owner = asstScope
          thinkTimer = setTimeout(() => {
            thinkTimer = null
            if (asstScope === owner && owner.allowThinking !== false && generating && asstBuf.trim() !== '<listen>' && canThink() && typeof wishDriveStart === 'function') owner.thinkingPose = wishDriveStart('neutral_l_1', owner) === true
          }, 300)
        }
        // 0.49.0 等待期不显示「…」；<listen>（她决定不接话）也不显示
        if (asstBuf.trim() === '<listen>') { bubbleKeep(1); return }
        if (asstBuf && (!readReply || isQuiet())) { const st = streamVisible(asstBuf); if (st) bubbleShow(st); asstScope.bubbleSeq = bubbleSeq }
        return
      }
      asstBuf += String(text || '')
      if (asstBuf.trim() === '<listen>') { clearThinkTimer(); bubbleKeep(1); return } // 0.49.0 她决定不接话
      if (!readReply || isQuiet()) { const st = streamVisible(asstBuf); if (st) bubbleShow(st); asstScope.bubbleSeq = bubbleSeq }
    })
    // 工具调用 → 状态气泡按 kind 显示（不再直接贴工具名）
    window.aura.onAssistantTool(({ name }) => {
      statusSet(TOOL_KIND[name] || 'work', name)
    })
    window.aura.onAssistantDone(({ seq, turnId, roleId, workspace, generation, content, display, external, silent, speechPlan, questionReceipt, historyCleared }) => {
      // A history clear has no turn ID. Retire this chat before the usual scope
      // checks, including sends still waiting for their first delta or triage.
      if (historyCleared) {
        if (typeof petVoiceSendSeq !== 'undefined') petVoiceSendSeq++
        generating = false
        if (pendingSpeechSubtitle || asstScope?.bubbleSeq === bubbleSeq) {
          bubbleSeq++ // no late text fallback from a cancelled voice
          clearTimeout(bubbleTimer)
          bubble.hidden = true
          holdBubble = false
          syncRoamHold()
        }
        // Autonomous speech revokes the chat plan before taking the player.
        if (pendingSpeechSubtitle?.live) cancelSpeechPlayback()
        else assistantSpeechCancel()
        asstScope = { historyCleared: true }
        asstSeq = null
        asstBuf = asstDoneTurnId = ''
        return
      }
      if (typeof asstScope !== 'undefined' && asstScope?.historyCleared) return
      // 主动台词（看屏陪伴/时间观念/闹钟）已经由 pet_say 播过气泡与朗读，
      // 这里再渲染一遍就是同一句话念两次（双声道）——只让聊天窗记账
      if (external) return
      if (seq != null && asstSeq != null && seq !== asstSeq) return
      if (typeof asstScope !== 'undefined' && asstScope && typeof matchesAssistantScope === 'function' && !matchesAssistantScope({ seq, turnId, roleId, workspace, generation })) return
      if (questionReceipt?.turnId && questionReceipt.turnId !== turnId) return
      if (typeof asstDoneTurnId !== 'undefined' && turnId) asstDoneTurnId = turnId
      if (typeof clearThinkTimer === 'function') clearThinkTimer()
      generating = false
      // 0.49.0 她决定不接话（模型回 <listen>）：不显示不朗读，安静地听着
      if (silent) { if (typeof assistantSpeechCancel === 'function') assistantSpeechCancel(); statusClear(); return }
      // 台词（content，日语等）用于朗读；字幕（display，如中文）用于气泡显示
      const line = String(content || '')
      const txt = display || line
      if(!window.replyDelivery.visible(line)){statusSet('work','未收到回复，请重试');return}
      // 0.98.53-rc.27-b39：无论 TTS 开关 / 静音 / 游戏模式 / speechPlan，只要正文带 ⟦act:…⟧
      // 或回复情绪词，都在气泡展示时执行动作与表情（绝不因 !readReply || isQuiet() 早退丢动作）。
      const doneActs = typeof extractReplyActs === 'function' ? extractReplyActs(line) : []
      for (const seg of (typeof splitSpeechScript === 'function' ? splitSpeechScript(line) : [])) {
        for (const a of (seg.acts || [])) { const w = String(a || '').trim(); if (w && !doneActs.includes(w)) doneActs.push(w) }
      }
      if (doneActs.length) { try { playActions(doneActs, { priority: 'say', source: 'assistant-done' }) } catch {} }
      const doneActOpts = { inlineActsHandled: doneActs.length > 0 }
      // 会说话的伙伴：回复朗读 + 气泡跟着语音走（念完才淡出）
      // 0.46.56 朗读只由角色所在屏发起：两块屏都跑这段 = 合成双跑 + 竞速输家抢念系统嗓
      //（真机实锤：10:44/10:46/10:47/10:50 每条回复 fish key 连打两次，一次被 abort）
      const completed = speechPlanController?.finish({ seq, turnId, roleId, workspace, generation, content: line, speechPlan })
      if (completed?.handled) {
        const active = pendingSpeechSubtitle
        if (!active?.live || !active.isCurrentSpeechPlan() || completed?.text) statusClear()
        if (active && (active.live || active.started) && active.isCurrentSpeechPlan() &&
          window.assistantSpeechPlan.samePlan(active.plan, speechPlan) &&
          window.assistantSpeechPlan.sameScope(active.plan, { seq, roleId, workspace, generation }) &&
          active.plan.turnId === turnId && active.plan.content === line) {
          active.display = txt
          if (active.started && active.refresh?.(txt) && !active.live) bubbleKeep(1800)
          else if (active.live && !active.started && typeof armSlowCaption === 'function') armSlowCaption(active, txt, questionReceipt)
        }
        if (completed?.text && petHosted) { bubbleShow(txt); reportQuestion(questionReceipt, 'displayed', txt); bubbleKeep(1800) }
        return
      }
      if (petHosted) {
        if (typeof pendingSpeechSubtitle !== 'undefined' && pendingSpeechSubtitle && !pendingSpeechSubtitle.plan && pendingSpeechSubtitle.turnId === turnId) return
        const active = { seq, turnId, roleId, workspace, generation, poseOwner: typeof asstScope !== 'undefined' ? asstScope : null, display: txt, started: false, live: true, refresh: null, slowTimer: null, isCurrentSpeechPlan: () => active.live && (typeof matchesAssistantScope === 'function' ? matchesAssistantScope(active) : seq === asstSeq) }
        if (typeof pendingSpeechSubtitle !== 'undefined') pendingSpeechSubtitle = active
        const voice = bubbleHoldVoice(line, { ...doneActOpts, display: txt, captionText: text => active.display || text, singleParagraph: true, isCurrentSpeechPlan: active.isCurrentSpeechPlan, onCaptionControl: refresh => { active.refresh = refresh }, onPlayingUnit: text => { if (!active.isCurrentSpeechPlan()) return; active.started = true; if (typeof clearSpeechSubtitleTimer === 'function') clearSpeechSubtitleTimer(active); if (typeof clearThinkTimer === 'function') clearThinkTimer(); if (typeof stopThinkingPose === 'function') stopThinkingPose(active.poseOwner); statusClear(); if (typeof resetGaze === 'function') resetGaze(); reportQuestion(questionReceipt, 'playback-started', text) }, onDisplayed: text => { if (String(text) === String(txt)) reportQuestion(questionReceipt, 'displayed', text) } })
        if (typeof armSlowCaption === 'function') armSlowCaption(active, txt, questionReceipt)
        Promise.resolve(voice).finally(() => { active.live = false; if (typeof clearSpeechSubtitleTimer === 'function') clearSpeechSubtitleTimer(active); if (typeof stopThinkingPose === 'function') stopThinkingPose(active.poseOwner); if (seq === asstSeq) statusClear() })
      } else statusClear()
    })
    window.aura.onAssistantError(({ seq, message }) => {
      if (asstScope?.historyCleared) return
      if (seq != null && asstSeq != null && seq !== asstSeq) return
      cancelSpeechPlayback()
      if (typeof clearSpeechSubtitleTimer === 'function') clearSpeechSubtitleTimer(pendingSpeechSubtitle)
      generating = false
      statusClear()
      if (typeof stopThinkingPose === 'function') stopThinkingPose(typeof asstScope !== 'undefined' ? asstScope : null)
      if (typeof resetGaze === 'function') resetGaze()
      // 0.49.0 错误也从说话气泡退场：状态气泡短显 + 主进程日志已有 [assistant] send 失败留痕
      statusSet('work', '出错了')
      try { window.aura.reportError('voice', 'assistant 出错：' + String(message || '').slice(0, 140), '') } catch { }
    })
  }

  /* ---------------- S3：模型主动提问（pet_ask） ---------------- */
  const askEl = $('petAsk')
  const askQ = $('petAskQ')
  const askOpts = $('petAskOpts')
  const askOwn = $('petAskOwn')
  const askInput = $('petAskInput')
  const askOk = $('petAskOk')
  let askId = null

  positionAsk = function positionAsk () {
    if (!askEl || askEl.hidden) return
    const r = stage.getBoundingClientRect()
    const w = askEl.offsetWidth || 300
    const h = askEl.offsetHeight || 96
    let x = r.left + r.width / 2 - w / 2
    x = Math.max(8, Math.min(window.innerWidth - w - 8, x))
    let y = r.top - h - 10
    if (y < 8) y = Math.min(window.innerHeight - h - 8, r.bottom + 10)
    askEl.style.left = Math.round(x) + 'px'
    askEl.style.top = Math.round(y) + 'px'
  }

  function askClose () {
    if (!askEl) return
    askEl.hidden = true
    askEl.classList.remove('fading')
    askId = null
    if (askInput) askInput.value = ''
    holdAsk = false
    syncRoamHold()
    try { window.aura.petChatFocus(false) } catch {}
  }

  /** 回答提问：回报给主进程（工具调用在那边等着），然后收起气泡 */
  function askReply (text) {
    const id = askId
    const answer = String(text || '').trim()
    if (!id || !answer) return
    askClose()
    try { window.aura.petAskAnswer({ id, answer }) } catch {}
  }

  function askShow (cmd) {
    if (!askEl) return
    askId = cmd.id
    askQ.textContent = cmd.question || ''
    askOpts.replaceChildren()
    for (const opt of (cmd.options || [])) {
      const b = document.createElement('button')
      b.type = 'button'
      b.className = 'petask-opt'
      b.textContent = String(opt)
      b.addEventListener('click', () => askReply(opt))
      askOpts.appendChild(b)
    }
    askOwn.hidden = cmd.allowOwnAnswer === false
    askInput.value = ''
    askEl.hidden = false
    askEl.classList.remove('fading')
    holdAsk = true
    syncRoamHold()
    statusSet('ask')
    // 提问期间不显示回复气泡，避免两层叠在一起
    clearTimeout(bubbleTimer)
    bubble.hidden = true
    holdBubble = false
    requestAnimationFrame(positionAsk)
  }

  if (askOk) askOk.addEventListener('click', () => askReply(askInput && askInput.value))
  if (askInput) {
    askInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); askReply(askInput.value) }
    })
    // 键盘焦点只随用户手势而来（后台 focus 会被 Windows 拒绝 → 任务栏闪红）
    askInput.addEventListener('pointerdown', () => { try { window.aura.petChatFocus(true) } catch {} })
  }

  /* ---------------- S3：模型控制伙伴（pet_say / pet_act / pet_quiet） ---------------- */
  if (window.aura.onPetCmd) {
    window.aura.onPetCmd(async (cmd) => {
      if (!cmd || !cmd.kind) return
      if (!petHosted) return // 只由角色所在的那块屏执行，否则两块屏各说一遍
      switch (cmd.kind) {
        case 'diagnostic-stop': if(Number(cmd.seq)===curSaySeq){cancelSpeechPlayback()} break
        case 'say': {
          cancelSpeechPlayback()
          const commandReadSeq = readSeq
          curSaySeq = Number(cmd.seq) || 0   // 0.46.77 记序号：播完时回传，等播完用
          const messageSeq=curSaySeq
          if(cmd.deliveryKey){petDeliveryKeys.set(messageSeq,cmd.deliveryKey);if(petDeliveryKeys.size>128)petDeliveryKeys.delete(petDeliveryKeys.keys().next().value)}
          // Keep the executable validator in the host. The renderer receives
          // only this seq/key capability and rechecks after asynchronous work.
          const sourceCurrent=cmd.sourceBound?async()=>{
            try{return messageSeq===curSaySeq&&petHosted&&typeof window.aura.petDeliveryCurrent==='function'&&await window.aura.petDeliveryCurrent({seq:messageSeq,deliveryKey:cmd.deliveryKey})===true&&messageSeq===curSaySeq&&petHosted}catch{return false}
          }:undefined
          if(sourceCurrent&&!await sourceCurrent()){reportPetDelivery(messageSeq,'failed','stale-source');break}
          /* 0.86.0（第二轮 B2）：**不要再清零 staleSubSeq**。
             清零之后，上一句的迟到译文（seq 比新句小）就没有任何东西能拦住它，
             正好合上新气泡 —— 这就是「旧字幕盖掉新句」的那条路。
             归属判定改成按消息比对（见 say-sub），阈值只在无 seq 的旧调用方兜底。 */
          if (askId) askClose() // 新说话会顶掉还没回答的提问（与主进程一致）
          if (cmd.lead && cmd.lead.length) await playActions(cmd.lead, { priority: 'say', source: 'say-lead' })
          // 0.98.53-rc.27-b39：speak:false / 静音 / 静音气泡 / dm 下也要 100% 执行 ⟦act:⟧。
          const sayActs = extractReplyActs(cmd.text || '')
          if (sayActs.length) { try { playActions(sayActs, { priority: 'say', source: 'say-inline' }) } catch {} }
          if(messageSeq!==curSaySeq || commandReadSeq!==readSeq || !petHosted){reportPetDelivery(messageSeq,'interrupted','stale');break}
          if(sourceCurrent&&!await sourceCurrent()){reportPetDelivery(messageSeq,'failed','stale-source');break}
          let inlineDone = false
          const runInline = () => {
            if (inlineDone || messageSeq !== curSaySeq) return
            inlineDone = true
            if (cmd.inline?.length) playActions(cmd.inline, { priority: 'say', source: 'say-inline' })
          }
          // dm=true：这句话已经由弹幕层显示（游戏模式），气泡就不再冒出来挡画面
          if (cmd.text && !cmd.dm) {
            const onDisplayed = () => { runInline(); requestAnimationFrame(() => {
              const rect=bubble.getBoundingClientRect()
              if(petHosted && !bubble.hidden && messageSeq===curSaySeq && document.visibilityState==='visible' && rect.width>0 && rect.height>0)reportPetDelivery(messageSeq,'displayed','delivered')
            }) }
            // 0.46.11 cmd.vol：自言自语的嘀咕音量（正常对话没有 vol = 正常音量）
            const volOpts = { vol: cmd.vol, seq:messageSeq, onDisplayed, preparedVoice:cmd.preparedVoice, sourceCurrent }
            if (cmd.speak === false) { bubbleShow(cmd.text);onDisplayed();bubbleKeep(Math.max(2500, Math.min(9000, cmd.text.length * 200))) }
            else if(cmd.diagnosticAudio && readReply) { reportPetDelivery(messageSeq,'speech-requested','delivered');playVoice(cmd.diagnosticAudio,1,cmd.vol,null,{seq:messageSeq,onStart:()=>{bubbleShow(cmd.text);onDisplayed()}}).then(()=>bubbleKeep(1800)) }
            else bubbleHoldVoice(cmd.text, { ...volOpts, inlineActsHandled: sayActs.length > 0 })
          }
          // Game danmaku owns the display, never the voice. It must not swallow
          // an otherwise enabled narration request.
          if(cmd.text && cmd.dm && cmd.speak!==false) {
            if(!readReply)reportPetDelivery(messageSeq,'failed','voice-off')
            else if(cmd.diagnosticAudio){reportPetDelivery(messageSeq,'speech-requested','delivered');playVoice(cmd.diagnosticAudio,1,cmd.vol,null,{seq:messageSeq,onStart:runInline})}
            else speakReplyText(cmd.text,{vol:cmd.vol,seq:messageSeq,onCaption:runInline,preparedVoice:cmd.preparedVoice,sourceCurrent}).catch(()=>reportPetDelivery(messageSeq,'failed','tts-failed'))
          }
          if (!cmd.text || (cmd.dm && cmd.speak === false)) runInline()
          break
        }
        case 'ask': askShow(cmd); break
        // 主动台词的字幕补丁：朗读已经在念原文，这里只把气泡文字换成译文
        case 'say-sub': {
          // Full-message translations cannot replace an individual spoken segment.
          // API batches carry their own id/index-scoped subtitle updates.
          if (speechBatchCaptions) break
          /* 0.86.0（第二轮 B2）：字幕按**所属消息**归属（共享纯函数，与单测同一份判定）。
             带 seq 的必须等于当前气泡的 seq；不带 seq 的旧调用方只在「当前没有明确
             气泡」时接受；气泡已关闭一律不贴。 */
          const subRoute = (window.__ryzaSubtitleRoute || { accept: () => ({ ok: true, why: '' }) })
            .accept({ cmdSeq: cmd.seq, curSaySeq, bubbleHidden: !!bubble.hidden })
          if (!subRoute.ok) {
            console.warn('[pet-ov] 丢掉字幕（' + subRoute.why + '）')
            break
          }
          if (!cmd.text) break
          lastBubbleText = String(cmd.text)
          bubble.textContent = String(cmd.text)
          requestAnimationFrame(positionBubble)
          break
        }
        case 'ask-dismiss': if (!cmd.id || cmd.id === askId) askClose(); break
        case 'act': playActions(cmd.actions, { priority: cmd.priority || 'say', source: cmd.source || 'act' }); break
        // 0.80.0 常态语音分诊：ack 档（说给她听但只需一点反应）——轻轻应一声
        // 与 softAck 同款演出（低频已由主进程分诊控制，这里直接演）
        case 'softack': {
          const ack = Math.random() < 0.5 ? '嗯' : '嗯？'
          bubbleShow(ack)
          bubbleHoldVoice(ack)
          break
        }
        // 0.75.0 家具打盹演出（主进程 visitFurniture/leaveFurnitureRest 发）
        case 'nap': setNapShow(!!cmd.on); break
        // 0.18.0 第二批：全局热键
        //   打字键 → 把悬停输入条叫出来并聚焦（用户按了热键，属于用户手势，允许抢焦点）
        //   说话键 → 等同点一下麦克风按钮（按一下开始听，再按一下结束；Electron 拿不到 keyup）
        case 'open-input': {
          clearTimeout(hideTimer)
          panel.hidden = false
          holdPanel = true
          syncRoamHold()
          requestAnimationFrame(positionChat)
          focusInput(true, true)
          break
        }
        case 'mic-toggle': {
          const pnl = $('petChat')
          if (pnl) { pnl.hidden = false; requestAnimationFrame(positionChat) }
          const m = $('petMic')
          if (m) m.click()
          break
        }
        // 0.18.0 第二批 · 动作清单 / 预览：骨架里的动画名只有渲染层知道，回报给主进程
        case 'anim-list': {
          try {
            const st = await window.aura.petState()
            const charId = st && st.char ? st.char.id : ''
            // 0.45.90 附中文标签：反查动画目录（哪个组用到这条动画）
            const cat = window.SPINE_GROUP_CATALOG || {}
            const zhOf = (name) => {
              if (spineAnimCtx?.video && window.SpineVideoProfile.LABELS[name]) return window.SpineVideoProfile.LABELS[name]
              for (const sk of Object.keys(cat)) {
                for (const g of Object.values(cat[sk])) {
                  if (g.anims && g.anims.includes(name)) return g.zh
                }
              }
              return ''
            }
            const list = spineAnimCtx && spineAnimCtx.anims
              ? spineAnimCtx.anims.map((a) => ({ name: a.name, duration: Number(a.duration || 0), zh: zhOf(a.name) }))
              : []
            if (spineAnimCtx?.video) list.unshift({ name: 'video_restore_official', duration: 0, zh: window.SpineVideoProfile.LABELS.video_restore_official })
            if (window.aura.petAnimReport) window.aura.petAnimReport({ charId, list })
          } catch (e) { console.warn('[pet] anim-list 失败', e && e.message) }
          break
        }
        case 'anim-play': {
          const name = String(cmd.name || '')
          if (!name || !spineAnimCtx || !spineAnimCtx.state) break
          // 0.45.90 统一走分轨播放器（叠加层不再硬塞轨道 0）
          if (!playSpineAction([name])) console.warn('[pet] anim-play 失败', name)
          break
        }
        case 'quiet':
          // 主进程到点会再发一次 on:false；这里只记「安静中」并立刻闭嘴
          quietUntil = cmd.on ? Date.now() + 24 * 3600 * 1000 : 0
          if (cmd.on) { cancelSpeechPlayback(); statusSet('quiet') } else statusClear()
          break
      }
    })
  }

  /* ---- S2 触摸语义：拎起 / 放下 / 甩出去 / 撞到屏边 → 各有一句反应（按类型节流） ---- */
  const touchAt = {}
  if (window.aura.onPetTouch) {
    window.aura.onPetTouch(({ kind, part }) => {
      if (!kind) return
      fx('touch')
      if (petPaused) return // 暂停时只留触感音，不触发台词/动作
      /* 0.24.0 手机远程点摸：桌面角色当场播反应动作（手机流里直接可见）；
         动作不锁 petHosted（角色画在哪块屏哪块屏要动），反应语仍只由宿主屏出声 */
      if (kind === 'tap' && part) {
        const lastTap = touchAt['tap:' + part] || 0
        if (Date.now() - lastTap < 2000) return
        touchAt['tap:' + part] = Date.now()
        const touchMotion = playTouchMotion(part)
        if (petHosted) speakTouch(part, undefined, touchMotion)
        return
      }
      if (!petHosted) return // 拎起/放下/甩出/撞边都是全局广播，非宿主屏不许出声
      // 拖动很频繁：同一类反应 6 秒内只说一次，避免拎来拎去一路碎碎念
      const last = touchAt[kind] || 0
      if (Date.now() - last < 6000) return
      touchAt[kind] = Date.now()
      speakTouch(kind)
    })
  }
  /* ---- S2 走动：主进程按档位自己溜达 ----
   * 0.26.0：形象包交给渲染器做步态（腿交替/前倾/上下颠），舞台不再整体上下浮 */
  if (window.aura.onPetWalk) {
    window.aura.onPetWalk(({ on, dir, speed, videoMotion, completed }) => {
      const s = $('petStage')
      if (s) s.classList.toggle('is-walking', !!on)
      walkState.on = !!on
      walkState.videoMotion = videoMotion || null
      if (dir === 1 || dir === -1) walkState.dir = dir
      if (Number.isFinite(speed) && speed > 0) walkState.speed = speed
      // 0.75.2 转身：spine 形象按行走方向水平镜像。官方 741 动画里没有侧面素材
      //（turn/side 0 命中，模型永远 3/4 正面），「镜像 + 挪动」是最接近
      // 「面朝移动方向」的演出（0.75.6 主形象全程不换装，坐着挪）。
      if (spineAnimCtx?.video) {
        spineAnimCtx.video.walk({ on, dir, videoMotion, completed })
        const spC = document.getElementById('petSpineCanvas')
        if (spC) spC.style.transform = ''
      } else if (walkState.on && (dir === 1 || dir === -1)) {
        const spC = document.getElementById('petSpineCanvas')
        if (spC) spC.style.transform = 'scaleX(' + (dir === -1 ? -1 : 1) + ')'
      } else if (!walkState.on) {
        // 0.75.5 停走立即回正：镜像曾保留到切回主形象之后，主形象被永久镜像（用户报的 bug）
        const spC = document.getElementById('petSpineCanvas')
        if (spC) spC.style.transform = ''
      }
      if (figureLoop && typeof figureLoop.setWalk === 'function') figureLoop.setWalk(!!on, dir, speed)
      // 3D 模型：有走路片段就交叉淡入，没有就用 humanoid 骨骼程序化摆腿（0.27.0）
      if (vrmRuntime && typeof vrmRuntime.setWalk === 'function') {
        if (on) { vrmRuntime.setPose('stand'); actSit = false } // 0.45.35 走路打断 pet_act 持续坐
        vrmRuntime.setWalk(!!on, dir, speed)
        // 0.45.45 诊断：每次起走记一笔步态来源（VRMA 接管了没有，一眼可查）
        if (on) {
          petDiag('起走 dir=' + dir + ' speed=' + (speed || '?') + ' vrma步态=' + (vrmRuntime.walkMotionReady ? '已就绪' : '未就绪(程序化兜底)'))
          // 0.45.47 起走 1.2s 后实测骨骼有没有真的转起来（离线模拟正常但真机帧=绑定点姿）
          setTimeout(() => {
            try {
              if (vrmRuntime && typeof vrmRuntime.walkDebug === 'function') {
                vrmRuntime.walkDebug().then((r) => petDiag('walk-debug ' + JSON.stringify(r))).catch(() => { })
              }
            } catch { }
          }, 1200)
        }
      }
      if (on) fx('move')
    })
  }
  /* 0.29.0 卡片联动：主进程让角色坐下（坐到 AuraDesk 的卡片上）/ 站起来 */
  if (window.aura.onPetPose) {
    window.aura.onPetPose(({ pose, style }) => {
      if (vrmRuntime && typeof vrmRuntime.setPose === 'function') vrmRuntime.setPose(pose, style)
      const wantSit = pose === 'sit'
      actSit = wantSit // 0.45.35 主进程的坐/站广播与 pet_act 持续坐共用一个状态
      // 0.45.90 spine：坐下=整个骨架切坐姿版（含拍手/比耶等富动作），起身切回
      applySpineSkelMode(wantSit ? 'sit' : 'stand')
    })
  }
  /* ---- 0.75.0 家具系统：渲染层只负责「画」----
   * 主进程 pet:furniture 广播 { displayId, displayBounds, items } —— items 是全局坐标
   * 的床+沙发矩形；本窗按 window.screenX/Y 换算落位（与 petLedge 同一套换算），
   * 不在本屏的家具自然落在窗外被裁掉（overflow hidden），不用逐屏判断。
   * 打盹演出走 pet:cmd { kind:'nap' }（低头驱动 + 闭眼贴片循环）。 */
  if (window.aura.onPetFurniture) {
    window.aura.onPetFurniture((d) => { renderFurniture(d) })
    window.addEventListener('resize', () => { renderFurniture(null) }) // 用缓存重算本窗坐标
  }
  window.addEventListener('resize', () => { requestAnimationFrame(() => { positionChat(); positionBubble() }) })

  /* ---- 语音捕捉：开了就持续捕捉（VAD 断句 → 识别 → 直接发送） ----
   * 2.3 收音三模式：always=常驻倾听（原行为）/ toggle=点击开·再点关 / hold=按住说·松手识别
   * 2.4 打断：她正在说话（TTS 播放中）时你开口 → 立刻停她的语音与生成，听你说（半双工兜底） */
  let on = false
  let stream = null
  let analyser = null
  let audioCtx = null
  let vadTimer = null
  let recorder = null
  let chunks = []
  let speaking = false
  let silenceSince = 0
  // 0.48.0 声纹：录音期间同源攒 16k PCM（ScriptProcessor 连续采，与 webm 同一 speaking 括号）
  let vpProcessor = null
  let vpSink = null
  let vpPcm = []
  // 按住说话：press 的时刻（0=没按着）。按住期间不按静音自动发，松手才发一条
  let holdAt = 0
  const KEY = 'auraPetMicOn'
  const KEY_MODE = 'auraPetMicMode'
  const KEY_SEEN = 'auraPetMicSeen' // 0.48.6 一次性迁移标记
  const KEY_SEEN2 = 'auraPetMicSeen2' // 0.48.10 第二次迁移标记（声纹注册中途被误点关）
  const KEY_SEEN3 = 'auraPetMicSeen3' // 0.48.13 第三次迁移标记（最后一次，此后点击有气泡反馈）
  let micMode = localStorage.getItem(KEY_MODE) || 'always'
  let interruptOn = false
  // 0.80.4 碎句聚合：900ms 静音切句对句中自然停顿太急——半句被抢先送进对话（她话说
  // 一半就抢答），带问题的后半句又被切成独立碎片（分诊判 listen → 漏答）。
  // 收到识别文本先不进对话：800ms 观察窗，期间你又开口就取消发送、文本继续攒，
  // 凑成完整一句才交给分诊/对话。真说完了 = 800ms 安静 = 正常发出（体感几乎不变）。
  const pendingVoice = { parts: [], timer: 0 }

  const blobToB64 = (blob) => new Promise((ok, bad) => {
    const r = new FileReader()
    r.onload = () => ok(String(r.result).split(',')[1] || '')
    r.onerror = () => bad(new Error('read 失败'))
    r.readAsDataURL(blob)
  })

  async function flushRecording () {
    const rec = recorder
    recorder = null
    speaking = false
    // 0.48.0 声纹：把这段录音同源的 16k PCM 带给主进程（只算嵌入，不落盘不出网）
    const pcmB64 = vpTakePcm()
    if (!rec || rec.state === 'inactive') return
    await new Promise((ok) => { rec.onstop = ok; rec.stop() })
    const blob = new Blob(chunks, { type: 'audio/webm' })
    chunks = []
    if (blob.size < 2000) return // 太短，视为噪声
    try {
      const b64 = await blobToB64(blob)
      // 0.49.0 气泡只留她说话的（主人拍板）：等待期什么都不显示，识别失败/没听清
      // 全走 reportError 留痕，不再冒「没听清再说一遍」这类系统气泡。
      // 安静本身也是一种回应——真人在旁边听，没听清多半是笑笑就过去了。
      const r = await window.aura.petTranscribe(b64, 'audio/webm', pcmB64, 'pet')
      if (r && r.quiet) {
        // 0.49.2 背景响度闸（主进程判定）：环境噪音连 ASR 都不进——Whisper 对着
        // 噪音会幻觉出「中文字幕组」这种字，她莫名其妙回一句（21:02~03 实锤五连）
        // 0.49.5 陌生声纹闸：很响的视频外放响度过闸，但声纹 sim<0.30 的强 other
        //（崩坏3歌词「我会在你身边」/署名「词曲 李宗盛」23:02~05 实锤）也连 ASR 都不进
        const why = r.gate === 'stranger'
          ? '不是他的声音（声纹 sim=' + Number(r.sim).toFixed(2) + '）——不进对话'
          : '背景响度，不进对话（p90<0.045）'
        try { window.aura.reportError('voice', why, '') } catch { }
        return
      } else if (r && r.ok && r.text) {
        // 0.38.0 识别结果过滤：常开麦会对着静音/空调声断句，出来的「嗯。」「그.」
        // 直接进对话就是她莫名其妙回一句。只拦明显不对的，不猜内容。
        const verdict = window.speechFilter ? window.speechFilter.looksLikeSpeech(r.text) : { ok: true, text: r.text }
        if (!verdict.ok) {
          try { window.aura.reportError('voice', '没过话感过滤（' + (verdict.reason || '?') + '）：' + String(r.text).slice(0, 40), '') } catch { }
          return // 安静，不接话
        }
        // 0.49.0 层 1：纯应声不进对话——真人听人说话，语气词只是「听见了」，不是接话
        if (window.speechFilter && window.speechFilter.isFiller && window.speechFilter.isFiller(verdict.text)) {
          try { console.warn('[voice] 纯应声不接话：' + verdict.text) } catch { }
          softAck() // 偶尔轻轻应一声，让她像真的在听
          return
        }
        // 0.80.4 碎句聚合：不立刻进对话，进 800ms 观察窗（见 pendingVoice 注释）
        pendingVoice.parts.push(verdict.text || r.text)
        if (pendingVoice.timer) clearTimeout(pendingVoice.timer)
        pendingVoice.timer = setTimeout(() => {
          const all = pendingVoice.parts.join('').trim()
          pendingVoice.parts = []
          pendingVoice.timer = 0
          if (!all) return
          generating = true
          // 0.49.0 语音消息带 voice 标记：模型可以自己判断这句话需不需要回应（<listen> 协议）
          sendPetVoice(all)
        }, 800)
      } else if (r && r.ok) {
        // 识别通了但没文字：多半是太轻/太短/纯噪音，留痕不冒泡
        try { window.aura.reportError('voice', '识别通了但没文字（太轻/太短/纯噪音）', '') } catch { }
      } else if (r && r.message && !/未知|empty/i.test(r.message)) {
        try { window.aura.reportError('voice', '语音识别失败：' + r.message, '') } catch { }
      }
    } catch (e) { try { window.aura.reportError('voice', '语音识别异常: ' + e.message, '') } catch { } }
  }

  /* 0.49.0 轻应声：听见了，偶尔轻轻应一声。真人在旁边听人说话不会句句都接，
   * 但一个字也不出又像没在听——低频率（90s 冷却 + 35% 概率）+ 随机延迟，
   * 她正忙着（生成中/说话中）就不插嘴。 */
  let softAckAt = 0
  function softAck () {
    const now = Date.now()
    if (now - softAckAt < 90000) return
    if (Math.random() > 0.35) return
    softAckAt = now
    setTimeout(() => {
      if (generating || (typeof nowPlaying !== 'undefined' && nowPlaying)) return
      bubbleShow('嗯')
      bubbleHoldVoice('嗯')
    }, 400 + Math.random() * 600)
  }

  /* ---- 0.63.0 P1-6 语音 backchannel：她自己的短反应音（sidecar）----
   * 不进 TTS 队列、不进对话状态；片段清单从主进程取（工作区 voice-clips/*.wav），
   * 没有片段 = 永远静默。限流由调用处的 8 秒闸负责。 */
  let voiceClipUrls = null
  let voiceClipAudio = null
  async function playVoiceClip () {
    try {
      if (!window.aura || typeof window.aura.voiceClips !== 'function') return
      if (voiceClipUrls === null) {
        voiceClipUrls = await window.aura.voiceClips().catch(() => []) || []
      }
      if (!voiceClipUrls.length) return
      if (voiceClipAudio) { try { voiceClipAudio.pause() } catch { } }
      const url = voiceClipUrls[Math.floor(Math.random() * voiceClipUrls.length)]
      voiceClipAudio = new Audio(url)
      voiceClipAudio.volume = 0.9
      await voiceClipAudio.play()
    } catch { }
  }

  function startVad () {
    const buf = new Uint8Array(analyser.fftSize)
    let vadZeroRun = 0 // 0.49.4 聋流看门狗
    let vadZeroReported = false
    let listenPoseAt = 0 // 0.63.0 P1-5 听姿态限流
    vadTimer = setInterval(() => {
      analyser.getByteTimeDomainData(buf)
      let sum = 0
      for (let i = 0; i < buf.length; i++) { const v = (buf[i] - 128) / 128; sum += v * v }
      const rms = Math.sqrt(sum / buf.length)
      const now = Date.now()
      // 0.49.4 聋流看门狗：真麦有 8-bit 量化底噪（活着 rms≈0.003+）；audioCtx 被挂起时
      // 恒读 128 → rms 恒 0。连续 ~10 秒全零 = 聋流，尝试恢复并留痕（主进程 main.log
      // 可见——渲染层静默失败的老坑）。恢复成功即归零重来；每轮聋流只报一次。
      if (rms < 0.0005) {
        vadZeroRun++
        if (vadZeroRun >= 84) {
          if (audioCtx && audioCtx.state === 'suspended') {
            try { audioCtx.resume().catch(() => {}) } catch { }
          }
          if (!vadZeroReported) {
            vadZeroReported = true
            try {
              window.aura.reportError('vp-deaf', '语音流全零 ' + Math.round(vadZeroRun * 0.12) + 's（ctx=' +
                (audioCtx ? audioCtx.state : '无') + '），已尝试恢复', '')
            } catch { }
          }
        }
      } else {
        vadZeroRun = 0
        vadZeroReported = false
      }
      hearTick(rms)
      // 2.4 打断：她正在出声、你也开口 → 停她的语音 + 停生成（用户优先）
      if (rms > 0.045 && interruptOn) {
        const sheIsTalking = (typeof nowPlaying !== 'undefined' && nowPlaying) ||
          (window.speechSynthesis && window.speechSynthesis.speaking)
        if (sheIsTalking) {
          cancelSpeechPlayback()
          if (window.aura && window.aura.petChatStop) { try { window.aura.petChatStop() } catch { } }
        }
      }
      if (rms > 0.045) {
        /* 0.84.0 阶段 4：他开口 = 最高优先级的打断。
           ① 排队里「她要说/要演」的动作全作废（旧台词的动作不许在她听你说话时又演一遍）；
           ② 让位期间暂存的动作（全屏收起时攒的）也作废——那属于上一句话；
           ③ 迟到的旧译文作废（say-sub 用它比对）；
           ④ 记下他在说话（补演旧动作的闸看这个）。
           只在「新一波开口」时做（1.5 秒内反复触发会把正在演的听姿也掐掉）。 */
        const nowMs = Date.now()
        userTalkingAt = nowMs
        if (nowMs - userTalkingTickAt > 1500) {
          userTalkingTickAt = nowMs
          cancelActs('user-speaking', ACT_PRIORITY.say)
          suspendActs = null
          staleSubSeq = curSaySeq
        }
        // 0.49.0 注视锁：你说话期间她一直看着你（视线保持不松）——真人听人说话
        // 眼睛是跟着人走的，不是转头看别处等你闭嘴。光标在哪，注意力就在哪。
        cursorMoveAt = performance.now()
        // 0.63.0 P1-5/P1-6 听者反应：他说话期间低概率（1）做出听者姿态（点头/歪头思考/
        // 抱臂听）或（2）插一声她自己的短反应音（嗯？/真的假的，工作区 voice-clips/）。
        // 0.84.0：开口的第一拍先给一个固定的听姿（听你说话 → 看着她听），
        // 之后的随机反应照旧——不是每次都点头，但「在听」这件事实看得见。
        if (now - listenPoseAt > 8000) {
          const sheIsTalkingNow = (typeof nowPlaying !== 'undefined' && nowPlaying) ||
            (window.speechSynthesis && window.speechSynthesis.speaking)
          if (!sheIsTalkingNow) {
            const roll = Math.random()
            const onset = !speaking
            if (onset || roll < 0.20) {
              listenPoseAt = now
              try { playActions([onset ? 'nod' : ['nod', 'think', '听着呢'][Math.floor(Math.random() * 3)]], { priority: 'interrupt', source: 'listening' }) } catch { }
            } else if (roll < 0.28) {
              listenPoseAt = now
              playVoiceClip()
            }
          }
        }
        if (!speaking) {
          // 0.80.4 你还在继续说：取消待发的半句，文本留着和这段合并
          if (pendingVoice.timer) { clearTimeout(pendingVoice.timer); pendingVoice.timer = 0 }
          speaking = true
          chunks = []
          try {
            recorder = new MediaRecorder(stream)
            recorder.ondataavailable = (e) => { if (e.data.size) chunks.push(e.data) }
            recorder.start()
          } catch { recorder = null; speaking = false }
        }
        silenceSince = now
      } else if (speaking && now - silenceSince > 900 && micMode !== 'hold') {
        // 900ms 静音就收尾（原来 1400ms）：识别本身 ~1.3s，再加上 1.4s 的等待，
        // 用户会觉得「说完了还要愣两秒」。900ms 仍能容忍句中的自然停顿。
        flushRecording()
      } else if (micMode === 'hold' && holdAt && now - holdAt > 45000) {
        // 0.38.0 按住说话：一次按住=一条消息。之前这里 900ms 静音就发一条，
        // 按住说三句、中间喘口气 → 变成三条独立消息（参考项目 1.5.2 修过同一个坑）。
        // 按住超过 45 秒强收一次，避免一直按着把内存里的音频攒爆。
        holdAt = now
        flushRecording()
      }
    }, 120)
  }

  /* ---- 0.46.54 听觉：她自己的耳朵 ----
   * 她要的不是听懂字（那是 whisper 的活），是听见声：响度、频段构成、动静节奏。
   * 不录音、不转写：音频数据不出渲染层，每 8 拍（≈1s）只把一条特征摘要
   * （响度均值/低中高频段占比/起伏次数，几十字节数字）发给主进程 hear.js 聚合。
   * 两条流：语音捕捉开着 → 复用它的 analyser（一次采集两用）；语音麦没开 →
   * 听觉自己开一条轻量流（hearOn 开着才有耳朵；关着不开流、Windows 不亮麦指示灯）。 */
  let hearAcc = null
  function hearReset () { hearAcc = { n: 0, fN: 0, rms: 0, low: 0, mid: 0, high: 0, onsets: 0, prevRms: 0 } }
  function hearSampleFrom (an, ctx, rms) {
    if (!hearAcc) hearReset()
    const a = hearAcc
    a.rms += rms
    // 起伏（onset）：比上一拍明显变响——音乐节拍、敲键盘、东西掉地上的「事件感」
    if (a.prevRms > 0.02 && rms > a.prevRms * 1.7 && rms > 0.04) a.onsets++
    a.prevRms = rms
    // 频段每 4 拍算一次就够，省 CPU
    if (a.n % 4 === 0 && an && ctx) {
      try {
        const freq = new Uint8Array(an.frequencyBinCount)
        an.getByteFrequencyData(freq)
        const hz = ctx.sampleRate / an.fftSize
        let low = 0; let lowN = 0; let mid = 0; let midN = 0; let high = 0; let highN = 0
        for (let i = 0; i < freq.length; i++) {
          const f = i * hz
          const v = freq[i] / 255
          if (f < 300) { low += v; lowN++ } else if (f < 2000) { mid += v; midN++ } else if (f < 8000) { high += v; highN++ }
        }
        if (lowN) a.low += low / lowN
        if (midN) a.mid += mid / midN
        if (highN) a.high += high / highN
        a.fN++
      } catch { }
    }
    a.n++
    if (a.n >= 8 && window.aura && window.aura.hearSample) {
      const fN = a.fN || 1
      try {
        window.aura.hearSample({
          t: Date.now(), rms: a.rms / a.n,
          low: a.low / fN, mid: a.mid / fN, high: a.high / fN,
          onsets: a.onsets, src: hearSrcTag || 'mic'
        })
      } catch { }
      hearReset()
    }
  }
  // 语音麦的 VAD tick（120ms）路径
  function hearTick (rms) { if (analyser && audioCtx) hearSampleFrom(analyser, audioCtx, rms) }

  /* ---- 0.48.0 声纹 PCM 采集 ----
   * VAD 的 120ms 快照只有 fftSize≈21ms 的音频（缺 8 成），不能当声纹素材；
   * ScriptProcessor 是连续回调，采到的流和 MediaRecorder 同一 speaking 括号、天然对齐。
   * 16k Int16 base64 只算嵌入用：主进程内存瞬时算完即弃，不落盘不出网。
   * （hear 的红线「音频不出渲染层」指特征听感通道；声纹通道是主人 11-09 拍板的
   *   认人能力，音频不落盘不出网但进主进程内存——措辞已在导读更新。） */
  function vpAttach () {
    if (!audioCtx || !analyser || vpProcessor) return
    try {
      vpProcessor = audioCtx.createScriptProcessor(4096, 1, 1)
      vpProcessor.onaudioprocess = (e) => {
        if (speaking) vpPcm.push(new Float32Array(e.inputBuffer.getChannelData(0)))
      }
      analyser.connect(vpProcessor)
      vpSink = audioCtx.createGain()
      vpSink.gain.value = 0 // 不出声，只让回调跑起来
      vpProcessor.connect(vpSink)
      vpSink.connect(audioCtx.destination)
    } catch (e) {
      vpProcessor = null
      try { window.aura.reportError('voiceprint', 'PCM 采集挂载失败：' + (e.message || e.name), '') } catch { }
    }
  }
  function vpDetach () {
    if (vpProcessor) { try { vpProcessor.disconnect() } catch { } vpProcessor.onaudioprocess = null; vpProcessor = null }
    if (vpSink) { try { vpSink.disconnect() } catch { } vpSink = null }
    vpPcm = []
  }
  /** 攒到的原始 PCM → 16k Int16 base64（主进程再转 Float32 喂引擎） */
  function vpTakePcm () {
    if (!vpPcm.length || !audioCtx) { vpPcm = []; return '' }
    const sr = audioCtx.sampleRate
    let total = 0
    for (const c of vpPcm) total += c.length
    const raw = new Float32Array(total)
    let o = 0
    for (const c of vpPcm) { raw.set(c, o); o += c.length }
    vpPcm = []
    // 线性重采样到 16k
    const n = Math.max(1, Math.floor(raw.length * 16000 / sr))
    const out = new Float32Array(n)
    for (let i = 0; i < n; i++) {
      const p = i * (raw.length - 1) / Math.max(1, n - 1)
      const i0 = Math.floor(p)
      const i1 = Math.min(raw.length - 1, i0 + 1)
      out[i] = raw[i0] + (raw[i1] - raw[i0]) * (p - i0)
    }
    // Float32 → Int16
    const i16 = new Int16Array(n)
    for (let i = 0; i < n; i++) {
      const v = Math.max(-1, Math.min(1, out[i]))
      i16[i] = v < 0 ? v * 0x8000 : v * 0x7fff
    }
    const bytes = new Uint8Array(i16.buffer)
    let s = ''
    const CH = 0x8000
    for (let i = 0; i < bytes.length; i += CH) s += String.fromCharCode.apply(null, bytes.subarray(i, i + CH))
    return btoa(s)
  }

  /* 听觉流管理：
   * auto（默认）= 先麦（她听房间——外放的歌、键盘、说话都走空气声），麦失败自动退到
   *   系统回环（她听电脑自己发出的声音——主人戴耳机放歌/本机没麦时这是唯一的耳朵）；
   * mic=只听麦；sys=只听回环（hearSource 配置，改后重启生效）。
   * 不录音、不转写；失败留痕 + 5 分钟退避，绝不静默装听。 */
  let hearStream = null
  let hearCtx = null
  let hearAn = null
  let hearTimer = null
  let hearFailAt = 0
  let hearSrcTag = ''
  let hearZeroRun = 0 // 连续「数字静音」秒数（真房间永远有底噪，全零=聋流）
  let hearReopens = 0 // 聋流自愈重开次数（防循环：一小时最多 3 次）
  let hearReopenAt = 0
  async function hearOpenStream (get, srcTag) {
    try {
      hearStream = await get()
      hearCtx = new AudioContext()
      // 0.48.9 AudioContext 可能被自动播放策略挂起——挂起的 ctx 分析器永远读 128（数字静音）
      if (hearCtx.state === 'suspended') {
        try { await hearCtx.resume() } catch { }
        try { window.aura.reportError('hear', '听觉 AudioContext 是 suspended，已尝试 resume → ' + hearCtx.state, '') } catch { }
      }
      hearAn = hearCtx.createAnalyser()
      hearAn.fftSize = 1024
      hearCtx.createMediaStreamSource(hearStream).connect(hearAn)
      hearSrcTag = srcTag
      hearZeroRun = 0
      const hb = new Uint8Array(hearAn.fftSize)
      hearTimer = setInterval(() => {
        if (!hearAn || !hearCtx) return
        hearAn.getByteTimeDomainData(hb)
        let sum = 0
        for (let i = 0; i < hb.length; i++) { const v = (hb[i] - 128) / 128; sum += v * v }
        // 0.48.9 聋流看门狗：8-bit 采样的量化底噪 ≈ ±1/128，真麦克风不可能连续全零。
        // 连续 10 秒全零=这条流是哑的（17:33 真机实锤：hear 流恒 0 而语音麦同设备能听到说话），
        // 撕掉重开一次；一小时最多 3 次，防「设备真坏了」时疯狂循环。
        if (sum === 0) {
          hearZeroRun++
          if (hearZeroRun >= 10) {
            const now = Date.now()
            if (hearReopens < 3 || now - hearReopenAt > 60 * 60 * 1000) {
              hearReopens += (now - hearReopenAt > 60 * 60 * 1000) ? -(hearReopens) : 0
              hearReopens++
              hearReopenAt = now
              hearZeroRun = 0
              try { window.aura.reportError('hear', '听觉流连续 10 秒数字静音（聋流），重开第 ' + hearReopens + ' 次（src=' + srcTag + '）', '') } catch { }
              hearMicStop()
              hearMicEnsure()
              return
            }
          }
        } else hearZeroRun = 0
        hearSampleFrom(hearAn, hearCtx, Math.sqrt(sum / hb.length))
      }, 1000)
      // 留痕：真机日志能看见耳朵何时竖起、竖的是哪只（失败也留痕）
      try {
        window.aura.reportError('hear', '听觉流已开（src=' + srcTag +
          (srcTag === 'sys' ? '，系统声兜底：她听的是电脑自己发出的声音' : '，麦克风：她听的是房间里的声音') +
          '；只提特征不录音）', '')
      } catch { }
      return true
    } catch (e) {
      hearFailAt = Date.now()
      hearStream = null
      try { window.aura.reportError('hear', '听觉流失败(src=' + srcTag + ')：' + (e.message || e.name) + '（5 分钟后重试）', '') } catch { }
      return false
    }
  }
  async function hearMicEnsure () {
    if (!petHosted || on || hearStream) return
    if (Date.now() - hearFailAt < 5 * 60 * 1000) return // 刚失败过（没麦/没权限）别疯狂敲
    let st = { on: false }
    try { st = (window.aura && window.aura.hearState) ? await window.aura.hearState() : { on: false } } catch { }
    if (!st || st.on !== true) return
    const src = st.source || 'auto'
    if (src !== 'sys') {
      // 先试麦克风（空气声）
      if (await hearOpenStream(() => navigator.mediaDevices.getUserMedia({ audio: true }), 'mic')) return
      if (src === 'mic') return // 明确只要麦：失败就如实闭耳，不偷偷换耳朵
    }
    // 系统回环：戴耳机放歌/没麦时听「电脑自己在响什么」。
    // 注意 video 轨别停——Windows 回环停掉视频轨可能连音频一起断，留着不渲染即可。
    await hearOpenStream(async () => {
      const ds = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: true })
      if (!ds.getAudioTracks().length) { ds.getTracks().forEach((t) => t.stop()); throw new Error('系统没给音频轨') }
      return ds
    }, 'sys')
  }
  function hearMicStop () {
    if (hearTimer) { clearInterval(hearTimer); hearTimer = null }
    if (hearStream) hearStream.getTracks().forEach((t) => t.stop())
    hearStream = null
    if (hearCtx) { try { hearCtx.close() } catch {} }
    hearCtx = null
    hearAn = null
    hearSrcTag = ''
    hearAcc = null
  }

  async function micOn () {
    // 麦只能由角色所在屏持有：两块屏同时录 → 同一句话识别两次、发两遍、回两段
    if (!petHosted || on) return
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true })
      audioCtx = new AudioContext()
      // 0.49.4 Chromium 自动播放策略：没有用户手势时 AudioContext 创建即 suspended，
      // analyser 恒读 128 → rms 恒 0 → VAD 永不触发且零日志（21:44~22:51 实锤：
      // 重启后自动开麦整整一小时零语音事件， hear 同因共用 analyser 也报很安静）。
      // 21:34 能用=主人亲手点过按钮有手势；0.48.9 只给 hearCtx 加了 resume——链路×2。
      if (audioCtx.state === 'suspended') {
        try {
          await audioCtx.resume()
          petDiagOnce('vp-ctx-resume', '语音音频上下文被自动播放策略挂起，已恢复（state=' + audioCtx.state + '）')
        } catch (e) {
          petDiagOnce('vp-ctx-resume-err', '恢复失败：' + (e.message || e.name))
        }
      }
      petDiagOnce('vp-ctx-state', '语音音频上下文 state=' + audioCtx.state + '（suspended=读到的全是静音）')
      analyser = audioCtx.createAnalyser()
      analyser.fftSize = 1024
      audioCtx.createMediaStreamSource(stream).connect(analyser)
      vpAttach() // 0.48.0 声纹 PCM 采集挂上
      on = true
      mic.title = micDefaultTitle
      petDiagOnce('vp-mic-on', '语音捕捉已开（常驻倾听，VAD 断句 → 识别 → 发送）')
      mic.classList.add('on')
      show()
      startVad()
      hearReset()
      hearMicStop() // 语音麦接管：听觉复用它的 analyser，轻量流让位（避免双流）
    } catch (e) {
      petDiagOnce('vp-mic-err', '开麦失败：' + (e.message || e.name))
      const micError = '⚠ 麦克风不可用: ' + (e.message || e.name)
      mic.title = micError
      // A device diagnostic must not invalidate a pending/playing caption.
      // Keep the error discoverable on the microphone and in diagnostics.
      if (!voiceBubbleOwner || voiceBubbleOwner !== bubbleSeq) {
        bubbleShow(micError)
        bubbleKeep()
      }
      on = false
    }
  }
  function micOff () {
    on = false
    petDiagOnce('vp-mic-off', '语音捕捉已关（desired=' + micDesired + ' hosted=' + petHosted + '）')
    mic.classList.remove('on')
    clearInterval(vadTimer)
    vadTimer = null
    if (recorder && recorder.state === 'recording') { try { recorder.stop() } catch {} }
    recorder = null
    speaking = false
    vpDetach() // 0.48.0 声纹采集摘除
    // 0.48.9 先把自己的流放干净，再让 hear 接管——以前 hear 抢在 getUserMedia
    // 时旧 vp 流还在设备上，Windows 设备交接时序下可能拿到一条哑流（17:33 实锤：
    // hear 流恒数字静音、每分钟报「很安静」，语音麦同设备却听得到说话）
    if (stream) stream.getTracks().forEach((t) => t.stop())
    stream = null
    if (audioCtx) { try { audioCtx.close() } catch {} }
    audioCtx = null
    hearMicEnsure() // 语音麦让位：听觉换回自己的轻量流（hearOn 开着才有）
  }
  /* 麦克风：用户意图（micDesired）与「当前是否真在录」（on）分开——
   * 角色被拖到别的屏时，旧屏关麦、新屏接管，但用户的开麦设置保持不变。
   * 2.3：toggle/hold 模式不自动开麦（开麦只由显式交互触发）。
   * 0.48.6：无历史记录时默认常驻倾听开（主人 11-09 拍板「我都是有麦的，
   * 我直接说话」——他要的就是对着她说就能被听到；显式关过则尊重记录） */
  // 0.48.6 一次性迁移：历史上的「关」可能只是当年随手点的（主人 16:39 前后都在她
  // 面前直接说话但从没开过麦）——不清掉的话默认开永远不生效。迁移只跑一次，
  // 之后主人显式关闭仍被尊重。
  if (!localStorage.getItem(KEY_SEEN)) {
    localStorage.removeItem(KEY)
    localStorage.setItem(KEY, '1')
    localStorage.setItem(KEY_SEEN, '1')
  }
  // 0.48.10 第二次迁移：17:33:32 声纹注册收到 1/3 后 30 秒麦被点击关掉——注册中途
  // 不可能主动关，是想「让她听」的点成了切换。清掉这次误存的「关」（只跑一次，
  // 之后显式关闭仍被尊重；vp-mic-click 留痕以后能对账每次点击）。
  if (!localStorage.getItem(KEY_SEEN2)) {
    localStorage.setItem(KEY, '1')
    localStorage.setItem(KEY_SEEN2, '1')
  }
  // 0.48.13 第三次迁移：19:40:52 判定 other 后点麦克风想「让她重新听」，又存了一次关。
  // 这是今天第 4 次误关——0.48.13 起点击有气泡反馈，这是最后一次清。
  if (!localStorage.getItem(KEY_SEEN3)) {
    localStorage.setItem(KEY, '1')
    localStorage.setItem(KEY_SEEN3, '1')
  }
  let micDesired = localStorage.getItem(KEY) != null
    ? localStorage.getItem(KEY) === '1'
    : (localStorage.setItem(KEY, '1'), true)
  function applyMic () {
    // 0.48.6 决策留痕（无条件，节流）：此前全静默，「她听不到」没法分诊
    petDiagOnce('vp-mic', '语音捕捉决策：mode=' + micMode + ' desired=' + micDesired + ' hosted=' + petHosted + ' on=' + on)
    if (micMode !== 'always') { if (!micDesired && on) micOff(); return }
    if (micDesired && petHosted && !on) micOn()
    else if ((!micDesired || !petHosted) && on) micOff()
  }
  hostHooks.push(applyMic)
  mic.addEventListener('click', () => {
    // 0.48.9 点击留痕：17:30/17:33 两次 desired 变 false 无从对账，先实锤是谁点的
    petDiagOnce('vp-mic-click', '麦克风按钮被点击：desired ' + micDesired + '→' + (!on) + '（mode=' + micMode + '）')
    if (micMode === 'toggle') {
      if (!on) { micDesired = true; micOn() }
      else { micDesired = false; flushRecording(); micOff() }
      return
    }
    micDesired = !on
    localStorage.setItem(KEY, micDesired ? '1' : '0')
    applyMic()
    // 0.49.0 反馈从说话气泡挪到状态气泡（主人拍板：说话气泡只留她说的话）；
    // 误关警示仍然要有（11-09 日志实锤 4 次误关），只是不再用她「说话」的气泡
    statusSet('work', micDesired ? '在听' : '不听')
  })
  // hold：按住说，松手识别（press 期间 VAD 起作用，松手立刻收尾）
  mic.addEventListener('pointerdown', () => {
    if (micMode === 'hold' && !on && petHosted) { micDesired = true; holdAt = Date.now(); micOn() }
  })
  window.addEventListener('pointerup', () => {
    if (micMode === 'hold' && on) { micDesired = false; holdAt = 0; flushRecording(); micOff() }
  })
  // 上次开着 → 默认继续捕捉（等宿主确定后再开，避免非宿主屏抢麦；仅常驻模式）
  if (micDesired && micMode === 'always') setTimeout(applyMic, 1500)
  // 0.46.54 听觉轻量流：宿主定了就问主进程 hearOn，开着就竖耳朵（换屏时跟着走）
  hostHooks.push(() => { if (!petHosted) hearMicStop(); else setTimeout(hearMicEnsure, 800) })
  setTimeout(hearMicEnsure, 3000)
  // bubble/keep 必须一起交出去：菜单和悬浮条的提示要复用同一套气泡逻辑，
  // 以前那边直接调 bubbleShow()，那是 setupChat 的局部函数 → ReferenceError（点音效/暂停就炸）
  return { hide: hideInputPanel, show, bubble: bubbleShow, keep: bubbleKeep }
}
/* ---------------- 0.18.0 第一批：右键菜单（暂停/继续、打字、设置、主题、音效、装扮、隐藏） ---------------- */
function setupMenu (chat) {
  const menu = $('petMenu')
  const stage = $('petStage')
  if (!menu || !stage) return
  const syncPauseLabel = () => {
    const b = $('petMenuPause')
    if (b) b.textContent = petPaused ? '▶ 继续' : '⏸ 暂停'
  }
  const close = () => { menu.hidden = true }
  stage.addEventListener('contextmenu', (e) => {
    if (!petHosted) return
    e.preventDefault()
    e.stopPropagation()
    syncPauseLabel()
    menu.hidden = false
    const mw = menu.offsetWidth || 150
    const mh = menu.offsetHeight || 240
    let x = e.clientX + 2
    let y = e.clientY + 2
    x = Math.max(8, Math.min(window.innerWidth - mw - 8, x))
    if (y + mh > window.innerHeight - 8) y = Math.max(8, window.innerHeight - mh - 8)
    menu.style.left = Math.round(x) + 'px'
    menu.style.top = Math.round(y) + 'px'
    fx('ui')
  })
  menu.addEventListener('click', (e) => {
    const btn = e.target.closest('.petmenu-item')
    if (!btn) return
    const act = btn.dataset.pmact
    close()
    if (act === 'pause') {
      petPaused = !petPaused
      syncPauseLabel()
      try { window.aura.petSetPaused(petPaused) } catch { }
      statusSet('work', petPaused ? '歇一会' : '回来了')
      chat?.keep(1800)
    } else if (act === 'chat') {
      if (petInputBubble) chat.show()
      else { try { window.aura.openAssistant() } catch { } }
    } else if (act === 'settings') {
      try { window.aura.openAssistant() } catch { }
    } else if (act === 'theme') {
      const next = document.body.dataset.petTheme === 'light' ? 'dark' : 'light'
      document.body.dataset.petTheme = next
      try { window.aura.petCfgPatch({ petTheme: next }) } catch { }
    } else if (act === 'sound') {
      try { window.aura.petCfgPatch({ petSound: !petSound }) } catch { }
      statusSet('work', petSound ? '音效关' : '音效开')
      chat?.keep(1800)
    } else if (act === 'dress') {
      try {
        if (window.aura.figureOpenDress) window.aura.figureOpenDress()
      } catch { }
    } else if (act === 'hide') {
      try { window.aura.petHide() } catch { }
    }
  })
  document.addEventListener('pointerdown', (e) => { if (!menu.hidden && !menu.contains(e.target)) close() }, true)
  window.addEventListener('keydown', (e) => { if (e.key === 'Escape') close() })
  window.addEventListener('pet-menu-hide', close)
  hostHooks.push(() => close())
  syncPauseLabel()
}

/* ---------------- 5.5 悬停按钮（0.45.29 移除） ----------------
 * 主人的原话：「这个直接删了吧，没必要」。桌面留白比一排按钮重要，
 * 全部动作保留在右键菜单（petMenu）里。setupHover 整套机制随之拆除。 */

/* ---------------- 位置（v0.3.2 跨屏拖拽）----------------
 * 角色锚点（stage 底边中点）改用全局屏幕坐标（DIP），由主进程统一管理：
 * 拖动时渲染层流式上报 pet:drag-move → 主进程夹回虚拟桌面并广播 pet:pos
 * → 每个 overlay 把全局坐标换算成本窗 right/bottom；只有包含锚点的屏显示角色，
 * 拖过屏幕边界即无缝「搬家」。松手 pet:drag-end 落盘，重启后位置保留。 */
let petGlobal = null // 全局锚点 { x, y }（DIP）
let petHostHint = null // 0.46.45 主进程随 pet:pos 下发的宿主屏 bounds（锚点出屏时兜底接管用）
/* 本窗口是否真正"住着"角色。每块屏都是一个 overlay 窗口、都收到同一条 assistant:done，
 * 旧代码每个窗口都去合成并播放语音 → 双声道/两重回声，气泡也是两块屏各画一个。
 * 只有包含锚点的那块屏算宿主，显示 + 朗读都只由宿主执行。 */
let petHosted = false
let petDragWasActive = false // 上一帧是否在拖拽：用于松手时结算一次宿主资源（麦克风）
let lastPetPosAt = 0 // 最近一次收到 pet:pos 的时间（拖拽标记的看门狗）
const hostHooks = [] // 宿主切换回调：麦克风这类全局独占资源要跟着宿主走
let stageSize = { w: 300, h: 520 } // 最近一次实测的 stage 尺寸（hidden 时 offsetWidth=0，用缓存）

function applyPos (right, bottom) {
  document.documentElement.style.setProperty('--pet-right', right + 'px')
  document.documentElement.style.setProperty('--pet-bottom', bottom + 'px')
}

function measureStage () {
  const el = $('petStage')
  if (el && !el.hidden && el.offsetWidth > 0) stageSize = { w: el.offsetWidth, h: el.offsetHeight }
}

/** 全局坐标 → 本窗 right/bottom；锚点不在本屏时隐藏 stage（跨屏搬家）。
 * v0.4.2 主驱拖拽后渲染层不再持有指针捕获，隐藏随时安全。 */
function applyGlobalPos () {
  const el = $('petStage')
  if (!el || !petGlobal) return
  if (petSuspendHidden) {
    if (!el.hidden) el.hidden = true
    const bubble = $('petBubble'); if (bubble) bubble.hidden = true
    return
  }
  const wb = window.__overlayWinBounds
  const wx = wb && Number.isFinite(wb.x) ? wb.x : window.screenX
  const wy = wb && Number.isFinite(wb.y) ? wb.y : window.screenY
  const ww = wb && Number.isFinite(wb.width) && wb.width >= 10 ? wb.width : window.innerWidth
  const wh = wb && Number.isFinite(wb.height) && wb.height >= 10 ? wb.height : window.innerHeight
  if (!(ww >= 10 && wh >= 10)) return // 隐藏/分辨率瞬时抖动窗口尺寸为 0 时不误判 petHosted=false
  const inX = petGlobal.x >= wx - 2 && petGlobal.x <= wx + ww + 2
  const inY = petGlobal.y >= wy - 2 && petGlobal.y <= wy + wh + 2
  // 0.46.45 锚点纵向出屏（坐在贴屏底的卡片上，坐姿锚点=舞台底边会落到屏外，
  // 11-04 17:42/17:54 两次实锤整只消失）：原判定 inX&&inY 两屏都不接管 → 隐身。
  // 主进程随 pet:pos 下发最近屏提示 hostBounds；本窗就是提示屏时照常接管，
  // stage 超出窗口的部分自然裁剪（与跨屏拖拽的裁剪语义一致）。无提示保持原判定。
  // A-afmf21 有界原生窗模式下全进程唯一宿主窗，始终由本窗接管。
  const hostIsMe = !!petHostHint && Math.abs(petHostHint.x - wx) <= 2 && Math.abs(petHostHint.y - wy) <= 2
  const hintInside = (() => { const inside = petHostHint ? (hostIsMe || (inX && inY)) : (inX && inY); return inside })()
  const inside = window.__overlayBounded ? true : hintInside
  // 「住在角色」与「显示角色」是两件事：
  //  · petHosted（音频/麦克风/气泡的所有者）永远只有锚点所在那块屏
  //  · 显示则分两种：平时只让宿主画（省一份渲染）；拖拽期间两块屏都画
  // 拖拽期间绝不能切 hidden —— 跨屏瞬间旧窗口的 stage 被隐藏会让 Chromium
  // 取消指针捕获/派发 pointercancel，拖拽当场断在屏幕边界，表现就是
  // 「拖不到另一个屏幕」。让不包含锚点的那块屏继续按全局坐标摆放 stage，
  // 超出窗口的部分由窗口自然裁剪，视觉上正好是角色跨在边界上的一小半。
  const dragging = !!(window.__petDragging || window.__petDragActive)
  if (petHosted !== inside) {
    petHosted = inside
    if (!inside) cancelSpeechPlayback() // 旧屏立刻闭嘴（否则两路 TTS 叠成双声道）
    // 拖拽时角色会在边界来回进出宿主身份：麦克风这类独占资源此时不来回重启，
    // 等松手后的一次 applyGlobalPos 再统一落到最终宿主
    if (!dragging) for (const fn of hostHooks) { try { fn(petHosted) } catch {} }
  }
  if (petDragWasActive && !dragging) {
    // 松手：按最终宿主结算一次独占资源（麦克风开关、录音状态）
    for (const fn of hostHooks) { try { fn(petHosted) } catch {} }
  }
  petDragWasActive = dragging
  const needHide = dragging ? false : !inside
  if (el.hidden !== needHide) {
    el.hidden = needHide // 触发热区 MutationObserver 重算
    console.warn('[pet] 宿主' + (needHide ? '隐藏' : '显示') + ' pos=' +
      Math.round(petGlobal.x) + ',' + Math.round(petGlobal.y) +
      ' win=' + Math.round(wx) + ',' + Math.round(wy) + (dragging ? ' 拖拽中' : ''))
    if (!needHide) {
      // hidden 时 offsetWidth=0，stageSize 是旧缓存 → 显示后重测一次再落位，
      // 否则跨屏接管的那块屏会用错的宽高把角色摆偏半屏
      requestAnimationFrame(() => {
        measureStage()
        applyGlobalPos()
        // 这块屏可能是在「舞台隐藏」状态下初始化的（画布被夹成 1x1、gl.viewport 只有 1 像素）。
        // 显示的第一帧就按真实尺寸对齐一次，别等下一帧 step 才出画面 —— 否则跨屏拖动
        // 时角色会先"空"一帧，松手停在新屏时更是整块透明
        try { if (spineRuntime && spineRuntime.resize) spineRuntime.resize() } catch {}
      })
    }
  }
  if (needHide) {
    const bubble = $('petBubble'); if (bubble) bubble.hidden = true
    return
  }
  measureStage()
  // 0.45.50 亚像素落位：Math.round 在走路速度下每 33ms 顿 1~2px（视觉抖动），
  // 交给 .petstage 的 70ms linear 过渡插值平滑；拖拽时切 .dragging 关过渡保跟手
  const right = ww - (petGlobal.x - wx) - stageSize.w / 2
  const bottom = wh - (petGlobal.y - wy)
  try { el.classList.toggle('dragging', !!dragging) } catch { }
  applyPos(right, bottom)
}

/* 拖拽标记看门狗：万一主进程没收到 drag-start（IPC 异常/窗口重载），
   __petDragActive 会一直为真 → 两块屏长期各画一份角色。3 秒没有新位置就收尾。 */
setInterval(() => {
  if (window.__petDragActive && Date.now() - lastPetPosAt > 3000) {
    window.__petDragActive = false
    applyGlobalPos()
  }
}, 1000)

/** 旧版位置迁移：localStorage 的 right/bottom（相对某单屏）→ 全局坐标落盘（一次性） */
function migrateLegacyPos () {
  try {
    // 多屏时只让「主屏那块窗口」做迁移：否则每块屏都按自己的坐标给角色安家 → 两只角色 + 双声道
    if (Math.round(window.screenX) !== 0 || Math.round(window.screenY) !== 0) return
    const saved = JSON.parse(localStorage.getItem('auraPetPos') || 'null')
    localStorage.removeItem('auraPetPos')
    measureStage()
    let gx, gy
    if (saved && isFinite(saved.right) && isFinite(saved.bottom)) {
      gx = window.screenX + window.innerWidth - saved.right - stageSize.w / 2
      gy = window.screenY + window.innerHeight - saved.bottom
    } else {
      gx = window.screenX + window.innerWidth - 200
      gy = window.screenY + window.innerHeight - 90
    }
    petGlobal = { x: gx, y: gy }
    applyGlobalPos()
    if (window.aura.petDragMove) {
      window.aura.petDragMove(Math.round(gx), Math.round(gy))
      window.aura.petDragEnd()
    }
  } catch {}
}

function setupDrag () {
  const el = $('petStage')
  let cancelGuard = 0
  /* 0.95.0（触摸返工 F2）：指针状态机 pending→tap|dragging→ended/cancelled。
   * 现场实锤：旧版 pointerdown 立即 petDragStart → 主进程离座+grab，pointerup 才判
   * wasTap——一次轻点 = grab→tap→drop（grab/drop×18、首轮回复全在说被拎起放下）。
   * 现在 down 只准备；越阈值才 drag-start（grab 一次）；tap 绝不离座。 */
  const gest = (window.RyzaTouchGesture || require('../shared/touchGesture')).create({ threshold: 8 })
  // 切角/重建只丢弃未决轻点，真实拖拽仍交由既有跨屏收尾。
  resetPendingTouch = () => { if (gest.phase === 'pending') gest.reset() }
  // v0.4.2 主驱拖拽：位置跟随完全由主进程 16ms 轮询系统光标驱动——渲染层指针
  // 捕获在穿透窗口跨屏场景下会断（实证），不再依赖
  el.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 || !petGlobal) return
    if (!gest.down({ x: e.clientX, y: e.clientY, t: Date.now(), pointerId: e.pointerId })) return
    // 捕获只保证松手事件回流发起窗口（跨屏断捕获由 finish 双路径兜住）；
    // 不提交 grab、不离座、不广播 dragging——这些全部推迟到越阈值那一刻
    try { el.setPointerCapture(e.pointerId) } catch {}
    e.preventDefault()
  })
  // 越阈值 → 真实拖拽开始（主进程 dragStart：离座+grab 各一次；此后不再 tap）
  el.addEventListener('pointermove', (e) => {
    if (gest.move({ x: e.clientX, y: e.clientY, pointerId: e.pointerId }) === 'drag-start') {
      window.__petDragging = true
      window.__petDragActive = true
      clearTimeout(cancelGuard)
      applyGlobalPos()
      try { window.aura.petDragStart({ x: petGlobal.x, y: petGlobal.y }) } catch {}
    }
  })
  const finish = (e) => {
    // v0.4.7 粘滞修复：跨屏后发起窗口的捕获可能断掉，松手事件由「光标所在屏」
    // 的另一个 overlay 窗口收到——此时本窗口没有 pending 手势，但拖拽仍在进行
    // （__petDragActive 只会在真实 drag-start 后为 true），必须照常结束拖拽！
    const otherScreen = gest.phase === 'idle' && (window.__petDragging || window.__petDragActive)
    const kind = e && e.type
    let act
    if (otherScreen) {
      gest.reset() // 本窗口若残留 pending/dragging 手势一并清掉（跨屏收尾，不串新指针）
      act = 'drag-end'
    } else if (kind === 'pointercancel') {
      act = gest.cancel() // 取消语义：pending 不算 tap，dragging 走 cancel-guard 延迟收尾
    } else {
      act = gest.up({ x: e && e.clientX, y: e && e.clientY, pointerId: e && e.pointerId })
    }
    if (act === 'tap') {
      // 轻点：Spine 走部位命中（onTapHook）；VRM 走骨骼投影命中（vrmTapHit，0.31.0）。
      // 到这里必然没发过 petDragStart——不离座、无 grab/drop（0.95.0 F2 修复目标）
      window.__petDragging = false
      window.__petDragActive = false
      if (onTapHook) { onTapHook(e.clientX, e.clientY); return }
      if (typeof petDiagOnce === 'function' && typeof vrmRuntime !== 'undefined' && !vrmRuntime) {
        petDiagOnce('tap-no-hook', 'tap 到达但 onTapHook=null（hosted=' + petHosted + ' suspend=' + petSuspendHidden + '）')
      }
      vrmTapHit(e.clientX, e.clientY)
      return
    }
    if (act === 'cancel' || (!act && !otherScreen)) { window.__petDragging = false; return }
    const wasDrag = act === 'drag-end' || act === 'drag-cancel'
    if (!wasDrag) { window.__petDragging = false; return }
    // pointercancel 不等于松手：跨屏时窗口层级/合成变化、stage 显隐都可能让浏览器
    // 取消指针，但手指/按键往往还按着。此时立即结束 = 拖到边界就被打断（用户报的
    // 「拖不到另一个屏幕」）。交给 pointerup 或主进程按键探针来收尾，这里只留兜底。
    if (kind === 'pointercancel' && !otherScreen) {
      clearTimeout(cancelGuard)
      cancelGuard = setTimeout(() => {
        if (!window.__petDragging && !window.__petDragActive) return
        window.__petDragging = false
        if (window.aura.petDragEnd) window.aura.petDragEnd('cancel-guard')
      }, 1200)
      return
    }
    clearTimeout(cancelGuard)
    window.__petDragging = false
    window.__petDragActive = false
    if (window.aura.petDragEnd) window.aura.petDragEnd('up') // 主进程停轮询+落盘
    // 热区重算：角色已在新位置，旧的命中矩形必须刷新，否则新位置抓不住角色
    window.dispatchEvent(new Event('resize'))
  }
  // window 级：拖拽期间两块桌面层都收鼠标，松手发生在哪块屏就由哪块屏上报
  window.addEventListener('pointerup', finish)
  window.addEventListener('pointercancel', finish)
}

/* ---------------- 启动 & 刷新 ---------------- */
;(async () => {
  const chat = setupChat()
  setupDrag()  // 视觉跟踪光标（主进程 80ms 轮询广播）+ 角色大小配置
  window.aura.onCursor((p) => { cursorScreen = p; cursorMoveAt = performance.now() })
  window.aura.onPetConfig((c) => {
    if (c && c.scale != null) applyScale(c.scale, true)
    // 回复语言设置变化 → 触摸语音短语切语种
    if (c && c.replyLang) touchLang = c.replyLang
    // 0.19.0 回应模式实时生效
    if (c && c.reactionMode) reactionMode = c.reactionMode
    if (c && Array.isArray(c.reactionTypes)) reactionTypes = c.reactionTypes
    // 朗读 AI 回复开关实时生效
    if (c && c.readReply != null) { if (readReply !== !!c.readReply) cancelSpeechPlayback(); readReply = !!c.readReply }
    // S3：气泡尺寸 / 字号 / 主题 / 音效 / 安静状态
    applyPetLook(c)
  })
  // 0.52.0 情绪→表情底色：接收 deflated 广播；跨档变化时解除冷却，下个 tick 尽快上脸
  if (window.aura.onPetFaceHint) {
    window.aura.onPetFaceHint((d) => {
      touchReactionHint = { roleId: d?.roleId || '', moodTier: d?.moodTier || 'neutral', annoyedLevel: d?.annoyedLevel || '' }
      const next = d && d.deflated != null ? Number(d.deflated) : null
      const bucket = (v) => (v == null ? -1 : v >= 40 ? 2 : v >= 20 ? 1 : 0)
      if (bucket(next) !== bucket(faceHint)) faceHintAppliedAt = 0
      faceHint = next
    })
  }
  // 0.45.45：boot 时 companion 的 IPC handler 可能还没注册完，一次 invoke 拒绝 +
  // catch{} 吞掉 = petVrmaActs 永远收不到 = walk.vrma 从未预载（走路永远程序化的
  // 真根因）。带重试拉配置，拿到含 petVrmaActs 的完整对象为止（最多 15 次 × 2s）
  let s = null
  for (let i = 0; i < 15; i++) {
    try {
      s = await window.aura.petSettings()
      if (s && ('petVrmaActs' in s)) break
      s = null
    } catch { petDiagOnce('settings-retry', 'petSettings 第 ' + (i + 1) + ' 次还没就绪，2s 后重试') }
    await new Promise((r) => setTimeout(r, 2000))
  }
  if (s) {
    if (s.petScale != null) await applyScale(s.petScale, false)
    if (s.readReply != null) { if (readReply !== !!s.readReply) cancelSpeechPlayback(); readReply = !!s.readReply }
    if (s.replyLang) touchLang = s.replyLang
    if (s.reactionMode) reactionMode = s.reactionMode
    if (Array.isArray(s.reactionTypes)) reactionTypes = s.reactionTypes
    // S3：气泡尺寸/字号/主题/音效/安静状态（模型用 pet_set / pet_quiet 改的就是这些）
    applyPetLook(s)
  } else {
    petDiagOnce('settings-fail', 'petSettings 重试 15 次仍失败（companion IPC 一直没就绪？）')
  }
  setupMenu(chat) // 右键菜单（0.18.0 第一批）
  // 0.45.29 热区丢失 → 右键菜单立刻收起（菜单是 data-hot，光标走了就该关）
  if (window.aura.onHotLost) {
    window.aura.onHotLost(() => { const m = $('petMenu'); if (m) m.hidden = true })
  }
  // 0.29.0 卡片联动补完：坐/站由主进程广播（坐卡片/原地休息/起身）。
  // 此前广播没有渲染层接收者——坐上卡片也只是「站着贴在卡片上」，0.45.29 接上。
  if (window.aura.onPetPose) {
    window.aura.onPetPose(({ pose }) => {
      try {
        if (vrmRuntime && typeof vrmRuntime.setPose === 'function') {
          vrmRuntime.setPose(pose === 'sit' ? 'sit' : 'stand')
        }
        actSit = pose === 'sit' // 0.45.35 主进程坐/站广播与 pet_act 持续坐共用一个状态
      } catch { }
    })
  }
  // 0.18.0 桌宠闹钟广播（onPetAlarm）已删：0.46 闹钟改走「约定候选」进对话上下文，
  // main 零发送=死链（审计 2026-11-16 清理）
  const st = await window.aura.petState()
  if (st && st.pos && isFinite(st.pos.x)) {
    petGlobal = { x: st.pos.x, y: st.pos.y }
    applyGlobalPos()
  } else {
    migrateLegacyPos() // 旧 localStorage 位置 → 全局坐标一次性迁移落盘
  }
  window.aura.onPetPos((p) => {
    if (!p || !isFinite(p.x)) return    lastPetPosAt = Date.now()
    // 拖拽中标记同步给两块屏：热区逻辑全局保持可交互（不因光标偏离热区切回穿透）
    window.__petDragActive = !!p.dragging
    if (!p.dragging) window.__petDragging = false
    petGlobal = { x: p.x, y: p.y }
    petHostHint = p.hostBounds || null
    applyGlobalPos()
    if (!$('petChat').hidden) requestAnimationFrame(positionChat)
    // 自主走动/抛掷期间角色一直在动，气泡必须跟着走，否则说话时人走开了
    if (!$('petBubble').hidden) requestAnimationFrame(positionBubble)
  })
  // 5.7 窗台提示：拖拽中主进程采样到角色悬在某个窗口顶边附近 → 本窗把那条边亮出来
  if (window.aura.onPetLedge) {
    window.aura.onPetLedge((d) => {
      const bar = $('petLedge')
      if (!bar) return
      if (!d || !d.on || !isFinite(d.y) || d.seated) { bar.hidden = true; return }
      const wx = window.screenX
      const wy = window.screenY
      bar.style.left = Math.round((isFinite(d.x) ? d.x : wx) - wx) + 'px'
      bar.style.top = Math.round(d.y - wy) + 'px'
      bar.style.width = Math.max(60, Math.round(d.w || 200)) + 'px'
      bar.hidden = false
    })
  }
  if (window.aura.onBounds) {
    window.aura.onBounds((b) => {
      if (b && Number.isFinite(b.x) && Number.isFinite(b.y)) {
        window.__overlayWinBounds = b
        if (!petSuspendHidden && petGlobal) {
          applyGlobalPos()
          if (!$('petChat').hidden) requestAnimationFrame(positionChat)
          if (!$('petBubble').hidden) requestAnimationFrame(positionBubble)
        }
      }
    })
  }
  if (window.aura.onRestored) {
    window.aura.onRestored(() => {
      if (petSuspendHidden) return
      if (petGlobal) applyGlobalPos()
      requestAnimationFrame(() => {
        if (petSuspendHidden) return
        measureStage()
        if (petGlobal) applyGlobalPos()
        try { if (spineRuntime && spineRuntime.resize) spineRuntime.resize() } catch {}
        if (!$('petChat').hidden) positionChat()
        if (!$('petBubble').hidden) positionBubble()
      })
    })
  }
  window.addEventListener('resize', () => {
    if (!petSuspendHidden && petGlobal) applyGlobalPos()
  })
  if (st && st.visible && st.char) await showVisual(st.char)
  window.aura.onPetState(async (s) => {
    if (!s || !s.visible) {
      // 0.65.0 记住「收起中」：期间到达的动作词全部暂存（见 stashSuspendActs）
      petSuspendHidden = true
      disposeSpine(); disposeVrm(); disposeFigure(); currentSig = ''
      const stageEl = $('petStage'); if (stageEl) stageEl.hidden = true
      const spC = $('petSpineCanvas')
      if (spC && spC.width && spC.height) {
        try { const g = spC.getContext('2d'); if (g) g.clearRect(0, 0, spC.width, spC.height) } catch {}
      }
      const bubbleEl = $('petBubble'); if (bubbleEl) bubbleEl.hidden = true
      const menuEl = $('petMenu'); if (menuEl) menuEl.hidden = true
      const ledgeEl = $('petLedge'); if (ledgeEl) ledgeEl.hidden = true
      if (chat) chat.hide()
      try { if (window.__overlayForceHotRects) window.__overlayForceHotRects() } catch {}
      return
    }
    // 0.65.0 角色回来：先按原流程重建，再补演收起期间没演成的动作
    petSuspendHidden = false
    if (s.pos && isFinite(s.pos.x)) {
      petGlobal = { x: s.pos.x, y: s.pos.y }
    }
    if (petGlobal) applyGlobalPos()
    if (s.char) await showVisual(s.char)
    try { if (spineRuntime && spineRuntime.resize) spineRuntime.resize() } catch {}
    try { if (window.__overlayForceHotRects) window.__overlayForceHotRects() } catch {}
    replaySuspendActs()
  })
})().catch((err) => { console.error('[pet-ov boot]', err); $('petFallback').hidden = false })
})()
