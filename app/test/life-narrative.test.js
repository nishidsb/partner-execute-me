'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const awayIntent = require('../src/main/companion/awayIntent')
const roleAway = require('../src/main/companion/roleAway')
const lifeNarrative = require('../src/main/companion/lifeNarrative')
const bodyCap = require('../src/main/companion/bodyCap')
const dailyState = require('../src/main/companion/daily-state')

test('E1-1: 说「等会儿吃饭」尚未进入暂离 → 记录 plan，不误报吃完也不强制立刻离开', () => {
  let now = 1_700_000_000_000
  const ra = roleAway.create({ now: () => now, log: () => { } })
  const c1 = awayIntent.classifyReply({ content: '我等会儿再去吃点东西。' })
  assert.equal(c1.action, 'plan')
  assert.equal(c1.plan.kind, 'meal')

  // 即便模型附带了 ⟦away:meal⟧ 标记，延后句式也不能立刻触发暂离
  const peeled = awayIntent.peelMarker('忙完手头这页我一会儿再去吃饭。⟦away:meal|吃完接着看代码⟧')
  const c2 = awayIntent.classifyReply({ content: peeled.bare, marker: peeled.marker, back: peeled.back })
  assert.equal(c2.action, 'plan')
  assert.equal(c2.plan.kind, 'meal')

  const note = ra.notePlan(c2.plan, 'ryza')
  assert.equal(note.ok, true)
  assert.equal(ra.active(), false, '延后计划不会立即激活暂离')

  const proj = lifeNarrative.project({
    roleId: 'ryza',
    now,
    roleAwayStatus: ra.status(),
    resumeEvent: ra.resumeEvent('ryza'),
    plan: ra.planNow('ryza')
  })
  assert.equal(proj.stage, 'planned')
  assert.equal(proj.suppressDeskActivity, false)
  const block = lifeNarrative.lifeBlock(proj)
  assert.match(block, /还没|没有出发|没有做完/)
  assert.match(block, /继续陪他对话/)

  // 计划过期后自动安静清除，不变成已完成
  now += 31 * 60 * 1000
  assert.equal(ra.planNow('ryza'), null)
  const projAfter = lifeNarrative.project({
    roleId: 'ryza',
    now,
    roleAwayStatus: ra.status(),
    resumeEvent: ra.resumeEvent('ryza'),
    plan: ra.planNow('ryza')
  })
  assert.equal(projAfter.stage, 'present')
})

test('E1-2: 暂离已成立 → 生活块、聊天与主动通道口径一致，并压低无关桌前叙事', () => {
  const now = 1_700_000_000_000
  const ra = roleAway.create({
    now: () => now,
    log: () => { },
    checkpoint: () => ({ note: '正在整理第3章大纲', projectId: 'proj-3' })
  })
  const b = ra.tryBegin({ ok: true, kind: 'meal', reason: '去吃晚饭', resume: '吃完接着整理大纲' }, 'ryza')
  assert.equal(b.ok, true)

  const proj = lifeNarrative.project({
    roleId: 'ryza',
    now: now + 5 * 60 * 1000,
    roleAwayStatus: ra.status(),
    resumeEvent: ra.resumeEvent('ryza'),
    plan: ra.planNow('ryza')
  })
  assert.equal(proj.stage, 'away')
  assert.equal(proj.suppressDeskActivity, true)
  assert.equal(proj.suppressUnrelatedProactive, true)

  const lb = lifeNarrative.lifeBlock(proj)
  const cb = lifeNarrative.chatNotice(proj, { roleAwayChatBlock: ra.chatBlock() })
  const ab = ra.block()
  assert.match(lb, /暂离中/)
  assert.match(cb, /看不到|暂离|吃/)
  assert.match(ab, /看不到/)
  assert.doesNotMatch(JSON.stringify(bodyCap.CAPABILITY) + JSON.stringify(bodyCap.GROUNDS), /没有床，不声称去睡觉/)
  assert.doesNotMatch(dailyState.block(new Date(2026, 11, 7, 23, 30).getTime()), /随时可能道晚安去睡/)
})

test('E1-3: 休息/吃饭期间用户召回或自取消 → owner 正确转换，旧 seq 或旧角色回调不再拉回', () => {
  const now = 1_700_000_000_000
  const ra = roleAway.create({ now: () => now, log: () => { } })
  const b = ra.tryBegin({ ok: true, kind: 'rest', reason: '歇一会儿', resume: '回来继续写' }, 'ryza')
  assert.equal(b.ok, true)

  assert.equal(awayIntent.isUserRecall('快回来吧，我有事找你'), true)
  const ended = ra.end({ roleId: 'ryza', seq: b.seq, why: 'user-recall' })
  assert.equal(ended.ok, true)
  assert.equal(ra.active(), false)

  // 旧 seq 或错误角色再次调用 end 不得生效，也不可重复唤醒旧状态
  const stale = ra.end({ roleId: 'ryza', seq: b.seq, why: 'ttl' })
  assert.equal(stale.ok, false)

  const proj = lifeNarrative.project({
    roleId: 'ryza',
    now: now + 60_000,
    roleAwayStatus: ra.status(),
    resumeEvent: ra.resumeEvent('ryza'),
    plan: ra.planNow('ryza'),
    userSpokeText: '继续看刚才那段吧'
  })
  assert.equal(proj.stage, 'recalled')
  assert.match(lifeNarrative.lifeBlock(proj), /被他叫回桌前/)
})

test('E1-4: 返回后有未完话题 → 最多有依据续接一次；用户换题时尊重当前话题', () => {
  let now = 1_700_000_000_000
  const ra = roleAway.create({
    now: () => now,
    log: () => { },
    checkpoint: () => ({ note: '梳理测试脚本报错', projectId: 'proj-test' })
  })
  const b = ra.tryBegin({ ok: true, kind: 'meal', reason: '去吃饭', resume: '回来接着修测试脚本' }, 'ryza')
  now += 15 * 60 * 1000
  const e = ra.end({ roleId: 'ryza', seq: b.seq, why: 'ttl' })
  assert.equal(e.ok, true)

  const rev = ra.resumeEvent('ryza')
  assert.ok(rev && rev.id)

  // 同话题或问候 → 提示自然续接一次
  const pSame = lifeNarrative.project({
    roleId: 'ryza',
    now: now + 1000,
    roleAwayStatus: ra.status(),
    resumeEvent: rev,
    userSpokeText: '吃完啦？'
  })
  assert.equal(pSame.stage, 'returned')
  assert.equal(pSame.topicShifted, false)
  assert.match(lifeNarrative.lifeBlock(pSame), /测试脚本/)

  // 用户明确换题 → 尊重当前话题，不强行拉回
  const pShift = lifeNarrative.project({
    roleId: 'ryza',
    now: now + 2000,
    roleAwayStatus: ra.status(),
    resumeEvent: rev,
    userSpokeText: '先帮我查一下明天的天气和日程安排吧'
  })
  assert.equal(pShift.stage, 'returned')
  assert.equal(pShift.topicShifted, true)
  assert.match(lifeNarrative.lifeBlock(pShift), /已经顺着新话题|不要强行拉回/)

  // 消费一次后，下一轮回到 present，不再重复续接
  const c1 = ra.consumeResume(rev.id, 'chat-reply')
  assert.equal(c1.ok, true)
  assert.equal(ra.resumeEvent('ryza'), null)
  const pNext = lifeNarrative.project({
    roleId: 'ryza',
    now: now + 3000,
    roleAwayStatus: ra.status(),
    resumeEvent: ra.resumeEvent('ryza'),
    plan: ra.planNow('ryza')
  })
  assert.equal(pNext.stage, 'present')
})

test('E1-5: 声明用户去睡与角色自己去睡 → 主体绝不互换', () => {
  const now = 1_700_000_000_000
  const projUserSleep = lifeNarrative.project({
    roleId: 'ryza',
    now,
    roleAwayStatus: { active: true, roleId: 'ryza', kind: 'rest', reason: '桌前打个盹' },
    userSleepActive: true,
    dailyPhase: 'awake'
  })
  assert.equal(projUserSleep.subjects.user, 'sleeping')
  assert.equal(projUserSleep.subjects.role, 'resting')
  const block = lifeNarrative.lifeBlock(projUserSleep)
  assert.match(block, /用户现在处于睡眠时段/)
  assert.match(block, /不要替用户恢复在场或反过来混成你自己去睡/)
})

test('E1-6: 切角 A → B → A → 不串角色、不重复回返、不把旧计划当已完成', () => {
  const now = 1_700_000_000_000
  const ra = roleAway.create({ now: () => now, log: () => { } })
  ra.tryBegin({ ok: true, kind: 'meal', reason: '去吃饭', resume: '写日记' }, 'role-a')
  ra.onRoleSwitch('role-b')

  assert.equal(ra.active(), false)
  assert.equal(ra.resumeEvent('role-b'), null)
  assert.equal(ra.resumeEvent('role-a'), null)
  assert.equal(ra.planNow('role-b'), null)

  // A 的旧 plan 在切到 B 再切回 A 时也必须清掉
  ra.notePlan({ kind: 'rest', reason: '等会儿歇一下' }, 'role-a')
  assert.ok(ra.planNow('role-a'))
  ra.onRoleSwitch('role-b')
  ra.onRoleSwitch('role-a')
  assert.equal(ra.planNow('role-a'), null)
  assert.equal(ra.active(), false)
  assert.equal(ra.resumeEvent('role-a'), null)
})
