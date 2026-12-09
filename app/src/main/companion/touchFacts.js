'use strict'
/* 近期身体事实（0.95.0 触摸专项返工 F1/F5，D 线）
 *
 * 现场失败：命中的部位只进了一次性 pushNotice（session 8 条上限、takeNotices
 * 取后清空），隔一轮追问「刚才碰哪里」她只能说不知道；inner 事件账本里虽有
 * part，但 timelineOf 压缩时只取 action（摸头/戳），part/side 全丢。
 *
 * 本模块 = 有界、带真实时间、按角色工作区隔离、多轮可取的近期触摸事实层：
 *   - 事实：{eventId, part, side, type, ts, poseGen, source, seq}，播放结果
 *     markPlayed 独立字段（动作失败/静默不删感知）；
 *   - 去重：eventId（含持久层，重启不重复入账）；
 *   - 有界：明细≤40，最近12段保留独立计数；90秒间隔/5分钟段长划界；
 *   - 时效：默认 30 分钟，按事实原时间到期退出——被模型提过不续命，
 *     重启后未过期的按原时间保留、已过期的不复活不补发；
 *   - 隔离：按 wsDir（角色工作区）各存一份，切角色天然不串账；
 *   - 注入：lifeBlocksNow 每轮现算 block()，取通知/工具循环/重试都不消耗；
 *     同一轮多次 build 快照一致（纯函数，同一输入同一输出）；
 *   - 措辞：无记录返回 ''（不占预算也不虚构）；块内明说「不确定就说不确定」。
 * 持久化：wsDir/touch-facts.json（只存部位事实，不含私聊内容/坐标轨迹）。
 */
const fs = require('node:fs')
const path = require('node:path')

const MAX_FACTS = 40          // 有界上限
const DEFAULT_WINDOW = 30 * 60 * 1000 // 时效：30 分钟（可调用方覆盖）
const GROUP_GAP = 90 * 1000 // no touch for 90s starts another group
const GROUP_SPAN = 5 * 60 * 1000 // bounded group lifetime, independent of mentions
const MAX_GROUPS = 12
const MAX_SEEN = 1024

/* ---------------- 存取（真实文件 io，风格对齐 draftPoint） ---------------- */

function fileOf (wsDir) {
  return path.join(wsDir, 'touch-facts.json')
}

function loadDoc (wsDir) {
  try {
    const j = JSON.parse(fs.readFileSync(fileOf(wsDir), 'utf8'))
    if (j && Array.isArray(j.facts)) return { ...j, groups: Array.isArray(j.groups) ? j.groups : [], seen: Array.isArray(j.seen) ? j.seen : j.facts.map(f=>f.eventId) }
  } catch { }
  return {v:2,facts:[],groups:[],seen:[]}
}
function load(wsDir){return loadDoc(wsDir).facts}

function saveDoc (wsDir, doc) {
  try {
    fs.mkdirSync(wsDir, { recursive: true })
    fs.writeFileSync(fileOf(wsDir)+'.tmp', JSON.stringify({ ...doc,v:2 }, null, 1), 'utf8')
    fs.renameSync(fileOf(wsDir)+'.tmp',fileOf(wsDir))
  } catch { /* 盘满/权限：内存层照常工作，下次成功时再落 */ }
}

/* ---------------- 核心 API ---------------- */

/**
 * 记一笔触摸事实。fact: {eventId, part, side, type, ts, poseGen, source}，now=当前时刻。
 * eventId 缺失时不入账（可追溯性是底线：没有身份的事件无法去重/贯通诊断）。
 */
function noteFact (wsDir, fact, now) {
  if (!wsDir || !fact || typeof fact !== 'object') return false
  const f = fact
  const id = f.eventId != null ? String(f.eventId).slice(0,64) : ''
  if (!id) return false
  const doc = loadDoc(wsDir),facts=doc.facts
  if (doc.seen.includes(id)) return false // dedup survives detail eviction
  const t = Number(f.ts) || Number(now) || Date.now()
  const seq = Math.max(doc.seq||0,...facts.map(x=>Number(x.seq)||0)) + 1
  facts.push({
    eventId: id.slice(0, 64),
    part: String(f.part || '').slice(0, 24),
    side: (f.side === 'left' || f.side === 'right') ? f.side : 'unknown',
    type: String(f.type || 'tap').slice(0, 16),
    ts: t,
    poseGen: Number(f.poseGen) || 0,
    source: String(f.source || 'tap-report').slice(0, 24),
    uncertain: !!f.uncertain,
    seq
  })
  doc.seq=seq;doc.seen.push(id)
  let group=doc.groups[doc.groups.length-1]
  if(!group||t<group.end||t-group.end>GROUP_GAP||t-group.start>=GROUP_SPAN){
    group={id, start:t,end:t,total:0,counts:{},exact:true};doc.groups.push(group)
  }
  const fct=facts[facts.length-1];fct.groupId=group.id
  group.end=t;group.total++;const key=fct.part+':'+fct.side
  if(Object.keys(group.counts).length<64||key in group.counts)group.counts[key]=(group.counts[key]||0)+1
  else group.exact=false
  if(doc.seen.length>MAX_SEEN){doc.seen=doc.seen.slice(-MAX_SEEN);group.exact=false}
  while (facts.length > MAX_FACTS) facts.shift()
  doc.groups=doc.groups.filter(g=>g.start+DEFAULT_WINDOW>t).slice(-MAX_GROUPS)
  saveDoc(wsDir, doc)
  return true
}

/** 时窗内事实（按 seq 保序）。过期条目顺手从盘上清掉（按原时间退出）。 */
function recent (wsDir, o) {
  if (!wsDir) return []
  const x = o || {}
  const now = Number(x.now) || Date.now()
  const win = Number(x.winMs) > 0 ? Number(x.winMs) : DEFAULT_WINDOW
  const doc=loadDoc(wsDir),facts = doc.facts
  const groups=doc.groups.filter(g=>g.start+win>now&&g.end<=now+1000)
  // A group expires as a unit at its original start; its tail cannot revive as
  // a legacy partial group after the authoritative aggregate expires.
  const groupIds=new Set(groups.map(g=>g.id))
  const keep = facts.filter((f) => f && (!f.groupId||groupIds.has(f.groupId)) && (Number(f.ts) || 0) + win > now && (Number(f.ts) || 0) <= now + 1000)
  if (keep.length !== facts.length||groups.length!==doc.groups.length) saveDoc(wsDir,{...doc,facts:keep,groups})
  return keep
}

/** 动作播放结果（独立字段；不改事实本身，不续命）。result: {played, name?, why?} */
function markPlayed (wsDir, eventId, result) {
  if (!wsDir || !eventId) return false
  const doc=loadDoc(wsDir),facts = doc.facts
  const f = facts.find((x) => x && x.eventId === String(eventId))
  if (!f) return false
  f.played = result && typeof result === 'object' ? result : { played: !!result }
  saveDoc(wsDir, doc)
  return true
}

/** 清空某工作区（角色删除/测试用） */
function clear (wsDir) {
  try { fs.rmSync(fileOf(wsDir), { force: true }) } catch { }
}

/* ---------------- 提示块（模型可见） ---------------- */

const PART_DISPLAY = {
  head: '头', face: '脸', chest: '胸', arm: '手臂', shoulder: '肩',
  palm: '手', waist: '腰', private_area: '私密部位',
  thigh: '大腿', calf: '小腿', foot: '脚', body: '身体'
}

function displayOf (f) {
  const p = PART_DISPLAY[f.part] || f.part
  return (f.side === 'left' || f.side === 'right') ? ((f.side === 'left' ? '左' : '右') + p) : p
}

function hm (ts) {
  const d = new Date(Number(ts) || 0)
  const pad = (n) => (n < 10 ? '0' : '') + n
  return pad(d.getHours()) + ':' + pad(d.getMinutes())
}

/** 压缩连续同类（同 part+side 相邻计数），保留首末时间与顺序。 */
function compact (facts) {
  const out = []
  for (const f of facts) {
    const last = out[out.length - 1]
    if (last && last.part === f.part && last.side === f.side) { last.n++; last.end = f.ts; continue }
    out.push({ part: f.part, side: f.side, n: 1, start: f.ts, end: f.ts, type: f.type })
  }
  return out
}

/**
 * 生成注入块。question 用于按问取事（哪只手→强调侧别；顺序→保序列表）。
 * 无时窗内事实返回 ''（不占预算、不虚构）；有过期事实也不提（不编造位置）。
 */
function block (wsDir, o) {
  const x = o || {}
  let facts = recent(wsDir, { now: x.now, winMs: x.winMs })
  if (!facts.length) return ''
  const group=loadDoc(wsDir).groups.at(-1)
  if(group)facts=facts.filter(f=>f.groupId===group.id)
  if(!facts.length)return ''
  const q = String(x.question || '')
  const wantsSide = /哪只|哪一手|左右手|哪边|哪只手/.test(q)
  const wantsOrder = /顺序|先后|然后|接着|第[一二三]次/.test(q)
  const rows = compact(facts).map((c) => {
    const name = displayOf(c)
    const n = c.n > 1 ? '×' + c.n : ''
    const t = c.start === c.end ? hm(c.start) : hm(c.start) + '~' + hm(c.end)
    return `- ${t} ${name}${n}（${c.type === 'tap' ? '点了一下' : c.type}）`
  })
  let head = '【最近被碰的地方（真实感知记录，回答相关问题时如实引用）】'
  if (wantsSide) head = '【最近被碰的地方（含左右侧别，如实回答是哪一边）】'
  if (wantsOrder) head = '【最近被碰的地方（按发生顺序）】'
  const counts=group?Object.entries(group.counts).map(([key,n])=>{const [part,side]=key.split(':');return displayOf({part,side})+' '+n+'次'}).join('；'):''
  const summary=group?'\n本段边界：相邻触摸不超过90秒、全段不超过5分钟（'+hm(group.start)+'~'+hm(group.end)+'）；本段'+(group.exact?'准确总计':'至少记录')+group.total+'次。分部位计数：'+counts+'。\n明细仅保留最新'+facts.length+'笔，'+(group.total>facts.length?'前'+(group.total-facts.length)+'笔已汇总，完整早期顺序不可恢复；以下只表示尾段顺序。':'以下为本段完整顺序。'):'\n旧格式仅保留了'+facts.length+'笔明细，完整总数及是否截断未知，不能把它当本段总数。'
  const provenance='\n来源：'+[...new Set(facts.map(f=>f.source))].join('、')+'；'+(facts.some(f=>f.uncertain)?'含BB近似命中，相关部位只能按估计表述；':'')+'模糊部位/unknown侧别不推断，左右是角色身体侧别，不是屏幕侧别。'
  const foot = '\n（这是命中记录，不是你的猜测：仅能按本段覆盖范围回答，未记录不等于从未碰过。原始时间到期后退出，不因提问续期。反应/播放失败不删除触点；表达自然，不用复述清单腔。）'
  return head + summary+'\n'+ rows.join('\n')+provenance + foot
}

module.exports = {
  noteFact, recent, markPlayed, clear, block,
  MAX_FACTS, DEFAULT_WINDOW, GROUP_GAP, GROUP_SPAN, displayOf, compact, _load: load
}
