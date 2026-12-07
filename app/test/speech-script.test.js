'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const { splitSpeechScript: split } = require('../src/shared/speech-script')

test('sentence boundaries retain their punctuation and every sentence of the full text', () => {
  const text = '最初の一言。次のこと！？少し考えて……\n最後まで。'
  const script = split(text)
  assert.deepEqual(script.map(s => s.say), ['最初の一言。', '次のこと！？', '少し考えて……', '最後まで。'])
  assert.equal(script.map(s => s.say).join(''), text.replace(/\s+/g, ''))
})

test('inline actions stay with the following spoken fragment and final actions stay on the last fragment', () => {
  assert.deepEqual(split('⟦act:wave/smile⟧最初。前半⟦act:think⟧後半。⟦act:nod⟧'), [
    { say: '最初。', acts: ['wave', 'smile'] },
    { say: '前半', acts: [] },
    { say: '後半。', acts: ['think', 'nod'] }
  ])
})

test('empty text has no synthetic sentence, while action-only input keeps one empty placeholder', () => {
  assert.deepEqual(split(null), [])
  assert.deepEqual(split(' \n '), [])
  assert.deepEqual(split('⟦act:wave⟧ ⟦act:smile/nod⟧'), [{ say: '', acts: ['wave', 'smile', 'nod'] }])
})

test('long text is fully retained across comma boundaries and hard splits without a twelve-segment cap', () => {
  const text = 'あ'.repeat(30) + '、' + 'い'.repeat(50) + '。' + 'う'.repeat(64 * 14 + 5)
  const script = split(text)
  assert.equal(script[0].say, 'あ'.repeat(30) + '、')
  assert.ok(script.length > 12)
  assert.ok(script.every(s => s.say.length <= 64))
  assert.equal(script.map(s => s.say).join(''), text)
})

test('serializing each sentence with its own action marker preserves sentence/action ownership on a second split', () => {
  const first = split('⟦act:wave⟧最初。⟦act:think⟧二つ目。最後⟦act:nod⟧')
  for (const segment of first) {
    const serialized = (segment.acts.length ? '⟦act:' + segment.acts.join('/') + '⟧' : '') + segment.say
    assert.deepEqual(split(serialized), [segment])
  }
})

test('browser and node load the same splitter, and overlay loads it before pet playback', () => {
  const source = fs.readFileSync(path.join(__dirname, '../src/shared/speech-script.js'), 'utf8')
  const browser = { window: {} }
  vm.runInNewContext(source, browser)
  const text = '⟦act:wave⟧最初。二つ目。'
  assert.deepEqual(JSON.parse(JSON.stringify(browser.window.speechScript.splitSpeechScript(text))), split(text))
  const html = fs.readFileSync(path.join(__dirname, '../src/renderer/overlay/index.html'), 'utf8')
  assert.ok(html.indexOf('src="../../shared/speech-script.js"') >= 0)
  assert.ok(html.indexOf('src="../../shared/speech-script.js"') < html.indexOf('src="pet.js"'))
})
