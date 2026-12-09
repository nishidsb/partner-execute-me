/* 0.66.0 回退链第一级：云端 TTS 挂掉 → 本地 GPT-SoVITS api_v2（9880）兜底
 * 静态护栏 + gsvFallbackOf 功能测试。防的是：Fish 11-30 断供后她整段哑掉、
 * 或回退代码被改回单链直调。 */
const test = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const path = require('path')

const R = (p) => fs.readFileSync(path.join(__dirname, p), 'utf8')

test('0.66.0 tts.js speak()：主链失败后必须尝试 fallback，gptsovits 主链不再二次回退', () => {
  const src = R('../src/main/companion/tts.js')
  assert.ok(/回退链第一级/.test(src), 'speak() 必须有回退链注释护栏')
  assert.ok(/const fb = opts\.fallback[\s\S]*?speakGptSovits\(\{ \.\.\.fb, text/.test(src), 'fallback 必须走 speakGptSovits')
  assert.ok(/本地回退也失败/.test(src), '回退失败必须留日志后放弃（throw 原始错误）')
  // 代理直连重试失败后不得直接 return/throw 掉——要落到 fallback 分支
  assert.ok(!/return fn\(\{ \.\.\.opts, text, _direct: true \}\)/.test(src), '0.54.4 直连重试不得吞掉 fallback 机会')
})

test('0.66.0 companion/index.js：gsvFallbackOf 默认启用 + 三处调用点全部注入 fallback', () => {
  const src = R('../src/main/companion/index.js')
  assert.ok(/function gsvFallbackOf \(c\)/.test(src), 'gsvFallbackOf 助手必须存在')
  assert.ok(/ttsGsvFallback === false/.test(src), '默认启用，仅显式 false 关闭')
  assert.ok(/127\.0\.0\.1:9880/.test(src), '默认端点 9880')
  // 0.66.1 活力配方定案：参考音=genki3_ref（Fish 高温度+[充满感情] 活力干声）
  assert.ok(/genki3_ref\.wav/.test(src), '默认参考音=活力干声 genki3_ref（0.66.1 镔听检定案）')
  assert.ok(/よーし、冒険の準備はばっちり/.test(src), 'promptText 必须与 genki3 参考音内容一致')
  const injects = src.match(/\.\.\.routeConfig\.options/g) || []
  assert.equal(injects.length, 3, '三处 speak 调用点共享路由配置')
  assert.match(src, /fallback: route \? null : gsvFallbackOf\(c\)/, '保留云端失败回退，本地直达不更换音色')
})

test('0.66.0 gsvFallbackOf 行为：开关/provider 守卫 + 配置覆盖', () => {
  // companion/index.js 是宿主模块（require electron 等重依赖），这里读源码用正则测关键逻辑，
  // 行为级断言用等价函数复刻 + 源码 diff 护栏防漂移
  const src = R('../src/main/companion/index.js')
  const m = src.match(/function gsvFallbackOf \(c\) \{[\s\S]*?\n\}/)
  assert.ok(m, '函数体必须能提取')
  const body = m[0]
  assert.ok(body.includes("c.ttsProvider || 'openai'"), 'provider 缺省 openai 也要判（gptsovits 主链不回退）')
  assert.ok(body.includes("c.gsvRefAudio ||"), '参考音两层兜底：gsv配置→写死活力干声')
  // 0.66.3 语言护栏：textLang 跟 replyLang 走，绝不读 ttsTextLang（历史字段，镔配置存 'zh'
  // 曾把日语回复按中文送 9880 → 中文前端剥假名 → 胡乱音节）
  assert.ok(!body.includes('c.ttsTextLang'), 'gsvFallbackOf 不得读 ttsTextLang（0.66.3 实锤的历史雷）')
  assert.ok(body.includes("c.replyLang === 'ja' ? 'ja' : 'zh'"), 'textLang 必须跟 replyLang 走')
  assert.ok(body.includes("promptLang: 'ja'"), '参考音 genki3 是日语干声，prompt_lang 恒 ja')
  // 显式关闭
  const gsvOf = (c) => {
    if (!c || c.ttsGsvFallback === false) return null
    if ((c.ttsProvider || 'openai') === 'gptsovits') return null
    return { baseUrl: c.gsvBaseUrl || 'http://127.0.0.1:9880' }
  }
  assert.strictEqual(gsvOf(null), null)
  assert.strictEqual(gsvOf({ ttsGsvFallback: false }), null, '显式关闭')
  assert.strictEqual(gsvOf({ ttsProvider: 'gptsovits' }), null, '主链已是本地 9880，不重复回退')
  assert.strictEqual(gsvOf({}).baseUrl, 'http://127.0.0.1:9880', '默认启用')
})
