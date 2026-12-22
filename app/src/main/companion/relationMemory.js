'use strict'
/**
 * H1.4 read-only relationship/impression projection.
 *
 * Turns the existing source-attributed pc_impression archive
 * (<workspace>/pc/impression.md + memory.profileState journal) into a bounded
 * "what she has come to know about him, and how sure she is" block for the
 * main chat system prompt. It never writes files/ledgers, never calls a model
 * and never mutates relation identity or tool permissions.
 *
 * Every retained item must pass impressionSource.document + validSource and
 * must not be in the current revoked set. Items without a valid source marker
 * are ignored (historical/unverified lines are not promoted to "formed").
 * Themes are clustered by adjacent character bigram overlap. Polarity is read
 * from explicit negation cues in the same sentence; opposite polarities in one
 * theme are kept as "conflict" rather than silently choosing a side.
 */
const path = require('node:path')

const BLOCK_LIMIT = 520
const HINT_LIMIT = 160
const MAX_ITEMS = 40
const MAX_THEMES = 8
const THEME_LIMIT = 12

const STOP = new Set(['一个', '一下', '什么', '怎么', '这个', '那个', '自己', '时候', '喜欢', '不太', '不是', '没有', '觉得', '感觉', '希望', '经常', '总是', '一直', '比较', '有点', '还是', '就是', '其实', '已经', '因为', '所以', '如果', '但是', '而且', '或者', '然后', '现在', '以后', '今天', '昨天', '上次', '时候', '工作', '事情'])
const NEG_RE = /(?:不喜欢|讨厌|烦|不想|不爱吃|不爱|别(?:再)?|不要|不愿|不想被|不喜欢被|不太喜欢|不太爱|受不了|忌讳|害怕|怕|厌倦|反感|烦死|头疼|受不了)/u
const POS_RE = /(?:喜欢|爱吃|爱|偏好|习惯|享受|期待|愿意|希望|开心|喜欢被|爱被|感兴趣|着迷|上瘾|热衷)/u
const TOPIC_RE = /(?:工作|上班|下班|加班|考试|学习|复习|游戏|原神|星铁|崩铁|编程|代码|咖啡|奶茶|甜食|辣|运动|跑步|睡觉|熬夜|早起|猫|狗|音乐|电影|动漫|闺蜜|朋友|家人|妈妈|爸爸|身体|腰|胃|头疼|失眠|称呼|叫|名字|生日|纪念日|早餐|午餐|晚餐|做饭|花|颜色|旅行|拍照|写作|画画|摸头|抱抱|牵手)/u

function bigrams (text) {
  const s = String(text || '').replace(/[\s\p{P}\p{S}]/gu, '')
  const out = new Set()
  for (let i = 0; i < s.length - 1 && out.size < 120; i++) {
    const g = s.slice(i, i + 2)
    if (STOP.has(g)) continue
    out.add(g)
  }
  return out
}

function polarityOf (text) {
  const t = String(text || '')
  const neg = NEG_RE.test(t)
  const pos = POS_RE.test(t)
  if (neg && !pos) return -1
  if (pos && !neg) return 1
  if (neg && pos) return /不|别|讨厌|烦|怕|忌讳|受不了|厌倦/u.test(t) ? -1 : 1
  return 0
}

function overlap (a, b) {
  if (!a.size || !b.size) return 0
  let n = 0
  for (const g of a) if (b.has(g)) n++
  return n / Math.min(a.size, b.size)
}

function topicCues (text) {
  const t = String(text || '')
  const out = []
  const re = new RegExp(TOPIC_RE.source, 'gu')
  let m
  while ((m = re.exec(t)) && out.length < 6) {
    if (!out.includes(m[0])) out.push(m[0])
  }
  return out
}

function validItems (ws, roleId, memory) {
  try {
    if (!ws || !roleId) return []
    const source = require('../profile/impressionSource')
    const file = path.join(ws, 'pc', 'impression.md')
    const binding = source.scope(roleId, ws)
    const raw = source.readRaw(file)
    if (raw == null) return []
    const parsed = source.document(raw, binding)
    const state = memory && typeof memory.profileState === 'function' ? memory.profileState(roleId, ws) : null
    if (!state || state.ok !== true) return []
    const revoked = new Set()
    for (const op of state.operations || []) {
      // Match memory.profileEvents: an aborted (rolled-back) operation has no revocation effect.
      if (!op || op.state === 'aborted' || !op.plan) continue
      for (const s of op.plan.removedSources || []) {
        if (s && s.id) revoked.add(s.id)
      }
    }
    const out = []
    for (const it of parsed.items) {
      if (!it || !it.text || !it.source) continue
      if (!source.validSource(it.source, binding, it.text)) continue
      if (revoked.has(it.source.id)) continue
      out.push({ date: String(it.date || ''), text: String(it.text || '').slice(0, 120), id: it.source.id })
    }
    return out.slice(-MAX_ITEMS)
  } catch { return [] }
}

function summarize (group, allItems) {
  const rows = group.items.slice().sort((a, b) => a.date.localeCompare(b.date))
  if (!rows.length) return null
  const pos = rows.filter((r) => r.polarity > 0).length
  const neg = rows.filter((r) => r.polarity < 0).length
  const distinct = new Set(rows.map((r) => r.id)).size
  let state = 'tentative'
  if (pos > 0 && neg > 0) state = 'conflict'
  else if (distinct >= 2 && (pos > 0 || neg > 0)) state = 'formed'
  else if (distinct >= 2) state = 'formed'
  const latest = rows[rows.length - 1]
  const first = rows[0]
  const cues = []
  for (const r of rows) for (const c of topicCues(r.text)) if (!cues.includes(c) && cues.length < 6) cues.push(c)
  return {
    state,
    count: rows.length,
    distinct,
    firstDate: first.date,
    lastDate: latest.date,
    text: latest.text,
    rows: rows.map((r) => ({ date: r.date, text: r.text, polarity: r.polarity })),
    cues
  }
}

function formatTheme (theme) {
  const range = theme.firstDate === theme.lastDate ? theme.firstDate : (theme.firstDate + '~' + theme.lastDate)
  if (theme.state === 'conflict') return '- [待确认·相反] ' + theme.rows.map((r) => '「' + r.text.slice(0, 60) + '」').slice(-2).join(' / ') + '（' + range + '）'
  if (theme.state === 'formed') return '- [已形成·' + theme.count + '次] ' + theme.text.slice(0, 72) + '（' + range + '）'
  return '- [仅一次·别当定论] ' + theme.text.slice(0, 76) + '（' + theme.lastDate + '）'
}

function relevantHint (themes, userText) {
  const q = String(userText || '')
  if (!q.trim()) return ''
  const qCues = topicCues(q).concat([...bigrams(q)].slice(0, 12)).filter(Boolean)
  if (!qCues.length) return ''
  const scored = themes.map((t) => {
    const hay = (t.text + ' ' + t.cues.join(' ')).toLowerCase()
    const hits = qCues.filter((c) => hay.includes(String(c).toLowerCase())).length
    return { t, hits }
  }).filter((x) => x.hits > 0).sort((a, b) => {
    const rank = { conflict: 3, formed: 2, tentative: 1 }
    return (rank[b.t.state] - rank[a.t.state]) || (b.hits - a.hits)
  }).slice(0, 2)
  if (!scored.length) return ''
  const parts = []
  for (const { t } of scored) {
    if (parts.join('；').length >= HINT_LIMIT - 12) break
    if (t.state === 'conflict') parts.push('关于这条他给过相反说法，先别当定论，自然确认一下')
    else if (t.state === 'formed') parts.push('可以自然顾及这条已经形成的观察（但允许他哪天改主意）')
    else parts.push('这只是你一次观察，别当定论，也别专门提起')
  }
  return ('【印象提醒】' + parts.join('；') + '。').slice(0, HINT_LIMIT)
}

/**
 * @param {object} opts { wsDir, roleId, userText, memory }
 * @returns {{ block: string, hint: string, themes: Array, count: number }}
 */
function build (opts = {}) {
  const ws = opts.wsDir || ''
  const roleId = opts.roleId || ''
  const items = validItems(ws, roleId, opts.memory)
  if (!items.length) return { block: '', hint: '', themes: [], count: 0 }
  const themes = []
  for (const g of clusterGroups(items)) {
    if (themes.length >= MAX_THEMES) break
    themes.push(g)
  }
  if (!themes.length) return { block: '', hint: '', themes: [], count: items.length }
  const lines = themes.map(formatTheme)
  let block = '【你对他已经形成的印象（来源可追溯，可被更正/撤回）】\n' +
    '（这些是你自己从相处中写下的观察，不是采集数据；按出现次数区分「已形成 / 仅一次 / 待确认」，' +
    '别把单次或相反说法当成定论，也别编造没写过的印象。）\n' + lines.join('\n')
  if (block.length > BLOCK_LIMIT) block = block.slice(0, BLOCK_LIMIT - 1) + '…'
  return { block, hint: relevantHint(themes, opts.userText || ''), themes, count: items.length }
}

function sharedTopic (a, b) {
  const ca = topicCues(a), cb = topicCues(b)
  for (const x of ca) if (cb.includes(x)) return true
  return false
}

function clusterGroups (items) {
  const groups = []
  for (const it of items) {
    const grams = bigrams(it.text)
    let best = null
    for (const g of groups) {
      const ov = overlap(grams, g.grams)
      const sameTopic = sharedTopic(it.text, g.texts.join(' '))
      const score = sameTopic ? Math.max(ov, 0.35) : ov
      if ((sameTopic || ov >= 0.30) && (!best || score > best.score)) best = { g, score }
    }
    const entry = { ...it, grams, polarity: polarityOf(it.text) }
    if (best) {
      best.g.items.push(entry)
      best.g.texts.push(it.text)
      for (const x of grams) best.g.grams.add(x)
    } else {
      groups.push({ grams: new Set(grams), items: [entry], texts: [it.text] })
    }
  }
  return groups.map((g) => summarize(g, items)).filter(Boolean)
}

module.exports = { build, bigrams, polarityOf, clusterGroups, validItems, topicCues, BLOCK_LIMIT, HINT_LIMIT }
