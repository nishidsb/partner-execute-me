/* 0.80.0 常态语音分诊：她听见了每一句，但自己决定接不接、能不能接（主人拍板）。
 * 三层判定，越便宜越靠前：
 *  1. 状态闸（零成本）：真睡着=没听见（连留痕都不做——睡着就是听不到，世界要真实）；
 *     叫她的词（莱莎/醒醒/起来…）→ 必回（被叫醒）；
 *  2. 场景闸（零成本）：游戏全屏 → 规则直判（0.80.4）：明显对她说的（称呼/喊人/
 *     问她/托她/句尾疑问）→ reply；其余 listen（留痕不接话）。不叫本地小模型——
 *     游戏期 llama 让显存。
 *  3. 语义分诊（本地小模型，一句话一次 ~几十 token）：reply / ack / listen。
 *     本地不可用或超时 → 保守回退 'reply'（宁可多回，不可漏答——现状行为）。
 * 听到但没接的话进 ambient 日留痕（按天落盘），下一轮对话注入给她——
 * 她可以自然接上「你刚才在跟谁打电话呀」。 */
const fs = require('fs')
const path = require('path')

/* 叫她的词：直呼 + 唤醒语。命中=必回（不吃本地调用，省延迟） */
const WAKE_RE = /(莱莎|ライザ|りぜ|りざ|赖莎|醒醒|起床|快起来|别睡了?|听得到吗|听得见吗)/

/* 0.80.4 游戏全屏时的零成本直判（0.80.0 的「游戏中一律 listen」被真机实锤误杀：
 * 他在全屏游戏里对她说话（「喂,你现在是要打算写第二章的吗?」）也被吞了。
 * 本地小模型不能叫（游戏期 llama 让显存），改规则判「明显是对她说的」：
 * 称呼/开场喊/问她/托她/句尾疑问 → reply；其余（游戏喊叫/念叨攻略）→ listen。
 * 误报方向刻意偏向 reply——宁可游戏里多接一句，不可再漏答。 */
const GAME_DIRECT_RE = new RegExp(
  '^(喂|嘿|嗨|哈喽|hello|诶|喂喂)' +              // 开场喊人
  '|(在吗|在听|听得到|听得见|听见|听到没)' +        // 问她在不在
  '|(帮我|你看|你说|你觉得|你认为|陪我|跟我|和我)' + // 托她/征询她
  '|((吗|呢|嘛)\\s*[?？]?\\s*$)'                  // 句尾疑问语气
)

let petStateFn = null // 测试注入：() => ({ asleep:boolean, label:string })
function setPetState (fn) { petStateFn = fn }
function petState () {
  try { return petStateFn ? petStateFn() : require('./pet').voiceRestState() } catch { return { asleep: false } }
}

let dirFn = null // 测试注入：() => ambient 落盘目录
function setDir (fn) { dirFn = fn }
function dir () { return dirFn ? dirFn() : '' }

function todayStr () {
  const d = new Date()
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0')
}

/** 听到但没接的话留痕：ambient-YYYY-MM-DD.json 行流，一天最多 40 条（防刷盘） */
function noteAmbient (text, verdict) {
  try {
    const d = dir()
    if (!d) return
    fs.mkdirSync(d, { recursive: true })
    const file = path.join(d, 'ambient-' + todayStr() + '.json')
    let list = []
    try { list = JSON.parse(fs.readFileSync(file, 'utf8')) } catch { }
    list.push({ ts: Date.now(), verdict: String(verdict || 'listen'), text: String(text || '').slice(0, 120) })
    fs.writeFileSync(file, JSON.stringify(list.slice(-40), null, 1))
  } catch { }
}

/** 下一轮对话注入用：今天他身边说过、她没接的话（最近 n 条） */
function recentAmbient (n) {
  try {
    const d = dir()
    if (!d) return ''
    const file = path.join(d, 'ambient-' + todayStr() + '.json')
    const list = JSON.parse(fs.readFileSync(file, 'utf8'))
    if (!Array.isArray(list) || !list.length) return ''
    const items = list.slice(-(Number(n) || 3))
    const hhmm = (ts) => { const x = new Date(ts); return String(x.getHours()).padStart(2, '0') + ':' + String(x.getMinutes()).padStart(2, '0') }
    return ('（今天他在你身边说过这些话，当时你没接——现在知道了，别装不知道：\n' +
      items.map((x) => '- ' + hhmm(x.ts) + '「' + x.text + '」').join('\n') + '）')
  } catch { return '' }
}

/** 语义分诊提示词：只回一个词 */
function triagePrompt (text, ctxLines) {
  return '你在帮一个桌面陪伴角色判断：他刚在你旁边开口说话（下面的文字是语音识别结果），她该不该接话。\n' +
    '她最近听到的对话：\n' + (ctxLines && ctxLines.length ? ctxLines.map((x) => '- ' + x).join('\n') : '（无）') + '\n' +
    '他刚说的话：「' + String(text || '') + '」\n' +
    '只回答一个词：\n' +
    'reply（在叫她/问她/托她做事/分享给她看/明显想让她听到）\n' +
    'ack（是说给她听的，但只需要一点反应——嗯一声就够）\n' +
    'listen（自言自语/打电话/跟别人说话/游戏里的喊叫/不需要她接）'
}

function parseVerdict (raw) {
  const s = String(raw || '').toLowerCase()
  if (/ack/.test(s)) return 'ack'
  if (/listen/.test(s)) return 'listen'
  if (/reply/.test(s)) return 'reply'
  return ''
}

/**
 * 主入口：一句语音文本 → 'reply' | 'ack' | 'listen' | 'asleep'
 * @param text 识别文本
 * @param ctxLines 最近对话行（['他：…','你：…']）
 * @param judge async(prompt)=>string（本地小模型；可为 null）
 * @param opts { gaming:boolean, timeoutMs:number }
 */
function judgeUtterance (text, ctxLines, judge, opts) {
  const o = opts || {}
  const t = String(text || '').trim()
  // 1. 叫她的词：必回（睡着也被叫醒）
  if (WAKE_RE.test(t)) return Promise.resolve('reply')
  // 2. 真睡着=没听见（不回、不留痕）
  if (petState().asleep) return Promise.resolve('asleep')
  // 3. 游戏全屏：零成本规则直判（0.80.4 改——一刀切 listen 误杀了他对她说的话；
  //    本地小模型不叫，游戏期 llama 让显存）
  if (o.gaming) return Promise.resolve(GAME_DIRECT_RE.test(t) ? 'reply' : 'listen')
  // 4. 语义分诊：本地不可用/超时/判不出 → 保守 'reply'
  if (typeof judge !== 'function') return Promise.resolve('reply')
  const work = Promise.resolve()
    .then(() => judge(triagePrompt(t, ctxLines)))
    .then((raw) => parseVerdict(raw) || 'reply')
  const ms = Number(o.timeoutMs) > 0 ? Number(o.timeoutMs) : 5000
  let timer = null
  const timeout = new Promise((ok) => { timer = setTimeout(() => ok('reply'), ms) })
  return Promise.race([work, timeout]).finally(() => { if (timer) clearTimeout(timer) })
}

/* 测试钩子 */
function _reset () { petStateFn = null; dirFn = null }

module.exports = { WAKE_RE, GAME_DIRECT_RE, judgeUtterance, triagePrompt, parseVerdict, noteAmbient, recentAmbient, setPetState, setDir, _reset }
