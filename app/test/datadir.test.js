'use strict'
/**
 * 数据目录（0.19.0）：便携隔离靠 PORTABLE_EXECUTABLE_DIR，继承询问靠指针文件。
 * 这里只测纯逻辑与文件复制，不启动 Electron。
 */
const test = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const datadir = require('../src/main/datadir')

function tmpRoot () {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'ryza-dd-'))
}

/** 最小 app 替身：只需要 getPath('appData') */
function fakeApp (appData) {
  return {
    getPath (k) {
      if (k === 'appData') return appData
      if (k === 'userData') return path.join(appData, datadir.APP_DIR_NAME)
      throw new Error('unexpected getPath ' + k)
    },
    setPath () {}
  }
}

function putCfg (dir) {
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ global: {} }))
}

test('便携模式：数据放程序旁边的 data/，优先于指针与默认目录', () => {
  const appData = tmpRoot()
  const programDir = tmpRoot()
  const app = fakeApp(appData)
  // 先写一个指针，确认便携仍然优先
  datadir.writePointer(app, { root: path.join(appData, 'somewhere'), known: [] })
  const plan = datadir.planStartup({ app, env: { PORTABLE_EXECUTABLE_DIR: programDir } })
  assert.equal(plan.portable, true)
  assert.equal(plan.source, 'portable')
  assert.equal(plan.root, path.join(programDir, 'data'))
})

test('指针文件决定目录（用户换过目录后跨启动有效）', () => {
  const appData = tmpRoot()
  const app = fakeApp(appData)
  const custom = path.join(appData, 'D-drive-data')
  datadir.writePointer(app, { root: custom, known: [custom] })
  const plan = datadir.planStartup({ app, env: {} })
  assert.equal(plan.source, 'pointer')
  assert.equal(plan.root, custom)
})

test('没有指针也没有便携 → 默认 %APPDATA%/ryza-assistant-app', () => {
  const appData = tmpRoot()
  const plan = datadir.planStartup({ app: fakeApp(appData), env: {} })
  assert.equal(plan.source, 'default')
  assert.equal(plan.root, path.join(appData, datadir.APP_DIR_NAME))
})

test('hasData 只认 config.json：空目录 / 只有缓存都不算', () => {
  const dir = tmpRoot()
  assert.equal(datadir.hasData(dir), false)
  fs.mkdirSync(path.join(dir, 'cache'), { recursive: true })
  assert.equal(datadir.hasData(dir), false)
  putCfg(dir)
  assert.equal(datadir.hasData(dir), true)
})

test('findLegacy：排除当前目录，只返回真正有数据的旧目录', () => {
  const base = tmpRoot()
  const current = path.join(base, 'current')
  const oldWithData = path.join(base, 'old-with-data')
  const oldEmpty = path.join(base, 'old-empty')
  fs.mkdirSync(current, { recursive: true })
  fs.mkdirSync(oldEmpty, { recursive: true })
  putCfg(oldWithData)
  const found = datadir.findLegacy({
    current,
    pointer: { known: [current, oldEmpty, oldWithData] },
    fallback: oldEmpty
  })
  assert.deepEqual(found, [oldWithData])
})

test('copyData：复制配置与角色数据，跳过日志/缓存/venv 这些能重建的大件', () => {
  const base = tmpRoot()
  const from = path.join(base, 'from')
  const to = path.join(base, 'to')
  putCfg(from)
  fs.mkdirSync(path.join(from, 'companion'), { recursive: true })
  fs.writeFileSync(path.join(from, 'companion', 'characters.json'), '{"list":[]}')
  fs.mkdirSync(path.join(from, 'logs'), { recursive: true })
  fs.writeFileSync(path.join(from, 'logs', 'main.log'), 'x')
  fs.mkdirSync(path.join(from, 'cache'), { recursive: true })
  fs.writeFileSync(path.join(from, 'cache', 'thumb.bin'), 'x')
  fs.mkdirSync(path.join(from, 'bili-duty', '.venv', 'Scripts'), { recursive: true })
  fs.writeFileSync(path.join(from, 'bili-duty', '.venv', 'Scripts', 'python.exe'), 'x')

  const r = datadir.copyData(from, to)
  assert.equal(r.ok, true)
  assert.ok(fs.existsSync(path.join(to, 'config.json')), '配置文件要过去')
  assert.ok(fs.existsSync(path.join(to, 'companion', 'characters.json')), '角色数据要过去')
  assert.equal(fs.existsSync(path.join(to, 'logs')), false, '日志不该复制')
  assert.equal(fs.existsSync(path.join(to, 'cache')), false, '缓存不该复制')
  assert.equal(fs.existsSync(path.join(to, 'bili-duty', '.venv')), false, 'venv 不该复制')
  assert.ok(r.skipped >= 2)
})

test('指针往返：known 去重并限 10 条，root 单独更新不影响历史', () => {
  const app = fakeApp(tmpRoot())
  const many = Array.from({ length: 15 }, (_, i) => 'C:\\d' + i)
  datadir.writePointer(app, { root: 'C:\\first', known: many })
  const p1 = datadir.readPointer(app)
  assert.equal(p1.root, 'C:\\first')
  assert.equal(p1.known.length, 10)
  datadir.writePointer(app, { root: 'C:\\second' })
  const p2 = datadir.readPointer(app)
  assert.equal(p2.root, 'C:\\second')
  assert.deepEqual(p2.known, p1.known, '只改 root 时历史保留')
})

function statefulFakeApp (initialAppData) {
  const paths = {
    appData: initialAppData,
    userData: path.join(initialAppData, datadir.APP_DIR_NAME),
    sessionData: path.join(initialAppData, datadir.APP_DIR_NAME, 'session'),
    logs: path.join(initialAppData, datadir.APP_DIR_NAME, 'logs'),
    temp: path.join(initialAppData, 'temp'),
    crashDumps: path.join(initialAppData, 'crash')
  }
  const switches = []
  return {
    paths,
    switches,
    commandLine: {
      appendSwitch (k, v) { switches.push([k, v]) }
    },
    getPath (k) {
      if (Object.prototype.hasOwnProperty.call(paths, k)) return paths[k]
      throw new Error('unexpected getPath ' + k)
    },
    setPath (k, v) {
      paths[k] = v
    }
  }
}

test('G1 隔离合同 1：首次访问前路径已设定（含 portable 环境接管与默认关闭核验）', () => {
  const base = tmpRoot()
  const syntheticFormalAppData = path.join(base, 'synthetic-formal-appdata')
  const syntheticPortableDir = path.join(base, 'synthetic-portable-exe-dir')
  const smokeRoot = path.join(base, 'smoke-run-01')
  fs.mkdirSync(syntheticFormalAppData, { recursive: true })
  fs.mkdirSync(syntheticPortableDir, { recursive: true })

  // 默认关闭：无 --ryza-smoke-root 时保持原行为
  const normalApp = statefulFakeApp(syntheticFormalAppData)
  const offState = datadir.applySmokeIsolation({ app: normalApp, argv: ['electron', '.'], env: {} })
  assert.equal(offState.enabled, false)
  assert.equal(datadir.getSmokeState(), null)

  // 显式开启：监控对 syntheticFormalAppData 的一切磁盘读取/存在探测/写入
  const formalTouches = []
  const origExists = fs.existsSync
  const origRead = fs.readFileSync
  const origWrite = fs.writeFileSync
  const recordIfFormal = (op, target) => {
    const s = String(target || '')
    if (s.toLowerCase().startsWith(syntheticFormalAppData.toLowerCase()) ||
        s.toLowerCase().startsWith(syntheticPortableDir.toLowerCase())) {
      formalTouches.push({ op, target: s })
    }
  }
  fs.existsSync = (p) => { recordIfFormal('existsSync', p); return origExists(p) }
  fs.readFileSync = (p, ...rest) => { recordIfFormal('readFileSync', p); return origRead(p, ...rest) }
  fs.writeFileSync = (p, ...rest) => { recordIfFormal('writeFileSync', p); return origWrite(p, ...rest) }

  try {
    const app = statefulFakeApp(syntheticFormalAppData)
    const state = datadir.applySmokeIsolation({
      app,
      argv: ['electron', '.', `--ryza-smoke-root=${smokeRoot}`],
      env: { PORTABLE_EXECUTABLE_DIR: syntheticPortableDir },
      stopProcess: () => {}
    })
    assert.equal(state.enabled, true)
    const plan = datadir.applyRoot({
      app,
      env: { PORTABLE_EXECUTABLE_DIR: syntheticPortableDir }
    })
    const realSmoke = fs.realpathSync(smokeRoot)
    assert.equal(plan.source, 'smoke-isolated')
    assert.equal(plan.root, path.join(realSmoke, 'userData'))
    assert.equal(app.getPath('appData'), path.join(realSmoke, 'appData'))
    assert.equal(app.getPath('userData'), path.join(realSmoke, 'userData'))
    assert.equal(app.getPath('sessionData'), path.join(realSmoke, 'sessionData'))
    assert.equal(
      datadir.pointerFileOf(app),
      path.join(realSmoke, 'appData', 'ryza-assistant-app', 'data-root.json')
    )
    assert.deepEqual(formalTouches, [], '首次访问前及 applyRoot 期间对合成正式目录与外部便携目录零磁盘接触')
  } finally {
    fs.existsSync = origExists
    fs.readFileSync = origRead
    fs.writeFileSync = origWrite
    datadir.applySmokeIsolation({ app: normalApp, argv: [], env: {} })
  }
})

test('G1 隔离合同 2：ensureData 只触及测试指针且不扫描旧数据、不弹窗、不继承复制', async () => {
  const base = tmpRoot()
  const syntheticFormalAppData = path.join(base, 'synthetic-formal-appdata')
  const syntheticLegacyData = path.join(syntheticFormalAppData, datadir.APP_DIR_NAME)
  putCfg(syntheticLegacyData)
  fs.writeFileSync(
    path.join(syntheticLegacyData, 'data-root.json'),
    JSON.stringify({ root: syntheticLegacyData, known: [syntheticLegacyData] }),
    'utf8'
  )

  const smokeRoot = path.join(base, 'smoke-run-02')
  const app = statefulFakeApp(syntheticFormalAppData)
  let dialogCalled = 0
  const formalTouches = []
  const origExists = fs.existsSync
  const origRead = fs.readFileSync
  const origWrite = fs.writeFileSync
  const origReaddir = fs.readdirSync
  const checkTouch = (op, p) => {
    const s = String(p || '')
    if (s.toLowerCase().startsWith(syntheticFormalAppData.toLowerCase())) {
      formalTouches.push({ op, target: s })
    }
  }
  fs.existsSync = (p) => { checkTouch('existsSync', p); return origExists(p) }
  fs.readFileSync = (p, ...rest) => { checkTouch('readFileSync', p); return origRead(p, ...rest) }
  fs.writeFileSync = (p, ...rest) => { checkTouch('writeFileSync', p); return origWrite(p, ...rest) }
  fs.readdirSync = (p, ...rest) => { checkTouch('readdirSync', p); return origReaddir(p, ...rest) }

  try {
    datadir.applySmokeIsolation({
      app,
      argv: ['electron', '.', `--ryza-smoke-root=${smokeRoot}`],
      env: {},
      stopProcess: () => {}
    })
    datadir.applyRoot({ app, env: {} })
    const dd = await datadir.ensureData({
      app,
      dialog: {
        showMessageBoxSync () { dialogCalled++; return 0 }
      }
    })
    const realSmoke = fs.realpathSync(smokeRoot)
    const expectedPtr = path.join(realSmoke, 'appData', 'ryza-assistant-app', 'data-root.json')
    assert.equal(dd.restarted, false)
    assert.equal(dd.smokeIsolated, true)
    assert.equal(dd.inheritancePolicy, 'disabled-in-smoke-isolation')
    assert.equal(dd.pointerFile, expectedPtr)
    assert.equal(dialogCalled, 0, '严禁弹出继承询问框')
    assert.deepEqual(formalTouches, [], '对合成正式指针与旧数据零读取、零存在性探测、零写入')
    assert.equal(origExists(path.join(realSmoke, 'userData', 'config.json')), false, '未自动复制旧 config.json')
    const testPtr = JSON.parse(origRead(expectedPtr, 'utf8'))
    assert.equal(testPtr.root, path.join(realSmoke, 'userData'))
    assert.deepEqual(testPtr.known, [path.join(realSmoke, 'userData')])
  } finally {
    fs.existsSync = origExists
    fs.readFileSync = origRead
    fs.writeFileSync = origWrite
    fs.readdirSync = origReaddir
    datadir.applySmokeIsolation({ app, argv: [], env: {} })
  }
})

test('G1 隔离合同 3：路径越界或目录联接逃逸时在访问紧前立即致命停止，不读目标且不可被当成普通异常继续', async () => {
  const base = tmpRoot()
  const syntheticFormalAppData = path.join(base, 'synthetic-formal-appdata')
  const outsideDir = path.join(base, 'outside-target')
  fs.mkdirSync(syntheticFormalAppData, { recursive: true })
  fs.mkdirSync(outsideDir, { recursive: true })
  fs.writeFileSync(path.join(outsideDir, 'data-root.json'), '{"root":"C:\\\\outside"}', 'utf8')

  const smokeRoot = path.join(base, 'smoke-run-03')
  const app = statefulFakeApp(syntheticFormalAppData)
  const stopCalls = []

  try {
    datadir.applySmokeIsolation({
      app,
      argv: ['electron', '.', `--ryza-smoke-root=${smokeRoot}`],
      env: {},
      stopProcess: (code, err) => { stopCalls.push({ code, fatal: !!(err && err.fatalSmokeIsolation) }) }
    })
    datadir.applyRoot({ app, env: {} })

    // 模拟隔离设置失效：userData 漂移到 smokeRoot 之外
    app.setPath('userData', outsideDir)
    let caught = null
    try {
      await datadir.ensureData({ app })
    } catch (e) {
      caught = e
    }
    assert.ok(caught, '越界必须抛出致命隔离错误')
    assert.equal(caught.code, 'SMOKE_ISOLATION_VIOLATION')
    assert.equal(caught.fatalSmokeIsolation, true)
    assert.equal(stopCalls.length, 1)
    assert.equal(stopCalls[0].code, 1)

    // 恢复 userData，但尝试向 writePointer 写入外部路径或通过 junction 逃逸
    const realSmoke = fs.realpathSync(smokeRoot)
    app.setPath('userData', path.join(realSmoke, 'userData'))
    assert.throws(
      () => datadir.writePointer(app, { root: outsideDir, known: [outsideDir] }),
      (err) => err && err.fatalSmokeIsolation === true && err.code === 'SMOKE_ISOLATION_VIOLATION'
    )

    if (process.platform === 'win32') {
      const junctionPath = path.join(realSmoke, 'escape-junction')
      fs.symlinkSync(outsideDir, junctionPath, 'junction')
      assert.throws(
        () => datadir.hasData(path.join(junctionPath, 'sub')),
        (err) => err && err.fatalSmokeIsolation === true && err.code === 'SMOKE_ISOLATION_VIOLATION'
      )
    }
  } finally {
    datadir.applySmokeIsolation({ app, argv: [], env: {} })
  }
})
