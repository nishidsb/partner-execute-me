'use strict'
/* 0.60.0 出门省流模式：Tailscale 入口（=出门在外）自动降画质省流量。
   背景：带出门时走 Tailscale，1080p@10fps 的实时画面把链路吃满，整页卡死。
   修法：服务端按连接到达网卡判定（100.64/10 段 = Tailscale = 出门），
   页面注入 LEAN——画面降 360p@0.4fps、近况轮询降频、聊天不受影响；
   tailscale serve 反代场景用 X-Forwarded-For 兜底，客户端再兜 ts.net 域名。 */
const { test } = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const path = require('node:path')
const remote = require('../src/main/remote')

test('isLeanConn：Tailscale 网段直连=省流', () => {
  assert.strictEqual(remote.isLeanConn('100.101.2.3'), true, 'CGNAT 段 100.64/10')
  assert.strictEqual(remote.isLeanConn('100.64.0.1'), true)
  assert.strictEqual(remote.isLeanConn('100.127.255.9'), true)
})

test('isLeanConn：局域网/本机/非 CGNAT 的 100.x 不算省流', () => {
  assert.strictEqual(remote.isLeanConn('127.0.0.1'), false)
  assert.strictEqual(remote.isLeanConn('192.168.10.82'), false)
  assert.strictEqual(remote.isLeanConn('10.0.0.5'), false)
  assert.strictEqual(remote.isLeanConn('100.200.1.2'), false, '100.128 之外不是 CGNAT')
  assert.strictEqual(remote.isLeanConn(null), false)
  assert.strictEqual(remote.isLeanConn(undefined), false)
})

test('isLeanConn：tailscale serve 反代用 X-Forwarded-For 兜底', () => {
  assert.strictEqual(remote.isLeanConn('127.0.0.1', { 'x-forwarded-for': '100.65.222.7' }), true)
  assert.strictEqual(remote.isLeanConn('127.0.0.1', { 'x-forwarded-for': '192.168.1.5, 100.77.1.2' }), true)
  assert.strictEqual(remote.isLeanConn('127.0.0.1', { 'x-forwarded-for': '10.0.0.2' }), false)
  assert.strictEqual(remote.isLeanConn('127.0.0.1', {}), false)
})

test('pageHtml 按参数注入 LEAN 标记', () => {
  const off = remote.pageHtml(false)
  const on = remote.pageHtml(true)
  assert.ok(off.includes('var LEAN = false'), '局域网入口不省流')
  assert.ok(on.includes('var LEAN = true'), '出门入口注入省流')
  assert.ok(!on.includes('__LEAN__') && !on.includes('__TOKEN__'), '占位符全部替换干净')
})

test('省流页：画面降 360p 低帧率 + 近况降频 + 提示语', () => {
  const on = remote.pageHtml(true)
  assert.ok(on.includes('SFPS = 1'), '帧率降到 1')
  assert.ok(on.includes('frameMs = 2500'), '约 2.5 秒一帧')
  assert.ok(on.includes('SH = 360'), '分辨率降 360p')
  assert.ok(on.includes('LEAN ? 15000 : 5000'), '近况轮询省流降频')
  assert.ok(on.includes('出门省流模式'), '给他的提示语')
  assert.ok(on.includes('/(^|\\.)ts\\.net$/.test(location.hostname)'), 'ts.net 域名客户端兜底判定')
})

test('handle 把连接的实际到达地址传给省流判定（静态锁）', () => {
  const src = fs.readFileSync(path.join(__dirname, '../src/main/remote.js'), 'utf8')
  assert.ok(src.includes('isLeanConn(req.socket && req.socket.localAddress, req.headers)'),
    '按 socket.localAddress 判定，不能按客户端地址判定')
})
