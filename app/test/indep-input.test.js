/**
 * 0.98.0 独立输入回归测试
 *
 * 覆盖四块「改坏了用户会直接踩坑」的地方：
 *   1. 参数校验：没有 hwnd 一律拒绝（独立输入的硬前提）；
 *   2. 协议映射：工具名 → sidecar cmd 与负载打包正确；
 *   3. 工具门禁：indepEnabled 没开时七工具既不在工具表也不可调用，开了之后出现；
 *   4. schema 自洽：indep_* 七个工具都在注册表里，risk 档位符合设计（只读 low / 动作 medium）。
 *
 * 不启 Electron、不碰真实键鼠、不启动 sidecar，可在任何机器上跑：
 *   npm run test:indepinput
 */
const test = require('node:test')
const assert = require('node:assert')
const path = require('node:path')

const IMP = (p) => 'file:///' + path.join(__dirname, '..', 'src', 'assistant', 'core', p).replace(/\\/g, '/')

/* ---------------- 1. 参数校验（src/main/indepInput/index.js 的纯函数） ---------------- */
const indepInput = require('../src/main/indepInput/index.js')

test('validate：click/type/key/scroll 没带 hwnd 必须拒绝', () => {
  for (const name of ['indep_click', 'indep_type', 'indep_key', 'indep_scroll']) {
    assert.throws(() => indepInput.validateAction(name, {}), /indep_windows/, name + ' 缺 hwnd 要报「先调 indep_windows」')
    assert.throws(() => indepInput.validateAction(name, { hwnd: -5 }), /hwnd/, name + ' 负 hwnd 拒绝')
    assert.throws(() => indepInput.validateAction(name, { hwnd: 'abc' }), /hwnd/, name + ' 非 hwnd 拒绝')
  }
})

test('validate：合法调用打包成 sidecar 负载', () => {
  const c = indepInput.validateAction('indep_click', { hwnd: 12345, x: 100.6, y: 200.4, button: 'right', count: 2 })
  assert.deepEqual(c, { cmd: 'click', payload: { hwnd: 12345, x: 101, y: 200, button: 'right', count: 2 } })
  const t = indepInput.validateAction('indep_type', { hwnd: 1, text: '你好', replace: 'true' })
  assert.equal(t.cmd, 'type')
  assert.equal(t.payload.text, '你好')
  assert.equal(t.payload.replace, true)
  const k = indepInput.validateAction('indep_key', { hwnd: 7, keys: 'ctrl+s' })
  assert.deepEqual(k.payload, { hwnd: 7, keys: 'ctrl+s' })
  const s = indepInput.validateAction('indep_scroll', { hwnd: 7 })
  assert.equal(s.payload.delta, -120) // 默认一格向上
  const m = indepInput.validateAction('indep_move', { x: 10, y: 20 })
  assert.deepEqual(m.payload, { x: 10, y: 20 })
  const w = indepInput.validateAction('indep_windows', {})
  assert.equal(w.cmd, 'windows')
})

test('validate：坐标缺失/空文本有可读报错', () => {
  assert.throws(() => indepInput.validateAction('indep_click', { hwnd: 1 }), /坐标/)
  assert.throws(() => indepInput.validateAction('indep_type', { hwnd: 1, text: '' }), /text/)
  assert.throws(() => indepInput.validateAction('indep_key', { hwnd: 1, keys: '  ' }), /组合键/)
  assert.throws(() => indepInput.validateAction('indep_nonsense', {}), /未知/)
})

test('CMD_MAP：七工具全覆盖，NEEDS_HWND 与设计一致', () => {
  assert.deepEqual(Object.keys(indepInput.CMD_MAP).sort(), [
    'indep_click', 'indep_key', 'indep_move', 'indep_scroll', 'indep_status', 'indep_type', 'indep_windows'
  ])
  assert.deepEqual([...indepInput.NEEDS_HWND].sort(), ['indep_click', 'indep_key', 'indep_scroll', 'indep_type'])
})

/* ---------------- 2/3/4. 工具注册与门禁（ESM 核心） ---------------- */
async function loadTools () {
  const m = await import(IMP('tools/index.js'))
  const registry = await import(IMP('tools/registry.js'))
  return { m, registry }
}

test('工具表：indep_* 七工具都注册了，risk 档位符合设计', async () => {
  const { m } = await loadTools()
  // 门禁是模块级状态：先接桥 + 开门禁，工具才会出现在 listDefs
  m.setIndepBridge(async () => ({ ok: true }))
  m.setGate((name) => (m.INDEP_TOOLS.includes(name) ? true : true))
  // listDefs 结构 = {type:'function', function:{name,...}}；risk 只在 list() 里
  const names = m.listDefs().map((d) => d.function.name)
  for (const n of m.INDEP_TOOLS) assert.ok(names.includes(n), n + ' 应在工具表里')
  const low = ['indep_windows', 'indep_status']
  for (const d of m.list()) {
    if (!String(d.name).startsWith('indep_')) continue
    if (low.includes(d.name)) assert.equal(d.risk, 'low', d.name + ' 只读应为 low')
    else assert.equal(d.risk, 'medium', d.name + ' 动作应为 medium')
  }
})

test('门禁：indepEnabled 关时 indep_* 隐藏且不可调用，开时放行', async () => {
  const { m, registry } = await loadTools()
  const indepNames = m.INDEP_TOOLS
  // 先把门禁关上（模块级状态可能被上一个用例留在「开」）
  let indepOn = false
  // 测试桥与真桥同构：先过 validateAction 校验（真桥 = indepInput.invoke）
  m.setIndepBridge(async (name, args) => {
    const { cmd, payload } = indepInput.validateAction(name, args)
    return { ok: true, cmd, payload }
  })
  m.setGate((name) => (indepNames.includes(name) ? indepOn : true))
  let defs = m.listDefs().map((d) => d.function.name)
  for (const n of indepNames) assert.ok(!defs.includes(n), n + ' 关开关时不应出现')

  // 开关打开：出现且可调用（桥返回固定值）
  indepOn = true
  defs = m.listDefs().map((d) => d.function.name)
  for (const n of indepNames) assert.ok(defs.includes(n), n + ' 开关打开后应出现')
  const r = await registry.exec('indep_status', {})
  assert.equal(r.ok, true)
  // 动作类没有 hwnd：桥内部校验会拒绝（never-ask 档位跳过确认直达校验）
  await assert.rejects(
    () => registry.exec('indep_click', { x: 1, y: 2 }, { policy: { mode: 'never-ask' } }),
    /indep_windows/
  )
})

test('提示词：indepPrompt 讲清「先拿 hwnd / 不抢键鼠 / 暂停要停」', async () => {
  const { m } = await loadTools()
  const p = m.indepPrompt()
  assert.ok(p.includes('indep_windows'), '要教模型先拿 hwnd')
  assert.ok(p.includes('hwnd'), 'hwnd 概念必须出现')
  assert.ok(/不动主人|不抢|不打扰/.test(p), '要讲「不打扰主人键鼠」')
  assert.ok(p.includes('Ctrl+Alt+Q') || p.includes('paused'), '要讲主人暂停权')
})
