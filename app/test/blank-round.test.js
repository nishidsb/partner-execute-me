'use strict'
/**
 * 0.54 blankRound 留白回合测试（FEATURE_054 ③，根命题核心新零件）
 *
 * 锁死的规矩：
 *   - 闸序：开关 → 每日上限3 → 到点 → away → 游戏/忙/晚安静默
 *   - 只走本地：localPick 给不出参数=跳过（不在场=零云端消耗），10 分钟后重试
 *   - 产出必须写进手记（留痕红线）；空产出不落盘
 *   - spark claim/release 配对（回合结束必须释放）
 *   - 工具面 = 只读感知 + 记忆 + 翻手记；能动电脑的工具（launch/open/type…）一律不进
 *   - 手记带「· 留白」标头；历史超限滚动到 .old
 */
const test = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')

const { create, NOTE_FILE, CAP_DAILY, INTERVAL_MIN_MS, INTERVAL_MAX_MS } = require('../src/main/companion/blankRound.js')

function tmpWs () {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'blank-'))
}

/** 造一个默认 deps：away 态、本地在线、模型回固定产出 */
function mkDeps (over = {}) {
  const ws = over.ws || tmpWs()
  const d = {
    cfgGet: () => ({}),
    log: () => { },
    wsDir: () => ws,
    idleSec: () => 3600,
    busy: () => false,
    gameOn: () => false,
    sleepQuiet: () => false,
    locked: () => false,
    localPick: () => ({ baseUrl: 'http://127.0.0.1:11434/v1', apiKey: '', model: 'qwen3.5:4b' }),
    chatStream: async () => ({ content: '她做了一件没人预料的事。' }),
    toolDefs: () => [
      { type: 'function', function: { name: 'get_time', parameters: {} } },
      { type: 'function', function: { name: 'see_screen', parameters: {} } },
      { type: 'function', function: { name: 'launch_program', parameters: {} } },  // 该被滤掉
      { type: 'function', function: { name: 'open_url', parameters: {} } }         // 该被滤掉
    ],
    toolExec: () => '',
    spark: null,
    now: Date.now,
    rand: Math.random,
    ...over
  }
  return { d, ws }
}

test('0.54 闸序：在场/游戏/忙/晚安静默/未到点/上限 全不触发', async () => {
  const base = [
    ['present', { idleSec: () => 5 }],
    ['game', { gameOn: () => true }],
    ['busy', { busy: () => true }],
    ['sleep', { sleepQuiet: () => true }],
    ['wait', { now: () => Date.now() + 999999999 }],   // nextAt 在远未来 → wait
    ['cap', { }]
  ]
  for (const [why, over] of base) {
    const { d, ws } = mkDeps(over)
    const br = create(d)
    if (why === 'wait') br.scheduleNext(999999999)
    if (why === 'cap') { for (let i = 0; i < CAP_DAILY; i++) { br.scheduleNext(-1000); await br.tick() } }
    await br.tick()
    assert.strictEqual(br.status().lastWhy, why, why + ' 态不触发（实际 ' + br.status().lastWhy + '）')
    const note = path.join(ws, 'her-space', NOTE_FILE)
    if (why !== 'cap') assert.ok(!fs.existsSync(note), why + ' 态不写手记')
  }
})

test('0.54 开关：blankRoundOn=false 一票否决（默认开）', async () => {
  const { d, ws } = mkDeps({ cfgGet: () => ({ blankRoundOn: false }) })
  const br = create(d)
  await br.tick()
  assert.strictEqual(br.status().lastWhy, 'off', '明确关闭时保留可解释的拒绝原因')
  assert.ok(!fs.existsSync(path.join(ws, 'her-space', NOTE_FILE)))
})

test('0.54 away 触发一回合：本地调用、产出进手记、带留白标头、每日计数', async () => {
  const { d, ws } = mkDeps()
  let calls = 0
  d.chatStream = async (args) => {
    calls++
    assert.strictEqual(args.baseUrl, 'http://127.0.0.1:11434/v1', '走本地端点')
    assert.strictEqual(args.model, 'qwen3.5:4b')
    assert.ok(args.messages[0].content.includes('莱莎'), 'system 是她自己')
    assert.ok(args.messages[1].content.includes('这段时间是你的'), '触发词在')
    assert.ok(!args.messages[1].content.includes('你可以试试'), '不给话题建议（最少提示词）')
    // 工具面：只读+记忆+翻手记，launch/open 被滤掉
    const names = args.tools.map((t) => t.function.name)
    assert.ok(names.includes('read_own_note') && names.includes('get_time') && names.includes('see_screen'))
    assert.ok(!names.includes('launch_program') && !names.includes('open_url'), '能动电脑的工具一律不进')
    return { content: '夜里我把手记翻了一遍，然后自己写了一点东西。' }
  }
  const br = create(d)
  const r = await br.tick()
  assert.ok(r.ok && calls === 1, '触发一次本地调用')
  const p = path.join(ws, 'her-space', NOTE_FILE)
  assert.ok(fs.existsSync(p), '产出写进手记（留痕红线）')
  const t = fs.readFileSync(p, 'utf8')
  assert.ok(t.includes('· 留白'), '带留白标头')
  assert.ok(t.includes('自己写了一点东西'), '正文在内')
  assert.strictEqual(br.status().todayCount, 1, '今日计数 +1')
  assert.strictEqual(br.status().lastWhy, 'done')
  assert.strictEqual(br.status().running, false, '回合结束 running 归位')
})

test('0.54 本地不在线=跳过（零云端消耗）+10 分钟重试；空产出不落盘', async () => {
  // 不在线
  const a = mkDeps({ localPick: () => null })
  const brA = create(a.d)
  const before = Date.now()
  const rA = await brA.tick()
  assert.strictEqual(rA.why, 'local-offline')
  assert.ok(!fs.existsSync(path.join(a.ws, 'her-space', NOTE_FILE)))
  assert.ok(brA.status().nextAt - before <= 10 * 60 * 1000 + 50, '10 分钟后重试')
  // 在线但模型空产出
  const b = mkDeps({ chatStream: async () => ({ content: '' }) })
  const brB = create(b.d)
  const rB = await brB.tick()
  assert.strictEqual(rB.why, 'empty')
  assert.ok(!fs.existsSync(path.join(b.ws, 'her-space', NOTE_FILE)), '空产出不写手记')
})

test('0.54 每日上限 3；间隔落在 2.2~3.6h；手记超限滚动 .old', async () => {
  const { d, ws } = mkDeps()
  const br = create(d)
  for (let i = 0; i < CAP_DAILY; i++) await br.runRound()
  assert.strictEqual(br.status().todayCount, CAP_DAILY)
  // 间隔边界
  br.scheduleNext()
  const span = br.status().nextAt - Date.now()
  assert.ok(span >= INTERVAL_MIN_MS - 1000 && span <= INTERVAL_MAX_MS + 1000, '间隔在 2.2~3.6h 内: ' + span)
  // 手记超限滚动（0.58.1 起归档名带日期：小屏幕手记.old-YYYY-MM-DD.md，
  // 固定名每次都会覆盖上一份备份，等于只有一份）
  const p = path.join(ws, 'her-space', NOTE_FILE)
  fs.writeFileSync(p, 'x'.repeat(49 * 1024))
  await br.runRound()
  const archived = fs.readdirSync(path.join(ws, 'her-space')).filter((f) => /^小屏幕手记\.old.*\.md$/.test(f))
  assert.ok(archived.length > 0, '超限滚动到 .old 归档：' + archived.join(','))
  assert.ok(fs.readFileSync(p, 'utf8').includes('· 留白'), '新手记仍可写')
})

test('0.54 spark 占用配对：回合内占用、结束释放；被占时让位', async () => {
  const claims = new Map()
  const spark = {
    claim (src) { if (claims.size) return { ok: false, why: 'busy' }; claims.set(src, true); return { ok: true } },
    release (src) { claims.delete(src) },
    current: () => [...claims.keys()][0] || null
  }
  const { d } = mkDeps({ spark })
  const br = create(d)
  await br.tick()
  assert.strictEqual(claims.size, 0, '回合结束 claim 已释放')
  // 被别人占用 → 让位（先拨 nextAt 到过去，否则落在等待期 tick 直接返回 undefined）
  claims.set('autonomy', true)
  br.scheduleNext(-1000)
  const r = await br.tick()
  assert.strictEqual(r && r.why, 'busy', 'spark 被占让位')
  claims.clear()
})

test('0.54 read_own_note：能翻自己的手记（含空手记兜底）', async () => {
  const { d, ws } = mkDeps()
  const br = create(d)
  assert.strictEqual(br.execTool('read_own_note', {}), '（手记还是空的）', '空手记兜底')
  fs.mkdirSync(path.join(ws, 'her-space'), { recursive: true })
  fs.writeFileSync(path.join(ws, 'her-space', NOTE_FILE), '早上的心事')
  assert.ok(br.execTool('read_own_note', {}).includes('早上的心事'), '能读到自己的手记')
})

test('0.54 静态护栏：闸序走 presenceState 三态汇聚；红线注释在位', () => {
  const src = fs.readFileSync(path.join(__dirname, '../src/main/companion/blankRound.js'), 'utf8')
  assert.ok(src.includes("require('./presenceState')"), '引三态汇聚模块')
  assert.ok(src.includes('presence.resolveState'), '闸序用 resolveState（gaming > away > present）')
  assert.ok(src.includes('零云端消耗'), '只走本地的口径注释在')
  assert.ok(src.includes('留白') && src.includes('手记'), '留痕口径注释在')
})
