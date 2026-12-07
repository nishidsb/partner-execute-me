'use strict'
/* 触摸反应表（0.95.0 触摸专项返工 F3；0.95.1 肢体部位身体反应升级），UMD 双端
 *
 * 现场失败 1（0.95.0 返工起因）：腿/手被点时播「摸肚子」——旧 onTapHook/playTouchMotion
 * 在目标动作不存在时 `anims.find(x => /motion_touch/i)` 任意兜底。
 * 现场失败 2（TOUCH-POST-RESTART-ACCEPTANCE-20261120.md §3）：0.95.0 真机 14 连摸，
 * 脚/大腿/手掌只回表情轨眨眼（no-verified-anim:*），用户判为缺陷：肢体要有身体动作。
 *
 * 0.95.1 取证（推翻「除 001~008 外无触摸素材」的旧假设）：
 *   - gesture.json 官方语义目录（spine-words.js SPINE_GROUP_CATALOG sit 段）：
 *     grp_i_01 左脚晃荡(motion_add_I_001/002)、grp_j_01 右脚晃荡(J_001/002)、
 *     grp_c_01 双脚晃荡(C_001/004/006/007)、grp_c_03 膝盖开合(C_003)、
 *     grp_fg_029 展示双掌慌张摆动(F_017)、grp_fg_028 展示双掌挥手(F_016)；
 *   - headless 帧图取证 tools/touch-anim-sheet.js → captures/touch-anim-sheet-*.png：
 *     上述动作在 0005_01/0001_01 双骨架可见肢体运动；008 渲染为双手上举伸懒腰，
 *     非触摸反应——维持禁用。
 *   - 手臂 005/006 帧图语义存疑（005 偏胸前），维持 recorded，真机目视挂 TR06/A37。
 *
 * 分级：
 *   recorded = BB 时代按部位录制的专属动作（现场未报错位的四处）
 *   labeled  = 官方 gesture.json 语义标签选出的部位对应动作 + 帧图取证（0.95.1）
 *   - face/shoulder 仍无合格素材 → 中性轻反馈（表情轨），不借播任何 motion_*；
 *   - 动作缺失/播放失败返回 suppress，感知事件照样上报（缺动作不缺感知）。
 */
;(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory()
  else root.RyzaTouchReactions = factory()
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict'

  /* 按部位录制的专属动作（BB 时代 0.24.0 录制；现场未报错位的四处）。
   * confidence: 'recorded' = 有按部位录制出处，未经本轮目视复核（如实标注）。 */
  const PART_ANIMS = {
    head: { anims: ['motion_touch_A_001_active', 'motion_touch_A_002_active'], confidence: 'recorded' },
    chest: { anims: ['motion_touch_A_003_active'], confidence: 'recorded' },
    waist: { anims: ['motion_touch_A_007_active'], confidence: 'recorded' },
    arm: {
      left: { anims: ['motion_touch_A_005_active'], confidence: 'recorded' },
      right: { anims: ['motion_touch_A_006_active'], confidence: 'recorded' },
      unknown: { anims: ['motion_touch_A_005_active'], confidence: 'recorded' }
    },
    // 0.95.1 labeled 级（gesture.json 官方语义标签 + 帧图取证，见文件头）：
    // 脚/小腿 → 晃脚族按侧映射（左 I 右 J，未指明 C 双脚）；大腿 → 膝盖开合；
    // 手掌 → 亮掌摆动族。全是 motion_add 叠加层，resolve 返回高轨（track 3）。
    foot: {
      left: { anims: ['motion_add_I_001_active', 'motion_add_I_002_active'], confidence: 'labeled' },
      right: { anims: ['motion_add_J_001_active', 'motion_add_J_002_active'], confidence: 'labeled' },
      unknown: { anims: ['motion_add_C_001_active', 'motion_add_C_004_active'], confidence: 'labeled' }
    },
    calf: {
      left: { anims: ['motion_add_I_001_active', 'motion_add_I_002_active'], confidence: 'labeled' },
      right: { anims: ['motion_add_J_001_active', 'motion_add_J_002_active'], confidence: 'labeled' },
      unknown: { anims: ['motion_add_C_001_active', 'motion_add_C_004_active'], confidence: 'labeled' }
    },
    thigh: { anims: ['motion_add_C_003_active', 'motion_add_C_002_active'], confidence: 'labeled' },
    palm: { anims: ['motion_add_F_017_active', 'motion_add_F_016_active', 'motion_add_F_026_active'], confidence: 'labeled' }
    // body（旧泛称）的 004 在现场被用户描述为「摸肚子」——对十一类部位一律不再
    // 借播；仅当命中真返回 unknown 泛身位时允许（见 resolve 的 body 分支）。
  }

  /** 中性反馈：表情轨眨眼（不占身体轨、不演错误部位）。 */
  const NEUTRAL_RE = /^(facial_eye_00\d_active|facial_add_blush_00[12]_on)$/i

  /** 旧名 → canonical（协议入口归一，parts.js 同款映射）。leg/body 不映射成
   *  其他部位——缺素材就中性，绝不借播错误部位的动作。 */
  const LEGACY = { breast: 'chest', weast: 'waist', hand: 'palm' }
  function canon (part, side) {
    let p = String(part || '')
    let s = side === 'left' || side === 'right' ? side : 'unknown'
    if (p === 'arm_l') { p = 'arm'; s = 'left' }
    else if (p === 'arm_r') { p = 'arm'; s = 'right' }
    else if (LEGACY[p]) p = LEGACY[p]
    return { part: p, side: s }
  }

  /**
   * 裁决某次命中的反馈。
   * @param part canonical 部位（parts.js 十一类 + 旧名 breast/weast/arm_l/arm_r/body）
   * @param side 'left'|'right'|'unknown'
   * @param animNames 当前骨架可用动画名数组（真实存在才返回，不虚构）
   * @returns {null|{kind:'anim',track:number,name:string,confidence:string,why:string}|
   *              {kind:'neutral',track:5,name:string,why:string}|
   *              {kind:'suppress',why:string}}
   *   kind=anim     身体轨触摸动作（recorded=按部位录制 / labeled=官方语义标签+帧图取证）
   *                 motion_add_* → 轨 3 叠加层；motion_touch_* → 轨 0 基础层
   *   kind=neutral  表情轨轻反馈（眨眼/脸红）
   *   kind=suppress 抑制（连中性表情都找不到）——感知不丢，反馈如实标抑制
   */
  function resolve (part, side, animNames) {
    const anims = Array.isArray(animNames) ? animNames : []
    const has = (n) => anims.indexOf(n) !== -1
    const c2 = canon(part, side)
    part = c2.part; side = c2.side
    const cfg = PART_ANIMS[part]
    if (cfg) {
      const perSide = side && cfg[side] ? cfg[side] : cfg
      const list = (perSide && perSide.anims) || cfg.anims || []
      const name = list.find(has)
      if (name) {
        // motion_add 叠加层走高轨叠在 idle 上（生产手势链同款轨 3 主手势位）；
        // motion_touch 基础层全身替换走轨 0 接回 idle。
        const track = /^motion_add_/.test(name) ? 3 : 0
        const conf = (perSide && perSide.confidence) || cfg.confidence || 'recorded'
        return { kind: 'anim', track, name, confidence: conf, why: conf + '-for-' + part + (side && side !== 'unknown' ? ':' + side : '') }
      }
      // 专属动作不在当前骨架：降中性，绝不借播别的 motion_touch
    }
    // body 泛称（旧协议兼容入口）：004 是它的录制动作，但现场反馈其观感近似摸肚子；
    // 命中裁决 0.94.1 起不会返回 body（背景返回 null、部位都有归属）——
    // 只有旧版手机链显式传 body 时才走到这。同样先试专属，再中性。
    if (part === 'body') {
      if (has('motion_touch_A_004_active')) return { kind: 'anim', track: 0, name: 'motion_touch_A_004_active', why: 'recorded-for-body' }
    }
    // 中性轻反馈：表情轨眨眼/脸红（语义中性，不指向任何部位）
    const neutral = anims.find((n) => NEUTRAL_RE.test(n))
    if (neutral) return { kind: 'neutral', track: 5, name: neutral, why: 'no-verified-anim:' + part }
    return { kind: 'suppress', why: 'no-anim-at-all:' + part }
  }

  /** 供验收/审计：这张表启用了哪些动作、证据等级 */
  function table () {
    const out = {}
    for (const k of Object.keys(PART_ANIMS)) {
      const c = PART_ANIMS[k]
    out[k] = c.anims
      ? { anims: c.anims, confidence: c.confidence }
      : { left: c.left && c.left.anims, right: c.right && c.right.anims, confidence: c.confidence || (c.left && c.left.confidence) || 'recorded' }
    }
    return out
  }

  function verified (animName, part) {
    const c = PART_ANIMS[part]
    if (!c) return false
    const all = [].concat(c.anims || [], (c.left && c.left.anims) || [], (c.right && c.right.anims) || [])
    return all.indexOf(animName) !== -1
  }

  return { resolve, table, verified, NEUTRAL_RE, PART_ANIMS }
})
