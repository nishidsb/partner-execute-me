/**
 * 0.98.1 行动本人感（agency）回归测试
 *
 * 主人反馈：「角色所有的主动行为都不像本人——程序执行完把结果反馈给 AI 再说话，
 * 角色本人没有意识到自己做了什么。」本轮三件套回归：
 *   1. agency.js 纯逻辑：ACTION_TOOLS 覆盖、回填人称锚（成功/失败/查询类透传）、
 *      账本块拼装（空→空串不占上下文、预算截断、上限 8 条）；
 *   2. selfLedger：入账/日期与角色范围/容量上限/纯内存降级（测试环境没有 electron）；
 *   3. session.js 契约：AGENCY_RULES 每轮注入、setSelfLedger 注入通道存在。
 *
 * 不启 Electron、不跑模型：
 *   npm run test:agency
 */
const test = require('node:test')
const assert = require('node:assert')
const path = require('node:path')

const IMP = (p) => 'file:///' + path.join(__dirname, '..', 'src', 'assistant', 'core', p).replace(/\\/g, '/')
const selfLedger = require('../src/main/companion/selfLedger.js')

/* ---------------- 1. agency.js ---------------- */
test('ACTION_TOOLS：她的手脚都在名单里，查询类/说话类不在', async () => {
  const { ACTION_TOOLS } = await import(IMP('core/agency.js'))
  // 手脚：CUA + 独立输入 + 系统操作 + 表现 + 主动发消息
  for (const n of ['click', 'type', 'key', 'open_app', 'wechat_send', 'pet_act', 'pet_move_to',
    'indep_click', 'indep_type', 'indep_key', 'indep_scroll', 'indep_move', 'qq_send']) {
    assert.ok(ACTION_TOOLS.has(n), n + ' 应算亲手做的动作')
  }
  // 查询类（看到≠做到）与说话类（本来就并流进正文）不加锚
  for (const n of ['screenshot', 'zoom', 'windows', 'indep_windows', 'indep_status', 'pet_say', 'wait', 'read_page']) {
    assert.ok(!ACTION_TOOLS.has(n), n + ' 不应加人称锚')
  }
})

test('wrapToolResult：动作类加第一人称锚，查询类原样透传', async () => {
  const { wrapToolResult } = await import(IMP('core/agency.js'))
  const j = JSON.stringify({ ok: true, pid: 123 })
  assert.ok(wrapToolResult('open_app', true, j).startsWith('（这是你亲手做的，不是系统代办的）'), '动作成功要有锚')
  assert.ok(wrapToolResult('indep_click', true, j).includes('"pid":123'), '锚后 JSON 内容保留')
  assert.ok(wrapToolResult('click', false, '错误: 没点中').startsWith('（你亲手试过，没成）'), '动作失败也要有锚（亲手的经历）')
  assert.equal(wrapToolResult('screenshot', true, j), j, '查询类透传')
  assert.equal(wrapToolResult('pet_say', true, j), j, 'pet_say 并流进正文，不加锚')
  assert.equal(wrapToolResult('unknown_tool', true, j), j, '未知工具透传')
})

test('buildSelfLedgerBlock：空账本不占上下文，预算与条数截断', async () => {
  const { buildSelfLedgerBlock } = await import(IMP('core/agency.js'))
  assert.equal(buildSelfLedgerBlock([]), '', '空账本 → 空串')
  assert.equal(buildSelfLedgerBlock(null), '', 'null → 空串')
  const b = buildSelfLedgerBlock(['[2026-11-27 10:00] 我把 QQ 后台拉起来了', '[2026-11-27 10:05] 我换了嗓子'])
  assert.ok(b.includes('你最近亲手做过的事'), '有标题')
  assert.ok(b.includes('你自己做的'), '强调是自己的经历')
  assert.ok(b.includes('[2026-11-27 10:00] 我把 QQ 后台拉起来了'), '条目保留并带日期')
  // 上限 8 条
  const many = Array.from({ length: 20 }, (_v, i) => `[2026-11-27 0${i % 10}:00] 第${i}件事`)
  const kept = buildSelfLedgerBlock(many).split('\n').filter((l) => l.startsWith('['))
  assert.equal(kept.length, 8, '最多保留 8 条')
  // 预算截断：长条目（~110 字符/条），预算 250 只装得下 2 条
  const long = Array.from({ length: 10 }, (_v, i) => `[2026-11-27 10:00] 第${i}件事——` + '细节'.repeat(50))
  const keptSmall = buildSelfLedgerBlock(long, 250).split('\n').filter((l) => l.startsWith('['))
  assert.ok(keptSmall.length <= 3, '预算小时截断（实际 ' + keptSmall.length + ' 条）')
})

test('AGENCY_RULES：纪律段讲清「先声后动 / 第一人称转述 / 失败也是亲手的」', async () => {
  const { AGENCY_RULES } = await import(IMP('core/agency.js'))
  assert.ok(AGENCY_RULES.includes('先带一句口语预告'), '先声后动')
  assert.ok(AGENCY_RULES.includes('严禁'), '要明确禁止客服腔')
  assert.ok(AGENCY_RULES.includes('已为您完成'), '点名禁语（给模型具体锚点）')
  assert.ok(AGENCY_RULES.includes('做砸了也是你亲手的经历'), '失败视角')
  assert.ok(AGENCY_RULES.includes('亲手做过的事'), '提到账本段，教她怎么用')
})

/* ---------------- 2. selfLedger（测试环境无 electron → 纯内存） ---------------- */
test('selfLedger：入账/格式/容量/降级', () => {
  selfLedger._reset()
  assert.equal(selfLedger.record(''), false, '空串不入账')
  assert.equal(selfLedger.record('  '), false, '空白不入账')
  assert.ok(selfLedger.record('我把 QQ 的协议端（后台）启动好了'), '正常入账')
  assert.ok(selfLedger.record('我这边云端的声音出岔子了，换回自己的本地嗓子继续说话'), '第二条')
  const list = selfLedger.recentForContext(10)
  assert.equal(list.length, 2)
  assert.ok(/^\[\d{4}-\d{2}-\d{2} \d{2}:\d{2}\] /.test(list[0]), '条目格式 [YYYY-MM-DD HH:MM] 文本')
  assert.ok(list[0].includes('云端的声音'), '新→老排序（最新在前）')
  // 容量上限
  selfLedger._reset()
  for (let i = 0; i < 70; i++) selfLedger.record('第' + i + '件事')
  assert.equal(selfLedger.recentForContext(100).length, selfLedger.MAX_ITEMS, 'ring 上限 60')
  // 超长截断
  selfLedger._reset()
  selfLedger.record('x'.repeat(500))
  assert.ok(selfLedger.recentForContext(1)[0].length <= 200 + 20, '正文最长 200 字符，日期额外显示')
})

/* ---------------- 3. session.js 契约 ---------------- */
test('session.js：setSelfLedger 注入通道存在且可用', async () => {
  const sess = await import(IMP('core/session.js'))
  assert.equal(typeof sess.setSelfLedger, 'function', 'setter 导出')
  sess.setSelfLedger(() => ['[20:00] 我把窗口收好了'])
  sess.setSelfLedger(null) // 还原（其他测试不受影响）
})

test('session.js 源码：纪律段每轮注入、回填走 wrapToolResult', async () => {
  const fs = require('node:fs')
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'assistant', 'core', 'core', 'session.js'), 'utf8')
  assert.ok(src.includes('parts.push(AGENCY_RULES)'), 'AGENCY_RULES 每轮 push（不在 fixed() 节流里）')
  assert.ok(src.includes("wrapToolResult(tc.name, succeeded,"), '回填依据实际业务回执，而非调用已返回')
  assert.ok(src.includes("wrapToolResult(tc.name, false,"), '失败回填也走人称锚')
  assert.ok(!src.includes('resultStr = JSON.stringify(value)'), '旧的裸 JSON 回填已移除')
  assert.ok(src.includes('buildSelfLedgerBlock(takeSelfLedger(this.role.id)'), '当前角色账本已接入 buildSystem')
})

test('selfLedger: records carry a calendar date and role-specific prompts do not mix histories', () => {
  selfLedger._reset()
  const at = new Date(2026, 10, 26, 23, 55).getTime()
  selfLedger.record('我把角色甲的草稿整理好了', { roleId: 'ryza', at })
  selfLedger.record('我看了角色乙的收藏', { roleId: 'other-role', at: at + 6 * 60000 })

  assert.deepEqual(selfLedger.recentForContext(10, { roleId: 'ryza' }), [
    '[2026-11-26 23:55] 我把角色甲的草稿整理好了'
  ])
  assert.deepEqual(selfLedger.recentForContext(10, { roleId: 'other-role' }), [
    '[2026-11-27 00:01] 我看了角色乙的收藏'
  ])
  assert.deepEqual(selfLedger.recentForContext(10, { roleId: 'third-role' }), [])
  selfLedger._reset()
})
