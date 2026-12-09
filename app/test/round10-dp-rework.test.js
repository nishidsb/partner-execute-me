'use strict'
/**
 * round10 — 0.93.0 共享指向复审返工（PARTNER-TIME-BODY-AWARENESS-TASK §8）
 *
 * 三个生产链偏差，先固化失败回放再修：
 *   R1 取消恢复：stageRunner 先提交新版再开取舍；dpResolve(cancel) 只结清状态
 *      却声称「保持原稿」——盘上其实是新版。修：取消=基线保护的恢复原稿
 *      （盘上仍是取舍时的新版才写回原稿；盘被别人改过 → stale-rev，如实报告）。
 *   R2 每日上限：openChoice 只数 status=open，事件取消/已决议后当天还能再开。
 *      修：按真实邀请记录计数（dayKey 落过的都算），不随取消/解决清零。
 *   R3 代次校验：呈现回报只核对 createdAt（同毫秒双指认分不出先后）；
 *      lateGuard 生产从未接线且查错焦点；ryzaFocusBlock 不核对当前修订。
 *      修：genId 用指认代次 turn（单调唯一）；notePointPresented/lateGuard 都对
 *      代次；ryzaFocusBlock 支持 revNow 核对（改稿中→rev-changed 失效）。
 *
 * 全部用真实临时文件走实际宿主同款 io（workCommit 同款读写核对），不手工设状态。
 */

const test = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const dp = require('../src/main/companion/draftPoint')

const NOW = Date.parse('2026-11-19T12:00:00+08:00')

function tmpWs () {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'ryza-dp10-'))
}

function hostIo (abs, disk) {
  return {
    readAbs: async () => fs.readFileSync(abs, 'utf8'),
    commit: async ({ before, next }) => {
      // workCommit 同款语义：核对 before → 原子写 → 读回校验
      const cur = fs.readFileSync(abs, 'utf8')
      if (cur !== before) return { ok: false, why: 'conflict' }
      fs.writeFileSync(abs, next, 'utf8')
      const back = fs.readFileSync(abs, 'utf8')
      if (back !== next) return { ok: false, why: 'confirm-failed' }
      return { ok: true, wrote: back !== before, prev: true }
    }
  }
}

function makeChoice (s, o) {
  o = o || {}
  return dp.openChoice(s, {
    ws: 'ws', roleId: 'ryza',
    docId: o.docId || '莱莎的作品/草稿.md',
    baseRev: o.baseRev || dp.hash8(o.bBody || '新版正文'),
    aBody: o.aBody || '原稿正文。',
    bBody: o.bBody || '新版正文。',
    aLabel: '原稿', bLabel: '新版',
    prefer: 'b', reason: '改了这处', now: o.now != null ? o.now : NOW
  })
}

test('R1 取消=基线保护恢复原稿：盘上是取舍时的新版 → 写回原稿、读回一致', async () => {
  const s = dp.newState()
  const A = '原稿正文。'
  const B = '新版正文。'
  const dir = tmpWs()
  const abs = path.join(dir, '草稿.md')
  fs.writeFileSync(abs, B, 'utf8') // stageRunner 已把新版提交上盘（现状）
  const r = makeChoice(s, { aBody: A, bBody: B, baseRev: dp.hash8(B) })
  assert.ok(r.ok)
  const res = dp.resolveChoice(s, { choice: s.choices[0], by: 'cancel', roleId: 'ryza', now: NOW + 1 })
  assert.ok(res.ok && res.action === 'cancel')
  // 宿主侧恢复：基线=盘上仍是新版才写回
  const io = hostIo(abs)
  const rr = await dp.restoreOriginal(s, { choice: s.choices[0], abs, io, now: NOW + 2 })
  assert.ok(rr.ok && rr.restored, '恢复成功')
  assert.strictEqual(fs.readFileSync(abs, 'utf8'), A, '盘上读回=原稿')
  assert.strictEqual(s.choices[0].adopted.state, 'done', '取消也有采用账（恢复完成）')
  const again = await dp.restoreOriginal(s, { choice: s.choices[0], abs, io, now: NOW + 3 })
  assert.ok(again.already, '幂等：重复恢复不重复写')
})

test('R1b 取消恢复的基线保护：盘上已被第三方改掉 → stale-rev 不覆盖、如实报告', async () => {
  const s = dp.newState()
  const dir = tmpWs()
  const abs = path.join(dir, '草稿.md')
  fs.writeFileSync(abs, '第三方又改过的内容', 'utf8')
  const r = makeChoice(s, { baseRev: dp.hash8('新版正文') })
  assert.ok(r.ok)
  dp.resolveChoice(s, { choice: s.choices[0], by: 'cancel', roleId: 'ryza', now: NOW + 1 })
  const rr = await dp.restoreOriginal(s, { choice: s.choices[0], abs, io: hostIo(abs), now: NOW + 2 })
  assert.ok(!rr.ok && rr.why === 'stale-rev', '过期基线拒绝恢复')
  assert.strictEqual(fs.readFileSync(abs, 'utf8'), '第三方又改过的内容', '第三方内容未被覆盖')
  assert.strictEqual(s.choices[0].adopted.state, 'failed', '账面如实记失败')
})

test('R2 每日上限按真实邀请计数：取消/已决议后当天不能再开，隔天可以', () => {
  const s = dp.newState()
  const r1 = makeChoice(s, { now: NOW })
  assert.ok(r1.ok)
  dp.resolveChoice(s, { choice: s.choices[0], by: 'cancel', roleId: 'ryza', now: NOW + 1000 })
  const r2 = makeChoice(s, { now: NOW + 2000, bBody: '另一个新版。' })
  assert.strictEqual(r2.ok, false, '当天已邀请过（哪怕已取消）→ daily-cap')
  assert.strictEqual(r2.why, 'daily-cap')
  const r3 = makeChoice(s, { now: NOW + 86400e3, bBody: '另一个新版。' })
  assert.ok(r3.ok, '隔天可以再开')
})

test('R2b 预设路径也要真采用：她偏好原稿、盘上是新版 → skip 后盘上=她的预设', async () => {
  const s = dp.newState()
  const A = '原稿正文。'
  const B = '新版正文。'
  const dir = tmpWs()
  const abs = path.join(dir, '草稿.md')
  fs.writeFileSync(abs, B, 'utf8')
  const r = dp.openChoice(s, {
    ws: 'ws', roleId: 'ryza', docId: '草稿.md', baseRev: dp.hash8(B),
    aBody: A, bBody: B, aLabel: '原稿', bLabel: '新版',
    prefer: 'a', reason: '更喜欢原稿', now: NOW
  })
  assert.ok(r.ok)
  const res = dp.resolveChoice(s, { choice: s.choices[0], by: 'skip', roleId: 'ryza', now: NOW + 1 })
  assert.ok(res.ok && res.action === 'preset' && res.pick === 'a')
  const io = hostIo(abs)
  const ad = await dp.adoptChoice(s, { choice: s.choices[0], abs, io, now: NOW + 2 })
  assert.ok(ad.ok && ad.state === 'done' && ad.pick === 'a', '预设=她的偏好，按提交链落盘')
  assert.strictEqual(fs.readFileSync(abs, 'utf8'), A, '盘上=她偏向的原稿')
})

test('R3 呈现回报带代次：同毫秒两次指认，旧代次的迟到回报被拒', () => {
  const s = dp.newState()
  const paras = [
    { id: 'p1-aaa', text: '第一段' },
    { id: 'p2-bbb', text: '第二段' }
  ]
  const snap = { docId: '草稿.md', revId: 'rev1', paras }
  const v1 = dp.validatePoint(s, { snapshot: snap, fragId: 'p1-aaa', ws: 'ws', roleId: 'ryza', now: NOW })
  assert.ok(v1.ok)
  const g1 = v1.focus.turn
  const v2 = dp.validatePoint(s, { snapshot: snap, fragId: 'p2-bbb', ws: 'ws', roleId: 'ryza', now: NOW })
  assert.ok(v2.ok)
  const g2 = v2.focus.turn
  assert.notStrictEqual(g1, g2, '同毫秒两次指认代次必须不同')
  // 第一次高亮的迟到回报：按旧代次 → 拒（mismatch 不记、焦点保持新指认）
  const late = dp.notePointPresented(s, { ok: true, genId: String(g1) })
  assert.ok(!late.ok && late.why === 'stale', '迟到回报不覆盖新指认')
  const ok = dp.notePointPresented(s, { ok: true, genId: String(g2) })
  assert.ok(ok.presented, '当前代次回报生效')
})

test('R3b lateGuard 对准她的指认代次：旧 genId < 当前 turn → 判迟到', () => {
  const s = dp.newState()
  const paras = [{ id: 'p1-aaa', text: '第一段' }]
  const snap = { docId: '草稿.md', revId: 'rev1', paras }
  const v = dp.validatePoint(s, { snapshot: snap, fragId: 'p1-aaa', ws: 'ws', roleId: 'ryza', now: NOW })
  const cur = v.focus.turn
  assert.strictEqual(dp.lateGuard(s, String(cur)), false, '当前代次不算迟到')
  assert.strictEqual(dp.lateGuard(s, String(cur - 1)), true, '旧代次算迟到')
  assert.strictEqual(dp.lateGuard(s, String(cur + 5)), false, '未来代次不误伤')
})

test('R3c ryzaFocusBlock 核对当前修订：改稿后 revId 对不上 → rev-changed 失效', () => {
  const s = dp.newState()
  const paras = [{ id: 'p1-aaa', text: '第一段' }]
  const snap = { docId: '草稿.md', revId: 'rev1', paras }
  const v = dp.validatePoint(s, { snapshot: snap, fragId: 'p1-aaa', ws: 'ws', roleId: 'ryza', now: NOW })
  s.choices = []
  dp.notePointPresented(s, { ok: true, genId: String(v.focus.turn) })
  const b1 = dp.ryzaFocusBlock(s, { ws: 'ws', roleId: 'ryza', now: NOW + 1000, revNow: 'rev1' })
  assert.ok(b1.block, '修订没变 → 承接块在')
  const b2 = dp.ryzaFocusBlock(s, { ws: 'ws', roleId: 'ryza', now: NOW + 2000, revNow: 'rev2' })
  assert.ok(!b2.block && b2.why === 'rev-changed', '生成中改稿 → 承接失效')
})

test('R3d 静态锁：宿主接线在位（cancel 走恢复、genId 用代次、ryzaFocusBlock 带 revNow）', () => {
  const host = fs.readFileSync(path.join(__dirname, '../src/main/companion/index.js'), 'utf8')
  assert.ok(/restoreOriginal/.test(host), 'dpResolve cancel → restoreOriginal（基线保护恢复）')
  assert.ok(/genId: String\(v\.focus\.turn\)/.test(host) || /focus\.turn/.test(host), '高亮代次用 turn')
  const ai = fs.readFileSync(path.join(__dirname, '../src/main/assistant/index.js'), 'utf8')
  assert.ok(/restored/.test(ai), '取消的告知按恢复结果如实说')
})
