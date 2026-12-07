/* 0.65.1 指令回声过滤（11-14 21:18 实锤）：本地小模型 qwen3.5:4b 把提示词里的
 * 长度/格式约束原样抄成台词——她嘀咕「对自己说的话。最多25个字符。」
 * （DECIDE_BODY「每行一句 10~25 个字」被复述）。嘀咕链没有用户请求语境，
 * 出现这类元话语几乎必然是回声 → 丢行，全丢=这轮沉默。 */
const test = require('node:test')
const assert = require('node:assert')
const chatterMod = require('../src/main/companion/chatter')

// parseDecision 通过模块导出（若未导出则从 createChatter 闭包外找）——先探测
const parseDecision = chatterMod.parseDecision || chatterMod._parseDecision
const hasExport = typeof parseDecision === 'function'

test('setup: parseDecision 可达', () => {
  assert.ok(hasExport, 'chatter.js 需要 export parseDecision（测试可达性）')
})

if (!hasExport) return

test('0.65.1 「最多25个字符」回声行被丢弃', () => {
  const r = parseDecision('对自己说的话。最多25个字符。')
  assert.strictEqual(r.silent, true, '整行都是回声 → 这轮沉默')
  assert.ok(r.dropped && r.dropped.some((s) => /25个字符/.test(s)), '丢行要留痕')
})

test('0.65.1 「每行一句10~25个字」类格式说明被丢弃', () => {
  const r = parseDecision('窗外好暗\n每行一句 10~25 个字\n风有点凉')
  assert.strictEqual(r.silent, false)
  assert.deepStrictEqual(r.lines, ['窗外好暗', '风有点凉'])
  assert.ok(r.dropped.length === 1)
})

test('0.65.1 正常嘀咕不受误伤（含数字/字面词）', () => {
  const r = parseDecision('游戏最多再玩半小时\n今天写了二十个字\n明天见')
  assert.strictEqual(r.silent, false)
  assert.deepStrictEqual(r.lines, ['游戏最多再玩半小时', '今天写了二十个字', '明天见'])
})

test('0.65.1 [沉默] 与独白完行为不变', () => {
  assert.deepStrictEqual(parseDecision('[沉默]').silent, true)
  assert.deepStrictEqual(parseDecision(''), { silent: true, lines: [], dropped: [] })
})

test('0.65.1 空结果也带 dropped 字段', () => {
  const r = parseDecision('只输出那几行字')
  assert.strictEqual(r.silent, true)
  assert.ok(Array.isArray(r.dropped))
})
