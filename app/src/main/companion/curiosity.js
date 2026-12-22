'use strict'
/**
 * AI 伴侣 · 她自己待着（curiosity，0.37.0）
 *
 * 为什么要有它：到 0.36.0 为止，她所有的主动行为都是**被逼出来的**——
 * 黏人模式（你不理她）、碎碎念（随机到点）、做梦（睡前）、陪看（你开了刷 B 站）。
 * 没有一条是「她自己想干点什么」。她像一个只在被按到时才有反应的东西。
 * 用户 2026-10-29 18:36 的原话：「你明明可以自己呆着，看看电脑中有什么
 * 感兴趣的可以自己玩。」
 *
 * 她真的能动的东西只有这些：读屏幕上的字（0.34.0 的 OCR 白板）、知道自己
 * 前台在跑什么程序、能翻自己的日记/喜好/记过的事。所以「玩」只能是**看与想**，
 * 不是替用户点鼠标——替用户动手是 CUA 的活，那是命令，不是消遣。
 *
 * 一条链：到点 → 看四周（前台程序 + 屏幕上的字 + 自己的旧事）
 *        → 挑一件感兴趣的 → 做一件小事 → 记进事件流（她会记得）
 *        → 有机会就顺口说出来（不朗读、不期待回应）
 *
 * 硬约束（自有思考与联系用户分开）：
 *   · 用户不在时只允许宿主准入的本地自有思考；不读取桌面素材、不向用户显示/朗读
 *   · 明确自有活动走独立准入；当前聊天/资源/睡眠/暂停仍能让活动让位
 *   · 「刚聊完」与关系情绪阈值只控制旧的联系型活动，不冻结已准入的本地自有生活
 *   · 本地free不受旧每日/间隔资格限制；显式云端模式仍保留次数与间隔限制
 *   · 说出来的概率 SAY_CHANCE：做事本身是给自己做的，不是找个由头找他说话
 */
const llm = require('./llm')

const MIN_GAP = 20 * 60 * 1000
const MAX_GAP = 60 * 60 * 1000
const MAX_PER_DAY = 8
const SAY_CHANCE = 0.35
const TALK_COOLDOWN = 3 * 60 * 1000
const DISPLEASURE_GATE = 0.6
const QUIET_GATE = 0.65
const TICK_MS = 5 * 60 * 1000

/** 这些标题/进程不算「他在用什么」，看一眼没意义 */
const BORING_TITLE = /^(program manager|microsoft text input application|桌面|$)/i
const BORING_PROC = /^(ryza\b.*|world\.execute.*|partner\.execute.*|explorer|startmenuexperiencehost|shellexperiencehost|searchhost|searchapp|textinputhost|applicationframehost|lockapp|sihost|dwm)$/i

const LINES = [
  '现在是你的自由时间。没有人跟你说话，你也不用找谁说话——你只是自己呆着，想干点什么。',
  '下面是你此刻能知道的东西（只有这些，别编造别的）：',
  '【要求】',
  '1. 从上面挑一件你真的感兴趣的、能自己做的事。你能做的只有：凑近看、读、翻自己记过的东西、想想、比对一下、记一笔。你不能替他操作电脑，也不该打扰他。',
  '2. 做完之后，写两行，格式严格照下面：',
  '   做：<你做了什么，20 字以内，要具体（例：凑过去看他在写的那些字，只认得出括号）>',
  '   想：<这件事让你心里冒出来的一句话，30 字以内，可以没头没尾、可以只有半句>',
  '3. 「做」是动作，「想」是念头，不要写成一个意思；不要问问题；不要提醒他做事；不要总结这一天；不要写旁白或括号说明。',
  '4. 如果此刻周围什么都没有（他不在用电脑、屏幕也没字），就做你本来就会做的事：翻自己的日记、想一件旧事、发一会儿呆。这也算。',
  '5. 只输出这两行，不要多余的话。'
].join('\n')

/* ------------------------------------------------------------ 纯函数（可单测） */

/** 日期键：本地时区的 YYYY-M-D（与 self.js 的日记分日一致） */
function dateKey (now) {
  const d = new Date(Number(now) || Date.now())
  return d.getFullYear() + '-' + (d.getMonth() + 1) + '-' + d.getDate()
}

/** 这个前台窗口值不值得看一眼 */
function worthWatching (fg) {
  if (!fg || typeof fg !== 'object') return false
  const proc = String(fg.name || '').trim()
  const title = String(fg.title || '').trim()
  if (title && BORING_TITLE.test(title)) return false
  if (proc && BORING_PROC.test(proc)) return false
  return !!(title || (proc && !BORING_PROC.test(proc)))
}

/** 「现在几点」用她的口气说出来（她不是时钟，只用来判断「这个点该干嘛」） */
function dayPart (now) {
  const h = new Date(Number(now) || Date.now()).getHours()
  if (h < 5) return '深夜'
  if (h < 9) return '清早'
  if (h < 12) return '上午'
  if (h < 14) return '中午'
  if (h < 18) return '下午'
  if (h < 22) return '晚上'
  return '深夜'
}

/**
 * 现在该不该自己找事做。
 * @returns {{ok:boolean, why:string, wait?<number>}}
 */
function shouldAct (o) {
  const i = o || {}
  const now = Number(i.now) || Date.now()
  if (i.on === false) return { ok: false, why: 'off' }
  if(i.localFree&&i.selfWorkAllowed===false)return{ok:false,why:'self-work-unavailable'}
  const ownWork=i.localFree===true&&i.selfWorkAllowed===true
  // A healthy self-work admission already checks input, sleep, lock and resources.
  // Unknown human location is a contact concern, not a second veto on own work.
  if (i.presence && i.presence !== 'here' && !(ownWork&&['away','gone','unknown'].includes(i.presence))) return { ok: false, why: 'away' }
  if (i.busy) return { ok: false, why: 'busy' }
  // Mood and recent contact inform the social lane. They are not stop signals
  // for a locally authorized activity of her own; expression has its own gate.
  if (!ownWork && Number(i.displeasure) >= DISPLEASURE_GATE) return { ok: false, why: 'displeased' }
  if (!ownWork && Number(i.quiet) >= QUIET_GATE) return { ok: false, why: 'quiet' }
  const talkedAt = Number(i.talkedAt) || 0
  if (!ownWork && talkedAt && now - talkedAt < TALK_COOLDOWN) return { ok: false, why: 'talking' }
  if (!i.localFree && Number(i.countToday) >= MAX_PER_DAY) return { ok: false, why: 'daily-limit' }
  const gap = Number(i.gap) > 0 ? Number(i.gap) : MIN_GAP
  const lastAt = Number(i.lastAt) || 0
  if (!i.localFree && lastAt && now - lastAt < gap) return { ok: false, why: 'wait', wait: gap - (now - lastAt) }
  return { ok: true, why: 'act' }
}

/** 下一件的间隔（随机，落盘不进，重启重新掷） */
function nextGap (rand) {
  const r = typeof rand === 'function' ? rand() : Math.random()
  return Math.round(MIN_GAP + r * (MAX_GAP - MIN_GAP))
}

function materialForPresence (material, where) {
  const mat=material||{}
  return where==='here'?mat:{...mat,fg:null,subtitle:''}
}

/** 把素材拼成提示词。素材缺什么都照样能跑——她本来也会自己发呆 */
function buildPrompt (m) {
  const mat = m || {}
  const parts = []
  parts.push('【时间】' + dayPart(mat.now) + '，你可以安静地想自己的事。')
  if (mat.fg && worthWatching(mat.fg)) {
    const t = String(mat.fg.title || '').trim().slice(0, 80)
    const p = String(mat.fg.name || '').trim().slice(0, 40)
    parts.push('【他此刻前台开着】' + (p ? p + '：' : '') + (t || '（一个没标题的窗口）'))
  } else {
    parts.push('【他此刻前台开着】没有能看的可靠材料；这不证明他已经离开，也不要猜他正在做什么。')
  }
  const sub = String(mat.subtitle || '').trim().slice(0, 600)
  if (sub) parts.push('【你刚才从屏幕上读到的字】\n' + sub)
  const mem = String(mat.memory || '').trim().slice(0, 900)
  if (mem) parts.push('【你自己记得的东西】\n' + mem)
  const did = Array.isArray(mat.didToday) ? mat.didToday.filter(Boolean).slice(-4) : []
  if (did.length) parts.push('【今天的自有生活记录（按来源标记判断；未核实自述或旧记录不证明行动完成）】\n' + did.map((x) => '- ' + String(x).slice(0, 60)).join('\n'))
  parts.push('\n' + LINES)
  return {
    system: String(mat.persona || '').slice(0, 900),
    user: parts.join('\n'),
    langRule: mat.langRule || '用你平时说话的语言。'
  }
}

function cleanLine (s, max) {
  return String(s || '')
    .replace(/[\r\n]+/g, ' ')
    .replace(/^[「『“”"'【\s]+|[」』“”"'】\s]+$/g, '')
    .trim()
    .slice(0, max)
}

/** 解析模型输出：宽容一点，格式崩了也要拿到「做」那一句 */
function parse (out) {
  const s = String(out || '').trim()
  if (!s) return null
  const act = (s.match(/^\s*做\s*[：:]\s*(.+)$/m) || [])[1] || ''
  const thought = (s.match(/^\s*想\s*[：:]\s*(.+)$/m) || [])[1] || ''
  if (!act && !thought) {
    const first = s.split('\n').map((x) => x.trim()).filter(Boolean)[0] || ''
    const a = cleanLine(first, 60)
    return a ? { act: a, thought: '' } : null
  }
  const a = cleanLine(act, 60)
  const t = cleanLine(thought, 80)
  if (!a && !t) return null
  return { act: a || t, thought: t }
}

/* ------------------------------------------------------------ 运行时 */

function createCuriosity (deps) {
  const d = deps || {}
  const log = d.log || (() => { })
  const cfgGet = d.cfgGet || (() => ({}))
  const presence = d.presence || (() => 'here')
  const displeasure = d.displeasure || (() => 0)
  const quiet = d.quiet || (() => 0)
  const busy = d.busy || (() => false)
  const talkedAt = d.talkedAt || (() => 0)
  const stats = d.stats || (() => ({ countToday: 0, lastAt: 0 }))
  const collect = d.collect || (async () => ({}))
  const note = d.note || (() => { })
  const say = d.say || (async () => { })
  const proactivePreference = d.proactivePreference || (() => ({ level: 'normal', mult: 1 }))
  const rand = d.rand || Math.random
  const now = typeof d.now === 'function' ? d.now : Date.now
  const askOverride = typeof d.ask === 'function' ? d.ask : null // 测试注入用
  // 0.42.0：她「做事」的节拍是这条通道自己的（20~60 分钟一件），
  // 但「说出来」要经过全局节奏器——不然三路各自开口，听起来还是各说各的
  const rhythm = d.rhythm || null
  const spark = d.spark || null
  // 0.45.12 经历默认沉淀：她每做一件小事，宿主可以挂提炼回调（事件流只管「发生」，这里管「记住」）
  const onAct = typeof d.onAct === 'function' ? d.onAct : null
  const contextKey=typeof d.contextKey==='function'?d.contextKey:()=>''

  function expressionChance () {
    // Reading/thinking retains its own schedule. Only the chance to interrupt
    // is weighted toward a fresh, host-verified transition.
    let transitionWeight = 1
    if (typeof d.turningPoint === 'function') {
      try {
        const point = d.turningPoint(), at = now()
        transitionWeight = point?.id && Number.isFinite(point.at) && at - point.at >= 0 && at - point.at <= 90000 && point.expiresAt > at ? 1.15 : 0.5
      } catch { transitionWeight = 0.5 }
    }
    let chance = SAY_CHANCE
    try {
      const pref = proactivePreference() || {}
      const level = String(pref.level || 'normal')
      if (level === 'more' || level === 'less') {
        const fallback = level === 'more' ? 0.6 : 2.5
        const value = Number(pref.mult)
        const mult = Number.isFinite(value) && value > 0 ? value : fallback
        chance = level === 'more'
          ? Math.min(0.7, SAY_CHANCE / Math.max(0.4, mult))
          : Math.max(0.05, SAY_CHANCE / Math.min(2.5, Math.max(1.1, mult)))
      }
    } catch { }
    return Math.min(0.7, chance * transitionWeight)
  }

  let timer = null
  let stopped = true
  let running = false
  let generation = 0
  let activeAbort = null
  let gap = nextGap(rand)
  let last = { at: 0, act: '', thought: '', spoke: false, skip: '' }

  function status () {
    let st = {}
    try { st = stats() || {} } catch { }
    return {
      running: !stopped,
      todayCount: Number(st.countToday) || 0,
      maxPerDay: typeof d.localFree==='function'&&d.localFree()?null:MAX_PER_DAY,
      lastAt: Number(st.lastAt) || 0,
      last: last,
      nextGapMin: Math.round(gap / 60000)
    }
  }

  async function ask (mat, opts={}) {
    const c = cfgGet() || {}
    const free=typeof d.localFree==='function'&&d.localFree()
    if (free&&!d.chat || !free&&(!c.apiBaseUrl || !c.apiModel)) return null
    const p = buildPrompt(Object.assign({}, mat, { now: Date.now() }))
    try {
      const res = await (d.chat || llm.chatStreamAuto || llm.chatStream)({
        baseUrl: c.apiBaseUrl,
        apiKey: c.apiKey,
        model: c.apiModel,
        messages: [
          { role: 'system', content: p.system },
          { role: 'user', content: p.user + '\n\n语言：' + p.langRule }
        ],
        temperature: 0.95,
        signal:opts.signal
      })
      return parse(res && res.content)
    } catch (err) {
      log('[curiosity] 生成失败：' + (err && err.message))
      return null
    }
  }

  async function once () {
    if (running) return { ok: false, why: 'running' }
    running = true
    const epoch=generation,context=contextKey(),controller=new AbortController()
    activeAbort=controller
    const current=()=>epoch===generation&&context===contextKey()&&(cfgGet()||{}).curiosityOn!==false
    let claimed=false
    try {
      const admitted=d.eligibility?d.eligibility():null
      if(admitted&&!admitted.ok){
        const why=String(admitted.why||'self-work-unavailable')
        if(last.skip!==why)log('[curiosity] 自有思考让位（'+why+'）')
        last={...last,skip:why}
        return{ok:false,why}
      }
      if(spark){
        const claim=spark.claim('curiosity','low',{intent:'self-work',ttlMs:3*60*1000})
        if(!claim.ok){last={...last,skip:claim.why};return{ok:false,why:claim.why}}
        claimed=true
      }
      const where=presence()
      const free=typeof d.localFree==='function'&&d.localFree()
      const st = stats() || {}
      const gate = shouldAct({
        on: (cfgGet() || {}).curiosityOn !== false,
        now: Date.now(),
        presence: where,
        displeasure: displeasure(),
        quiet: quiet(),
        busy: busy() || !!d.gameOn?.(),
        talkedAt: talkedAt(),
        localFree: free,
        selfWorkAllowed: admitted?free&&admitted.ok===true:undefined,
        countToday: st.countToday,
        lastAt: st.lastAt,
        gap: gap
      })
      if (!gate.ok) { last = Object.assign({}, last, { skip: gate.why }); return gate }
      let mat = {}
      try { mat = materialForPresence((await collect({selfOnly:where!=='here'})) || {},where) } catch (e) { log('[curiosity] 素材失败：' + (e && e.message)) }
      if(!current())return{ok:false,why:'stale'}
      const r = await (askOverride || ask)(mat,{signal:controller.signal})
      if(!current())return{ok:false,why:'stale'}
      if(d.eligibility){const finalGate=d.eligibility();if(!finalGate.ok)return{ok:false,why:finalGate.why}}
      if (!r || !r.act) { last = Object.assign({}, last, { skip: 'empty' }); return { ok: false, why: 'empty' } }
      const desc = r.thought ? (r.act + '（' + r.thought + '）') : r.act
      let evidence = null
      if (typeof d.verifyAct === 'function') {
        try { evidence = await d.verifyAct({ act: r.act, thought: r.thought, material: mat }) } catch { }
        if (!current()) return { ok: false, why: 'stale' }
      }
      const verified = !!(evidence && evidence.verified === true)
      try { note(desc, { src: 'curiosity', evidence: verified ? 'verified' : 'unverified-model-output' }) } catch { }
      let spoke = false
      if (r.thought && where==='here' && presence()==='here' && rand() < expressionChance()) {
        let may = true
        if(d.expressionEligibility)may=d.expressionEligibility()?.ok===true
        if (may&&rhythm) { try { may = (typeof d.localFree==='function'&&d.localFree()?rhythm.askFree('talk'):rhythm.ask('talk')).ok } catch { may = false } }
        if (may) {
          let sr = null
          try { sr = await say(r.thought); spoke = !!(sr&&(sr.displayed===true||sr.playbackStarted===true)) } catch { }
          if (spoke && rhythm) {
            /* 0.98.5 计时起点=这句真的播完（语音尾巴挂着时下一句会顶上来）；
               语音关/合成崩/被打断走超时兜底，账不丢。 */
            try {
              const seq = Number(sr && sr.seq) || 0
              if (seq > 0) {
                let interrupted = false
                try { interrupted = !!require('../petBridge').wasInterrupted(seq) } catch { }
                if (!interrupted) {
                  const est = Number(sr && sr.estimateSeconds) || 0
                  await require('../petBridge').waitVoiceDone(seq, Math.max(8000, est * 1000 + 8000))
                }
              }
            } catch { }
            if(current())try { rhythm.note('talk') } catch { }
          }
        }
      }
      if(!current())return{ok:false,why:'stale'}
      last = { at: Date.now(), act: r.act, thought: r.thought, spoke: spoke, verified, skip: '' }
      gap = nextGap(rand)
      if (verified && onAct) { try { onAct(desc, evidence) } catch { } }
      log('[curiosity] ' + (verified ? '活动已核实：' : '留下未核实自述：') + r.act + (spoke ? '（说出来了）' : ''))
      return { ok: true, act: r.act, thought: r.thought, spoke: spoke, verified }
    } finally {
      if(claimed)try{spark.release('curiosity')}catch{}
      running = false
      if(activeAbort===controller)activeAbort=null
    }
  }

  function start () {
    if (!stopped) return
    stopped = false
    const epoch=++generation
    gap = nextGap(rand)
    const loop = async () => {
      if (stopped||epoch!==generation) return
      try { await once() } catch (e) { log('[curiosity] tick 异常：' + (e && e.message)) }
      if (stopped||epoch!==generation) return
      // 每 5 分钟看一次「到点没」；到点与否由 shouldAct 的 gap 判，不用精确对齐
      timer = setTimeout(loop, TICK_MS)
      if (timer.unref) timer.unref()
    }
    timer = setTimeout(loop, 60 * 1000) // 开机先等 1 分钟，别跟启动抢资源
    if (timer.unref) timer.unref()
    log('[curiosity] 已启动（她自己待着，每天最多 ' + MAX_PER_DAY + ' 件）')
  }

  function stop () {
    stopped = true
    generation++
    activeAbort?.abort()
    if (timer) { clearTimeout(timer); timer = null }
  }

  return { start, stop, once, status }
}

module.exports = {
  MIN_GAP, MAX_GAP, MAX_PER_DAY, SAY_CHANCE, TICK_MS, LINES,
  dateKey, worthWatching, dayPart, shouldAct, nextGap, buildPrompt, parse, materialForPresence,
  createCuriosity
}
