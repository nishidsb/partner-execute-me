'use strict'
/* Spine 清醒眨眼调度 —— 纯逻辑（时钟/随机源可注入），渲染层 pet.js 只负责真正上骨架
 *
 * 0.91.0（SPINE-BLINK-STABILITY-SOFA-REWORK · A）：
 * - 骨架自带完整眼部动画族：facial_eye_002_active=闭眼贴片（隐藏眼球/眼白/高光＋
 *   闭睫毛），facial_eye_001_active=睁眼。此前清醒分支没有任何眼睑调度，只有打盹
 *   在用闭眼——「清醒不眨眼」缺失在播放调度层，不在资产层。
 * - 眨眼走专用轨 7（高于表情轨 5）：闭眼贴片短促一放，宿主随后清轨回 setup 睁眼；
 *   镜头/眼球注视/口型/身体动作各有自己的控制边界，眨眼只动眼睑槽位。
 * - 打盹/真睡着（宿主 canBlink()=false）绝不眨：睡着的闭眼优先，定时眨眼不许
 *   把睡着的角色睁开来（任务书 A2）。
 * - 调度单例：stop()/start() 走代次，骨架重载/dispose 后旧回调自弃；模块级只保留
 *   一套有效调度（任务书 A3）。时钟与随机源可注入，单测不真等 2~6s。 */
;(function (root) {
  const BLINK_TRACK = 7            // 高于表情轨 5 / 身体轨 0~3
  const CLOSE_ANIM = 'facial_eye_002_active'
  const MIN_GAP_MS = 2200          // 自然眨眼带：2.2~6.2s 一档随机
  const MAX_GAP_MS = 6200
  const CLOSE_MS = 110             // 闭眼保持时长（贴片本身 0 时长，这 110ms 是可见闭合）
  const OPEN_MS = 90               // 清轨混回睁眼的过渡窗

  function createBlinkScheduler (opts) {
    const o = opts || {}
    const rand = typeof o.random === 'function' ? o.random : Math.random
    const setT = o.setT || ((fn, ms) => setTimeout(fn, ms))
    const clearT = o.clearT || ((id) => clearTimeout(id))
    let timer = null
    let gen = 0                    // stop/start 一轮 = 新一代；旧代到点自弃（A3）
    let blinkCount = 0
    let lastFireAt = 0

    function nextGapMs () { return MIN_GAP_MS + Math.floor(rand() * (MAX_GAP_MS - MIN_GAP_MS)) }

    function arm () {
      const myGen = gen
      timer = setT(() => {
        timer = null
        if (myGen !== gen) return              // 代次失效：宿主已 stop/start（骨架换人）
        const gate = typeof o.canBlink === 'function' ? o.canBlink() : true
        if (gate && fire()) lastFireAt = Date.now()
        arm()                                  // 闸门挡下/失败也照常排下一班（不因睡着而死）
      }, nextGapMs())
    }

    /** 眨一次：写骨架由宿主注入的 apply 完成。返回是否真眨上了 */
    function fire () {
      if (typeof o.apply !== 'function') return false
      let ok = false
      try {
        ok = !!o.apply({ track: BLINK_TRACK, closeAnim: CLOSE_ANIM, closeMs: CLOSE_MS, openMs: OPEN_MS })
      } catch { ok = false }
      if (ok) blinkCount++
      return ok
    }

    return {
      start () {
        gen++
        if (timer) { clearT(timer); timer = null }
        arm()                                  // start/stop 多轮仍只挂一个待发定时器
      },
      stop () {
        gen++
        if (timer) { clearT(timer); timer = null }
      },
      fire,
      stats () { return { blinkCount, lastFireAt, armed: !!timer, gen } },
      BLINK_TRACK, CLOSE_ANIM, CLOSE_MS, OPEN_MS
    }
  }

  const api = { createBlinkScheduler, BLINK_TRACK, CLOSE_ANIM, MIN_GAP_MS, MAX_GAP_MS, CLOSE_MS, OPEN_MS }
  if (typeof module !== 'undefined' && module.exports) module.exports = api
  if (root) root.SpineBlink = api
})(typeof window !== 'undefined' ? window : null)
