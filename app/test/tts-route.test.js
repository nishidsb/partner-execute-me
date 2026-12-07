'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { resolveTtsRoute, isLoopbackHttpUrl, GSV_DEFAULTS } = require('../src/main/companion/ttsRoute')

test('no local preference leaves existing provider routing untouched', () => {
  assert.equal(resolveTtsRoute({ttsProvider:'openai',ttsBaseUrl:'https://api.example/v1'}), null)
  assert.equal(resolveTtsRoute({ttsProvider:'fish',fishBaseUrl:'https://api.fish.audio/v1/tts'}), null)
  assert.equal(resolveTtsRoute({ttsLocalPreferred:false}), null)
})

test('explicit GPT-SoVITS keeps configured voice fields and only fills missing values', () => {
  const route=resolveTtsRoute({
    ttsProvider:'gptsovits',
    ttsBaseUrl:'https://voice.example/tts',
    ttsRefAudio:'D:/voices/custom.wav',
    ttsPromptText:'声纹提示',
    ttsPromptLang:'zh',
    ttsTextLang:'en',
    replyLang:'ja',
    gsvBaseUrl:'http://127.0.0.1:9988',
    gsvRefAudio:'D:/voices/default.wav',
    gsvRefText:'备用参考文'
  })
  assert.deepEqual(route,{
    provider:'gptsovits',baseUrl:'https://voice.example/tts',
    refAudio:'D:/voices/custom.wav',promptText:'声纹提示',
    promptLang:'zh',textLang:'en',local:false,localPreferred:false,
    fallback:null,fallbackAllowed:false
  })

  const fallback=resolveTtsRoute({ttsProvider:'gptsovits',replyLang:'zh',gsvRefAudio:'D:/fallback.wav',gsvRefText:'备用日文'})
  assert.equal(fallback.baseUrl,GSV_DEFAULTS.baseUrl)
  assert.equal(fallback.refAudio,'D:/fallback.wav')
  assert.equal(fallback.promptText,'备用日文')
  assert.equal(fallback.promptLang,'ja')
  assert.equal(fallback.textLang,'zh')
})

test('Japanese reply language overrides the stale zh text-language default', () => {
  assert.equal(resolveTtsRoute({ttsProvider:'gptsovits',replyLang:'ja',ttsTextLang:'zh'}).textLang,'ja')
  assert.equal(resolveTtsRoute({ttsProvider:'gptsovits',replyLang:'ja'}).textLang,'ja')
  assert.equal(resolveTtsRoute({ttsProvider:'gptsovits',replyLang:'ja',ttsTextLang:'en'}).textLang,'en')
  assert.equal(resolveTtsRoute({ttsLocalPreferred:true,replyLang:'ja',gsvTextLang:'en'}).textLang,'en')
})

test('local preference uses only GSV configuration and never inherits cloud endpoint', () => {
  const route=resolveTtsRoute({
    ttsProvider:'fish',ttsLocalPreferred:true,
    ttsBaseUrl:'https://api.fish.audio/v1/tts',
    gsvBaseUrl:'http://127.0.0.1:9888',
    gsvRefAudio:'C:/voice/ref.wav',gsvRefText:'参考句',replyLang:'ja'
  })
  assert.deepEqual(route,{
    provider:'gptsovits',baseUrl:'http://127.0.0.1:9888',
    refAudio:'C:/voice/ref.wav',promptText:'参考句',
    promptLang:'ja',textLang:'ja',local:true,localPreferred:true,
    fallback:null,fallbackAllowed:false
  })
  assert.equal(resolveTtsRoute({ttsProvider:'openai',ttsLocalPreferred:true}).baseUrl,GSV_DEFAULTS.baseUrl)
})

test('preferred-local route rejects remote endpoints, but explicit GSV can preserve them', () => {
  for (const baseUrl of ['https://voice.example/tts','http://192.168.1.4:9880','ftp://localhost:9880','not a url']) {
    assert.throws(
      () => resolveTtsRoute({ttsLocalPreferred:true,gsvBaseUrl:baseUrl}),
      error => error.code === 'LOCAL_TTS_ENDPOINT_REQUIRED'
    )
  }
  const explicit=resolveTtsRoute({ttsProvider:'gptsovits',ttsBaseUrl:'https://voice.example/tts'})
  assert.equal(explicit.baseUrl,'https://voice.example/tts')
  assert.equal(explicit.local,false)
})

test('local preference validates explicit GSV endpoints while retaining its configured voice', () => {
  for (const baseUrl of ['https://voice.example/tts','http://192.168.1.4:9880','ftp://localhost:9880','not a url']) {
    assert.throws(
      () => resolveTtsRoute({ttsProvider:'gptsovits',ttsLocalPreferred:true,ttsBaseUrl:baseUrl}),
      error => error.code === 'LOCAL_TTS_ENDPOINT_REQUIRED',
      baseUrl
    )
  }
  const route=resolveTtsRoute({
    ttsProvider:'gptsovits',ttsLocalPreferred:true,ttsBaseUrl:'http://127.0.0.1:9888',
    ttsRefAudio:'D:/voice/custom.wav',ttsPromptText:'自定义参考文',ttsPromptLang:'zh',ttsTextLang:'en'
  })
  assert.equal(route.local,true)
  assert.equal(route.localPreferred,true)
  assert.equal(route.refAudio,'D:/voice/custom.wav')
  assert.equal(route.promptText,'自定义参考文')
  assert.equal(route.promptLang,'zh')
  assert.equal(route.textLang,'en')
})

test('cloud provider local preference ignores generic text-language configuration', () => {
  for (const ttsProvider of ['fish','openai']) {
    assert.equal(resolveTtsRoute({
      ttsProvider,ttsLocalPreferred:true,ttsTextLang:'en',gsvTextLang:'ja',replyLang:'zh'
    }).textLang,'ja',ttsProvider+' must retain the local GSV language')
    assert.equal(resolveTtsRoute({
      ttsProvider,ttsLocalPreferred:true,ttsTextLang:'en',replyLang:'ja'
    }).textLang,'ja',ttsProvider+' must use the reply language when GSV language is absent')
    assert.equal(resolveTtsRoute({
      ttsProvider,ttsLocalPreferred:true,ttsTextLang:'ja',gsvTextLang:'en',replyLang:'zh'
    }).textLang,'en',ttsProvider+' must not inherit the cloud text-language field')
    assert.equal(resolveTtsRoute({
      ttsProvider,ttsLocalPreferred:true,ttsTextLang:'en',gsvTextLang:'zh',replyLang:'ja'
    }).textLang,'zh',ttsProvider+' must retain an explicit local language override')
    assert.equal(resolveTtsRoute({
      ttsProvider,ttsLocalPreferred:true,ttsTextLang:'zh',replyLang:'en'
    }).textLang,'en',ttsProvider+' must use an English reply language when GSV language is absent')
  }
})

test('loopback recognition accepts IPv4 loopback, localhost and IPv6 loopback only', () => {
  for (const baseUrl of ['http://127.0.0.1:9880','https://127.22.3.4:9880','http://localhost:9880','http://voice.localhost:9880','http://[::1]:9880']) {
    assert.equal(isLoopbackHttpUrl(baseUrl),true,baseUrl)
  }
  for (const baseUrl of ['http://0.0.0.0:9880','http://192.168.1.2:9880','https://example.com','file:///tmp/voice']) {
    assert.equal(isLoopbackHttpUrl(baseUrl),false,baseUrl)
  }
})

test('production speech exits use the opt-in route and persist its explicit setting', () => {
  const root = path.resolve(__dirname, '..')
  const main = fs.readFileSync(path.join(root, 'src/main/companion/index.js'), 'utf8') + '\n' +
    fs.readFileSync(path.join(root, 'src/main/companion/speechOrchestrator.js'), 'utf8')
  const settings = fs.readFileSync(path.join(root, 'src/renderer/companion/app.js'), 'utf8')
  const html = fs.readFileSync(path.join(root, 'src/renderer/companion/index.html'), 'utf8')
  assert.equal((main.match(/ttsRouteConfig\(c\)/g) || []).length, 3, 'main reply, unified synthesis, and IM speech use the resolver')
  assert.match(main, /if \(localRoute \|\| c\.ttsLocalPreferred === true \|\| \['TTS_BACKEND_STOP_UNCONFIRMED', 'TTS_ENDPOINT_STATE_UNAVAILABLE'\]\.includes\(err\?\.code\)\)/)
  assert.match(main, /ttsLocalPreferred: c\.ttsLocalPreferred === true/)
  assert.match(settings, /\$\('cpTtsLocalPreferred'\)\.checked = cs\.ttsLocalPreferred === true/)
  assert.match(settings, /ttsLocalPreferred: \$\('cpTtsLocalPreferred'\)\.checked/)
  assert.match(html, /id="cpTtsLocalPreferred"/)
})
