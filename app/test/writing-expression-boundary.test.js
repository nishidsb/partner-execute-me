'use strict'
const test = require('node:test'), assert = require('node:assert/strict')
const fs = require('node:fs'), os = require('node:os'), path = require('node:path')
const expression = require('../src/main/companion/expression')
const shoes = '现在只有小屏幕映着我的倒影，和桌上那对还没穿上的不合脚的鞋。'
const evidence = [{ label: '数字作品活动', value: '在数字手记保存了文字', source: 'activity/数字作品', at: 100 }]
function fixture (t, kind = 'write', projectId) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ryza-writing-expression-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const now = Date.now()
  const item = expression.raise({ dir, workspace: dir, roleId: 'r1', id: 'act:test', kind: 'activity-done', now,
    evidence: [{ label: '实际活动完成', value: shoes, source: 'activity/产物', at: now }], data: { kind, projectId } }).item
  return { dir, now, item }
}
test('legacy writing candidate content is document material in both actual prompt consumers', t => {
  const f = fixture(t)
  assert.doesNotMatch(expression.pendingBlock({ dir: f.dir, now: f.now }), /不合脚|倒影/)
  assert.doesNotMatch(expression.evidenceOf(f.item, { now: f.now }), /不合脚|倒影/)
  assert.match(expression.pendingBlock({ dir: f.dir, now: f.now }), /数字手记/)
})
test('evidence refresh preserves claimed and delivered lifecycle and never reopens a return', t => {
  const f = fixture(t)
  expression.claim({ dir: f.dir, id: f.item.id, by: 'desktop', roleId: 'r1', workspace: f.dir, generation: 'g1', now: f.now })
  const before = expression.list({ dir: f.dir })[0]
  const fresh = expression.refreshEvidence({ dir: f.dir, workspace: f.dir, roleId: 'r1', id: f.item.id, evidence, now: f.now + 1 })
  assert.equal(fresh.ok, true)
  const after = expression.list({ dir: f.dir })[0]
  assert.deepEqual({ ...after, evidence: before.evidence }, before)
  expression.settle({ dir: f.dir, id: f.item.id, status: 'said', by: 'desktop', text: '写完了', now: f.now + 2 })
  const settled = expression.list({ dir: f.dir })[0]
  const again = expression.refreshEvidence({ dir: f.dir, workspace: f.dir, roleId: 'r1', id: f.item.id, evidence, now: f.now + 3 })
  assert.equal(again.changed, false)
  assert.deepEqual(expression.list({ dir: f.dir })[0], settled)
  assert.equal(expression.due({ dir: f.dir, now: f.now + 4 }).length, 0)
})
test('refresh refuses wrong role/workspace, missing source and nonexistent event without creating one', t => {
  const f = fixture(t), before = fs.readFileSync(expression.queueFile(f.dir), 'utf8')
  for (const override of [{ roleId: 'r2' }, { workspace: path.join(f.dir, 'other') }, { id: 'missing' }, { evidence: [{ label: 'x', value: 'fake' }] }]) {
    assert.equal(expression.refreshEvidence({ dir: f.dir, workspace: f.dir, roleId: 'r1', id: f.item.id, evidence, ...override }).ok, false)
  }
  assert.equal(fs.readFileSync(expression.queueFile(f.dir), 'utf8'), before)
})
test('refresh exposes a failed save and leaves the previous event lifecycle intact', t => {
  const f = fixture(t), before = fs.readFileSync(expression.queueFile(f.dir), 'utf8'), rename = fs.renameSync
  fs.renameSync = () => { throw Error('injected EACCES') }
  try { assert.equal(expression.refreshEvidence({ dir: f.dir, workspace: f.dir, roleId: 'r1', id: f.item.id, evidence }).error, 'save-failed') }
  finally { fs.renameSync = rename }
  assert.equal(fs.readFileSync(expression.queueFile(f.dir), 'utf8'), before)
  assert.doesNotMatch(expression.pendingBlock({ dir: f.dir, now: f.now }), /不合脚|倒影/)
})
test('non-writing and project candidates keep their established evidence contracts', t => {
  for (const f of [fixture(t, 'cook'), fixture(t, 'write', 'p1')]) assert.match(expression.evidenceOf(f.item, { now: f.now }), /不合脚/)
})
test('actual host return-presence evidence consumes work projection after disk reload', t => {
  const f = fixture(t), activity = require('../src/main/companion/activity'), vm = require('node:vm')
  const source = fs.readFileSync(path.join(__dirname, '../src/main/companion/index.js'), 'utf8')
  const start = source.indexOf('function activityEvidence (now) {'), end = source.indexOf('\n/** 活动收尾', start)
  assert.ok(start > 0 && end > start)
  const readEvidence = vm.runInNewContext(source.slice(start, end) + '\nactivityEvidence', { activity, curWsDir: f.dir, curRoleId: () => 'r1', require: require('node:module').createRequire(path.join(__dirname, '../src/main/companion/index.js')) })
  const p = activity.begin({ dir: f.dir, roleId: 'r1', kind: 'write', now: f.now, initialText: shoes })
  assert.ok(p)
  activity.pause(p.activityId, { dir: f.dir, now: f.now + 1, why: 'claim-review-unresolved', text: shoes })
  const result = readEvidence(f.now + 2)
  assert.match(result.value, /数字手记活动已暂停/)
  assert.doesNotMatch(result.value, /不合脚|倒影/)
  const file = path.join(f.dir, 'note.md')
  fs.writeFileSync(file, '## 当前作品\n' + shoes + '\n')
  activity.resume(p.activityId, {dir:f.dir,now:f.now+3})
  activity.step(p.activityId, {dir:f.dir,now:f.now+4,artifactRef:activity.artifactSnapshot(file,f.dir),depth:'written'})
  assert.ok(activity.noteWritten(p.activityId, {dir:f.dir,now:f.now+5,text:shoes}))
  const withDocument = readEvidence(f.now+6)
  assert.equal(withDocument.workDiscussion.excerpt.world,'document')
  assert.equal(withDocument.workDiscussion.excerpt.text,shoes)
  assert.doesNotMatch(withDocument.value.split('【作品话题材料')[0],/不合脚|倒影/)
  assert.match(withDocument.value,/document世界/)
  assert.ok(withDocument.value.includes(shoes))
  assert.equal(readEvidence(f.now + 7 * 3600000), null)
})
