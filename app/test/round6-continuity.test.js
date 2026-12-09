'use strict'
/**
 * 0.90.0 莱莎日常连续性 · DC01~DC08 验收（COMPANION-DAILY-CONTINUITY-TASK.md）
 *
 * DC01 自语素材时效（场景过滤 + 咽句不续命）
 * DC02 暂离意图生效 + 桌前活动让位 + 自语换情境
 * DC03 设想/引用/回忆/台词不触发暂离
 * DC04 切角色/旧回调/过期按身份隔离，回来可自然续接
 * DC05 弱证据不产生「回到电脑前」，有效离开+新本机证据/宣告才产生一次候选
 * DC06 小屏避让沙发 + 座位裁决可解释 + 遮挡回退
 * DC07 自主安坐分钟级，普通互动不无故起身，旧定时器无权干预
 * DC08 生成期间场景变化 → 失效台词整轮/逐句丢弃
 */
const test = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')

const roleAway = require('../src/main/companion/roleAway')
const seatPlan = require('../src/main/companion/seatPlan')
const missing = require('../src/main/companion/missing')
const presence = require('../src/main/companion/presence')
const furniture = require('../src/main/companion/furniture')
const chatterMod = require('../src/main/companion/chatter')
const voicesim = require('../src/main/companion/voicesim')
const inner = require('../src/main/companion/inner')
const self = require('../src/main/companion/self')

function tmpWs () {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dc-ws-'))
  return dir
}

/* ───────────── DC01：自语素材时效 ───────────── */

test('DC01-a 咽句不续命：换说法重复落账不写新事件、不刷新原时间', () => {
  const ws = tmpWs()
  inner.setContext({ wsDir: ws, log: () => { } })
  const t0 = Date.now()
  const r1 = inner.noteSuppress('肚子饿了，想吃点东西')
  assert.ok(r1, '首次落账成功')
  // 换说法（相似但字面不同）再落账 → 去重，原时间保留
  const r2 = inner.noteSuppress('好饿啊，想吃点啥')
  assert.ok(r2 && r2.deduped, '换说法被识别为同一念头（去重）')
  const events = self.readEvents(ws).filter((e) => e.kind === 'suppress')
  assert.equal(events.length, 1, '只落一条（时间就是第一次的）')
  assert.ok(events[0].t <= t0 + 1000, '时间戳是首次落账时刻，没有被刷新')
  // 相差太远的念头不去重
  const r3 = inner.noteSuppress('屏幕上这个字看了三遍还是没看懂')
  assert.ok(r3 && !r3.deduped, '不同念头正常落账')
  fs.rmSync(ws, { recursive: true, force: true })
})

test('DC01-b 旧场景的念头退出当前输入（用户已吃完/活动切换 → 场景键变了）', () => {
  const ws = tmpWs()
  inner.setContext({ wsDir: ws, log: () => { } })
  inner.noteSuppress('午饭吃的好撑，改稿的事下午再说', { scene: 'away:meal:1|auto:100|stage:write' })
  inner.noteSuppress('这个角色配色真好看', { scene: 'away:meal:1|auto:200|stage:write' })
  // 场景键一致（她还在那个午饭场景）→ 念头在
  const same = inner.suppressRecent(5, 2 * 60 * 60 * 1000, 'away:meal:1|auto:100|stage:write')
  assert.ok(same.some((s) => s.includes('午饭')), '当前场景的念头在素材里')
  // 活动切换（auto 时刻变了）→ 午饭念头退出当前输入，但历史还在
  const after = inner.suppressRecent(5, 2 * 60 * 60 * 1000, 'away:meal:1|auto:200|stage:write')
  assert.ok(!after.some((s) => s.includes('午饭')), '旧场景念头退出当前输入（DC01）')
  assert.ok(after.some((s) => s.includes('配色')), '新场景的念头照常进入')
  const hist = self.readEvents(ws).filter((e) => e.kind === 'suppress')
  assert.equal(hist.length, 2, '历史记录完整保留（退出输入 ≠ 删除）')
  fs.rmSync(ws, { recursive: true, force: true })
})

/* ───────────── DC08：生成期间场景变化 → 失效台词不回流 ───────────── */

function makeChatter (over) {
  /* 时钟固定到当天 14:00（清醒时段）——真实时钟 23 点后跑测试会命中深夜闸
     「先不说（local）」，模型根本不被调用（0.92.x PC12 REWORK run3 同款教训） */
  const NOON = (() => { const d = new Date(); d.setHours(14, 0, 0, 0); return d.getTime() })()
  const o = Object.assign({
    cfgGet: () => ({ apiBaseUrl: 'http://x', apiModel: 'm' }),
    log: () => { },
    state: () => ({ lastTalkAt: 0, quiet: 0 }),
    isBusy: () => false,
    presence: () => 'here',
    now: () => NOON,
    sharedBlock: () => '',
    displeasure: () => 0,
    recentVoices: () => '',
    activity: () => '屏幕前正在发生的事',
    free: () => true,
    chat: async (o2) => ({ content: over && over.modelReply || '一句随口的嘀咕' }),
    say: over && over.say,
    noteSwallowed: over && over.noteSwallowed,
    swallowedRecent: over && over.swallowedRecent,
    sceneKey: over && over.sceneKey,
    awayBlock: over && over.awayBlock,
    note: () => { }
  }, over || {})
  return chatterMod.createChatter(o)
}

test('DC08-a 生成回来时场景已变 → 整轮丢弃，一句都不说', () => {
  let scene = 'v1'
  const said = []
  const c = makeChatter({
    sceneKey: () => scene,
    say: async (t) => { said.push(t); return { seq: 1 } },
    modelReply: '第一句\n第二句'
  })
  // 生成（chat 桩）期间场景翻转
  const orig = c._tick
  scene = 'v1'
  // 在 chat 桩返回前把场景改掉：包装 chat
  return (async () => {
    const c2 = makeChatter({
      sceneKey: () => scene,
      say: async (t) => { said.push(t); return { seq: 1 } },
      modelReply: '第一句\n第二句'
    })
    // 直接替换内部不容易——用 sceneKey 桩让它在第二次调用时返回新键：
    let calls = 0
    const c3 = makeChatter({
      sceneKey: () => (++calls <= 1 ? 'v1' : 'v2'), // 素材期1次；生成回来核对=第2次 → 已变 → 整轮丢弃
      say: async (t) => { said.push(t); return { seq: 1 } },
      modelReply: '第一句\n第二句'
    })
    c3.start()
  await c3._tick()
    assert.equal(said.length, 0, '场景变了 → 整轮丢弃（DC08）')
  })()
})

test('DC08-b 多句独白播到一半场景变化 → 余句作废，独白只记真说了的', async () => {
  let calls = 0
  const said = []
  const added = []
  const soliloquy = {
    current: () => null,
    open: (t) => { added.push('open:' + t); return { topic: t, lines: [] } },
    addLine: (t) => { added.push(t) },
    close: () => { }
  }
  const c = makeChatter({
    sceneKey: () => (++calls <= 4 ? 'v1' : 'v2'), // 素材/生成后/首句前/回执后同场景，第二句前变更
    say: async (t) => { said.push(t); return { displayed:true, estimateSeconds: 0 } },
    modelReply: '第一句\n第二句\n第三句',
    soliloquy
  })
  c.start()
  await c._tick()
  assert.equal(said.length, 1, '只送出第一句（DC08 逐句检查）')
  const lines = added.filter((x) => !String(x).startsWith('open:'))
  assert.equal(lines.length, 1, '独白只入账实际送达的 1 句')
})

test('DC01-c 念头池喂回带上当前场景键（宿主侧过滤的入参正确）', async () => {
  const seen = []
  const c = makeChatter({
    sceneKey: () => 'sk-42',
    swallowedRecent: (n, scene) => { seen.push(scene); return [] }
  })
  c.start()
  await c._tick()
  assert.ok(seen.length, 'decide 调过念头池')
  assert.equal(seen[0], 'sk-42', '场景键原样传给宿主（DC01 素材链）')
})

/* ───────────── DC02：暂离生效 + 桌前活动让位 + 自语换情境 ───────────── */

test('DC02-a 明确第一人称暂离被提取，桌前活动让位与自语换情境接线在位', () => {
  const i1 = roleAway.extractAwayIntent('那我先去吃点东西，一会儿回来')
  assert.ok(i1.ok && i1.kind === 'meal', '吃饭意图 → meal')
  const ra = roleAway.create({ now: () => 1000 })
  const b = ra.tryBegin(i1, 'role-a')
  assert.ok(b.ok, '暂离开始')
  const block = ra.block()
  assert.ok(block.includes('看不到'), '暂离情境块带「看不到屏幕」硬规则')
  assert.ok(block.includes('吃'), '情境块带暂离原因')
  // 静态锁：桌前活动的真实宿主让位接了 roleAway.active
  const src = fs.readFileSync(path.join(__dirname, '../src/main/companion/index.js'), 'utf8')
  assert.ok(/userBusy:\s*\(\)\s*=>\s*\{\s*try\s*\{\s*return chatBusy\(\) \|\| getRoleAway\(\)\.active\(\)/.test(src),
    'stageRunner 的 userBusy 已并入角色暂离（桌前活动到检查点收住）')
})

test('DC02-b 暂离期自语：屏幕观察/听感/声纹退出素材，暂离块进入提示词', async () => {
  let actCalls = 0
  let hearCalls = 0
  let captured = null
  const c = makeChatter({
    awayBlock: () => '【你此刻的状态】你不在这块屏幕前——去吃东西了',
    activity: () => { actCalls++; return '他屏幕前开着的窗口：xxx' },
    hear: () => { hearCalls++; return '环境有声音' },
    voice: () => '他的声音',
    chat: async (o) => { captured = o; return { content: '[沉默]' } }
  })
  c.start()
  await c._tick()
  assert.equal(actCalls, 0, '暂离期不取屏幕观察（DC02）')
  assert.equal(hearCalls, 0, '暂离期不取桌面听感')
  assert.ok(captured, '模型被调用')
  const sys = captured.messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n')
  assert.ok(sys.includes('你不在这块屏幕前'), '暂离情境块进了提示词')
  assert.ok(!sys.includes('他屏幕前开着的窗口'), '实时屏幕观察不在提示词里')
})

/* ───────────── DC03：设想/引用/回忆/台词/用户离开不触发 ───────────── */

test('DC03 保守拒绝：引用/设想/正文/问句/混合主语/回忆', () => {
  const cases = [
    ['「我先出去一趟」——小说里她是这么说的', 'narrative'],
    ['如果你去吃饭的话记得带伞', 'narrative'],
    ['要不要我先去拿个快递？', 'question'],
    ['你去吃饭吧，我先走了', 'mixed-subject'],
    ['他说他去吃饭了', 'narrative'],
    // 0.92.0（P4 语义升级）：过去时拒绝原因从 no-first-person-leave 明确为 past
    ['我刚才去吃了，味道不错', 'past'],
    ['这章写完了，主角离开了房间', 'no-first-person-leave']
  ]
  for (const [text, why] of cases) {
    const r = roleAway.extractAwayIntent(text)
    assert.equal(r.ok, false, '拒绝：' + text.slice(0, 18))
    assert.equal(r.why, why, '拒绝原因正确：' + text.slice(0, 18))
  }
  // 真意图不受影响
  assert.ok(roleAway.extractAwayIntent('我去洗个澡，马上回来').ok, '真实意图仍被接受')
  assert.ok(roleAway.extractAwayIntent('我先去趟便利店，去去就回').ok, '去去就回也被接受')
})

/* ───────────── DC04：切角色/旧回调/过期按身份隔离，回来可续接 ───────────── */

test('DC04-a 身份与 token 双校验：切角色/旧回调进不来', () => {
  const ra = roleAway.create({ now: () => 1000 })
  const b = ra.tryBegin({ ok: true, kind: 'meal', reason: '去吃饭' }, 'role-a')
  assert.ok(b.ok)
  // 错角色 end → 拒绝，状态不变
  const r1 = ra.end({ roleId: 'role-b', seq: b.seq, why: 'fake' })
  assert.equal(r1.ok, false, '错角色的 end 被身份校验拦下')
  assert.equal(ra.status().active, true, '暂离状态不受旧角色回调影响')
  // 错 token（旧轮迟到的 end）→ 拒绝
  const r2 = ra.end({ roleId: 'role-a', seq: 999, why: 'stale' })
  assert.equal(r2.ok, false, '旧 token 的 end 被拦（旧回调迟到）')
  assert.equal(ra.status().active, true)
  // 对的身份+token → 正常收尾
  const r3 = ra.end({ roleId: 'role-a', seq: b.seq, why: 'back' })
  assert.ok(r3.ok, '正确收尾')
  assert.equal(ra.status().active, false)
  assert.ok(ra.resumeBlock().includes('回来'), '回来后 resumeBlock 可自然续接')
})

test('DC04-b 到点只变「可恢复」，不自动说话；重复 begin 不续命', () => {
  let t = 0
  const ra = roleAway.create({ now: () => t })
  ra.tryBegin({ ok: true, kind: 'rest', reason: '歇一会儿' }, 'role-a')
  const since1 = ra.status().since
  t = 60 * 1000
  ra.tryBegin({ ok: true, kind: 'rest', reason: '再歇会儿' }, 'role-a')
  assert.equal(ra.status().since, since1, '重复 begin 不刷新起始时间（不续命）')
  assert.equal(ra.status().why || '', '', 'already-away 不改状态')
  t = roleAway.DEFAULT_TTL_MS + 10 * 60 * 1000
  const s = ra.status()
  assert.equal(s.active, false, '到点状态变可恢复（读时结算）')
  assert.equal(s.ended.why, 'ttl', '过期原因=ttl')
  assert.ok(ra.block() === '', '过期后不再输出暂离块（不自动说话的第一半）')
  assert.ok(ra.resumeBlock() !== '', '恢复块在（怎么开口走既有表达裁决）')
})

/* ───────────── DC05：回来候选的独立证据 ───────────── */

test('DC05-a 弱证据（持续播放/进全屏）不产生回来；新鲜本机交互才产生', () => {
  let st = { phase: 'none', count: 0, awayAt: 0 }
  const step = (s) => { const r = missing.resolveTick(st, s); st = { phase: r.phase, count: r.count, awayAt: r.awayAt }; return r }
  // 离开：away×2
  step('away'); const rL = step('away')
  assert.equal(rL.event, 'leave', '确认离开')
  // 弱证据反复出现（视频连播/全屏过场）：保持 gone，绝不 back
  for (let i = 0; i < 10; i++) {
    const r = step('present-weak')
    assert.notEqual(r.event, 'back', '弱证据不产生回来（第 ' + i + ' tick）')
    assert.equal(st.phase, 'gone', '状态仍是不在')
  }
  // 新鲜本机交互（键鼠 idle<30s）连续两 tick → 一次 back
  step('present'); const rB = step('present')
  assert.equal(rB.event, 'back', '真回来确认一次')
  assert.equal(st.phase, 'none', '回来事件消费后状态归零')
})

test('DC05-b 用户宣告回来：有离开依据才受理；一次候选', () => {
  const got = []
  const m = missing.create({
    log: () => { },
    presence: () => 'away',
    onBack: (e) => got.push(e)
  })
  // 没离开过就宣告 → 不受理（宁可不迎，不空迎）
  assert.equal(m.noteDeclaredReturn().ok, false, '无离开依据的宣告不制造回来事件')
  assert.equal(got.length, 0)
  // 离开确认后宣告 → 受理一次（把时钟拨过 BACK_MIN_MS，离开有真实时长）
  const realNow = Date.now
  let skew = 0
  Date.now = () => realNow() + skew
  try {
    m.tick(); m.tick()
    skew = 10 * 60 * 1000
    const r = m.noteDeclaredReturn()
  assert.ok(r.ok, '有离开依据的宣告受理')
  assert.equal(got.length, 1, '候选恰好一次')
  assert.ok(got[0].declared === true, '证据来源=用户宣告')
  // 再宣告 → 没有（已归零）
  assert.equal(m.noteDeclaredReturn().ok, false, '不重复产生')
  } finally { Date.now = realNow }
})

test('DC05-c 信号适配：present-weak 是合法键；presenceState 分级在位', () => {
  const r = presence.adaptSignal('present-weak')
  assert.ok(r.ok && r.state === 'present-weak', 'signalReader 认识弱在场')
  const src = fs.readFileSync(path.join(__dirname, '../src/main/companion/index.js'), 'utf8')
  assert.ok(src.includes("getPresence().get().returnSignal || 'unknown'"), 'missing 只接收权威返回证据，缺失为未知')
  assert.ok(src.includes("kinds: ['back']"), '他开口时撤销在途回来候选（用户开口可撤销）')
})

/* ───────────── DC06：小屏避让沙发 + 座位裁决 ───────────── */

test('DC06-a sofaRectOf 与 furniture.layoutFor 同源；重叠时小屏优先并排', () => {
  const wa = { x: -1920, y: 0, width: 1920, height: 1040 } // 副屏负坐标
  const scale = 1
  const sofaF = furniture.layoutFor({ workArea: wa }, scale)[0]
  const sofaP = seatPlan.sofaRectOf(wa, scale)
  assert.deepEqual(
    { x: sofaP.x, y: sofaP.y, w: sofaP.w, h: sofaP.h },
    { x: sofaF.x, y: sofaF.y, w: sofaF.w, h: sofaF.h },
    '纯规划与家具布局同一套数学（单一出处）'
  )
  // 默认小屏位（右下惯例）与沙发重叠 → 并排到沙发左侧
  const p = seatPlan.stagePos(wa, null, sofaP, 380, 300)
  assert.equal(p.mode, 'beside', '重叠 → 并排')
  assert.ok(!seatPlan.overlap({ x: p.x, y: p.y, w: 380, h: 300 }, sofaP), '挪位后不再重叠')
  assert.ok(p.x >= wa.x + 12 && p.y >= wa.y + 12, '并排位在工作区内（副屏负坐标也成立）')
})

test('DC06-b 放不下并排 → 上方；都放不下 → 让步并给原因', () => {
  // 窄屏：沙发左侧放不下 380 宽 → 上方
  const wa2 = { x: 0, y: 0, width: 900, height: 1040 }
  const sofa2 = seatPlan.sofaRectOf(wa2, 1)
  const p2 = seatPlan.stagePos(wa2, null, sofa2, 380, 300)
  assert.ok(p2.mode === 'above' || p2.mode === 'fallback', '窄屏走上方或让步（' + p2.mode + '）')
  if (p2.mode === 'above') assert.ok(!seatPlan.overlap({ x: p2.x, y: p2.y, w: 380, h: 300 }, sofa2))
  // 矮屏：上方也放不下 → fallback + why
  const wa3 = { x: 0, y: 0, width: 900, height: 500 }
  const sofa3 = seatPlan.sofaRectOf(wa3, 1)
  const p3 = seatPlan.stagePos(wa3, null, sofa3, 380, 300)
  assert.equal(p3.mode, 'fallback', '都放不下时明确让步')
  assert.ok(p3.why, '让步有原因（可解释 > 假装没重叠）')
})

test('DC06-c 座位遮挡检查与裁决：被挡给原因，全不合格不静默', () => {
  const wa = { x: 0, y: 0, width: 1920, height: 1040 }
  const sofa = { x: 1300, y: 765, w: 550, h: 275 }
  const stage = { x: sofa.x - 200, y: sofa.y, w: 380, h: 300 } // 压在沙发上
  const bad = seatPlan.seatCheck(sofa, stage, wa, 1, { x: sofa.x + sofa.w / 2, y: sofa.y + 192 })
  assert.equal(bad.ok, false, '被小屏压住的座位不合格')
  assert.equal(bad.why, 'stage-overlap', '原因明确')
  const good = seatPlan.seatCheck({ x: 400, y: 800, w: 200, h: 120 }, stage, wa, 1, { x: 500, y: 800 + 192 })
  assert.ok(good.ok, '无遮挡卡片合格')
  const pick = seatPlan.pickSeat({ sofa, cards: [{ id: 'c1', x: 400, y: 800, w: 200, h: 120, name: '待办' }], stageRect: stage, workArea: wa, scale: 1, anchorOf: (it) => ({ x: it.x + it.w / 2, y: it.y + 192 }) })
  assert.equal(pick.kind, 'card', '沙发被挡 → 选合格卡片')
  const none = seatPlan.pickSeat({ sofa, cards: [], stageRect: stage, workArea: wa, scale: 1, anchorOf: (it) => ({ x: it.x + it.w / 2, y: it.y + 192 }) })
  assert.equal(none.kind, 'none', '全不合格 → 明确「没有合格座位」')
  assert.ok(none.why, '回退原因可解释')
})

test('DC06-d pet.js：d 作用域修复 + seatPlan 接线 + stage.rect 导出在位（静态锁）', () => {
  const pet = fs.readFileSync(path.join(__dirname, '../src/main/companion/pet.js'), 'utf8')
  assert.ok(/let dispNow = null/.test(pet), '显示器变量提到 try 外（作用域 bug 修复）')
  assert.ok(/require\('\.\/seatPlan'\)\.pickSeat/.test(pet), '自主座位裁决走 seatPlan')
  const stage = fs.readFileSync(path.join(__dirname, '../src/main/stage.js'), 'utf8')
  assert.ok(/function rect \(\)/.test(stage) && /status, configure, displayList, rect/.test(stage), 'stage.rect 导出（遮挡检查的权威矩形来源）')
  assert.ok(/seatPlan\.sofaRectOf/.test(stage) && /seatPlan\.stagePos/.test(stage), '小屏默认位与沙发统一规划')
})

test('DC06-e 11-18 真机实锤：叠在沙发里的卡片不是座位（boot 默认坐下选中 WorkBuddy 卡实锤）', () => {
  /* 2026-11-18 23:15 实测矩形：启动默认坐下选中了叠进沙发矩形的 WorkBuddy 卡片，
   * 她坐在卡片顶边 = 悬在沙发靠背区域，观感「坐沙发的位置不对」。
   * 沙发=pet:furniture items 实测；卡片=auradesk-cards.json 实测。 */
  const sofa = { x: -726, y: 1096, w: 688, h: 344 }
  const workbuddy = { id: 'g_02a8625505', name: 'WorkBuddy', x: -449, y: 1248, w: 201, h: 291 }
  const dsh = { id: 'g_7edcd03e3b', name: 'dsh', x: -449, y: 948, w: 201, h: 291 } // 压沙发顶边
  const far = { id: 'g_notepad', name: '记事本', x: -2312, y: 1248, w: 201, h: 291 }
  const kept = seatPlan.filterSofaClash([workbuddy, dsh, far], sofa)
  assert.deepEqual(kept.map((c) => c.id), ['g_notepad'], '叠进沙发矩形的卡片全部滤掉，远处的保留')
  assert.deepEqual(seatPlan.filterSofaClash([workbuddy], null), [workbuddy], '没有沙发（家具关/降级）原样返回')
  const touching = { id: 't', x: sofa.x + sofa.w, y: sofa.y, w: 100, h: 100 } // 贴右缘不压入
  assert.deepEqual(seatPlan.filterSofaClash([touching], sofa), [touching], '仅贴边相切不算重叠')
  const bad = { id: 'b', x: NaN, y: 0, w: 10, h: 10 }
  assert.deepEqual(seatPlan.filterSofaClash([bad], sofa), [bad], '矩形不完整的卡片保守保留（不误杀）')
})

test('DC06-f pet.js：visibleCards 统一滤掉叠沙发的卡片（默认坐下/命令坐下/自主选卡单一出口）', () => {
  const pet = fs.readFileSync(path.join(__dirname, '../src/main/companion/pet.js'), 'utf8')
  const vis = (pet.match(/function visibleCards \(cards\) \{[\s\S]*?\n\}/) || [])[0] || ''
  assert.ok(vis, '找得到 visibleCards')
  assert.ok(/filterSofaClash/.test(vis), 'visibleCards 里调用 filterSofaClash（叠沙发卡片滤掉）')
  assert.ok(/furnitureLayout\(\)/.test(vis), '沙发矩形来自 furnitureLayout（与 pet:furniture 广播同源）')
})

/* ───────────── DC07：自主安坐分钟级，普通互动不无故起身 ───────────── */

test('DC07-a 自主安坐分钟级；起身原因落账；旧定时器换座先退（静态锁）', () => {
  const pet = fs.readFileSync(path.join(__dirname, '../src/main/companion/pet.js'), 'utf8')
  /* 0.91.0（Spine 任务书 C1）语义升格：0.90.0 的 60~150s「分钟级初始调参」升级为
   * 「沙发=持续状态」——自主沙发坐与点播一致不设自动起身闹钟，起身只来自明确命令/
   * 拎起/走路/座位失效。DC07 精神（普通互动不无故起身、旧定时器无权干预）保留并加强。 */
  assert.ok(/const sofaSit = item\.kind === 'sofa' && !nap && !corner/.test(pet), '沙发持续坐判定在位')
  assert.ok(/!!\(opt && opt\.persistent\) \|\| sofaSit/.test(pet), '自主沙发坐也 persistent（无自动起身闹钟）')
  assert.ok(!/60000 \+ Math\.random\(\) \* 90000/.test(pet), '60~150s 短休计时应已移除（升格为持续坐）')
  assert.ok(/sitAt: Date\.now\(\)/.test(pet) && /plannedMs: persistent \? 0 : stay/.test(pet), '坐下时间与计划停留落账')
  assert.ok(/leaveFurnitureRest \(thenWander, why\)/.test(pet), '起身原因参数化')
  assert.ok(/'planned-up'\)/.test(pet), '定时器到点=planned-up（旧定时器只能给这个原因）')
  assert.ok(/if \(furnRest\) \{ try \{ clearTimeout\(furnRest\.timer\) \} catch \{ \} furnRest = null \}/.test(pet), '换座位先退旧定时器（旧定时器无权干预新座位）')
  const wiring = fs.readFileSync(path.join(__dirname, '../src/main/companion/chatWiring.js'), 'utf8')
  assert.ok(!wiring.includes('leaveFurnitureRest'), '聊天收尾不起身（普通聊天/短回应/语音释放无权动座位）')
})

test('DC07-b 语义锁：聊天链只做注意力收尾，不碰家具/卡片状态', () => {
  const wiring = fs.readFileSync(path.join(__dirname, '../src/main/companion/chatWiring.js'), 'utf8')
  assert.ok(!wiring.includes("broadcast('pet:pose'"), '聊天收尾不广播姿态（不无故起身）')
  assert.ok(!wiring.includes("kind: 'nap'"), '聊天收尾不碰睡眠状态')
})

/* ───────────── DC04 补充：roleAway 与 chatter 全链（模型输入断言） ───────────── */

test('DC02-c 全链回放：回复出口提交意图 → 暂离 → 自语情境就位（用真实 resolve）', async () => {
  const ra = roleAway.create({ now: () => 1000 })
  const intent = roleAway.extractAwayIntent('那我先去吃点东西，一会儿回来')
  assert.ok(intent.ok)
  const b = ra.tryBegin(intent, 'r1')
  assert.ok(b.ok)
  // 自语链拿到的是暂离块（宿主接法同 index.js 的 awayBlock dep）
  const c = makeChatter({
    awayBlock: () => ra.block(),
    sceneKey: () => 'away:' + ra.status().kind,
    chat: async (o) => ({ content: '[沉默]' })
  })
  let captured2 = null
  const c2 = makeChatter({
    awayBlock: () => ra.block(),
    chat: async (o) => { captured2 = o; return { content: '[沉默]' } }
  })
  c2.start()
  await c2._tick()
  const sys = captured2.messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n')
  assert.ok(sys.includes('去吃东西'), '自语提示词带暂离情境（DC02 全链）')
})
