import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const focusMod = await import('../src/shared/conversationFocus.cjs')
const activityReturn = await import('../src/main/companion/activityReturn.js')
const expression = await import('../src/main/companion/expression.js')

function raise(dir, kind, id, activityId) {
  return expression.raise({ dir, roleId: 'role-a', workspace: dir, id, kind,
    sourceAt: Date.now(), ttlMs: 60 * 60 * 1000,
    evidence: [{ label: '合成候选', value: id, at: Date.now(), source: 'test' }],
    data: { activityId } })
}

test('H1.8 S08: explicit activity refusal settles only the bound/current workspace candidates', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'h18-decline-'))
  try {
    raise(dir, 'activity-done', 'done-a', 'act-a')
    raise(dir, 'activity-trouble', 'trouble-a', 'act-a')
    const scope = { roleId: 'role-a', workspace: dir, generation: 'g1' }
    const focus = focusMod.create()
    const first = focus.select('你最近在写什么', scope, 'desktop', Date.now())
    focus.observe(first, { id: 'act-a' }, scope, 'desktop', 'turn-1', Date.now())
    focus.delivered('turn-1', Date.now())
    const declined = focus.select('不想听稿子了', scope, 'desktop', Date.now())
    assert.equal(declined.mode, 'drop')
    assert.equal(declined.previous, 'act-a')
    assert.equal(focusMod.activityDrop('不想听稿子了，别提你写的那篇'), true)
    assert.equal(focusMod.activityDrop('不想听朋友的稿子了'), false)
    assert.equal(focusMod.activityDrop('别提我写的作品了'), false)
    assert.equal(focusMod.activityDrop('如果我说不想听稿子了呢？'), false)
    assert.equal(focusMod.activityDrop('“不想听稿子了”是小说台词'), false)
    assert.equal(focusMod.activityDrop('不是不想听稿子了，你接着说'), false)

    const dropped = activityReturn.dropUserDeclined({ dir, roleId: 'role-a', activityId: declined.previous, now: Date.now() })
    assert.equal(dropped, 2)
    assert.deepEqual(expression.list({ dir }).filter(x => x.id.endsWith('-a')).map(x => x.status), ['dropped', 'dropped'])
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('H1.8 S08: generic topic dismissal leaves an unmentioned activity candidate pending', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'h18-generic-drop-'))
  try {
    raise(dir, 'activity-done', 'done-b', 'act-b')
    const scope = { roleId: 'role-a', workspace: dir, generation: 'g1' }
    const focus = focusMod.create()
    const selected = focus.select('换个话题吧', scope, 'desktop', Date.now())
    assert.equal(selected.mode, 'drop')
    assert.equal(selected.previous, '')
    assert.equal(focusMod.activityDrop('换个话题吧'), false)
    assert.equal(expression.due({ dir, kinds: ['activity-done'] }).length, 1)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
