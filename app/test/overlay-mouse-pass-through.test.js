'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const vm = require('node:vm')

const main = fs.readFileSync(require.resolve('../src/main/main.js'), 'utf8')

test('overlay startup and restore keep the pass-through path free of forwarded mouse events', () => {
  const baseline = main.match(/function overlayBaseline \(win\) \{[\s\S]*?\n\}/)?.[0]
  const showNow = main.match(/const showNow = \(\) => \{[\s\S]*?\n    \}/)?.[0]
  assert.ok(baseline, 'overlay baseline exists')
  assert.ok(showNow, 'overlay startup path exists')
  assert.match(baseline, /win\.setIgnoreMouseEvents\(true\)/)
  assert.doesNotMatch(baseline, /forward\s*:\s*true/, 'restoring a missing/empty hit-zone set must not re-enable legacy forwarding')
  assert.match(showNow, /win\.setIgnoreMouseEvents\(true\)/)
  assert.doesNotMatch(showNow, /forward\s*:\s*true/, 'new overlays must not forward full-screen mouse moves while hit zones initialize')
  const legacyRequest = main.match(/ipcMain\.on\('overlay:ignore-mouse',[\s\S]*?\n\}\)/)?.[0]
  assert.ok(legacyRequest, 'legacy renderer request handler exists')
  assert.match(legacyRequest, /win\.setIgnoreMouseEvents\(!!on\)/, 'legacy pass-through requests retain their state transition')
  assert.doesNotMatch(legacyRequest, /forward\s*:\s*true|forward\s*:\s*!!on/, 'legacy requests must not re-enable full-screen mouse forwarding')
  assert.match(main, /screen\.getCursorScreenPoint\(\)/, 'main-process cursor polling remains the hit-zone source')
  assert.match(main, /w\.setIgnoreMouseEvents\(!hot\)/, 'the poll still enables interaction only over a hot zone')
})

test('legacy IPC never forwards mouse moves before hit zones register and yields control afterwards', () => {
  const handlerSource = main.match(/ipcMain\.on\('overlay:ignore-mouse',[\s\S]*?\n\}\)/)?.[0]
  assert.ok(handlerSource, 'production IPC callback exists')
  const calls = []
  let destroyed = false
  const win = { isDestroyed: () => destroyed, setIgnoreMouseEvents: (...args) => calls.push(args) }
  const winKey = new Map([[7, 'display']])
  const overlayWins = new Map([['display', win]])
  const hotRectsByWin = new Map()
  let handler
  vm.runInNewContext(handlerSource, {
    ipcMain: { on: (channel, callback) => { handler = callback } },
    winKey, overlayWins, hotRectsByWin
  })
  const event = { sender: { id: 7 } }
  handler(event, true)
  handler(event, false)
  assert.deepEqual(calls, [[true], [false]], 'pre-registration requests must not enable forwarding')
  hotRectsByWin.set('display', [])
  handler(event, true)
  handler(event, false)
  assert.equal(calls.length, 2, 'poll owns the state even when the registered hit-zone set is empty')
  hotRectsByWin.delete('display')
  destroyed = true
  handler(event, true)
  handler({ sender: { id: 999 } }, true)
  assert.equal(calls.length, 2, 'destroyed and unrecognized windows receive no mouse policy changes')
})
