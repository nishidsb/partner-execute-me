/* 0.66.4 机械音消除：A/B 实锤默认 temp1.0 是机械感主犯（镔 22:54「A 最明显，bcd 都不明显」）
 * 定案 B 配方写死回退链：temperature 0.6 + top_p 0.9 + 短文本 cut0（消拼接断裂）。 */
const test = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const path = require('path')

const R = (p) => fs.readFileSync(path.join(__dirname, p), 'utf8')

test('0.66.4 speakGptSovits 采样参数：B 配方写死（temp0.6/top_p0.9/cut0 自适应）', () => {
  const src = R('../src/main/companion/tts.js')
  const m = src.match(/const cut = [\s\S]*?const body = JSON\.stringify\(\{[\s\S]*?\}\)/)
  assert.ok(m, '采样参数块必须存在')
  const body = m[0]
  assert.ok(body.includes('temperature: 0.6'), 'temperature 必须 0.6（机械感主犯是默认 1.0）')
  assert.ok(body.includes('top_p: 0.9'), 'top_p 必须 0.9')
  assert.ok(body.includes("cut0"), '短文本必须整句不切分（消 9880 二次切分的拼接断裂）')
  assert.ok(body.includes("cut5"), '长文本必须回退 cut5（防超长推理）')
  assert.ok(/t0\.length <= 120/.test(src), '切分阈值 120 字（应用分句段 ≤60 字走 cut0）')
  assert.ok(body.includes('streaming_mode: false'), '用正确的 streaming_mode 参数名（旧 streaming 是无效参数靠默认值碰巧为 false）')
  // 注释护栏
  assert.ok(/0\.66\.4 机械音消除/.test(src), '必须留 A/B 结论注释防回退')
})
