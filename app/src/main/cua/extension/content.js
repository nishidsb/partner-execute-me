/**
 * content.js — Ryza Desktop Grounding：只读 DOM 观察（0.52.5 CUA DOM 桥）
 *
 * 注入每个 frame（含跨域 iframe）的 MAIN world。命名空间 window.__RYZA_DG__。
 * 骨架 1:1 抄自 AIRI computer-use-mcp chrome-extension content.js（MIT），两处莱莎化：
 *   ① 每个元素直接给**物理屏幕坐标** —— Chromium 里每个 frame 的 window.screenX/Y
 *      就是该 frame 视口在屏幕上的位置（顶层窗口补浏览器 chrome UI 高度），乘
 *      devicePixelRatio（含系统缩放+页面 zoom）得物理像素，主进程拿到即可喂给
 *      Win32 引擎点真实鼠标 —— 省掉 AIRI 那套 frame 树偏移重建（602 行 → 0）。
 *   ② 每个元素带 css 回指 selector（id 优先，否则标签路径），模型点元素用
 *      click { selector }，不再猜像素。
 *
 * 铁律：**只读**。不做任何 DOM 变更、点击、打字、导航 —— 一切执行都在浏览器
 * 外面走 OS 级真实输入（engine.js Win32），网页里只负责「看」和「报坐标」。
 */
(function () {
  'use strict'
  if (window.__RYZA_DG__) return // 防重复注入

  const MAX_INTERACTIVE = 200

  /* ---- 元素 → 物理屏幕坐标 ---- */

  /**
   * 页面 CSS 坐标 → 物理屏幕像素。
   * Chromium 每个 frame 的 screenX/screenY = 该 frame 视口左/上边缘的屏幕 DIP 坐标：
   *   - 顶层窗口的 screenY 是**外框**上边缘，要补浏览器 chrome UI 高度
     *   - iframe 的 screenX/Y 已经是 frame 视口原点，直接用
   * devicePixelRatio = 系统缩放 × 页面 zoom，rect(CSS px) × dpr = 物理像素。
   */
  function screenPointOf (cssX, cssY) {
    const dpr = window.devicePixelRatio || 1
    let ox = window.screenX
    let oy = window.screenY
    if (window.top === window) {
      // 左右边框（现代 Chromium=0）与顶部 UI（标签栏+地址栏）分开估
      const chromeLeft = Math.max(0, Math.round((window.outerWidth - window.innerWidth) / 2))
      const chromeTop = Math.max(0, Math.round((window.outerHeight - window.innerHeight) - chromeLeft))
      ox += chromeLeft
      oy += chromeTop
    }
    return {
      x: Math.round((ox + cssX) * dpr),
      y: Math.round((oy + cssY) * dpr)
    }
  }

  /* ---- 元素回指 selector ---- */

  /**
   * 生成能回找这个元素的 CSS selector：id 优先（最稳），
   * 否则向上最多 5 层标签路径（同型兄弟用 nth-of-type）。
   */
  function cssPath (el) {
    try {
      if (el.id) return '#' + CSS.escape(el.id)
      const parts = []
      let node = el
      for (let depth = 0; node && node.nodeType === 1 && depth < 5; depth++) {
        if (node.id) { parts.unshift('#' + CSS.escape(node.id)); break }
        let sel = node.tagName.toLowerCase()
        const parent = node.parentElement
        if (parent) {
          const sameTag = Array.from(parent.children).filter((s) => s.tagName === node.tagName)
          if (sameTag.length > 1) sel += ':nth-of-type(' + (sameTag.indexOf(node) + 1) + ')'
        }
        parts.unshift(sel)
        node = parent
      }
      return parts.join('>')
    } catch { return '' }
  }

  /* ---- 元素描述 ---- */

  function _describeElement (el) {
    if (!el || el.nodeType !== 1) return null
    const r = el.getBoundingClientRect()
    if (r.width <= 0 || r.height <= 0) return null
    return {
      tag: el.tagName.toLowerCase(),
      id: el.id || '',
      name: el.name || '',
      type: el.type || '',
      className: typeof el.className === 'string' ? el.className.slice(0, 120) : '',
      text: (el.textContent || '').slice(0, 120).trim(),
      value: el.value !== undefined ? String(el.value).slice(0, 60) : '',
      href: el.href || '',
      placeholder: el.placeholder || '',
      role: el.getAttribute('role') || '',
      disabled: !!el.disabled,
      checked: !!el.checked,
      css: cssPath(el),
      rect: { x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) },
      screen: screenPointOf(r.left + r.width / 2, r.top + r.height / 2)
    }
  }

  /** 收集当前 frame 的可见可交互元素 */
  function _collectInteractiveElements (maxCount) {
    const n = maxCount || MAX_INTERACTIVE
    const selectors = 'a,button,input,textarea,select,[role="button"],[role="link"],[role="tab"],[role="menuitem"],[role="checkbox"],[role="radio"],[onclick],[tabindex]'
    const nodes = document.querySelectorAll(selectors)
    const els = []
    for (let i = 0; i < nodes.length && els.length < n; i++) {
      const d = _describeElement(nodes[i])
      if (d) els.push(d)
    }
    return els
  }

  /* ---- 对外 API（只读） ---- */

  const __RYZA_DG__ = {
    version: '1.0-ryza-dg',

    /** 当前 frame 的 DOM 概况：URL/标题/可交互元素清单 */
    collectFrameDOM (opts) {
      opts = opts || {}
      const maxElements = opts.maxElements || MAX_INTERACTIVE
      return {
        url: location.href,
        title: document.title || '',
        frameName: window.name || '',
        isTop: window.top === window,
        dpr: window.devicePixelRatio || 1,
        viewport: { w: window.innerWidth, h: window.innerHeight },
        interactiveElements: _collectInteractiveElements(maxElements)
      }
    },

    /** 按 selector 找一个元素并描述（含物理屏幕坐标） */
    getClickTarget (selector) {
      try {
        const el = document.querySelector(selector)
        if (!el) return { success: false, error: 'not found' }
        const d = _describeElement(el)
        if (!d) return { success: false, error: 'element not visible' }
        return { success: true, element: d, screen: d.screen }
      } catch (e) {
        return { success: false, error: e.message || String(e) }
      }
    },

    /** 按 selector 找一批元素并描述 */
    findElements (selector, max) {
      try {
        const nodes = document.querySelectorAll(selector)
        const results = []
        const limit = Math.min(max || 10, 50)
        for (let i = 0; i < nodes.length && results.length < limit; i++) {
          const d = _describeElement(nodes[i])
          if (d) results.push(d)
        }
        return { success: true, elements: results }
      } catch (e) {
        return { success: false, error: e.message || String(e) }
      }
    },

    /** 读输入框当前值（只读；密码框脱敏） */
    readInputValue (selector) {
      try {
        const el = document.querySelector(selector)
        if (!el) return { success: false, error: 'not found' }
        const tag = el.tagName.toLowerCase()
        if (tag !== 'input' && tag !== 'textarea' && tag !== 'select') {
          return { success: false, error: 'element is not an input, textarea, or select' }
        }
        const type = typeof el.type === 'string' ? el.type : ''
        const raw = String(el.value ?? '')
        const isPassword = tag === 'input' && type.toLowerCase() === 'password'
        return {
          success: true,
          value: isPassword ? '[redacted]' : raw.slice(0, 60),
          valueLength: raw.length,
          valueRedacted: isPassword,
          css: cssPath(el),
          tag,
          id: el.id || '',
          name: el.name || ''
        }
      } catch (e) {
        return { success: false, error: e.message || String(e) }
      }
    }
  }

  window.__RYZA_DG__ = __RYZA_DG__

  /* ---- 消息处理：ISOLATED world 桥 → MAIN world ---- */
  window.addEventListener('message', (evt) => {
    if (evt.source !== window) return
    const data = evt.data
    if (!data || data.type !== '__CU_CALL__') return

    const { reqId, method, args } = data
    const fn = __RYZA_DG__[method]
    let result

    if (typeof fn === 'function') {
      try {
        result = { success: true, data: fn.apply(__RYZA_DG__, args || []) }
      } catch (e) {
        result = { success: false, error: e.message || String(e) }
      }
    } else {
      result = { success: false, error: 'unknown method: ' + method }
    }

    window.postMessage({ type: '__CU_REPLY__', reqId, result }, '*')
  })
})()
