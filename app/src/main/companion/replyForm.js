'use strict'
/**
 * replyForm — 这一轮该怎么回（第三轮任务书 主线 C1，兼 B2 的「短回应不让位」）
 *
 * ── 修的是什么 ──────────────────────────────────────────────────
 * 0.86.0 之前，所有输入都走同一条回复链：不管他说的是「嗯」「草」，
 * 还是「今天被组长当众骂了，我有点撑不住」，都会得到一段结构完整、长度相近的回答。
 * 于是：随口感叹被追问、分享被转成建议清单、明确求助被安慰一顿。
 * 任务书点名的「每种输入都进入同一种长回答模板」就是这个。
 *
 * ── 这一层做什么 ────────────────────────────────────────────────
 * 把「交流意图」判成一个**回应形式**，并给模型一句该怎么回的行为指令：
 *   listen  先听不接（语音分诊已判过，这里保留给文字）
 *   body    只用身体反应（点头/看向他），不生成文字
 *   ack     一声轻应（5~15 字），不展开
 *   brief   1~2 句，先接住具体内容，不追问、不建议清单
 *   talk    可以展开，但只聊他真说到的那件事
 *   task    明确求助：先给能用的结果，再补说明
 *
 * 判定是**确定性规则**（意图词 + 句式 + 长度），不是随机数，也不是「字数决定一切」：
 * 明确求助即使很短也判 task；情绪词即使很长也先 brief/talk，不转建议。
 *
 * 纯函数，无 IO、无时钟依赖。宿主负责把 hint() 注入提示词、把 isBrief() 交给
 * 生命周期（短回应不占用「忙碌」，所以她手上的活动不会因为一声「嗯」就停）。
 */

const FORMS = ['listen', 'body', 'ack', 'brief', 'talk', 'task']
const conversationFocus = require('../../shared/conversationFocus.cjs')

/* 纯反应：笑、省略号、单个问号/感叹号 —— 这些话没有内容需要接 */
const BODY_RE = /^(哈+|嘿+|呵+|草|笑死|……|\.{3,}|[?？!！]{1,3}|[。.])$/u
/* 轻应：嗯/哦/好/行/对/是/收到/原来如此…（可叠加标点） */
const ACK_RE = /^(嗯+|哦+|噢+|啊+|呃+|好+|行|对|是|哈+|嘿+|唉|诶|收到|知道了|懂了|原来如此|这样啊|这样|还行|没事|没什么)[。！？.!?~～…\s]*$/u
/* 明确求助/要东西做：这些词出现就当「他要结果」，不是要安慰 */
const ASK_RE = /(帮我|帮忙|帮个忙|能不能|可不可以|可以帮|怎么办|怎么才能|如何|教我|查一下|查查|搜一下|做个|写个|写一个|翻译|修一下|改一下|算一下|看一下这个|推荐|有没有|在哪|是什么|为什么|咋办)/u
/* 情绪：先接住具体内容，不要模板安慰 */
const EMO_RE = /(累|烦|难过|难受|开心|高兴|委屈|害怕|生气|失望|焦虑|压力|撑不住|想哭|崩溃|心累|麻木|空落落|松了口气|有点慌)/u
const Q_RE = /[?？]|[吗呢吧么]$/u
/* 0.88.0 R6：他对她/她的东西的评价或批评——这种话要的是理由往来，
   不能当成一句闲话轻应过去（实测 S5 场景：批评被 brief 指令打发，她全盘认同不给理由）。 */
const OPINION_RE = /(我觉得|我认为|感觉)[^。！？]{0,10}你|你(这|那|写的|做的|说的|刚才的)[^。！？]{0,16}(太|有点|刻意|抒情|啰嗦|不对|怪|别扭|敷衍|矫情)/u

function norm (v) { return String(v == null ? '' : v).replace(/\s+/g, ' ').trim() }

/**
 * @param {object} o
 *   text        他这一句（已转写/去指令）
 *   voice      是否为语音输入
 *   busy       她此刻在忙自己的事（活动在跑）
 * @returns {{form:string, why:string, brief:boolean}}
 */
function classify (o) {
  const x = o || {}
  const t = norm(x.text)
  if (!t) return { form: 'listen', why: 'empty', brief: true }
  if (BODY_RE.test(t)) return { form: 'body', why: 'reaction', brief: true }
  if (ACK_RE.test(t)) return { form: 'ack', why: 'backchannel', brief: true }

  const q = Q_RE.test(t)
  /* 明确求助优先于情绪：「我快崩了，帮我看看这段代码」是要结果，不是要安慰 */
  if (ASK_RE.test(t) && t.length >= 4) return { form: 'task', why: 'asks-help', brief: false }
  if (EMO_RE.test(t)) {
    /* 有具体的事（谁/什么时候/发生了什么）才展开；只是「好累」这种状态词就短接一下。 */
    const concrete = t.length >= 16 || /(今天|昨天|刚才|刚刚|他|她|同事|老板|组长|老师|我妈|我爸|朋友|客户)/u.test(t)
    return { form: concrete ? 'talk' : 'brief', why: 'emotion', brief: false }
  }
  /* 对她的东西的批评/评价 → talk：要给理由，不许轻应一声 */
  if (OPINION_RE.test(t)) return { form: 'talk', why: 'opinion', brief: false }
  // A request to resume a discussion needs the normal chat lifecycle even
  // when the user wrote only a few characters without a question mark.
  if (conversationFocus.intent(t) === 'return') return { form: 'talk', why: 'continue-topic', brief: false }
  if (!q && t.length <= 10) return { form: 'ack', why: 'short', brief: true }
  if (q) return { form: 'talk', why: 'question', brief: false }
  if (t.length >= 25) return { form: 'talk', why: 'long-share', brief: false }
  return { form: 'brief', why: 'default', brief: false }
}

/** 短回应：不占「忙碌」、不让她手上的活动停工（任务书 B2） */
function isBrief (form) {
  return form === 'ack' || form === 'body' || form === 'listen'
}

/**
 * 给模型的行为指令（一句话，进 pushNotice）。
 * 只讲「怎么回」，不改人设、不加情绪权重。
 */
function hint (form) {
  switch (String(form || '')) {
    case 'listen':
      return '这一轮先不用接话：只输出 <listen>，别的什么都不要写。'
    case 'body':
      return '这一轮不用说话：给一个身体反应就好（看他一眼/点头/停下手上的事），不输出文字。'
    case 'ack':
      return '这一轮就一声轻应：5~15 个字，别展开、别追问、别给建议。'
    case 'brief':
      return '这一轮短一点：1~2 句，先接住他这句话里具体的那个东西（人/事/情绪），' +
        '不要追问，不要给建议清单，也不要总结成道理。'
    case 'talk':
      /* 0.87.0 C3：观点独立不是随唱反调，而是「有理由就说出来」。
         以前没有任何一句允许她不同意，于是每条意见最后都落成迎合。 */
      return '这一轮可以展开，但只聊他真正说到的那件事：' +
        '分享就顺着他的细节聊（别转成建议），问句就正面回答，' +
        '最多在最后轻轻问一句（不要连续盘问）。' +
        '如果你真不认同他的说法，就说清你的理由、保留你的看法——不必顺着他说；' +
        '不确定就说不确定，别硬编一个立场。'
    case 'task':
      return '这一轮他要的是把事做成：先给能直接用的结果/步骤，再补一两句说明；' +
        '不要先安慰、不要写成建议清单，也不要先反问他想要什么。' +
        '他要是说得不对，就直接指出来（带理由），别为了顺着他给一个错的答案。'
    default:
      return ''
  }
}

module.exports = { FORMS, BODY_RE, ACK_RE, ASK_RE, EMO_RE, classify, isBrief, hint }
