'use strict'
/**
 * parts — 身体部位统一命名与触摸事件摘要（B 任务书 §5，0.94.0）
 *
 * ── 为什么要有这个 ──────────────────────────────────────────────
 * 触摸链从渲染层命中到语音、内心账本、聊天注入各走各的字符串：
 * breast/weast/arm_l/arm_r/hand/leg 是历史名，BB 包围盒只有 6 个槽，
 * 合并窗口把「先碰右脚又点小腿」压成「碰了你的腿 ×2」——部位感知是假的。
 * 本模块是**唯一命名表**：十一类 canonical part + 双侧 side + 旧名兼容映射 +
 * 保序合并摘要。渲染层命中、宿主上报、所有消费者都从这里取名字。
 *
 * 语义红线：胸/私密区域只做中性、非露骨的触碰识别（角色化回应：惊讶/躲闪/
 * 提醒边界）；部位≠好感奖励，本模块不做任何数值结算。
 */

/* ---------------- 十一类 canonical part（+ 2 个历史泛称的兼容位） ---------------- */

const CANON_PARTS = [
  'head', 'face', 'chest', 'arm', 'shoulder', 'palm',
  'waist', 'private_area', 'thigh', 'calf', 'foot'
]
/** 历史泛称：不再新增，仅消费旧事件与 VRM 命中 */
const LEGACY_PARTS = ['body', 'leg']
const KNOWN_PARTS = CANON_PARTS.concat(LEGACY_PARTS)

const SIDES = ['left', 'right', 'unknown']

/** 旧名/别名 → {part, side}（兼容映射：消费端统一 normalize，别各自手写一张表） */
const LEGACY_MAP = {
  head: { part: 'head', side: 'unknown' },
  body: { part: 'body', side: 'unknown' },
  breast: { part: 'chest', side: 'unknown' },
  weast: { part: 'waist', side: 'unknown' },
  arm_l: { part: 'arm', side: 'left' },
  arm_r: { part: 'arm', side: 'right' },
  hand: { part: 'palm', side: 'unknown' },
  leg: { part: 'leg', side: 'unknown' } // 历史泛称：边界不确定就保留泛称，不乱猜成大腿
}

/** 展示名（合并摘要/告知用） */
const DISPLAY = {
  head: '头', face: '脸', chest: '胸', arm: '手臂', shoulder: '肩', palm: '手',
  waist: '腰', private_area: '私密部位', thigh: '大腿', calf: '小腿', foot: '脚',
  body: '身体', leg: '腿'
}
const SIDE_DISPLAY = { left: '左', right: '右', unknown: '' }

/** 部位/事件 → 情绪动作分级（沿用 0.24.0 的分级语义，扩充到十一类）。
 *  摸头=安抚；手臂/肩/手=轻戳；胸/腰/私密=边界提醒（不添暴露演出）；
 *  大腿/小腿/脚=轻戳。 */
const TOUCH_ACTION = {
  head: 'pet', palm: 'pet', face: 'poke',
  arm: 'poke', shoulder: 'poke', thigh: 'poke', calf: 'poke', foot: 'poke',
  chest: 'invade', waist: 'invade', private_area: 'invade',
  body: 'poke', leg: 'poke'
}

/** 归一：任意历史名 → {part, side}；未知部位原样保留并标 unknown side（不乱猜） */
function normalize (raw) {
  const key = String(raw || '').trim()
  if (!key) return null
  const hit = LEGACY_MAP[key]
  if (hit) return { part: hit.part, side: hit.side, legacy: key !== hit.part }
  // 已是 canonical（或带 side 后缀 "foot:right"）
  const m = /^(.+):(left|right|unknown)$/.exec(key)
  const part = m ? m[1] : key
  const side = m ? m[2] : 'unknown'
  if (!KNOWN_PARTS.includes(part)) return { part: key, side: 'unknown', unknown: true }
  return { part, side, legacy: false }
}

function keyOf (part, side) {
  const n = typeof part === 'object' ? part : normalize(part)
  if (!n) return ''
  return n.side && n.side !== 'unknown' ? n.part + ':' + n.side : n.part
}

/** 展示名：foot:right → 「右脚」 */
function displayOf (part, side) {
  const n = typeof part === 'object' ? part : normalize(part)
  if (!n) return String(part || '')
  if (n.unknown) return n.part
  return SIDE_DISPLAY[n.side] + (DISPLAY[n.part] || n.part)
}

/* ---------------- 事件合并（保序 + 去重 + 部位保真） ---------------- */

/**
 * 合并一次触摸窗口的事件序列。
 * @param {Array<{eventId?:string, part:string, side?:string, ts?:number, type?:string}>} events
 *   时间序。eventId 相同的事件只算一次（重复上报去重）。
 * @returns {{summary:string, counts:Array<{key:string, display:string, n:number}>, dropped:number}}
 *   summary 形如「先碰了右脚，又点了小腿（×2）」——保序、部位保真、不把脚写成腿。
 */
function mergeTouches (events) {
  const list = Array.isArray(events) ? events : []
  const seen = new Set()
  const seq = []
  let dropped = 0
  for (const e of list) {
    if (!e) continue
    const id = e.eventId != null ? String(e.eventId) : ''
    if (id) {
      if (seen.has(id)) { dropped++; continue }
      seen.add(id)
    }
    let n = normalize(e.part)
    if (!n) continue
    /* 0.94.1 F04：渲染层真实协议是对象 {part, side}，side 是独立字段——
       0.94.0 只 normalize(p.part)，side 恒 unknown，左右脚被并成「脚（×2）」。
       part 自带 side 后缀（"foot:right"）时以后缀为准（键内信息更具体）。 */
    if ((n.side === 'unknown' || !n.side) && (e.side === 'left' || e.side === 'right')) {
      n = { part: n.part, side: e.side, legacy: n.legacy, unknown: n.unknown }
    }
    seq.push({ key: keyOf(n), display: displayOf(n), type: String(e.type || 'tap') })
  }
  // 连续同类合并计数，跨类保持先后（保序摘要）
  const counts = []
  for (const item of seq) {
    const last = counts[counts.length - 1]
    if (last && last.key === item.key) last.n++
    else counts.push({ key: item.key, display: item.display, n: 1 })
  }
  const summary = counts
    .map((c, i) => (i === 0 ? '碰了' : '又碰了') + c.display + (c.n > 1 ? '（×' + c.n + '）' : ''))
    .join('，')
  return { summary, counts, dropped, total: seq.length }
}

module.exports = {
  CANON_PARTS, LEGACY_PARTS, KNOWN_PARTS, SIDES, LEGACY_MAP, DISPLAY, TOUCH_ACTION,
  normalize, keyOf, displayOf, mergeTouches
}
