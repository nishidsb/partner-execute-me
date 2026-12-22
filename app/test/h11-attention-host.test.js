'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const { createHost } = require('./helpers/h11-host.cjs')

const topic = '你的稿子写到哪了？'
const aside = '顺便问下，几点了？'
const resume = '接着刚才的说'
const drop = '先不聊稿子了'

function withoutDraft (h, request) {
  assert.ok(!request.system.includes(h.activityId), 'continuity selected a draft outside its scope')
  assert.ok(!/折纸船|草稿甲|另一个新草稿/.test(request.system), 'draft details leaked through an alternate notice')
}

async function ask (h, text) {
  const before = h.requests.length
  const result = await h.send(text)
  assert.equal(result.ok, true, result.error)
  assert.equal(h.deliveries.at(-1).turnId, result.turnId)
  assert.equal(h.deliveries.at(-1).silent, false)
  assert.equal(h.requests.length, before + 1, 'only one ordinary chat request')
  const request = h.requests.at(-1)
  assert.equal(request.input, text)
  assert.equal(h.chatLife.busy(), false)
  return request
}

async function conversation (h, interruption) {
  const a = await ask(h, topic)
  assert.ok(a.system.includes(h.activityId) && a.system.includes('草稿甲只写了开头'))
  h.advance(10000)
  h.activity.step(h.activityId, { dir: h.dir, text: '草稿甲已改到第三行' })
  const e = h.expression.raise({ dir: h.dir, workspace: h.dir, roleId: 'role-a',
    kind: 'activity-done', id: 'other-completion', data: { kind: 'files' },
    evidence: [{ label: '阅读完成', value: '另一份笔记读完了', at: Date.now(), source: 'activity' }] })
  assert.ok(e.created && h.preocc().includes('另一份笔记读完了'))
  const b = await ask(h, interruption)
  for (let n = 0; n < 12; n++) h.session.pushNotice('无关的环境信号 ' + n)
  h.advance(20000)
  const c = await ask(h, resume)
  return [a, b, c]
}

test('H1.1 interruption yields to a direct question and resumes the latest same-source progress', async t => {
  const h = await createHost(t)
  const [a, b, c] = await conversation(h, aside)
  withoutDraft(h, b)
  assert.deepEqual([a, b, c].map(r => r.system.includes(h.activityId)), [true, false, true])
  assert.ok(c.system.includes('草稿甲已改到第三行'))
  assert.ok(!c.system.includes('草稿甲只写了开头'))
  assert.ok(c.busy, 'a request to continue must let the conversation take priority')
  assert.ok(!c.system.includes('5~15 个字'))
  const ack = await ask(h, '嗯')
  assert.equal(ack.busy, false)
})

test('H1.1 pending completion yields to the current user and remains eligible for chatter', async t => {
  const h = await createHost(t)
  const [, b, c] = await conversation(h, aside)
  assert.ok(!b.system.includes('另一份笔记读完了') && !c.system.includes('另一份笔记读完了'))
  assert.ok(!b.system.includes('草稿甲已改到第三行'))
  assert.ok(h.preocc().includes('另一份笔记读完了'))
  assert.deepEqual(h.expression.due({ dir: h.dir }).map(x => x.id), ['other-completion'])
})

test('H1.1 explicitly dropping the subject overrides the word 稿子 and prevents indirect return', async t => {
  const h = await createHost(t)
  const [a, b, c] = await conversation(h, drop)
  withoutDraft(h, b)
  withoutDraft(h, c)
  assert.deepEqual([a, b, c].map(r => r.system.includes(h.activityId)), [true, false, false])
  assert.ok(!b.system.includes('草稿甲已改到第三行') && !c.system.includes('草稿甲已改到第三行'))
  assert.ok((await ask(h, topic)).system.includes(h.activityId), 'directly asking again still works')
})

for (const [boundary, change] of [
  ['role A → B → A', h => { h.ctx.roleGeneration += 2 }],
  ['history cleared', h => h.session.clearHistory()],
  ['session reconstructed from saved history', h => h.restart()],
  ['clock rollback', h => h.advance(-1000)],
  ['abandoned activity', h => h.activity.finish(h.activityId, { dir: h.dir, status: 'abandoned' })],
  ['activity replaced', h => h.begin('另一个新草稿')]
]) test('H1.1 no stale continuation after ' + boundary, async t => {
  const h = await createHost(t)
  assert.ok((await ask(h, topic)).system.includes(h.activityId))
  h.advance(5000)
  await ask(h, aside)
  change(h)
  const c = await ask(h, resume)
  withoutDraft(h, c)
})

test('H1.1 an aside and backchannel near expiry cannot renew the ten-minute lifetime', async t => {
  const h = await createHost(t)
  await ask(h, topic)
  h.advance(599000)
  await ask(h, aside)
  await ask(h, '嗯')
  h.advance(1001)
  withoutDraft(h, await ask(h, resume))
})

test('H1.1 a remote turn cannot use the desktop focus of the same session', async t => {
  const h = await createHost(t)
  await ask(h, topic)
  await ask(h, aside)
  assert.ok((await h.send(resume, false, 'remote')).ok)
  withoutDraft(h, h.requests.at(-1))
})

test('H1.1 overlay microphone uses its own channel even when IPC omits the channel argument', async t => {
  const h = await createHost(t)
  await ask(h, topic)
  assert.ok((await h.send(resume, true)).ok)
  withoutDraft(h, h.requests.at(-1))
  assert.ok((await h.send(topic, true)).ok)
  assert.ok((await h.send(resume, true)).ok)
  assert.ok(h.requests.at(-1).system.includes(h.activityId))
})

test('H1.1 asking about a draft does not bind an unrelated reading activity', async t => {
  const h = await createHost(t)
  const other = h.activity.begin({ dir: h.dir, roleId: 'role-a', kind: 'files', initialText: '正在查看资料乙' })
  for (const text of [topic, aside, resume]) {
    const { system } = await ask(h, text)
    assert.ok(!system.includes(other.activityId) && !system.includes('资料乙'))
  }
})

for (const scope of [{ roleId: 'role-b' }, { workspace: 'unrelated-workspace' }]) {
  test('H1.1 same activity ID from a mismatched ' + Object.keys(scope)[0] + ' loses focus', async t => {
    const h = await createHost(t)
    await ask(h, topic)
    const original = h.activity.current(h.dir)
    t.mock.method(h.activity, 'current', () => ({ ...original, ...scope }))
    withoutDraft(h, await ask(h, resume))
    withoutDraft(h, await ask(h, topic))
    h.activity.current.mock.restore()
    withoutDraft(h, await ask(h, resume))
  })
}

test('H1.1 a response emptied by the final host filter creates no focus', async t => {
  const h = await createHost(t)
  h.setReply('……')
  assert.equal((await h.send(topic)).ok, false)
  assert.equal(h.errors.at(-1).reason, 'filtered-empty')
  assert.equal(h.deliveries.length, 0)
  h.setReply('好。')
  // The filtered assistant turn was removed. Session joins adjacent user roles.
  assert.ok((await h.send(aside)).ok)
  assert.equal(h.requests.at(-1).input, topic + '\n' + aside)
  assert.ok(!(await ask(h, resume)).system.includes(h.activityId))
})

test('H1.1 a real writing posture and a backchannel preserve access to the same draft', async t => {
  const h = await createHost(t)
  const bodyLine = h.attentionLine()
  assert.ok(bodyLine.includes('草稿甲只写了开头'))
  assert.equal(h.attentionState.stateNow(), 'writing')
  h.attentionState.clear()
  const a = await ask(h, topic)
  assert.equal(h.attentionState.stateNow(), 'writing')
  assert.ok(a.system.includes(h.activityId) && a.system.includes('草稿甲只写了开头'))
  assert.ok(!a.system.includes(bodyLine), 'the independent body notice would duplicate the progress')
  withoutDraft(h, await ask(h, '嗯'))
  withoutDraft(h, await ask(h, aside))
  withoutDraft(h, await ask(h, '知道了'))
  h.advance(599000)
  assert.ok((await ask(h, resume)).system.includes(h.activityId))
  h.advance(1001)
  withoutDraft(h, await ask(h, resume))
})

for (const text of ['我在写作业', '帮我看看我的稿子？', '换个话题，今天聊聊海边散步吧',
  '稿子先放一边吧', '先把稿子放一放', '这篇稿子就聊到这里吧', '我今天写完了自己的稿子',
  '你的建议我收到了，我今天改完了这篇稿子', '这篇稿子是同学昨天完成的作品']) {
  test('H1.1 no character draft for a user-owned or changed topic: ' + text, async t => {
    const h = await createHost(t)
    await ask(h, topic)
    withoutDraft(h, await ask(h, text))
    withoutDraft(h, await ask(h, resume))
  })
}

test('H1.1 an explicit question about her work still selects it after a first-person statement', async t => {
  const h = await createHost(t)
  assert.ok((await ask(h, '我的稿子改完了，你的稿子写到哪了？')).system.includes(h.activityId))
  assert.ok((await ask(h, resume)).system.includes(h.activityId))
})

test('H1.1 a second short question releases the prior topic', async t => {
  const h = await createHost(t)
  await ask(h, topic)
  withoutDraft(h, await ask(h, aside))
  withoutDraft(h, await ask(h, '顺便再问一句，今天星期几？'))
  withoutDraft(h, await ask(h, resume))
})

for (const gate of ['away', 'sleeping', 'asleep']) test('H1.1 suppress indirect return during ' + gate, async t => {
  const h = await createHost(t)
  await ask(h, topic)
  await ask(h, aside)
  h.gates[gate] = true
  withoutDraft(h, await ask(h, resume))
  h.gates[gate] = false
  withoutDraft(h, await ask(h, resume))
})

test('H1.1 a return cue accompanied by an image cannot silently select an old draft', async t => {
  const h = await createHost(t)
  await ask(h, topic)
  await ask(h, aside)
  assert.ok((await h.send(resume, false, 'desktop', ['data:image/png;base64,AA=='])).ok)
  withoutDraft(h, h.requests.at(-1))
  withoutDraft(h, await ask(h, resume))
})

test('H1.1 a triaged voice utterance never reaches the provider or opens a topic', async t => {
  const h = await createHost(t)
  h.gates.triage = 'listen'
  assert.ok((await h.send(topic, true)).silent)
  assert.equal(h.requests.length, 0)
  withoutDraft(h, await ask(h, resume))
})

test('H1.1 a continuation delivered after the deadline cannot renew the original reference', async t => {
  const h = await createHost(t)
  await ask(h, topic)
  await ask(h, aside)
  h.advance(599000)
  const started = Promise.withResolvers(), pending = Promise.withResolvers()
  h.setReply(() => { started.resolve(); return pending.promise })
  const old = h.send(resume)
  await started.promise
  assert.ok(h.requests.at(-1).system.includes(h.activityId), 'bound source was live at request time')
  h.advance(2000)
  pending.resolve('接上了。')
  assert.ok((await old).ok)
  h.setReply('好。')
  withoutDraft(h, await ask(h, resume))
})

test('H1.1 a superseded continuation cannot undo a later dismissal', async t => {
  const h = await createHost(t)
  await ask(h, topic)
  await ask(h, aside)
  const started = Promise.withResolvers(), pending = Promise.withResolvers()
  h.setReply(() => { started.resolve(); return pending.promise })
  const old = h.send(resume)
  await started.promise
  assert.ok(h.requests.at(-1).system.includes(h.activityId))
  h.setReply('好。')
  assert.ok((await h.send(drop)).ok)
  withoutDraft(h, h.requests.at(-1))
  pending.resolve('迟到的接续。')
  assert.ok((await old).stale)
  withoutDraft(h, await ask(h, resume))
})

test('H1.1 clearing history while a response is in flight invalidates its focus receipt', async t => {
  const h = await createHost(t)
  const started = Promise.withResolvers(), pending = Promise.withResolvers()
  h.setReply(() => { started.resolve(); return pending.promise })
  const old = h.send(topic)
  await started.promise
  h.session.clearHistory()
  pending.resolve('迟到的正文。')
  assert.equal((await old).reason, 'history-cleared')
  assert.deepEqual(h.session.history, [])
  assert.equal(h.chatLife.busy(), false)
  h.setReply('好。')
  await ask(h, aside)
  assert.ok(!(await ask(h, resume)).system.includes(h.activityId))
})

for (const voice of [false, true]) for (const reject of [false, true]) {
  test('H1.1 clear during ' + (voice ? 'voice triage' : 'draft decision') + (reject ? ' rejection' : ' response'), async t => {
    const h = await createHost(t)
    const wait = Promise.withResolvers(), entered = Promise.withResolvers()
    const key = voice ? 'triage' : 'draft'
    Object.defineProperty(h.gates, key, { configurable: true, get () { entered.resolve(); return wait.promise } })
    h.session.pushNotice('清理前留下的通知')
    const old = h.send(topic, voice)
    await entered.promise
    h.session.clearHistory()
    if (reject) wait.reject(new Error('late dependency failure'))
    else wait.resolve(voice ? 'reply' : { ok: true, action: 'adopt' })
    assert.equal((await old).reason, 'history-cleared')
    assert.equal(h.requests.length + h.resets.length + h.deliveries.length + h.errors.length, 0)
    assert.equal(h.chatLife.busy(), false)
    assert.deepEqual(h.session.history, [])
    delete h.gates[key]
    h.gates.triage = 'reply'
    assert.ok((await h.send(resume, voice)).ok)
    withoutDraft(h, h.requests.at(-1))
    assert.doesNotMatch(h.requests.at(-1).system, /清理前留下的通知|刚刚选定/)
    assert.ok((await h.send(topic, voice)).ok)
    assert.ok((await h.send(resume, voice)).ok)
    assert.ok(h.requests.at(-1).system.includes(h.activityId))
  })
}

for (const status of [400, 503]) test('H1.1 late ' + status + ' after clear cannot retry or remove new history', async t => {
  const h = await createHost(t)
  const entered = Promise.withResolvers(), wait = Promise.withResolvers()
  h.setReply(() => { entered.resolve(); return wait.promise })
  const old = h.send(topic)
  await entered.promise
  const invalidate = t.mock.method(h.ctx.questionReceipts, 'invalidate')
  assert.ok(h.ctx.clearHistory().ok)
  assert.equal(invalidate.mock.callCount(), 1)
  assert.ok(h.deliveries[0].historyCleared && h.deliveries[0].silent)
  h.setReply('新的话题。')
  assert.ok((await h.send(resume)).ok)
  withoutDraft(h, h.requests.at(-1))
  assert.equal(h.chatLife.pending().length, 1, 'only the old request remains in flight')
  const saved = structuredClone(h.session.history)
  wait.reject(Object.assign(new Error('old request'), { status }))
  assert.equal((await old).reason, 'history-cleared')
  assert.equal(h.requests.length, 2)
  assert.equal(h.chatLife.busy(), false)
  assert.equal(h.deliveries.length, 2)
  assert.equal(h.errors.length, 0)
  assert.deepEqual(h.session.history, saved)
  assert.deepEqual(h.session.loadHistory(), saved)
})

test('H1.1 silent voice and a superseded provider result cannot create a conversational anchor', async t => {
  const h = await createHost(t)
  h.setReply('<listen>')
  assert.equal((await h.send(topic, true)).delivery.status, 'silent')
  h.setReply('好。')
  assert.ok(!(await ask(h, resume)).system.includes(h.activityId))
  const started = Promise.withResolvers(), pending = Promise.withResolvers()
  h.setReply(() => { started.resolve(); return pending.promise })
  const old = h.send(topic)
  await started.promise
  h.setReply('好。')
  assert.ok((await h.send(aside)).ok)
  pending.resolve('原来的回答。')
  assert.ok((await old).stale)
  assert.ok(!(await ask(h, resume)).system.includes(h.activityId))
})
