'use strict'
/* R-b39-ux-furniture-gamemode-and-expression-suite regression suite.
 * Covers: independent bounded furniture window geometry, game-mode seated hold
 * and whole-body anchor safety, zero-walk near sitting, multi-track expression
 * mixing, 0008_01 action/expression preset coverage, quiet/no-TTS inline action
 * execution, and clean stage/action markers across streaming and final output. */
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')

const APP = path.join(__dirname, '..')
const read = (rel) => fs.readFileSync(path.join(APP, rel), 'utf8')

const DUAL = [
  { id: 1, primary: true, bounds: { x: 0, y: 0, width: 2560, height: 1440 }, workArea: { x: 0, y: 0, width: 2560, height: 1400 } },
  { id: 2, primary: false, bounds: { x: -2560, y: 0, width: 2560, height: 1440 }, workArea: { x: -2560, y: 0, width: 2560, height: 1400 } }
]

function createSpineFixture (opts = {}) {
  const ep = require('../src/shared/expression-presets')
  const names = new Set(opts.anims || [])
  let nextTrack = 0
  const calls = []
  const mixer = require('../src/renderer/shared/spine-expressions').create({
    hasAnim: (n) => names.has(n),
    setAnimation: (track, anim, loop) => {
      calls.push({ track, anim, loop })
      if (anim) nextTrack = track + 1
    },
    later: (fn, ms) => { calls.push({ schedule: ms }); return ms },
    cancel: () => {}
  })
  return { ep, names, mixer, calls, get nextTrack () { return nextTrack } }
}

function animNamesFromReference () {
  const ref = path.join(APP, 'output/0008_01_motion_pipeline/Spine_0008_01_integrated/official_reference')
  let out = []
  try {
    const files = fs.readdirSync(ref)
    const json = files.find((f) => /\.json$/i.test(f))
    if (json) {
      const data = JSON.parse(fs.readFileSync(path.join(ref, json), 'utf8'))
      out = (data.animations || []).map((a) => a.name)
    }
  } catch {}
  if (!out.length) out = fs.readFileSync(path.join(APP, 'work/_0008_anim_names.json'), 'utf8') && JSON.parse(fs.readFileSync(path.join(APP, 'work/_0008_anim_names.json'), 'utf8'))
  return new Set(out)
}

test('bounded furniture window wraps the sofa with shadow bleed on the secondary display only', () => {
  const furniture = require('../src/main/companion/furniture')
  const fb = require('../src/main/furnitureBounded')
  const d2 = DUAL[1]
  const items = furniture.layoutFor(d2, 1)
  assert.equal(items.length, 1)
  const item = items[0]
  const rect = fb.computeFurnitureBoundedRect({ displayId: d2.id, items, displays: DUAL })
  assert.ok(rect, 'rect exists')
  assert.equal(rect.displayId, 2)
  assert.ok(rect.x <= item.x - 20 && rect.y <= item.y - 20, 'shadow bleed wraps left/top')
  assert.ok(rect.x + rect.width >= item.x + item.w + 20, 'shadow bleed wraps right')
  assert.ok(rect.y + rect.height >= item.y + item.h + 20, 'shadow bleed wraps bottom')
  assert.ok(rect.x >= d2.bounds.x && rect.x + rect.width <= d2.bounds.x + d2.bounds.width, 'does not leak past left/right display bounds')
  assert.ok(rect.y >= d2.bounds.y && rect.y + rect.height <= d2.bounds.y + d2.bounds.height, 'does not leak past top/bottom display bounds')
  assert.ok(fb.containsTitleZone(rect, items), 'sofa is strictly inside its bounded furniture window')
  // The sofa is strictly on the secondary display, never on the primary gaming display.
  assert.ok(item.x + item.w <= 0, 'sofa is confined to the left/secondary display')
  // Missing display or empty layout → no window rect.
  assert.equal(fb.computeFurnitureBoundedRect({ displayId: 999, items, displays: DUAL }), null)
  assert.equal(fb.computeFurnitureBoundedRect({ displayId: d2.id, items: [], displays: DUAL }), null)
})

test('bounded furniture window is static and never moves with the role window', () => {
  const main = read('src/main/main.js')
  const pet = read('src/renderer/overlay/pet.js')
  const html = read('src/renderer/overlay/index.html')
  const furnitureHtml = read('src/renderer/overlay/furniture.html')
  const fw = read('src/renderer/overlay/furniture-window.js')
  // Main owns an independent furniture BrowserWindow (not in overlayWins).
  assert.match(main, /let furnitureWin = null/)
  assert.match(main, /const win = new BrowserWindow\(\{[\s\S]*?frame: false[\s\S]*?transparent: true[\s\S]*?skipTaskbar: true[\s\S]*?focusable: false/)
  assert.match(main, /furnitureWin = win/)
  assert.match(main, /win\.setIgnoreMouseEvents\(true\)/)
  // Topmost is always restored below the role window.
  assert.match(main, /function raiseFurnitureBelowRole[\s\S]*?raiseTopmost\(furnitureWin\)[\s\S]*?raiseTopmost\(role\)/)
  // Renderer hides #petFurniture in bounded mode instead of drawing it inside the moving role window.
  assert.match(pet, /if \(window\.__overlayBounded\) \{[\s\S]*?box\.hidden = true/)
  assert.match(furnitureHtml, /furniture-window\.js/)
  assert.match(furnitureHtml, /furniture3d\.js/)
  assert.ok(!read('src/renderer/overlay/furniture-window.js').includes('window.__overlayBounded'), 'furniture window is its own host')
  // Geometry only depends on furniture layout + display, not the role position.
  const geomFn = main.match(/function syncFurnitureWindow \(lay\) \{[\s\S]*?\n\}/)?.[0] || ''
  assert.ok(geomFn.includes('data.items') && geomFn.includes('displayId: data.displayId'))
  assert.ok(!/getPos\(\)|pet\.getPos|state\.pos/.test(geomFn), 'furniture rect must not depend on role position')
  assert.match(fw, /function render \(\)[\s\S]*?wb\.x/)
  // Furniture window sync is wired for display changes, scale changes, furniture toggles and nap.
  assert.match(main, /display-metrics-changed[^\n]*syncFurnitureWindow/)
  assert.match(main, /if \(ch === 'pet:furniture'\) \{[\s\S]*?syncFurnitureWindow\(data\)/)
  assert.match(main, /if \(ch === 'pet:config'\) \{[\s\S]*?scale[\s\S]*?syncFurnitureWindow/)
  assert.match(main, /if \(key === 'bounded'[\s\S]*?syncFurnitureWindow/)
})

test('game mode keeps a seated role on the sofa and setQuiet never leaves rest', () => {
  const game = read('src/main/gameMode.js')
  const pet = read('src/main/companion/pet.js')
  assert.match(pet, /function setQuiet \(on\) \{[\s\S]*?stopWalk\(\)[\s\S]*?walkTimer = null[\s\S]*?scheduleWander\(\)/)
  const quietBody = pet.match(/function setQuiet \(on\) \{[\s\S]*?\n\}/)?.[0] || ''
  assert.ok(!/leaveFurnitureRest|leaveCard|leaveGroundRest/.test(quietBody), 'setQuiet must not leave the seat')
  assert.match(game, /const seated = !!\(pet\.isRestingOnSeat && pet\.isRestingOnSeat\(\)\)/)
  assert.match(game, /const userCornerExplicit = !!\(c\.gameModeCorner && c\.gameModeCorner !== 'auto' && c\.gameModeCorner !== 'none'\)/)
  assert.match(game, /const canMove = userCornerExplicit && !seated && sameDisplay/)
  assert.match(game, /saved = \{ pos: prevPos,[^\n]*moved: canMove, corner, seated, sameDisplay \}/)
  assert.match(pet, /isRestingOnSeat: \(\) => !!\(furnRest \|\| rest \|\| groundRest\)/)
})

test('whole-body anchor safety keeps +24% video headroom inside display for all corners and scales', () => {
  const safety = require('../src/main/companion/anchorSafety')
  const d = DUAL[1]
  const work = d.workArea, bounds = d.bounds
  for (const scale of [0.4, 0.6, 0.8, 1, 1.3]) {
    const m = safety.stageMetrics({ scale, isVideoTarget: true })
    assert.ok(m.fullH >= Math.ceil(520 * scale * 1.24) - 1)
    for (const pos of [{ x: work.x, y: work.y }, { x: work.x + work.width, y: work.y }, { x: work.x + work.width - 80, y: work.y + 150 }, { x: work.x + 80, y: work.y + work.height - 6 }]) {
      const safe = safety.clampFullBodyAnchor({ pos, workArea: work, displayBounds: bounds, scale, isVideoTarget: true })
      assert.ok(safe.x - m.stageW / 2 >= work.x, 'left edge inside workArea, scale ' + scale)
      assert.ok(safe.x + m.stageW / 2 <= work.x + work.width, 'right edge inside workArea, scale ' + scale)
      assert.ok(safe.y - m.fullH >= work.y, 'head below workArea top, scale ' + scale)
      assert.ok(safe.y - m.fullH >= bounds.y, 'head never clipped by display top, scale ' + scale)
      assert.ok(safe.y <= work.y + work.height, 'feet stay on-screen')
    }
  }
  // Bounded overlay geometry embeds the same clamp for top-left near display top.
  const bounded = require('../src/main/boundedOverlay')
  const r = bounded.computeBoundedRect({ pos: { x: work.x + 10, y: work.y + 5 }, scale: 1, displays: DUAL, isVideoTarget: true })
  assert.ok(r.headTop >= work.y, 'bounded window anchor headroom >= workArea top')
  assert.ok(r.anchor.x - 150 >= work.x && r.anchor.x + 150 <= work.x + work.width, 'stage width stays inside host display')
  // main.js runtime scale wiring uses active game mode scale for bounds.
  const main = read('src/main/main.js')
  assert.match(main, /function overlayEffectiveScale[\s\S]*?gameMode[\s\S]*?effectiveScale\(\)/)
  assert.match(main, /scale: overlayEffectiveScale\(\)/)
  const gm = read('src/main/gameMode.js')
  assert.match(gm, /const rawScale = active && Number\.isFinite\(activeScale\) \? activeScale : Number\(c0\.petScale\)/)
  const pet = read('src/main/companion/pet.js')
  assert.match(pet, /clampFullBodyAnchor\(\{[\s\S]*?workArea: host\.workArea \|\| host\.bounds[\s\S]*?displayBounds: host\.bounds/)
  // Renderer rescales video headroom and GL viewport on scale changes.
  const ov = read('src/renderer/overlay/pet.js')
  assert.match(ov, /function applyScale \(s, reload\) \{[\s\S]*?syncVideoHeadroom\(\)[\s\S]*?spineRuntime\.resize\(\)/)
})

test('near/in-place sitting never triggers walk flow_right/flow_left or stand_to_sit video', () => {
  const pet = read('src/main/companion/pet.js')
  assert.match(pet, /function walkTo \(targetX, speed, onDone\) \{[\s\S]*?<= 64[\s\S]*?return/)
  for (const fn of ['restOnCard', 'visitFurniture']) {
    const body = pet.match(new RegExp('function ' + fn + ' \\([^)]*\\) \\{[\\s\\S]*?\\n\\}'))?.[0] || ''
    assert.ok(body.includes('<= 64'), fn + ' skips walkTo within 64px')
    assert.ok(/immediate: true/.test(body), fn + ' broadcasts immediate sit pose')
    assert.ok(/if \(near\) \{ land\(\); return \}/.test(body), fn + ' lands without walking')
  }
  assert.match(pet, /broadcast\('pet:pose', \{ pose: 'sit' \}\)/) // restInPlace/sitOnCommand
  const player = read('src/renderer/shared/spine-video-player.js')
  assert.match(player, /function pose \(wanted\) \{[\s\S]*?if \(wanted === 'sit'\) \{[\s\S]*?if \(active\) restore\(\)[\s\S]*?return true/)
  assert.ok(!/return play\(wanted === 'sit' \? 'stand_to_sit' : 'sit_to_stand'\)/.test(player), 'pose(sit) must not play stand_to_sit')
  assert.match(player, /function owns \(\) \{ return !!active \}/)
  assert.match(player, /function busy \(\) \{ return !!active && !complete \}/)
  // Static completed tail no longer strips official slots every frame.
  assert.match(player, /if \(complete\) \{[\s\S]*?state\.update\(0\)[\s\S]*?return true\s*\}/)
})

test('multi-track facial mixer layers fx/brow/eye/mouth independently and yields mouth while talking', () => {
  const fx = createSpineFixture({ anims: ['facial_add_blush_001_on', 'facial_add_blush_000_off', 'facial_eyebrow_002_idle', 'facial_eye_004_active', 'facial_mouth_001_active'] })
  const shown = fx.mixer.set({ fx: 'facial_add_blush_001_on', brow: 'facial_eyebrow_002_idle', eye: 'facial_eye_004_active', mouth: 'facial_mouth_001_active', holdMs: 6000 })
  assert.equal(shown.applied.length, 4)
  assert.deepEqual(shown.applied.map((a) => a.track), [5, 9, 10, 11])
  const tr = fx.mixer.snapshot().tracks
  assert.deepEqual(tr, { fx: 5, brow: 9, eye: 10, mouth: 11 })
  assert.equal(fx.mixer.eyeHeld(), true, 'eye channel holds blink gate')
  // While real TTS lip-sync is active, mouth channel yields; other channels stay.
  fx.mixer.setTalkActive(true)
  const r2 = fx.mixer.set({ fx: 'facial_add_blush_001_on', brow: 'facial_eyebrow_002_idle', eye: 'facial_eye_004_active', mouth: 'facial_mouth_001_active', holdMs: 6000 })
  assert.ok(!r2.applied.some((a) => a.channel === 'mouth'), 'mouth yields while talking')
  assert.ok(r2.applied.some((a) => a.channel === 'eye'))
  fx.mixer.setTalkActive(false)
  const r3 = fx.mixer.set({ mouth: 'facial_mouth_001_active', holdMs: 6000 })
  assert.equal(r3.applied[0].channel, 'mouth')
  // Each channel holds an independent timer and clears via setEmptyAnimation fade.
  assert.ok(fx.calls.some((c) => c.schedule === 6000))
  const cleared = fx.mixer.clear('eye', 0.3)
  assert.equal(cleared, true)
  assert.equal(fx.mixer.eyeHeld(), false)
  assert.ok(Array.isArray(fx.calls))
})

test('0008_01 action/expression presets and missing sit groups resolve to verified animations', () => {
  const ep = require('../src/shared/expression-presets')
  const anims = animNamesFromReference()
  assert.ok(anims.size > 700, 'reference 0008_01 animation list loaded: ' + anims.size)
  // All 9 former missing sit groups are covered by overrides with real 0008_01 animations.
  for (const gid of ['grp_b_01', 'grp_b_02', 'grp_b_03', 'grp_b_05', 'grp_b_07', 'grp_b_12', 'grp_b_13', 'grp_fg_026', 'grp_fg_032']) {
    const mapped = ep.GROUP_OVERRIDES_0008[gid]
    assert.ok(Array.isArray(mapped) && mapped.length, gid + ' override present')
    for (const n of mapped) assert.ok(/^drv:/.test(n) || anims.has(n), gid + ' → ' + n + ' exists in 0008_01')
  }
  // At least 16 presets, every animation in every preset exists in 0008_01.
  assert.ok(ep.PRESET_LIST.length >= 16, 'preset count ' + ep.PRESET_LIST.length)
  const required = /开心|轻笑|害羞|惊讶|思考|疑惑|认同|否定|叉腰|俏皮|安慰|难过|委屈|尴尬|困倦|挥手/
  for (const p of ep.PRESET_LIST) {
    for (const n of ep.presetAnimations(p)) {
      assert.ok(/^drv:/.test(n) || anims.has(n), p.id + ' → ' + n + ' missing in 0008_01')
    }
    assert.ok(p.fx == null || anims.has(p.fx), p.id + ' fx exists')
    assert.ok(p.brow && anims.has(p.brow), p.id + ' brow exists')
    assert.ok(p.eye && anims.has(p.eye), p.id + ' eye exists')
    assert.ok(p.mouth && anims.has(p.mouth), p.id + ' mouth exists')
    assert.ok(p.body.length >= 2, p.id + ' body gesture layered')
  }
  for (const id of ['happy', 'smile', 'shy', 'surprised', 'think', 'confused', 'agree', 'disagree', 'proud', 'playful', 'comfort', 'sad', 'aggrieved', 'awkward', 'sleepy', 'wave']) {
    const p = ep.PRESETS[id]
    assert.ok(p, 'preset ' + id)
    assert.ok(required.test(required.source) && p.triggers.some((t) => new RegExp(required.source).test(t)), id + ' covers required trigger family')
  }
  // SPINE_WORD_MAP words missing from 0008_01 via catalog overrides must not fall to buzzAction.
  global.window = global
  delete require.cache[require.resolve('../src/renderer/shared/spine-words')]
  require('../src/renderer/shared/spine-words')
  const cat = global.SPINE_GROUP_CATALOG, map = global.SPINE_WORD_MAP
  function resolve (word) {
    const e = map[word]
    if (!e) return []
    const order = ['sit', 'stand']
    for (const sk of order) {
      const gid = e[sk]
      if (!gid) continue
      const info = cat[sk] && cat[sk][gid]
      const own = info && (info.anims || []).filter((n) => /^drv:/i.test(n) || anims.has(n))
      if (own && own.length) return own
      const ov = ep.GROUP_OVERRIDES_0008[gid]
      if (ov && ov.length) return ov
    }
    return []
  }
  const missing = []
  for (const w of Object.keys(map)) if (!resolve(w).length) missing.push(w)
  assert.deepEqual(missing, [], 'no SPINE_WORD_MAP entries fall back to buzzAction / missing animation')
  // Every preset trigger resolves through the expression preset resolver too.
  for (const p of ep.PRESET_LIST) for (const t of p.triggers) assert.equal(ep.resolvePreset(t)?.id, p.id, 'trigger ' + t + ' resolves to ' + p.id)
})

test('isQuiet / !readReply inline acts still execute and channels stay wired to callbacks', () => {
  const ov = read('src/renderer/overlay/pet.js')
  // Assistant done executes extracted acts regardless of readReply/isQuiet/speechPlan.
  assert.match(ov, /window\.aura\.onAssistantDone[\s\S]*?const doneActs = (?:typeof extractReplyActs === 'function' \? extractReplyActs\(line\) : \[\])[\s\S]*?if \(doneActs\.length\) \{ try \{ playActions/)
  assert.match(ov, /const doneActOpts = \{ inlineActsHandled: doneActs\.length > 0 \}/)
  assert.match(ov, /bubbleHoldVoice\(line, \{ \.\.\.doneActOpts/)
  // pet_say executes ⟦act:…⟧ before speech/silence branch.
  assert.match(ov, /const sayActs = extractReplyActs\(cmd\.text \|\| ''\)[\s\S]*?playActions\(sayActs/)
  assert.match(ov, /if \(cmd\.speak === false\)[^\n]*bubbleShow\(cmd\.text\)/)
  assert.match(ov, /bubbleHoldVoice\(cmd\.text, \{ \.\.\.volOpts, inlineActsHandled: sayActs\.length > 0 \}\)/)
  // bubbleHoldVoice's text-only (!readReply || isQuiet) and fallback paths run inline acts.
  assert.match(ov, /const runBubbleActs = \(\) => \{[\s\S]*?extractReplyActs\(content\)[\s\S]*?playActions\(lineActs/)
  assert.match(ov, /bubbleShow\(opts\?\.display \|\| content\)\s*\n\s*revealed = true\s*\n\s*runBubbleActs\(\)/)
  // Streaming delta passes through a lightweight stripper before the bubble.
  assert.match(ov, /const streamVisible = \(raw\) => \{[\s\S]*?replyDelivery\.visible/)
  assert.match(ov, /if \(asstBuf && \(!readReply \|\| isQuiet\(\)\)\) \{ const st = streamVisible\(asstBuf\)/)
  // Speech-script acts extractor exists and is loaded.
  const ss = require('../src/shared/speech-script')
  assert.equal(typeof ss.actsOf, 'function')
  assert.deepEqual(ss.actsOf('こんにちは。⟦act:轻笑/挥手⟧'), ['轻笑', '挥手'])
  // playSpineAction restores completed/owning video before playing gestures/faces.
  assert.match(ov, /if \(ctx\.video\.busy\(\)\) return true[\s\S]*?if \(ctx\.video\.owns\(\)\) ctx\.video\.restore\(\)/)
  // Chat-driven acts bypass the ambient throttle in main.
  const am = read('src/main/assistant/index.js')
  assert.ok(am.includes("{ actions: rm.slice(0, 1), chat: true }"), 'reply mood acts pass chat:true')
  assert.ok(am.includes("{ actions: wishOnly.slice(0, 2), chat: true }"), 'reply wish acts pass chat:true')
  assert.match(read('src/main/petBridge.js'), /function governActions \(words, flags\)[\s\S]*?flags\.chat === true/)
})

test('stage/action/expr markers are stripped from all reply outputs without harming titles', () => {
  const rt = require('../src/shared/reply-text')
  const rd = require('../src/shared/reply-delivery')
  const pb = require('../src/main/petBridge')
  const samples = [
    'えっ【动作:shy】そうなんだ',
    'あのね【表情:微笑】ありがとう',
    'ほら[action:think]どう？',
    'これ[expr:smile]見て',
    'ねえ<pet_act>【拍手】</pet_act>聞いて',
    '今日は【少し照れる】嬉しい',
    'そう。【她转过目光，深吸了一口气把乱撞的心跳压回去，表情认真了几分】行こう。'
  ]
  for (const s of samples) {
    const v = rd.visible(s), p = rt.plainText(s), q = rt.readableText(s), sp = rt.speechText(s)
    for (const out of [v, p, q, sp]) {
      assert.ok(!/(?:\[|【|<)\s*(?:action|expr|expression|actions|动作|行动|表情|神态|pet_act)/i.test(out), 'label leaked: ' + out)
      assert.ok(!out.includes('少し照れる') && !out.includes('转过目光'), 'stage body leaked: ' + out)
    }
  }
  // Legitimate brackets are preserved.
  const title = '【第一版·炼金工房】的故事'
  assert.equal(rd.visible(title), title)
  assert.equal(rt.plainText(title), title)
  assert.equal(rt.readableText(title), title)
  // Streaming unclosed markers/tags are hidden until closed.
  assert.equal(rd.visible('你好[action:shy'), '你好')
  assert.equal(rd.visible('你好【害羞'), '你好')
  assert.equal(rd.visible('你好<pet_act>【拍手'), '你好')
  // Full extraction of multiple stage directions (no 2-item cap).
  const multi = pb.extractInlineAct('【害羞】【点头】【思考】三连')
  assert.deepEqual(multi.actions, ['害羞', '真诚回应', '思考'])
  assert.equal(multi.text, '三连')
  assert.equal(pb.normalizeSayText('【第一版·炼金工房】[action:think] 你好'), '【第一版·炼金工房】 你好')
})

test('R-b39 wiring checks: scripts loaded before pet.js and new modules are required', () => {
  const html = read('src/renderer/overlay/index.html')
  assert.ok(html.indexOf('src="../../shared/expression-presets.js"') < html.indexOf('src="pet.js"'))
  assert.ok(html.indexOf('src="../shared/spine-expressions.js"') < html.indexOf('src="pet.js"'))
  assert.ok(html.indexOf('src="../shared/spine-expressions.js"') > html.indexOf('src="../shared/spine-posture.js"'))
  const pet = read('src/renderer/overlay/pet.js')
  assert.match(pet, /const presetMod = window\.RyzaExpressionPresets/)
  assert.match(pet, /window\.SpineExpressions\.create\(/)
})
