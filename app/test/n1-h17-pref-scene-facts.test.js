'use strict'
/**
 * H1.7-pref-scene-facts: production preference consumers must pass real
 * fullscreen/gaming facts into the documented scene mapping. Weekday daytime
 * fullscreen leisure must activate leisure-scoped preferences and stop
 * work-scoped ones; leaving fullscreen restores the clock-based scene.
 */
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const APP = path.resolve(__dirname, '..')
const pref = require('../src/main/companion/interactionPref')
const fullscreen = require('../src/main/fullscreen')
const MIN = 60 * 1000

// 2026-12-16 is a Wednesday; 10:00 is inside the workday work scene.
const WORKDAY_MORNING = new Date(2026, 11, 16, 10, 0, 0)

test('liveSceneNow uses real fullscreen state with conservative fallback while pure sceneNow stays clock-only', () => {
  assert.equal(typeof pref.liveSceneNow, 'function', 'interactionPref exports liveSceneNow')
  try {
    fullscreen._handleLine('NORMAL')
    assert.equal(fullscreen.isFull(), false)
    assert.equal(pref.sceneNow({ date: WORKDAY_MORNING, gaming: false }), 'work')
    assert.equal(pref.liveSceneNow({ date: WORKDAY_MORNING, gaming: false }), 'work', 'normal desktop workday daytime stays work')
    assert.equal(pref.liveSceneNow({ date: WORKDAY_MORNING, gaming: true }), 'leisure', 'explicit gaming still leisure')

    fullscreen._handleLine('FULL|424242|movie.exe|0,0|Demo Movie|||0,0,1920,1080')
    assert.equal(fullscreen.isFull(), true)
    assert.equal(pref.liveSceneNow({ date: WORKDAY_MORNING, gaming: false }), 'leisure', 'weekday daytime fullscreen is leisure')
    assert.equal(pref.sceneNow({ date: WORKDAY_MORNING, gaming: false }), 'work', 'pure sceneNow without facts remains clock-only')
    assert.equal(pref.liveSceneNow({ date: new Date(2026, 11, 19, 10, 0, 0), gaming: false }), 'leisure', 'weekend stays leisure')
    assert.equal(pref.liveSceneNow({ date: new Date(2026, 11, 16, 22, 0, 0), gaming: false }), 'leisure', 'weekday evening stays leisure')

    const original = fullscreen.isFull
    try {
      fullscreen.isFull = () => { throw new Error('probe unavailable') }
      assert.equal(pref.liveSceneNow({ date: WORKDAY_MORNING, gaming: false }), 'work', 'fullscreen read failure is conservative false')
      assert.equal(pref.liveSceneNow({ date: WORKDAY_MORNING, gaming: true }), 'leisure', 'gaming still works when fullscreen probe fails')
      assert.equal(pref.liveSceneNow({ date: WORKDAY_MORNING, gaming: false, fullscreen: true }), 'leisure', 'explicit fullscreen fact still honoured')
    } finally {
      fullscreen.isFull = original
    }
  } finally {
    fullscreen._handleLine('NORMAL')
  }
})

test('leisure-scoped question and work-scoped nudge preferences follow real fullscreen facts through extract/apply/allows', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ryza-h17-scene-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  try {
    fullscreen._handleLine('NORMAL')
    const now = WORKDAY_MORNING.getTime()
    const leisureItem = pref.extract('以后休息时多问我一点', { items: [], now })[0]
    assert.equal(leisureItem.scope, 'question')
    assert.equal(leisureItem.action, 'more')
    assert.equal(leisureItem.scene, 'leisure')
    const a = pref.apply(root, leisureItem, { source: 'chat', now })
    assert.equal(a.ok, true)

    const atWork = pref.allows(root, 'question', now, { scene: pref.liveSceneNow({ date: WORKDAY_MORNING, gaming: false }) })
    assert.equal(atWork.scene, 'work')
    assert.equal(atWork.level, 'normal', 'leisure-only question preference is inactive during normal weekday work')

    fullscreen._handleLine('FULL|424242|game.exe|0,0|Game|||0,0,1920,1080')
    const atFullscreen = pref.allows(root, 'question', now, { scene: pref.liveSceneNow({ date: WORKDAY_MORNING, gaming: false }) })
    assert.equal(atFullscreen.scene, 'leisure')
    assert.equal(atFullscreen.level, 'more', 'fullscreen leisure activates the leisure-scoped question preference')
    assert.equal(atFullscreen.item.id, a.added.id)

    fullscreen._handleLine('NORMAL')
    assert.equal(pref.allows(root, 'question', now, { scene: pref.liveSceneNow({ date: WORKDAY_MORNING, gaming: false }) }).level, 'normal', 'leaving fullscreen restores work scene')

    const workItem = pref.extract('以后工作时少提醒我', { items: [], now })[0]
    assert.equal(workItem.scope, 'nudge')
    assert.equal(workItem.action, 'less')
    assert.equal(workItem.scene, 'work')
    const b = pref.apply(root, workItem, { source: 'chat', now })
    assert.equal(b.ok, true)
    const nudgeWork = pref.allows(root, 'nudge', now, { scene: pref.liveSceneNow({ date: WORKDAY_MORNING, gaming: false }) })
    assert.equal(nudgeWork.scene, 'work')
    assert.equal(nudgeWork.level, 'less')
    assert.equal(nudgeWork.mult, 2.5)
    fullscreen._handleLine('FULL|424242|movie.exe|0,0|Movie|||0,0,1920,1080')
    const nudgeFull = pref.allows(root, 'nudge', now, { scene: pref.liveSceneNow({ date: WORKDAY_MORNING, gaming: false }) })
    assert.equal(nudgeFull.scene, 'leisure')
    assert.equal(nudgeFull.level, 'normal', 'work-only nudge preference stops applying in fullscreen leisure')
    assert.equal(nudgeFull.mult, 1)
  } finally {
    fullscreen._handleLine('NORMAL')
  }
})

test('every production preference consumer is wired to liveSceneNow and none keeps the old bare sceneNow call', () => {
  const companion = fs.readFileSync(path.join(APP, 'src/main/companion/index.js'), 'utf8')
  const stage = fs.readFileSync(path.join(APP, 'src/main/companion/stageRunner.js'), 'utf8')
  const assistant = fs.readFileSync(path.join(APP, 'src/main/assistant/index.js'), 'utf8')
  assert.equal((companion.match(/\.sceneNow\s*\(/g) || []).length, 0, 'companion no longer calls bare sceneNow')
  assert.equal((companion.match(/\.liveSceneNow\s*\(/g) || []).length, 6, 'all six companion preference gates use liveSceneNow')
  assert.equal((stage.match(/\.sceneNow\s*\(/g) || []).length, 0, 'stageRunner no longer calls bare sceneNow')
  assert.equal((stage.match(/\.liveSceneNow\s*\(\{\s*gaming\s*\}\)/g) || []).length, 1, 'stageRunner activeScene uses liveSceneNow with gaming')
  assert.equal((assistant.match(/pref\.sceneNow\s*\(\s*\{\s*\}\s*\)/g) || []).length, 0, 'assistant question consumer no longer passes empty facts')
  assert.match(assistant, /pref\.liveSceneNow\(\{\s*gaming:\s*qGaming\s*\}\)/)
  assert.match(assistant, /const qGaming = \(\(\) => \{ try \{ return !!require\('\.\.\/companion\/inferBus'\)\.singleton\.isGamePeriod\(\) \} catch \{ return false \} \}\)\(\)/)
})
