'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const awayIntent = require('../src/main/companion/awayIntent')
const roleAway = require('../src/main/companion/roleAway')
const lifeNarrative = require('../src/main/companion/lifeNarrative')
const bodyCap = require('../src/main/companion/bodyCap')
const dailyState = require('../src/main/companion/daily-state')
const fs = require('node:fs')
const vm = require('node:vm')
const os = require('node:os')
const path = require('node:path')
const { pathToFileURL } = require('node:url')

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

test('T4: default away chatBlock retains its full contract; a projected state needs only the reply/back outlet', () => {
  const now = 1_700_000_000_000
  const ra = roleAway.create({ now: () => now, log: () => {} })
  assert.equal(ra.chatBlock(), '')
  assert.equal(ra.chatBlock({ includeState: false }), '')
  ra.tryBegin({ ok: true, kind: 'meal', reason: '去吃晚饭', resume: '回来继续整理' }, 'ryza')
  const base = ra.block()
  const complete = ra.chatBlock()
  const outlet = ra.chatBlock({ includeState: false })
  assert.equal(complete, base + '\n' + outlet, 'the legacy default still includes the exact base and outlet')
  assert.match(complete, /看不到/)
  assert.match(complete, /不描述你「看见\/听到」的任何现实动静/)
  assert.match(outlet, /他刚刚开口了——先自然回应/)
  assert.match(outlet, /⟦back⟧/)
  assert.doesNotMatch(outlet, /你此刻的状态|屏幕上开着什么|暂时离开桌前去吃东西了/)

  const proj = lifeNarrative.project({ roleId: 'ryza', now, roleAwayStatus: ra.status() })
  const state = lifeNarrative.lifeBlock(proj)
  const replyOutlet = lifeNarrative.chatNotice(proj, { roleAwayChatBlock: outlet })
  const joined = state + '\n' + replyOutlet
  assert.equal(replyOutlet, outlet)
  assert.equal(joined.split('【当前生活状态：暂离中】').length - 1, 1)
  assert.equal(joined.split('他刚刚开口了').length - 1, 1)
  assert.equal(joined.split('⟦back⟧').length - 1, 1)
  assert.match(state, /看不到屏幕/)
  assert.match(state, /不评论屏幕上开着什么、他在打什么字、桌面上有什么/)
  assert.match(state, /不描述你「看见\/听到」的现实动静/)
  assert.match(state, /生活叙事.*已核实的用户经历、持久记忆或真实电脑工具结果/)
  assert.match(state, /也可以完全沉默/)
  assert.equal(lifeNarrative.chatNotice(proj), state, 'no reply outlet retains the state-only fallback')
})

test('T4: host notices repeat neither plans nor returns, retain a single away outlet and the legacy fallback', () => {
  const source = fs.readFileSync(require.resolve('../src/main/assistant/index.js'), 'utf8')
  const start = source.indexOf("  let activeResumeId = ''")
  const end = source.indexOf('  /* 0.86.0 A2', start)
  assert.ok(start >= 0 && end > start)
  function notices (lifeProj) {
    const pushed = []
    let fallbackCalls = 0
    const ctx = vm.createContext({ lifeProj, session: { pushNotice: text => pushed.push(text) },
      require: name => { assert.equal(name, '../companion'); return { roleAwayChatBlock: () => { fallbackCalls++; return 'LEGACY-AWAY' } } } })
    vm.runInContext(source.slice(start, end) + '\nglobalThis.resume = activeResumeId', ctx)
    return { pushed, fallbackCalls, resume: ctx.resume }
  }
  for (const stage of ['planned', 'returned', 'recalled', 'present']) {
    const r = notices({ stage, chatNotice: 'ALREADY-IN-LIFE', resumeId: 'resume-id' })
    assert.deepEqual(r.pushed, [], stage)
    assert.equal(r.resume, ['returned', 'recalled'].includes(stage) ? 'resume-id' : '')
  }
  assert.deepEqual(notices({ stage: 'away', chatNotice: 'REPLY-OUTLET' }).pushed, ['REPLY-OUTLET'])
  const legacy = notices(null)
  assert.deepEqual(legacy.pushed, ['LEGACY-AWAY'])
  assert.equal(legacy.fallbackCalls, 1)
})

test('T4: production projection and host → Session include away state and response outlet once in both prompt layouts', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ryza-life-dedup-'))
  const now = 1_700_000_000_000
  const ra = roleAway.create({ now: () => now, log: () => {} })
  ra.tryBegin({ ok: true, kind: 'rest', reason: '歇一会儿', resume: '回来继续整理' }, 'ryza')
  const companion = fs.readFileSync(require.resolve('../src/main/companion/index.js'), 'utf8')
  const projectionStart = companion.indexOf('function lifeNarrativeNow (')
  const projectionEnd = companion.indexOf('\nfunction getChatter', projectionStart)
  const host = fs.readFileSync(require.resolve('../src/main/assistant/index.js'), 'utf8')
  const noticeStart = host.indexOf("  let activeResumeId = ''")
  const noticeEnd = host.indexOf('  /* 0.86.0 A2', noticeStart)
  const imp = name => import(pathToFileURL(path.join(__dirname, '../src/assistant/core', name)))
  try {
    const cfg = await imp('config.js')
    cfg.initDataDir(root)
    cfg.getConfig().provider = { type: 'mock', model: 'synthetic' }
    const { Session } = await imp('core/session.js')
    class FixedDate extends Date { static now () { return now } }
    const projectionCtx = vm.createContext({
      Date: FixedDate, getRoleAway: () => ra, curRoleId: () => 'ryza', sleepQuietNow: () => false, dailyState,
      require: name => { assert.equal(name, './lifeNarrative'); return lifeNarrative }
    })
    vm.runInContext(companion.slice(projectionStart, projectionEnd) + '\nglobalThis.projectLife = lifeNarrativeNow', projectionCtx)
    const proj = projectionCtx.projectLife('你在忙什么？')
    assert.equal(proj.stage, 'away')
    assert.equal(proj.chatNotice, ra.chatBlock({ includeState: false }))
    assert.doesNotMatch(proj.chatNotice, /【你此刻的状态|看不到/)
    const state = lifeNarrative.lifeBlock(proj)
    const systems = []
    for (const layout of ['legacy', 'stable-prefix']) {
      const session = new Session({ id: 'ryza', name: 'Synthetic', persona: 'fixture', worldInfo: [] })
      const ctx = vm.createContext({ lifeProj: proj, session,
        require: () => { throw Error('production projection should avoid the legacy fallback') } })
      vm.runInContext(host.slice(noticeStart, noticeEnd), ctx)
      const system = session.buildSystem('你在忙什么？', { lifeNarrative: state }, { layout })
      assert.equal(system.split('【当前生活状态：暂离中】').length - 1, 1, layout + ' state')
      assert.equal(system.split('他刚刚开口了').length - 1, 1, layout + ' reply outlet')
      assert.equal(system.split('⟦back⟧').length - 1, 1, layout + ' back marker')
      assert.doesNotMatch(system, /【你此刻的状态（系统核实的角色叙事/)
      assert.match(system, /看不到屏幕.*不描述你「看见\/听到」的现实动静/)
      systems.push(system)
    }
    assert.deepEqual(systems[0].split('\n\n').sort(), systems[1].split('\n\n').sort())
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})
