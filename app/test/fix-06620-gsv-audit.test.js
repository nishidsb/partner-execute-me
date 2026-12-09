/* 0.66.2 本地合成音频体检：speakGptSovits 合成后 audit，有声占比 < 期望 55% 自动重试一次
 * 防的是 22:23 实锤的「弱起/早停」劣化：段1 rms=[110,214,...,0,0,0,706,2423,...] 前 0.6s 几乎无声、
 * 段2 只念半截。宁要弱不要哑，但哑半截的必须重试。 */
const test = require('node:test')
const assert = require('node:assert')
const { auditGsvAudio, expectedMsOf } = require('../src/main/companion/tts')

/** 构造 wav：32000Hz mono int16，segments = [ [ms, 振幅], ... ] */
function buildWav (segments) {
  const sr = 32000
  const chunks = []
  for (const [ms, amp] of segments) {
    const n = Math.floor(sr * ms / 1000)
    for (let i = 0; i < n; i++) chunks.push(Math.round(amp * Math.sin(2 * Math.PI * 220 * i / sr)))
  }
  const pcm = Buffer.alloc(chunks.length * 2)
  chunks.forEach((v, i) => pcm.writeInt16LE(Math.max(-32768, Math.min(32767, v)), i * 2))
  const header = Buffer.alloc(44)
  header.write('RIFF', 0); header.writeUInt32LE(36 + pcm.length, 4); header.write('WAVE', 8)
  header.write('fmt ', 12); header.writeUInt32LE(16, 16); header.writeUInt16LE(1, 20)
  header.writeUInt16LE(1, 22); header.writeUInt32LE(sr, 24); header.writeUInt32LE(sr * 2, 28)
  header.writeUInt16LE(2, 32); header.writeUInt16LE(16, 34)
  header.write('data', 36); header.writeUInt32LE(pcm.length, 40)
  return Buffer.concat([header, pcm])
}

test('0.66.2 expectedMsOf：130ms/字、下限 400ms', () => {
  assert.strictEqual(expectedMsOf('はいはい、聞こえてる。'), 11 * 130, '11 字 × 130ms')
  assert.strictEqual(expectedMsOf('ん？'), 400, '2 字不足下限取 400ms')
  assert.strictEqual(expectedMsOf(''), 400, '空文本也取下限')
})

test('0.66.2 auditGsvAudio：健康语音过、弱起早停判坏、解析失败不拦', () => {
  // 健康短句：bc05 同款——满幅语音 1.4s，7 字期望 910ms，有声远超 55%
  const good = auditGsvAudio(buildWav([[1400, 8000], [100, 0]]), 'おおっ！ありがとう')
  assert.ok(good && good.voicedMs >= good.expectedMs * 0.55, '健康语音必须过（voiced ' + good.voicedMs + 'ms / expected ' + good.expectedMs + 'ms）')
  // 段1 同款劣化：弱起 600ms（rms<峰值12%）+ 静音 300ms + 短爆 400ms，11 字期望 1430ms
  const bad = auditGsvAudio(buildWav([[600, 120], [300, 0], [400, 8000], [200, 0]]), 'はいはい、聞こえてる。')
  assert.ok(bad && bad.voicedMs < bad.expectedMs * 0.55, '弱起+截断必须判坏（voiced ' + bad.voicedMs + 'ms / expected ' + bad.expectedMs + 'ms）')
  // 早停：语音只有半截
  const cut = auditGsvAudio(buildWav([[500, 8000], [200, 0]]), 'ちゃんと聞こえてるよ。')
  assert.ok(cut && cut.voicedMs < cut.expectedMs * 0.55, '半截语音必须判坏')
  // 非 wav / 空缓冲 → null（不拦，宁要原样）
  assert.strictEqual(auditGsvAudio(Buffer.from('not a wav'), 'あ'), null)
  assert.strictEqual(auditGsvAudio(null, 'あ'), null)
})

test('0.66.2 tts.js speakGptSovits 必须有体检+重试护栏（静态）', () => {
  const fs = require('fs')
  const path = require('path')
  const src = fs.readFileSync(path.join(__dirname, '../src/main/companion/tts.js'), 'utf8')
  assert.ok(/auditGsvAudio\(buf, text\)/.test(src), '合成后必须体检')
  assert.ok(/best\.ratio >= 0\.55/.test(src), '有声 ≥55% 直接返回')
  assert.ok(/重试一次/.test(src), '不过必须重试一次')
  assert.ok(/宁要弱不要哑/.test(src), '重试仍差要留日志说明兜底策略')
  assert.ok(/if \(!refAudio\)/.test(src), 'refAudio 守卫必须判参数本身（body 已序列化）')
})
