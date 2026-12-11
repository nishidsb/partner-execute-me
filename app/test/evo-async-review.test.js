'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const vm = require('node:vm')
const self = require('../src/main/companion/self')

function workspace (t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ryza-evo-async-'))
  self.ensure(dir)
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

function deferred () {
  let resolve
  const promise = new Promise(r => { resolve = r })
  return { promise, resolve }
}

const today = '2026-11-28'
const history = [
  { role: 'assistant', content: '修正前较长的一句话。', ts: Date.parse('2026-11-19T12:00:00+08:00') },
  { role: 'assistant', content: '短句。', ts: Date.parse('2026-11-27T12:00:00+08:00') }
]
const put = (dir, aspect = '说话风格', proposed = '多用短句') => self.applyPersona(dir, { aspect, current: '句子较长', proposed }, '2026-11-20')

test('asynchronous proposal verdicts await changed/unchanged while unclear and provider failure stay unreviewed', async t => {
  const dir = workspace(t)
  put(dir, '说话风格', '多用短句')
  put(dir, '日常习惯', '偶尔用颜文字收尾')
  put(dir, '称呼方式', '叫主人全名')
  put(dir, '表达方式', '说得短一点')
  const result = await self.checkProposals(dir, { today, history, judge: async prompt => {
    await Promise.resolve()
    if (prompt.includes('多用短句')) return 'changed'
    if (prompt.includes('偶尔用颜文字收尾')) return 'unchanged'
    if (prompt.includes('说得短一点')) throw Error('controlled-provider-failure')
    return 'unclear'
  } })
  assert.equal(result.handled, 2)
  const rows = self.getPersona(dir)
  assert.equal(rows.find(p => p.aspect === '说话风格').reviewedAt, today)
  assert.equal(rows.find(p => p.aspect === '说话风格').active, true)
  assert.equal(rows.find(p => p.aspect === '日常习惯').active, false)
  assert.equal(rows.find(p => p.aspect === '称呼方式').reviewedAt, undefined)
  assert.equal(rows.find(p => p.aspect === '表达方式').reviewedAt, undefined)
  const growth = fs.readFileSync(path.join(dir, 'self/growth.md'), 'utf8')
  assert.match(growth, /提案转正：多用短句/)
  assert.match(growth, /提案退位：偶尔用颜文字收尾/)
})

for (const mode of ['replace', 'revoke']) test('late verdict never overwrites a proposal ' + mode + ' or unrelated latest data', async t => {
  const dir = workspace(t)
  put(dir)
  const entered = deferred(), verdict = deferred()
  const pending = self.checkProposals(dir, { today, history, judge: async () => { entered.resolve(); return verdict.promise } })
  await entered.promise
  if (mode === 'replace') put(dir, '说话风格', '保留必要的细节')
  else self.savePersona(dir, self.getPersona(dir).map(p => ({ ...p, active: false })))
  put(dir, '倾听方式', '先听完再接话')
  verdict.resolve('unchanged')
  const result = await pending
  assert.equal(result.handled, 0)
  const rows = self.getPersona(dir)
  assert.equal(rows.find(p => p.aspect === '倾听方式').active, true)
  assert.equal(rows.find(p => p.aspect === '倾听方式').reviewedAt, undefined)
  if (mode === 'replace') assert.equal(rows.find(p => p.proposed === '保留必要的细节').active, true)
  else assert.equal(rows.find(p => p.aspect === '说话风格').active, false)
  assert.equal(fs.existsSync(path.join(dir, 'self/growth.md')), false)
})

test('proposal review remains in the original workspace and merges unrelated writes after await', async t => {
  const roleA = workspace(t), roleB = workspace(t)
  put(roleA)
  put(roleB, '表达坦诚', '先直说自己的不确定')
  const beforeB = fs.readFileSync(path.join(roleB, 'self/persona.json'), 'utf8')
  const entered = deferred(), verdict = deferred()
  const pending = self.checkProposals(roleA, { today, history, judge: async () => { entered.resolve(); return verdict.promise } })
  await entered.promise
  put(roleA, '倾听方式', '先听完再询问是否需要建议')
  verdict.resolve('changed')
  assert.equal((await pending).handled, 1)
  const rows = self.getPersona(roleA)
  assert.equal(rows.find(p => p.aspect === '倾听方式').active, true)
  assert.equal(rows.find(p => p.aspect === '说话风格').reviewedAt, today)
  assert.equal(fs.readFileSync(path.join(roleB, 'self/persona.json'), 'utf8'), beforeB)
})

test('overlapping review triggers in one workspace share one in-flight judge', async t => {
  const dir = workspace(t)
  put(dir)
  const entered = deferred(), verdict = deferred()
  let calls = 0
  const options = { today, history, judge: async () => { calls++; entered.resolve(); return verdict.promise } }
  const first = self.checkProposals(dir, options)
  await entered.promise
  const second = self.checkProposals(dir, options)
  verdict.resolve('changed')
  const results = await Promise.all([first, second])
  assert.equal(calls, 1)
  assert.ok(results.every(r => r.handled === 1))
  const growth = fs.readFileSync(path.join(dir, 'self/growth.md'), 'utf8')
  assert.equal(growth.split('\n').filter(Boolean).length, 1)
})

test('failed growth append stays pending and recovers after a fresh module load without asking the judge again', async t => {
  const dir = workspace(t)
  put(dir)
  const growthPath = path.join(dir, 'self/growth.md')
  const append = fs.appendFileSync
  let judges = 0
  fs.appendFileSync = function (file, ...args) {
    if (path.resolve(String(file)) === path.resolve(growthPath)) throw Object.assign(new Error('injected-growth-failure'), { code: 'EIO' })
    return append.call(this, file, ...args)
  }
  try {
    const first = await self.checkProposals(dir, { today, history, judge: async () => { judges++; return 'changed' } })
    assert.equal(first.handled, 0)
    assert.equal(first.checked[0].skipped, 'growth-write')
  } finally { fs.appendFileSync = append }
  assert.equal(judges, 1)
  assert.equal(self.getPersona(dir)[0].reviewedAt, undefined)
  assert.equal(fs.existsSync(path.join(dir, 'self/proposal-review-pending.json')), true)

  const freshSelf = reloadSelf()
  const resumed = await freshSelf.checkProposals(dir, { today, history, judge: async () => { judges++; return 'changed' } })
  assert.equal(resumed.handled, 1)
  assert.equal(judges, 1)
  assert.equal(freshSelf.getPersona(dir)[0].reviewedAt, today)
  const lines = fs.readFileSync(growthPath, 'utf8').split('\n').filter(Boolean)
  assert.equal(lines.length, 1)
  assert.match(lines[0], /提案转正：多用短句/)
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'self/proposal-review-pending.json'), 'utf8')), [])
})

test('crash after growth append is idempotent when persona save retries on a fresh module load', async t => {
  const dir = workspace(t)
  put(dir)
  const personaPath = path.join(dir, 'self/persona.json')
  const rename = fs.renameSync
  fs.renameSync = function (from, to) {
    if (path.resolve(String(to)) === path.resolve(personaPath)) throw Object.assign(new Error('injected-persona-failure'), { code: 'EIO' })
    return rename.call(this, from, to)
  }
  try {
    const first = await self.checkProposals(dir, { today, history, judge: async () => 'unchanged' })
    assert.equal(first.handled, 0)
    assert.equal(first.checked[0].skipped, 'persona-write')
  } finally { fs.renameSync = rename }
  assert.equal(self.getPersona(dir)[0].reviewedAt, undefined)
  assert.equal(fs.readFileSync(path.join(dir, 'self/growth.md'), 'utf8').split('\n').filter(Boolean).length, 1)

  const freshSelf = reloadSelf()
  const resumed = await freshSelf.checkProposals(dir, { today, history, judge: async () => assert.fail('pending verdict should resume without rejudging') })
  assert.equal(resumed.handled, 1)
  assert.equal(freshSelf.getPersona(dir)[0].reviewedAt, today)
  assert.equal(freshSelf.getPersona(dir)[0].active, false)
  const lines = fs.readFileSync(path.join(dir, 'self/growth.md'), 'utf8').split('\n').filter(Boolean)
  assert.equal(lines.length, 1)
  assert.match(lines[0], /提案退位：多用短句/)
})

function reloadSelf () {
  const file = require.resolve('../src/main/companion/self')
  delete require.cache[file]
  return require(file)
}

test('same-wording replacement has a new identity and cannot receive the older verdict', async t => {
  const dir = workspace(t)
  put(dir)
  const entered = deferred(), verdict = deferred()
  const pending = self.checkProposals(dir, { today, history, judge: async () => { entered.resolve(); return verdict.promise } })
  await entered.promise
  put(dir)
  verdict.resolve('unchanged')
  assert.equal((await pending).handled, 0)
  const rows = self.getPersona(dir)
  assert.notEqual(rows[0].proposalId, rows[1].proposalId)
  assert.equal(rows[1].active, true)
  assert.equal(rows[1].reviewedAt, undefined)
})

test('production at timestamps enter the judge prompt; missing comparison samples never manufacture a verdict', async t => {
  const dir = workspace(t)
  put(dir)
  const actualHistory = history.map(({ ts, ...row }) => ({ ...row, at: ts }))
  let prompt = ''
  const result = await self.checkProposals(dir, { today, history: actualHistory, judge: async text => { prompt = text; return 'changed' } })
  assert.equal(result.handled, 1)
  assert.match(prompt, /修正前较长的一句话/)
  assert.match(prompt, /短句。/)

  const empty = workspace(t)
  put(empty)
  let calls = 0
  const skipped = await self.checkProposals(empty, { today, history: [], judge: async () => { calls++; return 'changed' } })
  assert.equal(skipped.handled, 0)
  assert.equal(calls, 0)
  assert.equal(self.getPersona(empty)[0].reviewedAt, undefined)
})

test('the production evo host awaits the real review and keeps its captured role when the active role changes', async t => {
  const root = workspace(t), roleA = workspace(t), roleB = workspace(t)
  put(roleA)
  put(roleB, '坦诚表达', '先直说自己的不确定')
  const beforeB = fs.readFileSync(path.join(roleB, 'self/persona.json'), 'utf8')
  fs.mkdirSync(path.join(root, 'role-a'), { recursive: true })
  fs.writeFileSync(path.join(root, 'role-a/history.json'), JSON.stringify(history.map(({ ts, ...row }) => ({ ...row, at: ts }))))
  const entered = deferred(), verdict = deferred(), logs = []
  let activeRole = 'role-a', finished = false
  const source = fs.readFileSync(path.join(__dirname, '../src/main/companion/index.js'), 'utf8')
  const start = source.indexOf('async function runEvoCheck ()')
  const end = source.indexOf('function startEvoCheck ()', start)
  assert.ok(start >= 0 && end > start)
  const context = vm.createContext({
    fs, path,
    character: { get: () => ({ id: activeRole }), base: () => root },
    chatForWatch: async () => { entered.resolve(); return { content: await verdict.promise } },
    log: text => logs.push(text),
    require: name => {
      if (name === './self') return self
      if (name === './character') return { base: () => root }
      if (name === '../assistant') return { workspaceDirFor: id => id === 'role-a' ? roleA : roleB }
      throw Error('unexpected dependency ' + name)
    }
  })
  vm.runInContext(source.slice(start, end) + '\nglobalThis.run = runEvoCheck', context)
  const pending = context.run().then(() => { finished = true })
  await entered.promise
  await Promise.resolve()
  assert.equal(finished, false)
  activeRole = 'role-b'
  verdict.resolve('changed')
  await pending
  assert.equal(self.getPersona(roleA)[0].reviewedAt, self.dateStr())
  assert.equal(fs.readFileSync(path.join(roleB, 'self/persona.json'), 'utf8'), beforeB)
  assert.ok(logs.some(line => line.includes('效果检查')))
})
