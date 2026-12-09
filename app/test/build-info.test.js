'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const buildInfo = require('../src/main/buildInfo')
const { collectBuildInputs } = require('../tools/build-inputs')

test('buildInfo: 缺失或损坏元数据时返回 development/unknown，绝不回落为 0.98.52', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ryza-binfo-'))
  try {
    const missing = buildInfo.read({ filePath: path.join(dir, 'nonexistent.json') })
    assert.equal(missing.ok, false)
    assert.equal(missing.packaged, false)
    assert.equal(missing.appVersion, 'development')
    assert.equal(missing.buildId, 'development/unknown')
    assert.equal(missing.sourceCommit, 'unknown')
    assert.doesNotMatch(buildInfo.formatBanner(missing), /0\.98\.52/)

    const badPath = path.join(dir, 'bad.json')
    fs.writeFileSync(badPath, '{not json', 'utf8')
    const invalid = buildInfo.read({ filePath: badPath })
    assert.equal(invalid.ok, false)
    assert.equal(invalid.buildId, 'development/unknown')

    const partialPath = path.join(dir, 'partial.json')
    fs.writeFileSync(partialPath, JSON.stringify({ appVersion: '0.98.53-rc.1', buildId: 'x', sourceCommit: 'short' }), 'utf8')
    const partial = buildInfo.read({ filePath: partialPath })
    assert.equal(partial.ok, false)
    assert.equal(partial.buildId, 'development/unknown')
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('buildInfo: 读取合法嵌入 build-info.json 并输出完整 banner', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ryza-binfo-ok-'))
  try {
    const commit = 'a962ff749281dc5ce4cdefb02f86f2ac2ea42259'
    const filePath = path.join(dir, 'build-info.json')
    fs.writeFileSync(filePath, JSON.stringify({
      appVersion: '0.98.53-rc.1',
      buildId: '0.98.53-rc.1-ga962ff7-in12345678-b01',
      sourceCommit: commit,
      sourceDirty: false,
      builtAt: '2026-12-07T08:50:00.000Z',
      target: 'win-portable',
      arch: 'x64',
      inputs: { inputsDigest: '1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef' }
    }), 'utf8')
    const info = buildInfo.read({ filePath })
    assert.equal(info.ok, true)
    assert.equal(info.packaged, true)
    assert.equal(info.appVersion, '0.98.53-rc.1')
    assert.equal(info.buildId, '0.98.53-rc.1-ga962ff7-in12345678-b01')
    assert.equal(info.sourceCommit, commit)
    assert.equal(info.shortCommit, 'a962ff7')
    assert.equal(info.sourceDirty, false)
    const banner = buildInfo.formatBanner(info)
    assert.match(banner, /appVersion=0\.98\.53-rc\.1/)
    assert.match(banner, /buildId=0\.98\.53-rc\.1-ga962ff7-in12345678-b01/)
    assert.match(banner, new RegExp('commit=' + commit))
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('build-inputs: 内容寻址清单在资产未变时复用缓存，资产变化时更新摘要，缺失必需项时报错', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ryza-binputs-'))
  try {
    fs.mkdirSync(path.join(dir, 'build'), { recursive: true })
    fs.writeFileSync(path.join(dir, 'build', 'icon.ico'), Buffer.from('fake-ico-v1'))
    fs.writeFileSync(path.join(dir, 'package-lock.json'), JSON.stringify({ lockfileVersion: 3 }))

    const rules = [
      { id: 'win-icon', relPath: 'build/icon.ico', category: 'branding-icon', kind: 'file', required: true, privateAsset: true },
      { id: 'opt-spine', relPath: 'resources/spine', category: 'private-character-assets', kind: 'dir', required: false, privateAsset: true }
    ]
    const cacheDir = path.join(dir, 'cache')

    const r1 = collectBuildInputs({ rootDir: dir, cacheDir, rules, skipEsbuildCheck: true })
    assert.equal(r1.requiredReady, true)
    assert.equal(r1.reusedCachedManifest, false)
    assert.deepEqual(r1.missingRequired, [])
    assert.deepEqual(r1.missingOptional, ['resources/spine'])

    const r2 = collectBuildInputs({ rootDir: dir, cacheDir, rules, skipEsbuildCheck: true })
    assert.equal(r2.inputsDigest, r1.inputsDigest)
    assert.equal(r2.reusedCachedManifest, true)

    fs.writeFileSync(path.join(dir, 'build', 'icon.ico'), Buffer.from('fake-ico-v2-modified'))
    const r3 = collectBuildInputs({ rootDir: dir, cacheDir, rules, skipEsbuildCheck: true })
    assert.notEqual(r3.inputsDigest, r1.inputsDigest)
    assert.equal(r3.reusedCachedManifest, false)

    fs.rmSync(path.join(dir, 'build', 'icon.ico'))
    const r4 = collectBuildInputs({ rootDir: dir, cacheDir, rules, skipEsbuildCheck: true })
    assert.equal(r4.requiredReady, false)
    assert.deepEqual(r4.missingRequired, ['build/icon.ico'])
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
