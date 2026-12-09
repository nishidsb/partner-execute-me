const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const { pathToFileURL, fileURLToPath } = require('node:url')
const profile = require('../src/shared/spine-video-profile')
const player = require('../src/renderer/shared/spine-video-player')
const adapter = require('../src/renderer/shared/spine-video-adapter')
const root = path.resolve(__dirname, '..')
const assets = path.join(root, 'resources/spine-video/0008_01')
const approved = path.join(root, 'output/0008_01_motion_pipeline/Spine_0008_01_integrated')
const manifest = JSON.parse(fs.readFileSync(path.join(assets, 'integration_manifest.json')))
async function fixture () {
  const S = await import('@esotericsoftware/spine-core')
  const official = path.join(approved, 'official_reference')
  const atlasFile = fs.readdirSync(official).find(n => n.endsWith('.atlas'))
  const skelFile = fs.readdirSync(official).find(n => n.endsWith('.skel'))
  const atlas = new S.TextureAtlas(fs.readFileSync(path.join(official, atlasFile), 'utf8'))
  const data = new S.SkeletonBinary(new S.AtlasAttachmentLoader(atlas)).readSkeletonData(new Uint8Array(fs.readFileSync(path.join(official, skelFile))))
  let clock = 100000, disposed = 0
  const resource = await player.load({ Spine: S, data, adapter, baseURL: pathToFileURL(assets + path.sep).href,
    fetcher: async url => ({ ok: true, json: async () => JSON.parse(fs.readFileSync(fileURLToPath(url))), text: async () => fs.readFileSync(fileURLToPath(url), 'utf8') }),
    makeImage: () => ({ set src (v) { if (v) queueMicrotask(() => this.onload?.()) } }),
    makeTexture: () => ({ setFilters () {}, setWraps () {}, dispose () { disposed++ } }) })
  const skeleton = new S.Skeleton(data), state = new S.AnimationState(new S.AnimationStateData(data))
  const idle = data.animations.find(a => /^motion.*idle$/i.test(a.name))
  state.setAnimation(0, idle.name, true).trackTime = 1.25
  state.setEmptyAnimation(5, 0.2)
  const poses = [], errors = []
  const session = resource.bind(skeleton, state, { now: () => clock, onPose: p => poses.push(p), onError: e => errors.push(e.message) })
  return { S, session, skeleton, state, idle, poses, errors, setTime: t => { clock = t }, getDisposed: () => disposed,
    async sample (seconds) { clock = 100000 + seconds * 1000; for (let i = 0; i < 5; i++) { if (session.step()) return; await new Promise(r => setImmediate(r)) } throw Error('Texture never became ready') } }
}
test('native sequences preserve every approved left/right frame and restore official animation', async () => {
  for (const flow of manifest.flows) {
    const f = await fixture()
    assert.equal(f.session.play(flow.id), true)
    for (let i = 0; i < flow.frameCount; i++) {
      await f.sample((i + 0.5) / 24)
      const got = f.session.snapshot(), expected = flow.frames[i]
      assert.equal(got.attachment, expected.attachment, flow.id + ' attachment ' + i)
      assert.equal(got.sequenceIndex, expected.index, flow.id + ' index ' + i)
      assert.equal(got.visibleOfficial, 0)
      assert.ok(got.pages.length <= 2)
    }
    await f.sample(flow.duration + 1)
    const held = f.session.snapshot()
    assert.equal(held.complete, true)
    assert.equal(f.session.busy(), false)
    assert.equal(f.session.owns(), false)
    assert.equal(held.attachment, null)
    assert.ok(held.visibleOfficial > 0)
    assert.equal(held.lastCompleted.name, flow.id)
    assert.deepEqual(held.events.map(e => e.phase), [0, 1, 2, 3, 4, 5])
    assert.deepEqual(f.poses, ['sit'])
    f.session.pose('sit')
    assert.equal(f.session.snapshot().active, null)
    assert.equal(f.session.restore(), true)
    assert.equal(f.state.tracks[0].animation.name, f.idle.name)
    assert.equal(f.state.tracks[0].trackTime, 1.25)
    assert.equal(f.session.snapshot().attachment, null)
    assert.ok(f.session.snapshot().visibleOfficial > 0)
    assert.deepEqual(f.errors, [])
    assert.ok(f.getDisposed() > 0)
    f.session.dispose()
  }
})
test('seated departure plays the real rise before the selected turn, then interrupts safely', async () => {
  const f = await fixture()
  f.session.walk({ on: true, dir: 1, videoMotion: { name: 'flow_right', riseAt: 100000, startedAt: 110000 } })
  await f.sample(3)
  assert.equal(f.session.snapshot().active, 'sit_to_stand')
  await f.sample(10.01)
  assert.equal(f.session.snapshot().active, 'flow_right')
  assert.equal(f.session.snapshot().sequenceIndex, 0)
  f.session.walk({ on: false })
  assert.equal(f.session.owns(), false)
  assert.equal(f.session.snapshot().attachment, null)
  assert.ok(f.session.snapshot().visibleOfficial > 0)
  await new Promise(r => setImmediate(r))
  assert.deepEqual(f.errors, [])
  f.session.dispose()
})
test('single clips use the correct order and retain the final pose', async () => {
  for (const [name, expected, pose] of [['stand_to_sit', 0, 'sit'], ['sit_to_stand', 239, 'stand'], ['walk_left_turn', 239, 'stand'], ['walk_right_turn', 239, 'stand']]) {
    const f = await fixture()
    f.session.play(name)
    await f.sample(2.1)
    assert.equal(f.session.snapshot().sequenceIndex, name === 'stand_to_sit' ? 189 : 50)
    await f.sample(10)
    if (pose === 'sit') {
      assert.equal(f.session.snapshot().active, null)
      assert.equal(f.session.snapshot().lastCompleted.name, name)
      assert.equal(f.session.snapshot().attachment, null)
      assert.ok(f.session.snapshot().visibleOfficial > 0)
    } else {
      assert.equal(f.session.snapshot().sequenceIndex, expected)
    }
    assert.deepEqual(f.poses, [pose])
    f.session.dispose()
  }
})
test('main movement follows the approved walk phase and settles into seated rest', () => {
  const source = fs.readFileSync(path.join(root, 'src/main/companion/pet.js'), 'utf8')
  let clock = 100000, next = 1
  const intervals = new Map(), timeouts = new Map(), messages = []
  const screen = { getAllDisplays: () => [{ id: 1, bounds: { x: 0, y: 0, width: 1920, height: 1080 }, workArea: { x: 0, y: 0, width: 1920, height: 1080 } }], getDisplayNearestPoint () { return this.getAllDisplays()[0] } }
  const context = { module: { exports: {} }, console,
    require: name => {
      if (name === '../../shared/spine-video-profile') return profile
      if (name === '../store') return { get: () => ({ global: { companion: {} } }) }
      if (name === '../logger') return { log () {} }
      if (name === 'electron') return { screen }
      if (/^(\.\/petlink|\.\/furniture|\.\/ledge)$/.test(name)) return {}
      throw Error('Unexpected dependency: ' + name)
    },
    Date: class extends Date { static now () { return clock } },
    setInterval: f => { const id = next++; intervals.set(id, f); return id }, clearInterval: id => intervals.delete(id),
    setTimeout: f => { const id = next++; timeouts.set(id, f); return id }, clearTimeout: id => timeouts.delete(id)
  }
  vm.runInNewContext(source + `\nmodule.exports.testAccess = { init(visual) { state={visible:true,pos:{x:800,y:900},char:{visual}};broadcast=(kind,data)=>globalThis.messages.push({kind,data}) }, walkTo, roamNow, stopWalk, snapshot:()=>({state,groundRest,walkAnim}) };`, Object.assign(context, { messages }))
  const api = context.module.exports.testAccess
  api.init({ mode: 'spine', spine: { skel: 'C:/assets/crf_skn_002_0008_01.skel' } })
  api.walkTo(300, 46)
  const start = messages.find(m => m.kind === 'pet:walk' && m.data.on).data
  assert.equal(start.videoMotion.name, 'flow_left')
  const tick = t => { clock = 100200 + t * 1000; for (const fn of [...intervals.values()]) fn() }
  tick(1)
  assert.equal(api.snapshot().state.pos.x, 800)
  tick(6)
  assert.ok(api.snapshot().state.pos.x < 800 && api.snapshot().state.pos.x > 300)
  tick(12)
  assert.equal(api.snapshot().state.pos.x, 300)
  tick(19)
  assert.equal(api.snapshot().walkAnim, null)
  assert.ok(api.snapshot().groundRest)
  assert.ok(messages.some(m => m.kind === 'pet:walk' && m.data.completed))
  assert.ok(messages.some(m => m.kind === 'pet:pose' && m.data.pose === 'sit'))
  const previous = messages.filter(m => m.kind === 'pet:walk' && m.data.on).length
  api.roamNow()
  const commands = messages.filter(m => m.kind === 'pet:walk' && m.data.on)
  assert.equal(commands.length, previous + 1, 'Explicit roam must leave seated rest and start a new cycle')
  assert.ok(commands.at(-1).data.videoMotion.riseAt != null, 'Seated departure keeps the full real rise')
  api.stopWalk()
})
test('profile is restricted to the requested skin and preserves both phase windows', () => {
  assert.ok(profile.isTarget({ mode: 'spine', spine: { skel: 'C:\\assets\\crf_skn_002_0008_01.skel' } }))
  assert.equal(profile.isTarget({ mode: 'spine', spine: { skel: 'C:/assets/crf_skn_002_0005_01.skel' } }), false)
  assert.equal(profile.isTarget({ mode: 'vrm', spine: { skel: 'C:/assets/crf_skn_002_0008_01.skel' } }), false)
  for (const dir of [-1, 1]) {
    const p = profile.flow(dir, true), flow = manifest.flows.find(f => f.id === p.name)
    assert.equal(p.duration, flow.duration)
    assert.equal(p.walkStart, flow.phases[2].startTime)
    assert.equal(p.walkEnd, flow.phases[2].endTime)
    assert.equal(profile.progress(p, p.rise + p.walkStart), 0)
    assert.equal(profile.progress(p, p.rise + p.walkEnd), 1)
  }
})
