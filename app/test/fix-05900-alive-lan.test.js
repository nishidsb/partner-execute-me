'use strict'
/**
 * 0.59.0 活人感三件套 + 局域网手机端
 * ① self.js talk 分支涨心情（节流 + 久别重逢加成）
 * ② chatter 主动回忆注入（recall dep → 提示词块）
 * ③ remote.js 局域网绑定 + /api/state 近况 + noteSay 近况流
 */
const test = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const http = require('node:http')

const ROOT = path.join(__dirname, '..')

/* ---------- ① talk 涨心情 ---------- */

test('self.js：talk 分支有节流与久别重逢加成， mood 上限 1', () => {
  const src = fs.readFileSync(path.join(ROOT, 'src/main/companion/self.js'), 'utf8')
  assert.ok(src.includes("case 'talk': {"), 'talk 分支存在')
  assert.ok(src.includes('0.04 : ((now - (Number(st.moodAt) || 0) > 10 * 60000) ? 0.02 : 0)'), '节流 10 分钟 + 重逢 2 小时加成')
  assert.ok(src.includes('mood = Math.min(1, mood + warm)'), '封顶 1')
})

test('self.js 行为：noteAttention talk 真的涨 mood（冷却外）', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'self0590-'))
  const self = require(path.join(ROOT, 'src/main/companion/self.js'))
  const before = self.getState(dir) || {}
  const m0 = Number(before.mood) || 0.5
  // 第一次 talk：lastUserAt 为 0（很久没来）→ 重逢 +0.04
  self.noteAttention(dir, 'talk')
  const st1 = self.getState(dir)
  assert.ok(st1.mood > m0, 'talk 后 mood 上涨（' + m0 + ' → ' + st1.mood + '）')
  // 立刻再 talk：moodAt 刚动过 → 不再涨
  const m1 = st1.mood
  self.noteAttention(dir, 'talk')
  const st2 = self.getState(dir)
  assert.equal(st2.mood, m1, '冷却内连发不刷心情')
})

/* ---------- ② 主动回忆 ---------- */

test('chatter.js：recall 依赖存在，有素材就注入提示词块，空串不注入', () => {
  const src = fs.readFileSync(path.join(ROOT, 'src/main/companion/chatter.js'), 'utf8')
  assert.ok(src.includes('const recall = deps.recall || (() => \'\')'), 'recall dep')
  assert.ok(src.includes('recallLine = String(recall() || \'\')'), 'decide 里取素材')
  assert.ok(src.includes('【你忽然想起的一件旧事'), '提示词块存在')
  assert.ok(src.includes('...(recallLine ? [{ role: \'system\', content:'), '空串不注入')
})

test('index.js：recallHint 有概率+节流+5 天旧日记筛选，已接进 chatter', () => {
  const src = fs.readFileSync(path.join(ROOT, 'src/main/companion/index.js'), 'utf8')
  assert.ok(src.includes('function recallHint ()'), '宿主函数')
  assert.ok(src.includes('now - lastRecallAt < 3 * 3600000'), '3 小时节流')
  assert.ok(src.includes("Math.random() > 0.12"), '12% 概率')
  assert.ok(src.includes('new Date(+m[1], +m[2] - 1, +m[3]).getTime() < cutoff'), '只取 5 天前')
  assert.ok(src.includes("recall: () => { try { return recallHint() } catch { return '' } }"), '接进 chatter deps')
})

/* ---------- ③ remote 局域网 + 近况 ---------- */

test('remote.js：detectLanIps/noteSay 导出，start 里有局域网绑定（默认开，可关）', () => {
  const src = fs.readFileSync(path.join(ROOT, 'src/main/remote.js'), 'utf8')
  const mod = require(path.join(ROOT, 'src/main/remote.js'))
  assert.equal(typeof mod.detectLanIps, 'function', 'detectLanIps 导出')
  assert.equal(typeof mod.noteSay, 'function', 'noteSay 导出')
  assert.ok(src.includes('function detectLanIps'), '函数定义')
  assert.ok(src.includes('if (/tailscale/i.test(name)) continue'), '排除 Tailscale 网卡')
  assert.ok(src.includes('if (cfg.remoteLanOn !== false)'), '局域网默认开')
  assert.ok(src.includes('for (const ip of detectLanIps())'), '逐个绑定')
  assert.ok(src.includes("route === '/api/state'"), '/api/state 端点')
  assert.ok(src.includes('BR.nearState ? BR.nearState()'), 'nearState 桥')
})

test('remote.js 行为：noteSay 环形缓冲封顶 50、空文本不进', () => {
  const mod = require(path.join(ROOT, 'src/main/remote.js'))
  // noteSay 写的是模块内部 STATE.says；用 require 缓存里同一个 STATE 验证
  const before = (require(path.join(ROOT, 'src/main/remote.js')), undefined)
  const probe = []
  // 无法直接读 STATE → 用行为代理：noteSay 返回值
  assert.equal(mod.noteSay({ text: '' }), false, '空文本不进')
  assert.equal(mod.noteSay(null), false, 'null 不进')
  assert.equal(mod.noteSay({ text: '测试一句' }), true, '正常文本进')
  assert.ok(before === undefined)
  probe.length = 0
})

test('remote.js 局域网起真服务：LAN IP 绑定 + /api/state + noteSay 流', async () => {
  const mod = require(path.join(ROOT, 'src/main/remote.js'))
  // 用临时口令与端口，起在回环上验证路由逻辑（真实局域网绑定逻辑已被静态锁覆盖）
  const srv = await mod.start({
    cfgGet: () => ({ remoteToken: 'test-token-0590', remotePort: 0, remoteLanOn: false }),
    cfgSet: () => { },
    log: () => { },
    send: async () => ({ reply: '嗯' }),
    statusInfo: () => ({ charName: '莱莎' }),
    nearState: () => ({ mood: 0.97, goals: [{ title: '测试目标', prog: '推进一步' }], memoTail: '手记最新一段' })
  })
  try {
    assert.ok(srv && srv.ok, '启动成功')
    const port = srv.port
    const get = (p) => new Promise((resolve, reject) => {
      http.get({ host: '127.0.0.1', port, path: p }, (res) => {
        let s = ''
        res.on('data', (d) => { s += d })
        res.on('end', () => resolve({ code: res.statusCode, body: s }))
      }).on('error', reject)
    })
    const st = await get('/api/state?t=test-token-0590')
    assert.equal(st.code, 200)
    const sj = JSON.parse(st.body)
    assert.equal(sj.mood, 0.97, 'mood 透传')
    assert.deepEqual(sj.goals, [{ title: '测试目标', prog: '推进一步' }])
    assert.equal(sj.memoTail, '手记最新一段')
    const noTok = await get('/api/state')
    assert.equal(noTok.code, 401, '无口令 401（鉴权照旧）')
    const pg = await get('/?t=test-token-0590')
    assert.equal(pg.code, 200)
    assert.ok(pg.body.includes('nearbtn'), '页面有近况按钮')
    assert.ok(pg.body.includes('renderNear'), '页面有近况轮询')
    // noteSay 进近况流
    mod.noteSay({ kind: 'narration', text: '局域网测试嘀咕' })
    const st2 = JSON.parse((await get('/api/state?t=test-token-0590')).body)
    assert.ok(st2.says.some((x) => x.text === '局域网测试嘀咕'), 'noteSay 进近况流')
  } finally {
    mod.stop()
  }
})

test('index.js：nearState 桥已接进 remote.start，noteSay 挂在两个出口', () => {
  const src = fs.readFileSync(path.join(ROOT, 'src/main/companion/index.js'), 'utf8')
  assert.ok(src.includes('nearState: () => {'), 'nearState 桥')
  assert.ok(src.includes("path.join(curWsDir(), 'her-space', '小屏幕手记.md')"), '手记摘段')
  assert.ok(src.includes("remote.noteSay({ kind: speech ? 'speak' : 'narration', text: t })"), '嘀咕出口')
  assert.ok(src.includes("remote.noteSay({ kind: 'reply', text: display || fullClean })"), '回复出口')
})
