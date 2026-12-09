'use strict'
/**
 * 0.75.8 家具系统 v2 —— 3D 资产版（莱莎2 本体提取）。
 * 主人原话：「我需要的是，莱莎想要躺下的时候可以真正睡着的床，不是这种床，
 *   坐下的时候可以自己选择坐沙发还是坐卡片，可以找找3d的……需要锁定到副屏的右下角」
 *
 * 资产链：Atelier Ryza 2 本体（E:\steam）→ VitaSmith/gust_pak 解包 s01_i_atelier（工房）
 *   → gust_elixir → obj-S01-I-ATELIER-SOFA-01/SOFA-02/BED-01 G1M → gust_stuff 转 glTF
 *   → app/src/renderer/overlay/assets/furn3d/（渲染层 three.js 正交相机渲染）。
 * 本模块只做「布局」纯计算（不 require electron，普通 node 可单测）：
 *  · 选屏：副屏优先（没有副屏退主屏）
 *  · 摆放：右下角锚定——沙发贴最右（0.79.0 床下线后独占）
 *  · 锚点：spotX（走过去站的 x）+ seatTop（坐姿「座位面」全局限 y），
 *    行为层用 seatTop + 0.37*舞台高算坐姿锚点——与坐卡片同一套数学。
 * 尺寸按 petScale 缩放；3D 模型在渲染层按包围盒自适应 fit 到矩形内，矩形只定
 * 「家具多大、站哪、坐多高」。
 */
const KINDS = {
  /* 0.79.0 床下线（主人 11-17 真机反馈：「床看着也维和」）——打盹/真睡全部迁到沙发。
   * 沙发按角色真实身高重定尺寸（不再拍估值）：角色身高 = STAGE_H 520 × petScale，
   * 按真人比例（身高 1.6m：双人沙发宽 1.7m / 总高 0.85m / 座面 0.42m）：
   *   宽 ≈ 520×1.06 ≈ 550 · 高 ≈ 520×0.53 ≈ 275 · 座面 ≈ 520×0.26 ≈ 135
   * （0.75.8 旧值 340×150/座 64 = 角色的 29%，真机实锤「跟角色大小不匹配」。） */
  sofa: { name: '沙发', w: 550, h: 275, seatH: 135, act: 'sit' }
}

/** 副屏优先选一块屏（没有副屏退主屏；没有屏返回 null） */
function pickDisplay (screen) {
  try {
    const all = screen.getAllDisplays()
    if (!all.length) return null
    const primary = screen.getPrimaryDisplay()
    const secondary = all.filter((d) => d.id !== primary.id)
    return secondary.length ? secondary[0] : primary
  } catch { return null }
}

/**
 * 在一块屏的工作区右下角摆一套家具。
 * 返回 [{ id, kind, name, x, y, w, h, spotX, seatTop }]（全局 DIP 坐标）：
 *  · x/y/w/h  = 渲染层矩形（y 是家具顶边；渲染层 3D canvas 铺满矩形）
 *  · spotX    = 她走过去时身体锚点的 x（家具水平中点）
 *  · seatTop  = 坐姿「座位面」的全局 y（沙发=座垫面；床=床垫面偏下，坐床沿）
 */
function layoutFor (display, scale) {
  if (!display || !display.workArea) return []
  const s = Number(scale) > 0 ? Number(scale) : 1
  const wa = display.workArea
  const floorY = wa.y + wa.height // 地面 = 工作区底边
  const items = []
  // 沙发：右下角锚定（0.79.0 床下线后沙发独占原床的位置；右缘留 30*s 呼吸位）
  {
    const k = KINDS.sofa
    const w = Math.round(k.w * s)
    const h = Math.round(k.h * s)
    const cx = Math.round(wa.x + wa.width - w / 2 - Math.round(30 * s))
    items.push({
      id: 'sofa', kind: 'sofa', name: k.name,
      x: cx - Math.round(w / 2), y: floorY - h, w, h,
      spotX: cx,
      seatTop: floorY - Math.round(k.seatH * s)
    })
  }
  return items
}

module.exports = { KINDS, pickDisplay, layoutFor }
