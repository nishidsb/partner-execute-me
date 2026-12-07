// expression.js 表达候选台账（0.83.0 任务书阶段 3「表达有来由」）
// 验收对齐任务书四条红线：
//   · 事实带来源 + 时间 + 有效期（evidence / sourceAt / expiresAt）
//   · 过期表达不补演（sweep 后连候选都不在）
//   · 同一事件跨渠道只处理一次（id 幂等 + claim 互斥 + settle 不可重复）
//   · 普通沉默不扣关系分（本层不含任何情绪记账，只是台账）
'use strict'
const test = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const E = require('../src/main/companion/expression')

function tmpRoot () {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'ryza-expr-'))
}

test('raise：字段齐全（id/kind/sourceAt/expiresAt/intent/evidence），同一 id 只登记一次', () => {
  const dir = tmpRoot()
  const t0 = new Date(2026, 10, 17, 12, 3).getTime()
  const r1 = E.raise({
    dir,
    id: 'back:t1',
    kind: 'back',
    sourceAt: t0,
    evidence: [{ label: '他离开了', value: '2 小时 10 分钟', at: t0 - 130 * 60e3, source: '在场信号' }],
    data: { awayMs: 130 * 60e3 }
  })
  assert.equal(r1.created, true)
  const it = r1.item
  assert.equal(it.status, 'pending')
  assert.equal(it.intent, 'welcome', '意图由 kind 默认给出')
  assert.equal(it.expiresAt, t0 + 3 * 60e3, '有效期从事件发生时刻算（不是登记时刻）')
  assert.equal(it.evidence.length, 1)
  assert.equal(it.evidence[0].source, '在场信号')
  // 同一事件再登记一次：不新增（跨渠道/重放安全）
  const r2 = E.raise({ dir, id: 'back:t1', kind: 'back', sourceAt: t0 })
  assert.equal(r2.created, false)
  assert.equal(E.list({ dir }).length, 1)
})

test('raise：没有来源的证据直接丢掉（宁可不提，也不许编）', () => {
  const dir = tmpRoot()
  const r = E.raise({
    dir, id: 'x:1', kind: 'activity-done',
    evidence: [{ label: '' }, { value: '没有 label 的一条' }, { label: '你写完了', value: '《手记》' }]
  })
  assert.equal(r.item.evidence.length, 1)
  assert.equal(r.item.evidence[0].label, '你写完了')
  assert.match(E.evidenceOf(r.item), /你写完了/, '只有带 label 的那条进了提示词')
})

test('due：只返回未处理且没过期的，新的在前，可按 kind 过滤', () => {
  const dir = tmpRoot()
  const now = Date.now()
  E.raise({ dir, id: 'a', kind: 'activity-done', sourceAt: now - 60e3 })
  E.raise({ dir, id: 'b', kind: 'unanswered', sourceAt: now - 10e3 })
  E.raise({ dir, id: 'c', kind: 'back', sourceAt: now - 5e3 })
  const all = E.due({ dir, now })
  /* 0.89.0 C2 价值层级：unanswered/activity-done（priority 2）在 back（priority 1）之前；
     同级按来源时间倒序（b 比 a 新）。 */
  assert.deepEqual(all.map((x) => x.id), ['b', 'a', 'c'], '价值优先，同级按时间倒序')
  assert.deepEqual(E.due({ dir, now, kinds: ['activity-done'] }).map((x) => x.id), ['a'])
  // 过期的不返回
  E.raise({ dir, id: 'old', kind: 'back', sourceAt: now - 600e3 })
  assert.ok(!E.due({ dir, now }).some((x) => x.id === 'old'), '超过有效期就不算「此刻可说」')
})

test('claim + settle：同一条候选只给一个渠道；说过一次就不许再说', () => {
  const dir = tmpRoot()
  const now = Date.now()
  E.raise({ dir, id: 'back:1', kind: 'back', sourceAt: now })
  const a = E.claim({ dir, id: 'back:1', by: 'desktop', now })
  assert.equal(a.ok, true)
  // 另一个渠道（QQ/手机）拿不到
  const b = E.claim({ dir, id: 'back:1', by: 'qq', now })
  assert.equal(b.ok, false)
  assert.equal(b.error, 'claimed')
  assert.equal(E.due({ dir, now }).length, 0, 'claimed 不再出现在可表达列表')
  // 说出口 → settle said，记文本，更新 lastSaidAt
  const s = E.settle({ dir, id: 'back:1', status: 'said', by: 'desktop', text: '你回来啦', now })
  assert.equal(s.ok, true)
  assert.equal(s.item.status, 'said')
  assert.equal(s.item.saidText, '你回来啦')
  assert.equal(E.lastSaidAt({ dir, kind: 'back' }), now)
  // 重复结算被拒（同一事件跨渠道只处理一次）
  const s2 = E.settle({ dir, id: 'back:1', status: 'said', by: 'qq', text: '又说一遍', now })
  assert.equal(s2.ok, false)
  assert.equal(s2.error, 'already:said')
  // 落盘可重读（跨进程/重启仍然只有一条）
  const rows = fs.readFileSync(E.ledgerFile(dir), 'utf8').trim().split('\n').map((l) => JSON.parse(l))
  assert.deepEqual(rows.map((r) => r.op), ['raise', 'claim', 'said'])
})

test('sweep：过期就咽回去，留 expired 痕，之后永远不再出现（过期不补演）', () => {
  const dir = tmpRoot()
  const t0 = Date.now() - 10 * 60e3
  E.raise({ dir, id: 'back:old', kind: 'back', sourceAt: t0 })
  const gone = E.sweep({ dir, now: Date.now() })
  assert.equal(gone.length, 1)
  assert.equal(gone[0].kind, 'back')
  assert.equal(gone[0].status, 'expired')
  assert.equal(E.due({ dir, now: Date.now() }).length, 0)
  // 幂等：再扫一次不会重复记
  assert.equal(E.sweep({ dir, now: Date.now() }).length, 0)
  const rows = fs.readFileSync(E.ledgerFile(dir), 'utf8').trim().split('\n').map((l) => JSON.parse(l))
  assert.equal(rows.filter((r) => r.op === 'expired').length, 1)
})

test('decide：静默窗口/睡前/负反馈/刚说过话/出门太短/两次欢迎太近/问候互斥', () => {
  const now = Date.now()
  const back = { id: 'b', kind: 'back', status: 'pending', sourceAt: now, expiresAt: now + 60e3, data: { awayMs: 2 * 3600e3 } }
  const ok = (ctx) => E.decide(back, Object.assign({ now }, ctx)).ok

  assert.equal(ok({}), true, '干净上下文可以开口')
  assert.equal(E.decide(back, { now, hushAllows: () => false }).why, 'hush', '他说了安静就不打扰')
  assert.equal(E.decide(back, { now, sleepQuiet: true }).why, 'sleep', '睡前不迎')
  assert.equal(E.decide(back, { now, displeasure: 0.8 }).why, 'displeasure', '被明确批评过不主动凑')
  assert.equal(E.decide(back, { now, lastUserAt: now - 60e3 }).why, 'just-talked', '人就在电脑前打字')
  assert.equal(E.decide(back, { now, lastSaidAt: now - 30 * 60e3 }).why, 'welcome-gap', '两小时内刚迎过')
  assert.equal(E.decide(back, { now, lastGreetAt: now - 60e3 }).why, 'greet-exclusive', 'watch 刚问候过，让位')
  const short = Object.assign({}, back, { data: { awayMs: 4 * 60e3 } })
  assert.equal(E.decide(short, { now }).why, 'too-short', '出去四分钟不值得迎')
  const shortAct = Object.assign({}, back, { data: { awayMs: 4 * 60e3, actAgeMs: 20 * 60e3 } })
  assert.equal(E.decide(shortAct, { now }).ok, true, '但这期间她真做完了一件事 → 有来由，可以说')
  const expired = Object.assign({}, back, { expiresAt: now - 1 })
  assert.equal(E.decide(expired, { now }).why, 'expired')
  const claimed = Object.assign({}, back, { status: 'claimed' })
  assert.equal(E.decide(claimed, { now }).ok, false, '已被别的渠道领走')
})

test('decide：约定提醒是功能性的，静默窗口与负反馈都拦不住（同闹钟口径）', () => {
  const now = Date.now()
  const due = { id: 'd', kind: 'due', status: 'pending', sourceAt: now, expiresAt: now + 60e3, data: {} }
  assert.equal(E.decide(due, { now, hushAllows: () => false, sleepQuiet: true, displeasure: 0.9 }).ok, true)
})

test('evidenceOf：带来源与时间、写明有效期；没有证据就不给块（宁可不说）', () => {
  const now = new Date(2026, 10, 17, 14, 13).getTime()
  const cand = {
    id: 'b', kind: 'back', sourceAt: now, expiresAt: now + 2 * 60e3,
    evidence: [
      { label: '他离开了', value: '2 小时 10 分钟', at: new Date(2026, 10, 17, 12, 3).getTime(), source: '在场信号' },
      { label: '这期间你在写手记', value: '《小屏幕手记.md》写了 600 字', at: now - 30 * 60e3, source: '活动投影' }
    ]
  }
  const b = E.evidenceOf(cand, { now })
  assert.match(b, /他离开了：2 小时 10 分钟/)
  assert.match(b, /12:03/, '来源时刻必须写出来')
  assert.match(b, /〔在场信号〕/)
  assert.match(b, /〔活动投影〕/)
  assert.match(b, /2 分钟内有效/, '模型要知道这条会过期')
  assert.match(b, /不许补/, '证据外的事实不许编')
  assert.equal(E.evidenceOf({ id: 'x', evidence: [] }), '', '没证据 = 空串，调用方不会拿到一段可以编的提示')
})

test('pendingBlock：最多两件、措辞不许催问、过期的不出现', () => {
  const dir = tmpRoot()
  const now = Date.now()
  E.raise({ dir, id: 'act:1', kind: 'activity-done', sourceAt: now - 30 * 60e3, evidence: [{ label: '你做完了', value: '在自己的小本本上写字', at: now - 30 * 60e3, source: '活动投影' }] })
  E.raise({ dir, id: 'un:1', kind: 'unanswered', sourceAt: now - 10 * 60e3, data: { text: '你在写第二章吗' }, evidence: [{ label: '你问过他', value: '「你在写第二章吗」', at: now - 10 * 60e3, source: '等待清算' }] })
  E.raise({ dir, id: 'leave:1', kind: 'leave', sourceAt: now - 60e3 })
  const b = E.pendingBlock({ dir, now, max: 2 })
  assert.match(b, /最多提一件/, '不是清单，不许逐条汇报')
  assert.match(b, /不用再问一遍/, '问了没答不是催问：不许主动再问')
  assert.match(b, /不是他欠你的/)
  assert.match(b, /不记仇|不会记仇/, '没提也不扣关系分')
  assert.ok(!b.includes('leave:1'), '短窗 leave 不占两件名额里的第一位（按时间排序时会被截断，这里只确认不炸）')
  assert.equal(E.pendingBlock({ dir, now: now + 7 * 3600e3 }), '', '全过期后什么也不给（最长的一档 6 小时后也咽回去）')
})

test('端到端·活动完成：activity.finish(done) → 宿主 sink → 候选 → 聊天可提之事', () => {
  const A = require('../src/main/companion/activity')
  const dir = tmpRoot()
  E.setWsDir(() => dir)
  // 宿主接线（与 index.js 的 noteActivityDone 同构）
  A.setFinishSink((p) => {
    if (p.status !== 'done' || p.depth === 'listed') return
    E.raise({
      id: 'act:' + p.activityId,
      kind: 'activity-done',
      sourceAt: p.finishedAt,
      evidence: [{ label: '你做完了', value: A.KIND_LABEL[p.kind] + '，' + p.progress.text, at: p.finishedAt, source: '活动投影' }]
    })
  })
  const p = A.begin({ dir, kind: 'write', initialText: '在《小屏幕手记.md》里写字' })
  A.step(p.activityId, { dir, text: '在《小屏幕手记.md》里写了「那份笨拙的安稳其实还热乎着」', depth: 'written' })
  A.finish(p.activityId, { dir, status: 'done', text: '写完一段' })
  const list = E.due({ dir, kinds: ['activity-done'] })
  assert.equal(list.length, 1, '收尾登记了候选')
  const b = E.pendingBlock({ dir, now: Date.now() + 1000 })
  assert.match(b, /小本本上写字/, '聊天里能看到她刚做完的事')
  // depth=listed 的活动不算「做完了一件事」（只翻了标题）
  const p2 = A.begin({ dir, kind: 'bili', initialText: '刷 B 站热门' })
  A.step(p2.activityId, { dir, text: '看了几个标题', depth: 'listed' })
  A.finish(p2.activityId, { dir, status: 'done' })
  assert.equal(E.due({ dir, kinds: ['activity-done'] }).length, 1, 'listed 不产生「做完了」候选')
})

test('端到端·回来：missing 事件 → 候选 → 裁决 → 说出口 → 2 小时内第二次回来不再迎', () => {
  const M = require('../src/main/companion/missing')
  const dir = tmpRoot()
  const raised = []
  const inst = M.create({
    cfgGet: () => ({}),
    log: () => { },
    presence: () => 'present',
    onBack: (evt) => {
      // 与 index.js 的 onBack 同构：把事件转成候选（带来源时刻与证据）
      const r = E.raise({
        dir,
        id: 'back:' + evt.awayAt,
        kind: 'back',
        sourceAt: evt.backAt,
        evidence: [
          { label: '他离开了', value: E.durText(evt.awayMs), at: evt.awayAt, source: '在场信号' },
          { label: '他回来了', value: '', at: evt.backAt, source: '在场信号' }
        ],
        data: { awayMs: evt.awayMs, awayAt: evt.awayAt }
      })
      raised.push(r)
    }
  })
  inst.simulateBack(90 * 60e3)
  assert.equal(raised.length, 1)
  const cand = E.due({ dir, kinds: ['back'] })[0]
  assert.ok(cand, '回来候选在')
  assert.equal(E.decide(cand, { now: Date.now() }).ok, true, '干净上下文可以说')
  assert.ok(E.claim({ dir, id: cand.id, by: 'desktop' }).ok)
  E.settle({ dir, id: cand.id, status: 'said', by: 'desktop', text: '你回来啦' })
  // 第二次回来（模拟 40 分钟后）：候选还在，但 2 小时间隔规则让它闭嘴
  const second = E.raise({
    dir, id: 'back:later', kind: 'back', sourceAt: Date.now(),
    data: { awayMs: 20 * 60e3 }
  })
  assert.equal(second.created, true)
  const c2 = E.due({ dir, kinds: ['back'] })[0]
  assert.equal(
    E.decide(c2, { now: Date.now(), lastSaidAt: E.lastSaidAt({ dir, kind: 'back' }) }).why,
    'welcome-gap',
    '刚迎过就不迎（不是靠调用点各写一套间隔）'
  )
  E.setWsDir(() => '')
})

test('接线：欢迎只有一个生成点；missing 只报事件；activity 收尾交给宿主登记候选', () => {
  const root = path.join(__dirname, '..')
  const idx = fs.readFileSync(path.join(root, 'src/main/companion/index.js'), 'utf8')
  const missing = fs.readFileSync(path.join(root, 'src/main/companion/missing.js'), 'utf8')
  const activity = fs.readFileSync(path.join(root, 'src/main/companion/activity.js'), 'utf8')
  assert.equal((idx.match(/makeWelcomeLine\(/g) || []).length, 2, '欢迎生成调用只剩两处：首发 + 复读闸重生成（同一处逻辑内）')
  assert.ok(!/welcomeRec\.(lastActiveAt|prevPresence)/.test(idx), '旧的翻边计时链不许复活（注释里提旧名字不算）')
  assert.ok(idx.includes("kinds: ['back']"), '欢迎从候选池取')
  assert.ok(idx.includes('expression.decide(cand,'), '统一裁决在消费点被调用')
  assert.ok(!missing.includes('sayNarration'), '感知层不许直接开口')
  assert.ok(activity.includes('finishSink'), '活动收尾通知宿主（activity 不认识 expression）')
  assert.ok(!activity.includes("require('./expression')"), '依赖方向：宿主 → activity → 表达层，不许反向')
})
