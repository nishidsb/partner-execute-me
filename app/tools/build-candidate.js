'use strict'
/**
 * 本地候选测试包构建与唯一构建身份封版脚本（G0 / 3.3 & G1）
 *
 * 流程合同：
 * 1. 核对 Git HEAD 与工作区干净状态（首个及正式候选包拒绝 sourceDirty=true，拒绝遗漏未跟踪生产源码）。
 * 2. 核对当前源码 commit 已存在通过的 checks 记录（work/local-delivery-experience-1/checks/<commit>.json）。
 * 3. 调用 tools/build-inputs.js 核对必需构建输入并取得内容寻址 inputsDigest。
 * 4. 生成唯一 buildId = <appVersion>-g<shortCommit>-in<inputs8>-b<seq>，不覆盖既有候选目录或同名 tag。
 * 5. 在已忽略 staging 目录写入 build-info.json 与 builder-config.json，不改动任何受管源码。
 * 6. 执行本地 electron-builder 打包 Windows x64 portable（或指定 target）。
 * 7. 构建后立即复查 Git HEAD 与工作区仍干净；若构建期间受管文件变化则中止封版、不打 tag。
 * 8. 从产物 app.asar 直接读取 build-info.json 与 package.json 复核嵌入身份，生成机器清单并创建不可移动 annotated tag。
 */
const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')
const { execFileSync } = require('node:child_process')
const asar = require('@electron/asar')
const { collectBuildInputs } = require('./build-inputs')

const ROOT = path.resolve(__dirname, '..')
const WORK_BASE = path.join(ROOT, 'work', 'local-delivery-experience-1')

function git (args) {
  return execFileSync('git', args, { cwd: ROOT, encoding: 'utf8', windowsHide: true }).trim()
}

function sha256File (absPath) {
  const buf = fs.readFileSync(absPath)
  return {
    sha256: crypto.createHash('sha256').update(buf).digest('hex'),
    bytes: buf.length
  }
}

function parseArgs (argv) {
  const out = { target: 'portable', arch: 'x64', stage: 'candidate' }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--stage' && argv[i + 1]) out.stage = argv[++i]
    else if (a === '--target' && argv[i + 1]) out.target = argv[++i]
  }
  return out
}

function getRepoStatus () {
  const head = git(['rev-parse', 'HEAD'])
  const shortCommit = head.slice(0, 7)
  const porcelain = git(['status', '--porcelain'])
  const dirtyLines = porcelain ? porcelain.split(/\r?\n/).filter(Boolean) : []
  return {
    sourceCommit: head,
    shortCommit,
    sourceDirty: dirtyLines.length > 0,
    dirtyLines
  }
}

function nextBuildSequence () {
  fs.mkdirSync(WORK_BASE, { recursive: true })
  const regPath = path.join(WORK_BASE, 'build-registry.json')
  let reg = { lastSeq: 0, builds: [] }
  if (fs.existsSync(regPath)) {
    try { reg = JSON.parse(fs.readFileSync(regPath, 'utf8')) } catch {}
  }
  let maxSeq = Number(reg.lastSeq) || 0
  const tagsRaw = git(['tag', '-l', 'build/*'])
  for (const t of tagsRaw.split(/\r?\n/).filter(Boolean)) {
    const m = t.match(/-b(\d+)$/)
    if (m) maxSeq = Math.max(maxSeq, Number(m[1]))
  }
  const distDir = path.join(ROOT, 'dist')
  if (fs.existsSync(distDir)) {
    for (const d of fs.readdirSync(distDir)) {
      const m = d.match(/-b(\d+)$/)
      if (m) maxSeq = Math.max(maxSeq, Number(m[1]))
    }
  }
  const seq = maxSeq + 1
  return { seq, regPath, reg }
}

function extractAsarJson (asarPath, innerName) {
  for (const cand of [innerName, '\\' + innerName, '/' + innerName]) {
    try {
      const txt = asar.extractFile(asarPath, cand).toString('utf8')
      return JSON.parse(txt)
    } catch {}
  }
  throw new Error(`无法从 ${path.relative(ROOT, asarPath)} 提取 ${innerName}`)
}

function main () {
  const args = parseArgs(process.argv.slice(2))
  const preStatus = getRepoStatus()
  if (preStatus.sourceDirty) {
    throw new Error(`拒绝 dirty 构建：工作区存在未提交改动或未跟踪生产文件：\n${preStatus.dirtyLines.join('\n')}`)
  }

  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'))
  const lockRaw = fs.readFileSync(path.join(ROOT, 'package-lock.json'))
  const lockJson = JSON.parse(lockRaw.toString('utf8'))
  const lockSha256 = crypto.createHash('sha256').update(lockRaw).digest('hex')
  const appVersion = String(pkg.version || '').trim()
  if (!appVersion || appVersion === '0.98.52') {
    throw new Error(`候选包必须使用新的未占用版本号（当前 package.json 仍为 ${appVersion || '空'}）`)
  }

  const checksRel = path.join('work', 'local-delivery-experience-1', 'checks', `${preStatus.sourceCommit}.json`).split(path.sep).join('/')
  const checksAbs = path.join(ROOT, checksRel)
  if (!fs.existsSync(checksAbs)) {
    throw new Error(`缺少当前 commit (${preStatus.sourceCommit}) 的 checks 记录：${checksRel}`)
  }
  const checksRecord = JSON.parse(fs.readFileSync(checksAbs, 'utf8'))
  if (!checksRecord || checksRecord.commit !== preStatus.sourceCommit || checksRecord.passed !== true) {
    throw new Error(`当前 commit (${preStatus.sourceCommit}) 的 checks 记录未通过或 commit 不匹配`)
  }

  const inputsRes = collectBuildInputs({ rootDir: ROOT, ensureLibs: true })
  if (!inputsRes.requiredReady) {
    throw new Error(`构建必需输入未就绪：missing=${inputsRes.missingRequired.join(',')} drift=${inputsRes.driftErrors.join(';')}`)
  }

  const { seq, regPath, reg } = nextBuildSequence()
  const seqTag = 'b' + String(seq).padStart(2, '0')
  const inTag = 'in' + inputsRes.inputsDigest.slice(0, 8)
  const buildId = `${appVersion}-g${preStatus.shortCommit}-${inTag}-${seqTag}`
  const gitTag = `build/${buildId}`

  const existingTag = git(['tag', '-l', gitTag])
  if (existingTag) throw new Error(`Tag 已存在，拒绝覆盖：${gitTag}`)

  const outRelDir = `dist/${buildId}`
  const outAbsDir = path.join(ROOT, 'dist', buildId)
  if (fs.existsSync(outAbsDir)) {
    throw new Error(`输出目录已存在，拒绝覆盖旧候选：${outRelDir}`)
  }

  const stagingRelDir = `work/local-delivery-experience-1/staging/${buildId}`
  const stagingAbsDir = path.join(ROOT, 'work', 'local-delivery-experience-1', 'staging', buildId)
  fs.mkdirSync(stagingAbsDir, { recursive: true })

  const electronPkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'node_modules', 'electron', 'package.json'), 'utf8'))
  const builderPkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'node_modules', 'electron-builder', 'package.json'), 'utf8'))
  const builderCliRel = 'node_modules/electron-builder/cli.js'
  const buildCommand = `node ${builderCliRel} --config ${stagingRelDir}/builder-config.json --win ${args.target} --${args.arch} --publish never`
  const builtAt = new Date().toISOString()

  const generatedEntries = (inputsRes.manifest.entries || [])
    .filter((e) => Array.isArray(e.generatedFrom) && e.generatedFrom.length > 0)
    .map((e) => ({
      id: e.id,
      relPath: e.relPath,
      sha256: e.sha256,
      bytes: e.bytes,
      generatedFrom: e.generatedFrom
    }))

  const buildInfo = {
    schemaVersion: 1,
    stage: args.stage,
    appVersion,
    buildId,
    sourceCommit: preStatus.sourceCommit,
    shortCommit: preStatus.shortCommit,
    sourceDirty: false,
    builtAt,
    target: `win-${args.target}`,
    arch: args.arch,
    lockfile: {
      path: 'package-lock.json',
      lockfileVersion: lockJson.lockfileVersion || null,
      packageVersion: lockJson.version || null,
      sha256: lockSha256
    },
    toolchain: {
      buildCommand,
      nodeVersion: process.version,
      electronVersion: electronPkg.version,
      electronBuilderVersion: builderPkg.version
    },
    inputs: {
      manifestId: inputsRes.manifestId,
      inputsDigest: inputsRes.inputsDigest,
      manifestRelPath: inputsRes.manifestRelPath,
      reusedCachedManifest: inputsRes.reusedCachedManifest,
      requiredReady: inputsRes.requiredReady,
      missingOptional: inputsRes.missingOptional,
      generatedArtifacts: generatedEntries
    },
    checks: {
      commit: checksRecord.commit,
      riskLevel: checksRecord.riskLevel || 'M',
      passed: checksRecord.passed === true,
      recordRelPath: checksRel,
      commands: Array.isArray(checksRecord.commands)
        ? checksRecord.commands.map((c) => ({ cmd: c.cmd, exitCode: c.exitCode, status: c.status }))
        : []
    }
  }

  const buildInfoAbs = path.join(stagingAbsDir, 'build-info.json')
  fs.writeFileSync(buildInfoAbs, JSON.stringify(buildInfo, null, 2) + '\n', 'utf8')

  const baseBuildCfg = JSON.parse(JSON.stringify(pkg.build || {}))
  const builderConfig = {
    ...baseBuildCfg,
    extraMetadata: {
      version: appVersion
    },
    directories: {
      ...(baseBuildCfg.directories || {}),
      output: outRelDir
    },
    files: [
      ...(Array.isArray(baseBuildCfg.files) ? baseBuildCfg.files : ['src/**/*', 'resources/**/*']),
      {
        from: stagingRelDir,
        to: '.',
        filter: ['build-info.json']
      }
    ],
    portable: {
      ...(baseBuildCfg.portable || {}),
      artifactName: `Partner.execute(me);-Portable-${buildId}.\${ext}`
    }
  }

  const builderConfigAbs = path.join(stagingAbsDir, 'builder-config.json')
  fs.writeFileSync(builderConfigAbs, JSON.stringify(builderConfig, null, 2) + '\n', 'utf8')

  console.log(`[build-candidate] 开始打包 buildId=${buildId} commit=${preStatus.sourceCommit}`)
  execFileSync(
    process.execPath,
    [
      path.join(ROOT, 'node_modules', 'electron-builder', 'cli.js'),
      '--config',
      `${stagingRelDir}/builder-config.json`,
      '--win',
      args.target,
      `--${args.arch}`,
      '--publish',
      'never'
    ],
    {
      cwd: ROOT,
      stdio: 'inherit',
      windowsHide: true
    }
  )

  const postStatus = getRepoStatus()
  if (postStatus.sourceCommit !== preStatus.sourceCommit || postStatus.sourceDirty) {
    throw new Error(
      `构建期间受管源码发生变化，中止封版且不打 tag！postCommit=${postStatus.sourceCommit} dirty=${postStatus.dirtyLines.join(';')}`
    )
  }

  const asarAbs = path.join(outAbsDir, 'win-unpacked', 'resources', 'app.asar')
  const unpackedAbs = path.join(outAbsDir, 'win-unpacked', 'resources', 'app.asar.unpacked')
  const portableExeName = `Partner.execute(me);-Portable-${buildId}.exe`
  const portableExeAbs = path.join(outAbsDir, portableExeName)

  if (!fs.existsSync(asarAbs)) throw new Error(`未找到打包产物 app.asar：${outRelDir}/win-unpacked/resources/app.asar`)
  if (!fs.existsSync(unpackedAbs)) throw new Error(`未找到 asarUnpack 目录：${outRelDir}/win-unpacked/resources/app.asar.unpacked`)
  if (!fs.existsSync(portableExeAbs)) throw new Error(`未找到便携版产物：${outRelDir}/${portableExeName}`)

  const embeddedBuildInfo = extractAsarJson(asarAbs, 'build-info.json')
  const embeddedPkg = extractAsarJson(asarAbs, 'package.json')
  if (
    embeddedBuildInfo.buildId !== buildId ||
    embeddedBuildInfo.sourceCommit !== preStatus.sourceCommit ||
    embeddedBuildInfo.sourceDirty !== false ||
    embeddedPkg.version !== appVersion
  ) {
    throw new Error('包内嵌入的 build-info.json 或 package.json 与本次构建身份不一致')
  }

  const asarDigest = sha256File(asarAbs)
  const exeDigest = sha256File(portableExeAbs)

  const tagMessage = [
    `Build candidate ${buildId}`,
    `appVersion: ${appVersion}`,
    `stage: ${args.stage}`,
    `sourceCommit: ${preStatus.sourceCommit}`,
    `inputsDigest: ${inputsRes.inputsDigest}`,
    `portableExe: ${outRelDir}/${portableExeName}`,
    `portableExeSha256: ${exeDigest.sha256}`
  ].join('\n')

  git(['tag', '-a', gitTag, preStatus.sourceCommit, '-m', tagMessage])

  const pkgManifestDir = path.join(WORK_BASE, 'packages')
  fs.mkdirSync(pkgManifestDir, { recursive: true })
  const pkgManifestRel = `work/local-delivery-experience-1/packages/${buildId}.json`
  const pkgManifest = {
    schemaVersion: 1,
    stage: args.stage,
    appVersion,
    buildId,
    gitTag,
    sourceCommit: preStatus.sourceCommit,
    sourceDirty: false,
    builtAt,
    checksRecord: checksRel,
    inputsManifest: inputsRes.manifestRelPath,
    inputsDigest: inputsRes.inputsDigest,
    artifacts: {
      outputDir: outRelDir,
      portableExe: {
        relPath: `${outRelDir}/${portableExeName}`,
        bytes: exeDigest.bytes,
        sha256: exeDigest.sha256
      },
      appAsar: {
        relPath: `${outRelDir}/win-unpacked/resources/app.asar`,
        bytes: asarDigest.bytes,
        sha256: asarDigest.sha256
      },
      unpackedExecutable: `${outRelDir}/win-unpacked/Partner.execute(me);.exe`
    },
    embeddedVerification: {
      verifiedFromAsar: true,
      appVersion: embeddedBuildInfo.appVersion,
      buildId: embeddedBuildInfo.buildId,
      sourceCommit: embeddedBuildInfo.sourceCommit,
      sourceDirty: embeddedBuildInfo.sourceDirty
    }
  }
  fs.writeFileSync(path.join(ROOT, pkgManifestRel), JSON.stringify(pkgManifest, null, 2) + '\n', 'utf8')

  reg.lastSeq = seq
  reg.builds = Array.isArray(reg.builds) ? reg.builds : []
  reg.builds.push({
    seq,
    stage: args.stage,
    appVersion,
    buildId,
    gitTag,
    sourceCommit: preStatus.sourceCommit,
    inputsDigest: inputsRes.inputsDigest,
    builtAt,
    packageManifest: pkgManifestRel
  })
  fs.writeFileSync(regPath, JSON.stringify(reg, null, 2) + '\n', 'utf8')

  console.log(JSON.stringify({
    ok: true,
    buildId,
    gitTag,
    sourceCommit: preStatus.sourceCommit,
    portableExe: pkgManifest.artifacts.portableExe,
    packageManifest: pkgManifestRel
  }, null, 2))
}

if (require.main === module) {
  try {
    main()
  } catch (err) {
    console.error('[build-candidate] 失败:', err && (err.stack || err.message))
    process.exit(1)
  }
}
