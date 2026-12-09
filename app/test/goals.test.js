'use strict'
/**
 * 0.46.28 生活线账本（goals.js）防回归
 * add/progress/close 流转、7 天卡住标记、promptBlock 组装、上限。
 */
const test = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { createGoals, STUCK_MS } = require('../src/main/companion/goals')

function tmpWs () {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'goals-test-'))
}

function fsWith (overrides = {}) {
  return Object.assign(Object.create(fs), overrides)
}

function failIO (code) {
  const err = new Error('模拟 ' + code)
  err.code = code
  return err
}

test('目标全生命周期：add → progress → done', () => {
  const ws = tmpWs()
  const g = createGoals({ wsDir: ws })
  const r = g.add({ title: '看完那部纪录片', detail: '他说好看' })
  assert.equal(r.ok, true)
  const id = r.goal.id
  assert.equal(g.progress({ id, note: '看到第 2 集' }).ok, true)
  const done = g.close({ id, note: '看完了，最后一集哭了' })
  assert.equal(done.ok, true)
  const list = g.listRaw()
  assert.equal(list[0].status, 'done')
  assert.equal(list[0].progress.length, 2)
})

test('空标题拒绝、进展空句拒绝、未知 id 拒绝', () => {
  const g = createGoals({ wsDir: tmpWs() })
  assert.equal(g.add({ title: '  ' }).ok, false)
  const r = g.add({ title: '学做舒芙蕾' })
  assert.equal(g.progress({ id: r.goal.id, note: '' }).ok, false)
  assert.equal(g.progress({ id: '不存在', note: 'x' }).ok, false)
  assert.equal(g.close({ id: '不存在' }).ok, false)
})

test('7 天没动静自动标记卡住，记进展解除', () => {
  let t = Date.now()
  const g = createGoals({ wsDir: tmpWs(), now: () => t })
  const r = g.add({ title: '每天拉伸' })
  t += STUCK_MS + 1000
  const list = g.listRaw()
  assert.equal(list[0].stuck, true)
  // 记进展解除卡住（progress 内部用同一个 now）
  assert.equal(g.progress({ id: r.goal.id, note: '今天拉了' }).ok, true)
  assert.equal(g.listRaw()[0].stuck, false)
})

test('promptBlock：无目标空串，有目标含标题与卡住提示，刚完成的进回味期', () => {
  let t = Date.now()
  const g = createGoals({ wsDir: tmpWs(), now: () => t })
  assert.equal(g.promptBlock(), '')
  const r = g.add({ title: '整理照片墙' })
  assert.ok(g.promptBlock().includes('整理照片墙'))
  t += STUCK_MS + 1000
  assert.ok(g.promptBlock().includes('卡住'))
  t += 1000
  g.close({ id: r.goal.id, note: '贴满了' })
  const block = g.promptBlock()
  assert.ok(block.includes('刚完成'))
  assert.ok(block.includes('回味'))
})

test('目标数上限 12', () => {
  const g = createGoals({ wsDir: tmpWs() })
  for (let i = 0; i < 12; i++) assert.equal(g.add({ title: '目标' + i }).ok, true)
  assert.equal(g.add({ title: '第 13 个' }).ok, false)
})

test('落盘位置在工作区根 goals.json', () => {
  const ws = tmpWs()
  const g = createGoals({ wsDir: ws })
  g.add({ title: 'x' })
  assert.ok(fs.existsSync(path.join(ws, 'goals.json')))
})

test('写盘失败时 add/progress/close 不报告成功，也不产生未落盘的变更', () => {
  for (const operation of ['add', 'progress', 'close']) {
    const ws = tmpWs()
    let failWrites = false
    const fsApi = fsWith({
      writeFileSync: (...args) => {
        if (failWrites) {
          throw failIO('EISDIR')
        }
        return fs.writeFileSync(...args)
      }
    })
    const g = createGoals({ wsDir: ws, fsApi })
    const initial = g.add({ title: '原目标' })
    assert.equal(initial.ok, true)
    const before = fs.readFileSync(g.file, 'utf8')
    failWrites = true

    const result = operation === 'add'
      ? g.add({ title: '新目标' })
      : operation === 'progress'
        ? g.progress({ id: initial.goal.id, note: '新增进度' })
        : g.close({ id: initial.goal.id })

    assert.equal(result.ok, false, operation + ' 应报告保存失败')
    assert.match(result.error, /保存失败/)
    assert.equal(fs.readFileSync(g.file, 'utf8'), before, operation + ' 不应改动持久化内容')
    assert.equal(g.listRaw().length, 1)
    assert.equal(g.listRaw()[0].status, 'active')
    assert.equal(g.listRaw()[0].progress.length, 0)
  }
})

test('自动标记卡住的保存失败时返回已持久化状态', () => {
  let t = Date.now()
  let failWrites = false
  const ws = tmpWs()
  const fsApi = fsWith({
    writeFileSync: (...args) => {
      if (failWrites) {
        throw failIO('EISDIR')
      }
      return fs.writeFileSync(...args)
    }
  })
  const g = createGoals({ wsDir: ws, now: () => t, fsApi })
  assert.equal(g.add({ title: '长期目标' }).ok, true)
  t += STUCK_MS + 1
  failWrites = true

  assert.equal(g.listRaw()[0].stuck, false)
})

test('真实 EISDIR 账本拒绝修改，不把目录当成空账本', () => {
  const ws = tmpWs()
  fs.mkdirSync(path.join(ws, 'goals.json'))
  const g = createGoals({ wsDir: ws })
  assert.equal(g.add({ title: '不能覆盖' }).ok, false)
  assert.equal(fs.statSync(g.file).isDirectory(), true)
})

test('损坏 JSON、非数组和不可读账本拒绝所有变更并保留原文件', () => {
  for (const kind of ['invalid-json', 'non-array', 'unreadable']) {
    const ws = tmpWs()
    const file = path.join(ws, 'goals.json')
    const raw = kind === 'invalid-json' ? '[{"id": "保留未完成的内容"' : kind === 'non-array' ? '{"legacy":"保留"}' : '[{"id":"g1","title":"保留","status":"active","progress":[]}]'
    fs.writeFileSync(file, raw)
    const fsApi = kind === 'unreadable' ? fsWith({ readFileSync: () => { throw failIO('EACCES') } }) : fs
    const g = createGoals({ wsDir: ws, fsApi })

    for (const result of [g.add({ title: '新目标' }), g.progress({ id: 'g1', note: '进展' }), g.close({ id: 'g1' })]) {
      assert.equal(result.ok, false, kind)
      assert.match(result.error, /不可读或已损坏/)
    }
    assert.equal(fs.readFileSync(file, 'utf8'), raw, kind + ' 不应被重建覆盖')
  }
})

test('临时文件部分写入或 rename 失败时保留旧账本并清理临时文件', () => {
  for (const kind of ['partial-write', 'rename']) {
    const ws = tmpWs()
    const g = createGoals({ wsDir: ws })
    const original = g.add({ title: '旧目标' })
    assert.equal(original.ok, true)
    const before = fs.readFileSync(g.file, 'utf8')
    const fsApi = fsWith(kind === 'partial-write'
      ? { writeFileSync: (file, content, encoding) => { fs.writeFileSync(file, content.slice(0, 8), encoding); throw failIO('ENOSPC') } }
      : { renameSync: () => { throw failIO('EACCES') } })
    const failing = createGoals({ wsDir: ws, fsApi })
    const result = failing.progress({ id: original.goal.id, note: '没写完的进展' })

    assert.equal(result.ok, false, kind)
    assert.match(result.error, /保存失败/)
    assert.equal(fs.readFileSync(g.file, 'utf8'), before, kind + ' 必须保留原账本')
    assert.deepEqual(fs.readdirSync(ws), ['goals.json'], kind + ' 不留半写临时文件')
  }
})
