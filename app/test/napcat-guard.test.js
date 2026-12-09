const test = require('node:test')
const assert = require('node:assert')
const guard = require('../src/main/im/napcat-guard')

test('decide：五种跳过 + 一种放行，全分支', () => {
  const base = { napcatCmd: 'C:/NapCat/NapCatWinBootMain.exe', napcatAutoStart: true, portReachable: false, state: { pid: 0 } }
  assert.equal(guard.decide({ wsUrl: 'ws://127.0.0.1:3001', ...base }), 'spawn', '全条件满足放行')
  assert.equal(guard.decide({ wsUrl: 'ws://127.0.0.1:3001', ...base, portReachable: true }), 'skip-port-open', '端口已通不碰')
  assert.equal(guard.decide({ wsUrl: 'ws://127.0.0.1:3001', ...base, napcatCmd: '' }), 'skip-no-cmd', '没配路径不拉')
  assert.equal(guard.decide({ wsUrl: 'ws://127.0.0.1:3001', ...base, napcatAutoStart: false }), 'skip-autostart-off', '开关关不拉')
  assert.equal(guard.decide({ wsUrl: 'ws://127.0.0.1:3001', ...base, state: { pid: process.pid } }), 'skip-alive', '已活着不重复拉')
  // 0.45.72：pid 活着但端口长时间不通 = 僵尸（QQ 重登换进程），必须重拉，否则她永远够不着 QQ
  assert.equal(guard.decide({ wsUrl: 'ws://127.0.0.1:3001', ...base, state: { pid: process.pid, at: Date.now() - 20 * 60 * 1000 } }), 'spawn-stale', '活着但不通超时 → 重拉')
  assert.equal(guard.decide({ wsUrl: 'ws://127.0.0.1:3001', ...base, state: { pid: process.pid, at: Date.now() - 60 * 1000 } }), 'skip-alive', '刚拉过再等等')
  assert.equal(guard.decide({ wsUrl: 'wss://remote.example.com:6700', ...base }), 'skip-not-local', '远程地址不由我们拉')
  assert.equal(guard.decide({ wsUrl: 'not-a-url', ...base }), 'skip-not-local', '坏地址不拉')
})

test('parseLocalWs：本机地址解析，远程拒绝', () => {
  assert.deepEqual(guard.parseLocalWs('ws://127.0.0.1:3001'), { host: '127.0.0.1', port: 3001 })
  assert.deepEqual(guard.parseLocalWs('ws://localhost'), { host: 'localhost', port: 80 }, '无端口走默认')
  assert.equal(guard.parseLocalWs('wss://1.2.3.4:6700'), null, 'wss 远程不守护')
  assert.equal(guard.parseLocalWs('http://127.0.0.1:3001'), null, '非 ws 协议不要')
})

test('pidAlive：活进程真、死进程假、0 假', () => {
  assert.equal(guard.pidAlive(process.pid), true)
  assert.equal(guard.pidAlive(0), false)
  assert.equal(guard.pidAlive(999999999), false)
})

test('create：status 面板字段齐', () => {
  const g = guard.create({ getCfg: () => ({ wsUrl: 'ws://127.0.0.1:3001', napcatCmd: 'X.exe', napcatAutoStart: true }), log: () => { } })
  const st = g.status()
  assert.equal(st.cmd, 'X.exe')
  assert.equal(st.autoStart, true)
  assert.equal(st.pidAlive, false)
})

test('0.54.4 stale 重拉封顶：连续 3 次后 stale-capped，冷却期内 skip-cooldown，到期重开', () => {
  const base = { napcatCmd: 'X.exe', napcatAutoStart: true, portReachable: false, wsUrl: 'ws://127.0.0.1:3001' }
  const alive = () => ({ pid: process.pid, at: Date.now() - 20 * 60 * 1000 })
  assert.equal(guard.decide({ ...base, state: { ...alive(), staleRetries: 0 } }), 'spawn-stale', '第 1 次重拉放行')
  assert.equal(guard.decide({ ...base, state: { ...alive(), staleRetries: 2 } }), 'spawn-stale', '第 3 次仍放行')
  assert.equal(guard.decide({ ...base, state: { ...alive(), staleRetries: 3 } }), 'stale-capped', '连续 3 次后封顶（别再铺 QQ 窗口）')
  assert.equal(guard.decide({ ...base, state: { ...alive(), staleRetries: 0, cooldownUntil: Date.now() + 3600e3 } }), 'skip-cooldown', '冷却期内一律不拉')
  assert.equal(guard.decide({ ...base, state: { ...alive(), staleRetries: 0, cooldownUntil: Date.now() - 1 } }), 'spawn-stale', '冷却到期重开一轮')
  assert.equal(guard.decide({ ...base, state: { pid: 0, staleRetries: 5, cooldownUntil: 0 } }), 'spawn', '进程死了走全新拉起，不受旧计数连坐')
})

test('0.97.6 弹窗修复：控制台标题从 napcatCmd 目录派生', () => {
  const path = require('node:path')
  const dir = 'C:' + path.sep + 'nap' + path.sep + 'NapCat.Shell'
  const titles = guard.consoleTitlesOf(path.join(dir, 'NapCatWinBootMain.exe'))
  assert.deepEqual(titles, [
    path.join(dir, 'QQ.exe'),
    path.join(dir, 'NapCatWinBootMain.exe')
  ])
  assert.deepEqual(guard.consoleTitlesOf(''), [], '空 cmd 不派生')
})

test('0.97.6 弹窗修复：隐藏脚本按包含匹配并 SW_HIDE(0)', () => {
  const ps = guard.buildConsoleHidePs(['C:' + String.fromCharCode(92) + 'a' + String.fromCharCode(92) + 'QQ.exe',
    'C:' + String.fromCharCode(92) + 'a' + String.fromCharCode(92) + 'NapCatWinBootMain.exe'])
  assert.ok(ps.includes('Add-Type -TypeDefinition'), '要编译 user32 垫片')
  assert.ok(ps.includes('EnumWindows'), '枚举全窗口（同标题可能多个实例）')
  assert.ok(ps.includes('ShowWindow($h,0)'), 'SW_HIDE=0')
  assert.ok(ps.includes('-clike ("*" + $p + "*")'), '包含匹配：11-23 实锤标题可能带前缀（选择 …QQ.exe），精确等值会漏')
})

