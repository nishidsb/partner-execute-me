'use strict'
/**
 * H1.7-midnight-repeat-window regression.
 * recentVoices() windows are wall-clock durations, but self events are stored in
 * local-day files. Crossing 00:00 must not drop yesterday's still-in-window reply,
 * say or narration from the reply mirror or repetition gates.
 * Synthetic workspaces and fake clocks only; no model/network/TTS.
 */
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const APP = path.resolve(__dirname, '..')
const self = require('../src/main/companion/self')
const inner = require('../src/main/companion/inner')
const voicesim = require('../src/main/companion/voicesim')
const proactiveGate = require('../src/main/companion/proactiveGate')

const MIN = 60e3
const local = (y, m, d, h, mi, s = 0) => new Date(y, m - 1, d, h, mi, s).getTime()
const NOW = local(2026, 12, 21, 0, 5, 0) // just after local midnight
const Y23_20 = local(2026, 12, 20, 23, 20, 0) // 45m ago
const Y23_55 = local(2026, 12, 20, 23, 55, 0) // 10m ago, yesterday's file
const Y23_58 = local(2026, 12, 20, 23, 58, 0)
const T00_01 = local(2026, 12, 21, 0, 1, 0) // 4m ago, today's file
const T00_03 = local(2026, 12, 21, 0, 3, 0) // 2m ago
const T00_04 = local(2026, 12, 21, 0, 4, 0) // 1m ago
const T00_06 = local(2026, 12, 21, 0, 6, 0) // future versus NOW
const OLD = local(2026, 12, 19, 23, 50, 0) // ~24h15m ago

function workspace (t, tag) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ryza-h17-midnight-' + tag + '-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

function freezeNow (t, now = NOW) {
  const realNow = Date.now
  Date.now = () => now
  t.after(() => { Date.now = realNow })
}

function add (ws, at, kind, text) {
  assert.equal(self.appendEvent(ws, { at, kind, text }), true, 'fixture writes the existing self event ledger')
}

test('H1.7-midnight recentVoices: 00:05 仍读到昨天23:55和23:20，按真实30m/90m/24h窗口过滤，不读未来/别类/过期/别工作区', (t) => {
  freezeNow(t)
  const ws = workspace(t, 'a')
  const other = workspace(t, 'b')
  add(ws, OLD, 'reply', '前天晚上的旧话')
  add(ws, Y23_20, self.SAY, '昨晚十一点二十的自语')
  add(ws, Y23_55, 'reply', '昨晚十一点五十五的回复')
  add(ws, T00_01, 'observe', '只是观察，不是她说过的话')
  add(ws, T00_03, self.SAY, '零点零三分的自语')
  add(ws, T00_04, self.NARRATION, '零点零四分的嘀咕')
  add(ws, T00_06, 'reply', '还没发生的未来话')
  add(other, Y23_58, 'reply', '另一个工作区的回复')
  inner.setContext({ wsDir: ws, roleId: 'role-a' })

  assert.deepEqual(inner.recentVoices(4, 30 * MIN), ['昨晚十一点五十五的回复', '零点零三分的自语', '零点零四分的嘀咕'],
    '30m mirror crosses midnight, keeps only <= now and >= now-30m, and ignores observe/future/other workspace')
  assert.deepEqual(inner.recentVoices(8, voicesim.REPEAT_WINDOW_MS), ['昨晚十一点二十的自语', '昨晚十一点五十五的回复', '零点零三分的自语', '零点零四分的嘀咕'],
    '90m hard-repeat mirror keeps both sides of local midnight in chronological order')
  assert.deepEqual(inner.recentVoices(0, 24 * 60 * MIN), ['昨晚十一点二十的自语', '昨晚十一点五十五的回复', '零点零三分的自语', '零点零四分的嘀咕'],
    '24h verbatim window includes yesterday, excludes the 24h15m-old day-before-yesterday')
  assert.deepEqual(inner.recentVoices(2, 90 * MIN), ['零点零三分的自语', '零点零四分的嘀咕'], 'n keeps the newest entries after cross-day merge')
  assert.deepEqual(inner.recentVoices(3), ['昨晚十一点五十五的回复', '零点零三分的自语', '零点零四分的嘀咕'],
    'unbounded recent view falls back across the day boundary instead of resetting to empty at midnight')

  inner.setContext({ wsDir: other, roleId: 'role-b' })
  assert.deepEqual(inner.recentVoices(4, 30 * MIN), ['另一个工作区的回复'], 'role/workspace switch reads only its own day files')
  inner.setContext({ wsDir: '', roleId: '' })
  assert.deepEqual(inner.recentVoices(4, 30 * MIN), [], 'missing workspace stays empty')
})

test('H1.7-midnight recentVoices: 截断/坏行/缺文件保守，重启重载不靠内存缓存，24h窗口不扩大到窗口外', (t) => {
  freezeNow(t)
  const ws = workspace(t, 'durable')
  const long = '长'.repeat(220)
  add(ws, Y23_55, 'reply', long)
  add(ws, Y23_20, self.SAY, '较短的自语'.repeat(20))
  add(ws, OLD, 'reply', '窗口外的旧回复')
  const yesterdayFile = path.join(ws, 'self', 'events', self.dateStr(Y23_55) + '.jsonl')
  fs.appendFileSync(yesterdayFile, '{broken-json\n', 'utf8')
  inner.setContext({ wsDir: ws, roleId: 'role-a' })
  const got = inner.recentVoices(4, 24 * 60 * MIN)
  assert.equal(got.length, 2)
  assert.equal(got[0].length, 60, 'say/narration keep the existing 60-char slice')
  assert.equal(got[1].length, 160, 'reply keeps the existing 160-char slice')
  assert.ok(!got.includes('窗口外的旧回复'))

  const innerPath = require.resolve('../src/main/companion/inner')
  const saved = require.cache[innerPath]
  try {
    delete require.cache[innerPath]
    const reloaded = require('../src/main/companion/inner')
    reloaded.setContext({ wsDir: ws, roleId: 'role-a' })
    assert.deepEqual(reloaded.recentVoices(4, 30 * MIN).map(x => x.length), [160], 'fresh module after restart/rebuild still reads persisted yesterday/today events')
    const empty = workspace(t, 'empty')
    reloaded.setContext({ wsDir: empty, roleId: 'role-empty' })
    assert.deepEqual(reloaded.recentVoices(4, 90 * MIN), [])
  } finally {
    if (saved) require.cache[innerPath] = saved
    inner.setContext({ wsDir: ws, roleId: 'role-a' })
  }
})

test('H1.7-midnight consumers: proactiveGate real extraHistory catches yesterday paraphrase; real chatter tick swallows repeated yesterday line at 00:05 instead of speaking it', async (t) => {
  freezeNow(t)
  const ws = workspace(t, 'consumer')
  const yesterday = '窗边那阵风把浅色窗帘吹得轻轻鼓起，像有人隔着玻璃敲了一下桌面。'
  add(ws, Y23_55, 'reply', yesterday)
  inner.setContext({ wsDir: ws, roleId: 'role-a' })
  const gate = proactiveGate.createGate({ size: 12, extraHistory: () => inner.recentVoices(6, voicesim.REPEAT_WINDOW_MS) })
  const hit = gate.check(yesterday)
  assert.ok(hit && hit.repeat, 'proactive hard gate receives the persisted yesterday reply from real inner.recentVoices')

  const spoken = []
  const swallowed = []
  const logs = []
  let modelLine = yesterday
  const realSetTimeout = global.setTimeout
  let tickFn = null
  global.setTimeout = (fn) => { if (!tickFn) tickFn = fn; return { unref () {} } }
  let inst = null
  try {
    const { createChatter } = require('../src/main/companion/chatter')
    inst = createChatter({
      log: (m) => { logs.push(String(m)) },
      now: () => NOW,
      cfgGet: () => ({ apiBaseUrl: 'http://local.synthetic.invalid', apiModel: 'fixed-fixture', chatterVoiceOn: false }),
      state: () => ({ quiet: 0, lastTalkAt: NOW - 3 * 3600e3 }),
      isBusy: () => false,
      free: () => true,
      chat: async () => ({ content: modelLine }),
      presence: () => 'here',
      activity: () => '正在整理自己的笔记',
      displeasure: () => 0,
      recentVoices: (n, sinceMs) => inner.recentVoices(n, sinceMs).join('\n'),
      say: async (line) => { spoken.push(line); return { estimateSeconds: 1 } },
      note: () => {},
      studyActive: () => false,
      noteSwallowed: (line) => { swallowed.push(line) }
    })
    inst.start()
    assert.ok(tickFn, 'existing chatter tick scheduled')
    await tickFn()
  } finally {
    if (inst) inst.stop()
    global.setTimeout = realSetTimeout
  }
  assert.deepEqual(spoken, [], 'the same line said at 23:55 must not be spoken again at 00:05')
  assert.deepEqual(swallowed, [yesterday], 'real chatter hard gate records the actual suppressed repeat; logs=' + JSON.stringify(logs.slice(-8)))

  // A genuinely new line at the same moment still passes: no blanket midnight mute.
  const brandNew = '水壶烧开以后发出低低的鸣声，我先把火关小，等它慢慢安静下来。'
  modelLine = brandNew
  global.setTimeout = (fn) => { if (!tickFn) tickFn = fn; return { unref () {} } }
  tickFn = null
  try {
    inst.start()
    await tickFn()
  } finally {
    inst.stop()
    global.setTimeout = realSetTimeout
  }
  assert.deepEqual(spoken, [brandNew], 'new information is not suppressed by the cross-midnight fix')
  assert.equal(swallowed.length, 1)
})
