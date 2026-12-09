'use strict'
/**
 * 构建身份读取模块（G0）
 *
 * 打包产物由 tools/build-candidate.js 通过 staging 配置将 build-info.json 嵌入应用根（app.asar 根）。
 * 未打包开发态或元数据缺失/损坏时，明确返回 development / development/unknown / unknown，
 * 绝不回退成 package.json 中的静态版本号（例如 0.98.52），避免未封版源码冒充确定版本。
 */
const fs = require('node:fs')
const path = require('node:path')

const DEFAULT_BUILD_INFO_PATH = path.resolve(__dirname, '../../build-info.json')

function unknownBuildInfo (reason = 'missing') {
  return Object.freeze({
    ok: false,
    packaged: false,
    reason,
    appVersion: 'development',
    buildId: 'development/unknown',
    sourceCommit: 'unknown',
    shortCommit: 'unknown',
    sourceDirty: null,
    builtAt: null,
    target: 'development',
    arch: process.arch,
    inputsDigest: 'unknown'
  })
}

function validNonEmptyString (v) {
  return typeof v === 'string' && v.trim().length > 0
}

function read (opts = {}) {
  const filePath = (opts && opts.filePath) || DEFAULT_BUILD_INFO_PATH
  let rawText = ''
  try {
    if (!fs.existsSync(filePath)) return unknownBuildInfo('missing')
    rawText = fs.readFileSync(filePath, 'utf8')
  } catch {
    return unknownBuildInfo('unreadable')
  }
  let parsed = null
  try {
    parsed = JSON.parse(rawText)
  } catch {
    return unknownBuildInfo('invalid-json')
  }
  if (!parsed || typeof parsed !== 'object') return unknownBuildInfo('invalid-shape')
  const appVersion = validNonEmptyString(parsed.appVersion) ? parsed.appVersion.trim() : ''
  const buildId = validNonEmptyString(parsed.buildId) ? parsed.buildId.trim() : ''
  const sourceCommit = validNonEmptyString(parsed.sourceCommit) ? parsed.sourceCommit.trim() : ''
  if (!appVersion || !buildId || !sourceCommit || !/^[0-9a-f]{40}$/i.test(sourceCommit)) {
    return unknownBuildInfo('incomplete-fields')
  }
  const shortCommit = validNonEmptyString(parsed.shortCommit)
    ? parsed.shortCommit.trim()
    : sourceCommit.slice(0, 7)
  const inputsDigest = parsed.inputs && validNonEmptyString(parsed.inputs.inputsDigest)
    ? parsed.inputs.inputsDigest.trim()
    : (validNonEmptyString(parsed.inputsDigest) ? parsed.inputsDigest.trim() : 'unknown')
  return Object.freeze({
    ok: true,
    packaged: true,
    reason: null,
    appVersion,
    buildId,
    sourceCommit: sourceCommit.toLowerCase(),
    shortCommit: shortCommit.toLowerCase(),
    sourceDirty: parsed.sourceDirty === true,
    builtAt: validNonEmptyString(parsed.builtAt) ? parsed.builtAt.trim() : null,
    target: validNonEmptyString(parsed.target) ? parsed.target.trim() : 'unknown',
    arch: validNonEmptyString(parsed.arch) ? parsed.arch.trim() : process.arch,
    inputsDigest
  })
}

function formatBanner (info) {
  const b = info && typeof info === 'object' && 'buildId' in info ? info : read()
  return `appVersion=${b.appVersion} buildId=${b.buildId} commit=${b.sourceCommit}`
}

module.exports = {
  read,
  formatBanner
}
