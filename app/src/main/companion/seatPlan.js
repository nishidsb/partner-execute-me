'use strict'
/**
 * seatPlan —— 沙发/小屏/候选座位的统一 DIP 布局规划（0.90.0 DC 任务书 D）
 *
 * 11-18 实锤：小屏与沙发各自算坐标，同屏右下有重叠条件；自主选卡还读到了
 * 前一个 try 块作用域里的显示器变量（pet.js tryFurnitureVisit，静默兜底掩盖）。
 *
 * 本模块只做**纯计算**（零 electron 依赖，node:test 直测）：
 *  · sofaRect   —— 与 furniture.layoutFor 同一套数学（单一出处是 furniture.KINDS.sofa）
 *  · stagePos   —— 小屏位置：默认右下 → 与沙发重叠时**优先并排**（沙发左侧）→
 *                  放不下试上方 → 都不行退回默认并说明原因
 *  · seatCheck  —— 座位有效性：座位锚点周围的角色可见区不被小屏遮挡、不出屏
 *  · pickSeat   —— 候选裁决：可见且过遮挡检查的沙发/卡片优先，都不合格给明确的
 *                  「没有合格座位」+ 回退原因（绝不静默落到看不见的地方）
 *
 * 坐标口径：全局 DIP（Electron display.bounds/workArea 同源）；y 是矩形顶边。
 */

/** 角色可见区（坐姿锚点周围）：宽=舞台高×1.06（沙发同源比例），高=舞台高×0.62 */
const CHAR_W_RATIO = 1.06
const CHAR_H_RATIO = 0.62

function sofaRectOf (workArea, scale) {
  if (!workArea) return null
  const s = Number(scale) > 0 ? Number(scale) : 1
  const k = { w: 550, h: 275, edge: 30 } // 与 furniture.KINDS.sofa / layoutFor 保持同源
  const w = Math.round(k.w * s)
  const h = Math.round(k.h * s)
  const cx = Math.round(workArea.x + workArea.width - w / 2 - Math.round(k.edge * s))
  return { x: cx - Math.round(w / 2), y: workArea.y + workArea.height - h, w, h }
}

function overlap (a, b) {
  if (!a || !b) return false
  return a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h
}

/**
 * 小屏该放哪。优先级：默认位（不挡沙发）→ 沙发左侧并排 → 沙发上方 → 默认位+让步说明。
 * @returns {{ x, y, mode:'default'|'beside'|'above'|'fallback', why }}
 */
function stagePos (workArea, petPos, sofa, stageW, stageH) {
  if (!workArea) return { x: 0, y: 0, mode: 'fallback', why: 'no-workarea' }
  const W = Math.round(Number(stageW) || 380)
  const H = Math.round(Number(stageH) || 300)
  const clamp = (p) => ({
    x: Math.min(Math.max(workArea.x, Math.round(p.x)), workArea.x + workArea.width - W - 12),
    y: Math.min(Math.max(workArea.y, Math.round(p.y)), workArea.y + workArea.height - H - 12)
  })
  const rectOf = (p) => ({ x: p.x, y: p.y, w: W, h: H }) // clamp 只算坐标；重叠判定必须带尺寸
  // 基准位：主人记忆位（petPos）右侧贴；没有就用右下惯例
  const base = petPos && Number.isFinite(petPos.x) && Number.isFinite(petPos.y)
    ? clamp({ x: petPos.x + 220, y: petPos.y - H + 80 })
    : clamp({ x: workArea.x + workArea.width - W - 24, y: workArea.y + workArea.height - H - 120 })
  const baseRect = rectOf(base)
  if (!sofa || !overlap(baseRect, sofa)) {
    return { ...base, mode: 'default', why: sofa ? 'no-overlap' : 'no-sofa' }
  }
  // 并排：沙发左侧，间隙 24，垂直对齐沙发底边（像坐在沙发旁边的桌上）
  const beside = clamp({ x: sofa.x - W - 24, y: sofa.y + sofa.h - H })
  if (beside.x >= workArea.x + 12 && !overlap(rectOf(beside), sofa)) {
    return { ...beside, mode: 'beside', why: 'sofa-overlap→beside' }
  }
  // 上方：贴沙发顶，留 16
  const above = clamp({ x: Math.min(Math.max(workArea.x, sofa.x + sofa.w - W), workArea.x + workArea.width - W - 12), y: sofa.y - H - 16 })
  if (above.y >= workArea.y + 12 && !overlap(rectOf(above), sofa)) {
    return { ...above, mode: 'above', why: 'sofa-overlap→above' }
  }
  // 都不行：保留默认位并写明让步原因（可解释 > 假装没重叠）
  return { ...base, mode: 'fallback', why: 'no-room-beside-or-above' }
}

/**
 * 座位有效性：座位锚点周围的角色可见区（以 anchor 为底边中点向上）不被小屏遮挡、不出工作区。
 * @param item { x, y, w, h } 家具/卡片矩形（卡片 y=顶边）
 * @param anchorX/anchorY 坐姿锚点（pet.js 同款：卡片/家具顶边或 seatTop 数学）
 */
function seatCheck (item, stageRect, workArea, scale, anchor) {
  if (!item) return { ok: false, why: 'no-item' }
  const s = Number(scale) > 0 ? Number(scale) : 1
  const stH = 520 * s
  const cw = Math.round(stH * CHAR_W_RATIO)
  const ch = Math.round(stH * CHAR_H_RATIO)
  const ax = Number.isFinite(anchor && anchor.x) ? anchor.x : item.x + item.w / 2
  const ay = Number.isFinite(anchor && anchor.y) ? anchor.y : item.y
  const vis = { x: Math.round(ax - cw / 2), y: Math.round(ay - ch), w: cw, h: ch }
  if (overlap(vis, stageRect)) return { ok: false, why: 'stage-overlap', visRect: vis }
  if (workArea) {
    if (vis.x < workArea.x - 4 || vis.x + vis.w > workArea.x + workArea.width + 4) {
      return { ok: false, why: 'out-of-workarea-x', visRect: vis }
    }
    if (vis.y < workArea.y - 4) return { ok: false, why: 'out-of-workarea-y', visRect: vis }
  }
  return { ok: true, why: '', visRect: vis }
}

/**
 * 候选座位裁决（顺序即优先级，全部给明确原因）：
 * 沙发（可见+过检）→ 卡片逐个（可见+过检+不是上一张）→ 明确「没有合格座位」。
 * @returns {{ kind:'sofa'|'card'|'none', item?, name?, why }}
 */
function pickSeat ({ sofa, cards, stageRect, workArea, scale, anchorOf, lastCardId }) {
  if (sofa) {
    const c = seatCheck(sofa, stageRect, workArea, scale, anchorOf ? anchorOf(sofa) : null)
    if (c.ok) return { kind: 'sofa', item: sofa, name: sofa.name || '沙发', why: 'sofa-ok' }
    if (c.why === 'stage-overlap') log2('沙发被小屏挡住：' + JSON.stringify(c.visRect))
  }
  for (const card of Array.isArray(cards) ? cards : []) {
    if (lastCardId && String(card.id) === String(lastCardId)) continue
    const c = seatCheck(card, stageRect, workArea, scale, anchorOf ? anchorOf(card) : null)
    if (c.ok) return { kind: 'card', item: card, name: card.name || card.id || '卡片', why: 'card-ok' }
  }
  return { kind: 'none', why: sofa ? 'all-seats-blocked-or-invisible' : 'no-visible-seat' }
}

/**
 * 与沙发矩形重叠的卡片不是可坐座位（0.92.2，11-18 真机实锤）：
 * 沙发的 3D 画布占了这个视觉空间，坐在叠进去的卡片顶边上，观感=「悬在沙发
 * 靠背上」——boot 默认坐下选中 WorkBuddy 卡片实锤（卡片矩形完全落在沙发矩形内）。
 * @param cards 候选卡片（x/y/w/h 全局 DIP）
 * @param sofa 沙发矩形（furnitureLayout 同源）；null = 家具关/降级，原样返回
 * @returns 过滤后的数组；矩形不完整的卡片保守保留（不误杀）
 */
function filterSofaClash (cards, sofa) {
  const list = Array.isArray(cards) ? cards : []
  if (!sofa) return list
  return list.filter((c) => {
    const r = { x: Number(c && c.x), y: Number(c && c.y), w: Number(c && c.w), h: Number(c && c.h) }
    if (![r.x, r.y, r.w, r.h].every(Number.isFinite)) return true
    return !overlap(r, sofa)
  })
}

function log2 () { /* 纯模块不打日志；裁决结果由调用方落账 */ }

module.exports = { CHAR_W_RATIO, CHAR_H_RATIO, sofaRectOf, overlap, stagePos, seatCheck, pickSeat, filterSofaClash }
