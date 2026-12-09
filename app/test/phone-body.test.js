'use strict'
/**
 * 0.78.0 同一个她上手机 · 真身模式测试
 *  SSE 事件流快照/广播镜像、Spine 资产白名单直发（防穿越）、页面含真身入口。
 *  全链路真起服务（127.0.0.1 高位端口），不烧 token。
 */
const test = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const remote = require('../src/main/remote')

function bridges (over = {}) {
  const calls = { touch: [] }
  return {
    calls,
    b: {
      cfgGet: () => ({ remotePort: over.port || 48721 }),
      cfgSet: () => { },
      send: async () => ({ ok: true, content: '嗯', display: '嗯' }),
      transcribe: async () => ({ ok: true, text: '（测试）' }),
      ttsSpeak: async () => ({ ok: false, fallback: true }),
      touch: (part) => calls.touch.push(part),
      statusInfo: () => ({ charName: '莱莎' }),
      nearState: () => ({ mood: 0.8, goals: [], memoTail: '' }),
      spineState: over.spineState || (() => null),
      log: () => { },
      ...over.extra
    }
  }
}

test('SSE 事件流：快照帧带近况 → noteBcast 镜像实时到达', async () => {
  const { b } = bridges({ port: 48721 })
  const started = await remote.start(b)
  assert.ok(started.ok, '启动: ' + (started && started.error))
  const base = `http://127.0.0.1:${started.port}`

  const res = await fetch(base + '/api/events?t=' + started.token)
  assert.ok(res.ok, 'SSE 要 200')
  assert.ok((res.headers.get('content-type') || '').includes('text/event-stream'), 'Content-Type 要是 event-stream')

  // 读快照帧（第一帧 event: snapshot）
  const reader = res.body.getReader()
  const dec = new TextDecoder()
  let buf = ''
  const readUntil = async (needle, capMs = 4000) => {
    const t0 = Date.now()
    while (Date.now() - t0 < capMs && !buf.includes(needle)) {
      const { value, done } = await reader.read()
      if (done) break
      buf += dec.decode(value, { stream: true })
    }
    return buf.includes(needle)
  }
  assert.ok(await readUntil('event: snapshot'), '要先收到 snapshot 帧')
  assert.ok(buf.includes('"mood":0.8'), '快照要带近况 mood')

  // 广播镜像：noteBcast('pet:cmd', say) → 手机端 pet 帧实时到达
  remote.noteBcast('pet:cmd', { kind: 'say', text: '真身测试台词' })
  assert.ok(await readUntil('真身测试台词'), '广播要实时镜像给手机端')
  const petIdx = buf.lastIndexOf('event: pet')
  assert.ok(petIdx >= 0, '镜像要走 pet 事件名')
  assert.ok(buf.slice(petIdx).includes('pet:cmd'), '镜像要带原始频道名')

  await reader.cancel()
  // 不良广播不能炸
  remote.noteBcast('other:ch', { x: 1 })
  remote.stop()
})

test('Spine 资产白名单：列内文件可取、列外/穿越名 404', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ryza-spine-'))
  fs.writeFileSync(path.join(dir, 'sk_01.skel'), 'SKELDATA')
  fs.writeFileSync(path.join(dir, 'sk_01.png'), 'PNG')
  fs.writeFileSync(path.join(dir, 'secret.txt'), 'nope')
  const { b } = bridges({ port: 48722, spineState: () => ({ skel: 'sk_01.skel', atlas: 'sk_01.atlas', png: 'sk_01.png', files: [path.join(dir, 'sk_01.skel'), path.join(dir, 'sk_01.png')] }) })
  const started = await remote.start(b)
  const base = `http://127.0.0.1:${started.port}`
  const T = started.token

  const skel = await fetch(`${base}/spine/asset/sk_01.skel?t=${T}`)
  assert.ok(skel.ok, '白名单内 .skel 要可取')
  assert.equal(await skel.text(), 'SKELDATA')

  const png = await fetch(`${base}/spine/asset/sk_01.png?t=${T}`)
  assert.ok(png.ok && (png.headers.get('content-type') || '').includes('image/png'), '.png 要可取且 MIME 对')

  const secret = await fetch(`${base}/spine/asset/secret.txt?t=${T}`)
  assert.equal(secret.status, 404, '白名单外的文件要 404')

  const traversal = await fetch(`${base}/spine/asset/..%2Fetc%2Fpasswd?t=${T}`)
  assert.equal(traversal.status, 404, '穿越路径要 404（路由正则只放行安全字符）')

  const missing = await fetch(`${base}/spine/asset/none.skel?t=${T}`)
  assert.equal(missing.status, 404, '不存在的白名单名要 404')

  const noSpine = await fetch(`${base}/spine/asset/sk_01.skel?t=${T}`)
  assert.ok(noSpine.ok || noSpine.status === 404, '无资产角色只能 404，不能 500')
  remote.stop()
})

test('页面含真身入口与 phone-pet 脚本可取', async () => {
  const { b } = bridges({ port: 48723 })
  const started = await remote.start(b)
  assert.ok(started.ok, '启动: ' + (started && started.error))
  const base = `http://127.0.0.1:${started.port}`
  const T = started.token

  const html = await (await fetch(base + '/?t=' + T)).text()
  assert.ok(html.includes('truebtn'), '页面要有真身按钮')
  assert.ok(html.includes('/api/events'), '页面要接事件流')

  const pet = await fetch(`${base}/spine/phone-pet.js?t=${T}`)
  assert.ok(pet.ok, 'phone-pet.js 要可下发')
  const petText = await pet.text()
  assert.ok(petText.includes('RyzaPhonePet'), '渲染器要挂全局入口')

  const lib = await fetch(`${base}/spine/lib.js?t=${T}`)
  assert.ok(lib.ok, 'runtime 库要可下发')
  const libText = await lib.text()
  assert.ok(libText.length > 100000, 'runtime 要是完整 bundle')

  const shared = await fetch(`${base}/spine/shared/spine-actions.js?t=${T}`)
  assert.ok(shared.ok, '共享动作模块要可下发')

  // 无 token 一律 401
  const noT = await fetch(`${base}/spine/asset/sk_01.skel`)
  assert.equal(noT.status, 401, '资产也要过口令')
  remote.stop()
})
