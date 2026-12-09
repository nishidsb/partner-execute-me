/**
 * 0.53.2 记忆小抄（抄 AIRI 索引式记忆两点，MIT 决策见 AIRI-COMPARE §8）：
 * ① uuidv7 时间有序主键——seq 整数换掉（UI 兼容保留 seq），归档/排序/跨账本合并免排序
 * ② 索引式并池 prompt——一行稳定前缀（[日期][类别] 前 40 字）按 id 时序追加式排列，
 *    KV 缓存友好；细节按需走 recall_memory（衰减三级呈现留在工具出口）
 */
const test = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const mem = require('../src/main/companion/memory')
const character = require('../src/main/companion/character')

/** 独立沙箱：把 character.base 指到临时目录（memory.js 动态查 character.base()，可注入） */
function sandbox () {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ryza-memuuid-'))
  const orig = character.base
  character.base = () => dir
  return { dir, restore: () => { character.base = orig } }
}

const CHAR = 'test-char'

/* ---------------- ① uuidv7 主键 ---------------- */

test('0.53.2 uuidv7：格式合法、字典序=时间序、确定性可迁移', () => {
  const a = mem.uuidv7(1700000000000, 1)
  const b = mem.uuidv7(1700000000001, 1)
  const c = mem.uuidv7(1700000000000, 2)
  // 8-4-4-4-12；48bit 时间戳占前两组，版本 7 在第三组首位，变体 8/9/a/b 在第四组首位
  assert.match(a, /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-8[0-9a-f]{3}-[0-9a-f]{12}$/)
  assert.ok(a < b, '晚 1ms 的 id 字典序必须更大（时间有序）')
  assert.ok(a !== c, '同毫秒不同 counter 必须不同')
  assert.equal(mem.uuidv7(1700000000000, 1), a, '同参确定性（旧条目迁移幂等）')
  // 时间跨度排序：100 个随机时间点，按 id 排 == 按 ms 排
  const pts = Array.from({ length: 100 }, (_, i) => ({ ms: 1600000000000 + i * 86400000 + (i * 7919) % 1000, i }))
  const sorted = pts.slice().sort((x, y) => (mem.uuidv7(x.ms, x.i) < mem.uuidv7(y.ms, y.i) ? -1 : 1))
  assert.deepStrictEqual(sorted.map((p) => p.ms), pts.map((p) => p.ms).sort((x, y) => x - y), '全序一致')
})

test('0.53.2 addEvent：新事件带 uuidv7 id 且 seq 照常递增（设置页 memoryDel 兼容）', () => {
  const { restore } = sandbox()
  try {
    const e1 = mem.addEvent(CHAR, { cat: 'preference', text: '用户喜欢草莓牛奶', importance: 2 })
    const e2 = mem.addEvent(CHAR, { cat: 'promise', text: '约好周六去钓鱼', importance: 3 })
    assert.match(e1.id, /^[0-9a-f]{8}-[0-9a-f]{4}-7/)
    assert.ok(e1.id < e2.id, '后入账的 id 更大')
    assert.ok(e2.seq > e1.seq >= 1, 'seq 照常递增')
    // 落盘结构：id + seq 并存
    const doc = mem.get(CHAR)
    assert.ok(doc.events.every((e) => e.id && e.seq >= 1))
  } finally { restore() }
})

test('0.53.2 旧账本迁移：无 id 的历史条目按 at 补发 uuidv7，补后 id 序 == at 序', () => {
  const { restore, dir } = sandbox()
  try {
    // 手写一份「旧时代」账本：只有 seq 整数，没有 id
    const f = path.join(dir, CHAR, 'memory.json')
    fs.mkdirSync(path.dirname(f), { recursive: true })
    const t1 = Date.now() - 86400000 * 3
    const t2 = Date.now() - 86400000
    fs.writeFileSync(f, JSON.stringify({
      seq: 2,
      events: [
        { seq: 1, cat: 'fact', text: '旧记忆一', importance: 2, at: t1, date: '11-07', source: 'local' },
        { seq: 2, cat: 'promise', text: '旧约定二', importance: 3, at: t2, date: '11-09', source: 'local' }
      ]
    }))
    const added = mem.addEvent(CHAR, { text: '迁移后新记忆', importance: 2 })
    const doc = mem.get(CHAR)
    assert.ok(doc.events.every((e) => e.id), '写盘时机全部补上 id')
    const byId = doc.events.slice().sort(mem.byId).map((e) => e.text)
    const byAt = doc.events.slice().sort((a, b) => a.at - b.at).map((e) => e.text)
    assert.deepStrictEqual(byId, byAt, '补发保序：id 排序 == at 排序')
    assert.ok(byId[2] === added.text, '新事件排最后')
  } finally { restore() }
})

test('companion memory ledger refuses to replace an unreadable or malformed file', () => {
  const { restore, dir } = sandbox()
  try {
    const f = path.join(dir, CHAR, 'memory.json')
    fs.mkdirSync(path.dirname(f), { recursive: true })
    const corrupt = '{"events":['
    fs.writeFileSync(f, corrupt)

    assert.equal(mem.get(CHAR).readError, 'memory-json-invalid')
    assert.equal(mem.addEvent(CHAR, { text: 'must not replace history' }), null)
    assert.equal(mem.observeUser(CHAR, '以后不用提前说，可以直接夸我'), null)
    assert.equal(mem.removeEvent(CHAR, 1), 0)
    assert.equal(mem.reinforce(CHAR, 1, 0.2), false)
    assert.equal(mem.decaySweep(CHAR), 0)
    assert.equal(fs.readFileSync(f, 'utf8'), corrupt)
    assert.deepStrictEqual(fs.readdirSync(path.dirname(f)), ['memory.json'])
  } finally { restore() }
})

test('companion memory atomic-write failure preserves the previous ledger and allows retry', () => {
  const { restore, dir } = sandbox()
  const originalWrite = fs.writeFileSync
  try {
    mem.addEvent(CHAR, { text: 'existing durable fact', importance: 2 })
    const f = path.join(dir, CHAR, 'memory.json')
    const existing = JSON.parse(fs.readFileSync(f, 'utf8'))
    existing.events[0].at = Date.now() - 90 * 86400000
    existing.events[0].strength = 0.9
    originalWrite(f, JSON.stringify(existing, null, 1))
    const before = fs.readFileSync(f, 'utf8')

    fs.writeFileSync = function (target, ...args) {
      if (typeof target === 'string' && target.endsWith('.tmp') && target.includes('memory.json.')) {
        const error = new Error('injected disk write failure')
        error.code = 'EIO'
        throw error
      }
      return originalWrite.call(this, target, ...args)
    }

    assert.equal(mem.addEvent(CHAR, { text: 'not saved' }), null)
    assert.equal(mem.removeEvent(CHAR, 1), 0)
    assert.equal(mem.observeUser(CHAR, '以后不用提前说，可以直接夸我'), null)
    assert.equal(mem.reinforce(CHAR, 1, 0.2), false)
    assert.equal(mem.decaySweep(CHAR), 0)
    assert.equal(fs.readFileSync(f, 'utf8'), before)
    assert.deepStrictEqual(fs.readdirSync(path.dirname(f)), ['memory.json'])

    fs.writeFileSync = originalWrite
    const retried = mem.addEvent(CHAR, { text: 'retry persisted', importance: 2 })
    assert.ok(retried)
    assert.deepStrictEqual(mem.get(CHAR).events.map(event => event.text), ['existing durable fact', 'retry persisted'])
  } finally {
    fs.writeFileSync = originalWrite
    restore()
  }
})

test('companion memory rolls the previous ledger back when post-replace readback fails', () => {
  const { restore, dir } = sandbox()
  const originalRead = fs.readFileSync
  const originalRename = fs.renameSync
  try {
    mem.addEvent(CHAR, { text: 'readback recovery fact', importance: 2 })
    const f = path.join(dir, CHAR, 'memory.json')
    const before = fs.readFileSync(f, 'utf8')
    let replaced = false
    fs.renameSync = function (from, to) {
      const result = originalRename.call(this, from, to)
      if (to === f && String(from).endsWith('.tmp')) replaced = true
      return result
    }
    fs.readFileSync = function (target, ...args) {
      if (target === f && replaced) return 'unverified readback'
      return originalRead.call(this, target, ...args)
    }

    assert.equal(mem.addEvent(CHAR, { text: 'must rollback after readback mismatch' }), null)
    fs.readFileSync = originalRead
    fs.renameSync = originalRename
    assert.equal(fs.readFileSync(f, 'utf8'), before)
    assert.deepStrictEqual(fs.readdirSync(path.dirname(f)), ['memory.json'])
  } finally {
    fs.readFileSync = originalRead
    fs.renameSync = originalRename
    restore()
  }
})

test('memory tools distinguish rejected writes, duplicate reinforcement and confirmed deletion', () => {
  const { restore, dir } = sandbox()
  const originalWrite = fs.writeFileSync
  try {
    mem.addEvent(CHAR, { text: 'one durable tool fact' })
    const f = path.join(dir, CHAR, 'memory.json'), before = fs.readFileSync(f, 'utf8')
    fs.writeFileSync = function (target, ...args) {
      if (typeof target === 'string' && target.startsWith(f + '.') && target.endsWith('.tmp')) throw Object.assign(new Error('disk fault'), { code: 'EIO' })
      return originalWrite.call(this, target, ...args)
    }
    assert.match(mem.execTool(CHAR, 'remember', { text: 'new tool fact' }), /^记忆保存未确认/)
    assert.match(mem.execTool(CHAR, 'remember', { text: 'one durable tool fact' }), /^记忆保存未确认/)
    assert.match(mem.execTool(CHAR, 'forget', { text: 'durable tool' }), /^记忆删除未确认/)
    assert.equal(fs.readFileSync(f, 'utf8'), before)
    fs.writeFileSync = originalWrite
    assert.match(mem.execTool(CHAR, 'remember', { text: 'one durable tool fact' }), /^这条记忆已存在并已确认强化/)
    assert.equal(mem.get(CHAR).events.length, 1)
    assert.match(mem.execTool(CHAR, 'forget', { text: 'durable tool' }), /^已删除记忆/)
    assert.equal(mem.get(CHAR).events[0].status, 'revoked')
    assert.match(mem.execTool(CHAR, 'forget', { text: 'durable tool' }), /^没有找到/)
  } finally { fs.writeFileSync = originalWrite; restore() }
})

test('a failed recognized correction cannot fall through into ordinary fact extraction', () => {
  const { restore, dir } = sandbox()
  const originalWrite = fs.writeFileSync
  try {
    mem.addEvent(CHAR, { text: '夸我之前先说一声', cat: 'promise', importance: 5 })
    const f = path.join(dir, CHAR, 'memory.json'), before = fs.readFileSync(f, 'utf8')
    let fault = true
    fs.writeFileSync = function (target, ...args) {
      if (fault && typeof target === 'string' && target.startsWith(f + '.') && target.endsWith('.tmp')) {
        fault = false
        throw Object.assign(new Error('one-shot disk fault'), { code: 'EIO' })
      }
      return originalWrite.call(this, target, ...args)
    }
    const input = '记住，以后夸我的时候不用提前说，可以直接夸我'
    mem.extractFacts(CHAR, input)
    assert.equal(fs.readFileSync(f, 'utf8'), before, 'no second plain-fact write after the correction fails')
    fs.writeFileSync = originalWrite
    mem.extractFacts(CHAR, input)
    const rows = mem.get(CHAR).events
    assert.equal(rows.length, 2)
    assert.equal(rows[0].status, 'superseded')
    assert.equal(rows[1].revision.key, 'rule:praise-notice')
  } finally { fs.writeFileSync = originalWrite; restore() }
})

test('production watchRemember only records confirmed saved or reinforced memory', () => {
  const { restore, dir } = sandbox()
  const originalWrite = fs.writeFileSync
  try {
    const vm = require('node:vm')
    const src = fs.readFileSync(path.join(__dirname, '../src/main/companion/index.js'), 'utf8')
    const start = src.indexOf('function watchRemember ('), end = src.indexOf('\n}', start) + 2
    assert.ok(start >= 0 && end > start)
    const logs = [], ctx = vm.createContext({ memory: mem, character: { get: () => ({ id: CHAR }) }, watchSt: { goal: 'study' }, log: text => logs.push(text) })
    vm.runInContext(src.slice(start, end) + '\nglobalThis.run = watchRemember', ctx)
    const f = path.join(dir, CHAR, 'memory.json')
    fs.writeFileSync = function (target, ...args) {
      if (typeof target === 'string' && target.startsWith(f + '.') && target.endsWith('.tmp')) throw Object.assign(new Error('disk fault'), { code: 'EIO' })
      return originalWrite.call(this, target, ...args)
    }
    assert.equal(ctx.run('completed study session', 3), false)
    assert.equal(logs.some(line => line.includes('记忆写入（')), false)
    fs.writeFileSync = originalWrite
    assert.equal(ctx.run('completed study session', 3), true)
    assert.equal(ctx.run('completed study session', 3), true)
    assert.equal(mem.get(CHAR).events.length, 1)
    assert.equal(mem.get(CHAR).events[0].hits, 1)
  } finally { fs.writeFileSync = originalWrite; restore() }
})

/* ---------------- ② 索引式并池 prompt ---------------- */

test('0.53.2 summaryText 索引式：一行一条 [日期][类别] 稳定前缀，追加式逐轮稳定', () => {
  const { restore } = sandbox()
  try {
    mem.addEvent(CHAR, { cat: 'preference', text: '用户喜欢草莓牛奶', importance: 3 })
    mem.addEvent(CHAR, { cat: 'promise', text: '约好周六去钓鱼', importance: 3 })
    // 把草莓牛奶那条改成「昨天入账的」（测时间序排列，不依赖 sleep）
    const f = path.join(character.base(), CHAR, 'memory.json')
    const doc = JSON.parse(fs.readFileSync(f, 'utf8'))
    const milk = doc.events.find((e) => e.text.includes('草莓牛奶'))
    const old = Date.now() - 86400000
    milk.at = old
    milk.id = mem.uuidv7(old, 1)
    milk.date = '11-09'
    fs.writeFileSync(f, JSON.stringify(doc))

    const s1 = mem.summaryText(CHAR, '')
    assert.ok(s1.includes('recall_memory'), '索引引导语：细节按需取')
    assert.ok(s1.includes('[11-09]['), '日期标签在')
    assert.ok(/\[约定\]|\[偏好\]/.test(s1), '类别标签在')
    // 行序 = id 时序（草莓牛奶在前）
    const iMilk = s1.indexOf('草莓牛奶')
    const iFish = s1.indexOf('去钓鱼')
    assert.ok(iMilk > -1 && iFish > -1 && iMilk < iFish, '按 id 时间序排列')
    // 稳定性：再取一次，索引行内容逐字相同（强化只改强度不改行）
    const s2 = mem.summaryText(CHAR, '')
    assert.equal(s1, s2, '追加式稳定（KV 缓存友好）')
  } finally { restore() }
})

test('0.53.2 summaryText 带 query：相关条目入选；无相关时旧路径不炸', () => {
  const { restore } = sandbox()
  try {
    mem.addEvent(CHAR, { cat: 'fact', text: '用户在学 Rust', keywords: ['rust', '编程'], importance: 3 })
    mem.addEvent(CHAR, { cat: 'fact', text: '用户养了只猫叫布丁', keywords: ['猫', '布丁'], importance: 3 })
    const s = mem.summaryText(CHAR, 'rust 学习进度')
    assert.ok(s.includes('Rust'), '相关记忆入选')
    const empty = mem.summaryText(CHAR, '完全无关的量子薛定谔')
    assert.ok(typeof empty === 'string', '不炸即可（可能空或弱相关）')
  } finally { restore() }
})
