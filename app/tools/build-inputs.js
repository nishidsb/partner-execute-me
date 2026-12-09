'use strict'
/**
 * 本地构建输入核对与内容寻址清单生成器（G0 / 3.2）
 *
 * 扫描不在 Git 中跟踪但影响实际打包/运行能力的输入（图标、确定性生成物 libs.js、
 * 原生辅助 exe、锁定依赖原生模块、可选本地模型与本机私有角色/3D家具资产）。
 * - 不记录个人绝对路径、环境变量、密钥或用户数据；
 * - 相同资产集按 inputsDigest 复用已有清单文件，仅在资产变化时写入新文件。
 */
const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')

const DEFAULT_ROOT = path.resolve(__dirname, '..')
const DEFAULT_CACHE_DIR = path.join('work', 'local-delivery-experience-1', 'build-inputs')

const INPUT_RULES = [
  {
    id: 'win-icon',
    relPath: 'build/icon.ico',
    category: 'branding-icon',
    kind: 'file',
    required: true,
    privateAsset: true,
    generatedFrom: null
  },
  {
    id: 'companion-renderer-libs',
    relPath: 'src/renderer/companion/libs.js',
    category: 'generated-bundle',
    kind: 'file',
    required: true,
    privateAsset: false,
    generatedFrom: ['tools/companion-libs-entry.js', 'tools/build-companion-libs.js', 'package-lock.json']
  },
  {
    id: 'native-input-source-exe',
    relPath: 'src/main/resources/input-source-win.exe',
    category: 'native-helper-asar-unpack',
    kind: 'file',
    required: true,
    privateAsset: false,
    generatedFrom: ['src/main/resources/input-source-win.cpp', 'tools/build-input-source.ps1']
  },
  {
    id: 'native-vision-guard-exe',
    relPath: 'resources/desktop-vision-guard-win.exe',
    category: 'native-helper-asar-unpack',
    kind: 'file',
    required: true,
    privateAsset: false,
    generatedFrom: ['resources/desktop-vision-guard-win.cs']
  },
  {
    id: 'native-dep-koffi',
    relPath: 'node_modules/koffi',
    category: 'locked-native-dependency',
    kind: 'dir-meta',
    required: true,
    privateAsset: false,
    generatedFrom: ['package-lock.json']
  },
  {
    id: 'native-dep-koromix',
    relPath: 'node_modules/@koromix',
    category: 'locked-native-dependency',
    kind: 'dir-meta',
    required: true,
    privateAsset: false,
    generatedFrom: ['package-lock.json']
  },
  {
    id: 'screen-ocr-models',
    relPath: 'resources/screen/models',
    category: 'local-onnx-models',
    kind: 'dir',
    required: false,
    privateAsset: false,
    generatedFrom: null
  },
  {
    id: 'overlay-furn3d-assets',
    relPath: 'src/renderer/overlay/assets/furn3d',
    category: 'private-3d-furniture-assets',
    kind: 'dir',
    required: false,
    privateAsset: true,
    generatedFrom: null
  },
  {
    id: 'private-figures',
    relPath: 'resources/figures',
    category: 'private-character-assets',
    kind: 'dir',
    required: false,
    privateAsset: true,
    generatedFrom: null
  },
  {
    id: 'private-spine',
    relPath: 'resources/spine',
    category: 'private-character-assets',
    kind: 'dir',
    required: false,
    privateAsset: true,
    generatedFrom: null
  },
  {
    id: 'private-spine-video',
    relPath: 'resources/spine-video',
    category: 'private-character-assets',
    kind: 'dir',
    required: false,
    privateAsset: true,
    generatedFrom: null
  },
  {
    id: 'private-motions',
    relPath: 'resources/motions',
    category: 'private-character-assets',
    kind: 'dir',
    required: false,
    privateAsset: true,
    generatedFrom: null
  }
]

function sha256Buffer (buf) {
  return crypto.createHash('sha256').update(buf).digest('hex')
}

function sha256File (absPath) {
  const hash = crypto.createHash('sha256')
  const buf = fs.readFileSync(absPath)
  hash.update(buf)
  return { sha256: hash.digest('hex'), bytes: buf.length }
}

function walkFilesSorted (absDir, baseDir = absDir, out = []) {
  const entries = fs.readdirSync(absDir, { withFileTypes: true })
    .sort((a, b) => a.name.localeCompare(b.name))
  for (const e of entries) {
    const full = path.join(absDir, e.name)
    if (e.isDirectory()) walkFilesSorted(full, baseDir, out)
    else if (e.isFile()) {
      const rel = path.relative(baseDir, full).split(path.sep).join('/')
      out.push({ rel, full })
    }
  }
  return out
}

function hashDirectory (absDir) {
  const files = walkFilesSorted(absDir)
  const treeHash = crypto.createHash('sha256')
  let totalBytes = 0
  for (const f of files) {
    const { sha256, bytes } = sha256File(f.full)
    totalBytes += bytes
    treeHash.update(`${f.rel}\0${bytes}\0${sha256}\n`)
  }
  return {
    fileCount: files.length,
    bytes: totalBytes,
    sha256: treeHash.digest('hex')
  }
}

function hashDirPackageMeta (absDir) {
  const pkgFiles = []
  function scan (dir, depth) {
    if (depth > 2) return
    const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))
    for (const e of entries) {
      const full = path.join(dir, e.name)
      if (e.isDirectory()) scan(full, depth + 1)
      else if (e.isFile() && (e.name === 'package.json' || e.name.endsWith('.node'))) {
        const rel = path.relative(absDir, full).split(path.sep).join('/')
        pkgFiles.push({ rel, full })
      }
    }
  }
  scan(absDir, 0)
  const h = crypto.createHash('sha256')
  let totalBytes = 0
  for (const f of pkgFiles) {
    const { sha256, bytes } = sha256File(f.full)
    totalBytes += bytes
    h.update(`${f.rel}\0${bytes}\0${sha256}\n`)
  }
  return {
    fileCount: pkgFiles.length,
    bytes: totalBytes,
    sha256: h.digest('hex')
  }
}

function verifyOrBuildCompanionLibs (rootDir, { ensureLibs = true, rebuildLibs = false, skipEsbuildCheck = false } = {}) {
  const entryAbs = path.join(rootDir, 'tools', 'companion-libs-entry.js')
  const outAbs = path.join(rootDir, 'src', 'renderer', 'companion', 'libs.js')
  if (skipEsbuildCheck || !fs.existsSync(entryAbs)) {
    const exists = fs.existsSync(outAbs)
    return { checked: false, exists, exactMatch: null, rebuilt: false }
  }
  const esbuild = require('esbuild')
  const res = esbuild.buildSync({
    entryPoints: [entryAbs],
    bundle: true,
    format: 'iife',
    target: 'chrome120',
    minify: true,
    write: false,
    logLevel: 'silent'
  })
  const expectedBuf = Buffer.from(res.outputFiles[0].contents)
  const expectedSha = sha256Buffer(expectedBuf)
  const exists = fs.existsSync(outAbs)
  if (!exists && ensureLibs) {
    fs.mkdirSync(path.dirname(outAbs), { recursive: true })
    fs.writeFileSync(outAbs, expectedBuf)
    return { checked: true, exists: true, exactMatch: true, rebuilt: true, expectedSha }
  }
  if (!exists) {
    return { checked: true, exists: false, exactMatch: false, rebuilt: false, expectedSha }
  }
  const curSha = sha256File(outAbs).sha256
  if (curSha !== expectedSha && rebuildLibs) {
    fs.writeFileSync(outAbs, expectedBuf)
    return { checked: true, exists: true, exactMatch: true, rebuilt: true, expectedSha }
  }
  return { checked: true, exists: true, exactMatch: curSha === expectedSha, rebuilt: false, expectedSha, actualSha: curSha }
}

function collectBuildInputs (opts = {}) {
  const rootDir = path.resolve(opts.rootDir || DEFAULT_ROOT)
  const cacheRelDir = opts.cacheRelDir || DEFAULT_CACHE_DIR
  const cacheAbsDir = opts.cacheDir ? path.resolve(opts.cacheDir) : path.join(rootDir, cacheRelDir)
  const rules = Array.isArray(opts.rules) ? opts.rules : INPUT_RULES

  const libsCheck = rules.some((r) => r.id === 'companion-renderer-libs')
    ? verifyOrBuildCompanionLibs(rootDir, {
      ensureLibs: opts.ensureLibs !== false,
      rebuildLibs: opts.rebuildLibs === true,
      skipEsbuildCheck: opts.skipEsbuildCheck === true
    })
    : { checked: false, exists: false, exactMatch: null, rebuilt: false }

  const entries = []
  const missingRequired = []
  const missingOptional = []
  const driftErrors = []

  if (libsCheck.checked && libsCheck.exists && libsCheck.exactMatch === false) {
    driftErrors.push('src/renderer/companion/libs.js 与 tools/companion-libs-entry.js 的确定性构建输出不一致')
  }

  for (const rule of rules) {
    const abs = path.join(rootDir, rule.relPath)
    const exists = fs.existsSync(abs)
    if (!exists) {
      if (rule.required) missingRequired.push(rule.relPath)
      else missingOptional.push(rule.relPath)
      entries.push({
        id: rule.id,
        relPath: rule.relPath,
        category: rule.category,
        kind: rule.kind,
        required: !!rule.required,
        privateAsset: !!rule.privateAsset,
        generatedFrom: rule.generatedFrom || null,
        present: false,
        fileCount: 0,
        bytes: 0,
        sha256: null
      })
      continue
    }
    let statInfo
    if (rule.kind === 'file') {
      const { sha256, bytes } = sha256File(abs)
      if (rule.required && bytes === 0) missingRequired.push(rule.relPath)
      statInfo = { fileCount: 1, bytes, sha256 }
    } else if (rule.kind === 'dir-meta') {
      statInfo = hashDirPackageMeta(abs)
      if (rule.required && statInfo.fileCount === 0) missingRequired.push(rule.relPath)
    } else {
      statInfo = hashDirectory(abs)
    }
    entries.push({
      id: rule.id,
      relPath: rule.relPath,
      category: rule.category,
      kind: rule.kind,
      required: !!rule.required,
      privateAsset: !!rule.privateAsset,
      generatedFrom: rule.generatedFrom || null,
      present: true,
      fileCount: statInfo.fileCount,
      bytes: statInfo.bytes,
      sha256: statInfo.sha256
    })
  }

  let lockfileSha256 = null
  const lockAbs = path.join(rootDir, 'package-lock.json')
  if (fs.existsSync(lockAbs)) lockfileSha256 = sha256File(lockAbs).sha256

  const canonicalPayload = JSON.stringify({
    schemaVersion: 1,
    lockfileSha256,
    entries
  })
  const inputsDigest = sha256Buffer(Buffer.from(canonicalPayload, 'utf8'))
  const shortDigest = inputsDigest.slice(0, 12)
  const manifestId = `inputs-${shortDigest}`
  const manifestFileName = `${manifestId}.json`
  const manifestAbsPath = path.join(cacheAbsDir, manifestFileName)
  const manifestRelPath = path.relative(rootDir, manifestAbsPath).split(path.sep).join('/')

  const requiredReady = missingRequired.length === 0 && driftErrors.length === 0

  let reusedCachedManifest = false
  let manifestData = null

  if (opts.writeManifest !== false) {
    fs.mkdirSync(cacheAbsDir, { recursive: true })
    if (fs.existsSync(manifestAbsPath)) {
      try {
        const existing = JSON.parse(fs.readFileSync(manifestAbsPath, 'utf8'))
        if (existing && existing.inputsDigest === inputsDigest) {
          reusedCachedManifest = true
          manifestData = existing
        }
      } catch {}
    }
    if (!manifestData) {
      manifestData = {
        schemaVersion: 1,
        manifestId,
        inputsDigest,
        createdAt: new Date().toISOString(),
        lockfileSha256,
        requiredReady,
        missingRequired,
        missingOptional,
        driftErrors,
        libsVerification: {
          checked: libsCheck.checked,
          exactMatch: libsCheck.exactMatch,
          rebuilt: libsCheck.rebuilt,
          expectedSha: libsCheck.expectedSha || null
        },
        entries
      }
      fs.writeFileSync(manifestAbsPath, JSON.stringify(manifestData, null, 2) + '\n', 'utf8')
    }
    const latestAbs = path.join(cacheAbsDir, 'latest.json')
    let needLatestUpdate = true
    if (fs.existsSync(latestAbs)) {
      try {
        const curLatest = JSON.parse(fs.readFileSync(latestAbs, 'utf8'))
        if (curLatest && curLatest.inputsDigest === inputsDigest) needLatestUpdate = false
      } catch {}
    }
    if (needLatestUpdate) {
      fs.writeFileSync(latestAbs, JSON.stringify({
        manifestId,
        inputsDigest,
        manifestRelPath,
        updatedAt: new Date().toISOString()
      }, null, 2) + '\n', 'utf8')
    }
  } else {
    manifestData = {
      schemaVersion: 1,
      manifestId,
      inputsDigest,
      lockfileSha256,
      requiredReady,
      missingRequired,
      missingOptional,
      driftErrors,
      entries
    }
  }

  return {
    manifestId,
    inputsDigest,
    shortDigest,
    manifestRelPath,
    reusedCachedManifest,
    requiredReady,
    missingRequired,
    missingOptional,
    driftErrors,
    libsCheck,
    manifest: manifestData
  }
}

if (require.main === module) {
  const rebuildLibs = process.argv.includes('--rebuild-libs')
  const res = collectBuildInputs({ rebuildLibs })
  console.log(JSON.stringify({
    manifestId: res.manifestId,
    inputsDigest: res.inputsDigest,
    manifestRelPath: res.manifestRelPath,
    reusedCachedManifest: res.reusedCachedManifest,
    requiredReady: res.requiredReady,
    missingRequired: res.missingRequired,
    missingOptional: res.missingOptional,
    driftErrors: res.driftErrors
  }, null, 2))
  if (!res.requiredReady) process.exit(1)
}

module.exports = {
  INPUT_RULES,
  collectBuildInputs
}
