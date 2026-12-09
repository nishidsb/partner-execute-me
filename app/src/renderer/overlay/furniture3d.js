'use strict'
/* ---------------- 0.75.8 3D 家具渲染（莱莎2 本体提取资产） ----------------
 * 资产链：Atelier Ryza 2（s01_i_atelier 工房物件）→ gust_pak/gust_elixir 解包
 *   → gust_stuff G1M→glTF → assets/furn3d/{sofa1,sofa2,bed}.gltf + textures/。
 * 与角色同源美术，画风天然一致（主人否掉 AI 画的原因）。
 *
 * 渲染策略：每件家具一个独立 canvas 铺满布局矩形；正交相机 + 包围盒自适应
 * （模型撑满矩形、底贴地面线、水平居中）；**渲一帧即停**——家具是静态的，
 * 不挂 rAF 循环，GPU 零持续开销。加载成功/失败各上报一次（petFurn3dReport），
 * 失败触发主进程降级（家具下线，躺词走右下角地面兜底）。
 * 依赖：window.AuraLibs（THREE / GLTFLoader）、window.aura.assetUrl。 */
;(function () {
  const state = { cache: {}, reported: {} } // cache: kind -> Promise<scene根>

  function report (kind, ok, msg) {
    if (state.reported[kind]) return
    state.reported[kind] = true
    try { if (window.aura && window.aura.petFurn3dReport) window.aura.petFurn3dReport({ ok: !!ok, kind, msg: msg ? String(msg).slice(0, 200) : '' }) } catch {}
    try { console.warn('[furn3d] ' + kind + (ok ? ' 加载成功' : ' 加载失败: ' + msg)) } catch {}
  }

  /* 相对路径 → 绝对路径（file:// 页面基址）。character.assetUrl 只认绝对路径
   * （^[a-zA-Z]:\/ 白名单，0.75.8 真机实锤：传相对路径返回空=家具加载失败）。
   * VRM 走得通是因为 characters.json 里存的就是绝对路径；furn3d 是打包进 app 的
   * 相对资产，必须先按页面基址拼出盘符路径。 */
  function absFromRel (rel) {
    try {
      const u = new URL(rel, location.href)
      if (u.protocol !== 'file:') return null
      return decodeURIComponent(u.pathname).replace(/^\/([a-zA-Z]:\/)/, '$1')
    } catch { return null }
  }

  /* 每件家具的取景角（0.75.8 真机实锤：默认平视看到的全是「一片板」——
   * 沙发平视被靠背挡住只剩一块棕皮板：sofa1 yaw0 正面、sofa2 yaw180 才是正面，
   * 俯角 22~25° 露出坐垫。0.79.0 床下线（主人 11-17：端视图看着维和）。 */
  const VIEW = {
    sofa: { yaw: 0, pitch: 22 * Math.PI / 180 },
    sofa1: { yaw: 0, pitch: 22 * Math.PI / 180 },
    sofa2: { yaw: Math.PI, pitch: 22 * Math.PI / 180 }
  }

  function loadModel (kind) {
    if (!state.cache[kind]) {
      const file = { sofa: 'sofa1' }[kind]
      if (!file) return Promise.reject(new Error('未知家具 kind: ' + kind))
      const libs = window.AuraLibs
      if (!libs || !libs.THREE || !libs.GLTFLoader) return Promise.reject(new Error('AuraLibs(three/GLTFLoader) 未加载'))
      const rel = 'assets/furn3d/' + file + '.gltf'
      const abs = absFromRel(rel)
      if (!abs) return Promise.reject(new Error('相对路径转绝对失败（rel=' + rel + '）'))
      // 注意：aura.assetUrl 返回 Promise<string>（ipcRenderer.invoke），不是字符串——
      // 直接把 Promise 传给 GLTFLoader 会在 extractUrlBase 里炸「lastIndexOf is not a
      // function」（0.75.8 真机第二次翻车实锤），必须 await 后再 load。
      state.cache[kind] = Promise.resolve(
        window.aura && window.aura.assetUrl ? window.aura.assetUrl(abs) : ''
      ).then((u) => {
        if (!u) throw new Error('assetUrl 为空（abs=' + abs + '，资产缺失？）')
        return new Promise((resolve, reject) => {
          const loader = new libs.GLTFLoader()
          loader.load(u, (gltf) => resolve({ THREE: libs.THREE, scene: gltf.scene }), undefined,
            (ev) => reject(new Error((ev && ev.message) || 'GLTFLoader 失败（HTTP/文件读取，abs=' + abs + '）')))
        })
      })
      state.cache[kind].catch((e) => { delete state.cache[kind]; report(kind, false, e && e.message) })
    }
    return state.cache[kind]
  }

  /** 把 kind 的 3D 模型渲到 el（.furn div）里的一张 canvas 上，一帧即停。
   *  返回 Promise<boolean>（成功/失败，失败时 el 清空）。 */
  function furn3dMount (el, kind) {
    return loadModel(kind).then(({ THREE, scene: root }) => {
      const w = Math.max(10, Math.round(el.clientWidth || el.getBoundingClientRect().width))
      const h = Math.max(10, Math.round(el.clientHeight || el.getBoundingClientRect().height))
      let canvas = el.querySelector('canvas.furn-canvas')
      if (!canvas) {
        canvas = document.createElement('canvas')
        canvas.className = 'furn-canvas'
        el.insertBefore(canvas, el.firstChild)
      }
      canvas.width = w
      canvas.height = h
      const renderer = new THREE.WebGLRenderer({ canvas, alpha: true, antialias: true })
      renderer.setClearColor(0x000000, 0)
      renderer.setPixelRatio(Math.min(2, window.devicePixelRatio || 1))
      renderer.setSize(w, h, false)

      // 取景角：yaw/pitch 旋转后再算包围盒（正交投影下与「相机俯拍」完全等价，
      // 且让 bbox 自适应/底贴地/居中逻辑零改动）。Euler 'XYZ' 默认序 = Rx·Ry·v，
      // 先 yaw 后 pitch，正是「转正面再低头看」的顺序。
      const v = VIEW[kind]
      if (v) { root.rotation.set(v.pitch, v.yaw, 0); root.updateMatrixWorld(true) }

      // 包围盒：模型自适应（scale 后高占 94%、底贴底、水平居中）
      const box = new THREE.Box3().setFromObject(root)
      const size = box.getSize(new THREE.Vector3())
      const center = box.getCenter(new THREE.Vector3())
      if (!isFinite(size.x) || !isFinite(size.y) || !size.y || !size.x) throw new Error('模型包围盒异常')
      const scale = (h * 0.94) / size.y
      root.scale.setScalar(scale)
      root.position.set(-center.x * scale, -box.min.y * scale, -center.z * scale) // 底面贴 y=0、居中

      const scene = new THREE.Scene()
      scene.add(root)
      /* 面剔除策略：这批 G1M 导出的三角形绕向与 three.js 默认（CCW=FrontSide）相反，
       * 0.75.8 曾对床单独用 BackSide（床下线后历史留档）。沙发是封闭几何，
       * DoubleSide 无害且保险。 */
      const side = THREE.DoubleSide
      root.traverse((o) => {
        if (o.isMesh && o.material) o.material.side = side
      })
      /* 光照强度 ×π：AuraLibs three 是 r186（r155 起默认物理光照单位，
       * legacy lights 已删）——旧式 1.35/1.5 的小强度在新单位下等效暗 3.14 倍，
       * 0.75.8 真机实锤家具黑成一坨。乘 π 恢复老观感。 */
      scene.add(new THREE.HemisphereLight(0xffffff, 0x8a7a6a, 1.35 * Math.PI))
      const dir = new THREE.DirectionalLight(0xffffff, 1.5 * Math.PI)
      dir.position.set(-0.6, 1.4, 1.2)
      scene.add(dir)

      // 模型在场景里占 sw×sh（y∈[0, h*scale]）；正交窗口恰好框住它并按 canvas 宽高比取景
      const sw = size.x * scale
      const sh = size.y * scale
      const viewW = Math.max(sw, w / h * sh)
      /* 相机必须放到模型包围盒外：0.75.8 第二次真机实锤——固定 z=10 时旋转+缩放后
       * 的模型（z 深度可达 ~290 单位）把相机整个包住，近平面裁掉前大半，
       * 只剩一条切片=「怎么看都不像家具」。按世界包围盒放相机、far 覆盖全深。 */
      const wb = new THREE.Box3().setFromObject(root)
      const camZ = wb.max.z + 10
      const cam = new THREE.OrthographicCamera(-viewW / 2, viewW / 2, sh / 2, -sh / 2, 0.1, camZ - wb.min.z + 100)
      cam.position.set(0, sh / 2, camZ)
      cam.lookAt(0, sh / 2, 0)
      renderer.render(scene, cam)
      report(kind, true)
      return true
    }).catch((e) => {
      try { el.innerHTML = '' } catch {}
      report(kind, false, e && e.message)
      return false
    })
  }

  window.furn3dMount = furn3dMount
})()
