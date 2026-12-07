/**
 * 0.80.1 手机端 app 化（主人拍板「弄个 app，像应用分身那样」）+ 登录体验修复（「手机端无法登录」）
 * remote.js 依赖 electron 注入 → 按项目惯例做源码级断言 + 纯函数真值断言（PNG 编码器可裸跑）。
 */
const test = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const path = require('path')

const here = path.join(__dirname, '..')
function read (rel) { return fs.readFileSync(path.join(here, rel), 'utf8') }

test('PNG 编码器真值：iconPng 产物是合法 PNG（手写 IHDR/IDAT/IEND，zlib IDAT 可解）', () => {
  const src = read('src/main/remote.js')
  const m = src.match(/let CRC_T[\s\S]*?function iconPng \(size\) \{[\s\S]*?\n\}/)
  assert.ok(m, 'iconPng 段存在')
  const zlib = require('zlib')
  const sandbox = { require: (x) => { if (x === 'zlib') return zlib; throw new Error('只许 zlib') } }
  // 用 Function 构造避免 eval 作用域坑
  const iconPng = new Function('require', m[0] + '; return iconPng')(sandbox.require)
  for (const size of [192, 512]) {
    const b = iconPng(size)
    assert.equal(b.readUInt32BE(0), 0x89504E47, 'PNG 签名前 4 字节')
    assert.ok(b.length > 500, size + ' 图标有实质内容')
    // IHDR 宽高一致
    assert.equal(b.readUInt32BE(16), size, 'IHDR 宽')
    assert.equal(b.readUInt32BE(20), size, 'IHDR 高')
    // IDAT 解压回 raw 尺寸正确
    const idatStart = b.indexOf(Buffer.from('IDAT')) - 4
    const idatLen = b.readUInt32BE(idatStart)
    const raw = zlib.inflateSync(b.subarray(idatStart + 8, idatStart + 8 + idatLen))
    assert.equal(raw.length, size * (size * 4 + 1), '解压尺寸= stride*(h) 带 filter 字节')
    assert.ok(raw[size * 4] === 0, '第二行 filter=0')
  }
})

test('manifest：standalone 独立显示（应用分身的关键），图标两条、maskable 兜底', () => {
  const src = read('src/main/remote.js')
  const m = src.match(/function manifestJson \(\) \{[\s\S]*?\n\}/)
  assert.ok(m, 'manifestJson 存在')
  const manifestJson = new Function(m[0] + '; return manifestJson')()
  const j = JSON.parse(manifestJson())
  assert.equal(j.display, 'standalone', 'standalone=从主屏启动无浏览器栏')
  assert.equal(j.short_name, '莱莎')
  assert.ok(j.icons.length >= 2, '192+512 两枚图标')
  assert.ok(j.icons.some((i) => /maskable/.test(i.purpose)), '有 maskable（安卓自适应图标不裁坏）')
  assert.equal(j.start_url, '/', 'start_url=/ （cookie 免重输配合）')
})

test('cookie 免重输：checkToken 认 ryza_token；页面成功后 Set-Cookie；登录页可交互', () => {
  const src = read('src/main/remote.js')
  assert.ok(/ryza_token=\(\[A-Za-z0-9\]\+\)|ryza_token=\(/.test(src.replace(/[^\x00-\x7F]/g, 'x')) || /ryza_token=/.test(src), 'cookie 名出现')
  assert.ok(/headers\.cookie/.test(src), 'checkToken 读 cookie')
  assert.ok(/Max-Age=31536000/.test(src), 'Set-Cookie 一年有效期')
  assert.ok(/loginPageHtml\(\)/.test(src), '401 走交互登录页')
  const lp = read('src/main/remote.js').match(/function loginPageHtml \(\) \{[\s\S]*?\n\}/)[0]
  assert.ok(/\/\?t="\+encodeURIComponent/.test(lp), '登录页拼 ?t= 跳转')
  assert.ok(!/[`]|\$\{/.test(lp.replace(/\\n/g, '')), '登录页串无反引号/模板污染（PAGE 同规）')
})

test('PAGE 头部：manifest/apple-touch-icon/theme-color/standalone meta 全挂上', () => {
  const page = read('src/main/remote.js')
  for (const tag of [
    '<link rel="manifest" href="/manifest.webmanifest">',
    '<link rel="apple-touch-icon" href="/icon-192.png">',
    '<meta name="theme-color" content="#0f1115">',
    '<meta name="mobile-web-app-capable" content="yes">',
    '<meta name="apple-mobile-web-app-capable" content="yes">'
  ]) assert.ok(page.includes(tag), 'PAGE 含 ' + tag)
  // 公共路由：manifest 与 icon 在 token 检查之前可达（添加到主屏时 Chrome 直接抓）
  const idxManifest = page.indexOf("'/manifest.webmanifest'")
  const idxPage = page.indexOf("urlObj.pathname === '/'")
  assert.ok(idxManifest > 0 && idxPage > idxManifest, 'manifest 路由在 / 页路由之前')
})
