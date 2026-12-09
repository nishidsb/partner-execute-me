/* 0.66.3 TTS 语言错配修复：日语回复曾被历史配置 ttsTextLang='zh' 按中文送进 9880，
 * api_v2 中文前端剥光假名、日文汉字按拼音读 → 镔听到「像中文又不像中文」的胡乱音节。
 * 修两层：① gsvFallbackOf 语言跟 replyLang 走 ② speakGptSovits 出口假名护栏（含假名强制 ja）。 */
const test = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const path = require('path')

const R = (p) => fs.readFileSync(path.join(__dirname, p), 'utf8')

test('0.66.3 tts.js speakGptSovits 出口假名护栏：含假名文本强制 text_lang=ja', () => {
  const src = R('../src/main/companion/tts.js')
  assert.ok(/\\u3040-\\u309f/.test(src) && /\\u30a0-\\u30ff/.test(src), '必须检测平假名+片假名区间')
  assert.ok(/出口强制改 ja/.test(src), '护栏必须留日志（静默改写违背 0.56.1 自检原则）')
  // 护栏在 body 构造之前生效
  const m = src.match(/let lang = textLang \|\| 'zh'[\s\S]*?const body = JSON\.stringify/)
  assert.ok(m, '语言判定必须发生在请求体构造前')
  assert.ok(/text_lang: lang/.test(src), '请求体必须用护栏后的 lang')
})

test('0.66.3 假名护栏行为：日语文本 zh→ja、中文文本不动', () => {
  const guard = (textLang, text) => {
    let lang = textLang || 'zh'
    if (/[\u3040-\u309f\u30a0-\u30ff]/.test(String(text)) && lang !== 'ja') lang = 'ja'
    return lang
  }
  // 22:38 那轮的真实文本（被中文前端剥成 ['约束覚,'] 的原文）
  assert.strictEqual(guard('zh', '約束を覚えてくれてるってだけで、待ってる間の落ち着き方が違うからな。'), 'ja', '真实事故文本必须被纠正')
  assert.strictEqual(guard('zh', 'うん、それでいい。'), 'ja', '纯假名文本必须被纠正')
  assert.strictEqual(guard('zh', 'おかえりなさい。今日も一緒に、ゆっくりしようね。'), 'ja', '混合文本必须被纠正')
  assert.strictEqual(guard('zh', '你好呀，今天天气不错。'), 'zh', '纯中文不动')
  assert.strictEqual(guard('ja', 'こんにちは'), 'ja', '已经是 ja 不动')
  assert.strictEqual(guard(undefined, '默认中文'), 'zh', '缺省仍 zh')
})

test('0.66.3 companion/index.js gsvFallbackOf：绝不读 ttsTextLang，语言跟 replyLang', () => {
  const src = R('../src/main/companion/index.js')
  const m = src.match(/function gsvFallbackOf \(c\) \{[\s\S]*?\n\}/)
  assert.ok(m, 'gsvFallbackOf 必须存在')
  assert.ok(!m[0].includes('c.ttsTextLang'), '函数体内不得出现 ttsTextLang（历史雷字段）')
  assert.ok(m[0].includes("c.replyLang === 'ja' ? 'ja' : 'zh'"), 'textLang 跟回复语言走')
  // 注释护栏：防未来被「顺手改回」
  assert.ok(/0\.66\.3 语言护栏/.test(src), '必须有注释说明为什么不读 ttsTextLang')
})
