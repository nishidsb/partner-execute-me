'use strict'
/**
 * round9 — 共享指向与共同选择（JR 任务书 JR01~JR07 自动层，0.93.0）
 * 全部跑真 draftPoint 模块；时钟/IO 可注入。真实模型回放与画面证据见
 * tools/round9-draft-point-real.js 与真机观察（A35+）。
 */
const test = require('node:test')
const assert = require('node:assert')
const dp = require('../src/main/companion/draftPoint')

const NOW = 1795000000000
const WS = '/ws/ryza'
const ROLE = 'lysa'

const BODY_A = '第一段：清晨的光落在桌角。\n\n第二段：这里有点急，字迹挤在一起。\n\n第三段：傍晚收笔。'
// 两段含相同句子（JR01）：两份草稿里「这里有点急」各出现一次
const BODY_DUP1 = '甲稿开头。\n\n这里有点急，纸都皱了。\n\n甲稿结尾。'
const BODY_DUP2 = '乙稿开头。\n\n这里有点急，墨还没干。\n\n乙稿结尾。'

function snapOf (body, docId) {
  const paras = dp.parasOf(body)
  return { docId: docId || '莱莎的作品/草稿.md', revId: dp.hash8(body), paras }
}

/* ---------------- A3 / 切段与片段 ID ---------------- */

test('JR01-a 段落切分：重复句在两份快照里片段 ID 不同（靠 ID 区分，不靠内容）', () => {
  const p1 = dp.parasOf(BODY_DUP1)
  const p2 = dp.parasOf(BODY_DUP2)
  const f1 = p1.find((p) => p.text.includes('这里有点急'))
  const f2 = p2.find((p) => p.text.includes('这里有点急'))
  assert.ok(f1 && f2, '两份里都找到那句')
  assert.notStrictEqual(f1.id, f2.id, '同文不同稿 → 片段 ID 必不同')
  const f1b = p1.find((p) => p.text.includes('甲稿开头'))
  assert.notStrictEqual(f1.id, f1b.id, '同一稿内不同段也不同')
})

test('JR01-b 选区附带：指哪段，模型输入就针对哪段（含有限邻文），换一条消息旧选区退出', () => {
  const s = dp.newState()
  const snap = snapOf(BODY_A)
  const frag = snap.paras[1] // 「这里有点急，字迹挤在一起。」
  const set = dp.setUserFocus(s, { snapshot: snap, fragId: frag.id, ws: WS, roleId: ROLE, now: NOW })
  assert.ok(set.ok, '指选成功')
  const r1 = dp.takeUserFocusBlock(s, { snapshot: snap, ws: WS, roleId: ROLE, now: NOW + 1000 })
  assert.ok(r1.block.includes('这里有点急，字迹挤在一起'), '块里有选区原文')
  assert.ok(r1.block.includes('▶ 清晨') === false && r1.block.includes('清晨的光'), '有限邻文带前一段（非全文视角）')
  assert.ok(r1.block.includes('傍晚收笔'), '有限邻文带后一段')
  assert.ok(r1.block.includes('不是在说全文'), '明确不是全文点评口径')
  const r2 = dp.takeUserFocusBlock(s, { snapshot: snap, ws: WS, roleId: ROLE, now: NOW + 2000 })
  assert.strictEqual(r2.block, '', '旧选区已撤下（一次性消费）')
})

test('JR01-c 分别指选两稿：两轮输入各自对准正确段落', () => {
  const s = dp.newState()
  const s1 = snapOf(BODY_DUP1, '莱莎的作品/甲.md')
  const s2 = snapOf(BODY_DUP2, '莱莎的作品/乙.md')
  dp.setUserFocus(s, { snapshot: s1, fragId: s1.paras[1].id, ws: WS, roleId: ROLE, now: NOW })
  const r1 = dp.takeUserFocusBlock(s, { snapshot: s1, ws: WS, roleId: ROLE, now: NOW + 100 })
  assert.ok(r1.block.includes('纸都皱了') && r1.block.includes('《甲》'), '第一轮指向甲稿那句')
  dp.setUserFocus(s, { snapshot: s2, fragId: s2.paras[1].id, ws: WS, roleId: ROLE, now: NOW + 200 })
  const r2 = dp.takeUserFocusBlock(s, { snapshot: s2, ws: WS, roleId: ROLE, now: NOW + 300 })
  assert.ok(r2.block.includes('墨还没干') && r2.block.includes('《乙》'), '第二轮指向乙稿那句')
})

test('A1 坏输入保守拒绝：假片段 ID / 缺快照都不建焦点，且不触发消息', () => {
  const s = dp.newState()
  const snap = snapOf(BODY_A)
  assert.strictEqual(dp.setUserFocus(s, { snapshot: snap, fragId: 'p9-ffffffff', ws: WS, roleId: ROLE, now: NOW }).ok, false)
  assert.strictEqual(dp.setUserFocus(s, { fragId: snap.paras[0].id, ws: WS, roleId: ROLE, now: NOW }).ok, false)
  assert.strictEqual(s.user, null, '没建任何焦点')
})

test('A3 指向与快照绑定：过期/切角色/换工作区/改稿（revId 变）都失效', () => {
  const s = dp.newState()
  const snap = snapOf(BODY_A)
  dp.setUserFocus(s, { snapshot: snap, fragId: snap.paras[0].id, ws: WS, roleId: ROLE, now: NOW })
  const f = s.user
  assert.strictEqual(dp.focusValid(s, f, { ws: WS, roleId: ROLE, now: NOW + dp.FOCUS_TTL_MS + 1 }).ok, false, '过期')
  assert.strictEqual(dp.focusValid(s, f, { ws: WS, roleId: 'other', now: NOW + 1 }).ok, false, '切角色')
  assert.strictEqual(dp.focusValid(s, f, { ws: '/ws/other', roleId: ROLE, now: NOW + 1 }).ok, false, '换工作区')
  assert.strictEqual(dp.focusValid(s, f, { ws: WS, roleId: ROLE, now: NOW + 1, revNow: dp.hash8('改过的') }).ok, false, '改稿 revId 对不上')
  assert.strictEqual(dp.focusValid(s, f, { ws: WS, roleId: ROLE, now: NOW + 1, revNow: snap.revId }).ok, true, '内容未变仍有效')
})

/* ---------------- A2 / 她的指认 ---------------- */

test('JR02-a 她指一句：标记剥出、按快照验 ID、原文来自快照', () => {
  const s = dp.newState()
  const snap = snapOf(BODY_A)
  const frag = snap.paras[1]
  const reply = '这句我写得最得意⟦point:' + frag.id + '⟧，你觉得呢？'
  const peeled = dp.peelPoint(reply)
  assert.ok(peeled.changed && peeled.ids.length === 1, '标记剥出')
  assert.ok(!peeled.bare.includes('⟦point'), '正文里不再有标记')
  const v = dp.validatePoint(s, { snapshot: snap, fragId: peeled.ids[0], ws: WS, roleId: ROLE, now: NOW })
  assert.ok(v.ok && v.frag.text === frag.text, '原文从快照取')
  assert.strictEqual(s.ryza.presented, false, '还没呈现不算已呈现')
})

test('JR02-b 假 ID / 渲染失败不记为已呈现；回报迟到（genId 对不上）被拒', () => {
  const s = dp.newState()
  const snap = snapOf(BODY_A)
  assert.strictEqual(dp.validatePoint(s, { snapshot: snap, fragId: 'p1-deadbeef', ws: WS, roleId: ROLE, now: NOW }).ok, false, '假 ID')
  const v = dp.validatePoint(s, { snapshot: snap, fragId: snap.paras[0].id, ws: WS, roleId: ROLE, now: NOW })
  assert.ok(v.ok)
  const bad = dp.notePointPresented(s, { ok: false, genId: String(v.focus.turn), why: 'render-fail' })
  assert.ok(bad.ok && bad.presented === false, '渲染失败如实记')
  assert.strictEqual(s.ryza, null, '失败后不保留「已呈现」焦点')
  const v2 = dp.validatePoint(s, { snapshot: snap, fragId: snap.paras[2].id, ws: WS, roleId: ROLE, now: NOW })
  assert.strictEqual(dp.notePointPresented(s, { ok: true, genId: '999' }).ok, false, '迟到的回报（代次对不上）被拒')
  const good = dp.notePointPresented(s, { ok: true, genId: String(v2.focus.turn) })
  assert.ok(good.presented === true, '实际呈现成功才置 true')
})

test('JR02-c 「对，就是这句」只承接最近已呈现且有效的焦点；未呈现不承接', () => {
  const s = dp.newState()
  const snap = snapOf(BODY_A)
  dp.validatePoint(s, { snapshot: snap, fragId: snap.paras[0].id, ws: WS, roleId: ROLE, now: NOW })
  assert.strictEqual(dp.ryzaFocusBlock(s, { ws: WS, roleId: ROLE, now: NOW + 100, snapshot: snap }).block, '', '没回报呈现 → 不承接')
  dp.notePointPresented(s, { ok: true, genId: String(s.ryza.turn) })
  const r = dp.ryzaFocusBlock(s, { ws: WS, roleId: ROLE, now: NOW + 200, snapshot: snap })
  assert.ok(r.block.includes('清晨的光'), '已呈现 → 承接块给出那句原文')
  assert.strictEqual(dp.ryzaFocusBlock(s, { ws: WS, roleId: 'other', now: NOW + 300, snapshot: snap }).block, '', '切角色失效')
})

test('JR03 迟到回报不覆盖新指认（lateGuard 对准指认代次，§8 升级：genId=turn）', () => {
  const s = dp.newState()
  const snap = snapOf(BODY_A)
  const v = dp.validatePoint(s, { snapshot: snap, fragId: snap.paras[0].id, ws: WS, roleId: ROLE, now: NOW })
  const cur = v.focus.turn
  assert.strictEqual(dp.lateGuard(s, String(cur)), false, '当前代次不算迟到')
  assert.strictEqual(dp.lateGuard(s, String(cur - 1)), true, '旧代次的呈现回报 → 判迟到')
})

/* ---------------- B / 共同选择 ---------------- */

function makeChoice (s, o) {
  o = o || {}
  const has = (k) => Object.prototype.hasOwnProperty.call(o, k)
  return dp.openChoice(s, {
    ws: WS, roleId: ROLE, docId: '莱莎的作品/草稿.md', baseRev: dp.hash8('cur'),
    aBody: has('a') ? o.a : '原稿的那段话。', bBody: has('b') ? o.b : '新版的那段话。',
    prefer: 'b', reason: '新说法更顺', now: (o && o.now) || NOW
  })
}

test('JR05-a 两版都存在且不同才开取舍；同文/缺版拒绝', () => {
  const s = dp.newState()
  assert.strictEqual(makeChoice(s, { b: '原稿的那段话。' }).ok, false, '同文=没有取舍')
  assert.strictEqual(makeChoice(s, { a: '' }).ok, false, '缺一版不开')
  const r = makeChoice(s)
  assert.ok(r.ok && r.choice.status === 'open', '两版真实在场才开')
})

test('JR06-a 「选第二版」解析成决策，「B 挺好」仍是评价不解析', () => {
  assert.strictEqual(dp.textResolveParse('选第二版'), 'b')
  assert.strictEqual(dp.textResolveParse('选第一版吧'), 'a')
  assert.strictEqual(dp.textResolveParse('用B版。'), 'b')
  assert.strictEqual(dp.textResolveParse('要A版'), 'a')
  assert.strictEqual(dp.textResolveParse('B 挺好'), null)
  assert.strictEqual(dp.textResolveParse('我觉得第二版更好一点'), null)
  assert.strictEqual(dp.textResolveParse('你为什么选第二版？'), null)
})

test('JR05-b 莱莎偏好 A，用户选 B：决策通过、采用落盘读回 B，原稿可追溯', async () => {
  const s = dp.newState()
  const A = '旧版的比喻更含蓄。'   // 盘上当前版本（她的偏好）
  const B = '新版的比喻更直接。'   // 另一版
  const r = dp.openChoice(s, {
    ws: WS, roleId: ROLE, docId: '草稿.md', baseRev: dp.hash8(A),
    aBody: A, bBody: B, aLabel: '原稿', bLabel: '新版', prefer: 'a', reason: '我更喜欢原稿的含蓄', now: NOW
  })
  assert.ok(r.ok)
  const res = dp.resolveChoice(s, { choice: s.choices[0], by: 'button-b', roleId: ROLE, now: NOW + 1 })
  assert.ok(res.ok && res.pick === 'b', '她偏好 A，用户选了 B —— 照选不误')
  // 采用：盘上当前是 A（基线修订），选 B → 真写；读回核对 = B
  const disk = { body: A }
  let commitCalled = false
  const io = {
    readAbs: async () => disk.body,
    commit: async ({ next }) => { commitCalled = true; disk.body = next; return { ok: true, wrote: true, prev: true } }
  }
  const ad = await dp.adoptChoice(s, { choice: s.choices[0], abs: '/x.md', io, now: NOW + 2 })
  assert.ok(ad.ok && ad.state === 'done' && ad.pick === 'b', '采用完成')
  assert.strictEqual(disk.body, B, '下一步实际读取的就是 B（盘上内容=所选版本）')
  assert.ok(commitCalled, '走的是既有提交链')
  assert.strictEqual(s.choices[0].a.body, A, '原稿保留可追溯')
  const again = await dp.adoptChoice(s, { choice: s.choices[0], abs: '/x.md', io, now: NOW + 3 })
  assert.ok(again.already, '同一提交幂等：第二次直接返回已完成')
})

test('JR07-a 改稿后决议（过期修订）不覆盖新稿；写盘失败如实记 failed', async () => {
  const s = dp.newState()
  makeChoice(s)
  dp.resolveChoice(s, { choice: s.choices[0], by: 'button-b', roleId: ROLE, now: NOW + 1 })
  let wrote = 0
  const io = {
    readAbs: async () => '主人后来又改过的新稿。',
    commit: async () => { wrote++; return { ok: false, why: 'disk-full' } }
  }
  const r1 = await dp.adoptChoice(s, { choice: s.choices[0], abs: '/x.md', io, now: NOW + 2 })
  assert.strictEqual(r1.why, 'stale-rev', '盘上内容≠基线修订 → 拒写')
  assert.strictEqual(wrote, 0, '一个字节都没写')
  // 写盘失败路径
  const s2 = dp.newState()
  const cur = '当前正文。'
  const r2 = dp.openChoice(s2, { ws: WS, roleId: ROLE, docId: 'd.md', baseRev: dp.hash8(cur), aBody: cur, bBody: '另一版。', now: NOW })
  dp.resolveChoice(s2, { choice: s2.choices[0], by: 'button-b', roleId: ROLE, now: NOW + 1 })
  const io2 = { readAbs: async () => cur, commit: async () => ({ ok: false, why: 'disk-full' }) }
  const r3 = await dp.adoptChoice(s2, { choice: s2.choices[0], abs: '/x.md', io: io2, now: NOW + 2 })
  assert.strictEqual(r3.ok, false)
  assert.strictEqual(s2.choices[0].adopted.state, 'failed', '失败可查：已选≠已采用')
  assert.strictEqual(s2.choices[0].status, 'resolved', '决策本身已结算（区分已选/待提交/已采用）')
})

test('JR06-b 仅评价/未答/跳过/取消/过期都不误代选；跳过按预设继续、取消保持原稿', () => {
  const s = dp.newState()
  makeChoice(s)
  // 取消：保持原稿——不执行预设方案
  const c1 = s.choices[0]
  const rc = dp.resolveChoice(s, { choice: c1, by: 'cancel', roleId: ROLE, now: NOW + 1 })
  assert.ok(rc.ok && rc.action === 'cancel')
  assert.strictEqual(c1.adopted.state, 'none', '取消后不执行默认方案')
  // 跳过：记为角色自行决定，按她的预设（prefer=b）继续
  // （§8 升级：每日上限按真实邀请计数，当天已邀请过 → 跳过场景挪到隔天验证）
  makeChoice(s, { now: NOW + 86400e3, bBody: '隔天的新版正文。' })
  const rs = dp.resolveChoice(s, { choice: s.choices[1], by: 'skip', roleId: ROLE, now: NOW + 86400e3 + 1000 })
  assert.ok(rs.ok && rs.action === 'preset' && rs.pick === 'b', '未答 → 按她的预设继续')
  assert.strictEqual(s.choices[1].decidedBy, 'user-skip', '归属如实记录')
  // 过期
  const s2 = dp.newState()
  makeChoice(s2)
  s2.choices[0].expiresAt = NOW - 1
  assert.strictEqual(dp.resolveChoice(s2, { choice: s2.choices[0], by: 'button-a', roleId: ROLE, now: NOW }).ok, false, '过期取舍不可再决议')
  assert.strictEqual(s2.choices[0].status, 'expired')
})

test('JR06-c 同一取舍至多邀请一次、每天至多一次；重复点击只决议一次', () => {
  const s = dp.newState()
  assert.ok(makeChoice(s).ok, '第一次开出')
  assert.strictEqual(makeChoice(s).why, 'daily-cap', '同日第二次被每日上限挡住')
  const s2 = dp.newState()
  const r1 = makeChoice(s2)
  assert.ok(r1.ok)
  // 同一事件（同文档同基线）旧取舍还开着 → 隔天也不重开（「同一事件最多一次」优先于每日上限）
  assert.strictEqual(makeChoice(s2, { now: NOW + 86400e3 }).why, 'dup')
  // 换了内容的新取舍（新基线）隔天可以再开
  const s3 = dp.newState()
  makeChoice(s3)
  s3.choices[0].status = 'cancelled' // 旧事件已取消
  const r2 = dp.openChoice(s3, {
    ws: WS, roleId: ROLE, docId: '草稿.md', baseRev: 'another-rev',
    aBody: '另一段原稿。', bBody: '另一段新版。', prefer: 'a', reason: 'x', now: NOW + 86400e3
  })
  assert.strictEqual(r2.ok, true, '隔天 + 新事件 → 可以再开')
  // 重复点击：决议后 status≠open，再点直接拒绝
  dp.resolveChoice(s2, { choice: s2.choices[0], by: 'button-a', roleId: ROLE, now: NOW + 86400e3 })
  assert.strictEqual(dp.resolveChoice(s2, { choice: s2.choices[0], by: 'button-a', roleId: ROLE, now: NOW + 86400e3 + 1 }).ok, false, '一次取舍只决议一次')
})

test('JR06-d 静默期/切换角色看不到别处开的取舍', () => {
  const s = dp.newState()
  makeChoice(s)
  assert.strictEqual(dp.openChoiceOf(s, { ws: WS, roleId: 'other', now: NOW + 100 }), null, '切角色不带旧取舍')
  assert.ok(dp.openChoiceOf(s, { ws: WS, roleId: ROLE, now: NOW + 100 }), '同角色同工作区可见')
})

test('JR07-b 重启：取舍活过重启（含已采用状态），焦点不复活', () => {
  const s = dp.newState()
  const A = '原稿。', B = '新版。'
  dp.openChoice(s, { ws: WS, roleId: ROLE, docId: 'd.md', baseRev: 'r1', aBody: A, bBody: B, now: NOW })
  dp.resolveChoice(s, { choice: s.choices[0], by: 'button-b', roleId: ROLE, now: NOW + 1 })
  s.choices[0].adopted = { state: 'done', why: '', pick: 'b' }
  dp.setUserFocus(s, { snapshot: snapOf(BODY_A), fragId: dp.parasOf(BODY_A)[0].id, ws: WS, roleId: ROLE, now: NOW })
  // 内存 fs
  const mem = {}
  dp.save(s, { dir: '/ws', writeFile: (p, c) => { mem[p] = c }, readFile: (p) => mem[p] || '' })
  const s2 = dp.newState()
  const n = dp.load(s2, { dir: '/ws', readFile: (p) => mem[p] || '' })
  assert.ok(n === 1, '取舍恢复 1 条')
  assert.strictEqual(s2.choices[0].status, 'resolved')
  assert.strictEqual(s2.choices[0].adopted.state, 'done', '已采用状态也恢复')
  assert.strictEqual(s2.choices[0].b.body, B, '两版内容完整恢复（可比较/可恢复）')
  assert.strictEqual(s2.user, null, '焦点不落盘：重启即失效（安全方向）')
})

test('B 邀请块：展示两版与理由；非 open 取舍不再邀请（无空邀约）', () => {
  const s = dp.newState()
  makeChoice(s)
  const blk = dp.choiceBlock(s.choices[0])
  assert.ok(blk.includes('【第一版') && blk.includes('【第二版'), '两版都展示')
  assert.ok(blk.includes('更顺'), '理由在场')
  assert.ok(blk.includes('不作声就按你的偏向继续'), '预设方案说明在场')
  dp.resolveChoice(s, { choice: s.choices[0], by: 'button-b', roleId: ROLE, now: NOW + 1 })
  assert.strictEqual(dp.choiceBlock(s.choices[0]), '', '决议后不再邀请')
})

test('静态锁：模块接线在位（assistant 挂焦点块/剥标记，stageRunner 挂取舍来源）', () => {
  const fs = require('node:fs')
  const path = require('node:path')
  const read = (p) => fs.readFileSync(path.join(__dirname, p), 'utf8')
  const ai = read('../src/main/assistant/index.js')
  assert.ok(/draftChatBlocks/.test(ai), '发送时附带选区（companion.draftChatBlocks → takeUserFocusBlock）')
  assert.ok(/peelPoint/.test(ai), '回复剥 ⟦point:⟧ 标记')
  assert.ok(/draftSubmitPoints/.test(ai), '指认提交宿主校验')
  assert.ok(/draftResolve/.test(ai), '文本决策只在唯一有效取舍中解析')
  const ci = read('../src/main/companion/index.js')
  assert.ok(/takeUserFocusBlock/.test(ci), 'companion 宿主消费选区（一次性）')
  assert.ok(/validatePoint/.test(ci) && /notePointPresented/.test(ci), '指认校验与呈现回报接线')
  assert.ok(/workCommit\.commit/.test(ci), '采用走既有提交链')
  assert.ok(/stage\.onReport/.test(ci), 'stage 渲染回报唯一裁决入口')
  const st = read('../src/main/companion/stageRunner.js')
  assert.ok(/draftOfferFromRevise/.test(st), 'stageRunner 接了取舍来源（改稿真改动 → 开取舍）')
  const stage = read('../src/main/stage.js')
  assert.ok(/draftView|pointMode/.test(stage) && /setIgnoreMouseEvents\(true\)/.test(stage), 'stage 有查看器/指选态入口且常态穿透保留')
})
