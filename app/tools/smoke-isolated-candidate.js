'use strict'
/**
 * G1 候选测试包自动隔离启动冒烟执行器（第 5 节 · 自动冒烟启动隔离合同）
 *
 * - 为每次冒烟新建独立 smokeRoot（位于 work/local-delivery-experience-1/smoke/ 下）；
 * - 构造子进程专属最小白名单环境（排除全部真实 provider key/token/凭据/代理与父环境展开，不打印父环境）；
 * - 启动本机回环 HTTP stub 并注入合成测试配置（关闭 TTS、localLlm、自主活动、做梦、电脑画像等），确认 0 真实/stub 模型或 TTS 请求；
 * - 直接启动构建出的 portable 候选包（非 --capture，真实走 whenReady -> datadir.ensureData -> assistant.init -> 隐藏伴侣设置页版本读取）；
 * - 核对 smoke-receipt.json、测试指针、启动 main.log 与 UI #cpBuildInfo 中的 appVersion + buildId + sourceCommit。
 */
const fs = require('node:fs')
const path = require('node:path')
const http = require('node:http')
const { spawn } = require('node:child_process')

const ROOT = path.resolve(__dirname, '..')
const WORK_BASE = path.join(ROOT, 'work', 'local-delivery-experience-1')

function parseArgs (argv) {
  const out = { manifest: '', timeoutMs: 60000 }
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--manifest' && argv[i + 1]) out.manifest = argv[++i]
    else if (argv[i] === '--timeout-ms' && argv[i + 1]) out.timeoutMs = Number(argv[++i]) || 60000
  }
  return out
}

function isInsideSmokeRoot (smokeRootAbs, targetAbs) {
  if (!targetAbs || !path.isAbsolute(targetAbs)) return false
  const p = path.resolve(smokeRootAbs).toLowerCase()
  const c = path.resolve(targetAbs).toLowerCase()
  if (p === c) return true
  const rel = path.relative(p, c)
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel)
}

function cleanPortableTemp (portableTempAbs) {
  const target = path.resolve(portableTempAbs)
  if (path.dirname(target).toLowerCase() !== WORK_BASE.toLowerCase() ||
      !/^portable-temp-[a-z0-9]+$/i.test(path.basename(target))) throw Error('unexpected portable extraction directory')
  if (fs.existsSync(target) && fs.lstatSync(target).isSymbolicLink()) throw Error('linked portable extraction directory')
  fs.rmSync(target, { recursive: true, force: true })
}

function seedSyntheticSmokeConfig (userDataDir, stubUrl) {
  fs.mkdirSync(userDataDir, { recursive: true })
  const mainConfig = {
    version: 6,
    global: {
      obsEnabled: false,
      autoLaunch: false,
      alwaysOnTop: false,
      hotkeyToggle: '',
      hotkeySettings: '',
      hotkeyTalk: '',
      hotkeyType: '',
      companion: {
        localLlmOn: false,
        localLlmUrl: stubUrl,
        ttsMode: 'off',
        readReply: false,
        autoOn: false,
        dreamOn: false,
        studyOn: false,
        studyAutoOn: false,
        pcProfileOn: false,
        keylogOn: false,
        desktopAwarenessTrialOn: false,
        watchOn: false,
        judgeOn: false,
        screenTextOn: false,
        healthOn: false,
        uToolsOn: false,
        gameMode: false,
        gameAutoOn: false
      }
    },
    displays: {}
  }
  fs.writeFileSync(path.join(userDataDir, 'config.json'), JSON.stringify(mainConfig, null, 2), 'utf8')

  const assistantDir = path.join(userDataDir, 'assistant')
  fs.mkdirSync(assistantDir, { recursive: true })
  const assistantConfig = {
    provider: {
      type: 'openai',
      baseUrl: `${stubUrl}/v1`,
      apiKey: '',
      model: 'smoke-stub-offline',
      temperature: null,
      reasoningEffort: 'none'
    },
    currentRole: 'assistant',
    promptCacheLayout: 'legacy'
  }
  fs.writeFileSync(path.join(assistantDir, 'config.json'), JSON.stringify(assistantConfig, null, 2), 'utf8')
}

function buildIsolatedChildEnv (smokeRootAbs, stubUrl, portableTempAbs) {
  const envRoot = path.join(smokeRootAbs, 'child-env')
  const dirs = {
    // Portable candidates unpack under TEMP; keep that path short enough for
    // native packages on Windows systems where long paths are not enabled.
    // This is only the portable executable's code extraction area. The app's
    // own temp/data paths are separately pinned inside smokeRoot by datadir.
    temp: portableTempAbs,
    appdata: path.join(envRoot, 'appdata'),
    localappdata: path.join(envRoot, 'localappdata'),
    profile: path.join(envRoot, 'profile')
  }
  for (const d of Object.values(dirs)) fs.mkdirSync(d, { recursive: true })

  const sysRoot = process.env.SystemRoot || process.env.WINDIR || 'C:\\Windows'
  return {
    SystemRoot: sysRoot,
    WINDIR: sysRoot,
    COMSPEC: process.env.COMSPEC || path.join(sysRoot, 'System32', 'cmd.exe'),
    PATHEXT: '.COM;.EXE;.BAT;.CMD;.VBS;.JS;.WS;.MSC',
    PATH: [path.join(sysRoot, 'System32'), sysRoot, path.join(sysRoot, 'System32', 'Wbem')].join(';'),
    TEMP: dirs.temp,
    TMP: dirs.temp,
    APPDATA: dirs.appdata,
    LOCALAPPDATA: dirs.localappdata,
    USERPROFILE: dirs.profile,
    HOMEDRIVE: path.parse(dirs.profile).root.replace(/\\$/, ''),
    HOMEPATH: dirs.profile.slice(path.parse(dirs.profile).root.replace(/\\$/, '').length) || '\\',
    RYZA_SMOKE_ROOT: smokeRootAbs,
    RYZA_SMOKE_STUB_URL: stubUrl
  }
}

function startLoopbackStub () {
  const hits = []
  const server = http.createServer((req, res) => {
    hits.push({ method: req.method, url: req.url, at: new Date().toISOString() })
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ ok: true, stub: true, data: [] }))
  })
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address()
      resolve({
        url: `http://127.0.0.1:${addr.port}`,
        hits,
        close: () => new Promise((r) => server.close(() => r()))
      })
    })
  })
}

async function main () {
  const args = parseArgs(process.argv.slice(2))
  if (!args.manifest) throw new Error('必须通过 --manifest 指定候选包机器清单路径')
  const manifestAbs = path.resolve(ROOT, args.manifest)
  const pkgManifest = JSON.parse(fs.readFileSync(manifestAbs, 'utf8'))
  const buildId = pkgManifest.buildId
  const appVersion = pkgManifest.appVersion
  const sourceCommit = pkgManifest.sourceCommit
  const portableRel = pkgManifest.artifacts.portableExe.relPath
  const portableAbs = path.join(ROOT, portableRel)
  if (!fs.existsSync(portableAbs)) {
    throw new Error(`便携版候选包不存在：${portableRel}`)
  }

  const runStamp = new Date().toISOString().replace(/[:.]/g, '-')
  const runDir = path.join(WORK_BASE, 'smoke', `${buildId}-${runStamp}`)
  const smokeRootAbs = path.join(runDir, 'smoke-root')
  fs.mkdirSync(smokeRootAbs, { recursive: true })
  const portableTempAbs = fs.mkdtempSync(path.join(WORK_BASE, 'portable-temp-'))

  const stub = await startLoopbackStub()
  const childEnv = buildIsolatedChildEnv(smokeRootAbs, stub.url, portableTempAbs)
  seedSyntheticSmokeConfig(path.join(smokeRootAbs, 'userData'), stub.url)

  const receiptAbs = path.join(smokeRootAbs, 'smoke-receipt.json')
  const cliArgs = [
    `--ryza-smoke-root=${smokeRootAbs}`,
    `--ryza-smoke-stub=${stub.url}`,
    `--ryza-smoke-receipt=${receiptAbs}`
  ]

  let stdout = ''
  let stderr = ''
  let timedOut = false

  const exitResult = await new Promise((resolve, reject) => {
    const child = spawn(portableAbs, cliArgs, {
      cwd: smokeRootAbs,
      env: childEnv,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe']
    })
    const timer = setTimeout(() => {
      timedOut = true
      try { child.kill() } catch {}
    }, args.timeoutMs)

    child.stdout.on('data', (d) => { stdout += d.toString('utf8') })
    child.stderr.on('data', (d) => { stderr += d.toString('utf8') })
    child.once('error', (err) => {
      clearTimeout(timer)
      reject(err)
    })
    child.once('close', (code, signal) => {
      clearTimeout(timer)
      resolve({ code, signal })
    })
  }).finally(async () => {
    // Persist failure evidence even when startup or cleanup throws.
    fs.writeFileSync(path.join(runDir, 'child.stdout.log'), stdout, 'utf8')
    fs.writeFileSync(path.join(runDir, 'child.stderr.log'), stderr, 'utf8')
    // The portable executable extracts native modules under TEMP.  Remove
    // this run's private extraction root after the child has fully exited;
    // retain the smoke root, stdout/stderr and receipt for audit evidence.
    try { await stub.close() } finally { cleanPortableTemp(portableTempAbs) }
  })

  if (timedOut) throw new Error(`隔离冒烟超时 (${args.timeoutMs}ms)`)
  if (exitResult.code !== 0) {
    throw new Error(`隔离冒烟进程非零退出: code=${exitResult.code} signal=${exitResult.signal}`)
  }
  if (!fs.existsSync(receiptAbs)) {
    throw new Error(`隔离冒烟未生成启动回执: ${path.relative(ROOT, receiptAbs)}`)
  }

  const receipt = JSON.parse(fs.readFileSync(receiptAbs, 'utf8'))
  const expectedPtr = path.join(fs.realpathSync(smokeRootAbs), 'appData', 'ryza-assistant-app', 'data-root.json')
  const mainLogAbs = path.join(smokeRootAbs, 'userData', 'logs', 'main.log')
  const mainLogText = fs.existsSync(mainLogAbs) ? fs.readFileSync(mainLogAbs, 'utf8') : ''

  const modelInferenceHits = stub.hits.filter((h) =>
    h.method !== 'GET' || /(?:chat\/completions|completions|responses|messages|generate)/i.test(String(h.url || ''))
  ).filter((h) => !/(?:\/tts|\/audio\/speech)/i.test(String(h.url || '')))
  const ttsHits = stub.hits.filter((h) => /(?:\/tts|\/audio\/speech)/i.test(String(h.url || '')))
  const readOnlyProbeHits = stub.hits.filter((h) =>
    h.method === 'GET' && /^\/(?:v1\/)?models(?:\?|$)/i.test(String(h.url || ''))
  )

  const assertions = {
    exitZero: exitResult.code === 0,
    packagedTrue: receipt.buildInfo && receipt.buildInfo.packaged === true,
    versionMatches: receipt.buildInfo && receipt.buildInfo.appVersion === appVersion,
    buildIdMatches: receipt.buildInfo && receipt.buildInfo.buildId === buildId,
    commitMatches: receipt.buildInfo && receipt.buildInfo.sourceCommit === sourceCommit,
    allPathsInsideSmokeRoot: Object.values(receipt.paths || {}).every((p) => isInsideSmokeRoot(smokeRootAbs, p)),
    pointerExactMatch: path.resolve(receipt.paths.pointerFile).toLowerCase() === path.resolve(expectedPtr).toLowerCase(),
    pointerFileExists: fs.existsSync(expectedPtr),
    pointerEntriesInsideSmokeRoot: receipt.pointerState && receipt.pointerState.allInsideSmokeRoot === true,
    ensureDataExecutedIsolated: receipt.ensureData && receipt.ensureData.executed === true &&
      receipt.ensureData.smokeIsolated === true &&
      receipt.ensureData.inheritancePolicy === 'disabled-in-smoke-isolation' &&
      receipt.ensureData.legacyScanned === false &&
      receipt.ensureData.inherited === false,
    zeroModelInferenceHits: modelInferenceHits.length === 0,
    zeroTtsHits: ttsHits.length === 0,
    onlyExpectedStubProbes: stub.hits.length === readOnlyProbeHits.length,
    zeroBlockedExternalRequests: receipt.network && receipt.network.blockedExternalRequests === 0,
    noMemoryWorkspaceInitError: !mainLogText.includes('记忆工作区初始化失败'),
    mainLogHasIdentity: mainLogText.includes(`appVersion=${appVersion}`) &&
      mainLogText.includes(`buildId=${buildId}`) &&
      mainLogText.includes(`commit=${sourceCommit}`),
    uiDomHasIdentity: receipt.uiVersionCheck &&
      receipt.uiVersionCheck.loaded === true &&
      String(receipt.uiVersionCheck.renderedBuildInfoText || '').includes(appVersion) &&
      String(receipt.uiVersionCheck.renderedBuildInfoText || '').includes(buildId) &&
      String(receipt.uiVersionCheck.renderedBuildInfoText || '').includes(sourceCommit),
    realOverlayNativeCyclePassed: receipt.overlayNativeCycleCheck &&
      receipt.overlayNativeCycleCheck.supported === true &&
      receipt.overlayNativeCycleCheck.passed === true
  }

  const failedAssertions = Object.entries(assertions).filter(([, ok]) => !ok).map(([k]) => k)
  const summary = {
    schemaVersion: 1,
    at: new Date().toISOString(),
    passed: failedAssertions.length === 0,
    failedAssertions,
    buildId,
    appVersion,
    sourceCommit,
    portableExe: portableRel,
    smokeInterface: '--ryza-smoke-root',
    childEnvKeys: Object.keys(childEnv).sort(),
    smokeRootRel: path.relative(ROOT, smokeRootAbs).split(path.sep).join('/'),
    receiptRel: path.relative(ROOT, receiptAbs).split(path.sep).join('/'),
    stubHitCount: stub.hits.length,
    stubHits: stub.hits,
    modelInferenceHitCount: modelInferenceHits.length,
    ttsHitCount: ttsHits.length,
    readOnlyProbeHitCount: readOnlyProbeHits.length,
    assertions,
    receiptSnapshot: receipt
  }

  const summaryRel = `work/local-delivery-experience-1/smoke/${buildId}-${runStamp}-summary.json`
  fs.writeFileSync(path.join(ROOT, summaryRel), JSON.stringify(summary, null, 2) + '\n', 'utf8')
  const latestSummaryRel = `work/local-delivery-experience-1/smoke/${buildId}-latest-summary.json`
  fs.writeFileSync(path.join(ROOT, latestSummaryRel), JSON.stringify(summary, null, 2) + '\n', 'utf8')

  console.log(JSON.stringify({
    passed: summary.passed,
    failedAssertions,
    buildId,
    summaryRel,
    uiRenderedBuildInfo: receipt.uiVersionCheck && receipt.uiVersionCheck.renderedBuildInfoText
  }, null, 2))

  if (!summary.passed) process.exit(1)
}

if (require.main === module) {
  main().catch((err) => {
    console.error('[smoke-isolated-candidate] 失败:', err && (err.stack || err.message))
    process.exit(1)
  })
}
