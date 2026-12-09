'use strict'
/* 触摸命中取证页（B 任务书 §5.2/§7）：加载真实骨架 → 播 idle → 派生十一部分区域
 * → 渲染角色 + 区域叠层 + 采样点 → window.__dumpResult 供主进程取证落盘。
 * 区域派生与命中裁决只走 shared/spine-parts.js（生产同款，禁止这里另写一套）。 */
;(async function () {
  const SPINE = window.AuraLibs && (window.AuraLibs.AuraSpine && window.AuraLibs.AuraSpine['4.3'] || window.AuraLibs.SPINE)
  const Parts = window.RyzaSpineParts
  const out = { ok: false }
  try {
    if (!SPINE || !Parts) throw new Error('libs/parts 未加载')
    const SKEL_DIR = 'C:/Users/user/Projects/ryza-assistant/app/resources/spine/ryza/crf_skn_002_0001_01/'
    const BASE = 'aura://local/' + SKEL_DIR
    const dir = '' // 空 prefix：键=完整 URL（这个打包版里 prefix 拼接不可靠）
    const U = (f) => BASE + f
    // 版本探测（pet.js 同款）：骨架文件头有 4.x.y 字符串，运行时严格锁版本
    const skelResp = await fetch(U('crf_skn_002_0001_01.skel'))
    const head = new Uint8Array(await skelResp.arrayBuffer()).slice(0, 160)
    let headStr = ''
    for (let i = 0; i < head.length; i++) headStr += String.fromCharCode(head[i])
    const vm = headStr.match(/(\d+)\.(\d+)\.\d+/)
    const ver = vm ? vm[1] + '.' + vm[2] : '4.3'
    const SPINEv = (window.AuraLibs.AuraSpine && window.AuraLibs.AuraSpine[ver]) || window.AuraLibs.SPINE
    // 手搓加载（AssetManager 的贴图分支在这套打包/协议组合下不可靠，绕开）：
    // fetch 拿 atlas 文本 + skel 二进制 + PNG dataURL → CanvasTexture → TextureAtlas
    const [atlasText, skelBuf] = await Promise.all([
      fetch(U('crf_skn_002_0001_01.atlas')).then(r => r.text()),
      fetch(U('crf_skn_002_0001_01.skel')).then(r => r.arrayBuffer())
    ])
    const pngResp = await fetch(U('crf_skn_002_0001_01.png'))
    const blob = await pngResp.blob()
    const dataUrl = await new Promise((res) => { const fr = new FileReader(); fr.onload = () => res(String(fr.result)); fr.readAsDataURL(blob) })
    const img = await new Promise((res, rej) => { const im = new Image(); im.onload = () => res(im); im.onerror = () => rej(new Error('PNG 解码失败')); im.src = dataUrl })
    const atlas = new SPINEv.TextureAtlas(atlasText)
    for (const page of atlas.pages) page.setTexture(new SPINEv.CanvasTexture(img))
    const skelRaw = new Uint8Array(skelBuf)
    const sd = new SPINEv.SkeletonBinary(new SPINEv.AtlasAttachmentLoader(atlas)).readSkeletonData(skelRaw)
    const skel = new SPINEv.Skeleton(sd)
    const skins = sd.skins || []
    if (skins.length) { skel.setSkin(skins.length > 1 ? (skins.find(s => /default|base|normal/i.test(s.name)) || skins[skins.length - 1]) : skins[0]); skel.setSlotsToSetupPose() }
    const st = new SPINEv.AnimationState(new SPINEv.AnimationStateData(sd))
    const anims = sd.animations
    const idle = anims.find(a => /^motion_[A-Z]_\d+_idle$/i.test(a.name)) || anims.find(a => /idle/i.test(a.name)) || anims[0]
    if (idle) st.setAnimation(0, idle.name, true)
    // 摆到 1.5s：让物理/跟随骨骼稳定，区域是「当前帧」的真实形状
    for (let i = 0; i < 90; i++) { st.update(1 / 60); st.apply(skel); if (skel.update) skel.update(1 / 60); skel.updateWorldTransform(SPINEv.Physics ? SPINEv.Physics.update : undefined) }

    /* ---- 渲染（canvas 路径同款映射：bounds 底边对齐画布底） ---- */
    const canvas = document.getElementById('c')
    const ctx = canvas.getContext('2d')
    const offset = new SPINEv.Vector2(); const size = new SPINEv.Vector2()
    skel.getBounds(offset, size, [])
    const s = Math.min(canvas.width / (size.x || 1), canvas.height / (size.y || 1)) * 0.95
    const toScreen = (x, y) => ({ x: (canvas.width - size.x * s) / 2 + (x - offset.x) * s, y: canvas.height - 6 - (y - offset.y) * s })
    const fromScreen = (px, py) => ({ x: offset.x + (px - (canvas.width - size.x * s) / 2) / s, y: offset.y + (canvas.height - 6 - py) / s })
    ctx.clearRect(0, 0, canvas.width, canvas.height)
    ctx.save()
    ctx.translate((canvas.width - size.x * s) / 2 - offset.x * s, canvas.height - 6 + offset.y * s)
    ctx.scale(s, -s)
    const renderer = new SPINEv.SkeletonRenderer(ctx)
    renderer.triangleRendering = true
    renderer.__scale = s
    renderer.draw(skel)
    ctx.restore()

    /* ---- 区域派生 + 叠层（生产同款 deriveRegions） ---- */
    const regions = Parts.deriveRegions(SPINE, skel, { boundsH: size.y })
    const regionDump = regions.map(r => ({
      part: r.part, side: r.side, source: r.source, z: r.z, label: r.label,
      poly: r.poly ? r.poly.slice() : null,
      circle: r.circle ? { cx: r.circle.cx, cy: r.circle.cy, r: r.circle.r } : null
    }))
    ctx.save()
    ctx.lineWidth = 1.5
    for (const r of regions) {
      ctx.strokeStyle = '#00ffcc'
      if (r.poly) {
        ctx.beginPath()
        for (let i = 0; i < r.poly.length; i += 2) {
          const p = toScreen(r.poly[i], r.poly[i + 1])
          i ? ctx.lineTo(p.x, p.y) : ctx.moveTo(p.x, p.y)
        }
        ctx.closePath(); ctx.stroke()
      } else if (r.circle) {
        const c = toScreen(r.circle.cx, r.circle.cy)
        ctx.beginPath(); ctx.arc(c.x, c.y, r.circle.r * s, 0, Math.PI * 2); ctx.stroke()
      }
    }
    ctx.restore()

    /* ---- B01 采样点：每类 inner（质心/锚点）/boundary（包围盒边中点）/background（画布角） ---- */
    const centroid = (poly) => {
      let x = 0, y = 0
      for (let i = 0; i < poly.length; i += 2) { x += poly[i]; y += poly[i + 1] }
      return { x: x / (poly.length / 2), y: y / (poly.length / 2) }
    }
    const samples = []
    const seen = new Set()
    for (const r of regions) {
      const key = r.part + ':' + r.side
      if (seen.has(key)) continue
      seen.add(key)
      const probe = (x, y, kind) => {
        const hit = Parts.hitTest(regions, x, y)
        samples.push({ part: r.part, side: r.side, kind, x, y, hit: hit ? { part: hit.part, side: hit.side, source: hit.source, z: hit.z } : null })
        const p = toScreen(x, y)
        ctx.fillStyle = hit && hit.part === r.part ? '#ffe14d' : '#ff4d6d'
        ctx.beginPath(); ctx.arc(p.x, p.y, 3.5, 0, Math.PI * 2); ctx.fill()
        ctx.fillStyle = '#fff'; ctx.font = '10px sans-serif'
        ctx.fillText(r.part + (r.side !== 'unknown' ? ':' + r.side : ''), p.x + 5, p.y - 4)
      }
      if (r.poly) {
        let minx = 1e9, maxx = -1e9, miny = 1e9, maxy = -1e9
        for (let i = 0; i < r.poly.length; i += 2) {
          minx = Math.min(minx, r.poly[i]); maxx = Math.max(maxx, r.poly[i])
          miny = Math.min(miny, r.poly[i + 1]); maxy = Math.max(maxy, r.poly[i + 1])
        }
        // 凹多边形质心可能落在形外：取「顶点→质心收 5%」的序列，第一个被自身包含的点
        const c = centroid(r.poly)
        let inner = null
        for (let i = 0; i < r.poly.length && !inner; i += 2) {
          const px = r.poly[i] + (c.x - r.poly[i]) * 0.05
          const py = r.poly[i + 1] + (c.y - r.poly[i + 1]) * 0.05
          if (Parts.polyContains(r.poly, px, py)) inner = { x: px, y: py }
        }
        probe(inner ? inner.x : c.x, inner ? inner.y : c.y, 'inner')
        probe((minx + maxx) / 2, maxy, 'boundary-top')
      } else if (r.circle) {
        probe(r.circle.cx, r.circle.cy, 'inner')
        probe(r.circle.cx, r.circle.cy + r.circle.r, 'boundary-bottom')
      }
    }
    // 背景对照点：画布四角（骨架 bounds 外）
    for (const [bx, by] of [[20, 20], [canvas.width - 20, canvas.height - 20]]) {
      const wx = offset.x + (bx - (canvas.width - size.x * s) / 2) / s
      const wy = offset.y + (canvas.height - 6 - by) / s
      const hit = Parts.hitTest(regions, wx, wy)
      samples.push({ part: '_background', kind: 'background', x: wx, y: wy, hit: hit ? { part: hit.part } : null })
    }

    out.ok = true
    out.skeleton = { width: size.x, height: size.y, bones: sd.bones.length, slots: sd.slots.length, idle: idle && idle.name, skin: skins.map(s2 => s2.name).join(',') }
    // 全骨骼世界坐标（取证定锚点用）+ 绘制序里的全部槽名
    out.bones = {}
    for (const b of sd.bones) {
      const bw = Parts.boneWorld(skel, b.name)
      if (bw) out.bones[b.name] = { x: Math.round(bw.x * 10) / 10, y: Math.round(bw.y * 10) / 10 }
    }
    out.slotOrder = (skel.slots || []).map((sl, i) => i + ':' + ((sl.data && sl.data.name) || ''))
    // 0.94.1 F05 诊断：slot→bone 名映射（骨锚可见性门靠它判断「锚点骨是否被可见层覆盖」）
    out.slotBones = (skel.slots || []).map(sl => ((sl.data && sl.data.name) || '') + '->' +
      ((sl.bone && sl.bone.data && sl.bone.data.name) || (sl.pose && sl.pose.bone && sl.pose.bone.data && sl.pose.bone.data.name) || '?'))
    // 附件诊断：arm_060/leg/shoe 槽的当前附件类型与顶点长度
    out.attachDebug = (skel.slots || []).filter(sl => /arm_[LR]_0|leg_[LR]_0|shoe/i.test((sl.data && sl.data.name) || '')).map(sl => {
      const att = sl.getAttachment ? sl.getAttachment() : null
      return { slot: sl.data && sl.data.name, att: att ? att.constructor.name : null, vlen: att ? (att.worldVerticesLength || 0) : 0 }
    })
    out.regions = regionDump
    out.samples = samples
    // 0.95.0（触摸返工 F6）：独立画面标注比对——标注点来自人工在渲染图上选点
    // （captures/touch-annotations.json，无文件则跳过），与算法输出分列。
    // 标注由画面定义，不让被测算法产生自己的正确答案。
    try {
      const annResp = await fetch('aura://local/C:/Users/user/Projects/ryza-assistant/app/captures/touch-annotations.json')
      if (annResp.ok) {
        const ann = JSON.parse(await annResp.text())
        if (Array.isArray(ann.points)) {
          out.annotations = { source: ann.source || '', note: ann.note || '', items: [] }
          for (const a of ann.points) {
            // 标注点是画面像素坐标（人在渲染图上直接选点），换算回世界坐标再判
            const w = fromScreen(Number(a.x), Number(a.y))
            const hit = Parts.hitTest(regions, w.x, w.y)
            // background 的正确答案就是 null（透明背景不得命中）
            const isBg = a.part === 'background'
            out.annotations.items.push({
              expect: { part: a.part, side: a.side || 'unknown', x: a.x, y: a.y, note: a.note || '', world: { x: Math.round(w.x * 10) / 10, y: Math.round(w.y * 10) / 10 } },
              algo: hit ? { part: hit.part, side: hit.side, source: hit.source, z: hit.z } : null,
              match: isBg ? !hit : !!(hit && hit.part === a.part && (a.side ? hit.side === a.side : true))
            })
          }
        }
      }
    } catch { /* 标注文件不存在 = 跳过（不冒充有独立标注） */ }
    // 0.95.0（触摸返工 C 线）：全部动画名清单——反应表的证据底座（哪些动作真实存在）
    try { out.anims = (sd.animations || []).map((a) => a.name).sort() } catch { }
  } catch (e) {
    out.error = String(e && e.message || e)
    console.error('[dump]', e)
  }
  window.__dumpResult = out
  document.title = out.ok ? 'DUMP-READY' : 'DUMP-FAIL'
})()
