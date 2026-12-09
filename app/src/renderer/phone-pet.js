/* 0.78.0 同一个她上手机 —— 手机端 Spine 身体渲染器（随身服务页面专用）
 * 大脑仍在电脑上；这里只是她的另一具身体：加载同一副官方骨架，循环待机，
 * 实时跟随桌面广播播动作（SSE pet:cmd act），台词挂气泡，点身体进触摸账本。
 * 资产经 remote.js 白名单直发（/spine/asset/<basename>），runtime 复用桌面
 * 同一份 libs.js（AuraLibs，内含 spine-webgl 多版本运行时）。
 * 精简版差异（相对桌面 overlay/pet.js showSpine）：GL 直接画在可见画布（无 Electron
 * 合成器薄纱 bug 可避）、无口型/视线跟踪/家具/换装、动作只走轨 0+轨 5 特效。 */
;(function () {
  'use strict'
  var logf = function () { try { console.warn.apply(console, ['[phone-pet]'].concat([].slice.call(arguments))) } catch (e) { } }

  var st = {
    running: false,
    canvas: null,
    glWrap: null,      // ManagedWebGLRenderingContext
    GL: null,          // AuraSpineGL[ver]
    SPINE: null,       // 运行时命名空间（GL 或 canvas 兜底）
    skeleton: null,
    state: null,       // AnimationState
    idle: null,        // 默认待机动画名
    idlePool: [],
    faceTimer: null,
    lastTs: 0,
    raf: 0,
    assets: null,      // {skel, atlas, png} basename
    texBase: '',       // atlas 同目录 URL（atlas 里的 png 相对名按它拼）
    bubble: null,      // 台词气泡 DOM
    bubbleTimer: null,
    gestureFile: ''    // gesture.json basename（可选，v1 不驱动）
  }

  function esc (s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
    })
  }

  function loadScript (src) {
    return new Promise(function (ok, bad) {
      var el = document.createElement('script')
      el.src = src
      el.onload = ok
      el.onerror = function () { bad(new Error('加载失败: ' + src)) }
      document.head.appendChild(el)
    })
  }

  async function detectSpineVersion (skelUrl) {
    try {
      var res = await fetch(skelUrl)
      var buf = new Uint8Array(await res.arrayBuffer())
      var s = ''
      for (var i = 0; i < Math.min(buf.length, 160); i++) s += String.fromCharCode(buf[i])
      var m = s.match(/(\d+)\.(\d+)\.\d+/)
      return m ? m[1] + '.' + m[2] : null
    } catch (e) { return null }
  }

  function resetSetupPoseSlots (skeleton) {
    var reset = skeleton && (skeleton.setupPoseSlots || skeleton.setSlotsToSetupPose)
    if (typeof reset !== 'function') throw new TypeError('Spine runtime does not expose a setup-pose slot reset')
    reset.call(skeleton)
  }

  function pickIdle (anims) {
    var sleepIdleRe = /motion_A_00[3-7]_idle/
    var pool = anims.filter(function (a) { return /^motion_[A-Z]_\d+_idle$/i.test(a.name) && !sleepIdleRe.test(a.name) })
    if (!pool.length) pool = anims.filter(function (a) { return /motion.*idle/i.test(a.name) && !sleepIdleRe.test(a.name) })
    st.idlePool = pool
    return pool[0]
      || anims.find(function (a) { return /^motion_[A-Z]_\d+_idle$/i.test(a.name) })
      || anims.find(function (a) { return /motion.*idle/i.test(a.name) })
      || anims.find(function (a) { return /stand|wait|待机/i.test(a.name) })
      || anims.find(function (a) { return /idle|待机/i.test(a.name) && !/facial|face|effect/i.test(a.name) })
      || anims.find(function (a) { return /idle|待机/i.test(a.name) })
      || anims[0]
  }

  function animByName (n) {
    try {
      var d = st.state.data
      return d.skeletonData.findAnimation(n)
    } catch (e) { return null }
  }

  /** 播动作：身体段走轨 0（接回 idle），facial 特效走轨 5（与桌面同语义） */
  function playSpineAction (names) {
    if (!st.state) return false
    try {
      if (st.state.data.defaultMix !== 0.2) { try { st.state.data.defaultMix = 0.2 } catch (e) { } }
      var face = [], oneshot = [], body = []
      for (var i = 0; i < names.length; i++) {
        var n = names[i]
        if (/^drv:/i.test(n)) continue // 许愿驱动 v1 手机端不接
        if (/^facial/i.test(n) || /blush|tear|sweat/i.test(n)) { face.push(n); continue }
        if (/^motion_oneshot/i.test(n) || /^motion_A_9\d\d_/.test(n)) { oneshot.push(n); continue }
        body.push(n)
      }
      if (face.length) {
        var fa = animByName(face[0])
        var fd = Number(fa && fa.duration) || 0
        var isFx = fd < 0.3
        st.state.setAnimation(5, face[0], isFx)
        clearTimeout(st.faceTimer)
        st.faceTimer = setTimeout(function () {
          try { st.state.setEmptyAnimation(5, 0.25) } catch (e) { }
        }, isFx ? 6000 : Math.max(600, fd * 1000))
      }
      if (oneshot.length) {
        st.state.setAnimation(0, oneshot[0], false)
        if (st.idle) st.state.addAnimation(0, st.idle, true, 0)
      }
      // 与桌面 0.46.15 同语义：主手势上最高轨（3），支撑手位落低轨
      body.slice(0, 3).forEach(function (n, i) {
        var tr = 3 - i
        if (tr === 3) st.state.setAnimation(tr, n, false)
        else st.state.setAnimation(tr, n, true)
        if (tr === 3 && st.idle) st.state.addAnimation(tr, st.idle, true, 0)
      })
      return !!(face.length || oneshot.length || body.length)
    } catch (e) { logf('播放失败', names, e.message); return false }
  }

  /** 语义动作：grp_ 组号（跨模式查表）/ 标签（SPINE_ACTION_PLANS）/ facial 直通 */
  function playSemanticAction (tag) {
    var t = String(tag || '').trim().toLowerCase()
    if (!st.state) return false
    if (/^facial_\w+$/.test(t) && animByName(t)) return playSpineAction([t])
    var sk = st.skelIsSit ? 'sit' : 'stand'
    var modes = [sk, sk === 'sit' ? 'stand' : 'sit']
    var cat = window.SPINE_GROUP_CATALOG || {}
    if (/^grp_[a-z0-9_]+$/.test(t)) {
      for (var mi = 0; mi < modes.length; mi++) {
        var info = cat[modes[mi]] && cat[modes[mi]][t]
        var names = info && (info.anims || []).filter(function (n) { return animByName(n) })
        if (names && names.length) { logf('语义组', t, '→', modes[mi], names[0]); return playSpineAction(names) }
      }
      // 组号缺失兜底：通用可见小动作
      for (var gi = 0; gi < (sk === 'sit' ? ['grp_eh_10', 'grp_c_01', 'grp_fg_022'] : ['grp_eh_11', 'grp_fg_002']).length; gi++) {
        var g = (sk === 'sit' ? ['grp_eh_10', 'grp_c_01', 'grp_fg_022'] : ['grp_eh_11', 'grp_fg_002'])[gi]
        var gi2 = cat[sk] && cat[sk][g]
        var gn = gi2 && (gi2.anims || []).filter(function (n) { return animByName(n) })
        if (gn && gn.length) { logf('组', t, '缺失 → 兜底', g); return playSpineAction(gn) }
      }
      return false
    }
    var plan = ((window.SPINE_ACTION_PLANS || {})[sk] || {})[t]
      || ((window.SPINE_ACTION_PLANS || {})[modes[1]] || {})[t]
    if (!plan) return false
    for (var pi = 0; pi < (plan.groups || []).length; pi++) {
      var gid = plan.groups[pi]
      var inf2 = (cat[sk] && cat[sk][gid]) || (cat[modes[1]] && cat[modes[1]][gid])
      var ns = inf2 && (inf2.anims || []).filter(function (n) { return animByName(n) })
      if (ns && ns.length) { logf('语义', t, '→', gid, ns[0]); return playSpineAction(ns) }
    }
    if (plan.oneShot && animByName(plan.oneShot)) return playSpineAction([plan.oneShot])
    return false
  }

  /** 与桌面 playActionWord 同语义的精简版：复合词拆段、action: 前缀、坐/站词 */
  function playActionWord (word) {
    var w0 = String(word || '').trim()
    if (!w0) return false
    if (w0.indexOf('+') >= 0) {
      var segs = w0.split('+').map(function (s) { return s.trim() }).filter(Boolean)
      var any = false
      for (var i = 0; i < segs.length; i++) { if (playActionWord(segs[i])) any = true }
      return any
    }
    if (/^action:/i.test(w0)) return playSemanticAction(w0.slice(7))
    if (st.skelIsSit && /^(起来|起來|站起来|站起來|站好|起身|别坐了|別坐了)$/.test(w0)) return false // 换骨架 v1 不接，坐姿站词跳过
    if (/^(走路|走两步|散个?步|步行|walk(ing)?)$/i.test(w0)) return false // 手机上不溜达
    var t = w0.toLowerCase()
    if (/^grp_/.test(t) || /^facial_/.test(t) || /^drv:/.test(t)) return playSemanticAction(t)
    // 中文/英文标签词 → 语义计划表
    if (playSemanticAction(t)) return true
    // 动画名直播（motion_* 全名）
    if (animByName(w0)) return playSpineAction([w0])
    return false
  }

  function say (text) {
    if (!st.bubble) return
    st.bubble.innerHTML = esc(text)
    st.bubble.style.display = 'block'
    clearTimeout(st.bubbleTimer)
    st.bubbleTimer = setTimeout(function () { st.bubble.style.display = 'none' }, Math.min(12000, 4000 + String(text || '').length * 150))
  }

  /* ---------------- 渲染主循环 ---------------- */
  function frame (ts) {
    st.raf = requestAnimationFrame(frame)
    if (!st.skeleton || !st.glWrap) return
    var dt = st.lastTs ? Math.min(0.1, (ts - st.lastTs) / 1000) : 0.016
    st.lastTs = ts
    try {
      var gl = st.glWrap.gl
      var canvas = st.canvas
      var dpr = window.devicePixelRatio || 1
      var w = Math.max(1, Math.round(canvas.clientWidth * dpr))
      var h = Math.max(1, Math.round(canvas.clientHeight * dpr))
      if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h }
      st.scene.camera.setViewport(canvas.width, canvas.height)
      var z = Math.max(st.bw / canvas.width, st.bh / canvas.height) / 0.95
      if (!isFinite(z) || z <= 0) z = 1
      st.scene.camera.zoom = z
      if (gl.isContextLost && gl.isContextLost()) { logf('上下文丢失'); return }
      if (st.skeleton.update) st.skeleton.update(dt)
      st.state.update(dt)
      st.state.apply(st.skeleton)
      st.skeleton.updateWorldTransform(st.SPINE.Physics ? st.SPINE.Physics.update : undefined)
      gl.clearColor(0, 0, 0, 0)
      gl.clear(gl.COLOR_BUFFER_BIT)
      st.scene.begin()
      if (typeof st.skeleton.setupPoseSlots === 'function') st.scene.drawSkeleton(st.skeleton)
      else st.scene.drawSkeleton(st.skeleton, true)
      st.scene.end()
    } catch (e) { logf('帧失败', e.message) }
  }

  /* ---------------- 加载 ---------------- */
  async function loadAssets (info) {
    var T = window.RYZA_TOKEN || ''
    var q = '?t=' + encodeURIComponent(T)
    var base = '/spine/asset/'
    st.assets = info
    st.skelIsSit = !!info.sit
    var atlasUrl = base + info.atlas + q
    var skelUrl = base + info.skel + q
    var ver = await detectSpineVersion(skelUrl)
    var libs = window.AuraLibs
    if (!libs) throw new Error('AuraLibs 运行时未加载')
    var GL = libs.AuraSpineGL && ver && libs.AuraSpineGL[ver]
    var SPINE = GL || (libs.AuraSpine && ver && libs.AuraSpine[ver]) || libs.SPINE
    if (!SPINE) throw new Error('本构建不含 Spine 运行时')
    st.GL = GL; st.SPINE = SPINE
    var canvas = st.canvas
    var dpr = window.devicePixelRatio || 1
    canvas.width = Math.max(1, Math.round(canvas.clientWidth * dpr))
    canvas.height = Math.max(1, Math.round(canvas.clientHeight * dpr))
    var assetManager
    var glWrap = null
    var useGL = false
    if (GL) {
      try {
        glWrap = new GL.ManagedWebGLRenderingContext(canvas, { alpha: true, premultipliedAlpha: true, antialias: false })
        glWrap.gl.pixelStorei(glWrap.gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true)
        assetManager = new GL.AssetManager(glWrap, atlasUrl.replace(/[^/]*$/, ''))
        useGL = true
      } catch (e) { logf('GL 初始化失败，降级 canvas:', e.message); GL = null; glWrap = null }
    }
    st.glWrap = glWrap
    st.scene = null
    if (useGL) {
      assetManager = assetManager || new GL.AssetManager(glWrap, atlasUrl.replace(/[^/]*$/, ''))
    } else {
      assetManager = new SPINE.AssetManager(atlasUrl.replace(/[^/]*$/, ''))
    }
    // 手机页同源 https，贴图直接走 AssetManager（无自定义协议 CORS 拦截，无需 dataURL 预载）
    assetManager.loadTextureAtlas(decodeURIComponent(atlasUrl.split('/').pop().split('?')[0]))
    var skelName = decodeURIComponent(skelUrl.split('/').pop().split('?')[0])
    if (/\.json$/i.test(skelName)) assetManager.loadText(skelName)
    else assetManager.loadBinary(skelName)
    await new Promise(function (resolve, reject) {
      var t0 = Date.now()
      var poll = function () {
        if (assetManager.isLoadingComplete()) {
          var errs = Object.values(assetManager.errors || {})
          if (errs.length) reject(new Error('Spine 资源加载失败: ' + String(errs[0]).slice(0, 200)))
          else resolve()
        } else if (Date.now() - t0 > 20000) reject(new Error('Spine 资源加载超时（资产约 12MB，弱网要等一会）'))
        else setTimeout(poll, 80)
      }
      poll()
    })
    var atlas = assetManager.require(decodeURIComponent(atlasUrl.split('/').pop().split('?')[0]))
    var skelData = assetManager.require(skelName)
    var skeletonData
    if (/\.json$/i.test(skelName)) {
      skeletonData = new SPINE.SkeletonJson(new SPINE.AtlasAttachmentLoader(atlas)).readSkeletonData(skelData)
    } else {
      skeletonData = new SPINE.SkeletonBinary(new SPINE.AtlasAttachmentLoader(atlas)).readSkeletonData(skelData)
    }
    var skeleton = new SPINE.Skeleton(skeletonData)
    var skins = skeletonData.skins || []
    if (skins.length) {
      var pickS = skins.length > 1 ? (skins.find(function (s) { return /default|base|normal/i.test(s.name) }) || skins[skins.length - 1]) : skins[0]
      skeleton.setSkin(pickS)
      resetSetupPoseSlots(skeleton)
    }
    var state = new SPINE.AnimationState(new SPINE.AnimationStateData(skeletonData))
    try { state.data.defaultMix = 0.2 } catch (e) { }
    var idle = pickIdle(skeletonData.animations)
    if (idle) state.setAnimation(0, idle.name, true)
    st.skeleton = skeleton
    st.state = state
    st.idle = idle && idle.name
    if (useGL) {
      st.scene = new GL.SceneRenderer(canvas, glWrap)
      // 相机锁定包围盒（与桌面同因：动画改变包围盒，跟着算会忽大忽小）
      skeleton.updateWorldTransform(SPINE.Physics ? SPINE.Physics.none : undefined)
      var offset = new SPINE.Vector2(), size = new SPINE.Vector2()
      skeleton.getBounds(offset, size, [])
      st.bw = size.x || 1; st.bh = size.y || 1
      var cam = st.scene.camera
      cam.position.set(offset.x + st.bw / 2, offset.y + st.bh / 2, 0)
      var gl = glWrap.gl
      gl.viewport(0, 0, canvas.width, canvas.height)
      gl.clearColor(0, 0, 0, 0)
    } else {
      // canvas 2D 兜底路径（WebView 上一般不会走到；GL 建不起来才用）
      var ctx = canvas.getContext('2d')
      skeleton.updateWorldTransform(SPINE.Physics ? SPINE.Physics.none : undefined)
      var off2 = new SPINE.Vector2(), sz2 = new SPINE.Vector2()
      skeleton.getBounds(off2, sz2, [])
      st.bw = sz2.x || 1; st.bh = sz2.y || 1
      st.canvasCtx = ctx
      var renderer2 = new SPINE.SceneRenderer ? null : new SPINE.SkeletonRenderer(ctx)
      if (SPINE.SceneRenderer) {
        st.scene = new SPINE.SceneRenderer(canvas, ctx)
        var cam2 = st.scene.camera
        cam2.position.set(off2.x + st.bw / 2, off2.y + st.bh / 2, 0)
      } else {
        st.renderer2 = renderer2
        st.renderer2.__scale = Math.min(canvas.width / st.bw, canvas.height / st.bh) * 0.95
      }
    }
    logf('加载完成 → 待机', idle && idle.name, useGL ? 'webgl' : 'canvas', ver)
    st.running = true
    cancelAnimationFrame(st.raf)
    st.lastTs = 0
    st.raf = requestAnimationFrame(frame)
  }

  /* ---------------- 触摸 ---------------- */
  function onTouch (ev) {
    if (!st.running) return
    var rect = st.canvas.getBoundingClientRect()
    var y = (ev.touches && ev.touches[0] ? ev.touches[0].clientY : ev.clientY) - rect.top
    var ratio = y / Math.max(1, rect.height)
    var part = ratio < 0.3 ? 'head' : (ratio < 0.62 ? 'face' : 'body')
    try {
      fetch('/api/touch?t=' + encodeURIComponent(window.RYZA_TOKEN || ''), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ part: part })
      })
    } catch (e) { }
    // 本地小反应：通用身体组，摸哪儿都给一点动静
    var reacts = ['grp_eh_15', 'grp_fg_022', 'grp_eh_10', 'grp_c_01']
    for (var i = 0; i < reacts.length; i++) {
      if (playSemanticAction(reacts[i])) break
    }
  }

  /* ---------------- 对外接口 ---------------- */
  window.RyzaPhonePet = {
    /** 建舞台并加载。info = {skel, atlas, png, sitSkel?, sitAtlas?, sitPng?}（basename） */
    start: async function (canvasId, info) {
      if (st.running) return true
      st.canvas = document.getElementById(canvasId)
      if (!st.canvas) throw new Error('找不到画布 ' + canvasId)
      st.bubble = document.getElementById('petBubble')
      st.canvas.addEventListener('pointerdown', onTouch)
      var T = window.RYZA_TOKEN || ''
      var q = '?t=' + encodeURIComponent(T)
      await loadScript('/spine/lib.js' + q)
      await loadScript('/spine/shared/spine-words.js' + q)
      await loadScript('/spine/shared/spine-actions.js' + q)
      await loadScript('/spine/shared/spine-drivers.js' + q)
      await loadAssets(info)
      return true
    },
    act: function (words) {
      var list = Array.isArray(words) ? words : [words]
      var any = false
      for (var i = 0; i < list.length; i++) { if (playActionWord(list[i])) any = true }
      return any
    },
    say: say,
    stop: function () {
      st.running = false
      cancelAnimationFrame(st.raf)
    },
    ready: function () { return st.running }
  }
})()
