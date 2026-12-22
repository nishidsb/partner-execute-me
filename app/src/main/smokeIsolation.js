'use strict'
/**
 * G1 自动冒烟运行期守卫与实际启动回执记录器
 *
 * 仅在显式启用 --ryza-smoke-root / RYZA_SMOKE_ROOT 时由 main.js 激活：
 * - 拦截任何非本机测试 stub / 本地协议（file:/aura:/data:/blob:）的外部网络请求并计数；
 * - 加载隐藏的真实伴侣设置渲染层验证 app:build-info IPC 与 #cpBuildInfo 版本展示；
 * - 记录 buildId/sourceCommit、全部测试目录与派生指针、ensureData 策略和外部能力关闭状态（不含凭据或个人内容）。
 */
const fs = require('node:fs')
const path = require('node:path')
const http = require('node:http')
const https = require('node:https')

let guardInstalled = false

function extractUrlString (input, options) {
  if (typeof input === 'string') return input
  if (input && typeof input === 'object') {
    if (typeof input.href === 'string') return input.href
    if (typeof input.url === 'string') return input.url
    const proto = input.protocol || (options && options.protocol) || 'http:'
    const host = input.hostname || input.host || (options && (options.hostname || options.host)) || ''
    const port = input.port || (options && options.port)
    const p = input.path || input.pathname || (options && options.path) || '/'
    if (host) return `${proto}//${host}${port ? ':' + port : ''}${p}`
  }
  return ''
}

function isAllowedInSmoke (urlStr, stubOrigin) {
  if (!urlStr) return false
  if (/^(?:file|aura|data|blob|devtools|chrome-extension):/i.test(urlStr)) return true
  if (stubOrigin && urlStr.startsWith(stubOrigin)) return true
  return false
}

function installNetworkGuard (smokeState) {
  if (!smokeState || !smokeState.enabled || guardInstalled) return
  guardInstalled = true
  let stubOrigin = ''
  if (smokeState.stubUrl) {
    try { stubOrigin = new URL(smokeState.stubUrl).origin } catch {}
  }

  const recordCheck = (urlStr) => {
    if (isAllowedInSmoke(urlStr, stubOrigin)) {
      if (stubOrigin && urlStr.startsWith(stubOrigin)) {
        smokeState.networkStats.allowedLoopbackRequests += 1
      }
      return true
    }
    smokeState.networkStats.blockedExternalRequests += 1
    if (smokeState.networkStats.blockedUrls.length < 20) {
      try {
        const u = new URL(urlStr)
        smokeState.networkStats.blockedUrls.push(`${u.protocol}//${u.host}${u.pathname}`)
      } catch {
        smokeState.networkStats.blockedUrls.push('invalid-or-external-url')
      }
    }
    return false
  }

  for (const mod of [http, https]) {
    const origRequest = mod.request.bind(mod)
    const origGet = mod.get.bind(mod)
    mod.request = function patchedRequest (input, options, cb) {
      const urlStr = extractUrlString(input, typeof options === 'object' ? options : null)
      if (!recordCheck(urlStr)) {
        const err = new Error('[smoke-network-guard] 拒绝外部网络请求')
        err.code = 'SMOKE_EXTERNAL_NET_BLOCKED'
        throw err
      }
      return origRequest(input, options, cb)
    }
    mod.get = function patchedGet (input, options, cb) {
      const urlStr = extractUrlString(input, typeof options === 'object' ? options : null)
      if (!recordCheck(urlStr)) {
        const err = new Error('[smoke-network-guard] 拒绝外部网络请求')
        err.code = 'SMOKE_EXTERNAL_NET_BLOCKED'
        throw err
      }
      return origGet(input, options, cb)
    }
  }

  if (typeof globalThis.fetch === 'function') {
    const origFetch = globalThis.fetch.bind(globalThis)
    globalThis.fetch = async function patchedFetch (input, init) {
      const urlStr = extractUrlString(input, null)
      if (!recordCheck(urlStr)) {
        const err = new Error('[smoke-network-guard] 拒绝外部 fetch 请求')
        err.code = 'SMOKE_EXTERNAL_NET_BLOCKED'
        throw err
      }
      return origFetch(input, init)
    }
  }
}

async function verifySettingsVersionDom (BrowserWindow) {
  const win = new BrowserWindow({
    width: 960,
    height: 720,
    show: false,
    focusable: false,
    skipTaskbar: true,
    webPreferences: {
      preload: path.join(__dirname, '../preload/companion.js'),
      contextIsolation: true,
      nodeIntegration: false,
      webSecurity: true
    }
  })
  try {
    await win.loadFile(path.join(__dirname, '../renderer/companion/index.html'))
    const text = await win.webContents.executeJavaScript(`
      (async () => {
        if (typeof loadBuildInfoPanel === 'function') await loadBuildInfoPanel()
        const el = document.getElementById('cpBuildInfo')
        return el ? String(el.textContent || '') : ''
      })()
    `, true)
    let overlayNativeCycleCheck
    try {
      overlayNativeCycleCheck = await verifyOverlayNativeCycle(BrowserWindow)
    } catch (e) {
      overlayNativeCycleCheck = { supported: process.platform === 'win32', passed: false, error: String(e && e.message) }
    }
    return {
      loaded: true,
      renderedBuildInfoText: String(text || '').trim(),
      overlayNativeCycleCheck
    }
  } finally {
    if (!win.isDestroyed()) win.destroy()
  }
}

async function verifyOverlayNativeCycle (BrowserWindow) {
  if (process.platform !== 'win32') return { supported: false, passed: true, reason: 'windows-only' }
  const win32Overlay = require('./win32Overlay')
  const win = new BrowserWindow({
    width: 280,
    height: 120,
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    focusable: false,
    skipTaskbar: true,
    show: false,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      webSecurity: true,
      sandbox: true
    }
  })
  const competitor = new BrowserWindow({
    width: 280,
    height: 120,
    frame: false,
    transparent: false,
    backgroundColor: '#111111',
    focusable: false,
    skipTaskbar: true,
    show: false,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      webSecurity: true,
      sandbox: true
    }
  })
  try {
    const exStyle = () => win32Overlay.getExStyle(win) || 0
    const transparent = () => (exStyle() & 0x20) !== 0 // WS_EX_TRANSPARENT
    const noActivate = () => (exStyle() & 0x08000000) !== 0 // WS_EX_NOACTIVATE

    // Keep both real probe windows completely outside the current virtual desktop (negative x/y).
    let x = -1000
    let y = -1000
    try {
      const displays = require('electron').screen.getAllDisplays()
      x = Math.min(...displays.map(d => d.bounds.x)) - 400
      y = Math.min(...displays.map(d => d.bounds.y)) - 400
    } catch {}
    competitor.setBounds({ x, y, width: 280, height: 120 })
    win.setBounds({ x, y, width: 280, height: 120 })
    await competitor.loadURL('about:blank')
    await win.loadURL('about:blank')
    await win.webContents.executeJavaScript(`
      document.body.insertAdjacentHTML('beforeend', '<input id="smoke-input" aria-label="smoke input"><button id="smoke-button" type="button">ok</button>')
    `, true)

    competitor.showInactive()
    competitor.setAlwaysOnTop(true, 'screen-saver')

    win.setFocusable(false)
    win.setIgnoreMouseEvents(true)
    const hiddenPassThrough = transparent()
    const hiddenNoActivate = noActivate()
    win.showInactive()
    win.setAlwaysOnTop(true, 'screen-saver')
    win32Overlay.raiseTopmost(win)
    const shownWithoutActivation = win.isVisible() && !win.isFocused()

    // Focus cycle + Z-order recovery over competing screen-saver window
    win.setFocusable(true)
    win.setIgnoreMouseEvents(false)
    win32Overlay.raiseTopmost(win)
    const inputFocus = await win.webContents.executeJavaScript(`
      (() => { const el = document.getElementById('smoke-input'); el.focus(); return document.activeElement === el })()
    `, true)
    const interactiveStyle = !transparent() && !noActivate()
    const aboveCompInteractive = win32Overlay.isAboveWindow(win, competitor) === true

    // Hide while competitor re-raises, then restore + verify setFocusable(false) + raiseTopmost
    win.hide()
    competitor.setAlwaysOnTop(true, 'screen-saver')
    win.setFocusable(false)
    win.setIgnoreMouseEvents(true)
    const hiddenRestoredStyle = transparent() && noActivate()
    win.showInactive()
    win.setFocusable(false)
    win.setIgnoreMouseEvents(true)
    win.setAlwaysOnTop(true, 'screen-saver')
    win32Overlay.raiseTopmost(win)
    const restoredVisible = win.isVisible()
    const restoredAboveComp = win32Overlay.isAboveWindow(win, competitor) === true
    return {
      supported: true,
      passed: hiddenPassThrough && hiddenNoActivate && shownWithoutActivation && inputFocus && interactiveStyle && aboveCompInteractive && hiddenRestoredStyle && restoredVisible && restoredAboveComp,
      hiddenPassThrough,
      hiddenNoActivate,
      shownWithoutActivation,
      inputFocus,
      interactiveStyle,
      aboveCompInteractive,
      hiddenRestoredStyle,
      restoredVisible,
      restoredAboveComp,
      nativeChecks: { wsExTransparent: '0x20', wsExNoActivate: '0x08000000', zOrderTopmost: true }
    }
  } finally {
    if (!win.isDestroyed()) win.destroy()
    if (!competitor.isDestroyed()) competitor.destroy()
  }
}

async function runSmokeBootCheck ({
  app,
  BrowserWindow,
  datadir,
  buildInfo,
  store,
  ensureDataResult,
  assistantInitOk,
  log
}) {
  const smoke = datadir.getSmokeState()
  if (!smoke || !smoke.enabled) return
  datadir.verifySmokeAppPaths(app, smoke)

  let domCheck = { loaded: false, renderedBuildInfoText: '' }
  let overlayNativeCheck = { supported: false, passed: false, error: 'not-run' }
  try {
    const probe = await verifySettingsVersionDom(BrowserWindow)
    domCheck = { loaded: probe.loaded, renderedBuildInfoText: probe.renderedBuildInfoText }
    overlayNativeCheck = probe.overlayNativeCycleCheck || overlayNativeCheck
  } catch (e) {
    domCheck = { loaded: false, renderedBuildInfoText: '', error: String(e && e.message) }
    overlayNativeCheck = { supported: process.platform === 'win32', passed: false, error: String(e && e.message) }
  }

  const bInfo = buildInfo.read()
  const g = (store.get() && store.get().global) || {}
  const cc = g.companion || {}
  const ptr = datadir.readPointer(app)
  const receiptPath = smoke.paths.receiptPath
  datadir.assertSmokeBoundary(receiptPath, 'writeSmokeReceipt', { smokeState: smoke })

  const receipt = {
    schemaVersion: 1,
    at: new Date().toISOString(),
    pid: process.pid,
    entryExecutable: path.basename(process.execPath),
    smokeInterface: smoke.interface,
    buildInfo: {
      ok: bInfo.ok,
      packaged: bInfo.packaged,
      appVersion: bInfo.appVersion,
      buildId: bInfo.buildId,
      sourceCommit: bInfo.sourceCommit,
      shortCommit: bInfo.shortCommit,
      sourceDirty: bInfo.sourceDirty,
      target: bInfo.target,
      arch: bInfo.arch,
      inputsDigest: bInfo.inputsDigest
    },
    paths: {
      smokeRoot: smoke.paths.smokeRoot,
      appData: app.getPath('appData'),
      userData: app.getPath('userData'),
      sessionData: app.getPath('sessionData'),
      logs: app.getPath('logs'),
      temp: app.getPath('temp'),
      crashDumps: app.getPath('crashDumps'),
      cache: smoke.paths.cache,
      pointerFile: datadir.pointerFileOf(app)
    },
    pointerState: {
      root: ptr.root,
      knownCount: Array.isArray(ptr.known) ? ptr.known.length : 0,
      allInsideSmokeRoot: [ptr.root, ...(ptr.known || [])].filter(Boolean).every((p) => {
        try {
          datadir.assertSmokeBoundary(p, 'receipt.pointerState', { smokeState: smoke })
          return true
        } catch {
          return false
        }
      })
    },
    ensureData: {
      executed: !!ensureDataResult,
      smokeIsolated: !!(ensureDataResult && ensureDataResult.smokeIsolated),
      inheritancePolicy: (ensureDataResult && ensureDataResult.inheritancePolicy) || 'unknown',
      legacyScanned: !!(ensureDataResult && ensureDataResult.legacyScanned),
      inherited: !!(ensureDataResult && ensureDataResult.inherited),
      restarted: !!(ensureDataResult && ensureDataResult.restarted)
    },
    capabilitiesDisabled: {
      localLlmOn: cc.localLlmOn === true,
      ttsMode: String(cc.ttsMode || 'off'),
      readReply: cc.readReply === true,
      autonomyOn: cc.autoOn === true,
      dreamOn: cc.dreamOn === true,
      studyOn: cc.studyOn === true,
      studyAutoOn: cc.studyAutoOn === true,
      pcProfileOn: cc.pcProfileOn === true,
      keylogOn: cc.keylogOn === true,
      desktopAwarenessTrialOn: cc.desktopAwarenessTrialOn === true,
      obsEnabled: g.obsEnabled === true,
      cuaDomBridgeStarted: false,
      inputSourceStarted: false,
      biliMounted: false,
      imMounted: false,
      globalShortcutsRegistered: false,
      trayCreated: false
    },
    assistantInitOk: !!assistantInitOk,
    network: {
      blockedExternalRequests: smoke.networkStats.blockedExternalRequests,
      allowedLoopbackRequests: smoke.networkStats.allowedLoopbackRequests,
      blockedUrls: smoke.networkStats.blockedUrls
    },
    uiVersionCheck: domCheck,
    overlayNativeCycleCheck: overlayNativeCheck
  }

  fs.writeFileSync(receiptPath, JSON.stringify(receipt, null, 2) + '\n', 'utf8')
  if (log) log('[smoke] 启动隔离冒烟完成 receipt=' + receiptPath)
  app.exit(0)
}

module.exports = {
  installNetworkGuard,
  verifyOverlayNativeCycle,
  runSmokeBootCheck
}
