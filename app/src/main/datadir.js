'use strict'
/**
 * 数据目录：便携隔离 + 继承询问（0.19.0） + 显式启动隔离冒烟合同（G1）
 *
 * 正常运行解析优先级（从高到低，默认关闭冒烟隔离）：
 *   1. 便携版：electron-builder 的 portable target 会注入 PORTABLE_EXECUTABLE_DIR，
 *      数据落在 <程序所在目录>/data（连同程序一起拷走就是另一只，互不影响）
 *   2. 指针文件里记录的目录（用户上次「更换数据目录」的选择，跨启动有效）
 *   3. 默认 %APPDATA%/ryza-assistant-app
 *
 * 显式自动冒烟隔离接口（默认关闭，仅在显式传入 --ryza-smoke-root=<绝对路径> 或 RYZA_SMOKE_ROOT 时启用）：
 *   - 必须在首次数据根/配置读取、applyRoot、store/companion 初始化、单实例锁与会话创建前调用 applySmokeIsolation；
 *   - 将 appData、userData、sessionData、logs、temp、crashDumps、cache 全部锚定在本次 smokeRoot 内；
 *   - 基于 appData 派生的指针精确落在 <smokeRoot>/appData/ryza-assistant-app/data-root.json；
 *   - portable 的 PORTABLE_EXECUTABLE_DIR 在隔离模式下也被 smokeRoot/userData 接管，不外溢；
 *   - 访问紧前规范化核对边界与符号链接/目录联接逃逸，越界立即致命终止（fatalSmokeIsolation=true），不读不退不迁移；
 *   - ensureData 在隔离模式下只读写测试指针，显式关闭旧目录扫描、继承弹窗与 copyData。
 */
const fs = require('node:fs')
const path = require('node:path')

const APP_DIR_NAME = 'ryza-assistant-app'
const POINTER_NAME = 'data-root.json'
const MAX_KNOWN = 10

/** 复制数据时跳过的东西：都能重建，且往往几百 MB～几 GB（venv / 模型 / 缩略图缓存） */
const COPY_SKIP = [
  path.join('cache'),
  path.join('logs'),
  path.join('bili-duty', '.venv'),
  path.join('bili-duty', 'models'),
  path.join('bili-duty', 'asr'),
  path.join('companion', 'tts'),
  path.join('Crashpad')
]

let activeSmoke = null

function parseArgValue (argv, prefix) {
  if (!Array.isArray(argv)) return ''
  for (let i = 0; i < argv.length; i++) {
    const a = String(argv[i] || '')
    if (a.startsWith(prefix + '=')) return a.slice(prefix.length + 1).trim()
    if (a === prefix && typeof argv[i + 1] === 'string') return argv[i + 1].trim()
  }
  return ''
}

function parseSmokeArgs ({ argv, env } = {}) {
  const args = Array.isArray(argv) ? argv : process.argv
  const e = env || process.env
  const smokeRoot = parseArgValue(args, '--ryza-smoke-root') || String(e.RYZA_SMOKE_ROOT || '').trim()
  const stubUrl = parseArgValue(args, '--ryza-smoke-stub') || String(e.RYZA_SMOKE_STUB_URL || '').trim()
  const receiptPath = parseArgValue(args, '--ryza-smoke-receipt') || String(e.RYZA_SMOKE_RECEIPT || '').trim()
  return {
    enabled: smokeRoot.length > 0,
    smokeRoot,
    stubUrl,
    receiptPath
  }
}

function isSubOrEqualWinAware (parentAbs, childAbs) {
  const p = process.platform === 'win32' ? path.resolve(parentAbs).toLowerCase() : path.resolve(parentAbs)
  const c = process.platform === 'win32' ? path.resolve(childAbs).toLowerCase() : path.resolve(childAbs)
  if (p === c) return true
  const rel = path.relative(p, c)
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel)
}

function isStrictSubpathWinAware (parentAbs, childAbs) {
  const p = process.platform === 'win32' ? path.resolve(parentAbs).toLowerCase() : path.resolve(parentAbs)
  const c = process.platform === 'win32' ? path.resolve(childAbs).toLowerCase() : path.resolve(childAbs)
  if (p === c) return false
  const rel = path.relative(p, c)
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel)
}

function failSmoke (smokeState, message) {
  const err = new Error('[smoke-isolation] ' + message)
  err.code = 'SMOKE_ISOLATION_VIOLATION'
  err.fatalSmokeIsolation = true
  const stopper = smokeState && typeof smokeState.stopProcess === 'function'
    ? smokeState.stopProcess
    : (code) => { process.exit(code) }
  stopper(1, err)
  throw err
}

function assertNotSymlinkChain (rootAbs, targetAbs, smokeState, label) {
  const resolvedTarget = path.resolve(targetAbs)
  const rel = path.relative(rootAbs, resolvedTarget)
  if (rel.startsWith('..') || path.isAbsolute(rel)) return
  const parts = rel ? rel.split(path.sep).filter(Boolean) : []
  let cur = rootAbs
  if (fs.existsSync(cur)) {
    const st = fs.lstatSync(cur)
    if (st.isSymbolicLink()) {
      failSmoke(smokeState, `${label}: smokeRoot 本身不得为符号链接或目录联接 (${cur})`)
    }
  }
  for (const seg of parts) {
    cur = path.join(cur, seg)
    if (!fs.existsSync(cur)) break
    const st = fs.lstatSync(cur)
    if (st.isSymbolicLink()) {
      failSmoke(smokeState, `${label}: 检测到符号链接/联接逃逸风险 (${cur})`)
    }
  }
}

function resolveCanonicalTarget (targetPath) {
  const abs = path.resolve(String(targetPath || ''))
  const tail = []
  let cur = abs
  while (!fs.existsSync(cur)) {
    const parent = path.dirname(cur)
    if (parent === cur) break
    tail.unshift(path.basename(cur))
    cur = parent
  }
  const realBase = fs.existsSync(cur) ? fs.realpathSync(cur) : cur
  return tail.length ? path.join(realBase, ...tail) : realBase
}

function assertSmokeBoundary (targetPath, label, opts = {}) {
  const st = opts.smokeState || activeSmoke
  if (!st || !st.enabled) return
  if (typeof targetPath !== 'string' || !targetPath.trim() || !path.isAbsolute(targetPath)) {
    failSmoke(st, `${label}: 路径必须为非空绝对路径 (${String(targetPath)})`)
  }
  assertNotSymlinkChain(st.smokeRootReal, targetPath, st, label)
  const canonical = resolveCanonicalTarget(targetPath)
  const inside = opts.allowRoot
    ? isSubOrEqualWinAware(st.smokeRootReal, canonical)
    : isStrictSubpathWinAware(st.smokeRootReal, canonical)
  if (!inside) {
    failSmoke(st, `${label}: 路径越出 smokeRoot (${canonical} 不属于 ${st.smokeRootReal})`)
  }
  for (const forbidden of st.forbiddenRoots) {
    if (isSubOrEqualWinAware(forbidden, canonical)) {
      failSmoke(st, `${label}: 路径落入被禁止的正式资料目录 (${canonical})`)
    }
  }
}

function verifySmokeAppPaths (app, smokeState = activeSmoke) {
  if (!smokeState || !smokeState.enabled) return
  const keys = ['appData', 'userData']
  for (const optKey of ['sessionData', 'logs', 'temp', 'crashDumps']) {
    if (smokeState.appliedKeys.includes(optKey)) keys.push(optKey)
  }
  for (const k of keys) {
    let val = ''
    try { val = app.getPath(k) } catch (e) {
      failSmoke(smokeState, `读取 app.getPath('${k}') 失败: ${e && e.message}`)
    }
    assertSmokeBoundary(val, `app.getPath(${k})`, { smokeState })
  }
  const ptrFile = pointerFileOf(app)
  assertSmokeBoundary(ptrFile, 'pointerFileOf(app)', { smokeState })
  const expectedPtr = path.join(smokeState.paths.appData, APP_DIR_NAME, POINTER_NAME)
  const actualPtrReal = resolveCanonicalTarget(ptrFile)
  const expectedPtrReal = resolveCanonicalTarget(expectedPtr)
  if (!isSubOrEqualWinAware(expectedPtrReal, actualPtrReal) || !isSubOrEqualWinAware(actualPtrReal, expectedPtrReal)) {
    failSmoke(smokeState, `派生指针路径不等于预期测试指针 (${actualPtrReal} !== ${expectedPtrReal})`)
  }
}

/**
 * 在首次数据根/配置访问、applyRoot、store/companion 加载和单实例锁之前调用。
 * 未启用冒烟模式时重置 activeSmoke 并立即返回 { enabled: false }。
 */
function applySmokeIsolation ({ app, argv, env, forbiddenRoots = [], stopProcess } = {}) {
  const parsed = parseSmokeArgs({ argv, env })
  if (!parsed.enabled) {
    activeSmoke = null
    return { enabled: false }
  }
  const bootState = {
    enabled: true,
    smokeRootReal: '',
    forbiddenRoots: [],
    appliedKeys: [],
    paths: {},
    stopProcess: typeof stopProcess === 'function' ? stopProcess : (code) => { process.exit(code) }
  }

  if (!path.isAbsolute(parsed.smokeRoot)) {
    failSmoke(bootState, `--ryza-smoke-root 必须为绝对路径: ${parsed.smokeRoot}`)
  }
  const rawResolved = path.resolve(parsed.smokeRoot)
  if (path.dirname(rawResolved) === rawResolved) {
    failSmoke(bootState, `--ryza-smoke-root 不得为磁盘根目录: ${rawResolved}`)
  }

  const collectedForbidden = []
  for (const f of forbiddenRoots) {
    if (typeof f === 'string' && f.trim() && path.isAbsolute(f)) {
      collectedForbidden.push(path.resolve(f))
    }
  }
  // 仅通过纯内存 path.resolve 记录原 appData 下的正式路径前缀用于拒绝重叠，绝不对正式目录或 data-root.json 作任何 existsSync/realpath/read
  try {
    const preAppData = app && typeof app.getPath === 'function' ? app.getPath('appData') : ''
    if (preAppData && path.isAbsolute(preAppData)) {
      const candidateFormal = path.resolve(path.join(preAppData, APP_DIR_NAME))
      if (!isSubOrEqualWinAware(rawResolved, candidateFormal)) {
        collectedForbidden.push(candidateFormal)
      }
    }
  } catch {}
  bootState.forbiddenRoots = collectedForbidden

  for (const f of bootState.forbiddenRoots) {
    if (isSubOrEqualWinAware(f, rawResolved) || isSubOrEqualWinAware(rawResolved, f)) {
      failSmoke(bootState, `smokeRoot 不得与正式资料目录重叠 (${rawResolved} vs ${f})`)
    }
  }

  if (fs.existsSync(rawResolved)) {
    const st = fs.lstatSync(rawResolved)
    if (st.isSymbolicLink()) {
      failSmoke(bootState, `smokeRoot 不得为符号链接或联接 (${rawResolved})`)
    }
  } else {
    fs.mkdirSync(rawResolved, { recursive: true })
  }
  bootState.smokeRootReal = fs.realpathSync(rawResolved)

  const paths = {
    smokeRoot: bootState.smokeRootReal,
    appData: path.join(bootState.smokeRootReal, 'appData'),
    userData: path.join(bootState.smokeRootReal, 'userData'),
    sessionData: path.join(bootState.smokeRootReal, 'sessionData'),
    logs: path.join(bootState.smokeRootReal, 'logs'),
    cache: path.join(bootState.smokeRootReal, 'cache'),
    temp: path.join(bootState.smokeRootReal, 'temp'),
    crashDumps: path.join(bootState.smokeRootReal, 'crashDumps')
  }
  bootState.paths = paths

  for (const [k, p] of Object.entries(paths)) {
    if (k === 'smokeRoot') continue
    assertSmokeBoundary(p, `init.${k}`, { smokeState: bootState })
    fs.mkdirSync(p, { recursive: true })
    assertSmokeBoundary(p, `created.${k}`, { smokeState: bootState })
  }

  const settable = [
    ['appData', paths.appData, true],
    ['userData', paths.userData, true],
    ['sessionData', paths.sessionData, false],
    ['logs', paths.logs, false],
    ['temp', paths.temp, false],
    ['crashDumps', paths.crashDumps, false]
  ]
  for (const [key, target, required] of settable) {
    try {
      app.setPath(key, target)
      bootState.appliedKeys.push(key)
    } catch (e) {
      if (required) failSmoke(bootState, `app.setPath('${key}') 失败: ${e && e.message}`)
    }
  }
  try {
    if (app && app.commandLine && typeof app.commandLine.appendSwitch === 'function') {
      app.commandLine.appendSwitch('disk-cache-dir', paths.cache)
    }
  } catch {}

  const receiptPath = parsed.receiptPath
    ? path.resolve(parsed.receiptPath)
    : path.join(bootState.smokeRootReal, 'smoke-receipt.json')
  assertSmokeBoundary(receiptPath, 'smoke.receiptPath', { smokeState: bootState })

  verifySmokeAppPaths(app, bootState)

  activeSmoke = Object.freeze({
    enabled: true,
    interface: '--ryza-smoke-root',
    smokeRootReal: bootState.smokeRootReal,
    forbiddenRoots: Object.freeze([...bootState.forbiddenRoots]),
    appliedKeys: Object.freeze([...bootState.appliedKeys]),
    paths: Object.freeze({
      ...paths,
      pointerFile: path.join(paths.appData, APP_DIR_NAME, POINTER_NAME),
      receiptPath
    }),
    stubUrl: parsed.stubUrl || '',
    stopProcess: bootState.stopProcess,
    networkStats: {
      blockedExternalRequests: 0,
      allowedLoopbackRequests: 0,
      blockedUrls: []
    }
  })
  return activeSmoke
}

function getSmokeState () {
  return activeSmoke
}

function appDataDirOf (app) {
  return path.join(app.getPath('appData'), APP_DIR_NAME)
}

function pointerFileOf (app) {
  return path.join(appDataDirOf(app), POINTER_NAME)
}

function readPointer (app) {
  if (activeSmoke && activeSmoke.enabled) {
    assertSmokeBoundary(pointerFileOf(app), 'readPointer')
  }
  try {
    const j = JSON.parse(fs.readFileSync(pointerFileOf(app), 'utf8'))
    return {
      root: typeof j.root === 'string' ? j.root : '',
      known: Array.isArray(j.known) ? j.known.filter(x => typeof x === 'string').slice(0, MAX_KNOWN) : []
    }
  } catch (e) {
    if (e && e.fatalSmokeIsolation) throw e
    return { root: '', known: [] }
  }
}

function writePointer (app, next) {
  if (activeSmoke && activeSmoke.enabled) {
    assertSmokeBoundary(pointerFileOf(app), 'writePointer.pointerFile')
    if (next && next.root !== undefined && String(next.root)) {
      assertSmokeBoundary(String(next.root), 'writePointer.root')
    }
    if (next && Array.isArray(next.known)) {
      for (const item of next.known) {
        assertSmokeBoundary(String(item), 'writePointer.known')
      }
    }
  }
  try {
    const dir = appDataDirOf(app)
    fs.mkdirSync(dir, { recursive: true })
    const prev = readPointer(app)
    const merged = {
      root: next.root !== undefined ? String(next.root) : prev.root,
      known: next.known || prev.known
    }
    fs.writeFileSync(pointerFileOf(app), JSON.stringify(merged, null, 2), 'utf8')
    return true
  } catch (e) {
    if (e && e.fatalSmokeIsolation) throw e
    return false
  }
}

/** 数据目录「算有数据」的判定：有 config.json 才算，空目录/只有 cache 不算 */
function hasData (dir) {
  if (!dir) return false
  if (activeSmoke && activeSmoke.enabled) {
    assertSmokeBoundary(dir, 'hasData')
  }
  try {
    return fs.existsSync(path.join(dir, 'config.json'))
  } catch (e) {
    if (e && e.fatalSmokeIsolation) throw e
    return false
  }
}

function portableRoot (env) {
  const dir = (env || process.env).PORTABLE_EXECUTABLE_DIR
  return dir ? path.join(dir, 'data') : ''
}

function defaultRoot (app) {
  return path.join(app.getPath('appData'), APP_DIR_NAME)
}

/**
 * ready 之前决定这次启动用哪个目录（纯计算，不碰 app.setPath，方便单测）
 * @returns {{ root: string, portable: boolean, source: 'smoke-isolated'|'portable'|'pointer'|'default' }}
 */
function planStartup ({ app, env }) {
  if (activeSmoke && activeSmoke.enabled) {
    assertSmokeBoundary(activeSmoke.paths.userData, 'planStartup.smokeUserData')
    return {
      root: activeSmoke.paths.userData,
      portable: !!portableRoot(env),
      source: 'smoke-isolated'
    }
  }
  const p = portableRoot(env)
  if (p) return { root: p, portable: true, source: 'portable' }
  const ptr = readPointer(app)
  if (ptr.root) return { root: ptr.root, portable: false, source: 'pointer' }
  return { root: defaultRoot(app), portable: false, source: 'default' }
}

/** ready 前调用：建目录 + app.setPath('userData') */
function applyRoot ({ app, log, env }) {
  const plan = planStartup({ app, env })
  if (activeSmoke && activeSmoke.enabled) {
    assertSmokeBoundary(plan.root, 'applyRoot.root')
    verifySmokeAppPaths(app, activeSmoke)
  }
  try { fs.mkdirSync(plan.root, { recursive: true }) } catch {}
  try {
    app.setPath('userData', plan.root)
  } catch (err) {
    if (activeSmoke && activeSmoke.enabled) {
      failSmoke(activeSmoke, 'applyRoot setPath(userData) 失败: ' + (err && err.message))
    }
    if (log) log('[datadir] setPath 失败: ' + (err && err.message))
  }
  if (activeSmoke && activeSmoke.enabled) {
    verifySmokeAppPaths(app, activeSmoke)
  }
  if (log) log('[datadir] 数据目录=' + plan.root + '（' + plan.source + '）')
  return plan
}

/** 复制数据目录（跳过可重建的大件），返回 { ok, copied, skipped } */
function copyData (from, to, log) {
  if (activeSmoke && activeSmoke.enabled) {
    failSmoke(activeSmoke, '冒烟隔离模式禁止执行 copyData 资料复制/继承')
  }
  let copied = 0
  let skipped = 0
  const walk = (src, dst) => {
    let entries = []
    try { entries = fs.readdirSync(src, { withFileTypes: true }) } catch { return }
    try { fs.mkdirSync(dst, { recursive: true }) } catch {}
    for (const e of entries) {
      const s = path.join(src, e.name)
      const d = path.join(dst, e.name)
      const rel = path.relative(from, s)
      if (COPY_SKIP.some(k => rel === k || rel.startsWith(k + path.sep))) { skipped++; continue }
      if (e.isDirectory()) {
        walk(s, d)
      } else if (e.isFile()) {
        try { fs.copyFileSync(s, d); copied++ } catch (err) {
          if (log) log('[datadir] 复制失败 ' + rel + ': ' + (err && err.message))
        }
      }
      // 符号链接不管（配置里没有，遇到就跳过）
    }
  }
  walk(from, to)
  return { ok: true, copied, skipped }
}

/** 在已知目录里找「有数据」的旧目录（排除当前） */
function findLegacy ({ current, pointer, fallback }) {
  if (activeSmoke && activeSmoke.enabled) {
    return []
  }
  const seen = new Set([current])
  const out = []
  for (const c of (pointer && pointer.known) || []) {
    if (!seen.has(c)) { seen.add(c); out.push(c) }
  }
  if (fallback && !seen.has(fallback)) out.push(fallback)
  return out.filter(hasData)
}

/**
 * ready 之后调用：登记本次目录；若当前目录是空的但附近有旧数据 → 询问怎么处理。
 * 冒烟隔离模式下：紧前复验所有路径均属于 smokeRoot，只读写测试指针，显式跳过旧目录扫描、弹窗与资料复制。
 * @returns {Promise<{restarted:boolean, root:string, smokeIsolated?:boolean, inheritancePolicy?:string, pointerFile?:string}>}
 */
async function ensureData ({ app, dialog, log }) {
  if (activeSmoke && activeSmoke.enabled) {
    verifySmokeAppPaths(app, activeSmoke)
    const current = app.getPath('userData')
    assertSmokeBoundary(current, 'ensureData.current')
    const ptrFile = pointerFileOf(app)
    assertSmokeBoundary(ptrFile, 'ensureData.pointerFile')
    const ptr = readPointer(app)
    const filteredKnown = (ptr.known || []).filter((x) => {
      assertSmokeBoundary(x, 'ensureData.existingKnown')
      return x !== current
    })
    const known = [current, ...filteredKnown].slice(0, MAX_KNOWN)
    writePointer(app, { root: current, known })
    if (log) log('[datadir] smoke-isolated ensureData ok pointer=' + ptrFile + ' inheritance=disabled')
    return {
      restarted: false,
      root: current,
      smokeIsolated: true,
      inheritancePolicy: 'disabled-in-smoke-isolation',
      legacyScanned: false,
      inherited: false,
      pointerFile: ptrFile
    }
  }

  const current = app.getPath('userData')
  const ptr = readPointer(app)
  const known = [current, ...(ptr.known || []).filter(x => x !== current)].slice(0, MAX_KNOWN)
  writePointer(app, { root: current, known })

  if (hasData(current)) return { restarted: false, root: current }

  const legacy = findLegacy({ current, pointer: ptr, fallback: defaultRoot(app) })[0]
  if (!legacy) return { restarted: false, root: current } // 首次运行，安静新建

  if (!dialog || typeof dialog.showMessageBoxSync !== 'function') {
    return { restarted: false, root: current }
  }

  const btn = dialog.showMessageBoxSync({
    type: 'question',
    buttons: ['继承旧数据', '新建空数据', '选择其他目录…', '退出'],
    defaultId: 0,
    cancelId: 1,
    noLink: true,
    title: '数据目录',
    message: '当前数据目录是空的',
    detail: '当前：' + current + '\n之前的数据：' + legacy +
      '\n\n「继承」会把旧数据（不含日志、缓存、语音模型）复制到当前目录。'
  })

  if (btn === 1) return { restarted: false, root: current } // 新建空数据
  if (btn === 3) { app.quit(); return { restarted: true, root: current } }

  if (btn === 0) {
    const r = copyData(legacy, current, log)
    if (log) log('[datadir] 继承完成：复制 ' + r.copied + ' 个文件，跳过 ' + r.skipped + ' 个')
    writePointer(app, { root: current, known })
    relaunch(app)
    return { restarted: true, root: current }
  }

  // btn === 2 选择其他目录
  let picked = ''
  try {
    const res = dialog.showOpenDialogSync({
      title: '选择数据目录',
      properties: ['openDirectory', 'createDirectory'],
      defaultPath: current
    })
    picked = (res && res[0]) || ''
  } catch {}
  if (!picked) { app.quit(); return { restarted: true, root: current } }

  if (hasData(picked)) {
    if (log) log('[datadir] 切换到我已有数据的目录：' + picked)
  } else {
    const r = copyData(legacy, picked, log)
    if (log) log('[datadir] 复制旧数据到新目录：' + r.copied + ' 个文件')
  }
  writePointer(app, { root: picked, known: [picked, ...known].slice(0, MAX_KNOWN) })
  relaunch(app)
  return { restarted: true, root: picked }
}

/** 用户从设置页更换数据目录：写指针后立刻重启 */
function switchTo ({ app, target, log }) {
  if (activeSmoke && activeSmoke.enabled) {
    assertSmokeBoundary(target, 'switchTo.target')
  }
  if (!target) return { ok: false, error: '未选择目录' }
  const known = [target, ...(readPointer(app).known || []).filter(x => x !== target)].slice(0, MAX_KNOWN)
  writePointer(app, { root: target, known })
  if (log) log('[datadir] 用户更换数据目录 → ' + target + '（即将重启）')
  relaunch(app)
  return { ok: true, restart: true }
}

function relaunch (app) {
  try {
    app.relaunch()
    app.exit(0)
  } catch {}
}

module.exports = {
  APP_DIR_NAME,
  COPY_SKIP,
  applySmokeIsolation,
  getSmokeState,
  assertSmokeBoundary,
  verifySmokeAppPaths,
  appDataDirOf,
  pointerFileOf,
  readPointer,
  writePointer,
  hasData,
  portableRoot,
  defaultRoot,
  planStartup,
  applyRoot,
  copyData,
  findLegacy,
  ensureData,
  switchTo
}
