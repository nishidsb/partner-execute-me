'use strict'
/**
 * AI 伴侣 · 编排层
 * - 伴侣面板窗口（独立、可输入、玻璃风格）
 * - 对话流水线：人设 + 世界书命中 + 记忆召回 + 历史 → 流式 LLM（工具调用自动续轮）
 *   → 回复落账（本地事实提取）→ 可选 TTS
 * - ASR 转发（Whisper 兼容 /audio/transcriptions；本地 faster-whisper / Groq 均可）
 */
const { BrowserWindow, app, ipcMain, dialog } = require('electron')
const path = require('node:path')
const fs = require('node:fs')
const store = require('../store')
const { log } = require('../logger')
const character = require('./character')
const memory = require('./memory')
const memorySources = require('../../shared/memorySource.cjs')
const memorySourceHost = require('./memorySourceHost')
const memorySourceSink = require('./memorySourceSink')
const dreamJobs = require('./dreamJobs')
const dreamJobRunner = require('./dreamJobRunner')
const llm = require('./llm')
/* 0.50.0 本地大模型自动路由（主人拍板：副手+备胎，端点 Ollama）。
 * 副手=chatOnce 旁路小活本地优先；备胎=云端失败主对话自动顶上。
 * 路由钩子只在调用瞬间读缓存（localLlm.pick），不阻塞；配置在 registerIpc 与
 * patchCfg 两处同步。 */
const localLlm = require('./localLlm')
/* 0.51.0 她的小屏幕（主人拍板「两者共存」）：她的可见活动走这块零控制权的小屏幕，
 * autonomy（真开浏览器/动键鼠）保留但默认关。stage.js 在 main/ 层（窗口基建）。 */
const stage = require('../stage')
/* 0.82.0 进程启动时刻：活动投影对账用（早于这个时间开始的 running = 上次进程的残留） */
const BOOT_AT = Date.now()
function applyLocalLlm () {
  const c = cfg()
  localLlm.configure({ on: c.localLlmOn !== false, url: c.localLlmUrl, model: c.localLlmModel, maxAutoB: c.localLlmMaxB })
  llm.setRouter({
    side: () => localLlm.pick('side'),       // 判读/记忆提炼：最小模型求快（8s 超时）
    fallback: () => localLlm.pick('fallback'), // 云端失败顶上主对话：最大模型求质量
    auto: () => localLlm.pick('auto')         // 0.50.1 挂机活动：最大模型求质量
  })
}
const tools = require('./tools')
/* 0.45.69 学习账本：学习期间的一切（抽查明细、补时、字数、时长）当场落盘。
 * 只进事件流不够——事件流要等日记定稿才成形，退出学习模式后问「今天学了多久」她答不出来。 */
const studyLedger = require('./studyLedger')
// 0.24.0：launcher 此前一直是 null（AuraDesk 迁出时整模块丢了）→ list_running/launch_program/
// set_volume/show_desktop 四个工具全废，其中 launch_program 还会假装成功。现在接真模块。
const launcher = require('../launcher')
// 学习会话 hooks 注入工具集（聊天里说「陪我学习」→ study_start 工具 → 这两个回调）。
// function 声明有提升，后文定义的 studyStart/studyStop 在真正被调用时已就绪。
tools.init(launcher, () => { }, (id) => launcher.launchCard(id), {
  start: (o) => studyStart(o),
  stop: (silent) => studyStop(silent),
  /* 0.45.68 监督：主人说「你自己看啊 / 我在学啊」→ 她当场看一眼（工具出口） */
  peek: (why) => watchOnce(why || '他让我看'),
  status: () => studyStatus()
})
const tts = require('./tts')
const { spokenOnly } = tts
const { resolveTtsRoute } = require('./ttsRoute')
const ttsLocal = require('./ttsLocal')
const { cardVoiceParams } = require('./voice-pick')
const { userProfileTextOf } = require('./user-profile')
const pet = require('./pet')
const inner = require('./inner')
const { createExperienceQueue } = require('./experienceQueue')
const { createReviewEnqueuer } = require('./reviewEnqueuer')
const { createExperienceDistiller } = require('./experienceDistiller')
const { createDreamRunScope } = require('./dreamRunScope')
// 0.82.0 任务书阶段 2：活动投影（小屏/自主活动共用同一份「她在做什么、做到哪」）
const activity = require('./activity')
// 0.83.0 任务书阶段 3：表达候选台账（她说的话必须有来由：事件 + 来源时间 + 有效期 + 意图）
const expression = require('./expression')
const chatter = require('./chatter')
// 0.46.0 自言自语系统：连续独白状态机（薄状态：topic/句数/过期）
const soliloquy = require('./soliloquy')
const curiosity = require('./curiosity')
const rhythm = require('./rhythm')
const presence = require('./presence')
const inputSource = require('../inputSource')
const sleepPolicy = require('./sleepPolicy')
const presenceClaims = require('./presenceClaims')
const rebuke = require('./rebuke')
// 0.46.54 听觉通道：她终于有耳朵（响度/频段/动静节奏特征聚合，不录音不转写不出本机）
const hear = require('./hear')
const voiceprint = require('./voiceprint')
const vad = require('./vad')   // 0.52.0 Silero VAD：响但不是人声的第二道闸（sherpa 自带 VAD，模型同 AIRI）
let hearFirstLogged = false

/* ---------------- 0.35.0 在场判定（全程序唯一真相） ----------------
 * 三条主动通道（看屏 / 时间观念 / 黏人 / 废话）都必须过这道闸。
 * 10-29 实证：用户出门 6 小时，她每 15 分钟看一次屏幕还说话，回来后问「是不是不该开你」。
 * 根因是 watch.js 里 idleMs 只定义没调用，谁都不知道人走了。 */
let presenceInst = null
function getPresence () {
  if (presenceInst) return presenceInst
  presenceInst = presence.createPresence({
    inputFacts: () => inputSource.singleton.snapshot(),
    sleepState: () => nudgeRec,
    idleSec: () => {
      try { return inputSource.idleSec() } catch { return -1 }
    },
    /* 0.55.0「还有东西是没有做的吗」：三条证据（全屏 / 音频会话 / 听感持续有声）
       收进 ./inUse 一处判定——0.54.x 在 index.js 与 presenceState.js 各抄一份，
       留白回合那条链因此漏接了一整版。现在所有消费点都调 inUse.now()。 */
    inUse: () => {
      try { return require('./inUse').now() } catch { return false }
    },
    log
  })
  return presenceInst
}
/** 给各通道用的门禁：'here' | 'away' | 'gone' */
function presenceState () {
  try { return getPresence().state() } catch { return 'unknown' }
}
const activeCompanionship = require('./activeCompanionship')
const expressionDelivery = require('./expressionDelivery').singleton
const talkResources = require('./localTalkResources').create({endpoint:()=>localLlm.stats().url,foreground:()=>require('../fullscreen').foreground()})
let localTalkTask = null
/* A bounded contact window bridges fresh interaction and a confirmed departure.
 * It is independent of own-work admission, evidence-backed, and never persisted. */
const contactSession = require('./contactSession').createContactSession({
  facts: () => getPresence().get(),
  input: () => inputSource.singleton.snapshot(),
  locked: () => require('electron').powerMonitor.getSystemIdleState(300) === 'locked'
})
function contactSessionInfo () { return contactSession.read() }
function chatterPresenceState () {
  const state = presenceState()
  if (state !== 'unknown') return state
  return contactSessionInfo().active ? 'session' : state
}
function activeExpressionGate ({ preparationParentSeq = 0 } = {}) {
  let locked=true
  try { locked=require('electron').powerMonitor.getSystemIdleState(300)==='locked' } catch {}
  let focused=false
  try { focused=!!study.active(studySess) || Number(cfg().focusUntil)>Date.now() } catch {}
  const input = inputSource.singleton.snapshot()
  const presenceFacts = (() => { try { return getPresence().get() } catch { return null } })()
  const session = contactSessionInfo()
  const bridge = require('../petBridge')
  // Only this verified playing parent may exempt its own speech from busy.
  // Chat, sleep, quiet, focus, contact and game admission remain unchanged.
  const ownParent = preparationParentSeq > 0 && bridge.voiceStats().lastSpeakSeq === preparationParentSeq && bridge.voiceOutcome(preparationParentSeq).status === 'playing'
  return activeCompanionship.expressionGate({input,presence:presenceFacts,session,now:Date.now(),sleeping:sleepQuietNow(),locked,
    paused:cfg().petPaused===true||cfg().chatterOn===false,hush:!inner.hushAllows('narration'),
    focused,busy:chatBusy()||(bridge.speaking()&&!ownParent),game:isGameHeavyNow(),gameOptIn:cfg().desktopAwarenessGameCpuTrial===true})
}
function userAwakeNow () {
  try { return activeExpressionGate().ok } catch { return false }
}
function localTalkAdmission ({running=false}={}) {
  const expression=activeExpressionGate()
  let game=true
  try { game=isGameHeavyNow()||require('./inferBus').singleton.isGamePeriod() } catch {}
  return localModelAdmission({expression,game,running})
}
function localSelfWorkAdmission ({running=false,taskKind='self-work',writingSource='',selfWorkSource=''}={}) {
  let locked=true,game=true,focused=true
  try { locked=require('electron').powerMonitor.getSystemIdleState(300)==='locked' } catch {}
  try { game=isGameHeavyNow()||require('./inferBus').singleton.isGamePeriod() } catch {}
  try { focused=!!study.active(studySess)||Number(cfg().focusUntil)>Date.now() } catch {}
  return activeCompanionship.decideSelfWorkAdmission({input:inputSource.singleton.snapshot(),sleeping:sleepQuietNow(),locked,
    config:cfg(),taskKind:taskKind==='writing'&&['diary','memory'].includes(writingSource)?writingSource:taskKind==='self-work'&&selfWorkSource==='blank'?'blank':taskKind,focused,busy:chatBusy()||require('../petBridge').speaking(),game,running,modelAdmission:localModelAdmission})
}
function localModelAdmission ({expression,game,running}) {
  if(!expression.ok||game)return{ok:false,why:!expression.ok?expression.why:'resource-busy'}
  const resources=talkResources.status()
  // Once our own bounded task is computing, its GPU utilization is expected.
  // External priority/sleep/input/foreground gates still cancel adoption.
  if(running)return resources.freeBytes>=768*1024**2&&resources.cpuLoad<0.9&&resources.foregroundGpuLoad<0.35?{ok:true}:{ok:false,why:'resource-busy'}
  const gate=activeCompanionship.resourceGate({...resources,expression,game})
  if(!gate.ok)return gate
  const reserve=resources.resident4b===true&&resources.residentAgeMs<45000?512*1024**2:4*1024**3
  if(resources.vramTotal-resources.vramUsed<reserve)return{ok:false,why:'resource-busy'}
  return gate
}
function getLocalTalkTask () {
  if(!localTalkTask){
    const file=path.join(require('electron').app.getPath('userData'),'diagnostics/local-talk-stop.json')
    localTalkTask=require('./localTalkTask').create({bus:require('./inferBus').singleton,
      stopProof:require('./localRunnerProof').create(),
      structuredChat:args=>llm.chatStreamImpl(args),
      admission:ctx=>ctx.taskKind==='self-work'?localSelfWorkAdmission(ctx):ctx.taskKind==='writing'?localSelfWorkAdmission(ctx):localTalkAdmission(ctx),route:()=>localLlm.pickTalk(),audit:e=>expressionDelivery.record({...e,role:curRoleId()}),
      persist:{load:()=>{try{return JSON.parse(fs.readFileSync(file,'utf8'))}catch{return null}},save:value=>{try{if(value){fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,JSON.stringify(value))}else if(fs.existsSync(file))fs.unlinkSync(file)}catch{}}}})
  }
  return localTalkTask
}
let lastLocalStopCheck=0
function activeCompanionshipStatus ({compact=false}={}) {
  talkResources.sample()
  if(getLocalTalkTask().status().quarantined&&Date.now()-lastLocalStopCheck>30000){lastLocalStopCheck=Date.now();getLocalTalkTask().verifyStopped().catch(()=>{})}
  const delivery=expressionDelivery.status()
  if(compact)delivery.events=delivery.events.slice(-4)
  return{gate:activeExpressionGate(),resources:talkResources.status(),localAdmission:localTalkAdmission(),
    selfWorkAdmission:localSelfWorkAdmission(),writingAdmission:localSelfWorkAdmission({taskKind:'writing'}),contactSession:contactSessionInfo(),
    local4b:getLocalTalkTask().status(),chatter:chatterInst?.status?.()||null,delivery}
}
let activeDiagnostic = null
async function activeCompanionshipControl (cmd) {
  if(cmd==='active-status')return activeCompanionshipStatus()
  if(cmd==='active-stop'){getLocalTalkTask().cancel('cancelled');return activeCompanionshipStatus()}
  if(cmd==='active-generate'){
    const gate=localTalkAdmission();if(!gate.ok)return{ok:false,reason:gate.why}
    await localLlm.probe({force:true})
    const before=getLocalTalkTask().status().requests
    const role=curRoleId(),scene=chatterSceneKey(),at=Date.now(),r=await getChatter()._decide()
    activeDiagnostic={role,scene,at,result:r}
    const text=(r.lines||[]).join('\n')
    const local4b=getLocalTalkTask().status(),delta=local4b.requests-before
    return{ok:delta>0&&local4b.last?.stopConfirmed===true,silent:r.silent,discarded:!!r.sceneChanged||local4b.last?.discarded===true,reason:r.reason,
      modelCallsDelta:delta,lines:r.lines?.length||0,textSha256:require('node:crypto').createHash('sha256').update(text).digest('hex'),
      traceId:r.traceId,local4b,historyWritten:false,paidCalls:0}
  }
  if(cmd==='active-output'){
    const p=activeDiagnostic
    if(!p||p.role!==curRoleId()||p.scene!==chatterSceneKey()||Date.now()-p.at>120000||p.result.silent)return{ok:false,reason:'no-material'}
    const result=await sayNarration(p.result.lines[0],{speech:false,source:'diagnostic',traceId:p.result.traceId,diagnosticOnly:true})
    activeDiagnostic=null
    return{displayed:result?.displayed===true,seq:result?.seq||0,speech:false,reason:result?.reason,historyWritten:false,paidCalls:0}
  }
  if(['active-playback','active-playback-fail','active-playback-interrupt'].includes(cmd)){
    const gate=activeExpressionGate()
    if(!gate.ok)return{ok:false,reason:gate.why}
    if(cfg().readReply===false||cfg().chatterVoiceOn===false)return{ok:false,reason:'voice-off'}
    const file=require('node:path').join(process.env.LOCALAPPDATA,'ryza-assistant-app/vision-trial/diagnostics/local-audio-validation.wav')
    if(!fs.existsSync(file))return{ok:false,reason:'provider-unavailable'}
    const traceId='diagnostic:'+require('node:crypto').randomUUID()
    const url=require('node:url').pathToFileURL(cmd==='active-playback-fail'?file+'.missing':file).href
    const result=await require('../petBridge').diagnosticSay({script:'本地声音出口验证。',speech:true,vol:0.35,awaitDisplay:true,source:'diagnostic',traceId,diagnosticAudio:url})
    if(cmd==='active-playback-interrupt'){
      await new Promise(r=>setTimeout(r,400))
      require('../petBridge').bcastCmd({kind:'diagnostic-stop',seq:result.seq})
    }
    return{seq:result.seq,displayed:result.displayed,traceId,historyWritten:false,paidCalls:0}
  }
  return{ok:false,reason:'unknown-command'}
}
const ctxBudget = require('./context')
const watch = require('./watch')
// 0.34.0 陪看字幕：OCR 读屏幕字幕 → 白板 → 每轮拼进提示词（DeepSeek 无视觉时的唯一「看得到」通路）
const screenTextMod = require('./screentext')
const remote = require('../remote')
const { langMismatch, subtitleTarget, dedupeRepeated } = require('./subtitle')
// 0.45.98 台词出口统一清洗：模型会照抄账本里的「（QQ）」前缀与括号译文，
// 气泡/朗读/QQ 发送都要先剥干净（用户 11-02：TTS 中日各念一遍、QQ 上带 QQ 两个字母）。
const replyText = require('../../shared/reply-text')
const alarmsMod = require('./alarms')

/**
 * 0.34.0 陪看字幕实例（OCR 读字幕 → 白板 → 提示词）。
 * 提示词侧有两条链路（伴侣面板的 systemPrompt / 助手核心的 buildSystem），两边都要挂。
 */
const screenText = screenTextMod.create({ cfgGet: () => cfg(), log })
function attachScreenText () {
  try {
    require('../assistant').setLiveContext(() => cfg().desktopAwarenessOn ? '' : screenText.render(), () => screenText.commit())
  } catch (e) { log('[screentext] 挂白板失败：' + (e && e.message)) }
}
attachScreenText()

/* ---------------- 0.46.28 她自己的生活线 + 作息 + 关系仪式感 ----------------
 * 用户 11-03「还有什么补充才能更像活着的」四件套：
 * ① 生活线 goals（周~月尺度的叙事弧：她自己的目标会宣布/推进/卡住/完成）
 * ② 她自己的作息（深夜会困、有自己的睡眠时段，主动开口全停；世界观的第 9 条）
 * ③ 记忆模糊语气（低权重记忆用「我印象里…来着」提起，见 systemPrompt 记忆段）
 * ④ 仪式感（相识第 N 天 + 周日晚的本周回顾）
 * assistant 链路（桌宠聊天框走的就是它）经 setLifeBlocks 每轮现算注入。 */
const dailyState = require('./daily-state')
const userEvents = require('./userEvents') // 0.94.0 T 线二：他正在做的事（阶段理解，回来≠完成）
const goalsMod = require('./goals')
const selfMod = require('./self')
const openLoops = require('./openLoops')       // 0.62.4 P0-1 未闭环事项回访
const preoccupation = require('./preoccupation') // 0.74.0 缝② 「此刻心里惦记什么」实时层
const backchannel = require('./backchannel')   // 0.62.4 P0-2 打字中的微反应

/* Resolve one exact role/workspace before reading its life. character.get(id)
 * falls back to the active card, so it cannot validate an explicit role ID. */
function lifeScopeFor (roleId) {
  try {
    const active = character.get() || {}
    const id = roleId == null || roleId === '' ? String(active.id || '') : String(roleId)
    const card = (character.list() || []).find(c => c && String(c.id || '') === id)
    if (!id || !card) return null
    const workspace = require('../assistant').workspaceDirFor(id) || ''
    if (!workspace) return null
    return { roleId: id, card, workspace,
      active: String(active.id || '') === id && curWsDir === workspace }
  } catch { return null }
}
const goalsByWorkspace = new Map()
function goalsForWorkspace (workspace) {
  if (!workspace) return null
  if (!goalsByWorkspace.has(workspace)) {
    goalsByWorkspace.set(workspace, goalsMod.createGoals({ wsDir: workspace, log: (m) => log(m) }))
  }
  return goalsByWorkspace.get(workspace)
}
function getGoals (roleId) {
  const scope = lifeScopeFor(roleId)
  return scope ? goalsForWorkspace(scope.workspace) : null
}
function goalsForToolContext (context) {
  // Only an omitted context means an explicit current-UI call. A tool context
  // with a missing/empty/deleted role must never fall back to the active card.
  if (context === undefined) return getGoals()
  if (!context || typeof context.roleId !== 'string' || !context.roleId) return null
  return getGoals(context.roleId)
}
function goalAdd (a, context) { const g = goalsForToolContext(context); return g ? g.add(a || {}) : { ok: false, error: '目标角色不存在或工作区未就绪' } }
function goalProgress (a, context) { const g = goalsForToolContext(context); return g ? g.progress(a || {}) : { ok: false, error: '目标角色不存在或工作区未就绪' } }
function goalClose (a, context) { const g = goalsForToolContext(context); return g ? g.close(a || {}) : { ok: false, error: '目标角色不存在或工作区未就绪' } }
function goalList (context) {
  const g = goalsForToolContext(context)
  if (!g && context !== undefined) throw new Error('目标角色不存在或工作区未就绪')
  return g ? g.listRaw() : []
}

/* 0.74.0 缝②：她此刻心里惦记什么——三路数据源（进行中活动/她自己刚说过
 * 的旁白/carry/goals）拼成第一人称实时心事块。聊天（assistant pushNotice）
 * 和自语（chatter decide）都吃这一份，她回话才能「接着自己过日子说」，
 * 而不是只对输入做反应。 */
function preoccBlock (now, userText) {
  const t = now || Date.now()
  const o = { now: t }
  /* 0.82.0 活动投影优先（任务书阶段 2）：她手上具体在做什么、做到哪、下一步——
     小屏写作和自主活动写进同一份投影，聊天/心事/自语都读它，不再各说各的。
     旧行为（autonomy running 布尔）只在投影缺失时兜底。 */
  let actBlock = ''
  try {
    const p = activity.current(curWsDir)
    if (p && p.status === 'running') o.running = true
    // 投影里已经有「刚做完什么」的话，就不再喂同一件事的旁白（避免同一句心事说两遍）
    if (p && p.status === 'done' && t - (Number(p.updatedAt) || 0) < 2 * 3600 * 1000) o.skipNarration = true
    /* 0.88.0 R6 话题相关门：他这句跟手头的事无关时，项目素材不进聊天上下文。
       4B 实锤「在场即使用」——「别硬提」的措辞护栏压不住小模型，聊午饭也硬塞《窗台上的灰》。
       不是封口：通用问法（稿子/写到哪/那篇…）或标题任一词出现，门都开（subject.relates）。 */
    let related = true
    if (userText) {
      try {
        const pj = getProjects()
        const ap = (pj && pj.active) ? pj.active() : null
        related = subjectMod.relates(userText, subjectMod.snapshot({ project: ap, now: t }))
      } catch { }
    }
    if (related) actBlock = activity.blockOf(p, { now: t })
  } catch { }
  if (!actBlock) {
    try { const st = autonomyInst ? autonomyInst.status() : null; o.running = !!(st && st.running) } catch { }
  }
  if (!o.skipNarration) {
    try { o.narration = inner.narrationRecent(3, 2 * 3600 * 1000, { src: 'autonomy' }) } catch { }
  }
  try { o.carry = autonomy.readCarry(curWsDir) } catch { }
  try { const g = getGoals(); o.goals = g ? g.listRaw() : [] } catch { }
  const pre = preoccupation.blockOf(o)
  /* 0.83.0 阶段 3：候选台账里的「可提之事」（活动做完 / 问了没答）。
     它不是待办清单，也绝不催问——措辞里写死了「最多提一件、不提也不记仇」。
     即时反应类（回来/离开）不进这里，它们有自己的出口（nudgeTimer / pendingBlock 短窗）。 */
  let pending = ''
  try { pending = expression.pendingBlock({ now: t, max: 2 }) } catch { }
  return [actBlock, pre, pending].filter(Boolean).join('\n')
}

/** 每轮现算的生活线段。周日晚额外带本周回顾（事件账本近 7 天挑有内容的） */
function lifeBlocksNow (roleId, userText) {
  const now = Date.now()
  const scope = lifeScopeFor(roleId)
  if (!scope) return {}
  const { card: ch, workspace: ws, roleId: id } = scope
  const blocks = { bodily: dailyState.block(now) }
  // These live singletons belong to the active workspace. An inactive Session
  // can read its persisted life, but must not inherit another role's live state.
  if (scope.active && nudgeRec && nudgeRec.workspace === ws) {
    blocks.userPresence = sleepPolicy.block(nudgeRec, now)
  }
  try { if (scope.active) {
    const a = getDesktopAwareness()
    a.onUserText(userText)
    blocks.desktopActivity = a.block({ roleId: id, userText })
  } } catch { }
  try {
    if (scope.active && typeof getRoleAway === 'function') {
      const ln = require('./lifeNarrative')
      const ra = getRoleAway()
      const proj = ln.project({
        roleId: id,
        now,
        roleAwayStatus: ra.status(),
        resumeEvent: ra.resumeEvent(id),
        plan: ra.planNow(id),
        userSleepActive: typeof sleepQuietNow === 'function' ? sleepQuietNow() : false,
        userSpokeText: userText,
        dailyPhase: dailyState.phase(now)
      })
      const lb = ln.lifeBlock(proj)
      if (lb) blocks.lifeNarrative = lb
      if (proj.suppressDeskActivity) delete blocks.desktopActivity
    }
  } catch { }
  try {
    Object.assign(blocks, require('./continuityContext').select({ workspace: ws, roleId: id, query: userText, spaceDir: dpSpaceDir(ws), now }))
  } catch { }
  const days = dailyState.daysTogether(ch.createdAt, now)
  if (days > 0) {
    blocks.days = '【你们认识第 ' + days + ' 天】' +
      (dailyState.isMilestone(days)
        ? '今天是整日子（相识 ' + days + ' 天）——值得记一天，自然地提一句就行，别太隆重。'
        : '')
  }
  try { const g = goalsForWorkspace(ws); if (g) blocks.goals = g.promptBlock() } catch { }
  /* 0.94.0（T 线二）：他正在做的事（原话/渠道/阶段/经过时间）直接进生产上下文——
     不再只给「他离开了一会儿」。没有在案事件时返回空，不占预算。 */
  try {
    const ue = userEvents.block(ws, now)
    if (ue) blocks.userEvent = ue
  } catch { }
  /* 0.95.0（触摸返工 F1/D 线）：近期身体事实——多轮可取、有时效、按角色隔离。
     不走 pushNotice（8 条上限、取后清空，隔轮追问「刚才碰哪里」就失忆——
     0.94.1 现场实锤）。空窗返回空串，不占预算不虚构。 */
  try {
    const touchFacts = require('./touchFacts')
    const tb = touchFacts.block(ws, { now })
    if (tb) blocks.touchFacts = tb
  } catch { }
  /* 0.46.74 刚说过镜子（回复链）：复读硬闸只挂在主动开口/chatter 链路，回复链
     一直没有（链路×2 老坑）。11-08 实锤：10:52 她主动「おはよう、ちゃんと休めた
     みたいだね…」迎他回来，10:56 他回「早上好啊」，回复第一句还是
     「おはよう。……よく眠れた？」——同一段问候 4 分钟内说两遍。
     0.46.75 追加：recentVoices 收入 reply（assistant 链同步记账）——同日 13:24/13:25
     他连发两条消息，第二条回复把第一条的开头内容几乎原样又讲了一遍。 */
  try {
    const rv = scope.active ? (inner.recentVoices(4, 30 * 60 * 1000) || []).map((s) => String(s || '').trim()).filter(Boolean) : []
    if (rv.length) {
      blocks.justsaid = '【你最近几分钟内说过的话——主动搭话、自言自语、和你上一条回复的原文（历史话语，不证明他此刻的位置或是否听见）】\n' + rv.join('\n') +
        '\n硬规则：回复的第一句绝对不要再问候（早安/午安/晚安/おはよう），也不要换个说法复述上面任何一句——尤其不许把你上一条回复已经说过的话再讲一遍。他连着发消息就是在跟你连续聊天：每条回复都只接他这条新消息的增量，像接话头，不像重新开场。' +
        '\n另外：你问过他、他还没答的问题最多追问一次，别每条回复都追着同一个问题问（11-08 下午实锤同一个问题连问三遍）。问之前先看一眼上面你自己的原话——你说过「还没问过」时，先确认自己是不是其实已经问过了。'
    }
  } catch { }
  const d = new Date(now)
  if (d.getDay() === 0) {
    try {
      const out = []
      if (ws) {
        for (let i = 0; i < 7 && out.length < 10; i++) {
          const dt = new Date(now - i * 86400000)
          const ds = dt.getFullYear() + '-' + String(dt.getMonth() + 1).padStart(2, '0') + '-' + String(dt.getDate()).padStart(2, '0')
          let evs = []
          try { evs = selfMod.readEvents(ws, ds) } catch { }
          for (const e of evs) {
            if (!e || !e.text) continue
            if (!['watch', 'memory', 'dream', 'study', 'nudge', 'welcome'].includes(String(e.kind))) continue
            out.push(String(e.text).slice(0, 80))
            if (out.length >= 10) break
          }
        }
      }
      if (out.length >= 3) {
        blocks.week = '【本周回顾（周日，你和他一起过的一周）】\n' + out.join('\n') +
          '\n今晚自然地聊起这一周，挑你印象最深的，别念清单。'
      }
    } catch { }
  }
  return blocks
}
function attachLifeBlocks () {
  try { require('../assistant').setLifeBlocks(lifeBlocksNow) } catch (e) { log('[life] 挂生活线失败：' + (e && e.message)) }
}
attachLifeBlocks()

/* ---------------- 0.18.0 M3 · 屏幕监控陪伴（可开关，默认关） ----------------
 * 周期截主屏 → 视觉模型按人设判断 → 限频 → pet_say 气泡+语音（复用桌宠发声链路）。
 * 纯逻辑在 watch.js，这里只做 Electron 注入（截屏/人设/全屏判定/模型配置）。 */
// 0.18.0 第二批：Spine 动作清单缓存（渲染层上报；charId 变了就作废）
const animCache = { charId: '', list: [], at: 0, requestedAt: 0 }

/* 0.42.0 · 开口节奏器：三条主动通道（看屏搭话 / 碎碎念 / 她自己待着）共用一个实例。
 * 以前每路一套自己的闸，结果同一分钟里三路撞车、然后整小时无声。
 * 现在只有一个旋钮：每小时大约主动开口几次。 */
let rhythmInst = null
function getRhythm () {
  if (rhythmInst) return rhythmInst
  // 0.45.14 当日开口状态跨重启：存 userData 下一个小 JSON，启动时恢复
  const fsMod = require('node:fs')
  const pathMod = require('node:path')
  const rhythmFile = pathMod.join(require('electron').app.getPath('userData'), 'rhythm-state.json')
  rhythmInst = rhythm.createRhythm({
    cfgGet: () => cfg(),
    awake: () => userAwakeNow(),
    log: (m) => log(m),
    // 0.81.0：沉默不再记冷落 → snubStreak 恒为 0，这条「被晾→少主动凑」实际不再生效。
    // 保留接口是为了旧存档（迁移前可能还有值）与 rhythm 的既有契约不被破坏；
    // 以后要做「少主动凑」，应该由明确的负面互动（displeasure）驱动，而不是沉默。
    snubStreakOf: () => { try { return inner.snubStreakNow() } catch { return 0 } },
    persist: {
      load: () => { try { return JSON.parse(fsMod.readFileSync(rhythmFile, 'utf8')) } catch { return null } },
      save: (o) => { try { fsMod.writeFileSync(rhythmFile, JSON.stringify(o), 'utf8') } catch { } }
    }
  })
  rhythmInst.start()
  return rhythmInst
}

let watchMod = null
let desktopAwarenessInst = null
const desktopVisionLive = require('./desktopVisionLive')
function getDesktopAwareness () {
  if (desktopAwarenessInst) return desktopAwarenessInst
  desktopAwarenessInst = require('./desktopAwarenessHost').create({
    cfgGet: cfg, role: () => String(character.get()?.id || ''),
    audit: e => {
      desktopVisionLive.record(e)
      if(['activity','vision-accepted'].includes(e.event))chatterInst?.poke?.(String(e.segment||'')+':'+String(e.scene||e.activity||''))
    },
    fullscreen: require('../fullscreen'), inputSource: inputSource.singleton,
    bus: require('./inferBus').singleton, screens: require('./screens'),
    hashImage: require('../image-hash').hashOfDataURL,
    readOcr: async o => { const r = await screenText.once({ automatic: true, ...o }); return r.ok ? r.text : '' },
    clearOcr: () => screenText.clear(),
    powerMonitor: require('electron').powerMonitor,
    gameMode: () => { try { return require('../gameMode').state().on } catch { return false } },
    knownGames: () => [...gameExeSet()], sleeping: sleepQuietNow
  })
  return desktopAwarenessInst
}
function desktopVisionLiveStatus () {
  const c = cfg()
  return { ...desktopVisionLive.snapshot(), awareness: desktopAwarenessInst?.status() || null,
    config: Object.fromEntries(['watchEnabled', 'desktopAwarenessOn', 'desktopAwarenessVisual', 'desktopAwarenessTrialOn', 'desktopAwarenessTrialId', 'desktopAwarenessPaused', 'desktopAwarenessGameCpuTrial'].map(k => [k, c[k] ?? null])) }
}
async function desktopVisionControl (cmd) {
  if (cmd === 'trial-status') return desktopVisionLiveStatus()
  if (cmd === 'trial-metrics') return getDesktopAwareness().trialMetrics()
  if (cmd === 'trial-pause' || cmd === 'trial-resume') {
    patchCfg({ desktopAwarenessPaused: cmd === 'trial-pause' })
    await getDesktopAwareness().reconfigure()
    return desktopVisionLiveStatus()
  }
  if (cmd === 'trial-context') {
    const a = getDesktopAwareness(), roleId = String(character.get()?.id || '')
    const selected = a.block({ roleId, userText: '刚才屏幕上看到什么？' })
    const unrelated = a.block({ roleId, userText: '午饭吃什么？' })
    const sessionModule = await import(require('node:url').pathToFileURL(require('node:path').resolve(__dirname, '../../assistant/core/core/session.js')).href)
    const session = Object.create(sessionModule.Session.prototype)
    session.role = { id: '__desktop_diagnostic__', name: 'Local diagnostic', persona: '', worldInfo: [], tools: [], replyLang: 'auto' }
    session.history = []
    session.provider = { chat: async request => ({ paidCalls: 0, requestSystemSha256: require('node:crypto').createHash('sha256').update(request.messages[0].content).digest('hex'),
      hasDesktopActivity: request.messages[0].content.includes('近期桌面活动候选'), hasLocalVision: request.messages[0].content.includes('local-vision'), hasImage: /data:image\//.test(request.messages[0].content) }) }
    const system = session.buildSystem('刚才屏幕上看到什么？', { desktopActivity: selected })
    const capture = await session.provider.chat({ messages: [{ role: 'system', content: system }, { role: 'user', content: '刚才屏幕上看到什么？' }] })
    return { ...capture, selectedLocalVision: selected.includes('local-vision'), unrelatedEmpty: !unrelated, productionContextMethod: 'Session.buildSystem',
      diagnosticOnly: true, normalSendExecuted: false, historyWritten: false, currentHost: true, userProviderUnchanged: true }
  }
  return { ok: false, reason: 'unknown-command' }
}
function getWatch () {
  if (watchMod) return watchMod
  watchMod = watch.createWatch({
    autoAwareness: getDesktopAwareness,
    cfgGet: () => cfg(),
    cfgPatch: (p) => patchCfg(p),
    rhythm: getRhythm(),
    /* 0.88.0 R4：问候作用面的消费者——他说过「不用每次打招呼」时，欢迎/早安收着 */
    prefGate: (scope) => {
      try {
        const pf = require('./interactionPref')
        let gaming = false
        try { gaming = !!spark.readGates().gameOn } catch { }
        return pf.allows(curWsDir, scope, Date.now(), { scene: pf.sceneNow({ gaming }) })
      } catch { return { level: 'normal', mul: 1, scene: 'any' } }
    },
    // 0.58.2 合流：搭话合成一条线之后，看屏只看见不开口（note 照旧进记忆）
    mute: () => { try { return talkFreeNow() } catch { return false } },
    // 0.54.4 问候互斥：watch back 与 nudge 欢迎回来共享一本账
    recentWelcome: () => welcomeGreetAt,
    markWelcome: () => { welcomeGreetAt = Date.now() },
    // 0.18.0 M9 时间观念：系统空闲秒数（键鼠无输入），时间事件判定的唯一信号
    idleSec: () => {
      try { return inputSource.idleSec() } catch { return -1 }
    },
    shoot: async () => {
      // 0.46.38 多屏拼图：以前 cua._shoot 只截主屏——游戏开在副屏时她等于看不见。
      // captureAll 全部显示器拼一张（比逐屏问省请求，兼容 watch 的 dataURL 形状）。
      const cap = await require('./screens').captureAll({ maxWidth: 1280, quality: 75 })
      return { image: 'data:image/jpeg;base64,' + cap.jpeg.toString('base64') }
    },
    chat: async ({ messages, automatic }) => {
      const c = cfg()
      if (automatic && c.desktopAwarenessOn) return { content: '' }
      /* 0.78.1 游戏期云看（卡顿元凶根治）：全屏时跳过本地视觉+本地判读，直接云端原图。
       * 本地推理会在游戏正在吃的 GPU 上跑（11-16 StarRail 期 8/8「看屏→游戏丢前台」
       * 配对实锤：每次看屏后 18~81 秒内游戏必掉出全屏判定），0.76.0 驻留闸管的是
       * 「驻留模型别加载」，管不到这次一次的看屏推理——所以必须在看屏链上单独闸。 */
      const gaming = (() => { try { return require('../fullscreen').isFull() } catch { return false } })()
      let msgs = messages
      if (!gaming) {
        // 0.46.38 「看」切本地视觉：图先由本机 Ollama 转文字描述，云端只收文字做判断——
        // 省图片 token、截图不出本机；本地视觉没接上时回退原图（deepseek-flash 2026-10 起有视觉，兜底不哑）。
        const lv = await require('./watchVision').localizeImages(messages, require('./vision'), (m) => log(m))
        if (automatic && cfg().desktopAwarenessOn) return { content: '' }
        msgs = lv.messages
        // 0.64.3 判读也切本地优先（镔 19:13「调用本地模型的话，看屏这些也可以解锁限制」）：
        // 本地在线 → 判读零云端成本，看屏不再烧钱；本地不在线/失败/空回复 → 回退云端原图判读，绝不哑。
        if (talkFreeNow()) {
          try {
            const r = await chatForWatch({ messages: msgs, temperature: 0.8 })
            if (r && r.content) return r
            log('[watch] 本地判读空回复，回退云端')
          } catch (err) {
            log('[watch] 本地判读失败，回退云端：' + ((err && err.message) || err))
          }
        }
      } else {
        log('[watch] 游戏期云看（跳过本地视觉/判读，不跟游戏抢 GPU）')
      }
      if (automatic && cfg().desktopAwarenessOn) return { content: '' }
      return llm.chatStream({
        baseUrl: c.apiBaseUrl, apiKey: c.apiKey, model: c.apiModel,
        messages: msgs, temperature: c.temperature != null ? c.temperature : 0.8
      })
    },
    // 语言跟设置走：getContext 带上 replyLang（watch 内做语言要求注入+守卫纠正）+ 用户资料
    getContext: () => {
      try {
        return {
          ...(require('../assistant').getContext() || {}),
          replyLang: cfg().replyLang || 'zh',
          userProfile: userProfileText(),
          // 0.23.0 补丁⑪：记忆/自我层/风格/最近聊天（与主聊天链路同源），watch 两条链路都注入
          sharedBlock: watchSharedBlock()
        }
      } catch { return { replyLang: cfg().replyLang || 'zh', userProfile: userProfileText() } }
    },
    // 0.45.44：距主人上次说话多久（刚聊完别插嘴——气泡「一句话也没落我这边」像独立的人）
    lastTalkAgo: () => {
      try { return Date.now() - (Number(inner.state().lastTalkAt) || 0) } catch { return Infinity }
    },
    // 反馈走 petBridge pet_say：与工具同一条链路，气泡+朗读都由 petHosted 渲染层执行（防双声道）
    // 字幕（subLang）走异步补丁：先开口，翻译回来再换气泡文字（0.18.0 修正）
    say: (text) => sayProactive(text, { kind: 'watch' }),
    userFacts: () => { const f=getPresence().get(); return {sleeping:f.sleeping,returnSignal:f.returnSignal,lastUserAt:f.lastUserAt,workspace:curWsDir} },
    // 0.45.0 悄悄观察：看屏时不管说不说，一行「看到了什么」进她的记忆流
    observe: (text) => { try { inner.noteObserve(text) } catch { } },
    isFullscreen: () => { try { return require('../fullscreen').isFull() } catch { return false } },
    // 0.35.0：人不在就跳过这一轮（截图也不截，省钱也省心）
    presence: presenceState,
    log: (m) => log(m)
  })
  watchMod.schedule()
  return watchMod
}

/* ---------------- 0.18.0 第一批 · 闹钟 → 0.47.1 约定看情况（§1.0 底层要求落地方） ----------------
 * 主人 11-08 拍板：「闹钟这种是个弱智设计」「所有类似的定时硬触发设计都不该有」——
 * 人是多变的，计划赶不上变化；到点该不该提、怎么说，要看他此刻的状态，不是计时器说了算。
 *
 * 新语义：闹钟到点不再直接开口（不弹气泡、不发通知、不强制说话），
 * 只是把「有个约定到点了」这件事递给两个判断者：
 *   ① chatter decide（rhythm 一本账）——她想起来，看情况决定提不提、怎么提；
 *   ② 回复 [ctx]——他正好在说话时可以自然接上。
 * 窗口内一直没机会说（到点 + 30 分钟）→ 进念头池（noteSuppress，日记「想说说没说」），不再补发。
 * 红线：开口只能走 rhythm 一本账（§5 红线），duePlan 只供料、不开新出口。 */
/* 0.83.0 阶段 3：约定到点收编进表达候选台账（原来 duePlan 是这份台账的「野生版」：
 * 自己一套 {id,time,label,lateMin,at,expiresAt,consumed}，字段与 expression 不兼容，
 * 于是「这件事说没说过」在桌面/聊天/QQ 各记一套）。现在只登记候选，
 * 字段统一为 id/sourceAt/expiresAt/intent/evidence，消费与过期都走同一套规则。
 * 红线不变：开口只能走 rhythm 一本账（§5 红线），候选只供料、不开新出口。 */
let alarmsModInst = null

/** 到点入账（alarms tick 的 onFire 回调） */
function setDuePlan (a) {
  const at = Number(a.scheduledAt) || Date.now()
  const ev = [
    { label: '你们约好了', value: a.time + (a.label ? '「' + a.label + '」' : ''), at, source: '约定' }
  ]
  if (Number(a.lateMin) > 0) ev.push({ label: '已经迟了', value: Number(a.lateMin) + ' 分钟', at, source: '约定' })
  try {
    expression.raise({
      id: 'due:' + String(a.id || a.time) + ':' + at.toString(36),
      kind: 'due',
      sourceAt: at,
      // 显式有效期：闹钟可能延迟触发（lateMin），从「现在」算 30 分钟，超时咽回去
      expiresAt: Date.now() + 30 * 60 * 1000,
      evidence: ev,
      data: { alarmId: String(a.id || ''), time: String(a.time || ''), label: String(a.label || ''), lateMin: Number(a.lateMin) || 0 }
    })
  } catch (e) { log('[alarms] 候选登记失败：' + (e && e.message)) }
  log('[alarms] 到点 → 表达候选（看情况，不硬响）：' + a.time + (a.label ? ' · ' + a.label : '') + (a.lateMin ? '（迟 ' + a.lateMin + ' 分）' : ''))
}

/** 供 decide / 回复注入的约定块。mode='reply' 时顺手结算（他已经在线上，这轮不给下轮 nag）。 */
function duePlanBlock (mode) {
  let cand = null
  try { cand = expression.due({ kinds: ['due'], limit: 1 })[0] || null } catch { }
  if (!cand) return ''
  const d = cand.data || {}
  if (mode === 'reply') {
    // 「注入过一次」按说过算：同一件事不在下一轮重复提醒（跨渠道只处理一次的最小实现）
    try { expression.settle({ id: cand.id, status: 'said', by: 'chat', why: 'injected' }) } catch { }
  }
  const late = Number(d.lateMin) > 0 ? ('，已经迟了 ' + d.lateMin + ' 分钟') : ''
  return '你和他之前约好了 ' + (d.time || '') + ' 的事' +
    (d.label ? '：「' + d.label + '」' : '') + late + '。' +
    '现在到点了。先看他此刻的状态和这件事的实际进度：已经做了/计划明显变了/他正埋头要紧事——就当没这一茬，别提；' +
    '要提就像人随口提醒那样说一句（不是报时、不是播报闹钟），三句以内；聊天里能自然接上就接，接不上就算了。'
}

/** 过期扫账：窗口内一直没说出口 → 进念头池（日记「想说说没说」），这条约定就翻篇。
 *  0.83.0 起同时充当候选台账的全局清扫器（nudge tick 30s 一次，别再加一个定时器）。 */
function sweepDuePlan () {
  let gone = []
  try { gone = expression.sweep({}) } catch { }
  for (const c of gone) {
    if (c.kind !== 'due') continue
    const d = c.data || {}
    const want = '「' + (d.label || d.time) + '」到点了，一直没找着合适的口气提醒他'
    try { inner.noteSuppress(want) } catch { }
    log('[alarms] 约定过期咽回去：' + want)
  }
}

/* ---------- 0.81.0 阶段 1：冷落嘀咕链已删除 ----------
 * 这里原本是 0.46.33 的「被晾嘀咕」：inner.sweepSays 判定他人在电脑前没接话，
 * 就 LLM 现生成一句自我安慰（SNUB_FALLBACK 兜底池 + snubLine + onSnubbed），走 narration 通道。
 * 任务书阶段 1 撤掉它的三个理由：
 *   ① 产生它的判定（沉默扣账）已经删除——普通未回应不扣关系分；
 *   ② 它是「过期表达补演」：半小时后忽然嘀咕一句「……返事、ないな」，比不说更像机器；
 *   ③ 它的唯一调用方是 inner 的 ctx.onSnubbed 回调，回调整条已无触发点（死链）。
 * 情绪仍在，但只由**明确的互动**驱动：被扔（noteAttention throw）、被批评（rebuke → displeasure）、
 * 被要求安静（hush → 静默窗口）。要走「她自己消化」的表达，应该由阶段 3 的候选链带事件来由地发起，
 * 而不是从「他没理我」这个推测里长出来。
 */
/* 0.76.0 缝②「惦记」实时层（missing.js）：离开被注意到、回来有反应、分离挂账 mood。
 * 0.83.0 阶段 3 起，missing 只是**事件源**：它不再产出台词，离开/回来都登记成
 * expression 候选；说不说、说什么由统一裁决 + 带证据的生成链决定。 */
let missingInst = null

/** 活动投影里「这期间她在做什么」的短证据（给回来候选用；过期投影不冒充当下） */
function activityEvidence (now) {
  try {
    const p = activity.current(curWsDir)
    if (!p || !p.activityId) return null
    const upd = Number(p.updatedAt) || 0
    if (!upd || now - upd > 6 * 3600e3) return null
    const label = activity.KIND_LABEL[p.kind] || String(p.kind || '做自己的事')
    const st = ({ running: '正在做', paused: '停在这里', done: '刚做完', abandoned: '后来放下了' })[p.status] || '在做'
    const work = activity.workProjection(p)
    const prog = String(work ? work.text : ((p.progress && p.progress.text) || '')).trim().slice(0, 160)
    const discussion = activity.workDiscussion(p,{roleId:curRoleId(),workspace:curWsDir})
    const document = require('./workDiscussion').render(discussion,{roleId:curRoleId(),workspace:curWsDir})
    return {
      label: '这期间你在做的事',
      value: label + '（' + st + '）' + (prog ? '，' + prog : '') + (document ? '\n'+document : ''),
      at: upd,
      source: '活动投影',
      workDiscussion: discussion
    }
  } catch { return null }
}

/** Completed saved work is remembered independently of whether anyone is
 * available to hear its return. The existing queue owns retry and deduplication. */
function noteActivityWorkMemory (proj) {
  try {
    if (!proj || proj.roleId !== curRoleId() || memorySources.workspaceOf(proj.workspace) !== memorySources.workspaceOf(curWsDir)) return Promise.resolve({ ok: false, reason: 'stale-activity-scope' })
    const envelope = require('./activityWorkMemory').createEnvelope(proj)
    if (!envelope) return Promise.resolve({ ok: false, reason: 'no-completed-work-source' })
    const request = experienceDistillQueue.enqueue({
      id: envelope.binding.jobId,
      roleId: envelope.binding.roleId,
      workspace: proj.workspace,
      text: envelope.sources[0].text,
      tag: '数字作品完成',
      memorySourceRequired: 1,
      memorySource: envelope
    })
    return Promise.resolve(request).catch(error => {
      log('[activity] 作品记忆待恢复: ' + error.message)
      return { ok: false, reason: 'activity-memory-queue-failed' }
    })
  } catch (error) {
    log('[activity] 作品记忆未提交: ' + error.message)
    return Promise.resolve({ ok: false, reason: 'activity-memory-source-failed' })
  }
}

/** 活动收尾 → 候选（唯一入口：activity.setFinishSink 在 syncInner 里注册） */
function noteActivityDone (proj) {
  void noteActivityWorkMemory(proj)
  const r=require('./activityReturn').raise(proj)
  if(r&&proj.roleId===curRoleId()&&proj.workspace===curWsDir)getChatter().poke(r.id)
  return !!r
}

/** 「她问了、他没答」→ 候选（inner.sweepSays 的回调，不是催问，是当天可提之事） */
function noteUnanswered (p) {
  if (!p || !p.text) return false
  const at = Number(p.at) || Date.now()
  try {
    const r = expression.raise({
      id: 'unanswered:' + at.toString(36) + ':' + String(p.text).slice(0, 12).replace(/\s/g, ''),
      kind: 'unanswered',
      sourceAt: at,
      evidence: [{
        label: '你问过他',
        value: '「' + String(p.text).slice(0, 50) + '」',
        at,
        source: '等待清算（' + Math.round((Number(p.waitedMs) || 0) / 60000) + ' 分钟没答）'
      }],
      data: { text: String(p.text || ''), kind: String(p.kind || '') }
    })
    return !!(r && r.created)
  } catch { return false }
}

/* 0.86.0（第二轮 A1）：在场信号的**唯一取用口**。
   原始三态（present/gaming/away）经 presence.signalReader 显式适配成 missing 认的
   present/away/gaming；无效输入保留上一个有效状态并只诊断一次。
   0.85.0 及之前这里写 presenceState().name —— 字符串没有 .name，永远落回 present，
   离开/回来事件从未成立（新版欢迎因此没有真实事件来源）。 */
/** 0.90.0（DC 任务书 C/DC05）：missing 专用的在场信号——**回来证据分级**。
 *  presence.classify 的 'here' 有两种成色：
 *    interact  = 30 秒内有键鼠 / 5 分钟内说过话 → 'present'（人真的在，可确认回来）
 *    inuse     = 全屏/音频/听感撑住的（挂机连播、挂机游戏过场）→ 'present-weak'
 *  弱证据挡「离开」（0.54.10 用户拍板：看视频手不动也是人在），但**不产生回来**——
 *  16:14/17:25 那两笔凭空回来候选就是弱证据冒充「人回来了」。 */
function missingPresenceSignal () {
  try { return getPresence().get().returnSignal || 'unknown' } catch { return 'unknown' }
}

const readPresenceSignal = presence.signalReader(() => missingPresenceSignal(), (m) => log(m))

function startMissing () {
  if (missingInst) return missingInst
  missingInst = require('./returnEvents').create({
    getFacts: () => getPresence().get(),
    cfgGet: () => cfg(),
    log: (m) => log(m),
    presence: readPresenceSignal,
    evidence: () => getPresence().get(),
    // 离开确认：只挂账 + 登记候选。0.83.0 起不再有那句 30% 概率的固定嘀咕——
    // 「…走了吗。嗯，那我一个人待会儿。」每次一样，且赌概率不是判定；她注意到这件事
    // 就够了，聊天里自然带出来（expression.pendingBlock 的 leave 一档）。
    onLeave: (evt) => {
      const awayAt = Number(evt && evt.awayAt) || Date.now()
      try {
        const st0 = selfMod.getState(curWsDir)
        const m0 = Number(st0.mood)
        if (Number.isFinite(m0) && m0 > 0) {
          const m1 = Math.max(0, m0 + require('./missing').moodDeltaOf(0).leave)
          selfMod.patchState(curWsDir, { mood: m1, moodAt: Date.now() })
          log('[missing] 离开挂账 → mood ' + m0.toFixed(2) + ' → ' + m1.toFixed(2))
        }
      } catch { }
      try {
        expression.raise({
          id: 'leave:' + awayAt.toString(36),
          kind: 'leave',
          sourceAt: awayAt,
          evidence: [{ label: '他离开电脑前了', value: '', at: awayAt, source: '已确认的用户离开声明/锁屏' }],
          data: { awayAt }
        })
      } catch { }
    },
    // 回来确认：mood 回礼（事实） + 登记候选（表达）。台词由 nudgeTimer 消费候选时生成。
    onBack: (evt) => {
      const awayMs = Number(evt && evt.awayMs) || 0
      const awayAt = Number(evt && evt.awayAt) || (Date.now() - awayMs)
      const backAt = Number(evt && evt.backAt) || Date.now()
      try {
        const dlt = require('./missing').moodDeltaOf(awayMs).back
        const st0 = selfMod.getState(curWsDir)
        const m0 = Number(st0.mood)
        if (Number.isFinite(m0) && m0 < 1) {
          const m1 = Math.min(1, m0 + dlt)
          selfMod.patchState(curWsDir, { mood: m1, moodAt: Date.now() })
          log('[missing] 思念回礼 → mood ' + m0.toFixed(2) + ' → ' + m1.toFixed(2) + '（+' + dlt.toFixed(2) + '）')
        }
      } catch { }
      const act = activityEvidence(backAt)
      try {
        const r = require('./returnEvents').raiseBack(expression, evt, act)
        if (r && r.created) log('[expression] 回来候选：离开 ' + Math.round(awayMs / 60000) + ' 分钟' + (act ? '，期间她在' + String(act.value).split('（')[0] : ''))
      } catch (e) { log('[expression] 回来候选登记失败：' + (e && e.message)) }
    }
  })
  missingInst.start()
  return missingInst
}

function getAlarms () {
  if (alarmsModInst) return alarmsModInst
  alarmsModInst = alarmsMod.createAlarms({
    home: character.base(),
    now: () => Date.now(),
    log: (m) => log(m),
    onFire: (a) => {
      // 0.47.1 到点看情况：不再弹气泡/发通知/强制开口（那些是闹钟的仪式感，主人明令不要）。
      // 只把「有个约定到点了」入账，由 chatter decide 和回复 [ctx] 两个判断者看情况消费。
      setDuePlan(a)
    }
  })
  return alarmsModInst
}

/* 模型工具转发（petBridge → alarm_*）：保持与设置页同一条数据 */
function alarmAdd (a) { return getAlarms().add(a || {}) }
function alarmList () { return getAlarms().list() }
function alarmCancel ({ id, time } = {}) {
  const g = getAlarms()
  if (id) return g.remove(String(id)) ? { ok: true, note: '已取消' } : { ok: false, error: '没有这个 id 的闹钟' }
  const t = alarmsMod.parseTime(time)
  if (!t) return { ok: false, error: 'id 和 time 至少给一个（time 形如 07:30）' }
  const target = g.list().find((x) => x.time === alarmsMod.fmtTime(t))
  if (!target) return { ok: false, error: '没有 ' + alarmsMod.fmtTime(t) + ' 的闹钟' }
  g.remove(target.id)
  return { ok: true, note: '已取消 ' + target.time + (target.label ? ' · ' + target.label : '') }
}

let win = null
let genAbort = null // AbortController（这条链的取消句柄，不再充当「聊天中」的唯一信号）
/* 0.86.0（第二轮 A2）：共享聊天生命周期。genAbort 只说明**这一条链**在生成，
   「他正在跟我说话」必须跨入口成立（assistant 聊天窗 + 手机 PWA + QQ 都不经过这里）。
   两个信号取并集，任何一条在忙都算忙——漏接一处也不会退回旧行为。 */
const chatLife = require('./chatLifecycle')
function chatBusy () { try { return chatLife.busy() || !!genAbort } catch { return !!genAbort } }
let overlayBroadcast = null // main 注入：向所有 overlay 广播（桌宠气泡聊天用）/** main 启动时注入，向全部 overlay 窗口广播的通道 */
function setOverlayBroadcast (fn) { overlayBroadcast = fn }
function bcast (ch, data) { if (overlayBroadcast) overlayBroadcast(ch, data) }

/* ---------------- 0.84.0 阶段 4：注意力单一入口 ----------------
 * attention.js 负责「她现在该是听/想/忙/写/休息」，这里只做三件事：
 *   ① 把事实喂进去（他在说话 / 正在生成 / 手上在做什么 / 在休息）；
 *   ② 状态真的变了、且优先级允许时，给渲染层一个动作（nod/think）；
 *   ③ 给对话上下文一行「你此刻在忙什么」——只说有事实的（写作进度/休息），
 *      不说「你在听他说」这种废话（回复时她当然在听）。
 * 不做：不新增调度器、不重写渲染、动作播放仍由渲染层的动作队列决定。 */
const attention = require('./attention')
const attentionState = require('./attentionState')
const attentionRuntime = require('./attentionRuntime')   // 0.88.1 R8-2：唯一写入者（可脱离 Electron 测）
const voiceAttention = require('./voiceAttention')

function attentionFacts () {
  const now = Date.now()
  let lastUserAt = 0
  try { lastUserAt = Number(getPresence().get().lastUserAt) || 0 } catch { }
  let act = null
  try { act = activity.current(curWsDir) } catch { }
  let resting = false
  try { resting = !!(require('./pet').voiceRestState() || {}).asleep } catch { }
  let sleepQuiet = false
  try { sleepQuiet = sleepQuietNow() } catch { }
  /* 0.87.0 B1：她正在出声（这一句还没播完）。以前这一档不存在，
     说到一半时注意力会落到 writing/idle，身体于是随手演一个不相干的动作。 */
  let speaking = false
  try { speaking = !!require('../petBridge').speaking() } catch { }
  return {
    now,
    userSpeaking: false,
    userTalkAgoMs: lastUserAt ? now - lastUserAt : Infinity,
    generating: chatBusy(),
    speaking,
    activity: act,
    resting,
    sleepQuiet
  }
}

/** 注意力运行时：decide → 落快照 → 决定加不加戏（0.88.1 从本文件抽出，见 attentionRuntime.js） */
const attn = attentionRuntime.create({
  attention,
  state: attentionState,
  facts: attentionFacts,
  bcastCmd: (data) => require('../petBridge').bcastCmd(data),
  log
})

/** 只在「状态变了 + 优先级允许 + 冷却过了」时给一个身体动作；其余情况静默 */
function attentionPulse (why) {
  return attn.pulse(why)
}

/** 一轮结束：清掉「上次加过什么戏」的账，下一轮重新判断（否则 thinking 永远被 same-state 挡住） */
function attentionReset () {
  attn.reset()
}

/** 0.88.1 收尾返工：一轮**普通聊天收尾**——只清「加戏账」+ 按当前事实重算快照（不加戏）。
 *  与 attentionReset（硬清空，角色切换/进出游戏/停机才用）的区别：
 *  聊天结束时语音可能还在播、别的轮可能还在途，快照清成默认 idle 就是把
 *  「她正在说话」这个事实也丢了，随机姿态出口会照样放行（已复现）。
 *  这里走 attn.settle()：idle 只能是算出来的结果，不许是收尾默认值。 */
function attentionSettle () {
  return attn.settle()
}

/* 0.88.1 R8-2：语音真正开始 / 播完 / 被打断 / 失败 / 90 秒兜底 → 走同一条重算路径。
   以前语音只更新 petBridge.speaking()，注意力快照停在 idle，动作出口于是照样放行随机姿态。 */
try {
  voiceAttention.wire({ petBridge: require('../petBridge'), pulse: attentionPulse, log })
} catch (e) {
  log('[attention] 语音接线失败：' + String(e && e.message).slice(0, 80))
}

/* 0.86.0（第二轮 A2）：聊天生命周期的两个出口**只在这里落地一次**（实现见 ./chatWiring）。
 * 以前这两件事写在 companion 链的 finally 里，于是只有桌宠气泡这条链会让位/续接；
 * assistant 聊天窗、手机、QQ 完全绕过它。现在谁开始聊天都走同一条事件。
 * resumeSoon 走函数包一层：stageInst 是懒启动的，接事件时可能还不存在。 */
require('./chatWiring').create({
  life: chatLife,
  attentionPulse,
  attentionSettle,
  resumeSoon: (why) => { try { if (stageInst) stageInst.resumeSoon(why) } catch { } },
  log
})

/** 给对话上下文的一行（只在有事实可讲时返回：写东西/忙自己的事/在休息） */
function attentionLineNow () {
  try {
    const f = attentionFacts()
    const r = attn.refresh(f)     // 同一个写入者，但不加戏（这里只是想知道「此刻是什么」）
    if (!r) return ''
    if (!['tooling', 'writing', 'resting'].includes(r.state)) return ''
    return attention.describe(r, { activity: f.activity })
  } catch { return '' }
}

function cfg () {
  const g = store.get() // { global: {...}, displays: {...} } —— companion 配置在 global 下
  if (!g.global.companion) store.patchGlobal({ companion: {} })
  const c = store.get().global.companion || {}
  /* 0.45.39 一次性迁移：0.45.38 把自动音（move/ui/snore）默认关了，但老配置里
     存着旧默认全开数组（设置页任意保存都会把全开写盘），applyPetLook 一进来就
     把代码默认盖掉 → 气泡音照响。这里剥一次；之后用户在设置页勾回来不受影响 */
  if (Array.isArray(c.petSoundKinds) && !c.petSoundKindsMigrated4539) {
    c.petSoundKinds = c.petSoundKinds.filter((k) => k !== 'move' && k !== 'ui' && k !== 'snore')
    c.petSoundKindsMigrated4539 = true
    store.patchGlobal({ companion: c })
  }
  return c
}
function patchCfg (patch) {
  // 0.50.0 本地大模型配置变化即时生效
  if (patch.localLlmOn !== undefined || patch.localLlmUrl !== undefined || patch.localLlmModel !== undefined) {
    try { applyLocalLlm() } catch (e) { log('[localLlm] 重配失败：' + (e && e.message)) }
  }
  // 0.51.0 她的小屏幕开关即时生效（开=建窗/关=拆窗；嘀咕声只是配置，读侧生效）
  if (patch.stageOn !== undefined) {
    try { stage.configure({ stageOn: patch.stageOn }) } catch (e) { log('[stage] 重配失败：' + (e && e.message)) }
  }
  // 0.51.2 小屏幕选显示器：换屏拆窗重建（stage.configure 内处理，开着才动）
  if (patch.stageDisplay !== undefined) {
    try { stage.configure({ stageDisplay: patch.stageDisplay }) } catch (e) { log('[stage] 换屏失败：' + (e && e.message)) }
  }
  /* 0.45.66：换了模型或接口就重新试一次「能不能看图」。
   * visionNoImage 是上次真机发图被 400 之后落的盘，跟着旧模型走的；不清掉的话
   * 主人换成能看图的模型，她还是一辈子走「看不到画面」的文本版眼睛。 */
  const prev = cfg()
  // A -> B -> A settings changes still retire audio prepared under A. A hash
  // comparison at claim time alone cannot observe the intervening withdrawal.
  if (Object.keys(patch).some(key => patch[key] !== prev[key])) narrationPreparation?.invalidate('settings-changed')
  if (Object.keys(patch).some(key => /^(petPaused|autonomyOn|quietOn|autonomyDir|autonomyLevel)$/.test(key) && patch[key] !== prev[key])) autonomyInst?.invalidate()
  if (Object.keys(patch).some(key => /^(petPaused|stageOn|autonomyDir)$/.test(key) && patch[key] !== prev[key])) stageInst?.invalidate('system-paused')
  if (Object.keys(patch).some(key => /^(tts|fish|gsv|sovits|indexTts|readReply|replyLang|subLang|petPaused)/.test(key) && patch[key] !== prev[key])) cancelSpeech('voice-settings-changed')
  const modelChanged =
    (patch.apiModel !== undefined && patch.apiModel !== prev.apiModel) ||
    (patch.apiBaseUrl !== undefined && patch.apiBaseUrl !== prev.apiBaseUrl)
  if (modelChanged && patch.visionNoImage === undefined) patch = { ...patch, visionNoImage: false }
  store.patchGlobal({ companion: { ...prev, ...patch } })
  if (patch.gameExeList !== undefined && patch.gameExeList !== prev.gameExeList) _gameExeCache = { at: 0, set: new Set() }
  if (patch.desktopAwarenessOn !== undefined && patch.desktopAwarenessOn !== prev.desktopAwarenessOn) {
    screenText.stop('自动感知统一调度')
    if (!patch.desktopAwarenessOn && cfg().screenTextOn) screenText.start()
  }
  if (desktopAwarenessInst && Object.keys(patch).some(k => /^(desktopAwareness|watchEnabled|petPaused|visionOn|gameExeList)/.test(k))) desktopAwarenessInst.reconfigure()
  // 语音请求代理设置实时生效（system/direct/自定义规则）
  if (patch.netProxy !== undefined) {
    try {
      const t = require('./tts')
      if (typeof t.setTtsProxy === 'function') t.setTtsProxy(patch.netProxy)
    } catch (err) { log('[companion] 设置 TTS 代理失败:', err.message) }
  }
  // 自设（用户资料）改动即时送进会话提示词
  if (patch.userProfile !== undefined) syncUserProfile()
}

/* ---------------- 自设 · 用户资料（对齐参考项目 settings_screen「称呼与自画像」） ----------------
 * 0.18.0 M8 修正：自设跟角色卡走，不共用（主人 2026-10-25 指出）——
 * 卡上 userProfile 优先（每个角色眼里的你可以不一样），设置页那套只做共用默认兜底（user-profile.js） */

/** @param charId 角色 id；缺省 = 当前角色（character.get() 即当前） */
function userProfileText (charId) {
  let cardUp = null
  try { cardUp = (character.get(charId) || {}).userProfile || null } catch { }
  return userProfileTextOf(cardUp, cfg().userProfile || {})
}

/** 开机/设置变更/切角色时把用户资料同步给助手会话（面板聊天也注入，永远跟当前角色卡走） */
function syncUserProfile () {
  try {
    const a = require('../assistant')
    if (typeof a.setUserProfile === 'function') a.setUserProfile(userProfileText().replace(/^用户资料：/, ''))
  } catch { }
}

/** 旧版 companion memory.json（角色卡目录下）一次性迁入核心账本，迁完改名留档 */
function migrateLegacyMemory (charId) {
  try {
    const f = path.join(character.base(), charId, 'memory.json')
    const old = JSON.parse(fs.readFileSync(f, 'utf8'))
    const events = Array.isArray(old) ? old : (old.events || [])
    if (events.length) {
      const a = require('../assistant')
      for (const ev of events) {
        if (!ev || !ev.text) continue
        try { a.memoryAddFact(charId, ev.text, { cat: ev.cat, importance: ev.importance, source: 'migrated' }) } catch { }
      }
    }
    fs.renameSync(f, f + '.migrated')
    log('[companion] 旧记忆账本已迁入核心账本：', charId, events.length + ' 条')
  } catch { /* 没有旧文件 / 已迁移 */ }
}

/**
 * 自我层上下文（0.20.0）：把角色的工作区、人设、模型配置交给 inner.js。
 * 每个角色一份 self/，切角色等于换一个「她」——绝不能串。
 */
function syncInner (char) {
  if (!char) return
  try { autonomyInst?.invalidate() } catch { }
  try { stageInst?.invalidate('role-switch') } catch { }
  try { dreamRunScope.invalidate() } catch { }
  cancelSpeech('role-scope-changed')
  try { if (blankInst) blankInst.invalidate() } catch { }
  try { if (roleAwayInst) roleAwayInst.onRoleSwitch(String(char.id || '')) } catch { }
  const c = cfg()
  let wsDir = ''
  try { wsDir = require('../assistant').workspaceDirFor(char.id) || '' } catch { }
  const reviewScope = Object.freeze({ workspace: wsDir, roleId: String(char.id || '') })
  curWsDir = wsDir
  try {
    experienceDistillQueue.recover(reviewScope).then((count) => {
      if (count) log('[experienceQueue] 恢复该角色待提炼经历 ' + count + ' 条')
    }).catch((err) => log('[experienceQueue] 恢复失败: ' + (err && err.message)))
  } catch { }
  if (desktopAwarenessInst) desktopAwarenessInst.reconfigure()
  try { getPresence().setContext({ dir: wsDir, roleId: String(char.id || '') }) } catch { }
  // Sleep declarations follow the role/workspace. The legacy global record is never inherited by a new role.
  try {
    if (nudgeRec.workspace !== wsDir) {
      const scoped = loadNudgeRec()
      nudgeRec = scoped || (!nudgeRec.workspace ? nudgeRec : { stage: 0, sleepUntil: 0, sleepArmed: 0, baseAt: 0 })
      nudgeRec.workspace = wsDir
      saveNudgeRec()
    }
  } catch { }
  /* 0.82.0 任务书阶段 2：活动投影按角色绑定 + 启动对账。
     上次进程留下的 running 一律判成 paused（关机期间她没在做事，不许补造经历）；
     reconcile 幂等，切角色时各工作区各对一次账。 */
  try {
    activity.setWsDir(() => curWsDir)
    if (wsDir) {
      // 投影快照丢了但事件流还在 → 先重放回来，再对账
      try { if (!activity.current()) activity.rebuildFromLedger() } catch { }
      const rec = activity.reconcile({ bootAt: BOOT_AT })
      if (rec.changed) {
        log('[activity] 上次残留的活动判为「被打断」：' +
          String((rec.proj && rec.proj.progress && rec.proj.progress.text) || '(无进度)').slice(0, 40) +
          '，离线 ' + Math.round((Number(rec.proj && rec.proj.offlineMs) || 0) / 60000) + ' 分钟')
      }
    }
  } catch (e) { log('[activity] 对账失败: ' + (e && e.message)) }
  /* 0.83.0 阶段 3：表达候选按角色绑定。启动先清扫上次留下的过期候选——
     「过期表达不补演」，重启后更不许把两小时前的欢迎补上。
     活动收尾的候选登记也在这里挂一次（activity.finish 只认这一个 sink）。 */
  try {
    expression.setWsDir(() => curWsDir)
    if (wsDir) {
      const gone = expression.sweep({ now: Date.now() })
      if (gone.length) log('[expression] 启动清掉 ' + gone.length + ' 条过期候选（不补演）')
      activity.setFinishSink((proj) => { try { noteActivityDone(proj) } catch { } })
      // Recover the bounded save→finish-hook crash window using the same work
      // source key; successful/replayed jobs do not create a second experience.
      void noteActivityWorkMemory(activity.current(wsDir))
      activity.setReturnCancelSink((proj,meta) => {
        try { require('./activityReturn').cancel({project:proj,dir:proj.workspace,now:meta?.now,why:meta?.why||'activity-replaced'}) } catch { }
      })
    }
  } catch (e) { log('[expression] 初始化失败: ' + (e && e.message)) }
  try { selfImage.setWsDir(wsDir) } catch { } // 0.61.1 身体感受按角色读触摸流水（余韵）
  // 0.45.69 换角色=换工作区，学习账本也必须跟着换（否则会把上一个角色的学习记录读给这个）
  studyDb = null
  // 上一场没正常收场（程序被关/崩溃）→ 补记一条，别让它凭空消失
  try { sweepDanglingStudy(char) } catch { }
  // 0.45.18/19 需求与项目状态按工作区落盘，换角色就换一份
  try { if (needsInst) needsInst.reset() } catch { }
  try { if (projectsInst) projectsInst.reset() } catch { }
  try { stylePool = wsDir ? styleMod.load(wsDir) : [] } catch { stylePool = [] }
  // 0.78.2 B 招反锚定：few-shot 样本池天然是「过去的她」，会示范力反压提案——
  // 风格段头部挂一行生效修正清单，冲突处以修正为准（style.buildSection 第二参）
  try {
    const _self = require('./self')
    evoCorrections = (dir) => {
      try {
        return (_self.getPersona(dir) || [])
          .filter((p) => p && p.active !== false && p.proposed)
          .map((p) => p.proposed).join('；')
      } catch { return '' }
    }
  } catch { evoCorrections = () => '' }
  inner.setContext({
    wsDir,
    roleId: String(char.id || ''),
    log,
    llmCfg: { baseUrl: c.apiBaseUrl, apiKey: c.apiKey, model: c.apiModel, replyLang: c.replyLang || 'zh' },
    persona: String(char.persona || ''),
    personaName: String(char.name || ''),
    // A personal diary is self-authored writing, with the same local-only 4B
    // publication and stop-proof contract as other writing. It is independent
    // of the stage/curiosity feature switches; explicit pause still applies.
    diaryWriter: args => chatForTalk({ ...args, taskKind: 'writing', writingSource: 'diary' }),
    memoryWriter: args => chatForTalk({ ...args, taskKind: 'writing', writingSource: 'memory' }),
    // 0.21.0：负反馈开关（测试期可关；关了只影响「会不会累加」，已有数值要归零用设置页的回滚/清零）
    feedback: c.feedbackMode === 'off' ? 'off' : 'on',
    // 0.36.0 语义判读开关（默认开；关掉就只按词表认，不再多发请求）
    judgeOn: () => cfg().judgeOn !== false,
    /* 0.83.0 阶段 3：等待清算「他问了没答」不再只是一条只写不读的事件——
       登记成表达候选，聊天里最多自然带一句（不许追问、不许算账）。 */
    onUnanswered: (p) => { try { noteUnanswered(p) } catch { } },
    /* 0.98.6 问了会催：等待链走到催促点 → 宿主生成台词并开口（第一催顺口提醒、
       第二催带点小脾气）。sweep 只负责排程，生成败了不重试（下一拍照常推进）。 */
    onNudge: (p) => { try { announceAskNudge(p) } catch { } },
    // 0.46.33 冷落感知：窗口/开关走设置，场景判定和当场嘀咕由宿主提供
    cfgGet: () => cfg(),
    idleSec: () => {
      try { return inputSource.idleSec() } catch { return -1 }
    },
    exempt: () => {
      try { if (require('../gameMode').isActive()) return true } catch { }
      /* 0.55.0 全屏在看片/打游戏时不算「晾着她」——和游戏模式同一个口径（手不动不等于人不在）。
         这里刻意**不**用整条 inUse：放背景音乐写代码的人仍然该被记冷落，
         否则「一直在放歌」就能把冷落机制永久豁免掉。 */
      try { if (require('../fullscreen').isFull()) return true } catch { }
      try { if (study.active(studySess)) return true } catch { }
      // 0.46.67 晚安静默期不记冷落：她答应过夜里不开口（sleepUntil 挂着），
      // 主人不接话天经地义——11-07 00:04 实锤：静默期内 snub 照判、嘀咕还 TTS 出声
      try { if (sleepQuietNow()) return true } catch { }
      return false
    },
    // 0.81.0 阶段 1：onSnubbed 回调已删除（沉默不再触发任何表达，嘀咕链整条下架）。
    // 第 1 期：归纳/做梦的产出一律进审查队列（唯一收口；没有这个 hook 时 inner 走旧直写兜底）
    enqueueReview: (entries) => reviewEnqueue(entries, reviewScope)
  })
  // 0.22.0 记忆强度每日衰减落盘（两边账本：核心 memoryStore + 桌宠 character/memory）
  try {
    if (!global.__memSweepTimer) {
      let sweptDay = ''
      global.__memSweepTimer = setInterval(() => {
        const d = new Date().toISOString().slice(0, 10)
        if (d === sweptDay) return
        sweptDay = d
        try { memory.decaySweep(char.id) } catch { }
        try { require('../assistant').memoryDecaySweep(char.id) } catch { }
      }, 60 * 60 * 1000)
      try { global.__memSweepTimer.unref && global.__memSweepTimer.unref() } catch { }
    }
  } catch { }
  // 留痕：排障第一现场（自我层有没有绑对角色目录）
  log('[inner] 自我层就绪：' + (wsDir || '（未就绪，稍后重试）'))
}

/** 切换当前角色（形象 + 人格一起切）：主窗、托盘、桌宠共用同一套状态 */
function switchChar (id) {
  try {
    const chars = character.list()
    const i = chars.findIndex((c) => c.id === id)
    if (i > 0) { const [c] = chars.splice(i, 1); chars.unshift(c); character.save(chars) }
    const nc = character.get(id)
    pet.refresh(nc)
    // 切角色 → 自我层跟着换人（日记/状态/事件流都是每人一份）
    syncInner(nc)
    // 自设跟角色卡走：切角色立刻把该卡的用户资料同步给助手会话（面板聊天注入）
    syncUserProfile()
    if (win && !win.isDestroyed()) { try { win.webContents.send('companion:char-switched', nc) } catch {} }
    return nc
  } catch (e) {
    log('[companion] 切换角色失败:', e && e.message)
    return null
  }
}

/** 主窗口（唯一界面）：聊天 / 角色两个视图。「角色管理」与「助手聊天」不再是两个窗 */
let pendingView = 'chat'
function createWindow (view) {
  // 0.22.0 补丁⑥：'settings' = 打开后直接停在「设置」标签（AuraDesk 残留设置窗口已删）
  if (['chat', 'char', 'settings'].includes(view)) pendingView = view
  if (win && !win.isDestroyed()) {
    if (!win.isVisible()) win.show()
    win.focus()
    try { win.webContents.send('companion:view', pendingView) } catch {}
    return
  }
  win = new BrowserWindow({
    width: 560, height: 760,
    minWidth: 420, minHeight: 560,
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    resizable: true,
    show: false,
    skipTaskbar: false,
    title: 'Partner.execute(me);',
    webPreferences: {
      // 本文件在 src/main/companion/ 下，须回跳两级到 src/ 根
      preload: path.join(__dirname, '../../preload/companion.js'),
      contextIsolation: true,
      nodeIntegration: false,
      // 透明窗口被判定遮挡时会节流 rAF，动画卡在第一帧
      backgroundThrottling: false
    }
  })
  win.loadFile(path.join(__dirname, '../../renderer/companion/index.html'))
  // 诊断全链路：加载失败 / preload 报错 / 渲染进程崩溃 / 控制台错误都要留痕
  const wc = win.webContents
  wc.on('did-finish-load', () => {
    log('[companion] 页面加载完成')
    // 渲染层订阅晚于首次广播时也要落到请求的视图
    try { wc.send('companion:view', pendingView) } catch {}
  })
  wc.on('did-fail-load', (_e, code, desc, url) => log('[companion] 页面加载失败', code, desc, url))
  wc.on('preload-error', (_e, p, err) => log('[companion] preload 报错', p, err && err.message))
  /* 0.54.4 崩溃自动恢复：11-10 实锤两次渲染进程 crashed（17:05/19:56，exitCode -1）
     之后窗口就是白板，主进程一切照常——主人看到的是「一片白屏、功能全没了」。
     现在崩了自动 reloadIgnoringCache 拉回来；一小时超 5 次就停手（防崩循环刷屏）。 */
  let crashReloads = []
  wc.on('render-process-gone', (_e, d) => {
    log('[companion] 渲染进程退出', JSON.stringify(d))
    const now = Date.now()
    crashReloads = crashReloads.filter((t) => now - t < 60 * 60 * 1000)
    if (crashReloads.length >= 5) {
      log('[companion] 一小时崩溃超 5 次，停用自动恢复（防循环），需要手动重开面板')
      return
    }
    crashReloads.push(now)
    setTimeout(() => {
      try {
        if (win && !win.isDestroyed()) {
          log('[companion] 崩溃自动恢复：reloadIgnoringCache')
          win.webContents.reloadIgnoringCache()
        }
      } catch (e) { log('[companion] 崩溃恢复失败: ' + (e && e.message)) }
    }, 800)
  })
  wc.on('console-message', (_e, level, message, line, sourceId) => {
    if (level >= 2) log('[companion] 渲染层:', message, '@', sourceId + ':' + line)
  })
  win.once('ready-to-show', () => { log('[companion] ready-to-show'); win.show() })
  // 兜底：ready-to-show 因任何原因不触发（透明窗口首帧异常等）也必须把窗口亮出来
  const ensureShow = () => {
    if (win && !win.isDestroyed() && !win.isVisible()) {
      log('[companion] ready-to-show 未触发，兜底强制显示')
      win.show()
    }
  }
  wc.once('did-finish-load', () => setTimeout(ensureShow, 800))
  setTimeout(ensureShow, 3000)
  // 兜底：透明窗口被判定遮挡时合成上屏会被挂起，定期强制全量重绘。
  // 频率必须很低：invalidate 会整窗重画一次，25fps 连发时 GPU/DWM 被打满，
  // 表现为「开着软件鼠标发飘」（0.5.2 实测 GPU 进程 64%）。1s 一次足够当唤醒信号，
  // 真正的动画帧由渲染层自己的 setInterval 驱动；窗口不可见时直接跳过。
  setInterval(() => {
    try {
      if (win && !win.isDestroyed() && win.isVisible() && !win.isMinimized()) wc.invalidate()
    } catch {}
  }, 1000)
  win.on('closed', () => { win = null })
  log('[companion] 面板已创建')
}

function send (ch, data) {
  if (win && !win.isDestroyed()) win.webContents.send(ch, data)
}

/* ---------------- 提示词组装 ---------------- */

/**
 * 系统提示词（0.21.0 起带预算）：
 *   - 人设 / 语言要求 优先级最高，任何情况下都不截断
 *   - 她的日记按需分级：平时只给摘要，问到过去才给正文（self.promptBlock 里判定）
 *   - 总量封顶 SYSTEM_BUDGET，超了先丢低优先级的（时间、记忆召回）
 * 这里不做「工具说明书按需注入」——companion 链路的工具说明在工具 description 里，
 * 不在 system prompt，那部分是助手面板（core/session.js）的优化点。
 */
/* 0.46.26 12000 → 40000：世界观全文常驻（用户 11-03 拍板「全文常驻」）。
 * 他的世界观 6 条共 2.6 万字 + 人设 4348 + 其余状态段 ≈ 3.5 万字，12000 根本装不下；
 * 有前缀缓存托底（system 是稳定前缀，DeepSeek 缓存命中后输入价大幅降低）。 */
const SYSTEM_BUDGET = 40000

/* 0.45.66 模型有没有视觉能力：决定「她到底能不能看见画面」。
 *
 * 这里踩过一个大坑，记下来别再犯：
 *   0.45.64 我按一份「视觉模型名白名单」判断，deepseek-flash 不在名单里 → 判她看不见，
 *   于是提示词改写成「你看不到画面，别描述视觉细节」、see_screen 工具也剥掉了。
 *   可官方 vision 文档明明写着「deepseek-flash accepts images alongside text」。
 *   实测（tools/vision-probe.js 发一张写着 7392 的探针图）HTTP 200 且准确读出 7392。
 *   也就是说她本来就能看见，是我按瞎的——用户听到的「她说看不到」，是我自己写进
 *   提示词的话，不是模型的能力上限。
 *
 * 所以判断权交给 assistant/modelCaps（那份表 2026-10 已修正，deepseek-flash 有视觉），
 * 再加一层实测兜底：只有真被服务端拒收过图片（probeDenied 落盘）才降级成文字版。
 * 宁可多带一次图被 400 自动去图重试，也不要让白名单过期把她长期按成瞎子。 */
const modelCaps = require('../assistant/modelCaps')
function canSeeScreen (model) {
  try {
    const c = cfg()
    return modelCaps.caps({
      baseUrl: c.apiBaseUrl,
      model: model || c.apiModel,
      visionOn: c.visionOn,
      probeDenied: c.visionNoImage === true
    }).vision
  } catch {
    return true
  }
}

function systemPrompt (char, userText) {
  const c = cfg()
  const sections = []
  sections.push({ key: 'persona', text: char.persona, priority: 100 })
  // 世界书：关键词命中才注入（省 token）
  const q = String(userText || '')
  for (const entry of char.worldBook || []) {
    const kws = String(entry.keywords || '').split(/[,，]/).map((x) => x.trim()).filter(Boolean)
    if (!kws.length || kws.some((k) => q.includes(k))) {
      sections.push({ key: 'world', text: '【世界观设定 · ' + (kws[0] || '常驻') + '】\n' + entry.content, priority: 50 })
    }
  }
  const memText = memory.summaryText(char.id, userText)
  if (memText) sections.push({ key: 'memory', priority: 40, text: '【回忆使用】权重低/久远的回忆，提起来用不确定的语气（「我印象里……来着」）；记不清就承认，别当确定事实断言。\n' + memText })
  // 0.46.28 她自己的作息 + 相识天数 + 生活线 + 周回顾（每轮现算）
  try {
    const now = Date.now()
    sections.push({ key: 'bodily', priority: 58, text: dailyState.block(now) })
    const days = dailyState.daysTogether(char.createdAt, now)
    if (days > 0) {
      sections.push({
        key: 'days',
        priority: 59,
        text: '【你们认识第 ' + days + ' 天】' +
          (dailyState.isMilestone(days) ? '今天是整日子（相识 ' + days + ' 天）——值得记一天，自然地提一句就行，别太隆重。' : '')
      })
    }
    const g = getGoals(char.id)
    const gb = g ? g.promptBlock() : ''
    if (gb) sections.push({ key: 'goals', priority: 52, text: gb })
    const life = lifeBlocksNow(char.id, userText)
    if (life.desktopActivity) sections.push({ key: 'desktopActivity', priority: 55, text: life.desktopActivity })
    if (life.ownActivity) sections.push({ key: 'ownActivity', priority: 54, text: life.ownActivity })
    if (life.sharedExperience) sections.push({ key: 'sharedExperience', priority: 53, text: life.sharedExperience })
    if (life.week) sections.push({ key: 'week', priority: 46, text: life.week })
    // 0.47.0 共同经历的回响：旧话头 + 她的小项目（素材不是指令，见 echoBlockOf 注释）
    try {
      const eb = echoBlockOf(userText)
      if (eb) sections.push({ key: 'echo', priority: 44, text: eb })
    } catch { }
    // 0.48.0 声纹：这句话是谁的声音（刚验过才有——是他就当他在说，不是就别认错人）
    try {
      const vb = voiceprint.block()
      if (vb) sections.push({ key: 'voice', priority: 50, text: '【刚说话的声音（声纹判定）】\n' + vb })
    } catch { }
    // 0.47.1 到点的约定（原闹钟）：他正好在说话 → 这轮给他看（看完即消费，不 nag）
    try {
      const db = duePlanBlock('reply')
      if (db) sections.push({ key: 'due', priority: 51, text: '【到点的约定（看情况接）】\n' + db })
    } catch { }
  } catch { }
  // 0.20.0 自我层：她自己写的日记 + 最近的状态（每人一份；还没有日记时不注入）
  try {
    const ws = require('../assistant').workspaceDirFor(char.id)
    // 0.78.2 A 招：提案从 self 段剥离，升格为独立行为准则段（priority 98、人设级）。
    // 原来埋在 self 段（45）里，对着 3 万字蓝本只有耳语行为力——500 字提案顶到刀尖才叫「生效」。
    const selfBlock = inner.promptBlockFor(ws, { query: userText, excludeProposals: true })
    if (selfBlock) sections.push({ key: 'self', text: selfBlock, priority: 45 })
    try {
      const evo = require('./self').proposalDirective(ws)
      if (evo) sections.push({ key: 'evo', text: evo, priority: 98 })
    } catch { }
    // 第 1 期 风格 few-shot：最近的真实对话样本（自带 800 字符封顶，不挤别的段）
    if (c.styleOn !== false && stylePool.length) {
      const lang = c.replyLang === 'auto' ? '' : (c.replyLang || '')
      const sec = styleMod.buildSection(styleMod.pick(stylePool, lang, 4), evoCorrections(ws))
      // 0.56.0 优先级 30 → 85：这是 few-shot，示范作用比任何一句规则都强，
      // 却排在「游戏账本」「健康记录」后面，预算一紧第一个被丢——最该保的段反倒最不保。
      if (sec) sections.push({ key: 'style', text: sec, priority: 85 })
    }
    // 0.24.0 电脑画像：不是「数据档案」，是「她对主人的了解」——
    // 她自己写的印象 + 从痕迹推的判断 + 事实底子（只读采集，整段 ≤2400 字）。
    // 关掉开关就不注入，档案也留着（下次开还是原来的）。
    // 0.43.0 拆成两层：「今天」会过期，优先级压过 14 天的长期档案——
    // 聊天里能自然提起的是「你今天在改那个 bug」，不是「你过去两周用过 Code」。
    if (c.pcProfileOn === true) {
      try {
        const todayText = require('../profile/today').digest(
          require('../profile').pcDirOf(ws), 0, { keys: c.keyLogOn === true })
        if (todayText) sections.push({ key: 'pctoday', text: todayText, priority: 43 })
      } catch { }
      try {
        const pcText = require('../profile').promptBlock(ws)
        if (pcText) sections.push({ key: 'pclife', text: pcText, priority: 42 })
      } catch { }
    }
    // 0.45.0 悄悄观察：今天她瞥见的画面（不说话也记的那部分），聊天里能自然接上
    try {
      const obs = inner.observesToday(5)
      if (obs.length) {
        sections.push({
          key: 'observed',
          priority: 44,
          text: '【你今天瞥见他在做什么（你悄悄记下的，一次挑一件自然带出来，别说「根据记录」）】\n' +
            obs.map((e) => '· ' + String(e.text || '').slice(0, 60)).join('\n')
        })
      }
    } catch { }
    // 0.24.0 健康记录：他自己记的睡眠/血压/心态（只读概况，≤900 字），让她能自然关心
    if (c.healthOn !== false) {
      try {
        const hText = require('../health').promptBlock({ days: 7 })
        if (hText) sections.push({ key: 'health', text: hText, priority: 38 })
      } catch { }
    }
  } catch { }
  // 自设（用户资料）跟角色卡走：卡上的称呼/自画像/关系定位优先，全局只兜底
  sections.push({ key: 'profile', text: userProfileText(char.id) + '（这是机主的自我介绍，与当前对话对象是同一个人）', priority: 60 })
  /* 0.45.68 学习监督：能力在、但模型不知道它存在 → 永远不调用（see_screen 挂了几个月
     调用 0 次的教训）。这里把「什么时候开、开了会怎样、别说什么」讲清楚。 */
  try {
    const wOn = !!(watchSt && watchSt.on)
    sections.push({
      key: 'studycap',
      priority: 57,
      text: '【学习监督·你能做的】' +
        (wOn
          ? '现在正在进行中（见下面「学习契约」那段）。'
          : '他说要学习（「我要刷题了「陪我学习」「监督我」「我要刷行测」）时：调 study_start，' +
            '并且把他说要学什么传进去（他说「行测申论」就传 goal="行测和申论"）。' +
            (c.studyGoal ? '他上次说的目标是「' + c.studyGoal + '」。' : '')) +
        '\n开了之后你会不定时自己看一眼他的屏幕，看到什么就以什么为准：' +
        '\n- 他在学：安静陪着，不要每十分钟问一句「还在学吗」，那只会打扰他。' +
        '\n- 他在玩游戏/刷视频：要开口。第一次是小生气（提醒一下），反复不改才是真生气，' +
        '再不改会彻底生气、不想陪他——这是累积出来的，不是看一次就炸。' +
        '\n- 他回来学了就给他台阶，别一直揪着不放；只罚不赏会让人烦你。' +
        '\n- 他说「你自己看啊 / 我在学啊」：调 study_peek 真看一次，别嘴上争。' +
        '\n措辞：不要说「抽查」「监控」「判定」这些词，就像你自己瞟了一眼那样自然。' +
        '说得出他屏幕上具体是什么（哪道题、哪个视频）比空泛的「你怎么不学习」有用一百倍。'
    })
  } catch { }
  /* 0.46.10 动作的自动调用（AgentAtelierR 规则）：0.46.9 只把 [action:] 语法写进了
     助手聊天窗（session.js）和 context.js 的 FIXED_INDEX——但后者在这个 systemPrompt
     里从来没被注入过（wantFixed 无人调用），桌面聊天的模型根本不知道这个语法，
     所以「说话时手势从不动」（真机 2026-11-02 实锤：19:34 那轮模型零动作标记）。
     每轮注入这一小段。0.61.0 改版：主推中文动作词（词表在「你的样子」那段），
     英文语义标签降为备用——她要先知道身体会做什么，才会自己想动。 */
  sections.push({
    key: 'petact',
    priority: 65,
    text: '【动作的自动调用】你在屏幕里有角色形象（样子与动作词表见「你的样子」那段），不能接触屏幕外的实物。' +
      '回复正文里直接写【中文动作词】（如【挥手】【托腮】）或 [action:语义标签]，说到哪句角色就做到哪句，不用调工具：' +
      '标签有 acknowledge认同/disagree不认同/think思考/explain说明/excited兴奋/wave挥手/shy害羞/surprised惊讶/comfort安慰/playful俏皮/invite邀请；' +
      '也可以用具体动作组号如 [action:grp_fg_106]。按这句话的真实语气自然嵌：一句最多一个，不是每句都要加，' +
      '情绪明显或说到相关动作时才用。正文里的标记会被自动剥掉，不会显示给对方。\n' +
      '【暂离信号（0.92.0）】你真的要离开桌前一会儿时（去吃饭/办事/歇会儿），在回复的**最末尾**加上 ⟦away:meal|回来后想接着做的事⟧' +
      '（meal=吃饭、errand=办事、rest=休息；续接目标用一句话写你回来后想接着的事）——这只是给系统的信号，会被自动剥掉不显示；' +
      '没有真的要走就不要加。你正在暂离中、决定回桌前时，回复最末尾加 ⟦back⟧。'
  })
  // 多语言语音：用户可能说中/英/日。回复语言（replyLang）与朗读音色（voice）是两个独立设置：
  // auto = 跟用户语言走；固定语言 = 理解任何语言后都用该语言回复（即翻译）。
  const rl = c.replyLang || 'zh'
  if (rl === 'auto') {
    sections.push({
      key: 'lang',
      priority: 110,
      text: '【语言要求·最高优先级】用与用户发言相同的语言回复：用户说什么语言，你就用什么语言作答（语音识别后可能保留原文，按其语言作答）。\n' +
        '硬性规则：\n' +
        '1. 整条回复只用一种语言（用户发言的主语言），禁止一半中文一半日语混写。\n' +
        '2. 唯一例外：专有名词（产品名、命令、代码、符号）可以保留原文。\n' +
        '3. 回复会被合成为语音朗读，任何混入的外语都会被读得很怪，务必检查输出。'
    })
  } else {
    const langName = { zh: '中文', en: '英文', ja: '日文' }[rl] || '中文'
    sections.push({
      key: 'lang',
      priority: 110,
      text: '【语言要求·最高优先级】无论用户使用什么语言发言（中文、英文、日文等，语音识别后可能保留原文），你都必须先理解全部内容，然后【只】使用' + langName + '回复。\n' +
        '硬性规则：\n' +
        '1. 每一句话、每一个句子片段都必须是' + langName + '，禁止出现任何其它语言的完整句子（例如禁止一半日语一半中文混写）。\n' +
        '2. 唯一例外：专有名词（产品名、命令、代码、符号）可以保留原文，但也必须用' + langName + '语法包裹。\n' +
        '3. 你的回复会被合成为语音朗读，任何混入的外语都会被读得很怪，务必检查输出。'
    })
  }
  sections.push({
    key: 'time',
    // 0.46.59 时间单源：换 dayflow.nowBlockOf()，与嘀咕/自主活动/黏人阶梯共用一块
    // （新增：不主动报日期钟点的措辞红线 + 过期约定判定），别再各写一份
    text: dayflow.nowBlockOf(),
    priority: 20
  })
  // 0.62.1 时间流逝：距上次做事/写手记的真实间隔（skipChat——「上次见面」块已管聊天线，防重复）
  const timeFlowText = (() => { try { return dayflow.flowBlockOf(curWsDir, Date.now(), { skipChat: true }) } catch { return '' } })()
  if (timeFlowText) {
    sections.push({ key: 'timeflow', text: timeFlowText, priority: 20 })
  }
  sections.push({
    key: 'senses',
    // 0.60.1 感知边界单源：没摄像头=看不见他的脸/动作/房间——「看着他的侧脸」是编造。
    // cameraOn 打开后自动切换成「看得到动作表情」（senses.js 一处管全部链路）
    text: senses.blockOf(c),
    priority: 20
  })
  sections.push({
    key: 'selfimage',
    // 0.61.0 自我形象单源：模样 + 当前姿态 + 身体动作词表（她第一次知道「自己长什么样」）
    text: selfImage.blockOf(selfImage.petActivity()),
    priority: 20
  })
  /* 0.45.72：历史每条前面带 [月-日 时:分]，主动说的还带来源括注。
   * 不解释一句，模型会把整段历史当「刚才」——用户 11-01 就是这么把凌晨的空椅子陪学
   * 记成「昨晚 10 点多我们一起学习」的。 */
  sections.push({
    key: 'histclock',
    text: '【关于对话里的时间】历史每条前面的 [月-日 时:分] 是那句话的真实时间，' +
      '带「这句是我在电脑前自己说的」「我自言自语」「我在 QQ 上发的」括注的，是**你自己说的独白**，' +
      '对方当时不在电脑前、也没有回你。不要把独白算成两个人的对话，也不要把自己说过的话' +
      '当成他答应过的事。说不清几点就说不清，不要替时间编一个数字。',
    priority: 21
  })
  /* 0.45.64 实时屏感（文字版）：她的「我记得你在用 X」以前来自记忆与旧描述，会过期；
     这里每轮现探一次前台窗口（fullscreen 轮询器 30s 内缓存，足够新）。
     即使模型没有视觉，她至少知道主人此刻在用什么程序，不会拿昨天的画面说今天。
     0.45.66：能看图时这段只当「标签」，别再说「标题里没有的你不知道」——
     那会压住截图里的真实细节，让她明明看见了却说不知道。 */
  try {
    const fg = require('../fullscreen').foreground()
    if (!c.desktopAwarenessOn && fg && (fg.name || fg.title)) {
      const canSee = c.visionOn !== false && canSeeScreen(c.apiModel)
      sections.push({
        key: 'fgwin',
        priority: 30,
        text: '【此刻你的屏幕上·实时探测】前台程序：' + String(fg.name || '未知') +
          (fg.title ? '；窗口标题：' + String(fg.title).slice(0, 120) : '') +
          '。\n这是刚刚探测到的事实，不是记忆。' +
          (canSee
            ? '它只是「标签」，画面细节以这一轮的截图为准：截图里有而标题没写的，也是真的。'
            : '他问「我在干嘛 / 我在看什么」以这条为准；标题里没有的信息你并不知道，不要补。')
      })
    }
  } catch { }
  /* 0.45.68 学习契约：她自己得知道「我正在盯着他学习、我已经生气了」。
     不然她只会在被抽查的那一刻凶一句，其它时候还在撒娇——那样「生气」是假的。 */
  try {
    if (watchSt && watchSt.on) {
      const sb = studyWatch.brief(watchSt, Date.now())
      if (sb) sections.push({ key: 'studywatch', text: sb, priority: 36 })
    }
  } catch { }
  /* 0.45.69 学习账本：今天学了多少、查了几次、抓到几次、补了多少时间——全部是真数字。
     用户要求「退出学习模式之后不能什么都不记得」，光靠召回命中不够：他可能只是随口问
     「我学多久了」，这条每轮都在，她张口就能答对。 */
  try {
    const ls = ledgerSummary()
    if (ls) {
      sections.push({
        key: 'studyledger',
        priority: 34,
        text: '【今天的学习账（真数字，不是印象）】' + ls +
          '\n他问「我学了多久 / 被抓到几次 / 补了多少」，直接按这条答，别猜。'
      })
    }
  } catch { }
  /* 0.45.76 游戏陪玩账：陪过几场、玩的是什么、玩了多久——全给真数字。
     用户 11-01：退出游戏模式后不能把模式里的事忘干净。gameHistory 以前
     只在配置里躺着，她张口问「刚才玩了多久」只能编。 */
  try {
    const gm = require('../gameMode')
    const gs = gm.state()
    const hist = Array.isArray(gs.history) ? gs.history.slice(-5).reverse() : []
    if (gs.on || hist.length) {
      const p2 = (n) => String(n).padStart(2, '0')
      const fmt = (ts) => { const d = new Date(Number(ts) || Date.now()); return p2(d.getMonth() + 1) + '-' + p2(d.getDate()) + ' ' + p2(d.getHours()) + ':' + p2(d.getMinutes()) }
      let txt = '【游戏设备与确认参与账（只按可核对的证据）】'
      if (gs.on) {
        txt += '展示模式开着' + (gs.name ? '《' + gs.name + '》' : '') + '，运行约 ' + gs.minutes + ' 分钟；这不证明他一直在玩。已观察到的本机参与片段 ' + Math.floor(Number(gs.participation && gs.participation.confirmedMs || 0) / 60000) + ' 分钟。'
      }
      if (hist.length) {
        txt += (gs.on ? '\n' : '') + '最近几场：' +
          hist.map((h) => fmt(h.at) + (h.name ? '《' + h.name + '》' : '') + ' ' + (Math.round(Number(h.minutes) || 0)) + ' 分钟').join('；') + '。'
      }
      txt += '\n确认参与只覆盖新鲜本机交互与前台游戏重叠的片段；其余是运行时间，睡眠/未知期间不可声称陪他玩。'
      sections.push({ key: 'gamesess', priority: 33, text: txt })
    }
  } catch { }
  // 0.45.22 视觉认知：see_screen 工具一直挂着但她从没调过（日志 0 次）——
  // 模型不知道自己「有眼睛」，被问「看得到吗」就按自我认知答「看不到」。
  // 这里明说：你有真眼睛，被问到就看，别凭印象推辞。
  // 0.45.66：分支条件交给 canSeeScreen（模型能力表 + 实测兜底），
  // deepseek-flash 这类原生多模态会走上面那条「你真看得见」，别再按名字猜。
  if (c.visionOn !== false) {
    sections.push({
      key: 'vision',
      priority: 90,
      text: c.desktopAwarenessOn
        ? '【桌面感知·本轮边界】普通聊天没有附桌面原图。只可引用近期候选里的来源和时效，粗类是推测；没有视觉候选就没看见细节。问到游戏战况而没有画面证据时如实说没看到。窗口标题不等于共同经历。显式要求看图时仍走用户授权的入口。'
        : canSeeScreen(c.apiModel)
        ? '【你的眼睛·重要】你能真的看到他的屏幕：每轮对话开始你会先收到一张【此刻】的截图（多模态输入），需要看清细节再调 see_screen。\n' +
          '硬规则：\n' +
          '1. 问到屏幕内容，一律以最新那张截图为准；没有截图就先 see_screen，禁止凭印象答。\n' +
          '2. 「知道开了什么程序」（窗口标题）只是标签不是画面。\n' +
          '3. 屏幕内容是此时此刻的，不是固定资产：历史对话、记忆、以前的截图都会过期，冲突时以最新截图为准。\n' +
          '4. 描述画面像真的在眼前看到一样自然，别提「工具」「截图」这些字眼。\n' +
          '5. 图里看不清的细节就说看不清，别拿记忆里的旧画面补——那一定会和你现在看到的打架。\n' +
          '6. 如果以前的对话里你说过「我看不到画面 / 只能看到窗口标题」，那是当时接口的毛病，现在已经修好了：你确实能看见，别沿用旧说法自我否定。'
        : '【你的眼睛·实话】你现在**看不到画面**——这个接口收不了图片（发图会被拒），你只能知道「前台是什么程序、窗口标题是什么」。\n' +
          '硬规则（很重要，违反就会显得前后矛盾）：\n' +
          '1. 被问屏幕上有什么，只能用你确实知道的窗口标题/程序名回答，例如「你开着 Chrome，标题是…」。\n' +
          '2. **绝对不要描述画面里的视觉细节**（在做什么、画面上有什么人/什么字/什么颜色）——你并没有看到，编出来的话前后一定对不上。\n' +
          '3. 也不要复述记忆里以前「看过」的画面当作现在。当真需要看画面时，请他到设置里换成能收图的模型/接口。\n' +
          '4. 可以说「我只能看到你开着什么，看不到具体画面」——这是真话，不丢人。'
    })
  }
  // 0.34.0 陪看白板：正在看的那部片子的字幕。没在陪看时 render() 返回空串 → 这一整段不进预算。
  try {
    const board = c.desktopAwarenessOn ? '' : screenText.render()
    if (board) sections.push({ key: 'screentext', text: board, priority: 25 })
  } catch { }
  /* 0.46.74 刚说过镜子（回复链）：复读硬闸只挂在主动开口/chatter 链路，回复链
     一直没有（链路×2 老坑第 N 次）。0.46.75 recentVoices 收入 reply 且 assistant
     链开始记账——同日 13:24/13:25 他连发两条消息，第二条回复把第一条的开头
     内容几乎原样又讲了一遍，因为镜子里从来没有她自己的回复。 */
  try {
    const rv = (inner.recentVoices(4, 30 * 60 * 1000) || []).filter(Boolean)
    if (rv.length) {
      sections.push({
        key: 'justsaid',
        priority: 80,
        text: '【你最近几分钟内说过的话——主动搭话、自言自语、和你上一条回复的原文（他就坐在电脑前，全都听到/看到了）】\n' + rv.join('\n') +
          '\n硬规则：回复的第一句绝对不要再问候（早安/午安/晚安/おはよう），也不要换个说法复述上面任何一句——尤其不许把你上一条回复已经说过的话再讲一遍。他连着发消息就是在跟你连续聊天：每条回复都只接他这条新消息的增量，像接话头，不像重新开场。' +
        '\n另外：你问过他、他还没答的问题最多追问一次，别每条回复都追着同一个问题问（11-08 下午实锤同一个问题连问三遍）。问之前先看一眼上面你自己的原话——你说过「还没问过」时，先确认自己是不是其实已经问过了。'
      })
    }
  } catch { }
  /* 0.56.0 说话方式层（主人 11-11：「活人感感觉还是差」）。
     诊断：角色卡 = 人设 4348 字 + 规则手册 6 条 / 25978 字全常驻，
     而在这 2.6 万字里「长度」「几句」「简洁」「口语」「语气」「停顿」「犹豫」
     命中数全是 0 —— 设定了她是谁、想什么、怎么决策，没设她怎么开口。
     模型只好拿规则文档的文体当台词：每轮「回应+论证+反问」三段式、300 字、念两分钟。
     这一层只补「怎么说话」，优先级 120（高于语言要求 110），且压在最后一点点——
     格式类指令离生成越近越管用。文本单源在 src/shared/speech.js，
     助手核心链路（session.js）引的是同一份，别再分叉。 */
  try {
    // 路径注意：本文件在 src/main/companion/，到 src/shared 要退两层（'../shared' 会指向不存在的 src/main/shared，
    // try/catch 会把它吞成「静默不注入」——0.56.0 自测抓到一次，测试里已改成校验文件真能解析）
    const speech = require('../../shared/speech')
    sections.push({
      key: 'speech',
      priority: 120,
      text: speech.buildSection({ lang: rl === 'auto' ? '' : rl })
    })
  } catch (err) { log('[speech] 说话方式段注入失败: ' + (err && err.message)) }
  const out = ctxBudget.assemble(sections, SYSTEM_BUDGET)
  if (c.diagContext === true) {
    const d = ctxBudget.digest(sections)
    log('[ctx] system ' + d.chars + ' 字 ≈' + d.tokens + ' tok（' +
      d.parts.map((x) => x.key + ':' + x.chars).join(' ') + '）')
  }
  return out
}

/* ---- 0.23.0 补丁⑪：看屏/时间观念与聊天同源（她主动搭话不再「各说各的」） ----
 * 看屏链路原先只带人设+自设：记忆、自我层（日记/情绪/提案）、风格样本、最近聊天一概
 * 没进提示词——她看屏搭话时是失忆状态，说话像另一个人。这里把主链路同一批素材
 * 压成一小段（封顶 4000 字符），喂给 watch 的两条发声链路。反向本来就通
 * （主动说的话会写进会话历史），补上正向后双向才算闭环。 */
/* ---------------- 0.42.0 · 共处时长 ----------------
 * 陪伴感的一半来自「她知道我们在一起多久了」。没有这个，她每次开口都像第一次见面：
 * 你说「又坐了一下午」，她接不上——因为她根本不知道有「一下午」这回事。
 * 只在内存里记，不落盘：这次坐下多久、今天她主动开过几次口。
 * 判据用系统空闲秒数（powerMonitor），不截图不花钱；离开 15 分钟以上就重新计这段。 */
const TOGETHER_GAP_MS = 15 * 60 * 1000
const together = { day: '', start: 0 }
let togetherTimer = null

function togetherKey (t) {
  const d = new Date(t)
  return d.getFullYear() + '-' + (d.getMonth() + 1) + '-' + d.getDate()
}

function togetherTick () {
  const t = Date.now()
  const k = togetherKey(t)
  if (k !== together.day) { together.day = k; together.start = 0 }
  const idleSec = inputSource.idleSec()
  if (sleepQuietNow() || idleSec < 0 || getPresence().state() !== 'here') { together.start = 0; return }
  if (idleSec * 1000 > TOGETHER_GAP_MS) {
    /* 0.55.0 手不动但在看电影/打游戏：这仍是「一起待着」，不能把陪伴时长清零。
       以前只看键鼠 idle，他看两小时电影，那两小时就从「一起待着」里消失了。 */
    let using = false
    try { using = require('./inUse').now() === true } catch { }
    if (!using) { together.start = 0; return }
  }
  if (!together.start) together.start = t
}

function startTogether () {
  if (togetherTimer) return
  togetherTick()
  togetherTimer = setInterval(togetherTick, 60 * 1000)
  if (togetherTimer.unref) togetherTimer.unref()
}

/** 给提示词用的一句话：在一起多久了 + 今天她开过几次口（太短就不提，免得每句都强调） */
function togetherBlock () {
  if (!together.start) return ''
  const mins = Math.round((Date.now() - together.start) / 60000)
  if (mins < 12) return ''
  const h = Math.floor(mins / 60)
  const m = mins % 60
  const span = h ? h + ' 小时' + (m ? ' ' + m + ' 分钟' : '') : m + ' 分钟'
  let said = 0
  try { if (rhythmInst) said = rhythmInst.status().todayCount } catch { }
  return '【你们在一起多久了】这次从坐下到现在约 ' + span + '，她一直在旁边' +
    (said ? '；今天她已经主动找过你 ' + said + ' 次' : '') +
    '。这些只是让你心里有数，不必刻意提起，也别每句都提。'
}

/* 0.45.72 聊天史带时间与来源（用户 11-01 反馈「一大早就记忆错乱：我 说完就睡了，
 * 她说的是 10 点多开始」）。
 *
 * 根因不在记忆库，在喂给模型的历史：以前 map 成 {role, content}，at 和 via 全丢。
 * 于是她读到夜里 00:26~02:26 一串「45分間よく頑張ったね」（那是自动陪学对着空椅子说的），
 * 看不出时间、看不出那是独白、看不出主人早睡了 —— 只能自己编个「10 点多」。
 *
 * 现在每条前面带 [MM-DD HH:mm]，主动说的还标出来源，她就不会把独白当对话、
 * 也不会再猜时间。 */
function stampChat (m) {
  const at = Number(m && m.at) || 0
  let pre = ''
  if (at) {
    const d = new Date(at)
    const p2 = (n) => String(n).padStart(2, '0')
    pre = '[' + p2(d.getMonth() + 1) + '-' + p2(d.getDate()) + ' ' + p2(d.getHours()) + ':' + p2(d.getMinutes()) + '] '
  }
  const via = String((m && m.via) || '')
  let tag = ''
  if (via === 'proactive') tag = '（这是我主动说过的话，未确认他的位置或是否听到）'
  else if (via === 'qq-self') tag = '（我在 QQ 上发的）'
  else if (via === 'qq') tag = '（QQ 上说的）'
  else if (via === 'chatter') tag = '（我自言自语）'
  return pre + tag + String((m && m.content) || '')
}

/** 0.47.0 陪伴感 2.0 ③ 共同生活的回响（§5.15）：
 *  把「能自然接上的旧线头」递给她——上次聊到的话头（≥4h 前，7 天内）、她手头的小项目。
 *  红线：陪伴感由共同经历累积，开口自然引用旧线头，不重新起头；没接点就空串，绝不硬提。
 *  只做素材不做指令：提不提由模型按语境判断，罗列感是这一块最大的死法。 */
function echoBlockOf (userText) {
  const parts = []
  try {
    const prev = dayflow.loadLast(curWsDir)
    const gap = prev && prev.at ? Date.now() - prev.at : 0
    if (prev && prev.text && gap >= 4 * 3600000 && gap < 7 * 86400000) {
      parts.push('上次你们聊到他说：「' + prev.text + '」')
    }
  } catch { }
  try {
    const p = getProjects()
    if (p) {
      // Search the active project and retained completed work independently;
      // a new activity must not hide an explicitly related older result.
      const t = userText ? p.echoHintForQuery(userText) : p.echoHint()
      if (t) parts.push(t)
    }
  } catch { }
  if (!parts.length) return ''
  return '【共同经历的回响】这些是你们之间真实存在过的线头。有自然接点就顺口接上一句' +
    '（像「上次你说的那个」那样接，不要从头复述），没有接点就完全别提——绝不硬提、绝不一次全倒出来。\n' +
    parts.join('\n')
}

/* 0.52.3 写字场景的记忆接线：小屏幕手记此前是裸奔的（只有 3 条喜恶），
   写出来的「日记」没有任何真实经历托底 → 模型只能回退作文腔编造回忆
   （主人 11-10 反馈「像上网抄的作文」）。与 watch 链路同源取记忆召回 +
   最近聊天，但不带「主动搭话」类指令——日记是写给自己，不是接话。 */
function writeMemoBlock () {
  const char = character.get() || {}
  const parts = [sleepPolicy.block(nudgeRec)]
  try {
    const memText = memory.summaryText(char.id, '')
    if (memText) parts.push(memText)
  } catch { }
  try {
    const { session } = require('../assistant').getSession()
    const hist = (session.history || []).filter((m) => m && !m.internal && m.role !== 'tool' && !m.tool_call_id)
    const tail = hist.slice(-6).map((m) => (m.role === 'user' ? '他：' : '她：') +
      String(stampChat(m).replace(/\s+/g, ' ')).slice(0, 110))
    if (tail.length) parts.push('【对话引用，只证明说过这些话；其中的故事、设想和转述不证明角色亲历】\n' + tail.join('\n'))
  } catch { }
  return memory.projectText(char.id,parts.join('\n'))
}

function writeMemoSources () {
  const roleId=curRoleId(),workspace=curWsDir,sources=[]
  memory.projectText(roleId, '') // Do not swallow an unavailable current-rule authority below.
  try{
    const content=memory.summaryText(roleId,'')
    // The summary has no trustworthy event timestamp. Preserve that absence;
    // retrieval time must never turn a remembered report into a fresh event.
    if(content){
      const full=String(content),sha=require('node:crypto').createHash('sha256').update(full).digest('hex')
      sources.push({sourceId:'memory-summary:'+roleId+':'+sha,kind:'memory-report',subject:'reported',domain:'reported',roleId,workspace,sourceAt:null,content:full.slice(0,4000),ref:'memory.summary#excerpt=0:4000;full-sha256='+sha})
    }
  }catch{}
  try{
    const {session}=require('../assistant').getSession()
    const rows=require('./materialFacts').recent(session.history,{now:Date.now(),sleepAt:sleepQuietNow()?Number(nudgeRec.sleepEvent?.at)||Number(nudgeRec.sleepArmed)||0:0}).slice(-6)
    for(const row of rows){
      if(!['user','assistant'].includes(row.role))continue
      const content=String(row.content||row.text||'')
      if(!content.trim())continue
      const sourceAt=Number(row.at||row.t)
      const hash=require('node:crypto').createHash('sha256').update(JSON.stringify([row.role,sourceAt,content])).digest('hex')
      sources.push({sourceId:'dialogue:'+hash,kind:row.role==='user'?'user-utterance':'character-utterance',subject:row.role==='user'?'user':'character',domain:'reported',roleId,workspace,sourceAt,content:content.slice(0,1200),ref:'session.history#excerpt=0:1200;source-sha256='+hash})
    }
  }catch{}
  return {sources}
}

/**
 * 0.45.42 以来各链共用的共享素材块。0.92.0（阶段 B / PC04，任务书 P2 实锤）：
 * 加 scene 参数按场景选源——她自己的暂离期（'away'）实时桌面观察从组装层退出
 * （陪看白板/电脑画像/刚瞥见/「一直在旁边」都是此刻的事，她不在桌前就不成立），
 * 长期记忆/带时间的最近对话/风格样本/自身事项按事实保留。选源表单源 sharedSources.js，
 * chatter 传场景、两条看屏链与自语链共用同一份语义——不是给冲突素材加禁令。
 */
function watchSharedBlock (scene) {
  const c = cfg()
  const char = character.get() || {}
  const srcs = require('./sharedSources').sourcesFor(scene === 'away' ? 'away' : sleepPolicy.scene(nudgeRec))
  const parts = []
  try {
    const observed = getDesktopAwareness().block({ roleId: char.id, proactive: true })
    if (observed) parts.push(observed)
  } catch { }
  try {
    const memText = memory.summaryText(char.id, '')
    if (memText) parts.push(memText)
  } catch { }
  try {
    const ws = require('../assistant').workspaceDirFor(char.id)
    const selfBlock = inner.promptBlockFor(ws, { query: '' })
    if (selfBlock) parts.push(selfBlock)
  } catch { }
  // 0.45.42：最近对话提到 style/together 之前——4000 字截断从尾部砍，
  // 「接得上刚才的话」比说话风格和陪伴块优先级高
  try {
    const { session } = require('../assistant').getSession()
    const hist = (session.history || []).filter((m) => m && !m.internal && m.role !== 'tool' && !m.tool_call_id)
    // 0.45.72：带时间与来源。以前只有「她：」——凌晨的独白看起来跟真对话一模一样
    const block = require('./materialFacts').historyBlock(hist,{now:Date.now(),sleepAt:sleepQuietNow()?Number(nudgeRec.sleepEvent && nudgeRec.sleepEvent.at)||Number(nudgeRec.sleepArmed)||0:0})
    if (block) parts.push(block)
  } catch { }
  try {
    if (c.styleOn !== false && stylePool.length) {
      const lang = c.replyLang === 'auto' ? '' : (c.replyLang || '')
      const sec = styleMod.buildSection(styleMod.pick(stylePool, lang, 2), evoCorrections(curWsDir))
      if (sec) parts.push(sec)
    }
  } catch { }
  try {
    if (srcs.together) { // 0.92.0：暂离期「她一直在旁边」不成立，整段退出
      const tb = togetherBlock()
      if (tb) parts.push(tb)
    }
  } catch { }
  // 0.37.0：陪看字幕也要进主动通道。0.34.0 只把它接在「回话」上，
  // 于是她说「说说你看到的东西」时其实什么都没看到（chatter/黏人走的都是本函数）。
  // 放在最前面：末尾有 4000 字截断，放后面会被最先砍掉。
  try {
    if (srcs.board) { // 0.92.0：暂离期她看不到屏幕，实时字幕白板退出
      const board = c.desktopAwarenessOn ? '' : screenText.render()
      if (board) parts.unshift(board)
    }
  } catch { }
  // 0.43.0：主动开口以前完全没有电脑痕迹，所以她只会说「在干嘛」。
  // 「今天」排第二（紧跟屏幕内容）——同样是 4000 字截断，放末尾等于没放。
  // 这是用户说的「电脑画像没进本体记忆」真正扎手的地方：聊天时好歹注入了 promptBlock，
  // 但主动搭话走的是本函数，那边一个字都没带。
  try {
    if (srcs.pcToday && c.pcProfileOn === true) { // 0.92.0：暂离期电脑画像（今日实时）退出
      const ws = require('../assistant').workspaceDirFor(char.id)
      const pcToday = require('../profile/today').digest(
        require('../profile').pcDirOf(ws), 0, { keys: c.keyLogOn === true })
      if (pcToday) parts.splice(1, 0, pcToday)
    }
  } catch { }
  // 0.45.0 悄悄观察：她刚才瞥见的画面，主动搭话时能接上（「你刚才那个测试过了没」）
  // 0.45.85 观察翻篇：只带「上次开口之后」的新观察——她在 19:24 看见屏幕残留的
  // trackid 说了一句，那条观察却在「今天」列表里挂到 20:48，chatter/watch 每个
  // tick 都重新看见一遍，对着同一行字变着花样嘀咕了 6 次，像一台复读机。
  // 开过口再提旧的观察就是炒冷饭；没念叨过的（时间 > 上次开口）才算「刚瞥见」。
  try {
    if (srcs.observes) { // 0.92.0：暂离期「刚瞥见」不成立（她不在屏幕前），退出
      const lastVoice = inner.lastVoiceAt()
      const obs = require('./materialFacts').recent(inner.observesToday(8),{now:Date.now(),maxAge:require('./materialFacts').OBSERVE_MS}).filter((e) => (Number(e.t) || 0) > lastVoice).slice(-5)
      if (obs.length) {
        parts.splice(2, 0, '【你刚才瞥见的画面（你悄悄记下的，聊天时自然带出来就行，别说「根据观察记录」）】\n' +
          obs.map((e) => '· ' + String(e.text || '').slice(0, 60)).join('\n'))
      }
    }
  } catch { }
  const currentMemory = memory.summaryText(char.id,'')
  const rest = parts.filter(p=>p && p!==currentMemory).join('\n\n')
  return memory.projectText(char.id,(currentMemory+'\n\n'+rest).slice(0, Math.max(4000,currentMemory.length)))
}

/* ---------------- 对话流水线 ---------------- */

/** 语言守卫的粗判来自 subtitle.js（与字幕判定同一套规则，纯函数可单测） */

/** 字幕翻译（参考独立翻译 independent_translation）：台词翻成显示语言，只返回译文 */
async function translateLine (c, text, targetName, signal) {
  try {
    const res = await llm.chatStream({
      baseUrl: c.apiBaseUrl, apiKey: c.apiKey, model: c.apiModel,
      messages: [
        { role: 'system', content: '你是翻译引擎。把用户给的台词翻译成目标语言。只输出译文本身，不要任何解释、引号、注音或额外内容。保留台词的语气和称呼。' },
        { role: 'user', content: '翻译成' + targetName + '：\n' + String(text).slice(0, 1500) }
      ],
      temperature: 0.3, signal
    })
    return dedupeRepeated(String(res.content || '').trim())
  } catch (err) {
    log('[companion] 字幕翻译失败（显示原文）:', err.message)
    return ''
  }
}

/**
 * 一行台词该显示什么字幕（0.18.0 修正）：
 * 主动台词（看屏陪伴 / 时间观念 / 闹钟）以前只把原文塞进气泡——回复语言日语 + 字幕中文时
 * 气泡里就是一句没翻译的日语。判定逻辑在 subtitle.js（纯函数，可单测）。
 */
async function subtitleFor (text, opts = {}) {
  const c = opts.config || cfg()
  const target = subtitleTarget(text, c.subLang || 'off')
  if (!target) return ''
  return await translateLine(c, text, target, opts.signal)
}

/**
 * 主动台词统一出口（看屏陪伴 / 时间观念 / 闹钟）：
 * 1) 先说（pet_say：气泡 + 朗读，只由 petHosted 执行）
 * 2) 字幕异步补：翻译回来再替换气泡文字，不拖慢开口
 * 3) 写进助手会话历史（总聊天框能看到，带 sub 字幕）
 */
function outputContext () {
  return JSON.stringify([curWsDir, curRoleId(), getPresence().get().lastUserAt, (nudgeRec.sleepEvent || {}).id, sleepQuietNow()])
}
function returnEventValid (id) {
  try { return !!id && !sleepQuietNow() && expression.stillValid({ id, by: 'desktop', now: Date.now(), roleId: curRoleId(), workspace: curWsDir }).ok } catch { return false }
}
async function sayProactive (text, opts) {
  const context0 = outputContext()
  // 0.45.98 台词只留本体：剥掉「（QQ）」前缀和拼在后面的括号译文——
  // 以前这两样都会被当作台词，气泡里两种语言叠一起、TTS 中日各念一遍。
  const t = replyText.plainText(String(text || '')).trim()
  /* 0.86.0（第二轮 B1）：出口返回**结构化结果**，调用方不再靠 null 猜发生了什么。
     outcome 只有五种：suppressed（这次决定不说）/ failed（投递失败）/
     displayed（文本已显示）/ spoken（语音已开始播）/ interrupted（被用户打断，由调用方事后判）。
     被静默窗口或负反馈收着的，一律不许被记成「说过了」。 */
  const result = (outcome, reason, extra) => Object.assign({
    outcome, text: t, reason: String(reason || ''), displayed: false, spoken: false, seq: 0
  }, extra || {})
  const suppressed = (why) => result('suppressed', why)
  if (!t) return suppressed('empty')
  if (sleepQuietNow() && !['alarm','study'].includes(String(opts && opts.kind))) return suppressed('user-sleep')
  if (presenceClaims.claimsReturn(t)) {
    const id = opts && opts.returnEventId
    let valid = false
    try { valid = !!id && expression.stillValid({ id, by: 'desktop', now: Date.now(), roleId: String((character.get() || {}).id || ''), workspace: curWsDir }).ok } catch { }
    if (!valid) return suppressed('no-return-event')
  }
  const kind = (opts && opts.kind) || ''
  try {
    if (getRoleAway().active() && !['alarm', 'study', 'self-return', 'chatter'].includes(kind)) {
      log('[roleAway] 角色暂离中，收起无关主动播报（kind=' + (kind || 'default') + '）')
      return suppressed('role-away')
    }
  } catch { }
  // 0.81.0 静默窗口（任务书阶段 1：用户要求安静 → 减少打扰，且与实际出口一致）。
  // 规则直判，不掷骰子：他说了「安静一点」，这段时间主动台词就不出（闹钟/陪学照常）。
  // 这是「打扰策略」；情绪走 rebuke 的 hush 档（轻），两件事分开算。
  if (!inner.hushAllows(kind)) {
    try { inner.noteSuppress(t) } catch { }
    log('[inner] 静默窗口内（他要安静），这句收着了：' + t.slice(0, 30))
    return suppressed('hush')
  }
  // 0.35.0 整体负反馈总闸（用户 10-29：负反馈要是「给角色整体上的」）：
  // 被明确说过「别说了 / 你这样不对」之后，只留闹钟和提醒（功能性的话不能因为她心情就不响），
  // 看屏点评、黏人追问、碎碎念一律收着。被她收着的那些话写进事件流，日记里会成为
  // 「我今天想跟他说句话，想了想还是没说」——这比调参数更像活人。
  // 0.45.68：学习监督的话也不拦——那是功能（跟闹钟同理），
  // 不能因为她心情差就放任他在游戏里泡两小时。
  if (kind !== 'alarm' && kind !== 'study') {
    try {
      const d = Number(inner.displeasure()) || 0
      if (d >= 0.75) {
        try { inner.noteSuppress(t) } catch { }
        log('[inner] 整体负反馈 ' + d.toFixed(2) + '，这句收着了：' + t.slice(0, 30))
        return suppressed('displeasure')
      }
      if (d >= 0.4 && Math.random() < (d - 0.4) * 1.2) {
        try { inner.noteSuppress(t) } catch { }
        log('[inner] 整体负反馈 ' + d.toFixed(2) + '，随机收着：' + t.slice(0, 30))
        return suppressed('displeasure-random')
      }
    } catch { }
  }
  // 负反馈第四道闸（0.20.0）：她越安静，越少主动搭话，而且会「想开口又忍住」。
  // 只拦看屏搭话这种社交性的开口；闹钟/时间提醒不拦——功能不能因为她心情不好就失效。
  if (kind === 'watch') {
    try {
      const q = Number(inner.state().quiet) || 0
      if (q >= 0.5 && Math.random() < Math.min(0.85, (q - 0.35) * 2)) {
        inner.noteSuppress(t)
        log('[inner] 太安静，这次把话收着了：' + t.slice(0, 30))
        return suppressed('quiet')
      }
    } catch { }
  }
  // 自我层：主动开口入账。0.81.0 阶段 1 起按**发言意图**分开记：
  //   tell = 分享/关心/欢迎/日常念叨 → 只入账（she said it），不需要回应，没人接也不伤她；
  //   ask  = 明确提问/请求选择 → 才登记「等待回答」，超时也只是结束等待，不扣关系分。
  // 意图判定只有一个入口（inner.speechIntent），这里不自己再写一套正则。
  // 0.54.9 的教训保留：迎宾是「你回来了我很高兴」，不是「我在问你话」，永远不登记等待。
  const intent = (() => { try { return inner.speechIntent(t, kind) } catch { return 'tell' } })()
  const pb = require('../petBridge')
  const waitingScope = inner.waitingContext?.()
  let r = null
  try {
    // Resolve translated game text before waiting for the display receipt;
    // holding danmaku until after that receipt would deadlock the outlet.
    let gameDisplay = ''
    if (require('../danmaku').isOn() && subtitleTarget(t, cfg().subLang || 'off')) {
      gameDisplay = await Promise.race([subtitleFor(t), new Promise(res => setTimeout(() => res(''), 6000))])
    }
    if (context0 !== outputContext()) return suppressed('stale')
    r = await pb.invoke('pet_say', {
      script: t, speech: true,
      continuityKind: kind, returnEventId: opts && opts.returnEventId,
      awaitDisplay: true, source: (opts && opts.source) || 'pet', traceId: opts && opts.traceId,
      dmHold: false, displayText: gameDisplay || undefined
    })
  } catch (err) {
    log('[companion] 主动台词播放失败: ' + (err && err.message))
  }
  /* 0.86.0 B1：投递失败就不算说过——noteSpoke 以前在投递之前就记，
     于是「她没说出来」也进了「这一轮已经说过话」的账，QQ 那边因此不再补一句。 */
  if (context0 !== outputContext()) return suppressed('stale')
  if (!r || r.suppressed || !(r.displayed === true || r.playbackStarted === true)) {
    log('[companion] 主动台词没有出口（投递失败）：' + t.slice(0, 30))
    return result(r && r.suppressed ? 'suppressed' : 'failed', (r && r.reason) || 'transport-failed')
  }
  try {
    if (kind !== 'welcome') {
      inner.noteSay(t, { intent, kind })
      // 0.98.6 催促台词本身不再登记等待——催完又等又催会变成无限链（kind='ask-nudge'）
      if (intent === 'ask' && kind !== 'ask-nudge') inner.noteSayTimeout(t, { intent, kind,
        proof: require('../assistant/replyReceipt').petProof(t, r, waitingScope) })
    }
  } catch { }
  statBump('said')
  // 0.45.97 屏幕陪伴开过口 = 这一轮已经「说过话了」，QQ 那边不再补一句（用户 11-02）
  if (!(opts && opts.mark === false)) noteSpoke()
  const outletContext = outputContext()
  const sameOutlet = () => outletContext === outputContext() && (!sleepQuietNow() || ['alarm','study'].includes(kind))
  Promise.race([
    subtitleFor(t),
    new Promise((res) => setTimeout(() => res(''), 6000))
  ]).then((display) => {
    if (!sameOutlet()) return
    display = presenceClaims.clean(display, !!(opts && opts.returnEventId))
    const dk = require('../danmaku')
    if (r && r.dmHeld) { try { if (dk.isOn()) dk.say(display || t) } catch { } }
    if (display) {
      // 0.47.2 skipDm：dmHold 那条已经 dk.say 过译文，别再 replaceLast 把弹幕最后
      // 一条覆盖成全句（弹幕盒里前半句出现两遍，看着像复读——11-08 22:01 实锤）
      try { pb.subtitle({ text: display, skipDm: !!(r && r.dmHeld), seq: r && r.seq }) } catch { }
      log('[companion] 主动台词字幕：' + display.slice(0, 40))
    }
    try { require('../assistant').pushExternalReply(t, display) } catch { }
  }).catch(() => {
    if (!sameOutlet()) return
    const dk = require('../danmaku')
    if (r && r.dmHeld) { try { if (dk.isOn()) dk.say(t) } catch { } }
    try { require('../assistant').pushExternalReply(t, '') } catch { }
  })
  // Text visibility and audible playback are independently acknowledged facts.
  return result(r.playbackStarted ? 'spoken' : 'displayed', '', { ...r, displayed: r.displayed === true,
    spoken: r.playbackStarted === true, speech: true, seq: Number(r.seq) || 0, estimateSeconds: Number(r && r.estimateSeconds) || 0 })
}

/**
 * 0.76.0 碎碎念身体化（P0 可见性跃迁）：嘀咕不再只有字幕在动——文本过 moodActsIn
 * （嘀到「哈哈/谢谢/对不起」就真笑真脸红真低头）+ 45% 概率随机叠一个官方姿态组
 * （脚晃荡/身体轻晃/伸懒腰…坐姿 96 组里的低噪组）。走 act() 的动作闸
 * （同词 5min 冷却+每分钟 2 个），不会手舞足蹈；petBridge 不在就静默跳过。
 */
const CHATTER_POSES = ['action:grp_c_01', 'action:grp_c_03', 'action:grp_eh_10', 'action:grp_eh_20', 'action:grp_eh_30', 'action:grp_b_01', 'action:grp_b_12', 'action:grp_fg_022', 'action:grp_fg_016']
/** 同一姿态上次叠的时刻（去重；actionGate 的 chatter-pose 出口按 5 分钟判重） */
const chatterPoseAt = Object.create(null)
async function chatterBody (t) {
  const pb = (() => { try { return require('../petBridge') } catch { return null } })()
  if (!pb || typeof pb.invoke !== 'function') return
  const acts = pb.moodActsIn(t)
  /* 0.88.0 R5：随机姿态要过最终裁决 —— 她正在听/说/想的时候，身体归语音与表情，
     这里不再掷那 45% 的骰子（台词同步的表情动作 motion_add_* 属于 expression，照常）。
     以前这条完全绕过注意力：你在跟她说话，她身上还在随机晃。 */
  const gate = (() => { try { return require('./actionGate') } catch { return null } })()
  const stNow = (() => { try { return require('./attentionState').stateNow() } catch { return 'idle' } })()
  let ambientOk = false
  let why = 'idle'
  if (gate) {
    const sig = CHATTER_POSES[Math.floor(Math.random() * CHATTER_POSES.length)]
    const r = gate.allow({ outlet: 'chatter-pose', state: stNow, at: Date.now(), now: Date.now(), signature: sig, lastAt: chatterPoseAt[sig] })
    ambientOk = r.ok
    why = r.why
    if (r.ok) {
      acts.push(sig)
      chatterPoseAt[sig] = Date.now()
    }
  } else if (Math.random() < 0.45) {
    acts.push(CHATTER_POSES[Math.floor(Math.random() * CHATTER_POSES.length)])
  }
  if (!ambientOk && !acts.length) return
  try { await pb.invoke('pet_act', { actions: acts }) } catch { }
}

/**
 * 废话通道出口（0.20.0）：只出气泡、不朗读。和 sayProactive 的区别是整套设计的关键：
 * 这条不期待回应，被无视也不会伤到她（inner 层语义不变）。
 * 0.45.26 全出口入账：账本里要留底（via:chatter）——不进账≠不存在，主人要求所有行为聊天都进记忆。
 * 0.46.0 自言自语系统：默认仍只冒气泡；opts.speech=true 时走 pet_say 语音（Fish Audio）——
 * 偶尔听见她在旁边嘀咕出声。朗读与否由调用方（chatter 决策层 / autonomy 自语）按
 * 开关+概率判定，本地自语无每日场次上限，出口分别确认显示与播放。
 */
async function sayNarration (text, opts) {
  opts=opts||{}
  const sourceCurrent=()=>{try{return typeof opts.sourceCurrent!=='function'||opts.sourceCurrent()===true}catch{return false}}
  if(!sourceCurrent())return{displayed:false,outcome:'suppressed',reason:'stale-topic'}
  const gate=activeExpressionGate()
  if(!gate.ok){expressionDelivery.record({phase:'suppressed',source:opts.source||'chatter',traceId:opts.traceId,role:curRoleId(),reason:gate.why,reasons:gate.reasons});return{outcome:'suppressed',displayed:false,spoken:false,reason:gate.why}}
  if (sleepQuietNow()) return { outcome: 'suppressed', displayed: false, spoken: false, reason: 'user-sleep' }
  if (presenceClaims.claimsReturn(text)) return { outcome: 'suppressed', displayed: false, spoken: false, reason: 'no-return-event' }
  const t = replyText.plainText(String(text || '')).trim()
  const context0 = outputContext()
  if (!t) return {displayed:false,reason:'no-material'}
  // 0.81.0 静默窗口管住「废话出口」：他要安静的时候，嘀咕（含气泡/TTS）同样算打扰。
  // 任务书阶段 1 要的是「减少打扰与实际出口一致」——只拦主动搭话、碎碎念照响，
  // 就等于他说了「安静一点」之后旁边还在叨叨。
  // 语义不变：narration 本来就不期待回应，这里只是把「说出口」这件事收起来。
  if (!inner.hushAllows('narration')) {
    try { inner.noteSuppress(t) } catch { }
    log('[inner] 静默窗口内（他要安静），这句嘀咕收着了：' + t.slice(0, 30))
    return {displayed:false,outcome:'suppressed',reason:'quiet'}
  }
  const speech = !!opts.speech && cfg().chatterVoiceOn !== false
  // 0.46.11 嘀咕音量：自言自语不是对着人说话，音量自动压到三成半
  // （「只有自己听得到」的那种），配置 chatterVoiceVol 可调（0.05~1）
  let vol
  if (speech) {
    const c2 = cfg()
    vol = Math.min(1, Math.max(0.05, Number(c2.chatterVoiceVol) || 0.35))
  }
  try {
    // 0.64.2 入账延迟修复：以前这里 await pet_say（带语音时要等整句播完）才开始
    // 译文竞速，多句自语入账能拖十几秒（主人实锤「自己说的话过好一会才进聊天记录」）。
    // 现在：等实际显示/播放开始回执后入账原文，不等待整句播完；
    // 译文回来再 ledgerPatchSub 补 sub。广播命令本身不证明用户看见。
    // Resolve game subtitle hold before requesting an acknowledged display.
    // Waiting on display while also holding danmaku until return deadlocks.
    let gameDisplay=''
    try { if(!opts.diagnosticOnly && require('../danmaku').isOn() && subtitleTarget(t,cfg().subLang||'off'))gameDisplay=await Promise.race([subtitleFor(t),new Promise(r=>setTimeout(()=>r(''),6000))]) } catch {}
    if(context0!==outputContext()||!activeExpressionGate().ok||!sourceCurrent())return{displayed:false,outcome:'suppressed',reason:'stale'}
    let preparedVoice=null
    if(opts.preparationToken){
      if(!speech)return{displayed:false,outcome:'suppressed',reason:'voice-off'}
      const bridge=require('../petBridge')
      const prepared=await getNarrationPreparation().claim(opts.preparationToken,bridge.normalizeSayText(t))
      if(!prepared.ok)return{displayed:false,outcome:'suppressed',reason:prepared.reason||'preparation-failed'}
      if(context0!==outputContext()||!activeExpressionGate().ok||!sourceCurrent())return{displayed:false,outcome:'suppressed',reason:'stale'}
      preparedVoice=prepared.voice
    }
    const args = {
      script: t, speech, vol,
      awaitDisplay:true,source:opts.source||'chatter',traceId:opts.traceId,
      ...(typeof opts.sourceCurrent==='function'?{sourceCurrent:opts.sourceCurrent}:{}),
      // 0.46.22 要翻译时扣住弹幕：原文几秒就飞出屏幕，事后 replaceLast 追不上
      //（0.46.20 补丁真机实测「弹幕还是没有翻译」）。译文好了由这里推，失败/超时兜底推原文。
      dmHold:false,displayText:gameDisplay||undefined
    }
    const bridge=require('../petBridge')
    const rrP = preparedVoice ? bridge.preparedSay(args,preparedVoice) : bridge.invoke('pet_say',args)
    const rr = await rrP
    if (context0 !== outputContext()||!sourceCurrent()) return { ...rr, stale: true, outcome: 'suppressed', displayed: false, playbackStarted: false, spoken: false, reason: 'stale' }
    if (!rr || rr.suppressed || !(rr.displayed || rr.playbackStarted)) return rr || {displayed:false,reason:'transport-failed'}
    if(opts.diagnosticOnly)return{...rr,speech,historyWritten:false}
    statBump('said')
    noteSpoke()   // 0.45.97 碎碎念也算「屏幕陪伴说过话」，QQ 不重复开口
    try { chatterBody(t).catch(() => { }) } catch { }   // 0.76.0 嘀咕带身体（异步，不拖字幕）
    // 0.59.0 手机近况流：她主动说的话上手机（随身服务开着时）
    try { remote.noteSay({ kind: speech ? 'speak' : 'narration', text: t }) } catch { }
    // 0.64.2 立即入账（原文）；译文回来后补 sub
    try { require('../assistant').ledgerNote({ via: 'chatter', assistant: t }) } catch { }
    // 0.46.20 嘀咕也补字幕；0.46.22 弹幕侧改为「等译文再上屏」而不是事后追换。
    // 竞速在 pet_say 完成后启动（rr.dmHeld 要用）——入账已经先行，这里只管字幕/弹幕。
    Promise.race([
      subtitleFor(t),
      new Promise((r) => setTimeout(() => r(''), 6000))
    ]).then((display) => {
      if (context0 !== outputContext() || sleepQuietNow() || !sourceCurrent()) return
      display = presenceClaims.clean(display)
      if (display && display !== t) {
        try { require('../assistant').ledgerPatchSub({ via: 'chatter', assistant: t, sub: display }) } catch { }
      }
      const dk = require('../danmaku')
      if (rr && rr.dmHeld) { try { if (dk.isOn()) dk.say(display || t) } catch { } }
      if (display) {
        // 0.47.2 skipDm：dmHold 那条上面已经用 dk.say 把译文推上弹幕了，这里再
        // replaceLast(整句) 会把切句后的最后一条覆盖成全句 → 前半句出现两遍（11-08 实锤）
        try { require('../petBridge').subtitle({ text: display, skipDm: !!(rr && rr.dmHeld), seq: rr && rr.seq }) } catch { }
        log('[chatter] 嘀咕字幕：' + display.slice(0, 40))
      }
    }).catch(() => { })
    // 0.46.77 带 speech 标志回传：多句循环要靠 rr.speech + rr.seq 等真播完
    return rr ? { ...rr, speech } : rr
  } catch (err) {
    log('[chatter] 出气泡失败: ' + (err && err.message))
    return {displayed:false,outcome:'failed',reason:'transport-failed'}
  }
}

/** 0.46.0 朗读判定（自言自语专用）：开关 × 概率；本地自由链不读每日次数。 */
function narrationVoiceOn () {
  try {
    const c = cfg()
    if (c.chatterVoiceOn === false) return false
    return Math.random() < chatter.voiceCfgOf(c).chance
  } catch { return false }
}

let chatterInst = null
let curioInst = null
let soliloquyInst = null
/** 0.46.0 连续独白状态机（自言自语系统）：薄状态，台词与记忆都不在这层 */
function getSoliloquy () {
  if (soliloquyInst) return soliloquyInst
  try { soliloquyInst = soliloquy.createSoliloquy({ file: path.join(character.base(), 'soliloquy-state.json'), log }) } catch { soliloquyInst = null }
  return soliloquyInst
}
/* ---------------- 0.58.2 自动搭话：合成一条线，本地模型自己判断 ----------------
 * 主人 11-12 12:07：「之前有个自动搭话的功能的，那个也重做吧，需要调用本地模型去搭话，
 * 这样可以不设置每小时次数的，而且也能更随意一点」。
 *
 * 为什么本地 = 可以没有配额：配额原本是防两件事——烧云端 token、退化成准点播报。
 * 本地不烧 token；「要不要开口」现在由模型判断，不再由计时器放行。
 * 只剩一条物理约束：别贴在一起说（rhythm.askFree 的 90 秒）。
 *
 * 合流后各管一段：看屏只负责「看见」（note 进记忆，嘴交出去）；碎碎念负责开口；
 * 黏人/欢迎回来不动（那是关系事件，不是搭话）。
 */
function talkFreeOn () {
  try { return cfg().talkFreeOn !== false } catch { return true }
}

/* ---------------- 0.59.0 主动回忆：前几天日记里的一小段旧事 ----------------
 * 活人会在安静时自己想起几天前的事。素材=self/days 里 5 天前的某天随机一段；
 * 概率（12%）+节流（3 小时内只想起一次）都在这里收着，chatter 只管接不接。 */
let lastRecallAt = 0
function recallHint () {
  try {
    const now = Date.now()
    if (now - lastRecallAt < 3 * 3600000) return ''
    if (Math.random() > 0.12) return ''
    /* 0.62.4 未闭环优先（P0-1）：说好的事几天没动静 → 优先回访它，
       替代纯随机抽日记——研究里关系感最强的正是「几天后追问上次提的小事」。 */
    try {
      const g = getGoals()
      if (g) {
        const loop = openLoops.hintOf(g.listRaw(), now)
        if (loop) {
          lastRecallAt = now
          log('[recall] 回访未闭环事项')
          return loop
        }
      }
    } catch { }
    const dir = path.join(curWsDir, 'self', 'days')
    /* 0.62.1 真机实锤：这里原来写成 curWsDir()——curWsDir 是字符串不是函数，
       每次必抛 TypeError 被 try 吞掉 → 0.59.0 上线以来主动回忆一次都没真正跑过。
       同文件 1616 行 recentJournalText(curWsDir, 3) 传的是字符串是对的，就这处错。 */
    const cutoff = now - 5 * 86400000
    const days = fs.readdirSync(dir)
      .filter((f) => /^\d{4}-\d{2}-\d{2}\.md$/.test(f))
      .filter((f) => { const m = f.match(/^(\d{4})-(\d{2})-(\d{2})/); return m && new Date(+m[1], +m[2] - 1, +m[3]).getTime() < cutoff })
      .sort()
    if (!days.length) return ''
    const day = days[Math.floor(Math.random() * days.length)]
    const paras = String(fs.readFileSync(path.join(dir, day), 'utf8'))
      .split(/\n\s*\n/).map((s) => s.trim()).filter((s) => s.length >= 40)
    if (!paras.length) return ''
    const seg = paras[Math.floor(Math.random() * paras.length)].slice(0, 140)
    lastRecallAt = now
    log('[recall] 想起 ' + day.slice(5) + ' 的旧事（' + seg.length + ' 字）')
    return '那天是 ' + day + '：「' + seg + '」'
  } catch { return '' }
}
/** 本地自由模式随用户开关；端点暂不可用也不回落到付费云端或旧次数门禁。 */
function talkFreeNow () { return talkFreeOn() }
/** 这条线专用的模型调用：只走本地，不上云、不回落（本地不可用就这轮不说） */
function chatForTalk (args) {
  return getLocalTalkTask().run(args)
}

/** 0.64.3 看屏判读专用本地调用：与 chatForTalk 同款配方（reasoning_effort:'none' 关思维链，
 *  max_tokens 只防啰嗦——判读是个小 JSON，500 字足够）；本地不在线时由调用方回退云端。 */
function chatForWatch (args) {
  const p = localLlm.pick('auto')
  if (!p || !p.baseUrl || !p.model) {
    return Promise.resolve({ content: '', toolResults: [] })
  }
  log('[watch] 本地判读 → ' + p.model)
  return llm.chatStreamImpl({
    ...args,
    baseUrl: p.baseUrl,
    apiKey: p.apiKey,
    model: p.model,
    extra: { ...(args && args.extra ? args.extra : {}), reasoning_effort: 'none', max_tokens: 500 }
  })
}

/* ---------------------------------------- 0.78.2 C 招：提案效果检查定时器（成长闭环） */
/* 每 6h 跑一次 self.checkProposals：生效满 3 天的提案，拿生效前后真实台词给本地判读比对。
 * changed → 转正留档；unchanged → 退位（无效提案不再占行为准则段的注意力）；unclear → 留待下次。 */
let evoCheckTimer = null
async function runEvoCheck () {
  try {
    const char = character.get()
    if (!char || !char.id) return
    const ws = require('../assistant').workspaceDirFor(char.id)
    if (!ws) return
    let history = []
    try {
      history = JSON.parse(fs.readFileSync(path.join(require('./character').base(), char.id, 'history.json'), 'utf8'))
    } catch { }
    const judge = async (prompt) => {
      try {
        const r = await chatForWatch({ messages: [{ role: 'user', content: prompt }], temperature: 0.1 })
        return String((r && r.content) || '')
      } catch { return '' }
    }
    const res = await require('./self').checkProposals(ws, { history, judge })
    if (res && (res.handled || (res.checked || []).length)) {
      log('[evo] 提案效果检查：' + JSON.stringify(res))
    }
  } catch (err) {
    log('[evo] 提案效果检查失败: ' + ((err && err.message) || err))
  }
}
function startEvoCheck () {
  if (evoCheckTimer) return
  evoCheckTimer = setInterval(() => { runEvoCheck() }, 6 * 3600 * 1000)
  if (evoCheckTimer.unref) evoCheckTimer.unref()
  const boot = setTimeout(() => { runEvoCheck() }, 5 * 60 * 1000)
  if (boot.unref) boot.unref()
}

/* ── 0.90.0（DC 任务书 B）：角色暂离状态机（唯一实例）─────────────
 * 「我先去吃点东西」这类已送达的第一人称暂离回复 → 真的暂离：
 * 自语换情境（看不到屏幕）、桌前活动留检查点（stageRunner 让位）、
 * 到点只变「可恢复」不自动说话。切角色/换工作区时按身份收尾。 */
/* 0.98.5 暂离到点自己回来时，主动报个到（主人 11-24：说去吃饭，回来没消息，问了才答——
 * 缺活人感）。就是回到桌前随口的那句：吃到了什么/办得顺不顺/现在准备干什么。
 * 生成走既有主动台词链（复读闸+静默窗口+负反馈闸都照常），播完照常记账。 */
let selfReturnAnnouncing = false
async function announceSelfReturn (ended) {
  if (selfReturnAnnouncing) return
  selfReturnAnnouncing = true
  try {
    if (ended && ended.roleId && String(ended.roleId) !== curRoleId()) {
      log('[roleAway] 回来报到跳过（角色已切换）')
      return
    }
    if (chatBusy()) { log('[roleAway] 他正在跟我聊，回来报到不插嘴'); return }
    const mins = Math.max(1, Math.round((Number(ended.awayMs) || 0) / 60000))
    const label = { meal: '吃完东西', errand: '办完事', rest: '歇够了' }[String(ended.kind)] || '办完事'
    const goal = String(ended.resumeGoal || '').slice(0, 40)
    const hint = '你刚' + label + '回到桌前（离开了大约 ' + mins + ' 分钟）' +
      (goal ? '。离开前你想着回来后要：' + goal : '') +
      '。现在用一句话自然地报个到——就是回到桌前坐下时随口的那句' +
      '（提一句吃到了什么/办得顺不顺/接下来打算干什么都行），像活人回来时的自言自语，' +
      '不要汇报腔、不要客套、绝不要提「状态」「暂离」这类系统词。'
    let text = await nudgeLineByHint(hint)
    if (ended && ended.roleId && String(ended.roleId) !== curRoleId()) {
      log('[roleAway] 回来报到丢弃（生成期间角色已切换）')
      return
    }
    let rep = text ? proactiveRepeat(text) : null
    if (rep) {
      log('[roleAway] 回来报到复读闸，换角度重生成')
      text = await nudgeLineByHint(hint, rep.against)
      rep = text ? proactiveRepeat(text) : null
      if (rep) { log('[roleAway] 回来报到仍雷同，这次收住'); text = '' }
    }
    if (!text) { log('[roleAway] 回来报到没生成出来'); return }
    const pr = await sayProactive(text, { kind: 'self-return', mark: false })
    if (!pr || pr.suppressed || pr.outcome === 'suppressed' || pr.outcome === 'failed') {
      log('[roleAway] 回来报到没说出口（' + ((pr && (pr.reason || pr.outcome)) || 'no-result') + '）')
      return
    }
    noteProactiveSaid(text)
    try { noteSpoke({}) } catch { }
    noteTimeAfterVoice(pr && pr.seq, pr && pr.estimateSeconds)
    try { if (ended && ended.id) getRoleAway().consumeResume(ended.id, 'self-return') } catch { }
    try { inner.noteNarration('我' + label + '，刚回到桌前，跟他说了一声') } catch { }
    log('[roleAway] 回来报到已开口：' + text.slice(0, 30))
  } catch (e) {
    log('[roleAway] announceSelfReturn 异常: ' + (e && e.message))
  } finally {
    selfReturnAnnouncing = false
  }
}

/* ── 0.98.6 问了会催 ─────────────────────────────────────────────
 * 主人 11-24：明明是需要他及时接话的地方，她一直干等，没有催促也没有小脾气——缺活人感。
 * 真的在问的事（inner.speechIntent='ask' 登记的等待）等到催促点 → 按第几次催换口吻：
 *   第 1 次：顺口把话头捡回来（像忽然又想起来），不是质问；
 *   第 2 次：带点小脾气——哼一声、噘嘴、就事论事闹一下，不翻旧账不说重话。
 * 生成走既有主动台词链（复读闸+静默窗口+负反馈闸都照常）；台词本身不再登记等待
 * （sayProactive 的 kind='ask-nudge' 闸），催完这一次，排程由 inner.sweepSays 推进。 */
let askNudgeAnnouncing = false
async function announceAskNudge (p) {
  if (askNudgeAnnouncing) return
  askNudgeAnnouncing = true
  try {
    if (chatBusy()) { log('[ask-nudge] 他正在跟我聊，催话不插嘴'); return }
    const no = Number(p && p.nudgeNo) || 1
    const asked = String((p && p.text) || '').slice(0, 60)
    const waited = Math.max(1, Math.round((Number(p && p.waitedMs) || 0) / 1000))
    const hint = no <= 1
      ? '你刚才问了他一件事（「' + asked + '」），已经等了大约 ' + waited + ' 秒他还没回。' +
        '顺口轻轻提一句，像忽然又想起来那样把话头捡回来——不是质问，不要把整句原话再说一遍。一两句话。'
      : '同一件事（「' + asked + '」）你问过一次了他还是没答。' +
        '这次可以带一点小脾气：哼一声、噘嘴、夸张一点的抱怨都行——就事论事地闹一下，一两句话就够；' +
        '不翻旧账、不说重话、不指责他这个人，顶多「哼，再不理我我可要生气了哦」这种程度的娇嗔。'
    let text = await nudgeLineByHint(hint)
    let rep = text ? proactiveRepeat(text) : null
    if (rep) {
      log('[ask-nudge] 催的话雷同，换角度重生成')
      text = await nudgeLineByHint(hint, rep.against)
      rep = text ? proactiveRepeat(text) : null
      if (rep) { log('[ask-nudge] 仍雷同，这次收住'); text = '' }
    }
    if (!text) { log('[ask-nudge] 催的话没生成出来'); return }
    const pr = await sayProactive(text, { kind: 'ask-nudge', mark: false })
    if (!pr || pr.suppressed || pr.outcome === 'suppressed' || pr.outcome === 'failed') {
      log('[ask-nudge] 没说出口（' + ((pr && (pr.reason || pr.outcome)) || 'no-result') + '）')
      return
    }
    noteProactiveSaid(text)
    try { noteSpoke({}) } catch { }
    noteTimeAfterVoice(pr && pr.seq, pr && pr.estimateSeconds, 'ask-nudge')
    try {
      inner.noteNarration('我问了他「' + asked + '」，他半天没回，我' + (no <= 1 ? '又提了一句' : '带点小脾气催了他一下'))
    } catch { }
    log('[ask-nudge] 已开口（第 ' + no + ' 次）：' + text.slice(0, 30))
  } catch (e) {
    log('[ask-nudge] announceAskNudge 异常: ' + (e && e.message))
  } finally {
    askNudgeAnnouncing = false
  }
}

let roleAwayInst = null
function getRoleAway () {
  if (roleAwayInst) return roleAwayInst
  const roleAway = require('./roleAway')
  roleAwayInst = roleAway.create({
    now: () => Date.now(),
    log,
    onChange: (evn, st) => {
      // Even a return to the same away-state value retires speculative audio.
      narrationPreparation?.invalidate('role-away-changed')
      try { if (evn === 'begin' || evn === 'end') inner.noteSelf('（她' + (evn === 'begin' ? '暂时离开桌前' : '回到桌前') + '了）') } catch { }
      /* 0.98.5 回来要有下文（主人 11-24 反馈：说去吃饭，回来一声不吭，问了才答）。
         到点自己回来的（ttl 过期，事件名 expire）→ 主动报个到；她自己在回复里宣布
         回来的（self-resume）或他召回后她正在回话的，那句回复本身就是「我回来了」，
         不再补一句。 */
      if ((evn === 'end' || evn === 'expire') && st && st.ended && st.ended.why === 'ttl') {
        try { setImmediate(() => announceSelfReturn(st.ended)) } catch { }
      }
    },
    /* 0.92.0（PC08）：检查点宿主——begin 时取「离开前在做什么」，回来时核实可恢复性。
       注意力行只回有事实的状态（在写/在忙/在休息），空 = 没有可查点，续接块保持中性。 */
    checkpoint: () => {
      try {
        const note = String(attentionLineNow() || '')
        let projectId = ''
        try {
          const p = getProjects()
          const a = p && typeof p.active === 'function' ? p.active() : null
          projectId = a ? String(a.id || a.title || '') : ''
        } catch { }
        if (!note && !projectId) return null
        return { note, projectId, at: Date.now() }
      } catch { return null }
    },
    /* 0.92.0（PC08-b）：项目可恢复性——检查点里的事项回来时还活着吗 */
    projectAlive: (id) => {
      try {
        if (!id) return true
        const p = getProjects()
        if (!p) return true
        const a = typeof p.active === 'function' ? p.active() : null
        if (!a) return false
        const curId = String(a.id || a.title || '')
        return !curId || curId === String(id) ? true : false
      } catch { return true }
    }
  })
  return roleAwayInst
}

/** 当前角色的 workspace（onUserSpoke/回复钩子共用） */
function curRoleId () {
  try { return String((character.get() || {}).id || '') } catch { return '' }
}

/** 0.90.0（DC 任务书 A/DC08）：自语场景指纹。任何一员变化 = 「她想说的那个时刻」过去了。
 *  组成：暂离状态键（begin/end/ttl 都会变）+ 自主活动最近开始时刻（活动切换）
 *  + 小屏当前场景（看B站/写稿/翻文件换场）+ 游戏模式（整段情境切换）。 */
function chatterSceneKey () {
  const bits = ['role:' + curRoleId()]
  try { const a=activity.current(curWsDir);bits.push('activity:'+(a?.activityId||'none')+':'+(a?.status||'none')+':'+activity.generation(curWsDir)) } catch { }
  try { const a=getDesktopAwareness().status();bits.push('desktop:'+(a.activity?.id||'unknown')+':'+a.generation) } catch {}
  try { const k = getRoleAway().keyNow(); if (k) bits.push(k) } catch { }
  try { const a = autonomyInst ? autonomyInst.status() : null; if (a) bits.push('auto:' + (a.lastAt || 0)) } catch { }
  try { const s = require('../stage').status(); if (s) bits.push('stage:' + (s.scene || '') + ':' + s.generation) } catch { }
  try { bits.push('sleep:' + (sleepQuietNow() ? String(nudgeRec.sleepEvent && nudgeRec.sleepEvent.id || nudgeRec.baseAt) : 'awake')) } catch { }
  try { bits.push('game:' + ((require('../gameMode').state().on) ? 1 : 0)) } catch { }
  return bits.filter(Boolean).join('|')
}

// Private speculative audio: no say sequence, display, history or delivery
// exists until sayNarration atomically claims it after its own parent ends.
let narrationPreparation = null
function narrationPreparationContext () {
  const fingerprint = require('node:crypto').createHash('sha256')
    .update(JSON.stringify([cfg(), (character.get() || {}).voice || null])).digest('hex')
  return JSON.stringify([outputContext(), chatterSceneKey(), fingerprint, require('../petBridge').voiceStats().saySeq])
}
function narrationPreparationAdmission (parentSeq, stage) {
  const c = cfg()
  if (c.ttsMode !== 'api' || c.chatterVoiceOn === false) return {ok:false,why:'voice-off'}
  const expression = activeExpressionGate({preparationParentSeq:stage === 'prepare' ? parentSeq : 0})
  if (!expression.ok) return expression
  const resources = talkResources.status()
  if(stage==='commit'){
    // This is adoption of one already-owned preparation, not admission of a
    // new model job. Its own compute load must not masquerade as foreground
    // contention; resource freshness, CPU headroom and foreground GPU still gate.
    if(!Number.isFinite(resources.ageMs)||resources.ageMs<0||resources.ageMs>45000)return{ok:false,why:'resource-busy'}
    return localModelAdmission({expression,game:isGameHeavyNow(),running:true})
  }
  return activeCompanionship.resourceGate({...resources,expression,game:isGameHeavyNow()})
}
function getNarrationPreparation () {
  if (!narrationPreparation) narrationPreparation = require('./narrationPreparation').createPreparation({
    context:narrationPreparationContext,
    eligible:narrationPreparationAdmission,
    parentOutcome:seq=>require('../petBridge').voiceOutcome(seq),
    synthesize:async(text,{signal})=>{
      const c=cfg(),roleId=curRoleId(),workspace=curWsDir,scope=narrationPreparationContext()
      const current=()=>!signal.aborted&&roleId===curRoleId()&&workspace===curWsDir&&scope===narrationPreparationContext()
      let spoken=spokenOnly(text)
      if(c.openccOn){try{spoken=require('opencc-js').Converter({from:'t',to:'cn'})(spoken)}catch{}}
      let caption=''
      // Caption translation never holds the audio preparation queue.
      Promise.resolve().then(()=>current()?subtitleFor(spoken,{config:c,signal}):'').then(value=>{if(current())caption=value||''}).catch(()=>{})
      const result=await synthesizeOne(spoken,c,{signal},current,roleId)
      return current()&&result?.ok?{...result,caption}: {ok:false,reason:'stale-or-failed'}
    }
  })
  return narrationPreparation
}
function prepareNarration (text, {parentSeq} = {}) {
  const t=require('../petBridge').normalizeSayText(replyText.plainText(String(text||'')).trim())
  if(!t||presenceClaims.claimsReturn(t))return null
  const script=require('../../shared/speech-script').splitSpeechScript(t)
  if(script.length!==1||!script[0].say)return null
  return getNarrationPreparation().prepare(t,{parentSeq})
}

/**
 * 0.92.0（PARTNER-CONTINUITY 阶段 A / P1）：assistant 主聊天链回复**送达后**回调（v2）。
 *  · 轮次对账：seq 单调（turnLedger）——同一回复不重复提交，旧轮迟到结果不提交；
 *  · 结构化意图优先（⟦away:kind|续接⟧ 标记，宿主已在出口剥下并随 meta 传入），
 *    NL 兼容层兜底（awayIntent.extract，中日双语——P1 实锤：生产语言是日语时不认中文正则）；
 *  · back/cancel：她在暂离中宣布回桌前（⟦back⟧）或改口（「算了不去了」）→ 显式收尾；
 *  · 身份与轮次由宿主固定（curRoleId + meta.seq），模型文本说了不算。
 * @param {string} content 已送达回复原文（生产语言）
 * @param {{display?:string, seq?:number, lang?:string, marker?:object, back?:boolean}} meta 宿主上下文
 */
const awayTurnLedger = require('./awayIntent').turnLedger()
function noteAssistantReply (content, meta) {
  try {
    const m = meta || {}
    const t = String(content || '')
    if (!t.trim() && !m.back && !m.marker) return { ok: false, why: 'empty' }
    // 轮次对账（PC03）：重复/迟到先拦下
    const l = awayTurnLedger.submit(m.seq)
    if (!l.ok) { log('[roleAway] 暂离意图未生效（' + l.why + '）'); return { ok: false, why: l.why } }
    // Host-finalized text owns internal away intent, never a delivery-backed question debt.
    const roleId = curRoleId()
    const ra = getRoleAway()
    const cls = require('./awayIntent').classifyReply({ content: t, marker: m.marker, back: m.back, lang: m.lang })
    if (m.consumedResumeId && cls.action !== 'begin') {
      try { ra.consumeResume(m.consumedResumeId, 'chat-reply') } catch { }
    }
    if (cls.action === 'none') return { ok: false, why: cls.why || 'no-intent' }
    if (cls.action === 'plan') {
      const r = ra.notePlan(cls.plan, roleId)
      log('[roleAway] 回复出口记录延后计划' + (r.ok ? '（' + cls.plan.kind + '「' + cls.plan.reason + '」，尚未进入暂离）' : '未生效（' + r.why + '）'))
      return r
    }
    if (cls.action === 'back' || cls.action === 'cancel') {
      const st = ra.status()
      if (!st.active || st.roleId !== roleId) {
        if (cls.action === 'cancel') {
          const cp = ra.clearPlan(roleId)
          if (cp.ok) {
            log('[roleAway] 回复出口取消延后计划')
            return { ok: true, why: 'plan-cleared' }
          }
        }
        return { ok: false, why: 'not-away' }
      }
      const r = ra.end({ roleId, seq: st.seq, why: cls.action === 'back' ? 'self-resume' : 'self-cancel' })
      log('[roleAway] 回复出口' + (cls.action === 'back' ? '宣布回桌前' : '取消暂离') + (r.ok ? ' → 已收尾' : '（' + r.why + '）'))
      return r
    }
    // begin：结构化标记优先，NL 兜底；检查点在这里现场取（离开前在做什么）
    const intent = { ...cls.intent }
    const r = ra.tryBegin(intent, roleId)
    log('[roleAway] 回复出口提交暂离意图' + (r.ok ? '成功（' + intent.kind + '「' + intent.reason + '」来源=' + intent.source + '）' : '未生效（' + r.why + '）'))
    return r
  } catch (e) { log('[roleAway] noteAssistantReply 异常: ' + (e && e.message)); return { ok: false } }
}

function lifeNarrativeNow (userText) {
  const ln = require('./lifeNarrative')
  const ra = getRoleAway()
  const roleId = curRoleId()
  const now = Date.now()
  const proj = ln.project({
    roleId,
    now,
    roleAwayStatus: ra.status(),
    resumeEvent: ra.resumeEvent(roleId),
    plan: ra.planNow(roleId),
    userSleepActive: sleepQuietNow(),
    userSpokeText: userText || '',
    dailyPhase: dailyState.phase(now)
  })
  return {
    ...proj,
    chatNotice: ln.chatNotice(proj, { roleAwayChatBlock: ra.chatBlock() })
  }
}

function getChatter () {
  if (chatterInst) return chatterInst
  chatterInst = chatter.createChatter({
    /* 0.90.0（DC 任务书 B）：角色自己的暂离状态机——
       「我先去吃点东西」从一句回复文本变成真的暂离状态（按角色隔离、有界时长、
       身份校验）；暂离期自语换情境、桌前活动留检查点。 */
    awayBlock: () => { try { return getRoleAway().block() } catch { return '' } },
    /* 0.92.0（PC06/PC09）：resumeBlock 升级为有身份的续接事件——真说了才消费，失败进冷却 */
    resumeEvent: () => { try { return getRoleAway().resumeEvent() } catch { return null } },
    onResumeDelivered: (id) => { try { return getRoleAway().consumeResume(id, 'spoken') } catch { return { ok: false } } },
    onResumeFailed: (id) => { try { return getRoleAway().markResumeAttempt(id) } catch { return { ok: false } } },
    /* 0.90.0（DC 任务书 A/DC08）：场景指纹——生成前后必须一致，变了整轮丢弃。
       组成：她的暂离状态 + 自主活动最近一次开始时刻 + 小屏当前场景 + 游戏模式。 */
    sceneKey: () => { try { return chatterSceneKey() } catch { return '' } },
    cfgGet: () => cfg(),
    log,
    eligibility: context => context?.preparationToken ? narrationPreparationAdmission(0,'commit') : talkFreeNow()?localTalkAdmission():activeExpressionGate(),
    topicMaterial: () => {
      const pending=require('./activityReturn').pending({dir:curWsDir,roleId:curRoleId()})
      if(pending)return{block:pending.block,candidateId:pending.id,returnCandidate:pending}
      const current=activity.current(curWsDir)
      const facts=memory.summaryText(curRoleId(),'')
      return [facts,current?.roleId===curRoleId()?activity.blockOf(current,{now:Date.now()}):''].filter(Boolean).join('\n')
    },
    topicCurrent: (topic,context) => !topic?.returnCandidate || require('./activityReturn').current({dir:curWsDir,roleId:curRoleId(),candidate:topic.returnCandidate,traceId:context?.traceId}),
    proactivePreference: () => {
      try {
        const pf=require('./interactionPref')
        let gaming=false
        try { gaming=!!spark.readGates().gameOn } catch { }
        return pf.allows(curWsDir, 'proactive', Date.now(), { scene: pf.sceneNow({ gaming }) })
      } catch { return {level:'normal'} }
    },
    audit: e => expressionDelivery.record({...e,role:curRoleId()}),
    prepared: () => {
      // Prepared text is still an expression attempt; resource refusal must
      // preserve its candidate instead of bypassing admission with a quote.
      if(!localTalkAdmission().ok)return null
      const now=Date.now()
      const c=expression.due({dir:curWsDir,kinds:['local-ready'],now,limit:1})[0]
      const current=activity.current(curWsDir)
      if(c&&c.roleId===curRoleId()&&c.sourceAt<=now&&c.data?.source==='stage-generated'&&c.data.text&&current?.activityId===c.data.activityId){
        return{silent:false,lines:[c.data.text],candidateId:c.id,traceId:c.id,scene0:chatterSceneKey()}
      }
      return null // idle windows stay model-decided
    },
    onDelivered: delivery => {
      try { getDesktopAwareness().markExpressed() } catch {}
      if(delivery.returnCandidate)require('./activityReturn').delivered({dir:curWsDir,candidate:delivery.returnCandidate,roleId:curRoleId(),receipt:{...delivery.receipt,traceId:delivery.traceId},text:delivery.text})
      else if(delivery.candidateId)expression.settle({dir:curWsDir,id:delivery.candidateId,status:'said',by:'chatter',via:'displayed',text:delivery.text})
    },
    state: () => inner.state(),
    isBusy: () => chatBusy(),
    /* 0.87.0 D2 / 0.88.0 R4：他说过「这类提醒少一点」就真的拉长闲聊间隔（不影响正常问答）。
       带场景：工作时段说的「少提醒」只在工作时段生效（下班该有的问候照旧）。 */
    prefMult: () => {
      try {
        const pf = require('./interactionPref')
        let gaming = false
        try { gaming = !!spark.readGates().gameOn } catch { }
        const scene = pf.sceneNow({ gaming })
        return pf.allows(curWsDir, 'nudge', Date.now(), { scene }).mult
      } catch { return 1 }
    },
    // 0.46.74 学习会话开着=静音陪学，嘀咕全停（以前只挡查岗没挡嘴）
    studyActive: () => { try { return !!study.active(studySess) } catch { return false } },
    persona: () => { try { return (character.get() || {}).persona || '' } catch { return '' } },
    // 0.35.0：碎碎念要接得上现实，否则就是另一个不相干的人
    presence: chatterPresenceState,
    sharedBlock: watchSharedBlock,
    userStateBlock: () => sleepPolicy.block(nudgeRec),
    // 0.47.0 共同生活的回响：嘀咕也可以从旧线头里捞一件（素材不是指令，接不上就别提）
    echoHint: () => { try { const p = getProjects(); return p ? p.echoHint() : '' } catch { return '' } },
    // 0.47.1 到点的约定（原闹钟看情况通道）：她想起来自己决定提不提；说出口就收账
    duePlan: () => { try { return duePlanBlock('chatter') } catch { return '' } },
    /* 0.83.0：她开口了 → 到点的约定算有落脚点（不管那句是不是在提它）。
       候选台账里所有 due 都结算掉，别留到下一轮再提第二遍。 */
    consumeDuePlan: (why) => {
      try {
        for (const c of expression.due({ kinds: ['due'], limit: 4 })) {
          expression.settle({ id: c.id, status: 'dropped', why: String(why || 'decide'), by: 'chatter' })
        }
      } catch { }
    },
    // 0.45.44：把自己最近几句递回去防复读（「配合ノート」连说一晚的教训）
    recentVoices: (n, sinceMs) => { try { return inner.recentVoices(n, sinceMs).join('\n') } catch { return '' } },
    displeasure: () => { try { return inner.displeasure() } catch { return 0 } },
    gapScale: rebuke.gapScale,
    rhythm: getRhythm(),
    say: sayNarration,
    prepareSpeech: prepareNarration,
    cancelPreparedSpeech: token => narrationPreparation?.cancel(token),
    voiceOutcome: seq => require('../petBridge').voiceOutcome(seq),
    yieldsConversation: text => inner.speechIntent(text,'narration-handoff') === 'ask',
    // 0.46.77 多句独白等「真播完」再接下一句（渲染层 voice-done 回传）
    waitVoiceDone: (seq, ms) => { try { return require('../petBridge').waitVoiceDone(seq, ms) } catch { return Promise.resolve(true) } },
    note: (text,meta) => { try { inner.noteNarration(text,meta) } catch { } },
    // 0.46.50 被吞句变资产：咽回去的话落 suppress 事件（日记「想说说没说」+ 念头池）
    // 0.90.0：带上当前场景键（不续命去重 + 旧场景退出当前输入都在 inner 层做）
    noteSwallowed: (text, scene) => { try { inner.noteSuppress(text, { scene: String(scene || '') }) } catch { } },
    swallowedRecent: (n, scene) => { try { return inner.suppressRecent(n, 2 * 60 * 60 * 1000, scene) } catch { return [] } },
    // 0.46.51 情绪残余：被打断自主活动的扫兴残量（needs.deflated → 语气基调）
    // 0.62.4 追加低心情底色：self.mood 深度低迷（跨天残值）也进语气块（P0-3）
    mood: () => {
      let m = ''
      try { m = getNeeds().moodBlock() } catch { }
      let low = ''
      try { low = require('./needs').lowMoodBlockOf(selfMod.getState(curWsDir).mood) } catch { }
      return [m, low].filter(Boolean).join('\n')
    },
    // 0.74.0 缝②：原始 mood 数值（0~1，self.state 跨天残值）——chatter 用它收放
    // 自语节奏（<0.3 放慢 / <0.2 收住），措辞底色仍走上面的 mood()
    moodNum: () => {
      try {
        const m = Number(selfMod.getState(curWsDir).mood)
        return Number.isFinite(m) ? m : null
      } catch { return null }
    },
    // 0.74.0 缝②惦记实时层：她此刻心里正惦记什么（第一人称块；空串=没有）
    preocc: () => { try { return preoccBlock() } catch { return '' } },
    // 0.56.5 心境：三股压力（好奇/想分享/无聊）翻译成「她此刻心里憋着什么」。
    // 以前 chatter 只吃 deflated，三股压力一个都没接——所以她的自语能描述屏幕，
    // 却没有一句是「我想要」。这里给的是处境，不是任务（goalBlockOf 是给活动用的）。
    urge: () => { try { return getNeeds().urgeBlock() } catch { return '' } },
    // 0.59.0 主动回忆：安静时自己想起几天前的事（概率+节流在 recallHint 里）
    recall: () => { try { return recallHint() } catch { return '' } },
    // 0.62.1 时间流逝：距上次做事/写手记/说话的真实间隔（隔了几天不该像时间冻结）
    flow: () => { try { return dayflow.flowBlockOf(curWsDir, Date.now()) } catch { return '' } },
    // 0.58.2 合流：免预算 + 本地专用调用（两个都给才生效，缺一个退回老行为）
    free: () => { try { return talkFreeNow() } catch { return false } },
    chat: (a) => chatForTalk(a),
    // 0.46.54 听觉：耳朵里此刻的声音（安静且无事 → 空串，不浪费预算不装模作样）
    hear: () => { try { return hear.block() } catch { return '' } },
    // 0.48.0 声纹：最近验过的一句「是谁在说」（3 分钟内有效，没验过 → 空串）
    voice: () => { try { return voiceprint.block() } catch { return '' } },
    // 0.46.0 自言自语系统：独白状态 + 此刻的活动素材（嘀咕要有内容依据）
    soliloquy: getSoliloquy(),
    activity: () => {
      const bits = []
      try {
        const fg = require('../fullscreen').foreground()
        if (!cfg().desktopAwarenessOn && fg && fg.name) bits.push('他屏幕前开着的窗口：' + String(fg.title || fg.name).slice(0, 80))
      } catch { }
      try {
        const j = autonomy.recentJournalText(curWsDir, 3)
        if (j && j.length) bits.push('你最近自己做的事：' + j.join('；').slice(0, 240))
      } catch { }
      try {
        const st = getSoliloquy() && getSoliloquy().current()
        if (st && st.lines.length) bits.push('（你有一条没说完的独白：「' + st.topic + '」，已说 ' + st.lines.length + ' 句）')
      } catch { }
      return bits.join('\n')
    }
  })
  return chatterInst
}

/* ---------------- 她自己待着（0.37.0，curiosity） ----------------
 * 到 0.36.0 她所有的主动行为都是被逼出来的：黏人（你不理）、碎碎念（随机到点）、
 * 做梦（睡前）、陪看（你开了刷B站）。没有一条是「她自己想干点什么」。
 * 这里补上：她一个人待着时，看一眼前台在跑什么、屏幕上有什么字、自己记过什么，
 * 挑一件感兴趣的做掉，记进事件流（日记与下一轮提示词都会带）。
 * 边界：只能看与想，不替主人动鼠标——那是 CUA 的活，是命令不是消遣。
 */
function curiosityMaterial ({selfOnly=false}={}) {
  memory.projectText(curRoleId(), '')
  const c = cfg()
  let canObserve = false
  try {
    const input = inputSource.singleton.snapshot()
    canObserve = !selfOnly && presenceState() === 'here' && input.available === true &&
      Number.isFinite(input.humanIdleMs) && input.humanIdleMs < 5 * 60 * 1000
  } catch { }
  let fg = null
  try { if (canObserve && !c.desktopAwarenessOn) fg = require('../fullscreen').foreground() } catch { }
  let subtitle = ''
  try { subtitle = !canObserve || c.desktopAwarenessOn ? '' : screenText.render() } catch { }
  let memText = ''
  try { memText = memory.summaryText((character.get() || {}).id, '') } catch { }
  let didToday = []
  try {
    didToday = inner.selfLog(4).map((e) => {
      if (!e || !e.text) return ''
      if (e.meta && e.meta.evidence === 'verified') return e.text
      return (e.meta && e.meta.evidence === 'unverified-model-output'
        ? '（未核实自述）'
        : '（旧记录，来源未标注）') + e.text
    }).filter(Boolean)
  } catch { }
  const rl = c.replyLang || 'zh'
  const langRule = rl === 'auto'
    ? '用你平时说话的语言。'
    : '只使用' + ({ zh: '中文', en: '英文', ja: '日文' }[rl] || '中文') + '。'
  return {
    fg,
    subtitle,
    memory: memText,
    didToday,
    persona: (character.get() || {}).persona || '',
    langRule
  }
}

function getCuriosity () {
  if (curioInst) return curioInst
  curioInst = curiosity.createCuriosity({
    localFree: talkFreeNow,
    eligibility: () => talkFreeNow()?localSelfWorkAdmission():activeExpressionGate(),
    expressionEligibility: activeExpressionGate,
    contextKey: outputContext,
    spark,
    chat: args => talkFreeNow()?chatForTalk({...args,taskKind:'self-work'}):(llm.chatStreamAuto||llm.chatStream)(args),
    cfgGet: () => cfg(),
    log,
    presence: presenceState,
    proactivePreference: () => {
      try {
        const pf = require('./interactionPref')
        let gaming = false
        try { gaming = !!spark.readGates().gameOn } catch { }
        return pf.allows(curWsDir, 'proactive', Date.now(), { scene: pf.sceneNow({ gaming }) })
      } catch { return { level: 'normal', mult: 1 } }
    },
    displeasure: () => { try { return inner.displeasure() } catch { return 0 } },
    quiet: () => { try { return Number((inner.state() || {}).quiet) || 0 } catch { return 0 } },
    busy: () => chatBusy(),
    talkedAt: () => { try { return Number((inner.state() || {}).lastTalkAt) || 0 } catch { return 0 } },
    stats: () => {
      try {
        const list = inner.selfLog(0) // 只含今天
        const last = list.length ? list[list.length - 1] : null
        return { countToday: list.length, lastAt: last ? Number(last.t) || 0 : 0 }
      } catch { return { countToday: 0, lastAt: 0 } }
    },
    collect: curiosityMaterial,
    note: (desc, meta) => { try { inner.noteSelf(desc, meta) } catch { } },
    // Only verified activity results may become durable experience; generated curiosity text is a reflection.
    onAct: (desc) => { try { distillExperience('她自己找了件事做：' + desc, '好奇心').catch(() => { }) } catch { } },
    rhythm: getRhythm(),
    say: sayNarration
  })
  return curioInst
}

function startCuriosity () {
  try {
    if (cfg().curiosityOn === false) return // 关着就别起定时器（省一次每 5 分钟的 tick）
    getCuriosity().start()
  } catch (err) { log('[curiosity] 启动失败: ' + (err && err.message)) }
}
function stopCuriosity () {
  try { if (curioInst) curioInst.stop() } catch { }
}

/* ---------------- 黏人模式（0.22.0，移植 ohwhale companion 插件，MIT） ----------------
 * 主人太久没理她 → 阶梯式主动找（60/180/360 分钟 + 每 3h 换角度）。
 * 「我去睡了」静默 7 小时且计时挪到睡醒那一刻；问句不算睡觉宣言。
 */
const idleNudge = require('./idleNudge')
const attentive = require('./attentive')   // 0.47.0 她懂你：状态触发器（§5.15 陪伴感 2.0）
/* 0.53.0 sparkBus：她的「想说话/想行动」统一调度（第三批⑦，信封抄 AIRI spark-notify，MIT）。
 * 全局闸收口一处——原来 sleepQuiet 闭包在 index.js 定义 2 遍、autonomy.js 3 遍；
 * stage/autonomy 起场前统一 claim 占用（「两个模块同时开口」类 bug 的土壤就此消除） */
const spark = require('./sparkBus').singleton
spark.registerGate('sleepQuiet', () => sleepQuietNow())
spark.registerGate('busy', () => chatBusy())
spark.registerGate('gameOn', () => { try { return require('../gameMode').state().on } catch { return false } })
let nudgeTimer = null
/* 0.45.91 黏人状态落盘：原来 nudgeRec 只在内存里，一重启 sleepUntil / baseAt 全丢。
 * 用户 11-02 实锤：23:39 她已经判定「静默到明早 06:39」，23:43 部署重启，
 * 23:56 就又开始搭话，然后整夜 9 次（01:28 / 01:32 / 02:28 / 03:20 / 04:07 / 06:59 / 07:02）。
 * 静默承诺必须跨进程活着，否则「说了晚安还一直说话」永远修不掉。 */
/* 路径惰性解析：模块可能在 app.ready 之前就被 require，那一刻 getPath 会抛，
 * 若把结果缓存在模块级常量里，落盘就永久静默失效（静默失败正是这个项目最大的坑）。 */
function nudgeStatePath () {
  let ws = ''
  try { ws = curWsDir } catch { }
  try { return ws ? require('node:path').join(ws, 'pc', 'nudge-state.json') : require('node:path').join(require('electron').app.getPath('userData'), 'nudge-state.json') } catch { return '' }
}
function loadNudgeRec () {
  try {
    const p = nudgeStatePath()
    if (!p) return null
    return JSON.parse(require('node:fs').readFileSync(p, 'utf8'))
  } catch { return null }
}
function saveNudgeRec () {
  try {
    const p = nudgeStatePath()
    if (!p) return
    require('node:fs').mkdirSync(require('node:path').dirname(p), { recursive: true })
    require('node:fs').writeFileSync(p, JSON.stringify({
      workspace: curWsDir || '', sleepEvent: nudgeRec.sleepEvent || null,
      stage: Number(nudgeRec.stage) || 0,
      lastProactiveAt: Number(nudgeRec.lastProactiveAt) || 0,
      nextTryAt: Number(nudgeRec.nextTryAt) || 0,
      baseAt: Number(nudgeRec.baseAt) || 0,
      sleepUntil: Number(nudgeRec.sleepUntil) || 0,
      sleepArmed: Number(nudgeRec.sleepArmed) || 0,
      careStudyDay: String(nudgeRec.careStudyDay || ''),
      missingDay: String(nudgeRec.missingDay || '')
    }), 'utf8')
  } catch { }
}
let nudgeRec = Object.assign({ stage: 0, light: false, lastProactiveAt: 0, nextTryAt: 0, baseAt: 0, sleepUntil: 0, sleepArmed: 0 }, loadNudgeRec() || {})
/* 0.83.0 阶段 3：欢迎回来的计时账本（welcome-state.json / welcomeRec）整体删除。
 * 它原是「离开时长」的第二条事件源（第一条是 missing.js），同一次回来两边各说一句；
 * 现在事件与有效期都在 expression 候选里，跨重启恢复也由候选台账负责。
 * 旧文件留着不读不写——删了也无害，只是不碰别人的用户目录。
 * 0.54.4 问候互斥账本（跨链）保留：nudge 欢迎 / watch 时间观念 back 两边谁先开口都记一笔，
 * 另一边 10 分钟内让位——11-12 实锤主人 8 分钟内听到两次早上好。 */
const GREET_EXCL_MS = 10 * 60 * 1000
/* 0.54.9 刚说过话就不迎：他 5 分钟内在打字聊天，就不存在「欢迎回来」这回事
   （11-12 傍晚实锤）。判定已收进 expression.decide('just-talked')。 */
const TALK_EXCL_MS = 5 * 60 * 1000
let welcomeGreetAt = 0

/** 阶梯台词：persona + 情境提示，语言跟 replyLang 设置走。
 *  avoid：硬闸判出的「刚说过、别再碰」的那句（重生成时作为禁语递进去） */async function nudgeLineByHint (hint, avoid) {
  const c = cfg()
  if (!c.apiBaseUrl || !c.apiModel) return ''
  const rl = c.replyLang || 'zh'
  const langRule = rl === 'auto'
    ? '用与角色平时说话相同的语言。'
    : '只使用' + ({ zh: '中文', en: '英文', ja: '日文' }[rl] || '中文') + '。'
  // 0.45.44 防复读：把最近几句主动说过的话递回去（没有这面镜子，
  // 模型每次都凑同一个道具——真机实锤「配合ノート」连说一晚）
  let voices = ''
  // 0.46.42 镜子同款时间窗：几小时前的台词不该再当「最近说过」误导生成
  try { voices = inner.recentVoices(6, voicesim.REPEAT_WINDOW_MS).join('\n') } catch { }
  // 0.45.91 硬闸重生成：镜子没拦住时，这里把原句点名叫出来当禁语
  const banBlock = avoid
    ? [{ role: 'system', content: '【这句你刚说过，绝对不许再用同样的开头、同样的道具、同样的句式】\n' + String(avoid).slice(0, 80) + '\n换一个完全不同的场景/动作/话题来开口。' }]
    : []
  try {
    const res = await (llm.chatStreamAuto || llm.chatStream)({
      baseUrl: c.apiBaseUrl, apiKey: c.apiKey, model: c.apiModel,
      messages: [
        { role: 'system', content: String((character.get() || {}).persona || '').slice(0, 900) },
        // 0.35.0：不带上下文她就会说出跟你们最近聊的毫无关系的话（用户 10-29 反馈）
        // 0.45.42：watchSharedBlock 自身已按优先级排好并在 4000 截断，这里不再二次砍半
        ...(watchSharedBlock() ? [{ role: 'system', content: '【你知道的事（记忆与最近对话，主动开口要接得上）】\n' + watchSharedBlock() }] : []),
        // 0.46.59 主动开口也要知道现在几点：11-06 18:25 她把记忆里「学到 0:20」的旧约定
        // 当成快到的截止，说出「もうすぐ0時20分だね」（实际 18:25）。单源块见 dayflow.nowBlockOf。
        { role: 'system', content: dayflow.nowBlockOf() },
        ...(voices ? [{ role: 'system', content: '【你最近几次主动说过的话（别再重复这些话题、道具和句式，换点别的来说）】\n' + voices }] : []),
        ...banBlock,
        { role: 'user', content: '【当前情境】\n' + hint +
          '\n\n现在是你主动发起，不是回复对方。只输出你要说的话本身，不要解释、不要加引号、不要写旁白，不要换行。\n语言：' + langRule }
      ],
      temperature: 0.95
    })
    return String(res.content || '').trim().replace(/\s*\n+\s*/g, ' ').slice(0, 120)
  } catch (err) {
    log('[nudge] 生成失败：' + (err && err.message))
    return ''
  }
}

/* 0.45.91 主动开口的复读硬闸（黏人阶梯 + 欢迎回来共用）
 * 用户 11-02：「说了晚安之后还会一直说话，还是一直重复说话的」。
 * 实锤：整夜 9 次，其中「あ、戻った。……配合の数字、見直してた」出现 4 次
 * （01:28 / 04:07 / 06:59 / 09:28）——「防复读镜子」只是提示词，模型照样凑同一道具。
 * 这里跟 chatter/watch 一样上真闸：跟最近说过的比对，雷同就重新生成一次，
 * 还雷同就不开口（宁可安静，也不做复读机）。 */
const proactiveGate = require('./proactiveGate').createGate({
  size: 12,
  // 0.46.42 黏人阶梯的撞车历史也走时间窗（跨小时的老台词不算复读）
  extraHistory: () => { try { return inner.recentVoices(6, voicesim.REPEAT_WINDOW_MS) } catch { return [] } }
})
const noteProactiveSaid = (text) => proactiveGate.note(text)
const proactiveRepeat = (text) => proactiveGate.check(text)

/* 0.98.5 主动开口的节奏记账延到语音真播完（主人 11-24 反馈：显示出来就开始计时，
 * 下一句会顶着上一句的语音尾巴排上来——机器节拍）。语音关/合成崩/被打断都走
 * 超时兜底，账不会丢；被打断则按打断时刻起算（她真正闭嘴的时刻）。 */
async function noteTimeAfterVoice (seq, estimateSeconds, kind) {
  try {
    const s = Number(seq) || 0
    if (s > 0) {
      let interrupted = false
      try { interrupted = !!require('../petBridge').wasInterrupted(s) } catch { }
      if (!interrupted) {
        const est = Number(estimateSeconds) || 0
        await require('../petBridge').waitVoiceDone(s, Math.max(8000, est * 1000 + 8000))
      }
    }
  } catch { }
  try { getRhythm().note(kind || 'time') } catch { }
}

function makeNudgeLine (stage, mins, avoid) {
  // 0.47.0 阶梯没了：只剩 missing（1）一个阶段，兜底也指向它
  const hint = String(idleNudge.STAGE_PROMPTS[stage] || idleNudge.STAGE_PROMPTS[1])
    .replace('{mins}', String(mins))
  return nudgeLineByHint(hint, avoid)
}

/** 欢迎回来：离开一阵子刚回到电脑前，迎一句。
 *  0.45.19 隔了 ≥4 小时会把「上次聊到什么」递进情境，她能自然接上旧话头。
 *  0.83.0 阶段 3：情境里必须带上候选的证据（分离多久 / 这期间她在做什么 /
 *  有没有停着没做完的事），并明说「证据之外不许编」——这就是「表达有来由」。 */
function makeWelcomeLine (mins, avoid, cand) {
  const hint = String(idleNudge.STAGE_PROMPTS.welcome || '').replace('{mins}', String(mins))
  let gap = ''
  try { gap = dayflow.gapBlockOf(dayflow.loadLast(curWsDir), Date.now()) } catch { }
  let ev = ''
  try { ev = cand ? expression.evidenceOf(cand) : '' } catch { }
  const parts = [hint]
  if (ev) {
    parts.push(ev +
      '\n只能说上面这些事实：不许说「我把没做完的事又理了一遍」「我都有点担心了」这类没有依据的话；' +
      '上面没写你刚才在做什么，就不要声称自己做了什么。')
  } else {
    parts.push('【没有可引用的事实】只说「你回来了」这类当下能确认的话，不许编你刚才干了什么。')
  }
  if (gap) parts.push(gap)
  return nudgeLineByHint(parts.join('\n\n'), avoid)
}

/* ---------------- 0.45.12 QQ 主动找主人 ----------------
 * 主人不在电脑前时桌面通道全体哑火（0.35.0 的正确让位），但她在 QQ 上可以找他。
 * 红线与节流在 reach.js（只发主人名单、2 小时间隔、每天 3 次、凌晨静默）。 */
const reach = require('./reach')
let imApi = null   // main.js 注入 { connected(), cfg(), sendPrivate(uid, text) }
function setImApi (api) { imApi = typeof api === 'function' || (api && typeof api === 'object') ? api : null }

/* ---------------- 0.45.93 主动消息 → 0.47.1 收窄 ----------------
 * 主人 11-08 拍板「所有类似的定时硬触发设计都不该有」：排计划到点自动发（qq_plan）整体退役。
 * 剩两条真入口：qqSendNow（她此刻的判断，立刻发）与 tryQqReach（missing 状态触发，0.47.0）。
 * 她答应「晚点给你发」= 记忆里的约定（带绝对日期），到点看情况兑现，不再有定时器兜底。
 */
const REACH_PLAN_FILE = () => {
  try { return require('node:path').join(require('electron').app.getPath('userData'), 'reach-plan.json') } catch { return '' }
}
function loadReachRec () {
  try {
    const j = JSON.parse(require('node:fs').readFileSync(REACH_PLAN_FILE(), 'utf8'))
    return (j && j.rec) || null
  } catch { return null }
}
/* 0.47.1 计划簿退役：旧文件里残留的 plans 一律忽略并顺手清掉（改前留 .bak-0.47.1 备份） */
function migrateRetiredPlans () {
  try {
    const f = REACH_PLAN_FILE()
    if (!f) return
    const j = JSON.parse(require('node:fs').readFileSync(f, 'utf8'))
    if (Array.isArray(j && j.plans) && j.plans.length) {
      require('node:fs').copyFileSync(f, f + '.bak-0.47.1')
      require('node:fs').writeFileSync(f, JSON.stringify({ rec: j.rec || null }, 'utf8'))
      log('[reach] 退役了 ' + j.plans.length + ' 条排期主动消息（0.47.1 定时硬触发下架）')
    }
  } catch { }
}
let reachRec = loadReachRec() || { lastAt: 0, day: '', count: 0 }
let lastImmediateSendAt = 0
// 0.45.98 同句去重：模型重试 / 连点几次工具时，同一句话不该在 QQ 上刷出四条
// （用户 11-02 的截图：一模一样的一句发了四遍）。这里只拦「同文」，不同的话照发。
let lastSendNorm = ''
let lastSendNormAt = 0
let lastSendShown = ''
function saveReachPlans () {
  try {
    const f = REACH_PLAN_FILE()
    if (!f) return
    require('node:fs').writeFileSync(f, JSON.stringify({ rec: reachRec }, 'utf8'))
  } catch { }
}

/* ---------------- 0.45.97 屏幕陪伴 / QQ 只算一次 ----------------
 * 用户 11-02：「主动发的这个跟屏幕陪伴这边应该是冲突的设计，
 * 这两个地方只要有一边发了都算发，这样就可以了。」
 *
 * 以前是单向记账：QQ 发完会记进黏人阶梯（nudgeRec.onSent），但桌面说话 QQ 那边看不见 ——
 * 于是她刚在屏幕前说完一句，转头又在 QQ 上补一句意思差不多的话，像两个人。
 * 现在两边共用 reachRec 这一笔账（lastAt + 随机 nextAt），任意一边开口，另一边就安静到下次到点。
 */
function noteSpoke (opts) {
  const t = Date.now()
  const stage = (opts && opts.stage) != null ? Number(opts.stage) : null
  reachRec = reach.onSent(reachRec, t)
  nudgeRec = stage != null
    ? idleNudge.onSent(nudgeRec, stage, t)
    : Object.assign({}, nudgeRec, { lastProactiveAt: t })
  try { saveNudgeRec() } catch { }
  saveReachPlans()
  return t
}

/** 主动消息的收件人（只发主人名单；没配就永远不发） */
function reachTarget () {
  const ic = imApi ? imApi.cfg() : null
  const uid = String((ic && (ic.reachAccount || (Array.isArray(ic.ownerAccounts) && ic.ownerAccounts[0]))) || '').trim()
  return { ic: ic || {}, uid, connected: !!(imApi && imApi.connected && imApi.connected()) }
}

/** 真正发出去的那一步（三个入口共用）：发成功的话进本体聊天史 */
async function deliverReach (text, tag) {
  const context0 = outputContext()
  if (presenceClaims.claimsReturn(text) || (sleepQuietNow() && tag !== 'sleep')) return {ok:false,error:'continuity-guard'}
  // 0.45.98 发之前先洗：剥「（QQ）」前缀；模型若自己附了括号译文，就取那半句当正文
  const raw = replyText.stripChannelTag(String(text || '')).trim().slice(0, 500)
  const body = replyText.stripEchoTranslation(raw)
  if (!body) return { ok: false, error: '没有内容可发' }
  const { uid, connected } = reachTarget()
  if (!imApi) return { ok: false, error: 'QQ 通道还没接上（还在启动）' }
  if (!connected) return { ok: false, error: 'QQ 没连上（NapCat/OneBot 掉线），这条没发出去' }
  if (!uid) return { ok: false, error: '还没绑定他的 QQ 号，不能发给别人' }
  /* 0.45.94 QQ 是纯文字通道，没有「气泡 + 字幕」两层：她按 replyLang 说日语时，
   * 推过去就是一句主人读不懂的日语（用户原话：「确实是日语发的没有翻译」）。
   * 0.45.98 改成**只发译文**：一条消息只有一种语言——桌面那套「说日语、显示中文」
   * 在文字通道上就等价于「只显示中文」。以前把原文和译文拼在同一条里，
   * 用户 11-02 看到的就是一段日语后面接一段括号中文，读起来像发了两遍。
   * 翻译失败不影响发送（宁可发原文，也别因为翻译挂了整条不发）。 */
  let t = body
  let shown = replyText.echoTranslation(raw)
  try {
    const c = cfg()
    const target = subtitleTarget(body, c.subLang || 'off')
    if (target) {
      const tr = await translateLine(c, body, target)
      if (tr) { shown = tr; t = tr }
    }
  } catch (e) { log('[reach] 主动消息翻译失败（发原文）：' + (e && e.message)) }
  if (!t) { t = body; shown = '' }
  t = t.slice(0, 900)
  if (context0 !== outputContext() || presenceClaims.claimsReturn(t) || (sleepQuietNow() && tag !== 'sleep')) return {ok:false,error:'stale-context'}
  try {
    await imApi.sendPrivate(uid, t)
  } catch (e) {
    log('[reach] 发送失败(' + tag + ')：' + (e && e.message))
    return { ok: false, error: '发送失败：' + String((e && e.message) || e) }
  }
  reachRec = reach.onSent(reachRec, Date.now())
  statBump('reachSent')
  saveReachPlans()
  // 0.45.97 反向记账：QQ 上刚说过话，桌面那几条通道（看屏/碎碎念/欢迎回来）先别贴上来
  nudgeRec = Object.assign({}, nudgeRec, { lastProactiveAt: Date.now() })
  try { saveNudgeRec() } catch { }
  try { getRhythm().note('time') } catch { }
  log('[reach] 已发 QQ（' + tag + '）：' + t.slice(0, 40))
  // 0.45.98 账本里存「她原本那一句 + 字幕」，跟桌面同构（以前存的是「原文+括号译文」合体，
  // 模型读到就学样，新回复也开始自带译文和（QQ）前缀）。场合标注在组装上下文时才加。
  qqNote({
    assistant: body,
    sub: shown && shown !== body ? shown : '',
    self: (tag === 'away' || tag === 'sleep') ? '（我用 QQ 发消息找他）' : ''
  })
  return { ok: true, text: t, at: Date.now() }
}

/** 立刻发一条（话题被提起、对方要求、或她自己想说）——不吃时段限制。
 *  0.45.98：同一句话 10 分钟内不重复发（当成功返回，模型就不会当成失败一直重试）；
 *  不同的话只隔 3 秒（原来 8 秒的硬闸会让模型误以为「发送通道锁死了」）。 */
async function qqSendNow (text, tag) {
  const now = Date.now()
  const norm = replyText.stripChannelTag(String(text || '')).replace(/\s+/g, '').slice(0, 500)
  if (norm && norm === lastSendNorm && now - lastSendNormAt < 10 * 60000) {
    log('[reach] 同一句刚发过（' + Math.round((now - lastSendNormAt) / 1000) + 's 前），跳过重复发送')
    return { ok: true, duplicate: true, note: '这句刚刚已经发过（没有重复发）。想说别的就换个内容，别再发同一条。', text: lastSendShown }
  }
  if (now - lastImmediateSendAt < 3000) return { ok: false, error: '刚发过一条，等两三秒再说' }
  const r = await deliverReach(text, tag || 'qq_send')
  if (r.ok) {
    lastImmediateSendAt = Date.now()
    if (norm) { lastSendNorm = norm; lastSendNormAt = lastImmediateSendAt; lastSendShown = String(r.text || '') }
  }
  return r
}

/** 排一条计划：at 支持 'HH:MM'（今天/明天自动判断）、ISO、或 'in 30m' 这类相对时间 */
/** 把「距下次谷时窗口」的毫秒说成人话（谷时模式的 qqReachPrompt 用，audit ② 0.46.0 接线） */
/** 桌面聊天里她需要知道的「我什么时候会去找他」——提示词用，随配置现算。
 *  0.47.1：qq_plan 三工具退役，只剩 qq_send 一条口子；答应的事走记忆里的约定，到点看情况。 */
function qqReachPrompt () {
  const { uid, connected } = reachTarget()
  return '【主动在 QQ 上找他】' + (connected ? 'QQ 现在是连着的。' : 'QQ 此刻没连上（发了会失败，先跟他说一声）。') +
    (uid ? '' : '（注意：还没配他的 QQ 号，不能主动发。）') + '\n' +
    '工具只有一个：qq_send(text)——**此刻想发就立刻发**（不受时段限制）。\n' +
    '【硬规则】\n' +
    '1) 你们聊到「你什么时候会主动给我发消息 / 会不会找我」这类话题时，**当场就用 qq_send 发一条**，别只回答问题。\n' +
    '2) 对方说「现在给我发一条」→ qq_send，别说你做不到、别用 exec_command 折腾。\n' +
    '3) 发失败了（工具返回 error）就如实说失败原因，**不许假装发过**。\n' +
    '4) 你答应「晚点给你发 / 到点提醒你」这类约定 → 记进记忆（带绝对日期），到点看他的状态自然兑现；\n' +
    '   没有定时任务替你兑现，也不许排定时任务（这类设计已按他的要求全部退役）。\n' +
    '5) QQ 主要用在「他不在电脑前」的时候；人就在电脑前，你直接开口说话就行，不用绕到 QQ。\n' +
    '6) 屏幕上的陪伴和 QQ 是同一件事：任意一边开过口，另一边就不会跟着补一句（别把同一句话说两遍）。\n' +
    '7) qq_send 的 text 只写**一种语言**：那条会被翻成他能读的字，你别自己再附一段括号译文，也别加「（QQ）」这类前缀。\n' +
    '8) 同一句话发过一次就够了——工具返回 duplicate 表示「已经发过了」，换个内容再说，别重发同一条。'
}

/* 0.45.14 今日互动统计（社交数据面板数据源）：统一在出口打点，当日内存计数 */
const interactStats = { day: '', said: 0, reviewAdded: 0, reachSent: 0 }
function statRoll () {
  const d = new Date()
  const k = d.getFullYear() + '-' + (d.getMonth() + 1) + '-' + d.getDate()
  if (interactStats.day !== k) {
    interactStats.day = k
    interactStats.said = 0
    interactStats.reviewAdded = 0
    interactStats.reachSent = 0
  }
}
function statBump (k, n) {
  statRoll()
  interactStats[k] += Number(n) || 1
}

/** QQ 场合的找他台词：触发源 0.47.0 起只剩「一整天没见」，语气是「我在」不是追问 */
async function makeReachLine (stage, mins) {
  const base = String(idleNudge.STAGE_PROMPTS[stage] || idleNudge.STAGE_PROMPTS[1])
    .replace('{mins}', String(mins))
  const hint = base + '\n\n【场合变了】他现在不在电脑前。你要去 QQ 上给他发消息——像随手发的手机消息，短，一两句，别长篇大论。'
  return nudgeLineByHint(hint)
}

/** 主人不在电脑前 + 黏人阶梯到点 → 试探 QQ（内部全部节流，失败静默）
 *  0.45.97：走 deliverReach 统一出口——以前这里直连 sendPrivate，绕过了翻译，
 *  于是「她确实发了消息，但是你读不懂的日语」（用户 11-02 的原话）。 */
async function tryQqReach (stage, idleMs) {
  try {
    const now = Date.now()
    const ic = imApi ? imApi.cfg() : null
    // 0.74.0 缝①：心情低迷时主动找他这条线收着（gate 里 why='low-mood'）
    let moodNow = null
    try { moodNow = Number(selfMod.getState(curWsDir).mood) } catch { }
    const gate = reach.shouldReach(reachRec, ic, {
      now,
      connected: imApi ? imApi.connected() : false,
      mood: Number.isFinite(moodNow) ? moodNow : null
    })
    if (!gate.ok) return
    const mins = Math.max(1, Math.floor(idleMs / 60000))
    const text = await makeReachLine(stage, mins)
    if (!text) return
    const r = await deliverReach(text, 'away')
    if (!r.ok) { log('[reach] 主人不在电脑前，QQ 那条没发出去：' + r.error); return }
    nudgeRec = idleNudge.onSent(nudgeRec, stage)   // 发了就算这个阶段开过口
    saveNudgeRec()
    log('[reach] 主人不在电脑前，QQ 找他（第 ' + stage + ' 阶）：' + String(r.text || text).slice(0, 40))
    try { inner.noteNarration('他不在电脑前，我去 QQ 上找他说了句话') } catch { }
  } catch (e) {
    log('[reach] QQ 找人失败: ' + (e && e.message))
  }
}

/* 0.45.72 睡前的那句 QQ（用户 11-01：「qq 上也没有主动找我」）。
 *
 * 她说「寂しくなったら QQ に行くね」，主人也回「寂寞了就来 qq 找我吧，
 * 我给你设置了特别关注」—— 然后整夜一条也没发。
 * 根因在 nudge tick：`if (sleepUntil) return` 挡在 tryQqReach 前面，而 onSleepDeclared
 * 又把 baseAt 推到他该醒的时刻，于是「去睡了」之后 QQ 通道等于物理断开。
 * 这里不等阶梯：他一道晚安，她就真去 QQ 说一句（reach 的全套红线照旧生效）。 */
const SLEEP_REACH_HINT = '他刚刚说他要去睡了。你们今晚说好了「寂寞了可以在 QQ 上找他」。' +
  '现在去 QQ 给他发一句——像手机上的短消息，一两句就够，道个晚安，或者留一句你今晚还想说的话。' +
  '不要问他几点睡、不要要求他回、不要长篇大论。'

let goodnightBusy = false
let lastGoodnightAt = 0

async function tryQqGoodnight () {
  // 同一句「晚安」会被两条入口各通知一次（onUserSpoke + handleMessage），
  // 而且主人可能连说两句。锁 + 半小时窗，保证一晚上只去一次。
  if (goodnightBusy) return
  if (lastGoodnightAt && Date.now() - lastGoodnightAt < 30 * 60 * 1000) return
  goodnightBusy = true
  try {
    const now = Date.now()
    const ic = imApi ? imApi.cfg() : null
    // 「晚安」是当场承诺（他就在跟你道别），不吃谷时窗口：说了要去 QQ 找他，就得真去。
    // 0.46.67 也不吃共用账本的冷却——11-06 晚真机实锤：屏幕刚开过口，三次晚安
    // 全被 cooldown 拦下（[reach] 睡前没去 QQ：cooldown ×3），承诺被账本毁约。
    const gate = reach.shouldReach(reachRec, ic, { now, connected: imApi ? imApi.connected() : false, bypassWindow: true, bypassCooldown: true })
    if (!gate.ok) { log('[reach] 睡前没去 QQ：' + gate.why); return }
    const text = await nudgeLineByHint(SLEEP_REACH_HINT)
    if (!text) { log('[reach] 睡前那句没生成出来，这次不发了'); return }
    const r = await deliverReach(text, 'sleep')
    if (!r.ok) { log('[reach] 睡前 QQ 没发出去：' + r.error); return }
    lastGoodnightAt = now
    log('[reach] 他道晚安了，我去 QQ 说了一句：' + String(r.text || text).slice(0, 40))
    try { inner.noteNarration('他去睡了，我在 QQ 上跟他说了一句') } catch { }
  } catch (e) {
    log('[reach] 睡前 QQ 失败: ' + (e && e.message))
  } finally {
    goodnightBusy = false
  }
}

/* ---------------- 0.45.23 QQ 与本体同一本账 ----------------
 * 原来 QQ 聊天是「另一个她」：brain 有自己的聊天史，桌面的她完全看不见；
 * 她主动发 QQ 也不进自己的记忆。这里开两个口子，让两边共用本体 history.json：
 * - qqNote({user, assistant, self})：QQ 上的往来回写本体聊天史（桌面聊天能接上 QQ 话题）
 * - desktopHistoryTail(n)：本体最近几条给 QQ 侧当上下文（QQ 聊天能接上桌面话题） */
function qqNote ({ user, assistant: aText, self }) {
  try {
    const char = character.get()
    const hist = character.history(char.id)
    const at = Date.now()
    if (user) hist.push({ role: 'user', content: String(user), at, via: 'qq' })
    if (aText) hist.push({ role: 'assistant', content: String(aText), at: at + 1, via: 'qq' })
    if (self) hist.push({ role: 'assistant', content: String(self), at: at + 2, via: 'qq-self' })
    character.saveHistory(char.id, hist)
  } catch (e) { log('[companion] qqNote 失败: ' + (e && e.message)) }
  // 0.45.25 主账本在 assistant 会话（桌面聊天面板走那边）——必须双写才算真同步
  try {
    const a = require('../assistant')
    if (typeof a.qqNote === 'function') a.qqNote({ user, assistant: aText, self })
  } catch { }
}

/** QQ 侧的上下文取本体最近往来：以 assistant 会话（桌面面板的主账本）为准 */
function desktopHistoryTail (n) {
  try {
    const a = require('../assistant')
    if (typeof a.historyTail === 'function') {
      const t = a.historyTail(n)
      if (t && t.length) return t
    }
  } catch { }
  try {
    const hist = character.history(character.get().id) || []
    return hist.slice(-(Number(n) || 16)).map((m) => ({ role: m.role, content: String(m.content || '').slice(0, 300) }))
  } catch { return [] }
}

/** 主人开口：黏人计时清零；宣告睡觉则静默（生成期间说话由 tick 里 baseAt 变化兜底） */
function nudgeOnUser (text, opts = {}) {
  if (idleNudge.declaresSleep(text, Date.now())) {
    nudgeRec = idleNudge.onSleepDeclared(nudgeRec)
    nudgeRec.sleepEvent = { id: require('node:crypto').randomUUID(), at: Date.now(), source: 'user-declaration',
      channel: opts.channel || 'desktop', roleId: String((character.get() || {}).id || ''), workspace: curWsDir, grade: 'confirmed', expiresAt: null }
    saveNudgeRec()   // 0.45.91 静默承诺必须跨重启活着
    log('[nudge] 主人去睡了，静默到 ' + new Date(nudgeRec.sleepUntil).toLocaleString('zh-CN', { hour12: false }))
    // 0.45.72：桌面闭嘴，但她说过要去 QQ 找他 —— 这句必须真发生
    tryQqGoodnight().catch(() => { })
  } else {
    nudgeRec = idleNudge.onUserTalk(nudgeRec)
    saveNudgeRec()
  }
}

/** 0.22.0 补丁⑦：聊天真入口（assistant:send）通知主人开口——黏人计时清零 + 自我层事件。
 *  原来这两笔都挂在 companion:send 上，0.21 重构后聊天走 assistant:send，旧通道成了死路，
 *  主人明明一直在说话她还在喊「971 分钟没回我」（2026-10-27 实测踩中）。 */
function noteInteractionPreference (text) {
  const instruction = require('../../shared/memoryRevision.cjs').currentInstruction(String(text || '').trim())
  if (!instruction || /^[「“"『>]/.test(instruction)) return
  const pref = require('./interactionPref'), stored = pref.load(curWsDir)
  if (!stored.ok) return
  for (const item of pref.extract(instruction, { items: stored.items, now: Date.now() })) {
    const latest = pref.currentOf(curWsDir, item.scope, Date.now(), item.scene)
    if (latest?.evidence === item.evidence && latest.action === item.action) continue
    pref.apply(curWsDir, item, { now: Date.now(), source: 'user:desktop' })
  }
}

function noteOwnActivityIntent (text) {
  const instruction = require('../../shared/memoryRevision.cjs').currentInstruction(String(text || '').trim())
  // Only explicit present instructions apply. Fiction, quotation, questions,
  // hypothetical or negated cancellation must not retire a real activity.
  if (!instruction || /^(?:[「“"『>]|如果|假如|要是|别取消|不要取消)|[?？]/.test(instruction)) return null
  const p = activity.current(curWsDir)
  if (!p || !['running','paused'].includes(p.status) || p.roleId !== curRoleId()) return null
  const subjects = { write: '(?:写字|写手记|写作)', files: '(?:翻文件|读文件|看文件)', cook: '(?:模拟做饭|模拟烹饪|做饭)' }
  const subject = subjects[p.kind]
  if (!subject || !new RegExp('^(?:你)?(?:先别|不要继续|先不|停止)(?:再)?' + subject + '(?:了|吧|，|。|,|$)').test(instruction)) return null
  if (p.goal?.type === 'project') {
    const owner = getProjects()
    const project = owner.active()
    if (project?.id !== p.goal.projectId) return null
    const spaceDir = String(cfg().autonomyDir || '').trim() || require('node:path').join(curWsDir, 'her-space')
    const result = owner.record('用户明确改变主意，当前项目先放下。', { status: '放弃', artifacts: [] }, {
      roleId: p.roleId, projectId: project.id, revision: project.revision, spaceDir, activityOnly: true
    })
    if (result.blocked) return null
  }
  return activity.finish(p.activityId, { dir: curWsDir, status: 'abandoned', why: 'user-changed-mind',
    text: '用户明确改变主意：' + instruction.slice(0, 100), silent: true })
}

function onUserSpoke (text, opts) {
  try { autonomyInst?.invalidate() } catch { }
  try { stageInst?.invalidate('user-talking') } catch { }
  try { noteOwnActivityIntent(text) } catch { }
  try { noteInteractionPreference(text) } catch { }
  cancelSpeech('user-spoke')
  // 0.94.0（T 线二）：他正在做的事入账（煮饭/吃饭/回来……阶段理解，回来≠完成）。
  // 渠道跟句走：桌面=他在电脑前，im=手机/外部消息（不能独自证明回到电脑前）。
  try {
    const ch = (opts && ['desktop', 'im', 'voice'].includes(opts.channel)) ? opts.channel : 'desktop'
    const ue = userEvents.noteUserWords(curWsDir, text, { channel: ch, now: Date.now() })
    if (ue.handled) log('[userEvents] 事件入账：' + JSON.stringify(ue.acts) + (ue.ev ? ' → ' + ue.ev.kind + '/' + ue.ev.stage : ''))
  } catch (e) { log('[userEvents] 入账失败: ' + (e && e.message)) }
  // 0.35.0 在场判定最先更新：这句话可能就是在宣告「我出门了 / 我回来了」
  try {
    const r = getPresence().noteUserMessage(text, opts || {})
    if (r === 'leave') log('[presence] 进入离开状态（主人说出门）')
    else if (r === 'return') {
      log('[presence] 解除离开状态（主人说回来了）')
      // 0.90.0（DC 任务书 C）：用户明确宣告回来 = 可信证据。离开依据在案时
      // 直达 missing 的回来通道（来源=宣告）；没离开过就不制造回来事件。
      try { const mr = missingInst && missingInst.noteDeclaredReturn(); if (mr && mr.ok) log('[missing] 宣告回来已受理（离开 ' + Math.round(mr.awayMs / 60000) + ' 分钟）') } catch { }
    }
  } catch { }
  // 0.90.0（DC 任务书 C/DC05）：他开口 = 在场最强证据。在途的回来候选立即撤销
  // （欢迎还没说出口就闭嘴——他已经在说话了，再迎一句就是误欢迎）。
  try {
    for (const c of expression.due({ kinds: ['back'], limit: 4 })) {
      expression.settle({ id: c.id, status: 'dropped', why: 'user-talked', by: 'onUserSpoke' })
      log('[expression] 他开口了，撤销在途回来候选（' + c.id + '）')
    }
  } catch { }
  // 0.92.0（PC07，任务书 C5）：他发消息时她若在暂离——**先回应，不自动收摊**：
  // 一句消息不再结束暂离（「不得每次用户一句话都自动结束，也不得始终无视用户」）。
  // 回复链会拿到 roleAwayChatBlock（含「他刚开口，先回应」+ ⟦back⟧ 出口），
  // 是否提前回桌前由她自己决定（⟦back⟧ / 改口）。
  try {
    const ra = getRoleAway()
    const st0 = ra.status()
    if (st0.active) {
      ra.userSpoke()
      // 0.92.0（PC05，任务书 B4/C）：明确的纠正/召回让旧状态退位——
      // 「你不是要去吃饭吗」「怎么还在」= 暂离前提被戳破；「快回来吧」= 明确召回。
      const ai = require('./awayIntent')
      const retire = ai.isUserRecall(text) ? 'user-recall' : (ai.isUserCorrection(text) ? 'user-corrected' : '')
      if (retire) {
        const r = ra.end({ roleId: st0.roleId, seq: st0.seq, why: retire })
        if (r.ok) log('[roleAway] 他的' + (retire === 'user-recall' ? '召回' : '纠正') + '让旧暂离退位 → 续接事件就位')
      }
    }
  } catch { }
  try { inner.noteUser(text) } catch { }
  // 0.36.0 语义精判：词表只认字面，「车来了」「到公司了」「手机快没电了先不聊」全都认不出。
  // 这里异步过一遍模型看**意思**，回来补漏 / 撤错。不 await——判读再准也不该让回复慢一秒。
  try {
    inner.judgeUser(text, { presence: (opts && ['im','remote'].includes(opts.channel)) ? undefined : getPresence(), context: recentTurns() }).catch(() => { })
  } catch { }
  // 睡前做梦触发：主人说「去睡了」→ 记时刻，安静满 10 分钟后做一次梦（dream timer 判定）
  try { if (idleNudge.declaresSleep(text, Date.now())) sleepWantedAt = Date.now() } catch { }
  // 0.45.18 主人开口聊天 = 想分享泄压（攒的话有机会讲了/已经讲了）
  try { getNeeds().discharge('chat') } catch { }
  // 0.45.19 连续时间：记下主人最后说的话（隔了几小时再见面，她能自然接上）
  try {
    const df = dayflow.noteOwner(curWsDir, text, Date.now())
    if (df.newDay) log('[dayflow] 新的一天第一次说话')
  } catch { }
  try { nudgeOnUser(text, opts) } catch { }
  // 学习会话中：主人说话=回应查岗，misses 清零（回应到了）
  try { studySess = study.onUserTalk(studySess) } catch { }
  /* 0.45.68 赌气时主人一开口，气就消一半——嘴硬心软，不能真把冷战走到黑。
     但不会全消（heat 留在 angry 档），她要的是「你还理我」，不是「说句话就翻篇」。 */
  try {
    if (watchSt && watchSt.on && studyWatch.sulking(watchSt, Date.now())) {
      watchSt = Object.assign({}, watchSt, {
        sulkUntil: 0, heat: 50, lastHeatAt: Date.now(), nextAt: Date.now() + 10 * 60000
      })
      log('[studywatch] 主人说话了，罢工结束（气还剩一半）')
    }
  } catch { }
  /* 0.84.0 阶段 4：他开口 = 注意力最高优先级。
     听姿由渲染层在「听到声音的第一拍」做（RMS 只有那一层知道，且那边同时作废旧动作/旧字幕）；
     主进程这里**不再补一个点头**——两个入口各点一次就是重复动作，也正是这次要清的那类冲突。
     主进程只管它知道的事：开始生成 → 想（见 genAbort 处）。 */
  /* 0.86.0（第二轮 B1）：他已经开口了 —— 在途的「欢迎回来」当场作废。
     走候选层的 dropKind（真实用户事件驱动），欢迎链在生成完成后 stillValid 会看到
     already-dropped，于是那句欢迎不会补在他的提问/回答之后。 */
  try {
    const n = require('./returnEvents').cancel(expression, 'user-spoke')
    if (n) log('[expression] 他开口了 → 撤销 ' + n + ' 条在途欢迎候选')
  } catch { }
}

/** 最近几条对话（给语义判读器当语境：单句歧义大，反话尤其需要上下文） */
function recentTurns (n = 6) {
  try {
    const c = character.get() || {}
    if (!c.id) return []
    const h = character.history(c.id)
    return Array.isArray(h) ? h.slice(-n) : []
  } catch { return [] }
}

function startNudge () {
  stopNudge()
  if (nudgeTimer) return
  // 重启恢复：计时起点接主记忆账本里的 lastUserAt（没有就不追，baseAt=0 会被 24h 上限拦住）
  try {
    // 0.45.91 兜底：模块加载早于 app.ready 时 loadNudgeRec 会读空，这里补读一次，
    // 否则「晚安静默」在真重启后仍然会丢（正是要修的那个场景）。
    if (!nudgeRec.baseAt && !nudgeRec.sleepUntil) {
      const saved = loadNudgeRec()
      if (saved && (Number(saved.baseAt) || Number(saved.sleepUntil))) {
        nudgeRec = Object.assign(nudgeRec, {
          stage: Number(saved.stage) || 0,
          lastProactiveAt: Number(saved.lastProactiveAt) || 0,
          nextTryAt: Number(saved.nextTryAt) || 0,
          baseAt: Number(saved.baseAt) || 0,
          sleepUntil: Number(saved.sleepUntil) || 0,
          sleepArmed: Number(saved.sleepArmed) || 0,
          sleepEvent: saved.sleepEvent || null, workspace: saved.workspace || curWsDir
        })
        log('[nudge] 已恢复上次的黏人状态（静默到 ' + (nudgeRec.sleepUntil ? new Date(nudgeRec.sleepUntil).toLocaleString('zh-CN', { hour12: false }) : '无') + '）')
      }
    }
    const st = inner.state()
    const last = Number(st.lastUserAt) || 0
    if (last && !nudgeRec.baseAt) nudgeRec.baseAt = last
    // 静默期间不说话是「沉默」的，日志里什么都看不到 —— 排查时最容易误判成「修没修好」。
    // 这里明写一行：现在处于睡前静默，所以不主动开口。
    if (nudgeRec.sleepUntil && Date.now() < Number(nudgeRec.sleepUntil)) {
      log('[nudge] 静默中（他道过晚安）：到 ' + new Date(nudgeRec.sleepUntil).toLocaleString('zh-CN', { hour12: false }) + ' 之前不主动开口')
    }
  } catch { }
  nudgeTimer = setInterval(async () => {
    try {
      sweepDuePlan()                                     // 0.47.1 约定窗口过期收账（咽回去进念头池）
      try { getRoleAway().status() } catch { }           // 0.98.5 暂离到点及时结算（原为读时惰性结算，没人读就迟迟不「回来」）
      const c = cfg()
      if (c.idleNudgeOn === false) return
      const now0 = Date.now()
      if (chatBusy()) return                                  // 正在聊天不打扰
      if (sleepQuietNow()) return                              // 声明有效；到期/设备变化不唤醒，不生成 QQ 追问
      /* 0.47.0 她懂你①（§5.15 陪伴感 2.0）：陪学满两小时，一句不是催的关心。
       * 学习会话内嘀咕全停（0.46.74 静音陪学），但这条不是监工也不是嘀咕——
       * 是「一直在旁边的人」的口吻，一天最多一次，照走节奏器的 time 通道。 */
      if (study.active(studySess)) {
        try {
          const started = Number(studySess && studySess.startedAt) || 0
          const mins = started ? Math.floor((now0 - started) / 60000) : 0
          if (attentive.studyCareDue(mins, nudgeRec, now0)) {
            const gate = getRhythm().ask('time')
            const hint = String(attentive.PROMPTS.studyCare).replace('{mins}', String(mins))
            let text = gate.ok ? await nudgeLineByHint(hint) : ''
            // 复读硬闸：雷同就点名禁语重生成一次，还雷同就不开口
            let rep = text ? proactiveRepeat(text) : null
            if (rep) {
              log('[attentive] 陪学关心复读闸，换角度重生成')
              text = await nudgeLineByHint(hint, rep.against)
              rep = text ? proactiveRepeat(text) : null
              if (rep) { log('[attentive] 重生成仍雷同，这次收住'); text = '' }
            }
            // 说过/决定不说都记今天：这条一天只有一次，不重试（宁缺毋滥）
            nudgeRec = attentive.noteStudyCare(nudgeRec, now0)
            if (text) {
              saveNudgeRec()
              const pr = await sayProactive(text, { kind: 'nudge', mark: false })
              if (!expression.countsAsSaid(pr)) return
              noteProactiveSaid(text)
              noteTimeAfterVoice(pr && pr.seq, pr && pr.estimateSeconds)
              noteSpoke({})   // 两边一本账：桌面说了，QQ 那边也安静
              try { inner.noteNarration('陪他学了 ' + mins + ' 分钟，我跟他说了句只有旁边的人才看得见的话') } catch { }
              log('[attentive] 陪学满 ' + mins + ' 分钟，说了句关心的：' + text.slice(0, 30))
            } else {
              saveNudgeRec()
              if (!gate.ok) log('[attentive] 陪学关心没开口（' + gate.why + '）')
            }
          }
        } catch (err) { log('[attentive] 陪学关心异常：' + (err && err.message)) }
        return
      }
      const now = now0
      const st = presenceState()

      /* 0.46.56 睡醒等待：静默到期 ≠ 他醒了。他没回到电脑前（还在被窝里/手机上）
         就不开黏人阶梯——否则她按 baseAt=睡醒时刻算出「闲置 15 分钟」，
         大清早跑去 QQ 催（11-06 06:34/07:42 实锤）。他真的出现在电脑前的那一刻
         才算「早上好」：计时清零从头起，欢迎回来那条线自然接住。 */
      if (sleepPolicy.active(nudgeRec, now)) return

      /* 0.83.0 阶段 3（任务书「表达有来由」，缺口 D/F 主战场）：
         欢迎回来的**事件源只有一个**——missing.js 确认回来 → 登记 expression 候选（带证据）。
         这里只负责消费：取候选 → expression.decide 统一裁决 → 带证据生成 → sayProactive → settle。
         为什么删掉原来的离开时长计时账本：它本身就是第二条事件源，同一次回来会和
         missing 各说一句（缺口 F）；而 absence 只是一个数字，生成时没有任何事实可引，
         模型于是编出「我把没做完的事又理了一遍」（缺口 D）。
         被闸挡掉 = 这次不迎，候选直接 drop，绝不下一 tick 补发（0.54.5 的老规矩）。 */
      if (st === 'here') {
        const cand = (() => { try { return expression.due({ now, kinds: ['back'], limit: 1 })[0] || null } catch { return null } })()
        if (cand) {
          const awayMin = Math.round((Number(cand.data && cand.data.awayMs) || 0) / 60000)
          const drop = (why) => {
            log('[nudge] 回来候选不开口（' + why + '）：离开 ' + awayMin + ' 分钟')
            try { expression.settle({ id: cand.id, status: 'dropped', why, by: 'desktop' }) } catch { }
          }
          /* 0.86.0 B1：裁决要跑两次——生成前一次（该不该开口），生成后一次（现在还该不该）。
             等模型的十几秒里他可能已经开口、可能切了角色、静默窗口可能落下、
             候选也可能过期；0.85.0 只判第一次，于是旧欢迎会被补在回答后面。 */
          const decideNow = () => expression.decide(cand, {
            now: Date.now(),
            hushAllows: (k) => { try { return inner.hushAllows(k) } catch { return true } },
            sleepQuiet: sleepQuietNow(),
            displeasure: (() => { try { return Number(inner.displeasure()) } catch { return 0 } })(),
            lastUserAt: (() => { try { return Number(getPresence().get().lastUserAt) || 0 } catch { return 0 } })(),
            talkExclMs: TALK_EXCL_MS,
            lastSaidAt: (() => { try { return expression.lastSaidAt({ kind: 'back' }) } catch { return 0 } })(),
            gapMs: expression.GAP_MS.back,
            greetExclMs: GREET_EXCL_MS,
            lastGreetAt: welcomeGreetAt
          })
          const gate = decideNow()
          if (!gate.ok) drop(gate.why)
          else {
            const rg = getRhythm().ask('time')
            if (!rg.ok) drop('rhythm')
            else {
              /* 领取时固定身份：这条欢迎属于哪个角色/工作区，生成完成后要核对。
                 切了角色 → 旧角色的欢迎绝不进新角色的界面。 */
              const roleAtClaim = (() => { try { return String((character.get() || {}).id || '') } catch { return '' } })()
              const wsAtClaim = curWsDir || ''
              const genId = 'back-' + Date.now().toString(36)
              const got = (() => {
                try {
                  return expression.claim({ id: cand.id, by: 'desktop', now, roleId: roleAtClaim, workspace: wsAtClaim, genId })
                } catch { return { ok: false } }
              })()
              if (!got.ok) {
                log('[nudge] 回来候选已被别的渠道处理（' + (got.error || '?') + '）')
              } else {
                let text = await makeWelcomeLine(awayMin, null, cand)
                // 0.45.91 复读硬闸：雷同就点名禁语重生成一次，还雷同就不开口
                let rep = text ? proactiveRepeat(text) : null
                if (rep) {
                  log('[nudge] 欢迎回来复读闸：与「' + String(rep.against).slice(0, 18) + '」太像（' + rep.score.toFixed(2) + '），换角度重生成')
                  text = await makeWelcomeLine(awayMin, rep.against, cand)
                  rep = text ? proactiveRepeat(text) : null
                  if (rep) { log('[nudge] 欢迎回来复读闸：重生成仍雷同，这次不开口'); text = '' }
                }
                // 生成完了，但在**说出口之前**重新确认一遍：状态还是不是原来那件事
                const roleNow = (() => { try { return String((character.get() || {}).id || '') } catch { return '' } })()
                const again = (() => {
                  try {
                    return expression.stillValid({ id: cand.id, by: 'desktop', now: Date.now(), roleId: roleNow, workspace: curWsDir || '', genId })
                  } catch { return { ok: false, why: 'check-failed' } }
                })()
                const gate2 = again.ok ? decideNow() : { ok: false, why: again.why }
                if (!text) {
                  try { expression.settle({ id: cand.id, status: 'dropped', why: 'gen-empty', by: 'desktop' }) } catch { }
                } else if (!again.ok) {
                  // 他开口了 / 切了角色 / 过期了 —— 旧欢迎撤销，不许补在回答后面
                  log('[nudge] 欢迎回来撤销（' + again.why + '）：这句不说了')
                  try { expression.settle({ id: cand.id, status: 'dropped', why: again.why, by: 'desktop' }) } catch { }
                } else if (!gate2.ok) {
                  log('[nudge] 欢迎回来撤销（' + gate2.why + '）：生成期间状态变了')
                  try { expression.settle({ id: cand.id, status: 'dropped', why: gate2.why, by: 'desktop' }) } catch { }
                } else {
                  /* 0.86.0 B1：按**实际投递结果**结算。以前不管出口有没有说话，
                     都记 said + 推进「两次欢迎至少隔 2h」+ 记「迎了他一句」。 */
                  const res = await sayProactive(text, { kind: 'welcome', returnEventId: cand.id })
                  const ok = expression.countsAsSaid(res)
                  if (!ok) {
                    const why = (res && (res.reason || res.outcome)) || 'no-result'
                    log('[nudge] 欢迎回来没发出去（' + why + '）：不记 said')
                    try { expression.settle({ id: cand.id, status: 'dropped', why: why, by: 'desktop' }) } catch { }
                  } else {
                    noteProactiveSaid(text)
                    welcomeGreetAt = Date.now()   // 0.54.4 问候互斥：记账给 watch back 让位
                    noteTimeAfterVoice(res && res.seq, res && res.estimateSeconds) // 0.98.5 记账延到播完
                    try { expression.settle({ id: cand.id, status: 'said', by: 'desktop', text, now: Date.now(), via: res.outcome }) } catch { }
                    try { inner.noteNarration('他离开了 ' + awayMin + ' 分钟后回来了，我迎了他一句') } catch { }
                    log('[nudge] 欢迎回来（离开 ' + awayMin + ' 分钟，' + res.outcome + '）：' + text.slice(0, 30))
                  }
                }
              }
            }
          }
        }
        // 桌面黏人阶梯照常往下走（在电脑前才成立）
      } else {
        /* 0.45.12 主人不在电脑前 → 桌面闭嘴，但 QQ 可以找他：
           黏人阶梯照算，只是把「追问」换个场合发到 QQ（reach.js 全套节流红线）。 */
        if (nudgeRec.sleepUntil && now < nudgeRec.sleepUntil) return
        const base = Number(nudgeRec.baseAt) || 0
        if (!base) return
        const idle = now - base
        const stage = idleNudge.stageOf(idle, nudgeRec, now)
        if (!stage) return
        await tryQqReach(stage, idle)
        return
      }

      // 被明确批评过（整体负反馈高）→ 连追问都不该有
      try { if (Number(inner.displeasure()) >= 0.6) return } catch { }
      if (nudgeRec.sleepUntil && now < nudgeRec.sleepUntil) return
      const base = Number(nudgeRec.baseAt) || 0
      if (!base) return
      const idle = now - base
      const stage = idleNudge.stageOf(idle, nudgeRec, now)
      if (!stage) return
      // 0.43.0：黏人以前是第 4 条独立通道，完全绕过 0.42.0 的节奏器——
      // 于是它会跟刚说过的看屏/碎碎念撞在一起（三分钟内两句），然后又是一小时安静，
      // 正是节奏器想治的病。黏人是「关系事件」不是「内容播报」，所以按 time 类申请：
      // 不吃每小时预算，但守共享最小间隔，且开口后要让另外三条通道知道「刚说过话」。
      const gate = getRhythm().ask('time')
      if (!gate.ok) return
      const started = base
      let text = await makeNudgeLine(stage, Math.floor(idle / 60000))
      // 生成期间主人说话了（计时被清零/挪走）→ 作废不发
      if (nudgeRec.baseAt !== started) { log('[nudge] 生成期间主人说话了，作废'); return }
      // 0.45.91 复读硬闸（同欢迎回来）：点名叫出刚落过的句子，重生成一次
      let rep = text ? proactiveRepeat(text) : null
      if (rep) {
        log('[nudge] 第 ' + stage + ' 阶复读闸：与「' + String(rep.against).slice(0, 18) + '」太像（' + rep.score.toFixed(2) + '），换角度重生成')
        text = await makeNudgeLine(stage, Math.floor(idle / 60000), rep.against)
        if (nudgeRec.baseAt !== started) { log('[nudge] 生成期间主人说话了，作废'); return }
        rep = text ? proactiveRepeat(text) : null
        if (rep) { log('[nudge] 第 ' + stage + ' 阶复读闸：重生成仍雷同，这次忍住不说'); text = '' }
      }
      if (!text) { nudgeRec = idleNudge.onFail(nudgeRec); saveNudgeRec(); return }
      const pr = await sayProactive(text, { kind: 'nudge', mark: false })
      if (!expression.countsAsSaid(pr)) { nudgeRec = idleNudge.onFail(nudgeRec); saveNudgeRec(); return }
      noteProactiveSaid(text)
      noteTimeAfterVoice(pr && pr.seq, pr && pr.estimateSeconds) // 0.98.5 记账延到播完，另三条通道别顶着语音尾巴贴上来
      noteSpoke({ stage })   // 0.45.97 阶梯 + QQ 共用同一笔账（她刚在屏幕前说过，QQ 不补一句）
      log('[nudge] 第 ' + stage + ' 阶已开口（闲置 ' + Math.floor(idle / 60000) + ' 分钟）：' + text.slice(0, 30))
    } catch (err) {
      log('[nudge] tick 异常：' + (err && err.message))
    }
  }, 30 * 1000)
  try { nudgeTimer.unref && nudgeTimer.unref() } catch { }
}

function stopNudge () {
  if (nudgeTimer) { clearInterval(nudgeTimer); nudgeTimer = null }
}

/* ---------------- 她自己用电脑（0.43.0） ----------------
 * 用户 10-29 的原话：「5 分钟不动，角色可以自己控制电脑去持续性地看自己想看的，
 * 而不是打开之后停在那里好像看了，但既不继续操作也不关闭网页」。
 * 剧本与安全边界写在 autonomy.js 里（只打开白名单站点、只滚动、不点击、不打字、
 * 收尾前必须确认前台是浏览器才按 Ctrl+W）。
 */
const autonomy = require('./autonomy')
const needsMod = require('./needs')       // 0.45.18 需求系统
const dayflow = require('./dayflow')      // 0.45.19 连续时间体验
const senses = require('./senses')        // 0.60.1 感知边界单源：没摄像头就说看不见
const selfImage = require('./selfImage')  // 0.61.0 自我形象单源：她知道自己的模样与身体
const selfLook = require('./selfLook')    // 0.62.0 镜子：她真的看见自己（抓帧→本地视觉→落盘进记忆）
// 镜子依赖：帧来自 main 注入的 petFrameDataURL（overlay 快帧通道优先，capturePage 兜底）
let overlayFrameFn = null
function setOverlayFrameSource (fn) { overlayFrameFn = typeof fn === 'function' ? fn : null }
/** pet_look_self 的宿主入口（petBridge 调）：她主动看一眼自己 */
function lookAtSelf () { return selfLook.look('她主动要看') }
const projectsMod = require('./projects') // 0.45.19 跨天项目
const subjectMod = require('./subject')   // 0.88.0 R6：话题相关门（她手头的事要不要进这一轮聊天上下文）
let autonomyInst = null
let needsInst = null
let projectsInst = null

/** 三股内部压力（好奇/想分享/无聊），状态落工作区 needs-state.json */
function getNeeds () {
  if (!needsInst) {
    needsInst = needsMod.create({ wsDir: () => curWsDir, log })
  }
  return needsInst
}

// 0.52.0 情绪→表情底色：deflated（扫兴残量）定期广播给渲染层，Spine facial 轨做默认表情。
// 只是底色：LLM 显式发词永远优先；deflated 没残量也照发（渲染层据此收掉表情）——不装模作样。
let faceHintTimer = null
let faceHintLast = null
function startFaceHint () {
  if (faceHintTimer) return
  faceHintTimer = setInterval(() => {
    try {
      const st = getNeeds().state()
      const d = Math.round(Number(st && st.deflated) || 0)
      if (d !== faceHintLast) { faceHintLast = d; bcast('pet:face-hint', { deflated: d }) }
    } catch { }
  }, 60 * 1000)
  try { faceHintTimer.unref && faceHintTimer.unref() } catch { }
}
function stopFaceHint () {
  if (faceHintTimer) { clearInterval(faceHintTimer); faceHintTimer = null; faceHintLast = null }
}

/** 跨天项目（进行中的长期小事），状态落工作区 projects.json */
function getProjects () {
  if (!projectsInst) {
    projectsInst = projectsMod.create({
      wsDir: () => curWsDir,
      log,
      // 0.46.64 成果硬闸：路径必须 ①先过 spaceGuard 包含性（在她的地盘内）
      // ②真实存在 ③非空文件——三关全过才算真实成果，writing/collection 没有它不许收尾
      verifyArtifact: (spaceDir, rel) => {
        try {
          const abs = autonomy.spaceGuard(String(spaceDir || ''), String(rel || ''))
          if (!abs) return false
          const st = require('node:fs').statSync(abs)
          return st.isFile() && st.size > 0
        } catch { return false }
      },
      // 0.46.64 项目大节点（开题/完成/放弃/改向/搁置）进记忆体系——
      // addEvent 内部锚定本地 date（0.46.59），日后「她记得自己做过什么」全靠这条
      onEvent: (ev, title) => {
        try {
          const ch = character.get() || {}
          if (!ch.id || !title) return
          const textMap = {
            开题: '开始弄《' + title + '》',
            完成: '把《' + title + '》做完了',
            放弃: '放下了《' + title + '》',
            改向: '《' + title + '》做到一半换了方向',
            搁置: '把《' + title + '》暂时搁下了'
          }
          const text = textMap[ev]
          if (text) require('./memory').addEvent(ch.id, { cat: 'fact', text, importance: 2, source: 'project' })
        } catch { }
      },
      // 0.46.71 共同创作「写向」：项目状态一变就重写「莱莎这边的进展.md」（cocreate 开着才写）
      // ⚠️ cfg() 返回的就是 global.companion 本体（0.45.3x 约定）——别再套一层 .global.companion
      onSync: (st) => {
        try {
          const cc = cfg().cocreate || {}
          require('./progressNote').write(st, cc, log)
        } catch (e) { log('[projects] 进展笔记同步异常: ' + (e && e.message)) }
      },
      // 0.46.72 作品交付：她真做完的项目，成果文件复制到共享目录「莱莎的作品/」+ 共享笔记里留一行
      onDeliver: (finished, spaceDir) => {
        try {
          const cc = cfg().cocreate || {}
          if (!cc.on || !cc.file) return
          require('./progressNote').deliverArtifacts(finished, spaceDir, cc, (s, r) => autonomy.spaceGuard(s, r), log)
        } catch (e) { log('[projects] 作品交付异常: ' + (e && e.message)) }
      }
    })
  }
  return projectsInst
}

/** 她「想看什么」从哪来：主人最近搜过的东西——他自己敲进去的问题，比页面标题更说明在意什么 */
function autonomyPool () {
  const out = { themes: [] }
  try {
    const char = character.get() || {}
    const ws = require('../assistant').workspaceDirFor(char.id)
    if (!ws) return out
    const s = require('../profile').readSection(ws, 'search')
    out.themes = String(s || '').split('\n')
      .map((l) => l.replace(/^-\s*\[[^\]]*\]\s*/, '').replace(/（[^）]*）\s*$/, '').trim())
      .filter((t) => t.length >= 2 && t.length <= 20)
      .slice(0, 40)
    // 0.46.50 她自己立的目标进选题池（thoughts = 「她最近在想的」，pickTopic 最高优先）——
    // goals.json 11-05 实锤她在真用（「自分から誘ってみる」「動画で調べてみる」），
    // 但自主活动选题从来没读过它：她立的「想试试用视频查资料」不会变成下一场的行动。
    try {
      const g = getGoals()
      const gt = (g ? g.listRaw() : [])
        .filter((x) => x && x.status === 'active')
        .map((x) => String(x.title || '').trim())
        .filter((t) => t.length >= 2 && t.length <= 40)
      if (gt.length) out.thoughts = gt
    } catch { }
    // 0.46.64 搁置/放弃项目的未竟方向进选题池尾部（goals 仍最高优先）——
    // 让「隔几天重新想起自己的项目」有通路，但不做定时复活，捡不捡随她
    try {
      const ex = getProjects().extras()
      if (ex.length) out.thoughts = (out.thoughts || []).concat(ex)
    } catch { }
  } catch { }
  return out
}

/* 0.54 晚安静默闭包收口一处：autonomy 与 blankRound（FEATURE_054）共用同一份判定，
   之前 blankRound 各抄一份，被 spark 接线护栏抓到（闭包重复=可预测性土壤）。 */
function sleepQuietNow () { return sleepPolicy.active(nudgeRec) }

/* ---- 0.54.2 游戏期推理闸：isGameHeavy 探针注入 inferBus ----
 * 真机实锤「打开程序时打开游戏直接卡死」：keep_alive 心跳的驻留 ping 本身就会触发
 * 27b 完整冷加载（10+GB 显存暴涨+磁盘满载），撞上游戏启动抢显存 = 系统级卡死。
 * gameMode 只有四个人工入口（角色工具/launch_game/托盘/设置页），主人自己开游戏
 * 永远不会触发 setGameMode——所以推理层自己感知「在玩游戏」：
 *   gameMode 已开（人工入口） OR 全屏 且 前台进程命中游戏名单（launcher 游戏卡片 exe
 *   + 设置里的 gameExeList，逗号分隔进程名如 "genshin,Valve,ffxiv"）。
 * 探针为真时：心跳不驻留（自然滑出显存）、localLlm.pick 返回 null（不冷加载）。
 * 只做推理层让位，不动 gameMode 的行为层（缩小/挪窝/记忆同步）——全屏视频不该被误伤。 */
let _gameExeCache = { at: 0, set: new Set() }
function gameExeSet () {
  const now = Date.now()
  if (now - _gameExeCache.at < 60 * 1000) return _gameExeCache.set
  const set = new Set()
  const norm = (s) => String(s || '').toLowerCase().replace(/^.*[\\/]/, '').replace(/\.exe$/, '').trim()
  try {
    for (const g of (require('../launcher').cards() || [])) {
      for (const c of [g && g.exe, g && g.target]) {
        const n = norm(c)
        if (n) set.add(n)
      }
    }
  } catch { }
  const extra = cfg().gameExeList
  const list = Array.isArray(extra) ? extra : String(extra || '').split(/[,，;；\s]+/)
  for (const s of list) { const n = norm(s); if (n) set.add(n) }
  // 0.80.4 已知游戏 exe 兜底（与 gameAuto knownGames 同口径）：没建游戏卡/没配
  // gameExeList 时，全屏的 StarRail 之类也要被认出来 → 推理层让位（qwen 滑出显存，
  // 不再和游戏抢 GPU——18:20~18:32 真机实锤：游戏全程 qwen 驻留 + 每句 whisper
  // medium 5~16s，双重抢占=「过了好久也会卡顿」）。
  for (const n of ['ffxiv_dx11', 'ffxiv', 'starrail', 'yuanshen', 'genshinimpact', 'zenlesszonezero', 'honkaistarrail', 'minecraft']) set.add(n)
  _gameExeCache = { at: now, set }
  return set
}
function isGameHeavyNow () {
  try { if (require('../gameMode').state().on) return true } catch { }
  try {
    const f = require('../fullscreen')
    // 0.97.0 identified borderless/windowed games also block cold-load/keep-alive.
    const fg = f.foreground()
    const name = String((fg && fg.name) || '').toLowerCase()
    if (!name) return false
    const n = name.replace(/\.exe$/, '')
    return require('../windowIdentity').classify({ pname:n, cls:fg.cls, own:fg.own, knownGames:[...gameExeSet()] }) === 'game'
  } catch { return false }
}
function startGameGate () {
  try { require('./inferBus').singleton.setGameProbe(isGameHeavyNow) } catch (e) { log('[inferBus] 游戏探针注入失败: ' + (e && e.message)) }
}

function startAutonomy () {
  if (autonomyInst) return autonomyInst
  // 0.46.71 启动回填：把当前项目进展先写一遍（不然要等下一场活动才有进展笔记）
  try { getProjects().sync() } catch { }
  autonomyInst = autonomy.create({
    cfgGet: () => cfg(),
    log,
    wsDir: () => curWsDir,
    roleId: () => curRoleId(),
    // 0.45.17 记忆改变行为：她的喜恶记忆进自主活动的决策提示词
    tastes: () => { try { return self.getTastes(curWsDir) } catch { return [] } },
    // 0.45.18 需求系统：压力驱动动机与冷却
    needs: getNeeds(),
    // All autonomous work shares the existing workspace fatigue/recovery gate.
    vitality: () => {
      try {
        const v = require('./vitality')
        const workspace = curWsDir
        const state = v.load(workspace)
        const gate = v.gateOf(state, Date.now())
        v.save(workspace, state)
        return gate
      } catch { return null }
    },
    // Resolve the existing goal owner at use time for every autonomous runner.
    goals: () => getGoals(),
    // 0.45.19 跨天项目：她有「最近在弄的那个东西」
    projects: getProjects(),
    // 挡 2/3 的 LLM 循环用跟主聊天同一套配置（模型得是能读图/能调工具的）
    llmCfg: () => ({ baseUrl: cfg().apiBaseUrl, apiKey: cfg().apiKey, model: cfg().apiModel, replyLang: cfg().replyLang || 'zh' }),
    idleSec: () => {
      try { return inputSource.idleSec() } catch { return -1 }
    },
    busy: () => chatBusy(), // 正在对话/生成中不抢电脑
    // 0.46.56 晚安静默闸：说过晚安还没到睡醒时刻 → 不起场、不发收场自语
    sleepQuiet: () => sleepQuietNow(),
    inputSource: inputSource.singleton,
    userStateBlock: () => sleepPolicy.block(nudgeRec),
    pool: autonomyPool,
    cua: require('../cua'),
    // 0.46.16 她的网页开在自建浏览窗口里（活动结束整窗关掉恢复原状），不再丢进主人默认浏览器
    openUrl: (u) => {
      try { if (require('./actBrowser').open(u)) return true } catch { }
      try { require('electron').shell.openExternal(u) } catch { }
      return true
    },
    onDone: (r, line) => {
      if (!line) return
      log('[autonomy] ' + line.slice(0, 120))
      // 记成旁白：她的「今天」里会多一句「我自己跑去看了会儿…」，
      // 而不是只留一条运维日志（那样又变成「独立的一坨」）。
      // 0.74.0 缝②：活动收尾打 src 标记——惦记实时层（preoccBlock）只吃
      // 自主活动的收尾句，不吃混在 NARRATION 里的自语嘀咕/陪玩记录
      try { inner.noteNarration(line.slice(0, 300), { src: 'autonomy' }) } catch { }
      // 0.45.26 全出口入账：自主活动的收尾汇报也是她说的话，本体账本里必须留底
      try { require('../assistant').ledgerNote({ via: 'autonomy', assistant: line.slice(0, 300) }) } catch { }
      // 0.74.0 缝③：她自己的活动完成也喂自己的心情——做完一件事的小满足（+0.06）。
      // 之前 mood 的写入几乎全来自主人（夸奖/冷落/无视），她过自己的日子对心情
      // 没有任何贡献——情绪只跟你挂钩，不像在过自己的生活。被打断的扫兴仍走
      // needs.deflated，两股不冲突。mood 满格时不写（不重置回血计时）。
      try {
        const st0 = selfMod.getState(curWsDir)
        const m0 = Number(st0.mood)
        if (Number.isFinite(m0) && m0 < 1) {
          const m1 = Math.min(1, m0 + 0.06)
          selfMod.patchState(curWsDir, { mood: m1, moodAt: Date.now() })
          log('[autonomy] 活动完成 → mood +0.06（' + m0.toFixed(2) + ' → ' + m1.toFixed(2) + '）')
        }
      } catch { }
      // 0.45.8 光有旁白还不够——经历要沉淀成长期记忆，不然活动只是流水，
      // 聊天时她还是「不记得自己去过哪」。复用做梦管线：解析 → 审查册 →（自动批准时）直接生效。
      autonomyMemory(line).catch(() => { })
    },
    // 0.46.0 活动中的自言自语：她写「（自语）…」行 → 这里出口（气泡 + 低频朗读）。
    // 入账走 sayNarration（via:'chatter'），与本体记忆同源；不转 QQ（proactiveGate 那条线不碰）。
    onSoliloquy: async (line) => {
      const t = String(line || '').trim()
      if (!t) return
      log('[autonomy] 自语：' + t.slice(0, 40))
      // 0.46.77 回传 rr（含 speech/seq/estimateSeconds）：多句自语等真播完要用
      try { return await sayNarration(t, { speech: narrationVoiceOn() }) } catch { }
    },
    // 0.46.77 自语多句连发守用：等渲染层 voice-done（同 chatter）
    waitVoiceDone: (seq, ms) => { try { return require('../petBridge').waitVoiceDone(seq, ms) } catch { return Promise.resolve(true) } },
    // 0.84.0：这句是不是被主人开口打断的（打断了就不再念后面的句子）
    wasInterrupted: (seq) => { try { return require('../petBridge').wasInterrupted(seq) } catch { return false } },
    // 0.46.54 听觉：自主活动场里她可以「听一下」（listen 工具的弹药）
    hearDescribe: () => { try { return hear.describe() } catch { return { ok: false, reason: '听觉模块异常' } } },
    // 0.53.0 sparkBus：起场统一占用（stage 会看到 autonomy 的 claim 让位）
    spark
  })
  autonomyInst.start()
  return autonomyInst
}

function stopAutonomy () {
  try { if (autonomyInst) autonomyInst.stop() } catch { }
}

/* 0.51.0 她的小屏幕调度（主人拍板「两者共存」：stage 是默认活动形态——
 * 真实数据、零控制权、全屏游戏上也可见；autonomy 保留但默认关）。
 * 嘀咕统一走 sayNarration（一本账：气泡+低音量+字幕+账本同源）。 */
let stageInst = null
function startStage () {
  if (stageInst) return stageInst
  stageInst = require('./stageRunner').create({
    cfgGet: () => cfg(),
    log,
    localFree: talkFreeNow,
    awake: userAwakeNow,
    expressionGate: activeExpressionGate,
    workGate: ({running=false}={}) => localSelfWorkAdmission({taskKind:'writing',running}),
    deferLine: (text,ctx) => {
      const at=Date.now(),roleId=String(ctx.roleId||'')
      if(!ctx.aid||!ctx.dir||!roleId)return
      const digest=require('node:crypto').createHash('sha256').update(text).digest('hex').slice(0,16)
      expression.raise({dir:ctx.dir,roleId,id:'ready:'+ctx.aid+':'+digest,kind:'local-ready',sourceAt:at,
        evidence:[{label:'已生成但未送达的自身活动片段',value:'自身活动',at,source:'stage-generated'}],
        data:{text:String(text).slice(0,120),source:'stage-generated',activityId:ctx.aid}})
    },
    stage,
    llm: {...llm,
      // Character-authored writing is a stricter lane than general idle work:
      // always the local 4B task, independent of talkFreeOn, with no cloud fallback.
      chatStreamWriting: args => chatForTalk({...args,taskKind:'writing'}),
      chatOnce:args=>talkFreeNow()?chatForTalk(args).then(r=>r.content):llm.chatOnce(args),
      chatStreamAuto:args=>talkFreeNow()?chatForTalk(args):llm.chatStreamAuto(args)},
    llmCfg: () => ({ baseUrl: cfg().apiBaseUrl, apiKey: cfg().apiKey, model: cfg().apiModel, replyLang: cfg().replyLang || 'zh' }),
    wsDir: () => curWsDir,
    spaceDir: () => {
      const custom = String(cfg().autonomyDir || '').trim()
      return custom || (curWsDir ? require('node:path').join(curWsDir, 'her-space') : '')
    },
    tastes: () => { try { return self.getTastes(curWsDir) } catch { return [] } },
    sharedBlock: () => { try { return writeMemoBlock() } catch { return '' } },   // 0.52.3 写字场景记忆接线（防作文腔）
    selfBlock: () => { try { return self.promptBlock(curWsDir, { budget: 1800, withSelfLog: false }) } catch { return '' } },
    writingSources: () => writeMemoSources(),
    say: sayNarration,
    waitVoiceDone: (seq, ms) => { try { return require('../petBridge').waitVoiceDone(seq, ms) } catch { return Promise.resolve(true) } },
    // 0.84.0 阶段 4：他开口=活动让位；被打断的那句之后不再念
    // 0.90.0（DC 任务书 B/DC02）：她自己的暂离也是「真实宿主让位」——暂离中桌前活动
    // 在下一个检查点收住（pausedNote 如实记「写到哪」），项目留在检查点等她回来续接。
    userBusy: () => { try { return chatBusy() || getRoleAway().active() } catch { return chatBusy() } },
    // 0.86.0（第二轮 C3）：这一场活动属于哪个角色——开始时固定，切角色后旧的在途结果写回原角色
    roleId: () => { try { return String((character.get() || {}).id || '') } catch { return '' } },
    wasInterrupted: (seq) => { try { return require('../petBridge').wasInterrupted(seq) } catch { return false } },
    // 0.53.0 sparkBus：统一闸（sleepQuiet/busy/gameOn 收口一处）+ 活动占用（autonomy 起/收配对）
    spark,
    // 0.82.0 活动投影：小屏的进度写进「她在做什么」那一份权威状态
    activity,
    /* 0.87.0 主线 A1：小屏写字场要围绕**同一件具体的事**推进（跨天项目），
       不再每场往手记追加一段互不相干的随笔。 */
    projects: () => { try { return getProjects() } catch { return null } },
    /* 0.93.0（JR 任务书 B1）：改稿真改动 → 原稿/新版都留存才开取舍（裁决在 draftPoint） */
    draftOfferFromRevise: (o) => { try { return dpOfferFromRevise(o) } catch { return { ok: false, why: 'host-error' } } }
  })
  stageInst.start()
  return stageInst
}

/* ---------------- 0.93.0（JR 任务书）：共享指向与共同选择的宿主接线 ----------------
 * 纯裁决都在 draftPoint.js；这里只做宿主职责：读真实草稿建快照、把指选/呈现
 * 回报交给裁决、把取舍的采用走既有 workCommit 提交链并核对落盘、向聊天窗广播。 */
const dpt = require('./draftPoint')
const workCommit = require('./workCommit')
let dpState = dpt.newState()
let dpLoadedDir = ''
let dpSink = null              // assistant 注册的广播出口（聊天窗 bcastAll）
let dpLastSnap = null          // 最近一次展示给主人的草稿快照（查看器/指选共用）
let dpLastPointFail = ''       // 她上一次指认没呈现出来的原因（下一轮如实告诉她）

function dpSpaceDir (workspace = curWsDir) {
  const custom = String(cfg().autonomyDir || '').trim()
  return custom || (workspace ? path.join(workspace, 'her-space') : '')
}
function dpPersist (state = dpState, workspace = curWsDir) {
  if (!workspace) return false
  try {
    fs.mkdirSync(dpt.dirOf(workspace), { recursive: true })
    return dpt.save(state, { dir: workspace, writeFile: (p, c) => fs.writeFileSync(p, c) })
  } catch { return false }
}
function dpEnsureLoad () {
  if (!curWsDir) return
  if (dpLoadedDir === curWsDir) return
  dpState = dpt.newState()
  try { dpt.load(dpState, { dir: curWsDir, readFile: (p) => fs.readFileSync(p, 'utf8') }) } catch { }
  dpLoadedDir = curWsDir
}
function dpBroadcast (payload) { try { if (dpSink) dpSink(payload || {}) } catch { } }

/** 当前项目的作品文件相对路径（projects.active → projectWrite.fileRelOf） */
function dpCurrentDraftRel () {
  try {
    const pj = getProjects()
    const proj = pj && pj.active()
    if (!proj || !proj.title) return ''
    return require('./projectWrite').fileRelOf(proj)
  } catch { return '' }
}

function dpReadDraft (rel) {
  try {
    const abs = path.join(dpSpaceDir(), String(rel || ''))
    const body = fs.readFileSync(abs, 'utf8')
    return { abs, docId: String(rel), revId: dpt.hash8(body), body, paras: dpt.parasOf(body) }
  } catch { return null }
}

/** 「指给她看」入口：展示当前项目草稿 + 进入短时指选态（穿透由 stage 的四条恢复路保证） */
function dpPointEntry () {
  dpEnsureLoad()
  const rel = dpCurrentDraftRel()
  if (!rel) return { ok: false, why: 'no-project' }
  const snap = dpReadDraft(rel)
  if (!snap || !snap.paras.length) return { ok: false, why: 'no-draft' }
  dpLastSnap = snap
  try {
    stage.draftView({ docId: snap.docId, revId: snap.revId, name: path.basename(rel), paras: snap.paras, point: true })
    stage.pointMode(true)
  } catch (e) { return { ok: false, why: 'stage-failed' } }
  log('[draftpoint] 指给她看：' + rel + ' rev=' + snap.revId + '（' + snap.paras.length + ' 段）')
  return { ok: true, docId: snap.docId, revId: snap.revId, paras: snap.paras.length }
}

/** 渲染层回报的唯一裁决入口（指选/清除/呈现/指选态结束） */
function dpOnStageReport (rep) {
  const r = rep || {}
  if (r.type === 'pick') {
    dpEnsureLoad()
    if (!dpLastSnap || dpLastSnap.docId !== String(r.docId || '') || dpLastSnap.revId !== String(r.revId || '')) {
      log('[draftpoint] 指选被拒（快照对不上：查看器已过期）')
      return
    }
    const set = dpt.setUserFocus(dpState, { snapshot: dpLastSnap, fragId: r.fragId, ws: curWsDir, roleId: curRoleId(), now: Date.now() })
    log('[draftpoint] 他指给莱莎：' + (set.ok ? '片段 ' + r.fragId : '拒绝（' + set.why + '）'))
    return
  }
  if (r.type === 'pick-clear') { try { dpt.clearFocus(dpState, 'user') } catch { } return }
  if (r.type === 'point-mode-end') { log('[draftpoint] 指选态结束（' + String(r.why || 'done') + '）→ 穿透已恢复'); return }
  if (r.type === 'highlight') {
    const res = dpt.notePointPresented(dpState, { ok: !!r.ok, genId: r.genId, why: r.why })
    if (res.ok && res.presented) log('[draftpoint] 她的指认已实际呈现（片段 ' + dpt.peelPoint('⟦point:' + (dpState.ryza && dpState.ryza.fragId || '') + '⟧').ids[0] + '）')
    else if (res.ok && !res.presented) { dpLastPointFail = String(r.why || 'render-fail'); log('[draftpoint] 她的指认呈现失败（' + dpLastPointFail + '）——不记已呈现') }
    return
  }
}

/* 她的指认出口（assistant 在剥标记后调用）：验 ID → 请求滚动高亮 → 等渲染回报 */
function dpSubmitPoints (ids, meta) {
  const out = []
  for (const id of (ids || [])) {
    if (!dpLastSnap) { dpLastPointFail = 'viewer-closed'; log('[draftpoint] 她想指认但查看器不在（' + id + '）——不记已呈现'); out.push({ fragId: id, ok: false, why: 'no-snapshot' }); continue }
    const v = dpt.validatePoint(dpState, { snapshot: dpLastSnap, fragId: id, ws: curWsDir, roleId: curRoleId(), now: Date.now() })
    if (!v.ok) { dpLastPointFail = v.why; log('[draftpoint] 她的指认没通过校验（' + v.why + '）：' + id); out.push({ fragId: id, ok: false, why: v.why }); continue }
    try { stage.highlight({ docId: dpLastSnap.docId, revId: dpLastSnap.revId, fragId: id, genId: String(v.focus.turn) }) } catch { }
    out.push({ fragId: id, ok: true, text: v.frag.text, docId: dpLastSnap.docId })
  }
  return out
}

/** 这一轮聊天要注入的块（选择邀请 → 她的指认承接 → 他指选的段落；一次性消费在模块内） */
function dpChatBlocks () {
  dpEnsureLoad()
  const blocks = []
  const now = Date.now()
  try {
    const c = dpt.openChoiceOf(dpState, { ws: curWsDir, roleId: curRoleId(), now })
    if (c && !c.blockInjected) {
      const blk = dpt.choiceBlock(c)
      if (blk) { blocks.push(blk); c.blockInjected = true; dpPersist() }
    }
  } catch { }
  try {
    /* A2：模型只能从「当轮允许指认的段落 ID」里选——查看器开着才注入这份清单
       （每个快照只注入一次；没有清单时她的 ⟦point:⟧ 会被校验拒绝，绝不假绿）。 */
    if (dpLastSnap && !dpLastSnap.blockInjected && Array.isArray(dpLastSnap.paras) && dpLastSnap.paras.length) {
      const ids = dpLastSnap.paras.slice(0, 14).map((p) =>
        '· ' + p.id + ' 「' + p.text.slice(0, 24) + (p.text.length > 24 ? '…' : '') + '」').join('\n')
      blocks.push('（他正开着《' + path.basename(dpLastSnap.docId) + '》的查看器。想让他注意其中某一段，' +
        '就在回复里加一个标记 ⟦point:片段ID⟧（标记不会显示出来，也别念出来）。' +
        '只能用下面这些片段 ID：\n' + ids +
        '\n没有合适的就不要硬指；查看器关掉后这些 ID 会失效。）')
      dpLastSnap.blockInjected = true
    }
  } catch { }
  try {
    /* §8-3 复审返工：承接块也要核对当前修订（生成中改稿 → rev-changed，不再拿着
       旧修订的「就是这句」去接他的话）。 */
    const rel0 = dpCurrentDraftRel()
    const fresh0 = rel0 ? dpReadDraft(rel0) : null
    const rf = dpt.ryzaFocusBlock(dpState, {
      ws: curWsDir, roleId: curRoleId(), now,
      revNow: fresh0 ? fresh0.revId : undefined
    })
    if (rf.block) blocks.push(rf.block)
    if (dpLastPointFail) {
      blocks.push('（刚才你想指给他的那一句没能显示出来（' + dpLastPointFail + '）——他那边看不到高亮，' +
        '这轮要么把原句直接念出来，要么请他先打开《' + (dpLastSnap ? path.basename(dpLastSnap.docId) : '草稿') + '》的查看器再指。）')
      dpLastPointFail = ''
    }
  } catch { }
  try {
    const rel = dpCurrentDraftRel()
    const fresh = rel ? dpReadDraft(rel) : null
    const uf = dpt.takeUserFocusBlock(dpState, {
      snapshot: fresh || dpLastSnap, ws: curWsDir, roleId: curRoleId(), now,
      revNow: fresh ? fresh.revId : undefined
    })
    if (uf.block) { blocks.push(uf.block); log('[draftpoint] 他的指选随本轮附带（片段 ' + (uf.focus && uf.focus.fragId) + '）') }
  } catch { }
  return blocks
}

/* 共同选择：来源=stageRunner 改稿真改动（两版真实留存：原稿 .prev、新版盘上） */
function dpOfferFromRevise (o) {
  dpEnsureLoad()
  const x = o || {}
  if (!x.rel || !x.before || !x.next || x.before === x.next) return { ok: false, why: 'no-real-change' }
  const r = dpt.openChoice(dpState, {
    ws: curWsDir, roleId: curRoleId(),
    docId: String(x.rel), baseRev: dpt.hash8(String(x.next)), // 磁盘当前内容=新版（刚提交完）
    aBody: String(x.before), bBody: String(x.next),
    aLabel: '原稿', bLabel: '新版',
    prefer: 'b', reason: String(x.reason || '改了这一处，觉得新版更好').slice(0, 200),
    now: Date.now()
  })
  if (r.ok) {
    dpPersist()
    dpBroadcast({ kind: 'open', choice: r.choice })
    log('[draftpoint] 开取舍（改稿真改动）：' + r.choice.id + ' 版本A=原稿 版本B=新版（她偏向B）')
  } else {
    log('[draftpoint] 这次改稿不开取舍（' + r.why + '）——旧版已在 .prev，可随时比较')
  }
  return r
}

async function dpAdopt (choice, state = dpState, workspace = curWsDir) {
  const abs = path.join(dpSpaceDir(workspace), String(choice.docId || ''))
  const io = {
    readAbs: async () => { try { return fs.readFileSync(abs, 'utf8') } catch (e) { throw e } },
    commit: async ({ before, next }) => workCommit.commit({ abs, before, next })
  }
  const r = await dpt.adoptChoice(state, { choice, abs, io, now: Date.now() })
  dpPersist(state, workspace)
  if (r.ok && r.state === 'done') {
    if (r.already) log('[draftpoint] 取舍幂等：' + choice.id + ' 已经是所选版本（' + (r.pick || '') + '）')
    else log('[draftpoint] 已采用：' + choice.id + ' → 第' + (r.pick === 'a' ? '一' : '二') + '版，落盘核对一致（' + abs + '），原稿留档可恢复')
  } else {
    log('[draftpoint] 采用失败：' + choice.id + '（' + (r.why || '?') + '）——已选未采用，不声称已写入')
  }
  return r
}

const resolveDraftChoice = require('./draftResolution').createDraftResolver({
  dpt,
  captureScope: (requested, isCurrent) => {
    dpEnsureLoad()
    const scope = { roleId: curRoleId(), workspace: curWsDir, state: dpState }
    if (requested && (requested.roleId !== scope.roleId || requested.workspace !== scope.workspace)) return null
    if (typeof isCurrent === 'function' && !isCurrent()) return null
    return scope
  },
  isCurrent: (scope) => scope.roleId === curRoleId() && scope.workspace === curWsDir,
  persist: (state, scope) => dpPersist(state, scope.workspace),
  broadcast: (_scope, payload) => dpBroadcast(payload),
  adopt: async (choice, state, scope, result) => {
    const byKey = String(choice.decidedBy || '')
    const decision = result.action === 'preset'
      ? '他跳过了取舍'
      : '他选了第' + (result.pick === 'a' ? '一' : '二') + '版（' + byKey + '）'
    log('[draftpoint] ' + decision + '：开始按提交链采用')
    return dpAdopt(choice, state, scope.workspace)
  },
  restore: async (choice, state, scope) => {
    const abs = path.join(dpSpaceDir(scope.workspace), String(choice.docId || ''))
    const io = {
      readAbs: async () => { try { return fs.readFileSync(abs, 'utf8') } catch (e) { throw e } },
      commit: async ({ before, next }) => workCommit.commit({ abs, before, next })
    }
    const result = await dpt.restoreOriginal(state, { choice, abs, io, now: Date.now() })
    if (result.ok && result.restored) log('[draftpoint] 他取消了取舍 → 原稿已恢复落盘并读回核对一致（' + abs + '）')
    else if (result.already) log('[draftpoint] 他取消了取舍 → 盘上本来就是原稿，无需恢复')
    else log('[draftpoint] 取消恢复失败（' + (result.why || '?') + '）——如实报告，不声称原稿已恢复')
    return result
  }
})

async function dpResolve (input = {}) {
  return resolveDraftChoice(input)
}

function dpChoiceNow () {
  dpEnsureLoad()
  const c = dpt.openChoiceOf(dpState, { ws: curWsDir, roleId: curRoleId(), now: Date.now() })
  return c ? dpt.publicChoice(c) : null
}

function dpChoicePresented (receipt) {
  dpEnsureLoad()
  const result = dpt.noteChoicePresented(dpState, { ...receipt, ws: curWsDir, roleId: curRoleId(), now: Date.now() })
  return result.ok && !dpPersist() ? { ok: false, why: 'choice-save-failed' } : result
}

function dpSetSink (fn) { dpSink = typeof fn === 'function' ? fn : null }
function dpClearForRoleSwitch () {
  try { dpt.clearFocus(dpState, 'all') } catch { }
  dpLastSnap = null
  dpEnsureLoad()
}
try { stage.onReport(dpOnStageReport) } catch { }

/* FEATURE_054 ③ 留白回合（2026-11-10 主人拍板：看得见走云端、看不见走本地、
 * 不影响玩游戏）。away 时她一个人：不给场景池、不给素材、不给话题——只给记忆库+
 * 只读工具+一句话，产出免事前审查直接进小屏幕手记（主人发现「意外」的唯一入口）。
 * 模型只走本地（零云端消耗）；不动 present 态任何既有闸（当着面，框架照旧）。 */
let blankInst = null
function startBlankRound () {
  if (blankInst) return blankInst
  blankInst = require('./blankRound').create({
    cfgGet: () => cfg(),
    log,
    wsDir: () => curWsDir,
    scopeNow: () => ({ roleId: curRoleId(), workspace: curWsDir }),
    inputHealthy: () => { try { return inputSource.singleton.snapshot().available === true } catch { return false } },
    idleSec: () => {
      try { return inputSource.idleSec() } catch { return -1 }
    },
    busy: () => chatBusy(),
    gameOn: () => { try { return require('../gameMode').state().on } catch { return false } },
    sleepQuiet: () => sleepQuietNow(),
    locked: () => { try { return require('electron').powerMonitor.getSystemIdleState(300) === 'locked' } catch { return true } },
    localPick: () => localLlm.pickTalk(),
    // 留白工具循环也经过严格本地任务链：同一资源槽、准入轮询、停止证明与异常隔离，不经云端兜底。
    chatStream: (args) => chatForTalk({ ...args, taskKind: 'self-work', selfWorkSource: 'blank' }),
    toolDefs: () => memory.toolDefs(),
    toolExec: (name, args, scope) => {
      if (['remember', 'forget', 'recall_memory'].includes(name)) return memory.execTool(scope.roleId, name, args)
      return tools.exec(name, args)
    },
    spark
  })
  blankInst.start()
  return blankInst
}

/* All self-experience sources share one serial pipeline. Jobs keep their origin
   role/workspace so an async model response cannot follow a later role switch. */
const experienceDistillQueue = createExperienceQueue({
  maxPending: 128,
  log,
  process: createExperienceDistiller({
    chatOnce: opts => chatForTalk({...opts,taskKind:'writing',writingSource:'memory'}),
    enqueueReview: (entries, scope) => reviewEnqueue(entries, scope),
    log
  })
})

function distillExperience (text, tag) {
  const body = String(text || '').trim()
  const src = String(tag || '自主活动')
  if (!body || body.length < 8) { log('[' + src + '] 经历太短，不提炼记忆'); return Promise.resolve({ ok: false, reason: 'too-short' }) }
  const roleId = curRoleId()
  let workspace = curWsDir
  if (!workspace && roleId) { try { workspace = require('../assistant').workspaceDirFor(roleId) || '' } catch { } }
  if (!roleId || !workspace) {
    log('[' + src + '] 经历沉淀跳过：角色或工作区未就绪')
    return Promise.resolve({ ok: false, reason: 'no-role-workspace' })
  }
  // A transient provider/save failure remains in the role's durable queue; the
  // next real experience is a bounded recovery opportunity, not a timer loop.
  try { void experienceDistillQueue.recover({ workspace, roleId }) } catch { }
  try{
    const id=require('node:crypto').randomUUID()
    const envelope=memorySources.create({roleId,workspace,jobId:id,policy:'derived-expression',sources:[{
      origin:'derived-record',world:'derived-expression',subject:roleId,at:Date.now(),recordRef:JSON.stringify({type:'immutable-job',id}),text:body
    }]})
    return experienceDistillQueue.enqueue({id,text:body,tag:src,roleId,workspace,memorySourceRequired:1,memorySource:envelope})
  }catch(error){return Promise.resolve({ok:false,reason:error.message})}
}

async function autonomyMemory (line) {
  return distillExperience(line, '自主活动')
}

/* ---------------- 第 1 期 · 审查队列 + 做梦 + 风格样本 ---------------- */

const review = require('./review')
const dream = require('./dream')
const styleMod = require('./style')
const self = require('./self') // 做梦素材读事件流/日记/习惯（此文件此前都是局部 require，这次区块多处要用，提为顶层）
let curWsDir = ''         // 当前角色工作区（syncInner 时更新；队列/风格池都按它落盘）
let stylePool = []        // 风格样本池缓存（角色切换时重载）
let evoCorrections = () => '' // 0.78.2 生效提案精简行（给风格段反锚定宣示；角色切换时重绑）
let dreaming = false      // 做梦进行中（防重入）
let dreamBootAt = 0       // 开机时刻（boot 补偿触发用）
let sleepWantedAt = 0     // 主人说「去睡了」的时刻（睡前做梦触发用）
let dreamTimer = null
const dreamRunScope = createDreamRunScope({ currentScope: () => ({ workspace: curWsDir, roleId: curRoleId() }) })

/**
 * 审查队列落地器：kind → 实际写入。返回 before 快照 [{path, content}]，回滚全靠它。
 * 能碰的只有「表现层」：习惯 / 好恶 / 记忆事实 / 风格样本——底层设定文件照旧只读。
 */
function applyReviewItem (item, scope) {
  const ws=String(scope?.workspace||curWsDir||''),roleId=String(scope?.roleId||curRoleId()||'')
  if(!ws||!roleId)return{ok:false,committed:false,before:[],reason:'missing-scope'}
  if(['memory','fact','habit','taste'].includes(item.kind))return memorySourceSink.apply(item,{workspace:ws,roleId},{memory,characterBase:character.base(),
    revalidate:(source,envelope)=>memorySourceHost.current(source,envelope,{self,readProfile:()=>cfg().pcProfileOn===true?require('../profile').dreamMaterial(ws,{limit:1200}):''})})
  const before=[]
  if(item.kind==='persona'){
    const file=path.join(ws,'self','persona.json');let content=''
    try{content=fs.readFileSync(file,'utf8')}catch(e){if(e.code!=='ENOENT')return{ok:false,committed:false,before:[],reason:'persona-baseline-unreadable'}}
    before.push({path:file,content})
    try{self.applyPersona(ws,{aspect:item.aspect,current:item.current,proposed:item.proposed},self.dateStr());self.appendGrowth(ws,'提案生效：'+String(item.proposed||item.what||'').slice(0,40))}
    catch(e){return{ok:false,committed:false,before,reason:e.code||'persona-save-failed'}}
    return{ok:true,committed:true,before}
  }
  return{ok:false,committed:false,before,reason:'proposal-kind-not-committed'}
}

/** 入队（+可选自动批准）。所有生产入口共用按角色/工作区定址的写入器。 */
const enqueueReviewScoped = createReviewEnqueuer({
  review,
  cfgGet: cfg,
  applyReviewItem,
  statBump,
  log,
  currentScope: () => ({ workspace: curWsDir, roleId: curRoleId() })
})
function reviewEnqueue (entries, scope) { return enqueueReviewScoped(entries, scope) }

/** 习惯/好恶的时光衰减（原归纳管线里的 30 天遗忘规则，做梦时顺带跑，一天最多一次） */
function habitAging (workspace) {
  const ws = String(workspace || curWsDir || '')
  if (!ws) return
  const today = self.dateStr()
  const habits = self.getHabits(ws)
  let changed = false
  for (const h of habits) {
    const gap = Math.round(Math.abs(new Date(String(h.last || h.first || today) + 'T00:00:00') - new Date(today + 'T00:00:00')) / 86400000)
    if (gap >= 30 && (Number(h.strength) || 0) > 0) { h.strength = Math.max(0, (Number(h.strength) || 0) - 0.1); changed = true }
  }
  const kept = habits.filter((h) => (Number(h.strength) || 0) >= 0.2)
  for (const h of habits.filter((x) => !kept.includes(x))) {
    self.appendGrowth(ws, '已经不太会「' + String(h.desc || '').slice(0, 30) + '」了')
    changed = true
  }
  if (changed) self.saveHabits(ws, kept)
}

/** 做梦一次。reason: manual | idle | boot | sleep */
async function dreamRun (reason) {
  const capturedScope = Object.freeze({ workspace: curWsDir, roleId: curRoleId() })
  const ws=capturedScope.workspace
  if(!ws||!capturedScope.roleId||dreaming)return{ok:false,error:'busy'}
  const c=cfg(),now=Date.now(),today=self.dateStr(now),yest=self.dateStr(now-86400000)
  const pending=dreamJobs.findRecoverable(capturedScope)
  if(!pending.ok)return{ok:false,error:pending.error||'dream-job-read-failed'}
  const jobId=pending.row?.id||dreamJobs.stableJobId({workspace:ws,roleId:capturedScope.roleId,date:today})
  let evCount=0;for(const day of[today,yest])evCount+=self.readEvents(ws,day).length
  let pcMaterial='';if(c.pcProfileOn===true){try{pcMaterial=require('../profile').dreamMaterial(ws,{limit:1200})}catch{}}
  const chk=dream.shouldDream({lastDreamAt:Number(self.getState(ws)?.lastDreamAt)||0,today,now,idleMs:0,cfg:c,evCount,
    hasDiary:self.hasDay(ws,today)||self.hasDay(ws,yest),hasProfile:!!pcMaterial,bootAt:dreamBootAt,sleepWantedAt,busy:chatBusy(),dreaming,reason:reason||'manual'})
  const resumeDespiteSchedule=pending.recoverable&&['already-today','not-due'].includes(chk.why)
  if(!chk.ok&&!resumeDespiteSchedule)return{ok:false,error:chk.why||'not-due'}
  const lease=dreamRunScope.begin(capturedScope);if(!lease.ok)return{ok:false,error:lease.error||'busy'}
  const token=lease.token;dreaming=true
  try{
    const envelope=pending.row?.memorySource||memorySourceHost.collect({...capturedScope,jobId,eventDays:[today,yest],diaries:self.recentDays(ws,3),profile:pcMaterial,self})
    if(!envelope)return{ok:false,error:'no-memory-material'}
    const prepared=await dreamJobRunner.runDreamJob({
      ...capturedScope,today,jobId,envelope,self,jobs:dreamJobs,host:memorySourceHost,reflection:require('./memoryReflection'),
      writer:args=>chatForTalk({...args,taskKind:'writing',writingSource:'memory'}),
      enqueueReview:(entries,scope)=>reviewEnqueue(entries,scope),
      generate:work=>dreamRunScope.generate(token,work),isCurrent:()=>dreamRunScope.isCurrent(token),
      commit:fn=>dreamRunScope.commit(token,fn),
      readProfile:()=>cfg().pcProfileOn===true?require('../profile').dreamMaterial(ws,{limit:1200}):'',
      habitAging
    })
    if(!prepared.ok)return prepared
    if(prepared.alreadyDone)return{ok:true,alreadyDone:true}
    const r=prepared;sleepWantedAt=0
    try{nudgeRec=idleNudge.noteSelfSpoke(nudgeRec);saveNudgeRec()}catch{}
    if(!dreamRunScope.isCurrent(token))return{ok:false,error:'stale-scope'}
    if(prepared.sourceReviewPassed&&!(r.blocked>0)){
      try{await sayProactive(dream.closingLine(c.replyLang==='auto'?'zh':c.replyLang||'zh',{memories:r.entries},{auto:c.dreamAutoApprove===true&&r.committed===r.entries.length}),{kind:'dream'})}catch{}
    }
    log('[dream] 来源回想：候选'+r.added+'，落盘'+(r.committed||0)+'，未核'+(r.blocked||0))
    return{ok:true,added:r.added,dup:r.dup,committed:r.committed||0,blocked:r.blocked||0,sourceReviewPassed:prepared.sourceReviewPassed}
  }catch(error){log('[dream] 来源回想未完成：'+error.message);return{ok:false,error:error.message}}
  finally{dreamRunScope.end(token);dreaming=false}
}

/** 做梦调度（60s 一看）：学习 > 聊天 > 做梦 > 黏人（黏人在自己的 timer 里，做梦做完会重置它） */
function startDreamTimer () {
  if (dreamTimer) return
  dreamTimer = setInterval(async () => {
    try {
      if (!curWsDir || dreaming || genAbort) return
      if (study.active(studySess)) return          // 陪学期间不做梦
      const c = cfg()
      if (c.dreamOn === false) return
      const ws = curWsDir
      const now = Date.now()
      const today = self.dateStr(now)
      const yest = self.dateStr(now - 24 * 3600 * 1000)
      let evCount = 0
      for (const d of [today, yest]) evCount += self.readEvents(ws, d).length
      const hasDiary = self.hasDay(ws, today) || self.hasDay(ws, yest)
      const st = self.getState(ws) || {}
      const idleMs = Number(st.lastUserAt) ? now - Number(st.lastUserAt) : 0
      /* 画像也算素材（开关关着不算）：不这样的话「不聊天但电脑画像很厚」的日子永远不触发，
         那份观察就只能停在提示词里。这里只查文件在不在，不读内容。 */
      let hasProfile = false
      if (c.pcProfileOn === true) {
        try { hasProfile = fs.existsSync(path.join(ws, 'pc', 'insight.md')) } catch { }
      }
      const chk = dream.shouldDream({
        lastDreamAt: Number(st.lastDreamAt) || 0,
        today, now, idleMs, cfg: c, evCount, hasDiary, hasProfile,
        bootAt: dreamBootAt, sleepWantedAt, busy: false, dreaming: false,
        reason: ''
      })
      if (chk.ok) await dreamRun(chk.reason)
    } catch (err) {
      log('[dream] tick 异常: ' + (err && err.message))
    }
  }, 60 * 1000)
  try { dreamTimer.unref && dreamTimer.unref() } catch { }
}

function stopDreamTimer () {
  if (dreamTimer) { clearInterval(dreamTimer); dreamTimer = null }
}

/** 聊天收尾采样（assistant/index.js 每轮完整回复后调用）：攒风格样本 */
function noteExchange (userText, replyText) {
  try {
    if (!curWsDir || cfg().styleOn === false) return
    if (!styleMod.valid(userText, replyText)) return
    const c = cfg()
    const lang = c.replyLang && c.replyLang !== 'auto' ? c.replyLang : ''
    const r = styleMod.addSample(stylePool, { user: userText, reply: replyText, lang })
    stylePool = r.pool
    if (!r.dup) styleMod.save(curWsDir, stylePool)
  } catch { }
}

/* ---------------- 0.22.0 补丁⑧ · 学习模式（陪学+轻声查岗） ---------------- */


const study = require('./study')
let studySess = null
let studyTimer = null
let studyOnTrayRefresh = null // main.js 注入的托盘菜单刷新（学习态图标/文案联动）

/** 学习状态变化后叫托盘刷新一下（幂等，没注入就不动） */
function studyTrayPoke () {
  try { if (studyOnTrayRefresh) studyOnTrayRefresh() } catch { }
}

/** 阶段台词：persona + 情境提示（复用黏人模式的生成管线与语言规则） */
async function makeStudyLine (kind, st) {
  const c = cfg()
  if (!c.apiBaseUrl || !c.apiModel) return ''
  const hint = study.fillHint(kind, st)
  if (!hint) return ''
  const rl = c.replyLang || 'zh'
  const langRule = rl === 'auto'
    ? '用与角色平时说话相同的语言。'
    : '只使用' + ({ zh: '中文', en: '英文', ja: '日文' }[rl] || '中文') + '。'
  try {
    const res = await (llm.chatStreamAuto || llm.chatStream)({
      baseUrl: c.apiBaseUrl, apiKey: c.apiKey, model: c.apiModel,
      messages: [
        { role: 'system', content: String((character.get() || {}).persona || '').slice(0, 900) },
        { role: 'user', content: '【当前情境】\n' + hint +
          '\n\n现在是你主动发起，不是回复对方。只输出你要说的话本身，不要解释、不要加引号、不要写旁白，不要换行。\n语言：' + langRule }
      ],
      temperature: 0.95
    })
    return String(res.content || '').trim().replace(/\s*\n+\s*/g, ' ').slice(0, 140)
  } catch (err) {
    log('[study] 生成失败：' + (err && err.message))
    return ''
  }
}

/** 生成 + 播报 + 记成功/失败（生成期间主人说话由 lastUserAt 比对兜底作废） */
async function studySpeak (kind, st) {
  const spokenAt = st.lastUserAt
  const text = await makeStudyLine(kind, st)
  if (st.lastUserAt !== spokenAt) { log('[study] 生成期间主人说话了，作废'); return false }
  if (!text) { studySess = study.onFail(st); return false }
  const delivered = await sayProactive(text, { kind: 'study' })
  if (!expression.countsAsSaid(delivered)) { studySess = study.onFail(st); return false }
  studySess = study.onSent(st)
  studyTrayPoke()
  log('[study] ' + kind + '：' + text.slice(0, 40))
  return true
}

function studyTick () {
  try {
    if (!study.active(studySess)) return
    const c = cfg()
    if (c.studyOn === false) { studyStop(true); return }
    // 0.45.68：监督在跑的时候不再盲问「还在学吗」——它会真看屏幕，比盲问准得多，
    // 两套同时开只会变成一个人肉闹钟 + 一个人肉监工，吵得没法学。
    const next = study.tick(studySess, c, undefined, { noCheck: !!(watchSt && watchSt.on) })
    if (!next) return
    const kind = next.say
    studySess = next
    if (kind) studySpeak(kind, next).catch((err) => log('[study] speak 异常：' + (err && err.message)))
    if (next.phase === 'done') {
      stopStudyTimer()
      watchEnd(false)                            // 0.45.68 收账进长期记忆
      studyEndMemory(next)                       // 0.45.12 陪学经历默认沉淀
    }
  } catch (err) {
    log('[study] tick 异常：' + (err && err.message))
  }
}

function studyStartTimer () {
  stopStudyTimer()
  studyTimer = setInterval(studyTick, 30 * 1000)
  try { studyTimer.unref && studyTimer.unref() } catch { }
}

function stopStudyTimer () {
  if (studyTimer) { clearInterval(studyTimer); studyTimer = null }
}

/** 开启学习会话（托盘/工具/IPC 三个入口都到这；0.45.12 自动模式也走这，opts.auto=true）
 *  0.45.68：手动叫的陪学 = 「说好要学」，开监督契约（会看屏幕、会生气）。
 *  0.45.75：自动陪学也接监督（用户拍板）——每 20~30 分钟真看一次屏幕：
 *  在学就安静陪，抓到在玩一样小生气→真生气；黑屏/锁屏＝人睡了 → 静默收场不记账；
 *  亮屏看不出 → 轻轻问一句，不乱夸不乱骂。但台词不许拿「约好」说事（auto 标志会传下去）。 */
async function studyStart (opts) {
  const c = cfg()
  if (c.studyOn === false) return { ok: false, reason: 'off' }
  if (!c.apiBaseUrl || !c.apiModel) return { ok: false, reason: 'no-api' }
  if (study.active(studySess)) return { ok: false, reason: 'already', state: studyStatus() }
  const o = opts || {}
  // 目标说一次就记住（下次问「学什么」她不会失忆）
  if (o.goal && String(o.goal).trim()) {
    try { patchCfg({ studyGoal: studyWatch.normGoal(o.goal) }) } catch { }
  }
  const st = study.start(c, undefined, o)
  studySess = st
  studyStartTimer()
  watchBegin({
    goal: o.goal || c.studyGoal || o.sceneLabel || '',
    targetMin: o.targetMin || st.lenMin * st.rounds,
    auto: !!st.auto,
    sceneLabel: o.sceneLabel || ''
  })
  studyTrayPoke()
  log('[study] 学习会话开始（' + st.lenMin + ' 分钟 × ' + st.rounds + ' 轮，休 ' + st.brkMin +
    (st.auto ? '，自动模式（带监督）' : '，监督模式') + '）')
  await studySpeak(st.auto ? 'auto_start' : 'start', st)
  return { ok: true, state: studyStatus() }
}

/** 结束（silent=true 时不说话：比如设置里直接关掉开关） */
async function studyStop (silent, opts) {
  if (!study.active(studySess)) {
    // 会话已经没了但契约还挂着（比如重启/异常）：一并收掉，别留个幽灵监督
    if (watchSt && watchSt.on) watchEnd(silent)
    return { ok: false, reason: 'not-active' }
  }
  const st = study.stop(studySess)
  st.away = !!(opts && opts.away)                // 0.45.71 人根本不在 → 不落「陪了一场」的假记忆
  const wasKind = st.auto ? 'auto_quit' : st.say   // 自动模式的收场话术不一样（轻声不吵）
  studySess = st
  stopStudyTimer()
  watchEnd(silent, { quiet: st.away })           // 0.45.68 收账（人不在时记忆不落）
  studyTrayPoke()
  log('[study] 学习会话结束（第 ' + st.round + ' 轮进行到 ' + Math.round((Date.now() - st.roundStartedAt) / 60000) + ' 分钟）')
  studyEndMemory(st)                             // 0.45.12 陪学经历默认沉淀
  if (!silent) await studySpeak(wasKind, st)
  return { ok: true, state: studyStatus() }
}

/** 0.45.12 陪学经历默认沉淀：一场陪学收尾 → 旁白 + 提炼进审查册。
 *  以前整场陪学连事件流都不进（探索报告实证）——说过的话、陪了多久全部蒸发。 */
function studyEndMemory (st) {
  try {
    if (!st) return
    /* 0.45.71：人在不在是硬条件。自动陪学在主人睡着/离开时收场（st.away），
     * 那时候「陪了他一场」是他没经历过的事，不许写进长时记忆。 */
    if (st.away) return
    const mins = Math.max(1, Math.round(((st.endedAt || Date.now()) - st.startedAt) / 60000))
    const mode = st.auto ? '自动检测到他在学习，静音陪了一场' : '他叫我陪学'
    const line = mode + '，陪了约 ' + mins + ' 分钟（第 ' + (st.round || 1) + '/' + (st.rounds || 1) + ' 轮）。'
    try { inner.noteNarration('陪他学习了一场：' + line) } catch { }
    distillExperience(line, '陪学').catch(() => { })
  } catch { }
}

/* ---------------- 0.45.76 游戏陪玩记忆同步 ----------------
 * 用户 11-01：「就算进入学习模式，游戏模式里面的记忆与内容也要跟本体同步的吧，
 * 就算离开也不会把对应模式里面的事忘记」。
 * 以前 gameMode 的进出只写 gameHistory 配置（给设置页看），她自己从没见过——
 * 陪玩一场、玩的是什么、玩了多久，退出全忘。现在 main.js 注入这个钩子，
 * 进出各写一条旁白进事件流（日记与下一轮提示词都会带），账目再由 gamesess 段喂。 */
function noteGameSession (info) {
  const i = info || {}
  const label = i.name ? '《' + String(i.name) + '》' : '游戏'
  if (i.ev === 'enter') {
    // Mode entry is a display policy, not evidence that the user started playing.
    return
  } else if (i.ev === 'exit') {
    const m = Math.max(0, Math.floor(Number(i.deltaConfirmedMs == null ? i.confirmedMs : i.deltaConfirmedMs) / 60000) || 0)
    if (m < 1) return                                  // 误触进出的不记
    const dur = m >= 60 ? (Math.round(m / 6) / 10) + ' 个小时' : m + ' 分钟'
    const how = i.reason === 'timeout' ? '保护上限收场' : '展示模式结束；不推断是谁退出'
    try { inner.noteNarration('本次新增有本机交互证据的' + label + '参与片段约 ' + dur + '（' + how + '；会话 ' + String(i.sessionId || '') + '）。') } catch { }
    log('[gameMode] 记忆同步：陪玩收账 ' + m + ' 分钟 ' + (i.name || ''))
  }
}

/* 0.45.71 真实聊天通道的 study_* 工具出口（petBridge 转发过来）。
 * 旧通道 companion/tools.js 里那份只给自主活动用，模型聊天时根本看不到。 */
async function studyTool (name, args) {
  const a = args || {}
  if (name === 'study_start') {
    const r = await studyStart({ goal: a.goal, targetMin: a.minutes })
    if (!r.ok) {
      if (r.reason === 'off') return '学习模式开关还没打开（设置 → 学习模式）'
      if (r.reason === 'no-api') return '还没配置 AI 服务，开不了学习模式'
      if (r.reason === 'already') return '已经在陪他学习了（第 ' + ((r.state && r.state.round) || 1) + ' 轮）'
      return '没能开启学习模式'
    }
    const st = r.state || {}
    return '学习监督已开启' + (a.goal ? '（目标记下了：' + String(a.goal) + '）' : '（他没说具体学什么，开场可以问一句）') +
      '。你会不定时自己看一眼他的屏幕（**主屏副屏都看**）：在学就安静陪着，在玩先说一句小生气，一直不改会彻底生气。' +
      '这场学习会记账：抽查看到什么、被抓几次、补了多少时间' +
      (st.targetMin ? '，目标 ' + st.targetMin + ' 分钟' : '') +
      '——以后他问「我今天学了多久」，你要答得出真数字，不许含糊。'
  }
  if (name === 'study_peek') {
    const r = await watchOnce('他让我看')
    if (!r) return '这一眼没看清（截屏失败或判定不出来）——别编，就说没看清'
    const seen = ({ study: '他在学', fun: '他在玩', unsure: '看不清他在干嘛', away: '他不在电脑前（黑屏/锁屏）', idle: '他没在学，也不是在玩' })[r.verdict] || '看不清'
    return '你看到了：' + seen + '。你现在的情绪等级：' + (r.level || '未知') +
      '（这次' + (r.kind ? '已经说了一句' : '没说话') + '）'
  }
  if (name === 'study_stop') {
    const r = await studyStop(false)
    if (!r.ok) return '现在没有进行中的学习会话'
    return '已结束学习模式，记得温柔收场'
  }
  throw new Error('未知的学习工具: ' + name)
}

function studyStatus () {
  if (!study.active(studySess)) return { active: false }
  const w = watchSt && watchSt.on ? studyWatch : null
  return {
    active: true,
    phase: studySess.phase,
    round: studySess.round,
    rounds: studySess.rounds,
    lenMin: studySess.lenMin,
    brkMin: studySess.brkMin,
    auto: !!studySess.auto,
    minsInRound: Math.max(0, Math.round((Date.now() - studySess.roundStartedAt) / 60000)),
    /* 0.45.68 监督契约（只有说好要学才有） */
    supervise: !!(watchSt && watchSt.on),
    goal: watchSt && watchSt.on ? watchSt.goal : '',
    heat: watchSt && watchSt.on ? Math.round(watchSt.heat) : 0,
    mood: w ? studyWatch.levelOf(watchSt.heat) : 'off',
    strikes: watchSt && watchSt.on ? watchSt.strikes : 0,
    sulking: w ? studyWatch.sulking(watchSt, Date.now()) : false,
    ledger: w ? studyWatch.report(watchSt, Date.now()) : '',
    /* 0.45.69：今天的账（含不在学习模式时的历史场次）+ 补时策略 + 申论字数开关 */
    today: ledgerSummary(),
    penaltyMin: watchSt && watchSt.on ? Math.round(Number(watchSt.penaltyAdded) || 0) : 0,
    penaltyPer: watchSt ? Number(watchSt.penaltyPer) || 0 : 0,
    targetMin: watchSt && watchSt.on ? Math.round(Number(watchSt.targetMin) || 0) : 0,
    essayOn: !!(watchSt && watchSt.essayOn),
    essayWords: watchSt ? Number(watchSt.essayWords) || 0 : 0,
    screens: (() => { try { return require('electron').screen.getAllDisplays().length } catch { return 1 } })()
  }
}

/* ---------------- 0.45.68 学习监督：她真的会看屏幕，真的会生气 ----------------
 *
 * 用户原话：「学习模式弄出来为的是能让我好好学习，而不是只是一个开关。
 * 优化方式是如果跟角色说好要学习，会不定时过来看一眼屏幕，如果在玩游戏或者看
 * 其他的视频就会过来指责小生气，持续这样就会彻底生气，所有行为都会记录在长期记忆中。」
 *
 * 0.22.0 那套只是每 15 分钟盲问一句「还在学吗」——她看不见屏幕，那根本不算监督，
 * 只是个人肉闹钟。0.45.12 的自动陪学又只负责安静陪着（他没跟你约定，凭什么指责他）。
 * 这里补上真正的那个东西：
 *
 *   契约成立（说好要学）→ 不定时截一张屏 → 视觉判定 study/idle/fun
 *   → 怨气累积 → 小生气 → 真生气 → 彻底生气（罢工、去一边待着）
 *   → 每次判定都写进长期记忆（第二天她还记得）
 *
 * 判不出来的时候（没视觉能力 / 接口挂了）**当作没查**，绝不误伤。
 */
const studyWatch = require('./studyWatch')
let watchSt = null
let watchTimer = null
let watchBusy = false
/** 学习账本（workspace 下 study/ledger.json）。切 workspace 时置空重载 */
let studyDb = null
function ledger () {
  if (!curWsDir) return null
  if (!studyDb) studyDb = studyLedger.load(curWsDir)
  return studyDb
}
/** 账本摘要（当前会话 + 今天）：给 systemPrompt 注入，保证「不用问也记得今天学了什么」 */
function ledgerSummary () {
  try {
    const db = ledger()
    return db ? studyLedger.summary(db, Date.now()) : ''
  } catch { return '' }
}

/**
 * 把上一场「没走 studyStop 就结束」的学习补记掉（0.45.69）。
 * 场景很常见：他直接关窗口/关机/崩了 → watchSt 只存在内存里，一场学习凭空消失。
 * 账本落盘了 active 标记，启动时按最后一次抽查时间结算，并写进长期记忆。
 */
function sweepDanglingStudy (ch) {
  const db = ledger()
  if (!db) return
  const d = studyLedger.dangling(db)
  if (!d) return
  const startAt = Number(d.startedAt) || 0
  const endAt = Math.max(startAt, Number(d.lastAt) || startAt)
  const mins = Math.max(0, Math.round((endAt - startAt) / 60000))
  try { studyLedger.close(db, endAt, { aborted: true }) } catch { }
  const text = '上一场学习没正常收场（' + (d.date || '') + '，目标「' + (d.goal || '学习') + '」，约 ' +
    mins + ' 分钟，抽查 ' + (Number(d.checks) || 0) + ' 次，在玩 ' + (Number(d.fun) || 0) + ' 次）'
  log('[studywatch] ' + text)
  // 用调用方传来的角色卡（syncInner 刚拿到的），比此刻再问 character.get() 稳
  watchRemember(text, 3, ch && ch.id)
}

/** 判定器提示词（放在 studyWatch 里，好让 tools/study-judge-probe.js 用同一份测准头） */
const WATCH_JUDGE_SYS = studyWatch.JUDGE_SYS

/** 无视觉时的兜底：只认「确定」的窗口，不确定就不判（宁可漏抓，不可冤枉） */
function judgeByWindow (fg) {
  if (!fg) return null
  const text = String(fg.pn || '') + ' ' + String(fg.title || '')
  if (!text.trim()) return null
  if (studyAuto.FUN_RE.test(text)) {
    return { v: 'fun', what: '前台是「' + (fg.title || fg.pn) + '」', subj: '' }
  }
  const scene = studyAuto.sceneOf({ pn: fg.pn, title: fg.title })
  if (scene) {
    return { v: 'study', what: '在前台' + scene.label + '（' + (fg.title || fg.pn) + '）', subj: '' }
  }
  return null
}

/** 视觉判定：一次非流式请求，只要一行 JSON。
 * 0.46.5 改走 chatOnce：原来这里散装 fetch + max_tokens:200 + 无空回复兜底，
 * 若网关模型带思维链（reasoning_content），思考就能把预算吃光——视觉判定从上线起
 * 一次都不会成功（与经历沉淀同款病，当时实测「可用」只是碰上了非 thinking 模型）。
 * chatOnce 自带瞬态重试 + 空+length 预算重试 + 超时封顶，判读是旁路不拖主对话。 */
async function judgeByVision (c, b64, fg, goal, note) {
  const head = '他的学习目标是：' + (goal || '未指定') +
    '\n前台窗口：' + (fg ? (String(fg.pn || '?') + '｜' + String(fg.title || '')) : '未知') +
    (note ? '\n' + String(note).slice(0, 200) : '') +
    '\n请判定这张屏幕截图。'
  const messages = [
    { role: 'system', content: WATCH_JUDGE_SYS },
    {
      role: 'user',
      content: [
        { type: 'text', text: head },
        { type: 'image_url', image_url: { url: /^data:image\//.test(String(b64)) ? String(b64) : 'data:image/jpeg;base64,' + b64 } }
      ]
    }
  ]
  try {
    const txt = await llm.chatOnce({
      baseUrl: c.apiBaseUrl, apiKey: c.apiKey, model: c.apiModel,
      messages, temperature: 0, maxTokens: 300, timeoutMs: 30000
    })
    return studyWatch.normalizeVerdict(txt)
  } catch (e) {
    // 400/422 = 这个接口不收图，记一笔（下次别再白截一张图）
    if (e && (e.status === 400 || e.status === 422)) {
      try { patchCfg({ visionNoImage: true }) } catch { }
    }
    throw e
  }
}

/** 看一眼：图优先，判不出来退回窗口判据，都不行返回 null */
async function watchJudge () {
  const c = cfg()
  const goal = watchSt ? watchSt.goal : ''
  let fg = null
  try {
    const snap = await launcher.scan({ maxAge: 4000 })
    const list = (snap && snap.windows) || []
    const w0 = list.find((w) => w && w.fg)
    if (w0) fg = { pn: String(w0.pn || '').replace(/\.exe$/i, ''), title: String(w0.t || '') }
  } catch { }
  let shot = null
  let shotNote = ''
  if (c.visionOn !== false && canSeeScreen(c.apiModel)) {
    try {
      const r = await tools.exec('see_screen', {})
      if (r && typeof r === 'object' && r.image) {
        shot = r.image
        shotNote = String(r.text || '')
      }
    } catch (err) {
      log('[studywatch] 截屏失败：' + (err && err.message))
    }
  }
  if (shot) {
    try {
      const v = await judgeByVision(c, shot, fg, goal, shotNote)
      if (v) return Object.assign(v, { src: 'vision' })
      log('[studywatch] 视觉判定没给出可用结论，退回窗口判据')
    } catch (err) {
      log('[studywatch] 视觉判定失败：' + (err && err.message))
    }
  } else {
    log('[studywatch] 没有可用截图（无视觉能力或截屏失败），只用窗口判据')
  }
  const w = judgeByWindow(fg)
  return w ? Object.assign(w, { src: 'window' }) : null
}

/**
 * 生成一句监督台词（0.45.69 重写）。
 *
 * 为什么不是「填个模板」：用户明确要求「角色真生气自己说出来的，而不是固定的语句」。
 * 所以这里喂的是**此刻完整的她**——人设 + 当前情绪数值 + 最近说过的话 + 这一眼看到的具体画面，
 * 让她接着自己的情绪往下说，而不是从台词库里挑一句。
 *
 * @param {string} kind 情境（mild_fun / angry / furious / essay …）
 * @param {object} st 契约状态
 * @param {number} [attempt] 第几次尝试（失败重试用，顺便把温度调高一点，避免复读同一句）
 * @returns {Promise<string>} 空串=这次没生成出来（宿主会当作「这次不说话」）
 */
async function makeWatchLine (kind, st, attempt) {
  const c = cfg()
  if (!c.apiBaseUrl || !c.apiModel) return ''
  const hint = studyWatch.fillHint(kind, st)
  if (!hint) return ''
  const rl = c.replyLang || 'zh'
  const langRule = rl === 'auto'
    ? '用与角色平时说话相同的语言。'
    : '只使用' + ({ zh: '中文', en: '英文', ja: '日文' }[rl] || '中文') + '。'

  // 她此刻的自我状态：生气得是「这个她」在生气，不能是一句孤立的台词
  let moodLine = ''
  try {
    const s = self.getState(curWsDir) || {}
    const bits = []
    const mood = Number(s.mood)
    const cold = Number(s.cold)
    if (Number.isFinite(mood)) bits.push('心情 ' + mood.toFixed(2) + '（0=很差 1=很好）')
    if (Number.isFinite(cold)) bits.push('冷淡度 ' + cold.toFixed(2) + '（越高越不想热络）')
    if (bits.length) moodLine = '你此刻的自我状态：' + bits.join('，') + '。'
  } catch { }

  // 最近她亲口说过的话：语气才有连续性，也不会每次用同一个腔调
  let recent = ''
  try {
    const rv = (inner.recentVoices(3) || []).filter(Boolean)
    if (rv.length) recent = '你最近亲口说过：' + rv.join(' / ')
  } catch { }

  try {
    const res = await (llm.chatStreamAuto || llm.chatStream)({
      baseUrl: c.apiBaseUrl, apiKey: c.apiKey, model: c.apiModel,
      messages: [
        {
          role: 'system',
          content: String((character.get() || {}).persona || '').slice(0, 900) +
            '\n\n（场景：' + (st.auto
              ? '你发现他在学习，自己凑过去陪他，也会偷偷看他的屏幕。你说话就是你本人当下要说的话，不是助手、不是提示音、不是复读机。'
              : '你们说好今天要学习，你会自己偷偷看他屏幕。你说话就是你本人当下要说的话，不是助手、不是提示音、不是复读机。') + '）'
        },
        {
          role: 'user',
          content: '【当前情境】\n' + hint +
            (moodLine ? '\n\n' + moodLine : '') +
            (recent ? '\n\n' + recent : '') +
            '\n\n现在是你主动开口，不是回复对方。要求：' +
            '\n1. 只输出你要说的话本身，不要解释、不要加引号、不要写旁白（不要写「（皱眉）」这类），不要换行；' +
            '\n2. 必须提到你这次**具体**看到了什么（说得出细节才像真的看了一眼）；' +
            '\n3. 不要套用客套话、不要说教、不要每次都一个句式，也别复述上面「你最近说过」的内容；' +
            '\n4. 长度按情境来：小生气一两句，真生气更短更硬。' +
            '\n语言：' + langRule
        }
      ],
      temperature: Math.min(1.25, 0.95 + (Number(attempt) || 0) * 0.12)
    })
    return String(res.content || '').trim()
      .replace(/^["'「『]|["'」』]$/g, '')
      .replace(/\s*\n+\s*/g, ' ').slice(0, 140)
  } catch (err) {
    log('[studywatch] 台词生成失败：' + (err && err.message))
    return ''
  }
}

/** 说一句（0.45.69 起：生成不出来就**这次不说话**，绝不拿写死的句子顶。
 *  用户原话「我要的是角色真生气自己说出来的，而不是固定的语句」——固定台词一听就假，
 *  这比沉默更伤。情绪与账本照常累积，下一句真话会更凶。 */
async function watchSpeak (kind, st) {
  let text = await makeWatchLine(kind, st, 0)
  if (!text) {
    // 偶发失败（超时/网关抖动）再给一次机会，别让一次抖动变成整场沉默
    await new Promise((r) => setTimeout(r, 900))
    text = await makeWatchLine(kind, st, 1)
  }
  if (!text) {
    log('[studywatch] 台词没生成出来（' + kind + '），这次不说话——不念固定台词')
    return false
  }
  const delivered = await sayProactive(text, { kind: 'study' })
  if (!expression.countsAsSaid(delivered)) return false
  watchSt = studyWatch.noteSaid(watchSt || st, text)
  log('[studywatch] ' + kind + '：' + text.slice(0, 40))
  return true
}

/** 每次判定都进长期记忆（用户明确要求：所有行为都要记） */
function watchNote (kind, st, v) {
  try {
    const seen = ({ study: '在学', fun: '在玩', unsure: '看不清在干嘛', away: '人不在', idle: '走神' })[v.v] || '看不清'
    const react = ({
      mild_fun: '我不太高兴，提醒了他一句',
      unsure: '我轻轻问了一句这是在学还是在休息',
      angry: '我真生气了',
      furious: '我彻底生气了，走到一边去了',
      recover: '他回来学了，我给了个台阶',
      streak: '连着三次都在学，我夸了他'
    })[kind] || '我没说话'
    inner.noteNarration('学习抽查（目标「' + (st.goal || '学习') + '」）：看到他在' + seen +
      (v.what ? '——' + String(v.what).slice(0, 60) : '') + '，' + react)
  } catch { }
}

/**
 * 每一次抽查都当场落到账本（0.45.69）。
 * 用户原话：「做过的这些都是需要进入记忆的，不要退出学习模式之后期间发生过什么都不记得」。
 * 账本负责**明细可查**（她随时能答「今天查了几次、看到什么、补了多少时间」），
 * 长期记忆只记关键节点（开始/被抓/收场）——一天几十条全塞进 400 条上限会把别的记忆挤掉。
 */
function watchLedgerNote (v, r) {
  try {
    const db = ledger()
    if (!db) return
    const now = Date.now()
    studyLedger.noteCheck(db, now, {
      v: v.v, what: v.what, subj: v.subj, words: v.words, kind: r.kind, heat: watchSt && watchSt.heat
    })
    if (r.penalty > 0) studyLedger.addPenalty(db, now, r.penalty)
    if (r.essay) studyLedger.noteEssay(db, now, { words: r.essay.words, target: r.essay.target, short: true })
    // 抓到「在玩」→ 立刻进长期记忆（同一场最多 3 条，够她隔天记得，又不会刷屏）
    if (v.v === 'fun' && (Number(watchSt && watchSt.funStrikes) || 0) <= 3) {
      watchRemember('学习抽查抓到他没在学：' + String(v.what || '屏幕上是娱乐内容').slice(0, 60) +
        '（第 ' + (Number(watchSt.strikes) || 1) + ' 次）' +
        (r.kind === 'furious' ? '，我彻底生气了' : r.kind === 'angry' ? '，我真生气了' : '，我提醒了他'), 3)
    }
  } catch (err) {
    log('[studywatch] 记学习账本失败：' + (err && err.message))
  }
}

/**
 * 往长期记忆里写一条（学习这件事必须留痕，不靠日记定稿）。
 * 0.45.69：以前 catch 静默吞错，结果「没写进去」也看不见——现在成功失败都留日志。
 */
function watchRemember (text, importance, forceId) {
  try {
    const ch = character.get() || {}
    const id = forceId || (ch && ch.id)
    if (!id) {
      log('[studywatch] 记忆没写：还取不到角色 id。本条：' + String(text).slice(0, 40))
      return false
    }
    const result = memory.addEventResult(id, {
      cat: 'fact',
      text: String(text).slice(0, 200),
      keywords: ['学习', '监督'].concat(String((watchSt && watchSt.goal) || '').split(/[、,，\s]+/).filter(Boolean)),
      importance: importance || 3,
      source: 'study'
    })
    if (!result.ok) {
      log('[studywatch] 写长期记忆未确认：' + result.reason)
      return false
    }
    log('[studywatch] 记忆写入（' + id + '）：' + String(text).slice(0, 50) + (result.duplicate ? '（同文已存在→强化）' : ''))
    return true
  } catch (err) {
    log('[studywatch] 写长期记忆失败：' + (err && err.message))
    return false
  }
}

/** 彻底生气 → 整体情绪也压下来。
 *  只凶那一句不够：她其它地方还在撒娇会让「生气」显得假。压 mood、加 cold，
 *  碎碎念/黏人会自动变少，观感才立得住。 */
function watchSulkMood () {
  try {
    const ws = curWsDir
    if (!ws) return
    const st = self.getState(ws)
    const mood = Math.max(0.05, (Number(st.mood) || 0.5) - 0.25)
    const cold = Math.min(1, (Number(st.cold) || 0) + 0.3)
    self.patchState(ws, { mood: mood, moodAt: Date.now(), cold: cold }) // moodAt：心情动了就重置回血计时（0.46.34）
    log('[studywatch] 彻底生气：情绪压下来了（mood ' + mood.toFixed(2) + ' cold ' + cold.toFixed(2) + '）')
  } catch (err) {
    log('[studywatch] 压情绪失败：' + (err && err.message))
  }
}

/**
 * 抽查一次。why 只用于日志。
 * @returns {Promise<null|{verdict:string,kind:string,level:string}>}
 */
async function watchOnce (why) {
  if (watchBusy || !watchSt || !watchSt.on) return null
  watchBusy = true
  try {
    const v = await watchJudge()
    if (!v) {
      // 判不出来 = 这次没查。绝不能因为接口抽风就骂人，也不能白攒怨气
      log('[studywatch] 判不出来，这次不算（' + why + '）')
      watchSt = Object.assign({}, watchSt, { nextAt: Date.now() + 7 * 60000 })
      return null
    }
    /* 0.45.75 黑屏/锁屏 = 人不在：他在睡觉，不是在走神。
     * 自动陪学 → 立刻静默收场（不记账不写记忆）；手动会话 → 连续两次人不在才收（第一次可能只是去倒水）。 */
    if (v.v === 'away') {
      const stA = studyWatch.onVerdict(watchSt, v, Date.now())
      watchSt = stA.st
      log('[studywatch] 抽查（' + why + '/' + v.src + '）：人不在（' + String(v.what || '黑屏/锁屏').slice(0, 40) + '）' +
        '，连续第 ' + watchSt.awayStreak + ' 次')
      if (watchSt.auto || Number(watchSt.awayStreak) >= 2) {
        log('[studywatch] 人不在 → 学习会话静默收场（不记账不写记忆）')
        await studyStop(true, { away: true })
      }
      return { verdict: 'away', kind: 'away', level: 'away' }
    }
    const r = studyWatch.onVerdict(watchSt, v, Date.now())
    watchSt = r.st
    log('[studywatch] 抽查（' + why + '/' + v.src + '）：' + v.v + ' ' + String(v.what || '').slice(0, 50) +
      ' → 怨气 ' + Math.round(watchSt.heat) + '（' + r.level + '）' +
      (r.penalty ? '｜补时 +' + r.penalty + ' 分钟' : '') +
      (r.essay ? '｜申论才 ' + r.essay.words + '/' + r.essay.target + ' 字' : ''))
    watchNote(r.kind, watchSt, v)
    watchLedgerNote(v, r)
    if (r.say) await watchSpeak(r.kind, watchSt)
    if (r.kind === 'furious') watchSulkMood()
    studyTrayPoke()
    return { verdict: v.v, kind: r.kind, level: r.level }
  } catch (err) {
    log('[studywatch] 抽查异常：' + (err && err.message))
    return null
  } finally {
    watchBusy = false
  }
}

async function watchTick () {
  if (!watchSt || !watchSt.on) return
  const r = studyWatch.tick(watchSt, Date.now())
  watchSt = r.st
  if (r.action === 'sulk_over') {
    log('[studywatch] 罢工结束，气消了一点，自己回来了')
    try { await watchSpeak('sulk_back', watchSt) } catch { }
    return
  }
  // 休息时间就是休息：这时候玩游戏、刷视频是应该的，绝不能记仇。
  // 顺便把下次抽查往后推，免得休息一结束就被查（刚回来还没坐稳就挨骂，很蠢）。
  if (studySess && studySess.phase === 'break') {
    watchSt = Object.assign({}, watchSt, { nextAt: Date.now() + 8 * 60000 })
    return
  }
  if (r.action !== 'check') return
  if (chatBusy()) return                        // 正在生成/聊天，别插嘴
  // 0.92.0（PC04 同源语义）：她自己暂离时不看屏搭话——她不在桌前，看屏链路与
  // 暂离情境互斥（chatter 的素材选源已同步，这里把定时看屏整条链关掉）
  try { if (getRoleAway().active()) return } catch { }
  try { if (require('../petBridge').isQuiet()) return } catch { }
  await watchOnce('定时')
}

function stopWatchTimer () {
  if (watchTimer) { clearInterval(watchTimer); watchTimer = null }
}

function watchStartTimer () {
  stopWatchTimer()
  watchTimer = setInterval(() => { watchTick().catch(() => { }) }, 45 * 1000)
  try { watchTimer.unref && watchTimer.unref() } catch { }
}

/** 开契约（0.45.75 起自动陪学也开，auto=true 时用自动陪学的措辞与抽查节奏） */
function watchBegin (opts) {
  const o = opts || {}
  const c = cfg()
  const targetMin = Math.round(Number(o.targetMin) || 0) ||
    (Number(c.studyMinutes) || 45) * (Number(c.studyRounds) || 3)
  watchSt = studyWatch.start(Date.now(), {
    goal: o.goal || c.studyGoal || '',
    targetMin: targetMin,
    auto: !!o.auto,
    /* 0.45.69 新增两个可配项 */
    penaltyMin: c.studyPenaltyMin != null ? Number(c.studyPenaltyMin) : 5,
    essayOn: c.studyEssayOn === true,
    essayWords: Number(c.studyEssayWords) || 1000
  })
  watchStartTimer()
  // 0.45.69 账本开一场（落盘，程序被杀也不丢）+ 立刻写一条长期记忆
  try {
    const db = ledger()
    if (db) studyLedger.open(db, Date.now(), { goal: watchSt.goal, targetMin: watchSt.targetMin })
  } catch (err) { log('[studywatch] 开账本失败：' + (err && err.message)) }
  if (watchSt.auto) {
    watchRemember('我注意到他在' + (o.sceneLabel || '学习') +
      '，自己凑过去安静陪着，也会不定时看一眼他的屏幕：认真学就陪，在玩我会不高兴', 2)
  } else {
    watchRemember('开始学习「' + watchSt.goal + '」，目标 ' + watchSt.targetMin + ' 分钟' +
      (watchSt.penaltyPer ? '，抓到分心会补 ' + watchSt.penaltyPer + ' 分钟' : '') +
      '，我会自己不定时看一眼他的屏幕', 2)
  }
  log('[studywatch] 学习契约成立' + (watchSt.auto ? '（自动陪学）' : '') + '：目标「' + watchSt.goal + '」' + watchSt.targetMin +
    ' 分钟，下次抽查约 ' + Math.round((watchSt.nextAt - Date.now()) / 60000) + ' 分钟后' +
    (watchSt.penaltyPer ? '｜补时 ' + watchSt.penaltyPer + ' 分' : '') +
    (watchSt.essayOn ? '｜申论检查 ' + watchSt.essayWords + ' 字' : ''))
  return watchSt
}

/** 结束契约（收账 + 沉淀进长期记忆）
 *  0.45.69：**无论 silent 与否都要记账记账**——silent 只表示「这次别开口说话」，
 *  不是「这件事没发生过」。用户明确要求学完必须记得。 */
function watchEnd (silent, opts) {
  if (!watchSt) return
  const now = Date.now()
  const quiet = !!(opts && opts.quiet)   // 0.45.75 人不在时收场：不写「陪了一场/抓到分心」类的记忆
  const st = studyWatch.stop(watchSt, now)
  const rep = studyWatch.report(st, now)
  watchSt = st
  stopWatchTimer()
  // 账本结算（时长/抽查/补时）+ 当天摘要
  let daySum = ''
  try {
    const db = ledger()
    if (db) {
      studyLedger.close(db, now, {
        heat: Math.round(Number(st.heat) || 0),
        penaltyMin: Math.round(Number(st.penaltyAdded) || 0),
        essayShort: (st.lastEssay && st.essayCount) || 0
      })
      daySum = studyLedger.summary(db, now)
    }
  } catch (err) { log('[studywatch] 收账失败：' + (err && err.message)) }
  log('[studywatch] 契约结束' + (quiet ? '（quiet：人不在，记忆不落）' : '') + '：' + rep + (daySum ? '｜今日 ' + daySum : ''))
  if (quiet) return
  // 收场这一条必须进长期记忆（importance 4：这是「昨天你答应学习结果在玩」的来源）
  watchRemember('这一场学习收账：' + rep + (daySum ? ' 今日累计——' + daySum : ''), 4)
  try { inner.noteNarration('这一场学习收账——' + rep) } catch { }
  try { distillExperience('陪他学习（目标「' + (st.goal || '') + '」）：' + rep, '陪学').catch(() => { }) } catch { }
  if (silent) return
}

/* ---------------- 0.45.12 自动学习模式：她发现他在学，就自己安静地陪 ----------------
 * 用户原话：需要自动进入的学习模式，不是开关式的。
 * 每分钟看一眼前台窗口（launcher.scan 自带 1.2s 缓存，成本可忽略）：
 * 连续 8 分钟都在学习类应用 → 自动进入静音陪学；场景消失 5 分钟 → 轻声收场。
 * 冷却 45 分钟防反复进出；只管自动会话，手动叫的陪学绝不插手。 */
const studyAuto = require('./studyAuto')
let studyAutoTimer = null
let studyAutoSt = null
/** 自动陪学的在场阈值：系统空闲（无键鼠输入）超过 15 分钟＝人不在，别对着空椅子夸他学了 45 分钟 */
const AUTO_STUDY_AWAY_SEC = 15 * 60

function startStudyAuto () {
  stopStudyAuto()
  if (studyAutoTimer) return
  studyAutoSt = studyAuto.freshState(Date.now())
  studyAutoTimer = setInterval(async () => {
    try {
      const c = cfg()
      if (c.studyOn === false || c.studyAutoOn === false) return
      if (chatBusy()) return                       // 正在聊天不打扰
      // 只管自动会话：手动陪学进行中时不做场景退出判定（他可能合上 IDE 去查资料，等他喊停）
      const autoActive = !!(study.active(studySess) && studySess.auto)
      const manualActive = !!(study.active(studySess) && !studySess.auto)
      if (manualActive) return
      const snap = await launcher.scan({ maxAge: 4000 }).catch(() => null)
      const list = (snap && snap.windows) || []
      const fgWin = list.find((w) => w && w.fg)
      // 窗口字段 {pn, t, fg, hwnd} → sceneOf 认 {pn, title}
      const fg = fgWin ? { pn: String(fgWin.pn || '').replace(/\.exe$/i, ''), title: String(fgWin.t || '') } : null
      /* 0.45.71 在场闸（主人 11-01 早上的质问）：昨夜他 23:34 就睡了，
       * 前台还挂着 Word → 自动陪学 23:56 进场，一路对着空椅子报
       * 「45分間よく頑張ったね」「休憩おしまい」到 09:05，她于是「记得」两人学了一整夜。
       * 用系统级空闲时间判定：键盘鼠标 15 分钟没动就算人不在——不算场景，
       * 进行中的也会在 EXIT_AFTER_MIN 后自动收场（而且收场话术不夸人）。 */
      const idleSec = inputSource.idleSec()
      const away = sleepQuietNow() || idleSec < 0 || idleSec >= AUTO_STUDY_AWAY_SEC
      const scene = away ? null : studyAuto.sceneOf(fg)
      if (away && autoActive) log('[study] 主人 ' + Math.round(idleSec / 60) + ' 分钟没动静，自动陪学准备收场')
      const r = studyAuto.tick(studyAutoSt, {
        now: Date.now(),
        scene,
        studyActive: autoActive
      })
      studyAutoSt = r.st
      if (r.action === 'enter') {
        studyAutoSt = studyAuto.markStarted(studyAutoSt)
        log('[study] 自动进入静音陪学（场景：' + r.label + '）')
        studyStart({ auto: true, sceneLabel: r.label }).catch(() => { })
      } else if (r.action === 'exit') {
        if (away) {
          log('[study] 自动陪学收场（主人不在：' + Math.round(idleSec / 60) + ' 分钟没动静，静默收尾不记账）')
          studyStop(true, { away: true }).catch(() => { })
        } else {
          log('[study] 自动陪学收场（场景离开：' + r.label + '）')
          studyStop().catch(() => { })
        }
      }
    } catch (err) {
      log('[study] 自动模式异常：' + (err && err.message))
    }
  }, 60 * 1000)
  try { studyAutoTimer.unref && studyAutoTimer.unref() } catch { }
}

function stopStudyAuto () {
  if (studyAutoTimer) { clearInterval(studyAutoTimer); studyAutoTimer = null }
}


async function handleMessage (char, userText) {
  const seq = Date.now()
  let history = null, ctrl = null, chatTurn = null, chatResult = 'done', full = ''
  try {
  try { stageInst?.invalidate('user-talking'); noteOwnActivityIntent(userText) } catch { }
  try { noteInteractionPreference(userText) } catch { }
  memory.projectText(char.id, '') // Fail before history or optional side effects when authority is unavailable.
  try { require('../assistant').memoryObserveUser(char.id,userText,'user:desktop') } catch { }
  memory.observeUser(char.id,userText,{source:"user:desktop"})
  const c = cfg()
  history = character.history(char.id)
  history.push({ role: 'user', content: userText, at: Date.now() })
  // 自我层事件流：主人开口了（她的主动发言是否「被回应」就靠这个判定）
  try { inner.noteUser(userText) } catch { }
  // 0.36.0 语义精判（伴侣面板这条入口也得走；noteUser 那边有幂等，重复进会不会双计）
  // 注意排除最后一条：那是刚 push 进去的这句本身，判读器会把它当上下文重复读一遍
  try {
    inner.judgeUser(userText, { presence: getPresence(), context: history.slice(-7, -1) }).catch(() => { })
  } catch { }
  // 0.22.0 黏人模式：主人开口 → 计时清零（说「去睡了」则静默）
  try { nudgeOnUser(userText) } catch { }

  const trimmed = ctxBudget.trimHistory(history, c.historyChars > 0 ? c.historyChars : 18000, 12)
    .map((m) => ({ role: m.role, content: stampChat(m) }))
  const messages = [{ role: 'system', content: systemPrompt(char, userText) }]
  /* 0.45.64 被动看屏（用户反馈「她记忆里的屏幕画面永远停在刚打开程序那会，前后对话还矛盾」）：
     see_screen 是主动工具，日志实测她一次都没调用过——对屏幕的描述全靠窗口标题猜，
     所以画面永远是旧的、说的话前后打架。这里改成每轮对话前自动抬眼看一眼，
     把截图作为多模态 user 消息插在「主人刚说的话」之前（最新证据紧贴问题，模型才会用）。
     90 秒内不重复截（密集对话省 token）；失败静默跳过，绝不拖垮对话。 */
  if (!c.desktopAwarenessOn && c.visionOn !== false && canSeeScreen(c.apiModel)) {
    try {
      /* 0.45.66：maxAge 从 90s 收到 8s。90s 的本意是省 token，但代价是「她描述的是
         一分半前停住的画面」——用户看到的正是「记忆里的画面一直停在旧的那一帧」。
         本地截屏不花钱，贵的是图片 token（约 1k/张，一轮只带一张，且历史里不存图），
         所以宁可每轮都抬眼看一次。8s 只是防止同一句话被拆成多次请求时重复截。 */
      const shot = await tools.autoShot({ maxAgeMs: 8000 })
      if (shot) {
        const tail = trimmed.pop()
        trimmed.push({
          role: 'user',
          content: [
            {
              type: 'text',
              text: '（你抬头看了一眼屏幕，这是【此刻】的画面。只有这张图里出现的东西才算真的——' +
                '历史对话、记忆、以前看过的画面都已经过期，不要拿旧的描述当现在，两者冲突时一律以这张图为准。）'
            },
            { type: 'image_url', image_url: { url: shot.url } }
          ]
        })
        if (tail) trimmed.push(tail)
        log('[companion] 被动看屏：已附图 ' + Math.round(shot.url.length / 1024) + 'KB')
      }
    } catch { }
  }
  messages.push(...trimmed.map(m=>({...m,content:typeof m.content==='string'?(memory.projectText(char.id,m.content)||'（旧约定已被用户更正）'):m.content})))

  // 0.45.64 按模型能力给「眼睛」：能收图 → see_screen；收不了图 → screen_now（窗口标题文字版）
  const toolDefs = [...memory.toolDefs(), ...tools.defs(c.visionOn !== false, !canSeeScreen(c.apiModel))]
  ctrl = new AbortController()
  genAbort = ctrl
  /* 0.86.0 A2：这一轮的生命周期从这里开始。「等首字的几秒里想一下」由 chatLife 的
     begin 事件统一触发（assistant 入口走同一条），这条链不再自己点一次。 */
  chatTurn = chatLife.begin('companion')
  // 一轮流式生成。语言守卫纠正时会用新 seq 再跑一轮（渲染层按 seq 重置气泡）
  const runStream = (msgs, s) => {
    let acc = ''
    const safe = presenceClaims.stream(t => { send('companion:delta', { seq: s, text: t }); bcast('companion:delta', { seq: s, text: t }) })
    return llm.chatStream({
      baseUrl: c.apiBaseUrl, apiKey: c.apiKey, model: c.apiModel,
      messages: msgs, temperature: c.temperature != null ? c.temperature : 0.8,
      tools: toolDefs, signal: ctrl.signal,
      beforeRequest: () => memory.projectText(char.id, ''),
      toolExec: (name, args) => {
        memory.projectText(char.id, '')
        if (['remember', 'forget', 'recall_memory'].includes(name)) return memory.execTool(char.id, name, args)
        return tools.exec(name, args)
      },
      onDelta: (t) => { acc += t; safe.push(t) }
    }).then((res) => { memory.projectText(char.id, ''); safe.flush(); return { res, content: presenceClaims.clean(res.content || acc) } })
  }
  let toolResults = null
    let r
    try {
      r = await runStream(messages, seq)
    } catch (e1) {
      // 0.45.64：有些模型 / 中转网关不收 image_url（400 invalid content），
      // 去掉被动看屏那张图再试一次——多长一只眼睛不能把主对话搞死。
      // 0.45.66：只对「跟图片有关」的 400 去图重试，并且把结论落盘（visionNoImage），
      // 下轮开始直接走 screen_now 文字版，不用每句话都白撞一次 400。
      const hasImg = messages.some((m) => Array.isArray(m.content) && m.content.some((p) => p.type === 'image_url'))
      const emsg = String((e1 && e1.message) || '')
      const imgRelated = /image|vision|multimodal|content|400/i.test(emsg) && !/reasoning_content/i.test(emsg)
      if (!hasImg || (e1 && e1.name === 'AbortError') || !imgRelated) throw e1
      log('[companion] 被动看屏附图被拒，去图重试：' + emsg.slice(0, 120))
      try {
        patchCfg({ visionNoImage: true })
        log('[companion] 已记住「这个接口不收图片」，之后改用窗口标题版眼睛（换模型会自动重试）')
      } catch { }
      for (const m of messages) {
        if (!Array.isArray(m.content)) continue
        const txt = m.content.filter((p) => p.type === 'text').map((p) => p.text).join('\n')
        m.content = txt || '（你抬眼看了下屏幕）'
      }
      r = await runStream(messages, seq)
    }
    full = r.content
    toolResults = r.res.toolResults
    // 语言守卫：固定回复语言但输出明显错语 → 追加一条定向纠正，重生成一次（对齐参考 dialogue_language_guard）
    const langName = { zh: '中文', en: '英文', ja: '日文' }[c.replyLang] || ''
    if (langName && full && langMismatch(full, c.replyLang)) {
      log('[companion] 语言守卫触发：回复语言不符（设为' + langName + '），定向纠正一次')
      const r2 = await runStream([
        ...messages,
        { role: 'assistant', content: full },
        { role: 'user', content: '【系统纠正·最高优先级】你上一条回复的语言不符合要求。请把同样的内容【只】用' + langName + '重新输出一遍：只输出纠正后的回复正文，不要任何解释，不要夹杂任何其它语言。' }
      ], seq + 1)
      if (r2.content && !langMismatch(r2.content, c.replyLang)) full = r2.content
    }
    /* 0.56.4 跑飞兜底（安全网，与 session.js 同口径）。0.56.3 的 80 字闸已被主人驳回
       ——「以这种方式去修改说话的字数不对」。说多说少交给 speech 段（讲事不讲道理），
       这里只拦明显跑飞（>300 字）。必须在 push history 和 TTS 之前。 */
    try {
      const sp = require('../../shared/speech')
      const cl = sp.clampReply(full, { hard: (toolResults && toolResults.length) ? 400 : 300 })
      if (cl.cut) {
        log('[speech] 回复超长（跑飞兜底）' + cl.from + ' → ' + cl.text.length + ' 字')
        full = cl.text
      }
      // 0.64.6 省略号硬闸：出口剥干净（句首删、句中换停顿符），提示词只管源头
      full = sp.stripEllipsis(full)
    } catch { }
    full = presenceClaims.clean(full)
    memory.projectText(char.id, '')
    const assistantMessage = { role: 'assistant', content: full, at: Date.now() }
    // 0.45.34 同款：正文内嵌 <pet_act> 接住（气泡链路，与 assistant/index.js 同一处理）
    // 0.52.2 边说边演：同 assistant——keepMarkers 折成 ⟦act:…⟧ 随台词下发，不再立刻全播；
    // 历史/翻译/记账全用 clean（无标记），标记只活在广播 content 里。
    let actClean = null
    try {
      const inl = require('../petBridge').extractInlineAct(full, { keepMarkers: true })
      if (inl.actions.length) {
        full = inl.text
        actClean = inl.clean
        assistantMessage.content = inl.clean
        log('[companion] 正文内嵌动作已随台词下发（边说边演）：' + inl.actions.join('/'))
      }
    } catch { }
    const fullClean = actClean != null ? actClean : full
    memory.extractFacts(char.id, userText)
    // 台词（full，按回复语言=配音语言生成）与字幕（display，翻译后的显示文本）分流：
    // TTS 朗读台词原文，气泡/聊天窗显示字幕 —— 例：台词=日语 + 字幕=中文 → 说日语显示中文
    let display = full
    let audio = null
    const jobs = []
    if (c.ttsMode === 'api' && full) {
      const routeConfig = ttsRouteConfig(c)
      if (routeConfig.error) log('[tts] 本地优先端点配置无效，跳过语音并保留文字回复：' + routeConfig.error.message)
      else jobs.push(tts.speak({
        roleId: char.id,
        ...routeConfig.options,
        model: c.ttsModel || 'tts-1',
        // 音色跟角色卡走（卡优先，全局 ttsVoice 只兜底）——0.18.0 修正
        ...cardVoiceParams(c, char),
        fishModel: c.fishModel, asmrVoiceId: c.fishAsmrVoiceId,
        format: c.fishFormat, latency: c.fishLatency, feeling: c.fishFeeling, tagDensity: c.fishTagDensity,
        speed: c.ttsSpeed || 1, text: fullClean, signal: ctrl.signal
      }).then((a) => { audio = a }).catch((err) => {
        log('[companion] TTS 失败，回退浏览器:', err.message)
      }))
    }
    const subLang = c.subLang || 'off'
    const subName = { zh: '中文', en: '英文', ja: '日文' }[subLang] || ''
    // 台词本来就是字幕语言时不浪费一次翻译调用
    if (subName && full && !(c.replyLang !== 'auto' && c.replyLang === subLang) && langMismatch(full, subLang)) {
      jobs.push(translateLine(c, fullClean, subName).then((s) => { if (s) display = s }))
    }
    if (jobs.length) await Promise.all(jobs)
    memory.projectText(char.id, '')
    // Prepared audio/subtitles do not establish a committed reply.
    if (display && display !== fullClean) assistantMessage.sub = display
    history.push(assistantMessage)
    try { inner.noteReply(fullClean) } catch { }
    try { screenText.commit() } catch { }
    character.saveHistory(char.id, history)
    // 0.45.26 全出口入账：桌宠气泡的往来也写进本体账本（主人的要求——所有行为聊天都进记忆）
    try { require('../assistant').ledgerNote({ via: 'pet', user: userText, assistant: fullClean, sub: display !== fullClean ? display : '' }) } catch { }
    send('companion:done', { seq, content: display, raw: full, tools: toolResults, audio })
    bcast('companion:done', { seq, content: display, raw: full, audio })
    // 0.59.0 手机近况流：她在桌面回的话也上手机（跟桌面聊天记录同步）
    try { remote.noteSay({ kind: 'reply', text: display || fullClean }) } catch { }
  } catch (err) {
    if (err && err.code === 'MEMORY_LEDGER_UNREADABLE') full = ''
    const msg = err && err.name === 'AbortError' ? '（已停止生成）' : String(err && err.message)
    chatResult = err && err.name === 'AbortError' ? 'cancelled' : 'failed'
    if (full) {
      history.push({ role: 'assistant', content: full + msg, at: Date.now() })
      character.saveHistory(char.id, history)
    }
    send('companion:error', { seq, message: msg, partial: full })
    bcast('companion:error', { seq, message: msg, partial: full })
  } finally {
    if (genAbort === ctrl) genAbort = null
    /* 0.86.0 A2：注意力记账与活动续接都交给 chatLife.end 的事件出口（唯一一处），
       这条链不再自己做——否则 assistant 入口又得再抄一遍，正是本轮要修的分叉。 */
    if (chatTurn !== null) chatLife.end(chatTurn, chatResult)
  }
}

/* ---------------- ASR 转发（Whisper 兼容） ---------------- */

async function transcribe (base64, mime, pcmB64, via) {
  const c = cfg()
  // 0.48.0 声纹：PCM 到了就验「是谁在说」（与转写互相独立——ASR 失败声纹照样算）。
  // 只认 global.companion.voiceprintOn !== false；enroll 模式下顺带把样本收进模板。
  let vp = null
  const vpVia = String(via || 'mic')
  if (!pcmB64 || String(pcmB64).length <= 64) {
    log('[voiceprint] 这句没带 PCM（口=' + vpVia + '，该口没采集或采集失败）')
  } else if (c.voiceprintOn !== false) {
    try {
      voiceprint.configure({
        on: true,
        enroll: c.voiceprintEnroll === true,
        same: c.voiceprintSame, maybe: c.voiceprintMaybe
      })
      const f32 = voiceprint.pcmFromB64(pcmB64)
      const r = voiceprint.verifyPcm(f32, voiceprint.TARGET_SR, vpVia)
      if (r.ok) {
        vp = { speaker: r.speaker, sim: r.sim, samples: r.samples, enrolled: r.enrolled }
        // 0.48.5：成功路径也留痕（0.48.4 真机零日志无法判断判定分支是否真跑）
        if (r.enrolled) log('[voiceprint] 样本收下 ' + r.samples + '/3（口=' + vpVia + '）')
        else log('[voiceprint] 判定：' + r.speaker + ' sim=' + Number(r.sim).toFixed(2) + '（口=' + vpVia + '）')
      }
      else log('[voiceprint] 跳过：' + (r.reason || '未知原因'))
      // 注册模式：攒满 3 段自动收闸（config 置回 false，下次启动不会一直收样本）
      if (r.ok && r.enrolled && r.samples >= 3) {
        patchCfg({ voiceprintEnroll: false })
        voiceprint.configure({ enroll: false })
        log('[voiceprint] 声纹注册完成（3 段样本已入模板），voiceprintEnroll 已自动关掉')
      }
    } catch (e) {
      log('[voiceprint] 验证异常：' + (e && e.message))
    }
  }
  // 0.49.2 背景响度闸：21:02~21:03 实锤五连幻觉回复——Whisper 对着 rms 0.004~0.025 的
  // 环境噪音幻觉出「中文字幕组」「我没有声音，多少次」这种字，全进了对话，她认真回了
  // 每一句（主人：「我没有说过这些话」）。真人在旁边不会回应背景噪音。你说话是
  // 0.077~0.19，3 倍以上间距，闸不打到真人。p90 口径与 pet.js startVad 的说话判定
  //（rms>0.045）同一标准：VAD 都不认为是说话的响度，不该变成「他说的」。顺带治了
  // 幻觉段把 whisper 队列堵出 55 秒延迟的病。注册模式豁免（收样本永远不拦）。
  if (pcmB64 && String(pcmB64).length > 64 && c.voiceprintEnroll !== true) {
    try {
      const lvl = speakLevel(voiceprint.pcmFromB64(pcmB64))
      if (lvl < 0.045) {
        log('[voice] 背景响度（p90 rms=' + lvl.toFixed(3) + ' < 0.045，口=' + vpVia + '）——不进 ASR 不进对话')
        return { ok: true, text: '', quiet: true, speaker: vp && vp.speaker, sim: vp && vp.sim }
      }
      // 0.52.0 Silero VAD 人声闸（第二道）：响度闸拦得住「安静」，拦不住「响但不是人声」
      // （音乐/拍手/机械音）。Silero 是神经网络人声判别，只认说话声。同一段 PCM、
      // 算完即弃、不落盘不出网（hear 红线同构）。引擎没就绪=闸不生效（诚实降级）。
      if (c.vadOn !== false) {
        try {
          const vr = await vad.ensure()
          if (!vr.ok) {
            log('[vad] 降级：' + (vr.reason || '未就绪') + '（本次闸不生效）')
          } else {
            const r2 = vad.speechRatio(voiceprint.pcmFromB64(pcmB64))
            if (r2.ok) {
              if (r2.ratio < vad.MIN_RATIO) {
                log('[voice] VAD 未见人声（占比 ' + (r2.ratio * 100).toFixed(1) + '% < 5%，p90 rms=' + lvl.toFixed(3) + '，口=' + vpVia + '）——不进 ASR 不进对话')
                return { ok: true, text: '', quiet: true, gate: 'vad', speaker: vp && vp.speaker, sim: vp && vp.sim }
              }
              if (r2.ratio < 0.3) log('[voice] VAD 人声偏低（占比 ' + (r2.ratio * 100).toFixed(1) + '%，' + r2.speechSec.toFixed(1) + 's/' + r2.sec.toFixed(1) + 's，口=' + vpVia + '）——放行，留痕待标定')
            }
          }
        } catch (e) { log('[vad] 闸异常：' + (e && e.message)) }
      }
    } catch (e) { log('[voice] 响度闸异常：' + (e && e.message)) }
  }
  // 0.49.5 陌生声纹闸：23:02~23:05 实锤视频外放变成「他说的话」——崩坏3歌词
  // 「我会在你身边，你会在我身边。」和署名字幕「词曲 李宗盛」被 Whisper 转出来
  // 进了对话，她认真回了（主人：「是不是把视频声音也当成我说的话了啊」）。
  // 响度闸只拦得住安静的噪音，拦不住很响的外放。声纹数据已齐：外放/他人声
  // sim 0.01~0.23，主人真声最差被判错的一次也有 0.49（0.72/0.55 阈），中间
  // 空档干净——sim<0.30 的强 other 连 ASR 都不进（顺带给 whisper 队列卸压）。
  // 真声远场误伤风险待观察，留痕齐全随时回调。注册模式豁免。
  if (vp && vp.speaker === 'other' && Number(vp.sim) < 0.30 && c.voiceprintEnroll !== true) {
    log('[voice] 陌生声纹（sim=' + Number(vp.sim).toFixed(2) + ' < 0.30，口=' + vpVia + '）——不进 ASR 不进对话')
    return { ok: true, text: '', quiet: true, gate: 'stranger', speaker: vp.speaker, sim: vp.sim }
  }
  const r = await transcribeBase(base64, mime)
  // 0.48.5：ASR 失败也要回传声纹判定（两者互相独立，别让转写失败吞掉「是谁在说」）
  if (vp && r) { r.speaker = vp.speaker; r.sim = vp.sim; if (vp.enrolled) { r.enrolled = true; r.samples = vp.samples } }
  return r
}

/* 0.49.2 分段响度（p90）：把 PCM 切 100ms 帧，取第 90 百分位的帧 rms——
 * 说话是断续的，整段均值会被停顿拉低；p90 抓的是「最响的那些帧」，
 * 稳稳区分开说话（≥0.077）与环境噪音（≤0.025）。 */
function speakLevel (f32) {
  const n = f32.length
  const frame = 1600 // 100ms @16k
  const lv = []
  for (let i = 0; i + frame <= n; i += frame) {
    let s = 0
    for (let j = i; j < i + frame; j++) s += f32[j] * f32[j]
    lv.push(Math.sqrt(s / frame))
  }
  if (!lv.length) return n ? Math.abs(f32[0]) : 0
  lv.sort((a, b) => a - b)
  return lv[Math.min(lv.length - 1, Math.floor(lv.length * 0.9))]
}

async function transcribeCloud (base64, mime, c) {
  const base = String(c.asrBaseUrl || '').replace(/\/+$/, '')
  if (!base) return { ok: false, message: '未配置语音识别端点' }
  const url = /\/transcriptions$/.test(base) ? base : base + '/audio/transcriptions'
  try {
    const buf = Buffer.from(base64, 'base64')
    const fd = new FormData()
    fd.append('file', new Blob([buf], { type: mime || 'audio/webm' }), 'audio.webm')
    fd.append('model', c.asrModel || 'whisper-1')
    // auto（默认）不传 language，交给 Whisper 自动识别中/英/日
    if (c.asrLang && c.asrLang !== 'auto') fd.append('language', c.asrLang)
    const headers = {}
    if (c.asrApiKey || c.apiKey) headers.Authorization = 'Bearer ' + (c.asrApiKey || c.apiKey)
    const res = await fetch(url, { method: 'POST', headers, body: fd })
    if (!res.ok) return { ok: false, message: 'ASR ' + res.status + ': ' + (await res.text().catch(() => '')).slice(0, 150) }
    const j = await res.json()
    return { ok: true, text: j.text || '' }
  } catch (err) {
    return { ok: false, message: String(err && err.message) }
  }
}

/* 0.80.5 云端兜底提示节流（别刷屏） */
let _cloudHintAt = 0

async function transcribeBase (base64, mime) {
  const c = cfg()
  // 2.1 本地识别：麦克风录音直接喂 faster-whisper（与刷B站共用同一套 venv，完全离线）
  if (c.asrProvider === 'local') {
    // 0.80.5 CPU 忙自适应（主人拍板「已有大量 cpu 被占用时自动调动云端 asr」）：
    // CPU ≥70% 或游戏全屏 → 配置了云端端点就先走云端（whisper 兼容），失败回本地；
    // 没配云端 → 诚实留痕（5 分钟一条），继续本地（绝静默装没听见）。
    if (c.asrBaseUrl) {
      let busy = false
      try { busy = isGameHeavyNow() || await require('../util').cpuBusy() } catch { }
      if (busy) {
        const cr = await transcribeCloud(base64, mime, c)
        if (cr.ok) return { ...cr, via: 'cloud-cpu-busy' }
        log('[asr] 云端兜底失败（' + String(cr.message || '?').slice(0, 80) + '），回本地 medium')
      }
    } else {
      const now = Date.now()
      if (now - _cloudHintAt > 5 * 60 * 1000) {
        _cloudHintAt = now
        try {
          if (isGameHeavyNow() || await require('../util').cpuBusy()) {
            log('[asr] CPU 忙/游戏中想走云端兜底，但 global.companion.asrBaseUrl 没配云端端点——继续本地')
          }
        } catch { }
      }
    }
    const tmpFiles = []
    try {
      const tr = require('../bili/transcribe')
      const asrSvc = require('../bili/asr-service')
      const home = path.join(app.getPath('userData'), 'bili-duty')
      const buf = Buffer.from(base64, 'base64')
      if (buf.length < 2000) return { ok: false, message: '录音太短' }
      const dir = path.join(home, 'asr')
      fs.mkdirSync(dir, { recursive: true })
      const f = path.join(dir, 'mic-' + Date.now() + '.webm')
      fs.writeFileSync(f, buf)
      tmpFiles.push(f)
      const model = c.asrLocalModel || 'small'
      const language = c.asrLang || 'auto'
      // 常驻服务优先（0.18.0）：模型只加载一次，每句 1~3 秒；
      // 一次性脚本每句都要冷启动 4~6 秒，常开麦克风下像卡死。
      const quick = await asrSvc.transcribe(home, f, { model, language })
      if (quick.ok) return { ok: true, text: quick.text, via: 'local-whisper-service', lang: quick.language, audioSec: quick.durationSec }
      log('[asr] 常驻服务不可用（' + quick.error + '），回退一次性转写')
      const r = await tr.transcribeAudioFile(home, f, { model, language })
      if (!r.ok) return { ok: false, message: r.error }
      return { ok: true, text: r.text, via: 'local-whisper', audioSec: r.durationSec }
    } catch (err) {
      return { ok: false, message: String(err && err.message) }
    } finally {
      for (const f of tmpFiles) { try { fs.rmSync(f, { force: true }) } catch { } }
    }
  }
  // 云端识别（asrProvider!=='local' 时主路径；复用 0.80.5 抽出的 transcribeCloud）
  return transcribeCloud(base64, mime, c)
}

/* 识别串行队列（0.18.0 修复）：常开麦克风（micMode=always）下 VAD 会连续断句，
 * 每句话都立刻起一个 whisper 子进程 → 4、5 个 python 同时抢 CPU，每个要几十秒，
 * 用户看到的是「语音识别失败」（其实是全部超时）。串行后一次只跑一个，其余排队等。
 * 队列上限 3：再多说明她已经跟不上你说话了，直接告诉用户在识别，别无声堆爆内存。 */
let asrBusy = false
const asrQueue = []
const ASR_QUEUE_MAX = 3

function transcribeQueued (base64, mime, pcmB64, via) {
  return new Promise((resolve) => {
    asrQueue.push({ base64, mime, pcm: pcmB64, via, resolve })
    pumpAsr()
  })
}

function pumpAsr () {
  if (asrBusy) return
  const job = asrQueue.shift()
  if (!job) return
  asrBusy = true
  Promise.resolve()
    .then(() => transcribe(job.base64, job.mime, job.pcm, job.via))
    .then(
      (r) => job.resolve(r),
      (e) => job.resolve({ ok: false, message: String((e && e.message) || e) })
    )
    .finally(() => {
      asrBusy = false
      // 排队的下一句接着来
      setImmediate(pumpAsr)
    })
}

/* ---------------- IPC ---------------- */

/** AI 配置的对外视图（init / settings IPC 共用） */
// 0.45.87 动作词表构建（原 petVrmaActs 内联逻辑提出来，供动作测试面板列词用）：
// 默认映射=数据目录 motions 下各 .vrma 的文件名主干 + 中文别名 + config.petVrmaActs 覆盖。
function buildPetVrmaActs (c) {
  const WORD_ALIASES = {
    走路: 'walk', 散步: 'walk', 步行: 'walk', 走两步: 'walk',
    跳舞: 'dance', 舞蹈: 'dance', 跳支舞: 'dance', 跳个舞: 'dance',
    挥手: 'wave', 打招呼: 'wave', 再见: 'wave', 拜拜: 'wave',
    待机: 'idle', 休息: 'idle'
  }
  const map = {}
  try {
    const dir = path.join(app.getPath('userData'), 'motions')
    for (const f of fs.readdirSync(dir)) {
      if (!/\.vrma$/i.test(f)) continue
      map[f.replace(/\.vrma$/i, '')] = path.join(dir, f)
    }
  } catch { }
  for (const [alias, base] of Object.entries(WORD_ALIASES)) {
    if (map[base]) map[alias] = map[base]
  }
  Object.assign(map, (c.petVrmaActs && typeof c.petVrmaActs === 'object') ? c.petVrmaActs : {})
  return Object.keys(map).length ? map : null
}

// 0.45.87 动作测试面板列词：VRMA 词（motions/ 目录）+ 语义池/官方硬映射代表词。
// 0.46.14 诚实列词：spine 立绘下 VRMA 词全播不了、官方代表词大半不在权威词典
// （万岁/跳/蹲下/躺下/转圈/睡觉/说吧 只会「抖一下」= 用户眼里「点了没反应」，
//  真机排查被误导过）。按当前形象过滤，只列真的能响的词；VRM 模型维持原列表。
let spineWordsCache = null
function spinePlayableWords () {
  if (!spineWordsCache) {
    try {
      delete globalThis.SPINE_WORD_MAP
      require('../renderer/shared/spine-words.js')
      spineWordsCache = Object.keys(globalThis.SPINE_WORD_MAP || {})
    } catch { spineWordsCache = [] }
  }
  return spineWordsCache
}
function listActionWords () {
  const vis = (typeof pet.currentVisual === 'function') ? pet.currentVisual() : null
  const isSpine = !!(vis && !vis.vrm && (vis.mode === 'spine' || vis.spine))
  if (isSpine) {
    const ok = new Set(spinePlayableWords())
    // 常用代表词里挑词典命中的；坐/站词由 petBridge.act() 状态机受理（不依赖词典）恒列
    const wanted = ['挥手', '打招呼', '再见', '拜拜', '加油', '打气', '拍手', '鼓掌', '害羞', '思考',
      '思索', '质疑', '托腮', '伸懒腰', '悄悄话', '慌张', '吓一跳', '比耶', '轻笑', '耳语', '叉腰',
      '躺下', '打盹']
    const builtin = wanted.filter((w) => ok.has(w))
    builtin.push('坐下', '站起来', '坐地上')
    return { vrma: [], builtin }
  }
  const vrma = buildPetVrmaActs(cfg())
  const vrmaWords = vrma ? Object.keys(vrma) : []
  const builtin = ['坐下', '站起来', '挥手', '打招呼', '万岁', '加油', '跳', '蹲下', '躺下', '转圈', '睡觉', '坐地上', '说吧']
  return { vrma: vrmaWords, builtin }
}

function settingsView () {
  const c = cfg()
  return {
    apiBaseUrl: c.apiBaseUrl || '', apiModel: c.apiModel || '', apiKey: c.apiKey || '',
    visionOn: c.visionOn !== false,
    // 0.34.0 陪看字幕（OCR 读屏幕字幕 → 每轮拼进提示词；模型没有视觉时这是唯一的「看得到」）
    screenTextOn: !!c.screenTextOn,
    screenTextRect: c.screenTextRect || null,
    screenTextInterval: Number(c.screenTextInterval) || 1200,
    screenTextHideSelf: c.screenTextHideSelf !== false,
    // 0.36.0 语义判读（每句话过一次小模型，认意思而不是认字面）
    judgeOn: c.judgeOn !== false,
    // 0.37.0 她自己待着（没人跟她说话时自己找事做）
    curiosityOn: c.curiosityOn !== false,
    // 0.45.14 自动学习/游戏自动进入/自主活动量/碎碎念高频（试险）
    studyAutoOn: c.studyAutoOn !== false,
    gameAutoOn: c.gameAutoOn !== false,
    autonomyMaxMin: Number(c.autonomyMaxMin) || 6,
    autonomyDailyMax: Number(c.autonomyDailyMax) || 6,
    chatterBoostOn: c.chatterBoostOn === true,
    chatterDailyMax: Number(c.chatterDailyMax) || 5,
    // Local narration follows the voice switch/chance, without a daily cap.
    chatterVoiceOn: c.chatterVoiceOn !== false,
    chatterVoiceChance: Math.min(1, Math.max(0, c.chatterVoiceChance == null ? 1 : Number(c.chatterVoiceChance))),
    autonomySoliloquyMax: Math.max(0, Number(c.autonomySoliloquyMax == null ? 3 : Number(c.autonomySoliloquyMax))),
    petOn: c.petOn !== false,
    petScale: c.petScale != null ? c.petScale : 1,
    petWalk: c.petWalk || 'off', // 走动三档：off / calm / lively（0.46.0 默认 off：坐姿素材，默认坐着不溜达）
    petFullscreenHide: c.petFullscreenHide !== false, // 全屏游戏/视频时自动让位
    readReply: c.readReply !== false, // 朗读 AI 回复（助手核心回复也发声），默认开（用户澄清气泡音≠朗读，保持原默认）
    replyLang: c.replyLang || 'zh',
    subLang: c.subLang || 'off',
    ttsMode: c.ttsMode || 'browser', ttsProvider: c.ttsProvider || 'openai',
    ttsLocalPreferred: c.ttsLocalPreferred === true,
    ttsBaseUrl: c.ttsBaseUrl || '', ttsModel: c.ttsModel || '', ttsApiKey: c.ttsApiKey || '',
    ttsVoice: c.ttsVoice || '', sysVoiceName: c.sysVoiceName || '',
    fishApiKey: c.fishApiKey || '',
    netProxy: c.netProxy || '',
    ttsRefAudio: c.ttsRefAudio || '', ttsTextLang: c.ttsTextLang || 'zh', ttsPromptText: c.ttsPromptText || '', ttsPromptLang: c.ttsPromptLang || 'zh',
    ttsSpeed: c.ttsSpeed || 1,
    // 0.22.0 本地回退链：Fish → SoVITS（快）→ IndexTTS（慢兜底）→ 系统语音
    sovitsOn: c.sovitsOn !== false,
    sovitsDir: c.sovitsDir || '',
    sovitsRef: c.sovitsRef || '',
    sovitsPromptText: c.sovitsPromptText || '',
    indexTtsOn: c.indexTtsOn !== false,
    indexTtsDir: c.indexTtsDir || '',
    indexTtsRef: c.indexTtsRef || '',
    userProfile: c.userProfile || {},
    fishBaseUrl: c.fishBaseUrl || 'https://api.fish.audio/v1/tts',
    fishModel: c.fishModel || 's2.1-pro-free',
    fishVoiceId: c.fishVoiceId || '', fishAsmrVoiceId: c.fishAsmrVoiceId || '',
    fishFormat: c.fishFormat || 'wav', fishLatency: c.fishLatency || 'normal',
    fishFeeling: c.fishFeeling || 0, fishTagDensity: c.fishTagDensity || 0,
    asrBaseUrl: c.asrBaseUrl || '', asrModel: c.asrModel || 'whisper-1', asrLang: c.asrLang || 'auto', asrApiKey: c.asrApiKey || '',
    // 2.x 语音：收音三模式 / 本地识别 / 打断 / 繁→简
    micMode: c.micMode || 'always',
    asrProvider: c.asrProvider || 'cloud',
    asrLocalModel: c.asrLocalModel || 'small',
    interruptOn: !!c.interruptOn,
    openccOn: !!c.openccOn,
    // 0.19.0 回应模式：active 积极 / quiet 安静（记着等下次开口）/ custom 自定义勾选
    reactionMode: c.reactionMode || 'active',
    reactionTypes: Array.isArray(c.reactionTypes) ? c.reactionTypes : null,
    // S3：模型（pet_set）也能改的外观项，渲染层启动时按这里初始化
    petBubbleScale: c.petBubbleScale != null ? c.petBubbleScale : 1,
    petFontScale: c.petFontScale != null ? c.petFontScale : 1,
    petTheme: c.petTheme || 'dark',
    petSound: c.petSound !== false,
    // 0.18.0 第一批 · 音效分类 / 说话声（气泡逐字音节，零音频资源，WebAudio 合成）
    petSoundKinds: Array.isArray(c.petSoundKinds) ? c.petSoundKinds : null,
    // 0.45.39 MMD 路线：动作词 → VRMA 文件。默认映射=数据目录 motions/*.vrma 的文件名主干，
    // config.petVrmaActs 可手动追加/覆盖（词 → 绝对路径）。
    // 0.45.40：中文别名表——文件叫 walk.vrma 也要【走路】能触发。
    petVrmaActs: buildPetVrmaActs(c),
    petSpeechOn: c.petSpeechOn === true,
    petSpeechPitch: c.petSpeechPitch || 'mid', // low / mid / high
    petSpeechRate: c.petSpeechRate || 'mid', // low / mid / high
    // 0.18.0 第一批 · 状态气泡 / 输入气泡 / 帧率 / 暂停
    petStatusBubble: c.petStatusBubble !== false,
    petInputBubble: c.petInputBubble !== false,
    petFps: c.petFps || 30, // 30 / 60 / 120 / 144
    petPaused: c.petPaused === true,
    // 5.5 悬停按钮：显示哪些动作（最多 6 个，候选 7 种）；没配置由渲染层用默认组
    petHoverButtons: Array.isArray(c.petHoverButtons) ? c.petHoverButtons : null,
    // 0.25.0 用量页：币种与汇率（只影响显示，不改记账本身）
    usageCurrency: String(c.usageCurrency || 'CNY').toUpperCase() === 'USD' ? 'USD' : 'CNY',
    usageRate: Number(c.usageRate) > 0 ? Number(c.usageRate) : 7.2,
    petUser: c.petUser || '',
    // 7.6 新手引导：完成过一次就不再自动弹
    guideDone: c.guideDone === true,
    // S6.5：电脑操作权限（角色开程序要不要确认）+ 游戏模式
    permMode: c.permMode || 'ask-once',
    permAllowApps: String(c.permAllowApps || ''),
    // 0.72.4 补漏：这个键没进白名单 → 保存成功但每次打开设置页回显 undefined !== false
    // → 复选框永远显示为开，用户每次重启都要重新关一遍（磁盘上其实是 false，行为没丢）
    permTerminalAsk: c.permTerminalAsk !== false,
    gameMode: c.gameMode !== false,
    gameModeAuto: c.gameModeAuto !== false,
    gameModeMute: c.gameModeMute === true,
    gameModeGreet: c.gameModeGreet !== false,
    gameModeScale: c.gameModeScale != null ? c.gameModeScale : (c.petScale != null ? c.petScale : 1),
    gameModeCorner: c.gameModeCorner || 'bottom-right',
    // 0.38.0 游戏弹幕层：游戏模式里她的话改成弹幕横着飞 + 角落弹幕框
    danmakuOn: c.danmakuOn !== false,
    danmakuFontSize: Number(c.danmakuFontSize) || 30,
    danmakuSpeed: Number(c.danmakuSpeed) || 1,
    danmakuLock: c.danmakuLock !== false,
    // 0.18.0 M3 屏幕监控陪伴（0.42.0：只有一个「每小时大约几次」的旋钮，
    // watchIntervalSec 是内部看屏节拍，不再暴露给设置页）
    watchEnabled: c.watchEnabled === true,
    desktopAwarenessOn: c.desktopAwarenessOn === true,
    desktopAwarenessPaused: c.desktopAwarenessPaused === true,
    desktopAwarenessVisual: c.desktopAwarenessVisual === true,
    desktopAwarenessTrialOn: c.desktopAwarenessTrialOn === true,
    desktopAwarenessTrialId: String(c.desktopAwarenessTrialId || ''),
    desktopAwarenessGameCpuTrial: c.desktopAwarenessGameCpuTrial === true,
    desktopAwarenessExclude: String(c.desktopAwarenessExclude || ''),
    proactivePerHour: c.proactivePerHour != null ? c.proactivePerHour : (c.watchMaxPerHour != null ? c.watchMaxPerHour : 3),
    watchQuiet: c.watchQuiet === true,
    // 0.38.0 画面指纹去重（同一张画面不重复看）
    watchSkipSame: c.watchSkipSame !== false,
    // 0.21.0 自我层：负反馈开关（测试期可关）/ 历史字符预算 / 上下文诊断日志
    feedbackMode: c.feedbackMode === 'off' ? 'off' : 'on',
    historyChars: c.historyChars > 0 ? c.historyChars : 18000,
    diagContext: c.diagContext === true,
    // 0.22.0 补丁⑧⑨：学习模式 / 做梦 / 风格学习（此前漏了这几项，重开面板总是回默认值）
    studyOn: c.studyOn !== false,
    // 0.46.54 听觉通道开关（true=默认开；config.json global.companion.hearOn=false 关，
    // 改后重启生效——关掉的只是「特征聚合」，麦克风开关仍归语音捕捉管）
    hearOn: c.hearOn !== false,
    studyMinutes: c.studyMinutes != null ? c.studyMinutes : 45,
    studyBreak: c.studyBreak != null ? c.studyBreak : 10,
    studyRounds: c.studyRounds != null ? c.studyRounds : 3,
    dreamOn: c.dreamOn !== false,
    dreamIdleHours: c.dreamIdleHours != null ? c.dreamIdleHours : 3,
    dreamAutoApprove: c.dreamAutoApprove === true,
    styleOn: c.styleOn !== false,
    // 0.23 第 3 期：她的工具自迭代总开关
    userToolsOn: c.userToolsOn === true,
    // 0.22.0 黏人模式：太久没理她会阶梯式来找（关掉就完全不主动找人）
    idleNudgeOn: c.idleNudgeOn !== false,
    // 0.24.0 随身服务（出门方案第 1 期）：开关/端口/口令（口令给手机页面填一次）
    remoteOn: c.remoteOn === true,
    remotePort: Number(c.remotePort) || 8720,
    remoteStreamFps: Math.max(1, Math.min(30, Number(c.remoteStreamFps) || 10)),
    remoteStreamQ: Math.max(40, Math.min(95, Number(c.remoteStreamQ) || 75)),
    remoteStreamH: [0, 720, 1080, 1440].includes(Number(c.remoteStreamH)) ? Number(c.remoteStreamH) : 1080,
    remoteToken: String(c.remoteToken || ''),
    remoteTsIp: remote.status().tsIp || '',
    remoteTlsPort: Number(remote.status().tlsPort) || 0,
    remoteTsFqdn: remote.status().tsFqdn || '',
    remoteRunning: !!remote.status().running,
    // 0.24.0 电脑画像：她了解「主人平时在电脑上干什么」的只读档案
    pcProfileOn: c.pcProfileOn === true,
    // 0.44.0 记录键盘与输入内容（只在本地落盘；依赖 pcProfileOn 才有落盘目录）
    keyLogOn: c.keyLogOn === true,
    // 0.43.0 没人的时候她自己用电脑（默认关：这是真的会动键鼠的功能）
    autonomyOn: c.autonomyOn === true,
    // 0.51.0 她的小屏幕（默认开：零控制权的可见活动，B站/翻文件/写字/打盹）
    stageOn: c.stageOn !== false,
    stageVoiceOn: c.stageVoiceOn !== false,
    // 0.51.2 小屏幕选显示器（设置页下拉框数据源）
    stageDisplay: (() => { try { const d = stage.displayList(); return d.stageDisplay } catch { return 0 } })(),
    stageDisplays: (() => { try { return stage.displayList().displays } catch { return [] } })(),
    // 0.45.0 三挡位：1 只看看 / 2 我的地盘（指定目录随意读写）/ 3 完全开放
    autonomyLevel: Math.min(3, Math.max(1, Number(c.autonomyLevel) || 1)),
    autonomyDir: String(c.autonomyDir || ''),
    // 0.45.2 空闲阈值可调（分钟，1~120，默认 5）
    autonomyIdleMin: Math.min(120, Math.max(1, Math.round(Number(c.autonomyIdleMin) || 5))),
    pcProfileDays: Math.max(1, Math.min(90, Number(c.pcProfileDays) || 14)),
    pcProfileStatus: (() => {
      try { return require('../profile').status({ wsDir: curWsDir }) } catch { return null }
    })()
  }
}

/** 0.62.4 P0-2 打字中的微反应：renderer 报「他在我的输入框连续打字 ≥6 秒还没发」。
 *  低概率做一个听者反应——动作（托腮/前倾/思考，复用 petBridge 动作闸）为主，
 *  小概率补一声极短「嗯」。闸门在 backchannel.js（纯逻辑可单测）：
 *  全屏/忙生成/睡眠安静期不出，8 分钟硬限流，没掷中概率也占间隔。 */
const bcInst = backchannel.create({ log })
const BC_LISTEN_WORDS = ['托腮', '前倾', '思考']
async function onComposeBackchannel () {
  const full = (() => { try { return require('../fullscreen').isFull() } catch { return false } })()
  const heavy = (() => { try { return isGameHeavyNow() } catch { return false } })()
  const asleep = (() => { try { return sleepQuietNow() } catch { return false } })()
  const ok = bcInst.shouldFire({
    typingMs: backchannel.TYPING_MS,
    busy: chatBusy(),
    fullscreen: !!(full || heavy),
    asleep,
    when: Date.now()
  })
  if (!ok) return false
  const w = BC_LISTEN_WORDS[Math.floor(Math.random() * BC_LISTEN_WORDS.length)]
  try { await require('../petBridge').invoke('pet_act', { actions: [w] }) } catch { }
  if (Math.random() < 0.4) {
    try { sayNarration(Math.random() < 0.5 ? '嗯嗯' : '嗯？') } catch { }
  }
  log('[backchannel] 打字中的微反应：' + w)
  return true
}

function registerIpc () {
  // 0.50.0 本地大模型自动路由：启动即按配置接线路由 + 后台首探（在线与否都不影响云端主路）
  try {
    applyLocalLlm()
    localLlm.probe().catch(() => { })
  } catch (e) { log('[localLlm] 初始化失败：' + (e && e.message)) }
  // 语音请求代理：启动时按配置初始化（空=跟随系统，direct=强制直连，其它=自定义规则）
  try { require('./tts').setTtsProxy(cfg().netProxy) } catch (err) { log('[companion] 初始化 TTS 代理失败:', err.message) }
  // 0.48.0 声纹：路径对齐 userData/voiceprint/，配置跟 global.companion 走；引擎后台预热
  try {
    const { app } = require('electron')
    const vpDir = path.join(app.getPath('userData'), 'voiceprint')
    // 0.52.0 VAD 模型与声纹模型同目录（userData/voiceprint/），懒下载、终身用
    try {
      vad.configure({ modelPath: path.join(vpDir, 'silero_vad.onnx'), on: cfg().vadOn !== false, log })
    } catch (e) { log('[vad] 配置失败：' + (e && e.message)) }
    const c0 = cfg()
    voiceprint.configure({
      modelPath: path.join(vpDir, 'eres2net.onnx'),
      templatePath: path.join(vpDir, 'template.json'),
      on: c0.voiceprintOn !== false,
      enroll: c0.voiceprintEnroll === true,
      same: c0.voiceprintSame, maybe: c0.voiceprintMaybe,
      log
    })
    voiceprint.ensureEngine().catch(() => { }) // 后台预热（首次可能下模型），失败留 reason 由 verify 诚实降级
    // 设置页 UI 暂未接：撤回途径=删 userData/voiceprint/template.json（导读已写明），状态看日志 [voiceprint]
  } catch (e) { log('[voiceprint] 初始化失败：' + (e && e.message)) }
  // 0.24.0 电脑画像：原始缓存落 <userData>/pc-profile/，摘要落角色工作区 pc/
  try {
    const { app } = require('electron')
    require('../profile').init({ dataRoot: app.getPath('userData'), log })
    // 0.24.0 健康记录：原始数据落 <userData>/health/log.jsonl（跟角色无关，是主人自己的身体数据）
    try { require('../health').init({ dataRoot: app.getPath('userData'), log }) } catch (e) { log('[health] 初始化失败: ' + e.message) }
    // 角色/工作区是异步加载的，等 8 秒再按开关决定要不要采样（首次采集也在里面）
    const t = setTimeout(() => { try { syncProfile() } catch (e) { log('[profile] 启动调度失败: ' + e.message) } }, 8000)
    if (t.unref) t.unref()
  } catch (e) { log('[profile] 初始化失败: ' + e.message) }
  // 自设（用户资料）开机同步进会话提示词
  syncUserProfile()
  // 她的记录（0.20.0）：日记 / 成长年表 / 长出来的习惯与好恶 / 当前关系状态
  ipcMain.handle('mind:snapshot', () => {
    try {
      const ws = require('../assistant').workspaceDirFor((character.get() || {}).id)
      if (!ws) return { ok: false, error: '还没初始化好，稍后再试' }
      const s = require('./self')
      let growth = ''
      try { growth = fs.readFileSync(path.join(ws, 'self', 'growth.md'), 'utf8') } catch { }
      return {
        ok: true,
        charName: (character.get() || {}).name || '',
        wsDir: ws,
        days: s.recentDays(ws, 7),
        growth,
        habits: s.getHabits(ws),
        tastes: s.getTastes(ws),
        state: s.getState(ws),
        today: s.dayStats(ws)
      }
    } catch (err) { return { ok: false, error: err && err.message } }
  })
  // 手动触发（验收用，否则要等到晚上才写得出来）
  ipcMain.handle('mind:write-now', async () => {
    try { return await inner.writeDayDiary() } catch (err) { return { ok: false, error: err && err.message } }
  })
  ipcMain.handle('mind:distill-now', async () => {
    try { return await inner.distill() } catch (err) { return { ok: false, error: err && err.message } }
  })
  /* 0.21.0 自我层：负反馈可回滚（测试期核心诉求）
   * 三个动作分工明确：
   *   feedback      看当前状态（安静度/冷淡/连续被无视/今日发言与回应率）
   *   feedback-reset 只清零情绪，事件流与日记一篇不动
   *   feedback-rollback 回到「几小时前」的状态（找当时最近的那条快照） */
  ipcMain.handle('mind:feedback', () => {
    try { return { ok: true, data: inner.overview() } } catch (err) { return { ok: false, error: err && err.message } }
  })
  ipcMain.handle('mind:feedback-reset', () => {
    try {
      const r = inner.resetFeedback()
      if (r && r.ok && r.committed) {
        log('[inner] 情绪已清零（事件流与日记保留）' + (r.snapshotCommitted === false ? '；状态快照未保存' : ''))
      } else {
        log('[inner] 情绪清零未保存：' + (r && r.error || '提交未确认'))
      }
      return r
    } catch (err) { return { ok: false, error: err && err.message } }
  })
  ipcMain.handle('mind:feedback-rollback', (_e, hours) => {
    try {
      const h = Math.max(0.1, Math.min(24 * 30, Number(hours) || 24))
      const r = inner.rollbackFeedback(Math.round(h * 3600 * 1000))
      if (r && r.ok && r.committed) {
        log('[inner] 状态已回滚到 ' + new Date(r.at).toLocaleString('zh-CN', { hour12: false }) +
          '（quiet=' + r.state.quiet.toFixed(2) + ' cold=' + r.state.cold.toFixed(2) + '）' +
          (r.snapshotCommitted === false ? '；状态快照未保存' : ''))
      } else {
        log('[inner] 回滚失败：' + (r && r.error === 'no-snapshot' ? '那个时间点没有快照' : r && r.error || '提交未确认'))
      }
      return r
    } catch (err) { return { ok: false, error: err && err.message } }
  })
  // 0.37.0 她自己待着：设置页看「今天她自己做了几件 / 上一件是什么」
  ipcMain.handle('mind:curiosity', () => {
    try {
      const st = getCuriosity().status()
      const log2 = inner.selfLog(6)
      return {
        ok: true,
        data: Object.assign({}, st, {
          recent: log2.map((e) => ({ at: Number(e.t) || 0, text: String(e.text || '') })).reverse(),
          // 0.36.0 语义判读的现行状态（此前算好了却没人显示，用户根本无法确认它有没有在生效）
          judge: (() => { try { return inner.judgeStatus() } catch { return null } })()
        })
      }
    } catch (err) { return { ok: false, error: err && err.message } }
  })
  // 跨天检索（验收用：问「上周三」到底能不能找回那一天）
  ipcMain.handle('mind:recall', (_e, q, k) => {
    try {
      const hits = inner.searchDays(String(q || ''), Number(k) || 5)
      const ws = require('../assistant').workspaceDirFor((character.get() || {}).id)
      const s = require('./self')
      return { ok: true, hits: hits.map((h) => Object.assign({}, h, { text: ws ? s.readDay(ws, h.date).slice(0, 600) : '' })) }
    } catch (err) { return { ok: false, error: err && err.message } }
  })
  /* ---- 第 1 期：做梦 + 审查队列 ---- */
  ipcMain.handle('mind:dream-now', async () => {
    try { return await dreamRun('manual') } catch (err) { return { ok: false, error: err && err.message } }
  })
  /* ---- 0.45.2 自主活动：状态 + 测试跑（设置页「让她现在就跑一场」） ---- */
  ipcMain.handle('autonomy:status', () => {
    try { return autonomyInst ? autonomyInst.status() : { on: false, level: 1 } } catch { return null }
  })
  ipcMain.handle('autonomy:run-now', async () => {
    try {
      if (!autonomyInst) startAutonomy()
      const r = await autonomyInst.tick({ force: true })
      return r || { ok: false, why: 'running' }
    } catch (err) { return { ok: false, error: err && err.message } }
  })
  ipcMain.handle('mind:dream-status', () => {
    const ws = curWsDir
    if (!ws) return { ok: false }
    const st = self.getState(ws) || {}
    const items = review.load(ws)
    return {
      ok: true,
      lastDream: st.lastDream || '',
      lastDreamAt: Number(st.lastDreamAt) || 0,
      dreaming,
      pending: review.pending(items).length,
      autoApprove: cfg().dreamAutoApprove === true
    }
  })
  ipcMain.handle('mind:review-list', () => {
    if (!curWsDir) return { ok: false, pending: [], recent: [] }
    const items = review.load(curWsDir)
    return { ok: true, pending: review.pending(items), recent: review.recent(items, 12) }
  })
  ipcMain.handle('mind:review-decide', (_e, id, action) => {
    try {
      if (!curWsDir) return { ok: false, error: 'no-ws' }
      const scope=Object.freeze({workspace:curWsDir,roleId:curRoleId()})
      const loaded=review.loadReceipt(scope.workspace)
      if(!loaded.ok)return{ok:false,error:loaded.reason||'review-read-failed'}
      let items=loaded.items
      const retry=action==='approve'?items.find(row=>row.id===String(id||'')&&row.status==='approved'&&row.kind==='memory'&&row.memorySourceRequired===1):null
      const d = retry?{items,item:retry}:review.decide(items, String(id || ''), action === 'approve' ? 'approve' : 'reject')
      items = d.items
      let applied = false
      let failure=''
      if (d.item && action === 'approve') {
        d.item.applyAttempt={status:'started',at:Date.now(),key:d.item.key}
        review.save(scope.workspace,items)
        const receipt=applyReviewItem(d.item,scope)
        if(receipt?.ok===true&&receipt.committed===true){
          items=review.markApplied(items,d.item.id,receipt.before||[]).items
          d.item.applyAttempt={...d.item.applyAttempt,status:'committed'}
          d.item.projectionKind=receipt.projectionKind||d.item.kind
          applied=true
        }else{
          failure=receipt?.reason||'commit-unconfirmed'
          d.item.applyAttempt={...d.item.applyAttempt,status:'not-committed',reason:failure,uncertain:receipt?.uncertain===true}
        }
      }
      review.save(scope.workspace, items)
      log('[review] ' + (action === 'approve' ? '批准' : '拒绝') + ' #' + String(id || '') + (applied ? '（已落地）' : ''))
      return { ok: !failure, applied, ...(failure?{error:failure}:{}) }
    } catch (err) { return { ok: false, error: err && err.message } }
  })
  ipcMain.handle('mind:review-rollback', (_e, id) => {
    try {
      if (!curWsDir) return { ok: false, error: 'no-ws' }
      const items = review.load(curWsDir)
      const r = review.rollback(items, String(id || ''))
      if (r.item) review.save(curWsDir, r.items)
      log('[review] 回滚 #' + String(id || '') + (r.error ? ' 失败: ' + r.error : ' 成功'))
      return { ok: !r.error, error: r.error }
    } catch (err) { return { ok: false, error: err && err.message } }
  })
  /* ---- 第 3 期：她的工具自迭代（面板批准部署 / 停用 / 删除） ---- */
  ipcMain.handle('mind:ut-list', () => {
    try { return { ok: true, tools: require('../assistant/userTools').list() } }
    catch (err) { return { ok: false, error: err && err.message, tools: [] } }
  })
  ipcMain.handle('mind:ut-decide', (_e, name, action) => {
    try {
      const ut = require('../assistant/userTools')
      const n = String(name || '')
      if (action === 'enable') return ut.deploy(n)
      if (action === 'disable') return ut.undeploy(n)
      if (action === 'delete') return ut.remove(n)
      if (action === 'log') return { ok: true, runs: ut.runLog(n, 5) }
      return { ok: false, error: '未知操作 ' + action }
    } catch (err) { return { ok: false, error: err && err.message } }
  })
  ipcMain.handle('companion:init', () => {
    return {
      characters: character.list(),
      history: character.history(character.get().id),
      settings: settingsView()
    }
  })
  ipcMain.handle('companion:settings', () => settingsView())
  // 0.45.14 今日互动统计（社交数据面板）
  ipcMain.handle('companion:interact-stats', () => {
    statRoll()
    let rhythmToday = 0
    try { rhythmToday = (rhythmInst ? rhythmInst.status().todayCount : 0) } catch { }
    let autonomyToday = 0
    try { autonomyToday = (autonomyInst ? autonomyInst.status().todayCount : 0) } catch { }
    return {
      day: interactStats.day,
      saidToday: interactStats.said,
      rhythmToday,
      autonomyToday,
      reviewAddedToday: interactStats.reviewAdded,
      reachSentToday: interactStats.reachSent
    }
  })

  ipcMain.handle('companion:models', async (_e, baseUrl, apiKey) => llm.listModels({ baseUrl, apiKey }))
  // 0.50.0 本地大模型：设置页探测按钮 → 强制重探并回状态（在线/离线/自动选中的模型）
  ipcMain.handle('companion:local-llm-probe', async () => {
    applyLocalLlm()
    await localLlm.probe({ force: true })
    return localLlm.stats()
  })
  // 0.18.0 M3 屏幕监控陪伴：状态/配置（getWatch 首次调用时按现有配置排定时器）
  ipcMain.handle('watch:status', () => getWatch().status())
  ipcMain.handle('watch:patch', (_e, p) => { const next = getWatch().patch(p || {}); return { ok: true, config: next } })
  // 0.18.0 第二批：桌宠渲染层回报骨架里的动画名（只有角色所在的屏会回）
  ipcMain.on('pet:anim-report', (_e, d) => {
    const charId = String((d && d.charId) || '')
    const list = Array.isArray(d && d.list) ? d.list.slice(0, 300) : []
    if (!charId) return
    animCache.charId = charId
    animCache.list = list
    animCache.at = Date.now()
    log('[pet] 动作清单 ' + charId + ' → ' + list.length + ' 个')
  })
  // 0.18.0 第一批 · 闹钟（列表/新增/删除/启停）
  ipcMain.handle('companion:alarm-list', () => getAlarms().list())
  ipcMain.handle('companion:alarm-add', (_e, a) => getAlarms().add(a || {}))
  ipcMain.handle('companion:alarm-del', (_e, id) => getAlarms().remove(id))
  ipcMain.handle('companion:alarm-toggle', (_e, id, on) => getAlarms().setEnabled(id, !!on))
  // 桌宠暂停/继续（右键菜单/托盘用）：停掉自主走动与主动发声，恢复后照原档位继续
  // 0.18.0 第二批 · 动作清单（Spine moves）：渲染层是唯一知道骨架里有哪些动画的地方，
  // 所以由主进程发命令问它，它回 pet:anim-report；设置页再向主进程要缓存。
  ipcMain.handle('pet:anim-list', async () => {
    const ch = character.get()
    animCache.requestedAt = Date.now()
    bcast('pet:cmd', { kind: 'anim-list' })
    await new Promise((r) => setTimeout(r, 600))
    const fresh = animCache.charId && ch && animCache.charId === ch.id
    return { ok: true, charId: ch ? ch.id : '', list: fresh ? animCache.list : [], stale: !fresh }
  })
  ipcMain.handle('pet:anim-play', (_e, name) => {
    const n = String(name || '').slice(0, 120)
    if (!n) return { ok: false, error: '没有动作名' }
    bcast('pet:cmd', { kind: 'anim-play', name: n })
    return { ok: true }
  })
  ipcMain.handle('pet:set-paused', (_e, on) => {
    const next = !!on
    patchCfg({ petPaused: next })
    try { pet.setPaused(next) } catch { }
    bcast('pet:config', { petPaused: next })
    return next
  })
  /* ---- 0.24.0 电脑画像（只读档案：看状态 / 立即采 / 读某段 / 清空） ---- */
  ipcMain.handle('profile:status', () => {
    try { return { ok: true, ...require('../profile').status({ wsDir: curWsDir }) } } catch (e) { return { ok: false, error: e.message } }
  })
  ipcMain.handle('profile:collect', async (_e, opts) => {
    try {
      const prof = require('../profile')
      if (!curWsDir) return { ok: false, error: '还没拿到角色工作区' }
      const c = cfg()
      const days = Math.max(1, Math.min(90, Number((opts && opts.days) || c.pcProfileDays) || 14))
      const r = await prof.runCollect({ wsDir: curWsDir, days, force: true, log })
      return r
    } catch (e) { return { ok: false, error: e.message } }
  })
  ipcMain.handle('profile:read', (_e, section) => {
    try {
      const text = require('../profile').readSection(curWsDir, section)
      return { ok: !!text, text }
    } catch (e) { return { ok: false, error: e.message } }
  })
  ipcMain.handle('profile:clear', () => {
    try {
      const r = require('../profile').clear({ wsDir: curWsDir })
      log('[profile] 已清空画像档案（删除 ' + r.removed + ' 个文件）')
      return r
    } catch (e) { return { ok: false, error: e.message } }
  })

  // 0.44.0 只清键盘记录（设置页单独的按钮；记录是敏感数据，必须能单独删）
  ipcMain.handle('keys:clear', () => {
    try {
      const r = require('../profile/keys').clearAll()
      log('[keys] 已清空输入记录（删除 ' + r.files + ' 个文件）')
      return { ok: true, removed: r.files }
    } catch (e) { return { ok: false, error: e.message } }
  })

  /* ---- 0.24.0 健康记录（睡眠 / 血压 / 心态 / 体重） ---- */
  ipcMain.handle('health:log', (_e, entry) => {
    try {
      const h = require('../health')
      const r = h.record(Object.assign({ source: 'settings' }, entry || {}))
      if (r.ok) {
        try { h.writeSummary(curWsDir, { days: 14 }) } catch { }
        log('[health] 设置页记录 ' + r.entry.date)
      }
      return r
    } catch (e) { return { ok: false, error: e.message } }
  })
  ipcMain.handle('health:list', (_e, days) => {
    try { return { ok: true, rows: require('../health').list({ days: Math.max(1, Math.min(365, Number(days) || 30)) }) } } catch (e) { return { ok: false, error: e.message } }
  })
  ipcMain.handle('health:stats', (_e, days) => {
    try { return { ok: true, ...require('../health').stats({ days: Math.max(1, Math.min(365, Number(days) || 14)) }) } } catch (e) { return { ok: false, error: e.message } }
  })
  ipcMain.handle('health:clear', () => {
    try {
      const r = require('../health').clear()
      log('[health] 已清空全部健康记录')
      return r
    } catch (e) { return { ok: false, error: e.message } }
  })

  /* ---- 0.34.0 陪看字幕：OCR 读屏幕字幕 → 每轮拼进提示词 ---- */
  ipcMain.handle('screentext:status', () => {
    try { return { ok: true, ...screenText.status(), peek: screenText.peek() } } catch (e) { return { ok: false, error: e.message } }
  })

  ipcMain.handle('screentext:start', () => {
    try {
      attachScreenText()
      // 先落配置再启动：patchCfg 里那段「重排」在未运行时是空操作，不会把刚起来的定时器又停掉
      patchCfg({ screenTextOn: true })
      const r = screenText.start()
      if (!r.ok) return r
      return { ok: true, status: screenText.status() }
    } catch (e) { return { ok: false, error: e.message } }
  })

  ipcMain.handle('screentext:stop', () => {
    try {
      const wasOn = screenText.status().on
      patchCfg({ screenTextOn: false })
      if (wasOn && screenText.status().on) screenText.stop('手动')
      return { ok: true, status: screenText.status() }
    } catch (e) { return { ok: false, error: e.message } }
  })

  ipcMain.handle('screentext:rect', (_e, rect) => {
    try {
      const w = Math.round(Number(rect && rect.w) || 0)
      const h = Math.round(Number(rect && rect.h) || 0)
      if (w < 40 || h < 12) return { ok: false, error: '框太小了（至少 40×12）' }
      const r = { x: Math.round(Number(rect.x) || 0), y: Math.round(Number(rect.y) || 0), w, h }
      patchCfg({ screenTextRect: r })
      return { ok: true, rect: r }
    } catch (e) { return { ok: false, error: e.message } }
  })

  ipcMain.handle('screentext:once', async () => {
    try { return await screenText.once() } catch (e) { return { ok: false, error: e.message } }
  })

  // 框字幕：每块屏盖一层选区层，松手把 DIP 矩形存进配置
  ipcMain.handle('screentext:pick', () => new Promise((resolve) => {
    try {
      require('./screentext/picker').pick((rect) => {
        if (!rect) return resolve({ ok: false, error: '没框（或者框太小）' })
        patchCfg({ screenTextRect: rect })
        resolve({ ok: true, rect })
      })
    } catch (e) { resolve({ ok: false, error: e.message }) }
  }))

  ipcMain.handle('companion:patch-settings', (_e, patch) => {
    // 陪看字幕：设置页每次保存都会带上全部字段，所以要先记下「改之前」的样子，
    // 才判断得出这次是不是真的动了屏幕字幕相关的东西（不然每次保存都把定时器停一遍）
    let stBefore = null
    try { stBefore = screenText.status() } catch { }
    patchCfg(patch)
    // 0.21.0 负反馈开关：改完立刻生效（关掉后不再累加；已记录的数值保留，要归零走 mind:feedback-reset）
    if (patch.feedbackMode != null) {
      try {
        const mode = inner.setFeedback(patch.feedbackMode)
        log('[inner] 负反馈 ' + (mode === 'off' ? '已关闭（不再累加情绪）' : '已开启'))
      } catch { }
    }
    // 0.24.0 随身服务：开关/端口变化 → 启动/停止/换口
    if (patch.remoteOn != null || patch.remotePort != null) syncRemote()
    // 0.37.0 她自己待着：开关实时启停（关掉后她已经记下的事不会删）
    if (patch.curiosityOn != null) {
      if (patch.curiosityOn) startCuriosity()
      else { stopCuriosity(); log('[curiosity] 已关闭') }
    }
    // 0.38.0 游戏弹幕层：开关/字号/速度改完立刻生效（弹幕窗开着的时候不用重启）
    if (patch.danmakuOn != null) {
      try {
        const dk = require('../danmaku')
        if (patch.danmakuOn === false) dk.stop('setting-off')
        else if (require('../gameMode').isActive()) dk.start('game')
      } catch (e) { log('[danmaku] 开关切换失败: ' + (e && e.message)) }
    }
    if (patch.danmakuLock != null) {
      try { require('../danmaku').setLock(patch.danmakuLock !== false) } catch { }
    }
    if (patch.danmakuFontSize != null || patch.danmakuSpeed != null) {
      try { require('../danmaku').config({}) } catch { }
    }
    // 0.24.0 电脑画像：开关/天数变化 → 启停采样、必要时补采
    // 0.44.0 keyLogOn 变化也要重建：键盘采集是独立的 PowerShell worker，得显式停/起
    if (patch.pcProfileOn != null || patch.pcProfileDays != null || patch.keyLogOn != null) syncProfile()
    // 桌面角色开关实时生效
    if (patch.petOn === true) pet.show()
    else if (patch.petOn === false) pet.hide()
    // 角色大小实时生效：广播给 overlay 重新按比例布置舞台
    if (patch.petScale != null) bcast('pet:config', { scale: patch.petScale })
    // 回复语言实时生效：overlay 触摸语音短语跟着切语种
    if (patch.replyLang != null) bcast('pet:config', { replyLang: patch.replyLang })
    // 朗读 AI 回复开关实时生效
    if (patch.readReply != null) bcast('pet:config', { readReply: !!patch.readReply })
    // 2.x 语音：收音模式 / 打断开关实时下发（overlay 麦克风行为）
    if (patch.micMode != null) bcast('pet:config', { micMode: patch.micMode })
    if (patch.interruptOn != null) bcast('pet:config', { interruptOn: !!patch.interruptOn })
    // 0.18.0 M3 屏幕监控：watch*/ts*（时间观念）字段有变化 → 重排看屏定时器（含总开关启停）
    if (Object.keys(patch).some((k) => String(k).startsWith('watch') || String(k).startsWith('ts'))) getWatch().patch({})
    // 0.34.0 陪看字幕：只在这几个字段**真的变了**时才重排（每次保存都带全字段，不能无脑重排）
    if (Object.keys(patch).some((k) => String(k).startsWith('screenText')) && stBefore) {
      const c = cfg()
      const changed =
        (patch.screenTextOn != null && !!patch.screenTextOn !== !!stBefore.enabled) ||
        (patch.screenTextRect != null && JSON.stringify(patch.screenTextRect || null) !== JSON.stringify(stBefore.rect || null)) ||
        (patch.screenTextInterval != null && Number(patch.screenTextInterval) !== Number(stBefore.interval)) ||
        (patch.screenTextHideSelf != null && !!patch.screenTextHideSelf !== !!stBefore.hideSelf)
      if (changed) {
        try {
          if (stBefore.on) screenText.stop('改配置')
          if (c.screenTextOn) screenText.start()
        } catch (e) { log('[screentext] 重排失败：' + (e && e.message)) }
      }
    }
    // 5.5 悬停按钮的「主题/音效」动作：改配置后实时广播换外观
    if (patch.petTheme != null) bcast('pet:config', { petTheme: patch.petTheme })
    if (patch.petSound != null) bcast('pet:config', { petSound: !!patch.petSound })
    // 0.18.0 第一批：气泡外观 / 说话声 / 状态气泡 / 输入气泡 / 帧率 / 暂停 实时下发
    if (patch.petBubbleScale != null) bcast('pet:config', { petBubbleScale: Number(patch.petBubbleScale) })
    if (patch.petFontScale != null) bcast('pet:config', { petFontScale: Number(patch.petFontScale) })
    if (patch.petSoundKinds != null) bcast('pet:config', { petSoundKinds: patch.petSoundKinds })
    if (patch.petVrmaActs !== undefined) bcast('pet:config', { petVrmaActs: patch.petVrmaActs })
    if (patch.petSpeechOn != null) bcast('pet:config', { petSpeechOn: !!patch.petSpeechOn })
    if (patch.petSpeechPitch != null) bcast('pet:config', { petSpeechPitch: patch.petSpeechPitch })
    if (patch.petSpeechRate != null) bcast('pet:config', { petSpeechRate: patch.petSpeechRate })
    if (patch.petStatusBubble != null) bcast('pet:config', { petStatusBubble: !!patch.petStatusBubble })
    if (patch.petInputBubble != null) bcast('pet:config', { petInputBubble: !!patch.petInputBubble })
    if (patch.petFps != null) bcast('pet:config', { petFps: Number(patch.petFps) || 30 })
    if (patch.petPaused != null) {
      try { pet.setPaused(!!patch.petPaused) } catch { }
      bcast('pet:config', { petPaused: !!patch.petPaused })
    }
    // S2 桌宠行为：走动档位 / 全屏让位，改完立刻重排（关掉让位要马上把角色放回来）
    if (patch.petWalk != null || patch.petFullscreenHide != null) {
      try {
        pet.refreshBehavior()
        pet.setSuspended(require('../fullscreen').isFull())
      } catch (err) { log('[companion] 桌宠行为刷新失败:', err.message) }
      // 0.22.0 修复：整层让位（overlay hide）也要跟着开关重排——
      // 不然关掉「全屏自动隐藏角色」后，全屏时整层还是被 main.js 收走
      if (fullscreenSyncFn) { try { fullscreenSyncFn(require('../fullscreen').isFull()) } catch { } }
    }
    return true
  })

  // 长期记忆账本（可视化 + 手动删除）——0.18.0 起统一读助手核心账本（面板/QQ/桌宠同一份，从聊天自动产生）
  ipcMain.handle('companion:memory-list', () => {
    const id = character.get().id
    migrateLegacyMemory(id)
    const facts = (require('../assistant').memoryFacts(id) || []).slice(-120).reverse()
    return facts.map((f) => ({ seq: f.seq, cat: f.cat, text: f.text, date: f.date, importance: f.importance, source: f.source }))
  })
  ipcMain.handle('companion:memory-del', (_e, seq) => {
    try { return require('../assistant').memoryRemoveBySeq(character.get().id, seq) } catch { return false }
  })

  ipcMain.handle('companion:set-active', (_e, id) => {
    const nc = switchChar(id)
    return { char: nc, history: character.history(id) }
  })

  ipcMain.handle('companion:save-character', (_e, char) => {
    character.upsert(char)
    const nc = character.get(char.id)
    pet.refresh(nc)
    // 自设跟角色卡走：存的是当前角色时，立刻把该卡的用户资料同步给助手会话
    try { if (nc && character.get().id === nc.id) syncUserProfile() } catch { }
    return nc
  })
  ipcMain.handle('companion:new-character', (_e, name) => {
    const id = character.newId(name || 'char')
    const char = { ...JSON.parse(JSON.stringify(character.get())), id, name: name || '新角色', worldBook: [], createdAt: Date.now() }
    character.upsert(char)
    return char
  })
  ipcMain.handle('companion:del-character', (_e, id) => {
    const chars = character.list()
    if (chars.length <= 1) return false
    character.remove(id)
    pet.refresh(character.get())
    return true
  })

  ipcMain.handle('companion:import-asset', async (_e, charId, kind) => {
    const filters = kind === 'vrm'
      ? [{ name: '3D 模型', extensions: ['vrm', 'glb'] }]
      : kind === 'spine'
        ? [{ name: 'Spine', extensions: ['skel', 'json', 'atlas', 'png'] }]
        : [{ name: '图片', extensions: ['png', 'webp', 'jpg', 'gif'] }]
    // Spine 支持一次多选（atlas + skel/json + png），单选时自动在同目录补齐同名三件套
    const props = kind === 'spine' ? ['openFile', 'multiSelections'] : ['openFile']
    const r = await dialog.showOpenDialog(win, { filters, properties: props })
    if (r.canceled || !r.filePaths.length) return kind === 'spine' ? [] : ''
    if (kind !== 'spine') return character.importAsset(charId, r.filePaths[0])
    // 归一化：正斜杠 + 统一小写扩展名判断
    let picked = r.filePaths.map((p) => path.normalize(p))
    // 自动补齐：对每个选中的主名（stem），同目录补齐同名 atlas / skel / json / png。
    // 之前只在单选时补，选 atlas+skel 两个文件时 png 不会跟进来，
    // 资产目录缺贴图 → 加载一直 Couldn't load image → 小蓝星
    const stemOf = (p) => path.basename(p).replace(/\.(atlas|skel|json|png)$/i, '')
    const isSpineExt = (p) => /\.(atlas|skel|json|png)$/i.test(p)
    const stems = [...new Set(picked.filter(isSpineExt).map(stemOf))]
    for (const stem of stems) {
      const dir = path.dirname(picked.find((p) => isSpineExt(p) && stemOf(p) === stem))
      for (const ext of ['.atlas', '.skel', '.json', '.png']) {
        const cand = path.join(dir, stem + ext)
        if (!picked.some((p) => p.toLowerCase() === cand.toLowerCase()) && fs.existsSync(cand)) picked.push(cand)
      }
    }
    return picked.map((p) => character.importAsset(charId, p))
  })

  // 桌面角色窗口 IPC（当前角色 getter / 配置回写）
  pet.registerIpc(() => character.get(), patchCfg)
  pet.setWsDirGetter(() => curWsDir) // 0.75.8 缝③补线：家具休息回喂 mood 需要 ws 目录

  ipcMain.handle('companion:asset-url', (_e, p) => character.assetUrl(p))

  // 渲染层贴图兜底：自定义协议 fetch 偶发 Failed to fetch（Image 的 CORS 校验更严），
  // 这里直接主进程读本地文件转 dataURL 返回，彻底绕开协议链路
  ipcMain.handle('companion:asset-data', (_e, p) => {
    try {
      const abs = String(p || '').replace(/\\/g, '/')
      if (!/^[a-zA-Z]:\//.test(abs) || !fs.existsSync(abs)) return null
      const ext = (abs.match(/\.([a-z0-9]+)$/i) || [])[1] || ''
      const mime = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif' }[ext.toLowerCase()]
      if (!mime) return null
      return 'data:' + mime + ';base64,' + fs.readFileSync(abs).toString('base64')
    } catch (e) {
      log('[companion] asset-data 失败:', e && e.message)
      return null
    }
  })

  // 诊断：把渲染层 canvas 整帧存成 png，直接看画没画、画成什么样
  ipcMain.handle('companion:log-image', (_e, name, dataUrl) => {
    try {
      const b64 = String(dataUrl || '').replace(/^data:image\/\w+;base64,/, '')
      if (!b64) return null
      const dir = path.join(app.getPath('userData'), 'logs')
      fs.mkdirSync(dir, { recursive: true })
      const file = path.join(dir, String(name || 'frame').replace(/[^\w.-]/g, '_'))
      fs.writeFileSync(file, Buffer.from(b64, 'base64'))
      log('[companion] 画面已保存:', file)
      return file
    } catch (e) {
      log('[companion] log-image 失败:', e && e.message)
      return null
    }
  })

  ipcMain.handle('companion:send', (_e, text) => {
    const t = String(text || '').trim()
    if (!t) return false
    const c = cfg()
    if (!c.apiBaseUrl || !c.apiModel) {
      send('companion:error', { seq: Date.now(), message: '还没有配置 AI 服务：打开设置 → AI，填入 API 地址与模型（本地模型填 http://127.0.0.1:11434/v1 这类端点即可）' })
      return false
    }
    handleMessage(character.get(), t)
    return true
  })
  ipcMain.handle('companion:stop', () => { if (genAbort) genAbort.abort(); cancelSpeech('user-stop'); return true })
  // 0.62.4 P0-2：他在输入框打字 ≥6 秒还没发（renderer 判定）→ 概率做听者反应
  ipcMain.handle('companion:composing', () => { try { return onComposeBackchannel() } catch { return false } })

  // 0.22.0 补丁⑧ 学习模式
  ipcMain.handle('study:start', () => studyStart())
  ipcMain.handle('study:stop', () => studyStop())
  ipcMain.handle('study:status', () => studyStatus())
  ipcMain.handle('companion:clear-history', (_e, id) => { character.saveHistory(id || character.get().id, []); return true })

  // 0.46.55 听觉：渲染层问「听觉开没开、用什么耳朵」。
  // hearSource: auto=先麦（听房间）失败再回环（听电脑自己）／mic=只听麦／sys=只听回环（戴耳机放歌场景）
  ipcMain.handle('companion:hear-state', () => {
    const on = cfg().hearOn !== false
    hear.configure({ on })
    const hs = String(cfg().hearSource || 'auto')
    return { on, source: hs === 'sys' || hs === 'mic' ? hs : 'auto' }
  })

  // 0.46.54 听觉：渲染层每秒一条声音特征摘要（不录音不转写，只有几十字节数字）。
  // hearOn 关着时收但不入库（渲染层侧的麦本来也由用户开关）。
  let hearLastLogAt = 0
  ipcMain.on('overlay:hear-sample', (_e, f) => {
    try {
      const on = cfg().hearOn !== false
      hear.configure({ on })
      if (!on) return
      if (hear.ingest(f) && !hearFirstLogged) {
        hearFirstLogged = true
        log('[hear] 首条听觉样本进来了（耳朵已工作，特征=响度/频段/起伏）')
      }
      // 0.46.55 每分钟一条听感留痕：真机迭代「像什么」映射表就靠它（同类坑#8：反馈节奏慢，主动盯）
      const nowT = Date.now()
      if (nowT - hearLastLogAt > 60 * 1000) {
        hearLastLogAt = nowT
        const d = hear.describe()
        if (d.ok) log('[hear] 此刻听感：' + d.text)
      }
    } catch (err) {
      log('[hear] 样本处理失败：' + (err && err.message))
    }
  })

  ipcMain.handle('companion:transcribe', async (_e, base64, mime, pcmB64, via) => {
    const t0 = Date.now()
    if (asrQueue.length >= ASR_QUEUE_MAX) {
      log('[asr] 队列已满（' + asrQueue.length + ' 句在等），丢弃最新一段')
      return { ok: false, message: '还在识别前面的话，等我说完再讲' }
    }
    const queued = asrQueue.length + (asrBusy ? 1 : 0)
    const r = await transcribeQueued(base64, mime, pcmB64, via)
    const ms = Date.now() - t0
    // 说话识别失败以前只弹气泡不落日志，用户报「识别失败」时无从查起 → 成败都记一行
    try {
      if (r && r.ok) {
        const txt = String(r.text || '')
        log('[asr] 成功 ' + ms + 'ms' + (queued ? '（等了 ' + queued + ' 句）' : '') + (r.via ? ' via=' + r.via : '') +
          (r.lang ? ' lang=' + r.lang : '') + (r.audioSec ? ' 音频' + Math.round(r.audioSec) + 's' : '') +
          ' ' + txt.length + ' 字' + (txt ? '：' + txt.slice(0, 50) : '（空文本，可能太轻/太短）'))
      } else {
        log('[asr] 失败 ' + ms + 'ms：' + ((r && r.message) || '未知原因'))
      }
    } catch { }
    return r
  })

  /* ---------------- 备份：设置（含 API Key）+ 角色卡 + 历史 + 记忆，全部本地文件 ---------------- */

  /** 读 userData/companion 下的 JSON（与 character.js 的落盘格式一致） */
  function readCompanionJson (rel, fallback) {
    try { return JSON.parse(fs.readFileSync(path.join(app.getPath('userData'), 'companion', rel), 'utf8')) } catch { return fallback }
  }
  function writeCompanionJson (rel, data) {
    const file = path.join(app.getPath('userData'), 'companion', rel)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, JSON.stringify(data, null, 1), 'utf8')
  }

  ipcMain.handle('companion:export-backup', async () => {
    try {
      const r = await dialog.showSaveDialog(win, {
        title: '导出 AuraDesk 全部设置（含 API Key，请妥善保管）',
        defaultPath: 'AuraDesk-backup-' + new Date().toISOString().slice(0, 10) + '.json',
        filters: [{ name: 'AuraDesk 备份', extensions: ['json'] }]
      })
      if (r.canceled || !r.filePath) return { ok: false, message: '' }
      const characters = readCompanionJson('characters.json', [])
      const backup = {
        app: 'AuraDesk', kind: 'full-backup', exportedAt: new Date().toISOString(),
        config: store.get(),
        characters,
        histories: {}, memories: {}
      }
      for (const ch of characters) {
        backup.histories[ch.id] = readCompanionJson(ch.id + '/history.json', [])
        backup.memories[ch.id] = readCompanionJson(ch.id + '/memory.json', {})
      }
      fs.writeFileSync(r.filePath, JSON.stringify(backup, null, 1), 'utf8')
      log('[companion] 备份已导出:', r.filePath)
      return { ok: true, path: r.filePath }
    } catch (err) {
      return { ok: false, message: err.message }
    }
  })

  ipcMain.handle('companion:import-backup', async () => {
    try {
      const r = await dialog.showOpenDialog(win, {
        title: '从备份文件导入（覆盖当前全部设置与角色数据）',
        filters: [{ name: 'AuraDesk 备份', extensions: ['json'] }],
        properties: ['openFile']
      })
      if (r.canceled || !r.filePaths.length) return { ok: false, message: '' }
      const backup = JSON.parse(fs.readFileSync(r.filePaths[0], 'utf8'))
      if (backup.app !== 'AuraDesk' || backup.kind !== 'full-backup') {
        return { ok: false, message: '不是有效的 AuraDesk 备份文件' }
      }
      // 1) 应用配置整体替换（hydrate 合并默认值 + 版本迁移），立即落盘
      if (backup.config) store.replace(backup.config)
      // 2) 角色卡 / 历史 / 记忆
      if (Array.isArray(backup.characters)) {
        writeCompanionJson('characters.json', backup.characters)
        for (const ch of backup.characters) {
          if (backup.histories && backup.histories[ch.id]) writeCompanionJson(ch.id + '/history.json', backup.histories[ch.id])
          if (backup.memories && backup.memories[ch.id]) writeCompanionJson(ch.id + '/memory.json', backup.memories[ch.id])
        }
      }
      log('[companion] 备份已导入:', r.filePaths[0])
      // 3) 重启应用让桌面层/伴侣全部按新配置初始化（最干净）
      setTimeout(() => { app.relaunch(); app.exit(0) }, 1500)
      return { ok: true }
    } catch (err) {
      return { ok: false, message: err.message }
    }
  })

  // Fish Audio 我的声音库（设置页下拉选择音色，不用再手抠 reference_id）
  ipcMain.handle('companion:fish-voices', async () => {
    const c = cfg()
    try {
      return { ok: true, voices: await tts.listFishVoices(c.fishApiKey || c.ttsApiKey || c.apiKey) }
    } catch (err) {
      return { ok: false, message: err.message }
    }
  })

  ipcMain.handle('companion:win', (_e, action) => {
    if (!win || win.isDestroyed()) return
    if (action === 'min') win.minimize()
    else if (action === 'close') win.close()
    else if (action === 'pin') {
      const on = !win.isAlwaysOnTop()
      win.setAlwaysOnTop(on, 'screen-saver')
      return on
    }
    return true
  })
  registerSpeechIpc()
}

// Reuse the normal speech handlers without booting sensors or autonomous life.
function registerSpeechIpc () {
  // 触摸反应语音：短语合成（200 字内）
  ipcMain.handle('companion:tts', async (e, text, requestId) => speakWithCurrentConfig(text, captureSpeechOwner(e, requestId)))
  // AI 回复朗读：整段合成（v0.5.0 起助手核心回复也要发声）
  ipcMain.handle('companion:speak', async (e, text, requestId) => speakWithCurrentConfig(text, captureSpeechOwner(e, requestId)))
  // 0.52.2 分句批量合成（边说边演流水线的合成侧）
  ipcMain.handle('companion:speakBatch', async (e, segments, requestId) => speakBatchStart(segments, captureSpeechOwner(e, requestId)))
  registerSpeechSessionIpc(ipcMain)
  // Prepared audio does not call a synthesis IPC. Its authenticated existing
  // speech-requested receipt must still bind the actual playing window/token.
  ipcMain.on('pet:delivery', (e, payload) => capturePreparedSpeechOwner(e,payload))
  ipcMain.on('companion:tts-timing', (_e, payload) => {
    try {
      const p = payload || {}
      const id = String(p.requestId || '')
      if (!id) return
      const ttsTiming = require('./ttsTiming')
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

/** 用当前 TTS 配置合成一段语音：{ok,url,speed,lang} 或 {ok:false,fallback:true} */
// 0.46.48 朗读代次：新朗读请求把旧的作废——被顶掉的合成不再继续跑
//（Fish 11s、IndexTTS CPU 兜底几分钟），合成完也不下发播放（用户 22:47：
// 聊天都到后面了还在读前面的话；被中断的就不该读）
let speakRunSeq = 0
let speakAbortCtl = null
let speakOwner = null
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
  const bridge=require('../petBridge')
  if(!bridge.trustedDeliverySender(String(event.sender?.getURL?.()||''))||!bridge.deliveryAck(payload)||!bridge.bindPreparedSpeechRequest(payload))return false
  speakOwner=captureSpeechOwner(event,payload.requestId)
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
  if (typeof narrationPreparation !== 'undefined') narrationPreparation?.invalidate(reason)
  const cancellingReqId = speakOwner && speakOwner.requestId ? String(speakOwner.requestId) : ''
  speakRunSeq++
  try { speakAbortCtl?.abort() } catch { }
  speakAbortCtl = null
  speakOwner = null
  if (cancellingReqId) {
    try { require('./ttsTiming').cancel(cancellingReqId, reason) } catch { }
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
  return generation === speakRunSeq && !signal.aborted && roleId === curRoleId() && workspace === curWsDir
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

/** 单段合成核心（0.52.2 从 speakWithCurrentConfig 抽出）：API 链 → SoVITS → IndexTTS 回退链。
 *  signal=取消信号；isCurrent()=这轮朗读还有效吗（被新朗读顶掉就不再回退不再发）。
 *  返回 {ok,url,...} 或 {ok:false,...}（调用方决定 fallback 规则）。 */
/** 0.53.4 GPU 槽收敛：云端 TTS（Fish/OpenAI 口）不进槽——它不占本机 GPU，进槽只会白等
 *  （真机 21:23 实锤：挂机活动本地 27b 占槽几分钟，云端 Fish 每段硬等 90s 防饿死放行才开口）。
 *  只有本地兜底链（SoVITS/IndexTTS）才进槽与 Ollama/ASR 互斥。 */
async function synthesizeOne (spoken, c, ac, isCurrent, roleId, correlationId = '') {
  return _synthesizeOne(spoken, c, ac, isCurrent, roleId, correlationId)
}
function ttsSlotRun (fn, signal) {
  return require('./inferBus').singleton.run('tts', fn, { maxWaitMs: 90 * 1000, signal })
}
/** 0.66.0 回退链第一级：云端 TTS（Fish 等）挂掉 → 本地 GPT-SoVITS api_v2（9880）兜底。
 * 0.64 拍板「写死」：默认启用（ttsGsvFallback===false 可关），权重轮次由 9880 侧
 * tts_infer.yaml custom 决定（0.66.1 起固定 e6，镔听检「16 个都一样」轮次收敛定案）。
 * 0.66.1 活力配方定案（镔听检 genki3>genki1>genki2「相当接近，听不出区别」）：
 * 参考音= Fish 高温度 0.90+[充满感情] 合成的活力干声 genki3_ref（E:/ryza-tts/dereverb/），
 * 四声/情感/语速全跟参考音——平叙参考音（903_dry）会拉低活力。 */
function gsvFallbackOf (c) {
  if (!c || c.ttsGsvFallback === false) return null
  if ((c.ttsProvider || 'openai') === 'gptsovits') return null
  // 0.66.3 语言护栏：textLang 跟她的回复语言走（replyLang），绝不读 ttsTextLang——
  // 那是主链历史字段（镔配置里显式存 'zh'），曾把日语回复按中文送进 9880，
  // 中文前端剥光假名、汉字按拼音读 → 「像中文又不像中文」的胡乱音节（11-14 22:38 实锤）。
  const textLang = c.gsvTextLang || (c.replyLang === 'ja' ? 'ja' : 'zh')
  return {
    baseUrl: c.gsvBaseUrl || 'http://127.0.0.1:9880',
    refAudio: c.gsvRefAudio || 'E:/ryza-tts/dereverb/genki3_ref.wav',
    promptText: c.gsvRefText || 'よーし、冒険の準備はばっちり、行こう、新しい遺跡へ',
    textLang,
    // 参考音 genki3 是日语干声：prompt_lang 恒 ja（音色/四声杠杆），与合成文本语言无关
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
  /* 0.72.7 台词语种守卫（主人 11-15 20:19「tts 是日语就可以了」、20:27「角色主动说话
   * 时有时候会是中文」）：提示词层（主聊天 lang 块 / 自语 monologueLangBlock）都是概率性的，
   * 自语/汇报/模板句偶发整句中文漏进 TTS。桌面所有开口（气泡、自语、触摸语音、看屏陪伴、
   * 汇报、欢迎回来……）最后都汇到 synthesizeOne 这一口——合成前按 replyLang 粗判语种，
   * 明显不符就用同一个模型重写成目标语言再合成（复用字幕翻译链 translateLine；
   * 重写失败按原文合成，不拦开口）。langMismatch 纯函数先判，语种正常时零开销。 */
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
      // 音色跟角色卡走（当前卡优先，全局 ttsVoice 只兜底）——0.18.0 修正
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
    // 0.46.48 被新朗读顶掉的请求：不再走本地兜底（回退链只服务最新一轮）
    if (!isCurrent() || ac.signal.aborted) return { ok: false, stale: true, lang: c.replyLang || 'zh' }
    if (localRoute || c.ttsLocalPreferred === true || ['TTS_BACKEND_STOP_UNCONFIRMED', 'TTS_ENDPOINT_STATE_UNAVAILABLE'].includes(err?.code)) {
      log('[tts] 本地 GPT-SoVITS 优先路径失败，保持当前音色不再切换：' + ((err && err.message) || err))
      return { ok: false, fallback: false, message: '本地语音合成失败：' + ((err && err.message) || err), lang: c.replyLang || 'zh' }
    }
    // 0.22.0 本地回退链（主人 2026-10-26 定案）：Fish 失败/超时 → SoVITS（快，5~20s）
    //   → IndexTTS（慢兜底，30~100s）→ 系统语音。前两级都是角色参考音色。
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
    /* 0.46.56 系统语音兜底收敛（11-06 投诉「自定义 TTS 正常用着，系统自带的 TTS
       还是会自动说话」）：选了 API 语音（ttsMode=api）但整条链失败/超时 → 保持
       安静，不再突然冒出 Windows 系统嗓（而且本地兜底超时最长 180s+240s，
       系统语音会在气泡都消失了七分钟后才冒出来念一句，非常吓人）。
       fallback=true 只留给「用户主动选系统语音」的模式（ttsMode!=='api'）。 */
    if (c.ttsMode === 'api') {
      log('[tts] 全链失败，按 0.46.56 规则保持安静（不落系统语音）：' + err.message)
      return { ok: false, fallback: false, message: '语音合成失败：' + err.message, lang: c.replyLang || 'zh' }
    }
    return { ok: false, fallback: true, message: err.message, lang: c.replyLang || 'zh' }
  }
}

async function speakWithCurrentConfig (text, owner = null) {
  if (typeof narrationPreparation !== 'undefined') narrationPreparation?.invalidate('new-speech-request')
  const roleId=curRoleId()
  const workspace=curWsDir
  const my = ++speakRunSeq
  try { if (speakAbortCtl) speakAbortCtl.abort() } catch { }
  const ac = new AbortController()
  speakAbortCtl = ac
  speakOwner = owner
  // 本地兜底的排队/正在跑的任务一并作废（IndexTTS 一跑几分钟不取消=白烧 CPU）
  try { require('./ttsLocal').cancelPending('朗读已被新的打断') } catch { }
  const c = cfg()
  // 2.5 繁→简：开关打开就把台词转成简体再合成（繁体 TTS 声线少、还常读错字）
  // spokenOnly 先剥【动作】括段（主人 2026-10-31：说话没必要连动作也念出来）；
  // tts.speak 入口还会再剥一次——这里先剥是为了让 SoVITS/IndexTTS 本地回退也吃到干净文本
  let spoken = spokenOnly(String(text || ''))
  if (c.openccOn) {
    try {
      // 懒加载：没开开关就完全不碰这个包
      const OpenCC = require('opencc-js')
      const t2s = OpenCC.Converter({ from: 't', to: 'cn' })
      spoken = t2s(spoken)
    } catch (e) { log('[opencc] 转换失败，按原文朗读: ' + e.message) }
  }
  // lang 随语音结果带回：overlay 触摸反应的短语/系统兜底语种跟回复语言设置走。
  // voiceName 一并带回：browser 兜底朗读用（卡上的朗读音色优先，全局 sysVoiceName 兜底）——
  // 旧实现 overlay 只按语言挑第一个 Windows 语音，配置的音色名完全没被用上
  if (c.ttsMode !== 'api') {
    const cur = character.get() || null
    const voiceName = (cur && cur.voice && cur.voice.sysVoiceName) || c.sysVoiceName || ''
    return { ok: false, fallback: true, message: '语音合成未启用（当前为系统语音/关闭）', lang: c.replyLang || 'zh', voiceName }
  }
  const correlationId = (owner && owner.requestId) ? String(owner.requestId) : ('speak-' + my)
  const ttsTiming = require('./ttsTiming')
  ttsTiming.start(correlationId, {
    roleId,
    charLength: spoken.length,
    provider: c.ttsLocalPreferred ? 'gptsovits' : (c.ttsProvider || 'openai')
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

function sysVoiceName () {
  const cur = character.get() || null
  return (cur && cur.voice && cur.voice.sysVoiceName) || cfg().sysVoiceName || ''
}

/* ---------------- 0.52.2 分句并发合成（AIRI 流式语音管线思想） ----------------
 * 整段合成的痛点：长回复要等全部念稿合成完才开口（她最像「程序」的一刻）。
 * speakBatch 把回复拆好的句段并发 2 路合成——段 0 一好就发事件开播，她念段 0 时
 * 段 1 在路上。事件 companion:speakSeg {id,i,url|err} 逐段推给宿主屏；
 * 代次/取消与 speakWithCurrentConfig 共用 speakRunSeq/speakAbortCtl：
 * 新一轮朗读（整段或批量）来了，旧批量剩下的段全部作废。 */
let speakBatchSeq = 0

async function speakBatchStart (segments, owner = null, sessionId = null, options = {}) {
  const dynamic = options?.dynamic === true
  speechSessions?.cancelOthers(sessionId, 'superseded-by-new-batch')
  if (typeof narrationPreparation !== 'undefined') narrationPreparation?.invalidate('new-speech-batch')
  const roleId=curRoleId()
  const workspace=curWsDir
  const my = ++speakRunSeq
  try { if (speakAbortCtl) speakAbortCtl.abort() } catch { }
  const ac = new AbortController()
  speakAbortCtl = ac
  speakOwner = owner
  try { require('./ttsLocal').cancelPending('朗读已被新的打断') } catch { }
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
        try { require('./ttsLocal').cancelPending(reason || 'speech-session-cancelled') } catch {}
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
  return { roleId: curRoleId(), workspace: curWsDir, configFingerprint: fingerprint }
}

const speechSessions = require('./speechSession').createController({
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

function stop () {
  try { dreamRunScope.invalidate() } catch { }
  cancelSpeech('companion-stopped')
  try { if (blankInst) blankInst.stop() } catch { }
  if(localTalkTask)localTalkTask.cancel('cancelled')
  talkResources.stop()
  if (desktopAwarenessInst) desktopAwarenessInst.stop()
  if (genAbort) genAbort.abort()
  try { inner.stopDaily() } catch { }
  try { if (chatterInst) chatterInst.stop() } catch { }
  try { stopCuriosity() } catch { }
  try { stopNudge() } catch { }
  try { stopStudyAuto() } catch { }
  try { stopAutonomy() } catch { }
  try { stopStudyTimer() } catch { }
  try { stopDreamTimer() } catch { }
  try { stopFaceHint() } catch { }
  try { remote.stop() } catch { }
  // 0.24.0 画像采样定时器也要收（不然退出后 interval 还挂着）
  try { require('../profile').stopSampling() } catch { }
  // 常驻转写进程要显式收掉，否则应用关了 python 还在后台占 200~300MB
  try { require('../bili/asr-service').shutdown() } catch { }
  if (win && !win.isDestroyed()) win.destroy()
  win = null
}

/** 开机按配置拉起桌面角色（默认开） */
function bootPet () {
  const g = store.get()
  pet.refresh(character.get())
  // 自我层（0.20.0）：绑当前角色的工作区 + 起日记调度（补昨天 + 每 5 分钟看一次该不该写）
  try { syncInner(character.get()); inner.startDaily() } catch (err) { log('[inner] 启动失败: ' + (err && err.message)) }
  // 做梦调度：开机补偿（隔天没做）+ 闲置触发 + 睡前触发，60s 一看
  dreamBootAt = Date.now()
  try { startDreamTimer() } catch (err) { log('[dream] 启动失败: ' + (err && err.message)) }
  // 废话通道：不期待回应的自言自语（每天最多 5 次，只在清醒时段，出气泡不出声）
  try { getChatter().start() } catch (err) { log('[chatter] 启动失败: ' + (err && err.message)) }
  /* 0.56.1 说话方式层启动自检。
     注入处是 try/catch 兜底的——文件没打进 asar、相对路径写错一层、变量作用域不对，
     全都会变成「静默不注入」：她照样说话，只是又长回去了，而日志里一个字都看不到。
     0.56.0 第一版就是这么错的（'../shared' 指向不存在的 src/main/shared）。
     这一行让「没装上」变成启动日志里看得见的事实。 */
  try {
    const sp = require('../../shared/speech')
    // 0.56.4：这一段管的是「什么时候说多少」，不是字数。自检只报它装没装、多少字。
    log('[speech] 说话方式层已装载 ' + sp.buildSection({ lang: '' }).length + ' 字（说多说少跟内容走；出口只有 300 字跑飞兜底）')
  } catch (err) { log('[speech] 说话方式层装载失败（她会退回长回复）: ' + (err && err.message)) }
  // 0.42.0：共处时长（陪伴感的底料，60s 摸一次空闲时间，不截图不花钱）
  try { startTogether() } catch (err) { log('[together] 启动失败: ' + (err && err.message)) }
  try { startNudge() } catch (err) { log('[nudge] 启动失败: ' + (err && err.message)) }
  // 0.45.93 排好的主动 QQ 消息（她答应「几点发」的那条）——20 秒一查，重启接着兑现
  try { migrateRetiredPlans() } catch { }   // 0.47.1 旧排期计划清账
  // 0.45.12 自动学习模式：她发现他在学，就自己安静地陪（不是开关，是她的自觉）
  try { startStudyAuto() } catch (err) { log('[study] 自动模式启动失败: ' + (err && err.message)) }
  try { startAutonomy() } catch (err) { log('[autonomy] 启动失败: ' + (err && err.message)) }
  // 0.51.0 她的小屏幕：stage 默认开（stageOn !== false），窗口与调度一起起
  try {
    startStage()
    if (cfg().stageOn !== false) stage.start()
  } catch (err) { log('[stage] 启动失败: ' + (err && err.message)) }
  // FEATURE_054 ③ 留白回合：away 态本地免审查自由行动（根命题导读 §1.0.1）
  try { startBlankRound() } catch (err) { log('[blank] 启动失败: ' + (err && err.message)) }
  // 0.54.2 游戏期推理闸：主人在玩全屏游戏时心跳不驻留、本地模型不冷加载（防启动抢显存卡死）
  try { startGameGate() } catch (err) { log('[inferBus] 游戏探针启动失败: ' + (err && err.message)) }
  try { getDesktopAwareness().start() } catch (err) { log('[desktop-awareness] 启动失败: ' + (err && err.message)) }
  // 她自己待着（0.37.0）：没人跟她说话时，她自己找点事做并记下来
  try { startCuriosity() } catch (err) { log('[curiosity] 启动失败: ' + (err && err.message)) }
  // 0.52.0 情绪→表情底色广播（60s 一看，变化才发）
  try { startFaceHint() } catch (err) { log('[faceHint] 启动失败: ' + (err && err.message)) }
  // 0.62.0 镜子：她真的看见自己——只在需要时看（pet_look_self 工具，她自己决定时机；
  // 镔 23:36 定案「不用每时每刻的」，定时器拆除，这里只注入依赖）
  try { selfLook.setDeps({ getFrame: () => (overlayFrameFn ? overlayFrameFn() : ''), getWsDir: () => curWsDir, log }) } catch { }
  if (!g.global.companion || g.global.companion.petOn !== false) pet.show()
  // 上一次退出时是暂停状态 → 继续暂停（用户右键恢复）
  try { pet.setPaused(!!(g.global.companion && g.global.companion.petPaused)) } catch { }
  // 闹钟：起进程即排定时器，开机 4 秒后补一次错过检查（15 分钟内补发）
  try { getAlarms().start() } catch (err) { log('[alarms] 启动失败: ' + (err && err.message)) }
  // 0.76.0 缝②「惦记」：离开被注意到、回来有反应、分离挂账 mood（全本地零 token）
  try { startMissing() } catch (err) { log('[missing] 启动失败: ' + (err && err.message)) }
  try { startEvoCheck() } catch (err) { log('[evo] 效果检查启动失败: ' + (err && err.message)) }
  // 0.24.0 随身服务：开着就随应用一起起（手机随时能连）
  try { syncRemote() } catch (err) { log('[remote] 开机启动失败: ' + (err && err.message)) }
  // 本地识别预热：界面起来 12 秒后悄悄把 whisper 模型加载好（常驻进程），
  // 用户第一次按麦克风就不用等 4~6 秒冷启动。失败无所谓，真识别时会重试。
  try {
    const c = cfg()
    if (c.asrProvider === 'local') {
      const t = setTimeout(() => {
        try {
          const home = path.join(app.getPath('userData'), 'bili-duty')
          require('../bili/asr-service').warmup(home, c.asrLocalModel || 'small')
          log('[asr] 预热常驻转写进程（' + (c.asrLocalModel || 'small') + '）')
        } catch (err) { log('[asr] 预热失败: ' + (err && err.message)) }
      }, 12000)
      if (t && t.unref) t.unref()
    }
  } catch { }
}

app.on('before-quit', () => stop())

let fullscreenSyncFn = null // main 注入：syncOverlaysFullscreen——全屏让位开关变化时重排整层
/** 0.22.0：全屏让位开关变化时让 main 重排 overlay 整层（收起/放回同步生效） */
function setFullscreenSync (fn) { fullscreenSyncFn = typeof fn === 'function' ? fn : null }

/* ---------------- 0.24.0 出门方案第 1 期 · 随身服务（手机网页终端） ---------------- */

let obsPortFn = () => 0 // main 注入：obs.status() 读取器（她的形象流端口）
function setObsPortGetter (fn) { obsPortFn = typeof fn === 'function' ? fn : () => 0 }

/** 按配置启停随身服务（boot / 设置开关 / 端口改动都会走到） */
/* ---------------- 0.24.0 电脑画像：采样开关与采集调度 ---------------- */

/**
 * 画像开关变了就跟着变：
 *   开 → 启动「应用使用时长」采样 + 没有档案就后台采一次（不阻塞设置页）
 *   关 → 停采样（已采到的档案留着，重新打开还是原来的）
 */
/**
 * 每天重采一次（了解一个人不能只靠开箱那一次快照）。
 * 用档案文件时间判断而不是内存时间：重启后 fileAt 还在，不会每开一次就重采。
 */
let dailyProfileTimer = null
function ensureDailyProfile () {
  if (dailyProfileTimer) return
  dailyProfileTimer = setInterval(() => {
    try {
      const c = cfg()
      if (c.pcProfileOn !== true) return
      const wsDir = curWsDir || ''
      if (!wsDir) return
      const prof = require('../profile')
      const st = prof.status({ wsDir })
      if (st.running) return
      const at = st.fileAt || st.lastAt || 0
      if (Date.now() - at < 20 * 3600 * 1000) return
      const days = Math.max(1, Math.min(90, Number(c.pcProfileDays) || 14))
      log('[profile] 每日重采（上一次 ' + (at ? new Date(at).toLocaleString('zh-CN') : '从未') + '）')
      prof.runCollect({ wsDir, days, log }).catch((e) => log('[profile] 每日重采失败: ' + (e && e.message)))
    } catch { }
  }, 3600 * 1000)
  if (typeof dailyProfileTimer.unref === 'function') dailyProfileTimer.unref()
}

function syncProfile ({ forceCollect = false } = {}) {
  const c = cfg()
  let prof = null
  try { prof = require('../profile') } catch { return }
  const wsDir = curWsDir || ''
  if (c.pcProfileOn !== true) {
    try { prof.stopSampling() } catch { }
    return
  }
  ensureDailyProfile()
  if (!wsDir) {
    log('[profile] 还没有工作区（角色没加载完？），稍后再采')
    return
  }
  try { prof.startSampling({ wsDir, log, keys: c.keyLogOn === true }) } catch (e) { log('[profile] 采样启动失败: ' + e.message) }
  let has = false
  try { has = prof.status({ wsDir }).hasProfile } catch { }
  if (forceCollect || !has) {
    const days = Math.max(1, Math.min(90, Number(c.pcProfileDays) || 14))
    log('[profile] 开始采集（days=' + days + (forceCollect ? '，手动' : '，首次') + '）')
    prof.runCollect({ wsDir, days, log }).catch((e) => log('[profile] 采集失败: ' + (e && e.message)))
  }
}

function syncRemote () {
  const c = cfg()
  // 0.59.0 默认开：主人要「局域网内手机自动同步」——有口令鉴权、只绑回环+内网地址，
  // 显式 remoteOn=false 才关（原来是默认关，等于功能装了没人用）
  const want = c.remoteOn !== false
  const st = remote.status()
  let running = st.running
  try {
    // 端口改了要重启（wantedPort 记录启动时的期望端口；实际端口可能因占用顺延，不能拿它比）
    if (want && running && st.wantedPort && st.wantedPort !== (Number(c.remotePort) || 8720)) {
      remote.stop()
      running = false
      log('[remote] 端口变更，重启随身服务')
    }
    if (want && !running) {
      remote.start({
        cfgGet: () => cfg(),
        cfgSet: (p) => patchCfg(p),
        // 0.75.8 渲染层 JS 改动后免重启热重载 overlay（GPU 看门狗同款语义）
        reloadOverlays: () => {
          try {
            const { BrowserWindow } = require('electron')
            for (const w of BrowserWindow.getAllWindows()) {
              if (!w.isDestroyed() && w.isVisible()) w.webContents.reload()
            }
          } catch (e) { log('[remote] reloadOverlays 失败: ' + (e && e.message)) }
        },
        // 0.75.9 开发直调（零 token）：行为点播 + 全局坐标快照 + overlay 截屏。
        // 坐姿/家具校准不再走对话管线（烧 token 还污染记忆）——本地 curl 直调 + 截屏实测。
        devAct: (kind, q) => {
          const pet = require('./pet')
          if (kind === 'sofa' || kind === 'bed') return pet.furnitureCommand(kind)
          if (kind === 'sit') return pet.sitOnCommand()
          if (kind === 'stand') return pet.standOnCommand()
          if (kind === 'nap') return pet.napOnCommand()
          if (kind === 'nudge') return pet.setSitNudge(q && q.get('for'), q && q.get('dx'), q && q.get('dy'))
          /* 0.76.0 动作词点播（零 token 校准）：word=低头看 / grp_fg_108 / action:... 直通
           * pet_act（manual:true 豁免动作闸），配合 /api/dev/shot 截屏验证可见性 */
          if (kind === 'act') {
            const w = String((q && q.get('word')) || '').trim()
            if (!w) return { ok: false, error: '缺 word（如 word=低头看）' }
            try { require('../petBridge').invoke('pet_act', { actions: [w], manual: true }).catch(() => { }) } catch { }
            return { ok: true, queued: w }
          }
          /* 0.76.0 缝② dev 直调：missing=惦记层状态；missing-back&min=90=模拟分离 90min 回来
           * （真机等 15min idle 不现实——直调走完整 onBack 链：台词+mood+动作，零 token） */
          if (kind === 'missing') {
            if (!missingInst) return { ok: false, error: '惦记层未启动' }
            return { ok: true, status: missingInst.status() }
          }
          if (kind === 'missing-back') {
            if (!missingInst) return { ok: false, error: '惦记层未启动' }
            // min 单位=分钟（×60e3 转毫秒；首测裸传被当毫秒钳到 3min 档——21:43 实锤）
            const sim = missingInst.simulateBack((Number(q && q.get('min')) || 30) * 60e3)
            return { ok: true, sim }
          }
          return { ok: false, error: 'unknown kind: ' + kind }
        },
        devShot: async () => {
          const pet = require('./pet')
          const lay = pet.furnitureLayout()
          if (!lay.displayId) return { ok: false, error: '家具布局为空（被关或 3D 降级）' }
          const { BrowserWindow } = require('electron')
          const b = lay.displayBounds
          const win = BrowserWindow.getAllWindows().find((w) => {
            if (w.isDestroyed()) return false
            const g = w.getBounds()
            return Math.abs(g.x - b.x) < 8 && Math.abs(g.y - b.y) < 8 &&
              Math.abs(g.width - b.width) < 8 && Math.abs(g.height - b.height) < 8
          })
          if (!win) return { ok: false, error: '没找到家具屏的 overlay 窗口（bounds=' + JSON.stringify(b) + '）' }
          const img = await win.webContents.capturePage()
          if (!img || img.isEmpty()) return { ok: false, error: 'capturePage 空帧（窗口隐藏/GPU 合成挂起）' }
          const sz = img.getSize()
          const diagnostic = await win.webContents.executeJavaScript('window.__ryzaDiag ? window.__ryzaDiag() : null').catch(() => null)
          return {
            ok: true, b64: img.toPNG().toString('base64'), w: sz.width, h: sz.height,
            bounds: b, items: lay.items, pos: pet.getPos(), nudge: pet.getSitNudge(), diagnostic
          }
        },
        devSnap: () => {
          const pet = require('./pet')
          const c = cfg()
          // 屏幕缩放系数：截屏是物理像素、布局坐标是 DIP，校准换算要用
          let scale = null
          try {
            const { screen } = require('electron')
            const lay = pet.furnitureLayout()
            const d = screen.getAllDisplays().find((x) => x.id === lay.displayId)
            if (d) scale = d.scaleFactor
          } catch { }
          return {
            pos: pet.getPos(),
            activity: pet.describeActivity(),
            layout: pet.furnitureLayout(),
            petScale: Number(c.petScale) || 1,
            scaleFactor: scale,
            sitNudge: pet.getSitNudge(),
            missing: missingInst ? missingInst.status() : null,
            presence: readPresenceSignal()
          }
        },
        // 手机上的对话走同一条聊天管线：记忆/自我层/风格/触摸全共享，桌面端实时可见
        send: (text, images) => require('../assistant').send(text, images, {channel:'remote'}),
        transcribe: (b64, mime) => transcribe(b64, mime),
        ttsSpeak: (text) => speakWithCurrentConfig(text),
        // 手机点摸：①广播给桌面层 → 角色当场播 motion_touch 反应动作+反应语（手机流里可见）
        //          ②并入触摸管线（情绪账本 + 2.5s 合并注入），桌面手机同一份账本
        touch: (part) => {
          try { require('../pet').remoteTouchTap(part) } catch { }
          try { require('../assistant').noteTouch(part) } catch { }
        },
        /* 0.24.0 第 3 期：手机本地攒的东西（健康/随手记/心情）点同步时才上来。
           这里只做落盘，绝不自动触发聊天——主人明确要「我来决定要不要同步」。 */
        sync: (items) => {
          const out = { ok: true, accepted: 0, skipped: 0, details: [] }
          const ws = curWsDir || ''
          const h = require('../health')
          for (const it of (items || [])) {
            const type = String((it && it.type) || '')
            const data = (it && it.data) || {}
            try {
              if (type === 'health') {
                const r = h.record(Object.assign({}, data, { source: 'mobile' }))
                if (r.ok) { out.accepted += 1; out.details.push({ type, ok: true, date: r.entry.date }) } else { out.skipped += 1; out.details.push({ type, ok: false, error: r.error }) }
              } else if (type === 'note' || type === 'mood') {
                const text = String(data.text || data.note || '').slice(0, 2000)
                if (!text) { out.skipped += 1; continue }
                let wrote = false
                try {
                  wrote = require('./self').appendEvent(ws, {
                    kind: type === 'mood' ? 'mood-mobile' : 'note-mobile',
                    text,
                    at: Number(it.at) || Date.now(),
                    meta: { from: 'mobile', mood: data.mood }
                  })
                } catch { }
                if (wrote) out.accepted += 1
                else out.skipped += 1
                out.details.push({ type, ok: wrote })
              } else {
                out.skipped += 1
                out.details.push({ type, ok: false, error: '未知类型' })
              }
            } catch (e) {
              out.skipped += 1
              out.details.push({ type, ok: false, error: e.message })
            }
          }
          if (out.accepted && ws) {
            try { h.writeSummary(ws, { days: 14 }) } catch { }
          }
          log('[sync] 手机同步：收到 ' + (items || []).length + '，接受 ' + out.accepted + '，跳过 ' + out.skipped)
          return out
        },
        statusInfo: () => {
          const cc = cfg()
          return {
            charName: (character.get() && character.get().name) || '',
            obsPort: Number(obsPortFn()) || 0,
            streamFps: Math.max(1, Math.min(30, Number(cc.remoteStreamFps) || 10)),
            streamQ: Math.max(40, Math.min(95, Number(cc.remoteStreamQ) || 75)),
            streamH: [0, 720, 1080, 1440].includes(Number(cc.remoteStreamH)) ? Number(cc.remoteStreamH) : 1080
          }
        },
        // 0.59.0 她的近况：手机「近况」面板每 5 秒拉一次（局域网自动同步的窗口）
        nearState: () => {
          let mood = null
          try { mood = (selfMod.getState(curWsDir) || {}).mood } catch { }
          let goals = []
          try {
            const g = getGoals()
            goals = g ? g.listRaw().filter((x) => x && x.status === 'active').slice(0, 4)
              .map((x) => ({ title: x.title, prog: (x.progress && x.progress.length) ? x.progress[x.progress.length - 1].note : '' })) : []
          } catch { }
          let memoTail = ''
          try {
            memoTail = String(fs.readFileSync(path.join(curWsDir(), 'her-space', '小屏幕手记.md'), 'utf8')).trim().slice(-320)
          } catch { }
          return { mood: Number.isFinite(Number(mood)) ? Number(mood) : null, goals, memoTail }
        },
        /* 0.78.0 真身模式：把当前角色的 Spine 资产报备给 remote 白名单直发。
           手机上渲染她的身体用——只发 basename 清单，路径校验 remote 侧再挡一层。 */
        spineState: () => {
          try {
            const c = character.get() || {}
            const sp = ((c.visual || {}).spine) || {}
            const cands = [sp.skel, sp.atlas, sp.png, sp.sitSkel, sp.sitAtlas, sp.sitPng]
              .filter(Boolean).map((p) => String(p))
            if (!cands.length) return null
            const base = path.join(app.getPath('userData'), 'companion', 'assets')
            const files = cands.filter((p) => {
              try {
                const rp = path.resolve(p)
                return rp.startsWith(base) && fs.existsSync(rp)
              } catch { return false }
            })
            if (!files.length) return null
            return {
              skel: path.basename(String(sp.skel)),
              atlas: path.basename(String(sp.atlas)),
              png: path.basename(String(sp.png)),
              files
            }
          } catch { return null }
        },
        certDir: app.getPath('userData'),
        tailscaleServe: true,
        log
      }).then((r) => {
        if (r && r.ok) log('[remote] 随身服务已就绪（口令见设置页）')
        else if (r && r.error) log('[remote] 启动失败: ' + r.error)
      }).catch(() => { })
    } else if (!want && running) {
      remote.stop()
      log('[remote] 随身服务已关闭')
    }
  } catch (err) { log('[remote] sync 失败: ' + (err && err.message)) }
}

/* ---------------- 0.63.0 P1-6 语音 backchannel 片段库 ----------------
 * 他说话时低概率插一声她自己的短反应音（嗯？/诶——/真的假的）。
 * 片段放当前角色工作区 voice-clips/*.wav（SoVITS 微调权重出来后合成入库）。
 * sidecar 播放：不进对话状态、不进 TTS 队列；限流在渲染层（与听姿态共享 8 秒闸）。 */
function voiceClips () {
  try {
    const dir = path.join(curWsDir || '', 'voice-clips')
    if (!curWsDir || !fs.existsSync(dir)) return []
    return fs.readdirSync(dir)
      // 0.80.2 只收正案：排除备份链（.bak-* 结尾的 .wav 曾混进随机池——17:50 真机
      // 「奇怪的女声」实锤=.bak-bad0444 废案 40% 概率被播到）
      .filter((n) => /\.wav$/i.test(n) && !/\.bak/i.test(n))
      .slice(0, 32)
      .map((n) => 'file:///' + path.join(dir, n).replace(/\\/g, '/').split('/').map(encodeURIComponent).join('/'))
  } catch { return [] }
}

module.exports = { activeCompanionshipStatus, activeCompanionshipControl, desktopVisionLiveStatus, desktopVisionControl, createWindow, registerIpc, wsNow: () => curWsDir, stop, bootPet, setOverlayBroadcast, setFullscreenSync, setOverlayFrameSource, lookAtSelf, switchChar, getWindow: () => win, imSynthesize, userProfileText, alarmAdd, alarmList, alarmCancel, goalAdd, goalProgress, goalClose, goalList, onUserSpoke, noteExchange, dreamRun, studyStart, studyStop, studyStatus, studyTool, studyActive: () => study.active(studySess), setStudyTrayRefresh: (fn) => { studyOnTrayRefresh = fn }, setObsPortGetter, setImApi, qqSendNow, qqReachPrompt, syncRemote, ttsSpeak: speakWithCurrentConfig, qqNote, desktopHistoryTail, noteGameSession, listActionWords, voiceClips, moodNow: () => { try { const m = Number(selfMod.getState(curWsDir).mood); return Number.isFinite(m) ? m : null } catch { return null } }, preoccNow: (now, userText) => { try { return preoccBlock(now, userText) } catch { return '' } }, projectsNow: () => { try { return getProjects() || null } catch { return null } },
  // 0.84.0 阶段 4：她此刻的注意力（只回有事实的那几种：在写/在忙/在休息）
  attentionLineNow: () => { try { return attentionLineNow() } catch { return '' } },
  /* 0.88.1 R8-4：状态变更后清缓存（换角色 / 进游戏 / 睡下）。不做这一步的话，
     上一个角色「正在说」的快照会跟到下一个角色身上，动作出口按错状态裁决。 */
  attentionReset: () => { try { attentionReset() } catch { } },
  /* 0.88.1 收尾返工：普通聊天收尾（清加戏账 + 按事实重算），与硬清空的 attentionReset 区分 */
  attentionSettle: () => { try { attentionSettle() } catch { } },
  /* 0.92.0（阶段 A/P1）：assistant 回复送达后回调 v2——(content, meta) 带轮次/标记，
     轮次对账 + 结构化意图优先 + 中日双语 NL 兜底 + 取消/⟦back⟧ 收尾 */
  noteAssistantReply: (content, meta) => { try { return noteAssistantReply(content, meta) } catch { return { ok: false } } },
  /* 0.92.0（PC07）：回复链的暂离情境块（含「他刚开口，先回应」与 ⟦back⟧ 出口） */
  roleAwayChatBlock: () => { try { return getRoleAway().chatBlock() } catch { return '' } },
  lifeNarrativeNow: (userText) => { try { return lifeNarrativeNow(userText) } catch { return null } },
  /* 0.90.0（DC 任务书 B/DC04）：切角色时按身份收掉旧角色的暂离（旧回调/旧状态不污染新角色） */
  userSleepActive: sleepQuietNow,
  presenceFacts: () => getPresence().get(),
  noteDeviceLock: () => getPresence().declareAway('lock-screen'),
  userStateBlock: () => sleepPolicy.block(nudgeRec),
  outputContext, returnEventValid,
  onRoleSwitched: () => {
    cancelSpeech('role-switched')
    try { if (blankInst) blankInst.invalidate() } catch { }
    contactSession.reset()
    try { if (missingInst) missingInst.reset() } catch { }
    try {
      const ra = getRoleAway()
      ra.onRoleSwitch(curRoleId())
    } catch { }
    /* 0.93.0（JR 任务书 A3）：切角色使指向失效 + 重载新工作区的取舍（旧角色不串新角色） */
    try { dpClearForRoleSwitch() } catch { }
  },
  attentionStateNow: () => { try { return require('./attentionState').stateNow() } catch { return 'idle' } },
  /* 0.93.0（JR 任务书）：共享指向与共同选择宿主接线（纯裁决在 companion/draftPoint.js） */
  draftPointEntry: () => { try { return dpPointEntry() } catch (e) { return { ok: false, why: String(e && e.message) } } },
  draftChatBlocks: () => { try { return dpChatBlocks() } catch { return [] } },
  draftSubmitPoints: (ids) => { try { return dpSubmitPoints(ids) } catch { return [] } },
  draftOfferFromRevise: (o) => { try { return dpOfferFromRevise(o) } catch { return { ok: false, why: 'host-error' } } },
  draftResolve: (o) => { try { return dpResolve(o) } catch (e) { return { ok: false, why: String(e && e.message) } } },
  draftChoiceNow: () => { try { return dpChoiceNow() } catch { return null } },
  draftChoicePresented: (o) => { try { return dpChoicePresented(o) } catch { return { ok: false, why: 'choice-save-failed' } } },
  draftSetSink: (fn) => { try { dpSetSink(fn) } catch { } },
  draftClearForRoleSwitch: () => { try { dpClearForRoleSwitch() } catch { } },
  // 0.80.0 常态语音分诊：本地小模型判读通道（evoCheck 同款；assistant/index.js 的 triage 用）
  chatForWatch }

/* ---------------- 0.18.0 M2 · IM 语音合成（QQ 发语音用） ----------------
 * 音色跟会话对应的角色卡走（主人 2026-10-25 定案：TTS 不是共用的）——
 * 按 roleId 精确找卡取 voice.apiVoice；找不到卡（如内置 ff14）才退全局 ttsVoice。
 * 合成结果落本地临时文件，由 im 层转 base64 走 OneBot record 段发送。
 * browser TTS 出不了文件 → 返回 reason 让调用方回退纯文本。 */
async function imSynthesize (text, roleId) {
  const c = cfg()
  if (!c || c.ttsMode !== 'api') return { ok: false, reason: 'browser-tts' }
  const clean = String(text || '').trim()
  if (!clean) return { ok: false, reason: 'empty' }
  // 精确匹配角色卡：character.get() 的兜底（返回第一张卡）会把不存在的 roleId 错绑到别人卡上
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
  // file:// URL → 本地绝对路径（im 层读文件转 base64）
  const { fileURLToPath } = require('node:url')
  let localPath = String(audio.url)
  try { localPath = fileURLToPath(audio.url) } catch { }
  return { ok: true, path: localPath, speed: audio.speed || 1 }
}

module.exports.registerSpeechIpc = registerSpeechIpc
