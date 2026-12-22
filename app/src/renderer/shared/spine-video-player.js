/* Approved image sequences are native Spine attachments. Only their current and
 * next atlas pages stay resident; official textures and source assets are untouched. */
;(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory()
  else root.SpineVideoPlayer = factory()
})(typeof window !== 'undefined' ? window : globalThis, function () {
  'use strict'
  async function load ({ Spine, data, baseURL, adapter, fetcher = fetch, makeTexture, makeImage = () => new Image() }) {
    const read = async (name, json) => {
      const response = await fetcher(new URL(name, baseURL).href)
      if (!response.ok) throw new Error('动作资源读取失败：' + name + ' (' + response.status + ')')
      return json ? response.json() : response.text()
    }
    const [config, text, manifest] = await Promise.all([
      read('0008_01_motions.json', true), read('0008_01_motions.atlas', false), read('integration_manifest.json', true)
    ])
    const atlas = new Spine.TextureAtlas(text)
    const integration = adapter.append(Spine, data, config, atlas)
    const pages = new Map(atlas.pages.map(page => [page.name, page]))
    const cache = new Map()
    let disposed = false, pinned = new Set(), peakPages = 0
    function drop (name) {
      const item = cache.get(name)
      if (!item) return
      cache.delete(name)
      item.texture?.dispose()
      const page = pages.get(name)
      if (page) {
        page.texture = null
        for (const region of page.regions) region.texture = null
      }
      if (item.loaded) item.image.src = ''
    }
    function trim () {
      for (const [name, item] of cache) if (item.loaded && !pinned.has(name)) drop(name)
      peakPages = Math.max(peakPages, [...cache.values()].filter(item => item.loaded).length)
    }
    function request (name) {
      if (disposed) return Promise.resolve(false)
      const old = cache.get(name)
      if (old) return old.promise
      const page = pages.get(name)
      if (!page) return Promise.reject(new Error('动作图集页不存在：' + name))
      const image = makeImage(), item = { image, loaded: false, texture: null, promise: null }
      image.decoding = 'async'
      item.promise = new Promise((resolve, reject) => {
        image.onload = () => {
          if (disposed || cache.get(name) !== item || !pinned.has(name)) {
            if (cache.get(name) === item) cache.delete(name)
            image.src = ''; resolve(false); return
          }
          try {
            item.texture = makeTexture(image)
            page.setTexture(item.texture)
            item.loaded = true
            trim(); resolve(true)
          } catch (error) { cache.delete(name); reject(error) }
        }
        image.onerror = () => { cache.delete(name); reject(new Error('动作图集加载失败：' + name)) }
      })
      cache.set(name, item)
      image.src = new URL(name, baseURL).href
      return item.promise
    }
    function bind (skeleton, state, { beforePlay = () => {}, afterRestore = () => {}, onPose = () => {}, onError = () => {}, now = Date.now } = {}) {
      const controller = integration.createController(skeleton, state)
      const flows = new Map(manifest.flows.map(flow => [flow.id, flow]))
      let active = null, entry = null, startedAt = 0, complete = false, schedule = null
      let appliedTime = 0, lastPhase = '', errorText = null, lastCompleted = null
      let nativeBounds = null, calibration = null
      // Atlas residency is page based. Keep the page plan until the frame
      // crosses a page boundary instead of recalculating/trim()ing every tick.
      let preparedPage = null
      let preparedNextPage = null
      const events = []
      state.addListener({ event (_entry, event) {
        if (active && event.data.name === 'video_motion_phase') {
          events.push({ phase: event.intValue, name: event.stringValue, time: event.time })
          if (events.length > 18) events.shift()
          lastPhase = event.stringValue
        }
      } })
      function fail (error) {
        errorText = String(error && error.message || error)
        restore()
        onError(error)
      }
      function play (name, options = {}) {
        if (disposed || !integration.animationNames.includes(name)) return false
        if (!active) {
          skeleton.updateWorldTransform(Spine.Physics.none)
          const offset = new Spine.Vector2(), size = new Spine.Vector2()
          skeleton.getBounds(offset, size, [])
          if (size.y > 0) nativeBounds = { x: offset.x, y: offset.y, width: size.x, height: size.y }
        }
        beforePlay()
        active = name; complete = false; appliedTime = 0; lastPhase = ''; lastCompleted = null; events.length = 0
        preparedPage = null; preparedNextPage = null
        entry = controller.play(name)
        const referenceName = /right/.test(name) ? 'flow_right_sit' : /left/.test(name) ? 'flow_left_sit' : 'sit_clip'
        const reference = data.defaultSkin.getAttachment(integration.slotIndex, referenceName)
        const region = reference.sequence.regions[0]
        const pixelScaleX = reference.width / region.originalWidth
        const pixelScaleY = reference.height / region.originalHeight
        const height = region.height * pixelScaleY
        const center = reference.x - reference.width / 2 + (region.offsetX + region.width / 2) * pixelScaleX
        const bottom = reference.y - reference.height / 2 + region.offsetY * pixelScaleY
        if (nativeBounds && height > 0) {
          const scale = nativeBounds.height / height
          calibration = { scale, x: nativeBounds.x + nativeBounds.width / 2 - center * scale,
            y: nativeBounds.y - bottom * scale, nativeBounds: { ...nativeBounds } }
        }
        // The host clock owns sequencing so texture waits never accelerate it.
        entry.timeScale = 0
        startedAt = options.startedAt ?? now()
        schedule = options.schedule || null
        errorText = null
        if (options.hold) { startedAt = now() - entry.animation.duration * 1000; complete = true }
        prepare(0)
        return true
      }
      function frameRegion (name, time) {
        const flow = flows.get(name)
        if (flow) return flow.frames[Math.max(0, Math.min(flow.frameCount - 1, Math.floor(time * manifest.fps + 1e-6)))].region
        const index = Math.max(0, Math.min(239, Math.floor(time * manifest.fps + 1e-6)))
        const source = name === 'walk_left_turn' ? 'walk' : name === 'walk_right_turn' ? 'walk_right' : 'sit'
        return source + '_' + String(name === 'stand_to_sit' ? 239 - index : index).padStart(4, '0')
      }
      function pageFor (name, time) { return manifest.regions[frameRegion(name, time)]?.page }
      function prepare (time) {
        const required = pageFor(active, time)
        if (!required) { fail(new Error('动作帧未在图集中找到：' + active)); return false }
        if (required !== preparedPage) {
          const wanted = new Set([required])
          let nextPage = null
          for (let i = 1; i <= 24; i++) {
            const next = pageFor(active, time + i / manifest.fps)
            if (next && next !== required) { nextPage = next; wanted.add(next); break }
          }
          preparedPage = required
          preparedNextPage = nextPage
          pinned = wanted
          trim()
          for (const name of wanted) request(name).catch(fail)
        } else {
          // A load can still be pending after the page plan was installed.
          // Reusing the existing promise is cheap and avoids a stalled frame
          // if a transient cache entry was evicted before onload.
          const current = cache.get(required)
          if (!current) request(required).catch(fail)
          if (preparedNextPage && !cache.has(preparedNextPage)) request(preparedNextPage).catch(fail)
        }
        return !!cache.get(required)?.loaded
      }
      function restore () {
        if (disposed) return false
        schedule = null
        const result = controller.restore()
        active = null; entry = null; complete = false; lastPhase = ''; appliedTime = 0
        pinned = new Set()
        preparedPage = null; preparedNextPage = null
        for (const name of [...cache.keys()]) drop(name)
        afterRestore()
        return result || !active
      }
      function step () {
        if (!active || disposed) return true
        // 0.98.53-rc.27-b39：sit_to_stand / walk_*_turn 静态尾帧保持，不再每帧重写
        // 官方插槽 null（否则会吞掉聊天动作/表情/眨眼/口型）；playSpineAction 会 restore()。
        if (complete) {
          state.update(0)
          state.apply(skeleton)
          if (calibration) {
            const pose = skeleton.bones[integration.boneIndex].pose
            pose.scaleX = pose.scaleY = calibration.scale
            pose.x = calibration.x; pose.y = calibration.y
          }
          for (let i = 0; i < integration.originalSlotCount; i++) skeleton.slots[i].appliedPose.attachment = null
          return true
        }
        const stamp = now()
        if (schedule && stamp >= schedule.startedAt && active !== schedule.name) {
          const next = schedule
          play(next.name, { startedAt: next.startedAt })
        }
        const duration = entry.animation.duration
        const target = Math.max(0, Math.min(duration, (stamp - startedAt) / 1000))
        if (!prepare(target)) return false
        entry.trackTime = target
        state.update(0)
        state.apply(skeleton)
        if (calibration) {
          const pose = skeleton.bones[integration.boneIndex].pose
          pose.scaleX = pose.scaleY = calibration.scale
          pose.x = calibration.x; pose.y = calibration.y
        }
        // A late gesture timer must never uncover a fragment of the official skin.
        for (let i = 0; i < integration.originalSlotCount; i++) skeleton.slots[i].appliedPose.attachment = null
        appliedTime = target
        // 0.98.53-rc.27-b39：仅 flow_*/stand_to_sit 播完自动回官方骨架并报 sit；
        // sit_to_stand 播完仍保留 static 尾帧（stand），但由 step 在非 busy 完成态保持帧，
        // 不再每帧清官方插槽吞掉聊天动作/表情/眨眼/口型——由 playSpineAction 自动 restore()。
        if (target >= duration && /^(flow_|stand_to_sit)/.test(active)) {
          complete = true
          onPose('sit')
          const finished = { name: active, time: target, pose: 'sit', events: events.slice(), calibration }
          restore()
          lastCompleted = finished; complete = true; appliedTime = target
        } else if (target >= duration && active && /^sit_to_stand|^walk_(left|right)_turn/.test(active) && !complete) {
          complete = true
          onPose('stand')
          const finished = { name: active, time: target, pose: 'stand', events: events.slice(), calibration }
          lastCompleted = finished; complete = true; appliedTime = target
        }
        return true
      }
      function walk (message) {
        if (!message.on) {
          if (!message.completed && active && /^(flow_|walk_|sit_to_stand)/.test(active)) restore()
          return true
        }
        const spec = message.videoMotion
        const name = spec?.name || (message.dir < 0 ? 'flow_left' : 'flow_right')
        const start = spec?.startedAt ?? now()
        if (spec?.riseAt != null && now() < start) return play('sit_to_stand', { startedAt: spec.riseAt, schedule: { name, startedAt: start } })
        return play(name, { startedAt: start })
      }
      function pose (wanted) {
        // 0008_01 官方骨架就是原生坐姿：immediate 坐下/近距落座直接回官方骨架（180ms 淡入），
        // 绝不播 10 秒 stand_to_sit；行走/起身流仍只在真实长距离移动时启用。
        if (wanted === 'sit') {
          if (active) restore()
          lastCompleted = null
          return true
        }
        if (!active && lastCompleted?.pose === 'stand') return true
        // A walk owns both turns and its seated finish; a repeated sit cannot reset it.
        if (active && /^flow_/.test(active) && !complete) return true
        if (active && /^sit_to_stand/.test(active)) return true
        return play('sit_to_stand')
      }
      function snapshot () {
        return { active, complete, time: appliedTime, phase: lastPhase, events: events.slice(), calibration, lastCompleted,
          pages: [...cache].filter(([, item]) => item.loaded).map(([name]) => name), peakPages,
          originalAnimations: integration.originalAnimationCount, totalAnimations: data.animations.length,
          ...controller.status(), error: errorText }
      }
      // 0.98.53-rc.27-b39：owns 保持「视频层仍占着插槽」（含 complete 静态尾帧），
      // busy 只表示仍在播放——playSpineAction 用 `owns() && !busy()` 自动 restore 恢复官方骨架。
      function owns () { return !!active }
      function busy () { return !!active && !complete }
      return { play, walk, pose, restore, step, snapshot,
        owns, busy,
        dispose () { restore(); disposed = true; for (const name of [...cache.keys()]) drop(name) }
      }
    }
    return { integration, bind }
  }
  return { load }
})
