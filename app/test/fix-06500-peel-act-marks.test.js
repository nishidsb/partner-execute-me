/* 0.65.0 乱码重写洗掉动作标记（11-14 21:01 实锤）
 * 链路：extractInlineAct 折好 ⟦act:害羞⟧ → 0.46.77 乱码守卫把整句丢给 LLM 重写
 * → 重写输出把标记当乱码洗没 → 广播无标记 → 渲染层整段路径 → 动作没演。
 * peelActMarks = 重写前护送：剥下标记，重写完 rewrap 按原顺序折回输出开头。
 * 顺带回归 0.64.7/0.52.2 的 extractInlineAct 标记折叠契约。 */
const test = require('node:test')
const assert = require('node:assert')
const pb = require('../src/main/petBridge')

test('peelActMarks: 带标记文本剥出 marks，bare 干净', () => {
  const p = pb.peelActMarks('⟦act:害羞⟧あの、その……')
  assert.deepStrictEqual(p.marks, ['⟦act:害羞⟧'])
  assert.strictEqual(p.bare, 'あの、その……')
})

test('peelActMarks: rewrap 折回开头，多标记保序', () => {
  const p = pb.peelActMarks('⟦act:轻笑⟧こんにちは⟦act:挥手⟧、またね')
  assert.deepStrictEqual(p.marks, ['⟦act:轻笑⟧', '⟦act:挥手⟧'])
  assert.strictEqual(p.bare, 'こんにちは、またね')
  const out = p.rewrap('書き直した文')
  assert.strictEqual(out, '⟦act:轻笑⟧⟦act:挥手⟧書き直した文')
})

test('peelActMarks: 无标记文本原样往返', () => {
  const p = pb.peelActMarks('普通の文だよ')
  assert.deepStrictEqual(p.marks, [])
  assert.strictEqual(p.bare, '普通の文だよ')
  assert.strictEqual(p.rewrap('書き直した文'), '書き直した文')
})

test('peelActMarks: 空串与坏输入不炸', () => {
  const p1 = pb.peelActMarks('')
  assert.deepStrictEqual(p1.marks, [])
  assert.strictEqual(p1.bare, '')
  const p2 = pb.peelActMarks(null)
  assert.strictEqual(p2.bare, '')
})

test('peelActMarks: 标记间多余空格归一', () => {
  const p = pb.peelActMarks('⟦act:害羞⟧  あの  ⟦act:轻笑⟧')
  assert.strictEqual(p.bare, 'あの')
  assert.strictEqual(p.rewrap(' rewritten '), '⟦act:害羞⟧⟦act:轻笑⟧rewritten')
})

test('联动: extractInlineAct keepMarkers → peel → rewrap 全链往返', () => {
  const src = '<pet_act><actions>["害羞"]</actions></pet_act>あの、その'
  const inl = pb.extractInlineAct(src, { keepMarkers: true })
  assert.ok(inl.text.includes('⟦act:害羞⟧'), 'text 应含标记')
  const peeled = pb.peelActMarks(inl.text)
  assert.strictEqual(peeled.bare, inl.clean, 'bare 应与 clean 一致')
  assert.strictEqual(peeled.rewrap('書き直し'), '⟦act:害羞⟧書き直し')
})
