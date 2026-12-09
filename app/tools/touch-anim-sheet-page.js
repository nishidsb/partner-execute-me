'use strict'
/* 触摸反应候选动画语义取证页（0.95.1）：加载真实骨架 → idle 垫底 → 逐条播放
 * 候选动画（生产同款叠加轨/基础轨）→ 各采 4 帧拼网格 → window.__sheetResult
 * 供主进程落盘 PNG。只做取证，不参与应用运行。
 * 帧图供目视裁决动作语义（TR06 的 headless 部分：画面语义直接看帧，不靠日志猜）。 */
;(async function () {
  const SPINE = window.AuraLibs && (window.AuraLibs.AuraSpine && window.AuraLibs.AuraSpine['4.2'] || window.AuraLibs.SPINE)
  const out = { ok: false, frames: [], notes: [] }
  try {
    if (!SPINE) throw new Error('spine runtime 未加载')
    const q = new URLSearchParams(location.search)
    const SKEL_DIR = q.get('dir') || 'C:/Users/user/Projects/ryza-assistant/app/resources/spine/ryza/crf_skn_002_0005_01/'
    const BASE = 'aura://local/' + SKEL_DIR
    const baseName = SKEL_DIR.replace(/\/$/, '').split('/').pop()
    const U = (f) => BASE + f
    // 版本探测（pet.js 同款）
    const skelResp = await fetch(U(baseName + '.skel'))
    const head = new Uint8Array(await skelResp.arrayBuffer()).slice(0, 160)
    let headStr = ''
    for (let i = 0; i < head.length; i++) headStr += String.fromCharCode(head[i])
    const vm = headStr.match(/(\d+)\.(\d+)\.\d+/)
    const ver = vm ? vm[1] + '.' + vm[2] : '4.2'
    const SPINEv = (window.AuraLibs.AuraSpine && window.AuraLibs.AuraSpine[ver]) || window.AuraLibs.SPINE
    out.notes.push('runtime=' + ver + ' skel=' + baseName)

    const [atlasText, skelBuf] = await Promise.all([
      fetch(U(baseName + '.atlas')).then(r => r.text()),
      fetch(U(baseName + '.skel')).then(r => r.arrayBuffer())
    ])
    const pngResp = await fetch(U(baseName + '.png'))
    const blob = await pngResp.blob()
    const dataUrl = await new Promise((res) => { const fr = new FileReader(); fr.onload = () => res(String(fr.result)); fr.readAsDataURL(blob) })
    const img = await new Promise((res, rej) => { const im = new Image(); im.onload = () => res(im); im.onerror = () => rej(new Error('PNG 解码失败')); im.src = dataUrl })
    const atlas = new SPINEv.TextureAtlas(atlasText)
    for (const page of atlas.pages) page.setTexture(new SPINEv.CanvasTexture(img))
    const sd = new SPINEv.SkeletonBinary(new SPINEv.AtlasAttachmentLoader(atlas)).readSkeletonData(new Uint8Array(skelBuf))
    const animNames = new Set(sd.animations.map(a => a.name))
    out.notes.push('anims=' + sd.animations.length)

    const ANIMS = (q.get('anims') || '').split(',').filter(Boolean).filter(n => animNames.has(n))
    const MISSING = (q.get('anims') || '').split(',').filter(Boolean).filter(n => !animNames.has(n))
    if (MISSING.length) out.notes.push('missing: ' + MISSING.join(','))
    const SAMPLES = [0.18, 0.45, 0.7, 0.95]

    const CELL_W = 280; const CELL_H = 420; const LBL = 18
    const canvas = document.getElementById('c')
    canvas.width = CELL_W * SAMPLES.length
    canvas.height = (CELL_H + LBL) * ANIMS.length + 24
    const ctx = canvas.getContext('2d')
    ctx.fillStyle = '#2a2a2a'
    ctx.fillRect(0, 0, canvas.width, canvas.height)

    // 每条动画独立建 skeleton/state：idle 垫底轨 0（与生产一致），候选按轨类入轨
    const durOf = (n) => { const a = sd.animations.find(x => x.name === n); return a ? a.duration : 1 }
    // 全局 bounds：idle 稳定 1.5s 后取一次（取证过的 dump 页同款；逐帧 getBounds 会被物理骨炸掉）
    const probe = new SPINEv.Skeleton(sd)
    const skins = sd.skins || []
    if (skins.length) { probe.setSkin(skins.length > 1 ? (skins.find(s => /default|base|normal/i.test(s.name)) || skins[skins.length - 1]) : skins[skins.length - 1]); probe.setSlotsToSetupPose() }
    const stP = new SPINEv.AnimationState(new SPINEv.AnimationStateData(sd))
    const idle = sd.animations.find(a => /^motion_[A-Z]_\d+_idle$/i.test(a.name) && !/motion_A_00[3-7]_idle/.test(a.name)) || sd.animations[0]
    stP.setAnimation(0, idle.name, true)
    for (let i = 0; i < 90; i++) { stP.update(1 / 60); stP.apply(probe); if (probe.update) probe.update(1 / 60); probe.updateWorldTransform(SPINEv.Physics ? SPINEv.Physics.update : undefined) }
    const offsetV = new SPINE.Vector2(); const sizeV = new SPINE.Vector2()
    probe.getBounds(offsetV, sizeV, [])
    out.notes.push('bounds=' + sizeV.x.toFixed(0) + 'x' + sizeV.y.toFixed(0))
    out.notes.push('skins=[' + sd.skins.map(s => s.name).join(',') + '] skinPicked=' + (probe.skin && probe.skin.name))
    // 角色真实跨度：头顶骨→脚骨（物理骨会把 getBounds 炸到 3616 高，不能拿来定比例）
    const boneTop = probe.bones.find(b => /^head$/i.test(b.data.name)) || probe.bones.find(b => /head/i.test(b.data.name)) || probe.bones.find(b => /^neck/i.test(b.data.name))
    const boneFoot = probe.bones.find(b => /^leg_L_A5$|^leg_R_A5$|^leg_L_A5/i.test(b.data.name)) || probe.bones.find(b => /leg_L_A\d/.test(b.data.name))
    const boneHip = probe.bones.find(b => /^leg_L$|^leg_R$/i.test(b.data.name))
    if (!boneTop || !boneFoot) throw new Error('锚骨没找到 top=' + (boneTop && boneTop.data.name) + ' foot=' + (boneFoot && boneFoot.data.name))
    const CHAR_BOT = Math.min(boneFoot.worldY, boneHip ? boneHip.worldY : boneFoot.worldY)
    const CHAR_TOP = boneTop.worldY + (boneTop.worldY - CHAR_BOT) * 0.12 // 头顶留 12% 边
    const CHAR_H = Math.max(200, CHAR_TOP - CHAR_BOT)
    out.notes.push('charH=' + CHAR_H.toFixed(0) + ' top=' + boneTop.data.name + '@' + CHAR_TOP.toFixed(0) + ' bot=' + CHAR_BOT.toFixed(0))
    for (let row = 0; row < ANIMS.length; row++) {
      const name = ANIMS[row]
      const skel = new SPINEv.Skeleton(sd)
      const skins = sd.skins || []
      if (skins.length) { skel.setSkin(skins.length > 1 ? (skins.find(s => /default|base|normal/i.test(s.name)) || skins[skins.length - 1]) : skins[skins.length - 1]); skel.setSlotsToSetupPose() }
      const st = new SPINEv.AnimationState(new SPINEv.AnimationStateData(sd))
      st.data.defaultMix = 0.2
      // 生产同款 idle 池（pet.js 1958-1962）：motion_X_NNN_idle 且排除睡眠组
      const idle = sd.animations.find(a => /^motion_[A-Z]_\d+_idle$/i.test(a.name) && !/motion_A_00[3-7]_idle/.test(a.name)) || sd.animations.find(a => /motion.*idle/i.test(a.name)) || sd.animations[0]
      st.setAnimation(0, idle.name, true)
      // 生产同款：motion_touch → 轨 0（基础层替换接回 idle）；motion_add 叠加层 → 轨 3（主手势最高轨）
      const isTouch = /^motion_touch/i.test(name)
      const track = isTouch ? 0 : 3
      st.setAnimation(track, name, false)

      const rowTop = row * (CELL_H + LBL) + 24
      ctx.fillStyle = '#e8e8ec'
      ctx.font = '12px monospace'
      ctx.fillText(name + '  dur=' + durOf(name).toFixed(2) + 's track=' + track + (isTouch ? '(base)' : '(overlay)'), 6, rowTop - 6)

      for (let ci = 0; ci < SAMPLES.length; ci++) {
        // 重放：从头快进到采样点（含 idle 先跑 1.5s 稳定物理）
        st.clearTracks()
        st.setAnimation(0, idle.name, true)
        st.setAnimation(track, name, false)
        const tIdle = 1.5; const tAnim = SAMPLES[ci] * durOf(name)
        for (let i = 0; i < Math.round((tIdle + tAnim) * 60); i++) {
          st.update(1 / 60); st.apply(skel)
          if (skel.update) skel.update(1 / 60)
          skel.updateWorldTransform(SPINEv.Physics ? SPINEv.Physics.update : undefined)
          if (st.getCurrent(track) && st.getCurrent(track).trackTime >= durOf(name)) break
        }
        const ox = ci * CELL_W
        // 底对齐（取证过的 dump 页同款）：脚骨位置贴格子底，头顶留边；横向越界由格子裁剪
        const s = (CELL_H - 20) / CHAR_H
        const ox2 = ox + CELL_W / 2
        const oy2 = rowTop + CELL_H - 10 + CHAR_BOT * s
        ctx.save()
        ctx.beginPath(); ctx.rect(ox, rowTop, CELL_W, CELL_H); ctx.clip()
        ctx.translate(ox2, oy2)
        ctx.scale(s, -s)
        const renderer = new SPINEv.SkeletonRenderer(ctx)
        renderer.triangleRendering = true
        renderer.__scale = s
        renderer.draw(skel)
        ctx.restore()
        ctx.fillStyle = '#9fdcff'
        ctx.font = '10px monospace'
        ctx.fillText('t=' + (SAMPLES[ci] * 100).toFixed(0) + '%', ox + 4, rowTop + 12)
      }
    }
    ctx.fillStyle = '#ffffff'; ctx.font = '13px monospace'
    ctx.fillText('SHEET-READY ' + baseName + ' rows=' + ANIMS.length, 6, 16)
    document.title = 'SHEET-READY'
    out.ok = true
    out.anims = ANIMS
  } catch (e) {
    out.error = (e && e.message) || String(e)
    document.title = 'SHEET-FAIL'
  }
  window.__sheetResult = out
})()
