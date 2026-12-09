'use strict'

const net = require('node:net')

const GSV_DEFAULTS = Object.freeze({
  baseUrl: 'http://127.0.0.1:9880',
  refAudio: 'E:/ryza-tts/dereverb/genki3_ref.wav',
  promptText: 'よーし、冒険の準備はばっちり、行こう、新しい遺跡へ',
  promptLang: 'ja'
})

function valueOr (value, fallback) {
  return value == null || String(value).trim() === '' ? fallback : value
}

function isLoopbackHttpUrl (value) {
  try {
    const url = new URL(String(value || ''))
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return false
    const hostname = url.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '')
    if (hostname === 'localhost' || hostname.endsWith('.localhost')) return true
    if (net.isIP(hostname) === 4) return hostname.split('.').map(Number)[0] === 127
    if (net.isIP(hostname) === 6) return hostname === '::1' || hostname === '0:0:0:0:0:0:0:1'
    return false
  } catch {
    return false
  }
}

function resolveTtsRoute (config) {
  const c = config && typeof config === 'object' ? config : {}
  const explicitGsv = c.ttsProvider === 'gptsovits'
  const localPreferred = c.ttsLocalPreferred === true
  if (!explicitGsv && !localPreferred) return null

  const baseUrl = explicitGsv
    ? valueOr(c.ttsBaseUrl, valueOr(c.gsvBaseUrl, GSV_DEFAULTS.baseUrl))
    : valueOr(c.gsvBaseUrl, GSV_DEFAULTS.baseUrl)
  const local = isLoopbackHttpUrl(baseUrl)
  if (localPreferred && !local) {
    const error = new Error('优先本地语音只接受 localhost 或 loopback HTTP(S) GPT-SoVITS 地址')
    error.code = 'LOCAL_TTS_ENDPOINT_REQUIRED'
    throw error
  }

  const replyLang = String(c.replyLang || '').trim()
  const configuredTextLang = explicitGsv
    ? valueOr(c.ttsTextLang, valueOr(c.gsvTextLang, ''))
    : valueOr(c.gsvTextLang, '')
  const textLang = explicitGsv && replyLang === 'ja' && (!configuredTextLang || configuredTextLang === 'zh')
    ? 'ja'
    : valueOr(configuredTextLang, ['zh', 'en', 'ja'].includes(replyLang) ? replyLang : 'zh')

  return {
    provider: 'gptsovits',
    baseUrl,
    refAudio: valueOr(explicitGsv ? c.ttsRefAudio : '', valueOr(c.gsvRefAudio, GSV_DEFAULTS.refAudio)),
    promptText: valueOr(explicitGsv ? c.ttsPromptText : '', valueOr(c.gsvRefText, GSV_DEFAULTS.promptText)),
    promptLang: valueOr(explicitGsv ? c.ttsPromptLang : '', valueOr(GSV_DEFAULTS.promptLang, 'ja')),
    textLang,
    local,
    localPreferred,
    fallback: null,
    fallbackAllowed: false
  }
}

module.exports = { resolveTtsRoute, isLoopbackHttpUrl, GSV_DEFAULTS }
