'use strict'
/**
 * spine-parts — 触摸命中区域派生与命中裁决（B 任务书 §5.2，0.94.0）
 *
 * ── 为什么要有这个 ──────────────────────────────────────────────
 * 骨架自带 BB 包围盒只有 6 个槽（head/body/arm_L/arm_R/weast/breast），
 * 十一部分覆盖缺脸/肩/手/腰细分/大腿/小腿/脚。本模块是**唯一权威实现**：
 *   · 骨架坐标系的区域派生（BB 槽优先，缺失部位用骨骼锚点/附件多边形补）
 *   · 命中裁决：多区域重叠时**取绘制顺序最靠后（最靠近观察者）的可见层**——
 *     最小面积不总是正确遮挡答案（手臂挡住胸、手掌放在腿上，都该命中近层）；
 *   · 透明背景/屏外/被完全遮挡处无穿透命中（区域本身不存在就不会命中）。
 * 渲染层（overlay/pet.js）与取证 harness（tools/touch-hit-dump*）共用这一份，
 * 不许再出现第二套坐标换算。
 *
 * 坐标系：spine 世界坐标（y 向上）。屏幕→骨架的换算由调用方（pet.js 的
 * screenToSkeletonWorld）负责；本模块只吃骨架坐标。
 */
;(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory()
  else root.RyzaSpineParts = factory()
})(typeof self !== 'undefined' ? self : this, function () {
  /* ---------------- 区域配置（骨架派生声明） ----------------
   * 证据来源：tools/touch-hit-dump（0.94.0，0001_01 皮肤 idle 实测）：
   *   · BB_* 是隐形哨兵槽（绘制序 86~91，永远最后画）——它们不是视觉层，
   *     只能当「没有视觉命中时的兜底」，且兜底里取最小面积；
   *   · 视觉层=部件 mesh（0~80）：palm=001_arm_L_060/002_arm_R_060（手画在臂链最后），
   *     face=face_* 部件（42~66），thigh=0*_leg_*_010（22/23），calf=0*_leg_*_020（25/26）；
   *   · 视觉命中优先于 BB 兜底（手臂挡住胸 → 命中可见近层的手，不是胸）；
   *   · private_area 特判穿透服装（隔着短裤也要认），优先级最高。 */

  const SLOT_REGIONS = [
    { part: 'head', side: 'unknown', re: /^BB_head$/, source: 'bb', kind: 'bb' },
    { part: 'face', side: 'unknown', re: /face_(nose|mouth|eyewhite|pale|sweat|tang|cheek|eyebrow)/, source: 'slot', kind: 'visual' },
    // BB_breast 在 0001_01 上实测长歪（质心落在右肩，touch-hit-dump.json 证据）——
    // 胸部改用骨骼派生（neck→waist 0.32），BB_breast 不再作为 chest 区域
    { part: 'waist', side: 'unknown', re: /^BB_weast$/, source: 'bb', kind: 'bb' },
    // 0.95.0 F6（独立标注实证）：060_weast 是腰部服装可见 mesh（slotOrder 21）——
    // 此前腰只有 BB_weast 哨兵兜底，短裤上沿的点击会漏进 BB_body
    { part: 'waist', side: 'unknown', re: /^0\d+_weast$/, source: 'slot', kind: 'visual' },
    { part: 'arm', side: 'left', re: /^BB_arm_L$/, source: 'bb', kind: 'bb' },
    { part: 'arm', side: 'right', re: /^BB_arm_R$/, source: 'bb', kind: 'bb' },
    { part: 'palm', side: 'left', re: /^0\d+_arm_L_060$/, source: 'slot', kind: 'visual' },
    { part: 'palm', side: 'right', re: /^0\d+_arm_R_060$/, source: 'slot', kind: 'visual' },
    { part: 'thigh', side: 'left', re: /^0\d+_leg_L_010$/, source: 'slot', kind: 'visual' },
    { part: 'thigh', side: 'right', re: /^0\d+_leg_R_010$/, source: 'slot', kind: 'visual' },
    { part: 'calf', side: 'left', re: /^0\d+_leg_L_020$/, source: 'slot', kind: 'visual' },
    { part: 'calf', side: 'right', re: /^0\d+_leg_R_020$/, source: 'slot', kind: 'visual' },
    { part: 'foot', side: 'unknown', re: /^shoe$/i, source: 'slot', kind: 'visual' },
    { part: 'body', side: 'unknown', re: /^BB_body$/, source: 'bb', kind: 'bb' }
  ]

  /** 骨骼锚点区域（附件缺失/不存在的部位补位）。
   *  锚点全部来自 0001_01 idle 实测骨骼坐标（touch-hit-dump.json）：
   *  脚=腿链最低骨 leg_*_A5（坐姿/站姿都随动画更新）；private=两髋之间偏下。
   *  kind: 'visual'（参与视觉层裁决）| 'private'（穿透服装特判）。
   *  0.94.1 F05：z 不再无条件置顶——继承「可见覆盖层」的绘制序（见 deriveRegions）。
   *  vis=该部位的可见覆盖 slot 正则（证据：0001_01 实测手臂 mesh 全挂在 arm_L/arm_R
   *  主骨上、不在 A2/A3/A4 子链——骨链推断覆盖不到，必须显式声明覆盖层）。 */
  const BONE_REGIONS = [
    { part: 'foot', side: 'left', anchor: 'leg_L_A5', r: 0.05, kind: 'visual', vis: /shoe|leg_L_\d/i },
    { part: 'foot', side: 'right', anchor: 'leg_R_A5', r: 0.05, kind: 'visual', vis: /shoe|leg_R_\d/i },
    { part: 'foot', side: 'unknown', anchor: 'shoe', r: 0.05, kind: 'visual', vis: /shoe/i },
    // 0.95.0 F6：r 0.042→0.05——独立标注实证左掌中心距锚点 178（旧半径 153 覆盖不到）
    { part: 'palm', side: 'left', anchor: 'arm_L_A4', r: 0.05, kind: 'visual', vis: /0\d+_arm_L_\d+|arm_L_\d+/ },
    { part: 'palm', side: 'right', anchor: 'arm_R_A4', r: 0.05, kind: 'visual', vis: /0\d+_arm_R_\d+|arm_R_\d+/ },
    // 0.95.0 F6：肩锚点 shoulder_L/R 实测在锁骨中线（±35,1057），不在可见肩关节——
    // 关节=arm_L/arm_R 骨原点（±254,1073，标注实证），锚点改挂臂根骨；
    // r=0.025：再大就把上臂中段吞进肩（标注实证 ±97 世界单位处是上臂不是肩）
    { part: 'shoulder', side: 'left', anchor: 'arm_L', r: 0.025, kind: 'visual', vis: /arm_L_\d+|BB_arm_L/ },
    { part: 'shoulder', side: 'right', anchor: 'arm_R', r: 0.025, kind: 'visual', vis: /arm_R_\d+|BB_arm_R/ },
    // 0.95.0 F6：大腿骨锚（髋 leg_L/leg_R）——010 槽 mesh 实为整腿裤袜、外侧大腿
    // 上段无覆盖（标注实证 (269,218) 无任何区域包含）。kind=visual（vis 继承腿服装槽
    // z22/23 > weast 服装槽 z21），否则短裤 mesh 和 BB_weast 会把它抢成「腰」。
    // vis 只认编号服装槽——BB_* 是隐形哨兵（z89+），继承它会让手放腿上输给大腿
    { part: 'thigh', side: 'left', anchor: 'leg_L', r: 0.05, kind: 'visual', vis: /0\d+_leg_L/ },
    { part: 'thigh', side: 'right', anchor: 'leg_R', r: 0.05, kind: 'visual', vis: /0\d+_leg_R/ },
    // 0.95.0 F6：小腿骨锚（膝 leg_L_A/leg_R_A）——010 槽 mesh 会把小腿误标成大腿
    // （标注实证 calf:left 被 thigh:left z23 抢走），骨锚 kind=visual 反抢回
    { part: 'calf', side: 'left', anchor: 'leg_L_A', r: 0.045, kind: 'visual', vis: /leg_L.*_0[12]0|shoe/i },
    { part: 'calf', side: 'right', anchor: 'leg_R_A', r: 0.045, kind: 'visual', vis: /leg_R.*_0[12]0|shoe/i },
    // 0.95.0 F6：脸骨锚（rig_face）——face_* 视觉槽只是腮红/汗滴等附加件，
    // 脸中部（眼嘴之间）无覆盖（标注实证），落到 head BB 变成「碰头」
    { part: 'face', side: 'unknown', anchor: 'rig_face', r: 0.018, kind: 'visual', vis: /face_/ },
    { part: 'private_area', side: 'unknown', anchor: 'waist', to: 'leg_R', at: 0.45, r: 0.02, kind: 'private', vis: /BB_body|BB_weast/ },
    { part: 'chest', side: 'unknown', anchor: 'neck', to: 'waist', at: 0.32, r: 0.045, kind: 'bb', vis: /BB_body|BB_head/ }
  ]

  /* ---------------- 几何小料 ---------------- */

  function polyArea (v) {
    let a = 0
    for (let i = 0, j = v.length - 2; i < v.length; j = i, i += 2) a += v[j] * v[i + 1] - v[i] * v[j + 1]
    return Math.abs(a) / 2
  }

  function polyContains (v, x, y) {
    if (!v || v.length < 6) return false
    let inside = false
    for (let i = 0, j = v.length - 2; i < v.length; j = i, i += 2) {
      const xi = v[i], yi = v[i + 1], xj = v[j], yj = v[j + 1]
      if (((yi > y) !== (yj > y)) && (x < (xj - xi) * (y - yi) / (yj - yi) + xi)) inside = !inside
    }
    return inside
  }

  function circleContains (cx, cy, r, x, y) {
    const dx = x - cx, dy = y - cy
    return dx * dx + dy * dy <= r * r
  }

  /** 附件世界顶点（签名兼容 4.3+/4.2：4.3+ 首参是 skeleton） */
  function attachmentVerts (SPINE, skeleton, slot, att) {
    try {
      const POSE43 = !!(skeleton.bones && skeleton.bones.length && skeleton.bones[0].pose)
      const verts = new Array(att.worldVerticesLength)
      if (POSE43) att.computeWorldVertices(skeleton, slot, 0, att.worldVerticesLength, verts, 0, 2)
      else att.computeWorldVertices(slot, 0, att.worldVerticesLength, verts, 0, 2)
      return verts.every(Number.isFinite) ? verts : null
    } catch { return null }
  }

  /** slot 当前附件的世界多边形（mesh/region 通用；boundingBox 亦然） */
  function currentAttachment (slot) {
    if (slot.appliedPose) return slot.appliedPose.attachment
    if (slot.pose) return slot.pose.attachment
    return slot.getAttachment ? slot.getAttachment() : slot.attachment
  }
  function slotPolygon (SPINE, skeleton, slot) {
    const a = currentAttachment(slot)
    if (!a) return null
    if (a.worldVerticesLength) return attachmentVerts(SPINE, skeleton, slot, a)
    try {
      const vertices = new Array(8)
      if (a.sequence && a.sequence.offsets) {
        const p = slot.appliedPose || slot.pose
        const index = p.sequenceIndex < 0 ? a.sequence.setupIndex : p.sequenceIndex
        const offsets = a.sequence.offsets[index]
        if (!offsets) return null
        a.computeWorldVertices(slot, offsets, vertices, 0, 2)
      } else if (a.offset) a.computeWorldVertices(slot, vertices, 0, 2)
      else return null
      return vertices.every(Number.isFinite) ? vertices : null
    } catch { return null }
  }

  /** 骨骼世界坐标（兼容 4.3 pose 包装） */
  function boneWorld (skeleton, name) {
    const b = skeleton.findBone && skeleton.findBone(name)
    if (!b) return null
    const p = b.appliedPose || b.pose || b
    if (!p || !Number.isFinite(p.worldX)) return null
    return { x: p.worldX, y: p.worldY }
  }

  /** slot 当前透明度（兼容 4.2 slot.color / 4.3 pose 包装）：不可见层不派生区域（F05） */
  function slotAlpha (slot) {
    if (!slot) return 1
    const c = (slot.appliedPose && slot.appliedPose.color) || (slot.pose && slot.pose.color) || slot.color
    return (c && Number.isFinite(c.a)) ? c.a : 1
  }

  /** 两根骨是否同链（其一为另一的祖先或自身）——骨锚区域的可见性靠它判断：
   *  锚点骨本身没有可见性概念，但挂在该链上的 slot 有（F05：隐藏的手不命中） */
  function boneRelated (parentOf, slotBoneName, anchorName) {
    if (!slotBoneName || !anchorName) return false
    let cur = slotBoneName
    for (let i = 0; cur && i < 64; i++) {
      if (cur === anchorName) return true
      cur = parentOf.get(cur)
    }
    cur = anchorName
    for (let i = 0; cur && i < 64; i++) {
      if (cur === slotBoneName) return true
      cur = parentOf.get(cur)
    }
    return false
  }

  /* ---------------- 区域派生（当前帧） ---------------- */

  /**
   * 从当前骨架状态派生十一部分区域。
   * @returns {Array<{part, side, source, z, contains(x,y):boolean, poly?|circle?, label}>}
   *   z=绘制序（越大越靠前/越近观察者）。派生不出来的部位**不进列表**（不虚构命中）。
   *
   * 0.94.1 F05（独立验收报告）三处修正：
   *   · z 用当前 drawOrder（动画可以改绘制序），不再用 slots 数组静态序；
   *   · 透明度 ≤0.01 的 slot 不派生（隐藏层不命中）；
   *   · 骨锚区域不再无条件置顶（zTop 哨兵）：z 继承链上相关可见 slot 的绘制序，
   *     整条链都不可见就不派生——手放在腿上命中手（手的绘制序靠后），
   *     隐藏的脚不命中。骨锚圆与可见轮廓的贴合度仍需真机画面证据（延后表 A36）。
   */
  function deriveRegions (SPINE, skeleton, opts) {
    const x = opts || {}
    const out = []
    const slots = skeleton.slots || []
    const drawOrder = skeleton.drawOrder && (skeleton.drawOrder.appliedPose || skeleton.drawOrder.pose) || skeleton.drawOrder
    const order = (Array.isArray(drawOrder) && drawOrder.length) ? drawOrder : slots
    const zOf = new Map()
    order.forEach((s, i) => zOf.set(s, i))
    const H = Math.max(1, Math.abs((x.boundsH) || (skeleton.data && skeleton.data.height) || 800))
    slots.forEach((slot) => {
      const name = (slot.data && slot.data.name) || ''
      const cfg = SLOT_REGIONS.find((r) => r.re.test(name))
      if (!cfg) return
      if (slotAlpha(slot) <= 0.01) return // 0.94.1 F05：不可见层不命中
      const poly = slotPolygon(SPINE, skeleton, slot)
      if (!poly || poly.length < 6) return
      const z = zOf.has(slot) ? zOf.get(slot) : slots.length
      out.push({
        part: cfg.part, side: cfg.side, source: cfg.source, kind: cfg.kind, z,
        poly, label: name,
        contains: (px, py) => polyContains(poly, px, py),
        area: polyArea(poly)
      })
    })
    /* 骨链父名表（供 boneRelated 判断「锚点骨是否被可见 slot 覆盖」） */
    const parentOf = new Map()
    for (const b of (skeleton.bones || [])) {
      const n = (b.data && b.data.name) || ''
      const p = (b.parent && b.parent.data && b.parent.data.name) || ''
      if (n) parentOf.set(n, p)
    }
    for (const cfg of BONE_REGIONS) {
      /* 0.95.0 F6（独立标注实证）：不再因「同名部位已有 slot 区域」跳过骨锚——
         010 槽 mesh 实为整腿裤袜、face_* 槽只是腮红汗滴附加件，slot 区域与骨锚
         圆是**互补覆盖**关系（大腿外侧上段、脸中部只有骨锚能盖住）。
         裁决交给 hitTest 的 kind/z 规则，不在这里提前裁。 */
      const a = boneWorld(skeleton, cfg.anchor)
      if (!a) continue
      /* 可见性门（F05）：cfg.vis 显式声明该部位的可见覆盖层（证据驱动），
         没声明才退回骨链推断；整条链/覆盖层都不可见就不派生（隐藏的手不命中）。 */
      let zBest = -1
      order.forEach((s, i) => {
        if (!currentAttachment(s)) return
        if (slotAlpha(s) <= 0.01) return
        const sn = (s.data && s.data.name) || ''
        const ok = cfg.vis
          ? cfg.vis.test(sn)
          : boneRelated(parentOf, (s.bone && s.bone.data && s.bone.data.name) || '', cfg.anchor)
        if (ok && i > zBest) zBest = i
      })
      if (zBest < 0) continue // 整条链不可见（或骨架里没有相关可见层）→ 不虚构命中
      let cx = a.x, cy = a.y
      if (cfg.to) {
        const b = boneWorld(skeleton, cfg.to)
        if (!b) continue
        cx = a.x + (b.x - a.x) * (cfg.at != null ? cfg.at : 0.5)
        cy = a.y + (b.y - a.y) * (cfg.at != null ? cfg.at : 0.5)
      }
      const r = cfg.r * H
      out.push({
        part: cfg.part, side: cfg.side, source: 'bone', kind: cfg.kind,
        z: cfg.kind === 'private' ? order.length : zBest, // private 走特判裁决，z 只作标记
        circle: { cx, cy, r }, label: cfg.anchor,
        contains: (px, py) => circleContains(cx, cy, r, px, py),
        area: r * r * 3.14159
      })
    }
    return out
  }

  /**
   * 命中裁决（清晰规则，不许含糊）：
   *   1. private_area 特判：命中即返回（隔着服装的私密区域识别——最具体最敏感，
   *      且区域本身就小，不参与大面积误吞）；
   *   2. 视觉层命中（kind='visual'）：绘制序最大（最靠近观察者）优先，同序取面积小；
   *   3. BB 兜底（kind='bb'，隐形哨兵）：没有视觉命中时才生效，多个取面积最小；
   *   4. 什么都没有 → null（背景/屏外/被完全遮挡处不虚构）。
   */
  function hitTest (regions, x, y) {
    const hits = (regions || []).filter((r) => r.contains(x, y))
    if (!hits.length) return null
    const pick = (h) => ({ part: h.part, side: h.side, source: h.source, kind: h.kind, label: h.label, z: h.z, all: hits.length })
    const priv = hits.find((h) => h.kind === 'private')
    if (priv) return pick(priv)
    const visual = hits.filter((h) => h.kind === 'visual')
    if (visual.length) {
      visual.sort((a, b) => (b.z - a.z) || (a.area - b.area))
      return pick(visual[0])
    }
    const bb = hits.filter((h) => h.kind === 'bb')
    bb.sort((a, b) => a.area - b.area)
    return pick(bb[0])
  }

  /** 部位展示名（与 companion/parts.js 的 canonical 名对齐） */
  const DISPLAY = {
    head: '头', face: '脸', chest: '胸', arm: '手臂', shoulder: '肩', palm: '手',
    waist: '腰', private_area: '私密部位', thigh: '大腿', calf: '小腿', foot: '脚',
    body: '身体', leg: '腿'
  }
  const SIDE_DISPLAY = { left: '左', right: '右', unknown: '' }
  function displayOf (part, side) {
    return (SIDE_DISPLAY[side] || '') + (DISPLAY[part] || part)
  }

  /**
   * 屏幕 CSS 坐标 → Spine 骨架世界坐标（唯一权威换算，支持 DPR、videoHeadroom、petScale 与 CSS scaleX(-1) 水平翻转）。
   */
  function screenToWorld ({ cssX, cssY, rect, canvasWidth, canvasHeight, camX = 0, camY = 0, zoom = 1, flipX = false } = {}) {
    if (!rect || !rect.width || !rect.height) return null
    const cw = Number(canvasWidth) > 0 ? Number(canvasWidth) : rect.width
    const ch = Number(canvasHeight) > 0 ? Number(canvasHeight) : rect.height
    const z = Number(zoom) || 1
    const cx = rect.left + rect.width / 2
    const cy = rect.top + rect.height / 2
    const rawDx = cssX - cx
    const dxPx = (flipX ? -rawDx : rawDx) * (cw / rect.width)
    const dyPx = (cssY - cy) * (ch / rect.height)
    return {
      x: (Number(camX) || 0) + dxPx * z,
      y: (Number(camY) || 0) - dyPx * z,
      z: 0
    }
  }

  /**
   * Spine 骨架世界坐标 → 显示画布物理像素坐标（与 screenToWorld 互逆，供 2D 叠层直接在 canvas 像素空间绘制）。
   * 注意：画布本身的 CSS scaleX(-1) 会自动翻转画布显示，故画布内部像素坐标不重复翻转。
   */
  function worldToCanvas ({ wx, wy, canvasWidth, canvasHeight, camX = 0, camY = 0, zoom = 1 } = {}) {
    const cw = Number(canvasWidth) || 1
    const ch = Number(canvasHeight) || 1
    const z = Number(zoom) || 1
    return {
      x: cw / 2 + ((Number(wx) || 0) - (Number(camX) || 0)) / z,
      y: ch / 2 - ((Number(wy) || 0) - (Number(camY) || 0)) / z
    }
  }

  return { SLOT_REGIONS, BONE_REGIONS, deriveRegions, hitTest, polyContains, polyArea, slotPolygon, boneWorld, displayOf, screenToWorld, worldToCanvas }
})
