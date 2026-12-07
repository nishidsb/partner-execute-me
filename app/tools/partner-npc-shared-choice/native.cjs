'use strict'
// Production chat renderer/preload/IPC and host choice functions, with synthetic
// files and a fixed provider. This does not bootstrap the desktop or its sensors.
const { app, session: electronSession } = require('electron')
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm')
const assert = require('node:assert/strict'), crypto = require('node:crypto')
const { createRequire } = require('node:module')
const root = path.resolve(__dirname, '../..')
const out = path.resolve(process.argv[2] || path.join(root, 'work/partner-npc-shared-choice-20261206/native03'))
const rel = path.relative(path.join(root, 'work'), out)
if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) throw Error('Output must be isolated under work')
if (fs.existsSync(out)) throw Error('Fresh native output required')
fs.mkdirSync(out, { recursive: true })
const userData = path.join(out, 'profile')
app.setPath('userData', userData)
app.setPath('sessionData', path.join(out, 'session'))
app.commandLine.appendSwitch('disable-background-networking')
delete process.env.RYZA_API_KEY
// Closing this test window must not terminate the process before its result is
// committed. A single finish function owns both the result and the exit code.
app.on('window-all-closed', () => {})
const report = { startedAt: new Date().toISOString(), syntheticOnly: true, countsAsNaturalSession: false,
  realModelRequests: 0, passed: false, status: 'RUNNING', events: [], networkBlocked: [] }
let win, settled = false
const save = () => fs.writeFileSync(path.join(out, 'result.json'), JSON.stringify(report, null, 2) + '\n')
const checkpoint = phase => { if (!settled) { report.events.push({ phase, at: new Date().toISOString() }); save() } }
const deadline = setTimeout(() => finish(2, new Error('Integration deadline')), 45000)
function finish (code, error) {
  if (settled) return
  settled = true
  clearTimeout(deadline)
  report.exitCode = code
  report.passed = code === 0
  report.status = code === 0 ? 'PASSED' : 'FAILED'
  report.finishedAt = new Date().toISOString()
  if (error) report.error = error.stack || String(error)
  save()
  // app.exit owns window teardown; do not dereference a destroyed window or
  // leave a live timeout able to overwrite a completed result.
  app.exit(code)
}
const pause = ms => new Promise(resolve => setTimeout(resolve, ms))
async function wait (fn, label) {
  const start = Date.now()
  while (!settled && Date.now() - start < 15000) {
    if (await fn()) return
    await pause(30)
  }
  throw Error('Native check timeout: ' + label)
}
save()
app.whenReady().then(async () => {
  electronSession.defaultSession.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*'] }, (details, done) => {
    report.networkBlocked.push(new URL(details.url).origin)
    done({ cancel: true })
  })
  const role = { id: 'shared-native', name: '莱莎', persona: '电脑中的伙伴，按有来源的真实选择接话。', tools: [], replyLang: 'zh', worldInfo: [] }
  const core = path.join(userData, 'assistant'), ws = path.join(core, 'workspaces', role.id), space = path.join(ws, 'her-space')
  fs.mkdirSync(path.join(core, 'roles'), { recursive: true }); fs.mkdirSync(space, { recursive: true })
  fs.writeFileSync(path.join(core, 'config.json'), JSON.stringify({ currentRole: role.id, provider: { type: 'mock', model: 'fixture' }, languageGuard: false }))
  fs.writeFileSync(path.join(core, 'roles', role.id + '.json'), JSON.stringify(role))
  const old = '海潮退去，灯塔仍亮着。', next = '潮水退后，灯塔还亮着。', file = path.join(space, '潮汐.md')
  fs.writeFileSync(file, next)
  require(path.join(root, 'src/main/store')).patchGlobal({ companion: { readReply: false, autonomyOn: false, stageOn: false, visionOn: false, hearOn: false, localLlmOn: false, replyLang: 'zh' } })
  const req = createRequire(path.join(root, 'src/main/companion/index.js'))
  const src = fs.readFileSync(path.join(root, 'src/main/companion/index.js'), 'utf8')
  const start = src.indexOf("const dpt = require('./draftPoint')"), end = src.indexOf('/* FEATURE_054', start)
  assert.ok(start > 0 && end > start, 'production host source must be located')
  const host = { require: req, fs, path, Date, curWsDir: ws, curRoleId: () => role.id, cfg: () => ({}),
    getProjects: () => ({ active: () => ({ type: 'writing', title: '潮汐' }) }), log: () => {}, stage: { onReport () {} } }
  vm.createContext(host)
  vm.runInContext(src.slice(start, end) + '\nthis.api={offer:dpOfferFromRevise,resolve:dpResolve,presented:dpChoicePresented,now:dpChoiceNow,sink:dpSetSink,state:()=>dpState}', host)
  const companion = require(path.join(root, 'src/main/companion'))
  companion.draftResolve = host.api.resolve; companion.draftChoiceNow = host.api.now
  companion.draftChoicePresented = receipt => { checkpoint('renderer-display'); return host.api.presented(receipt) }
  const assistant = require(path.join(root, 'src/main/assistant'))
  await assistant.init({ dataRoot: userData, logDir: path.join(out, 'logs') })
  assistant.setLifeBlocks((id, query) => require(path.join(root, 'src/main/companion/continuityContext')).select({ workspace: ws, roleId: id, query }))
  checkpoint('assistant-ready')
  win = assistant.createWindow(); win.setTitle('共同取舍 · 工程集成检查'); win.show()
  await wait(() => win.webContents.executeJavaScript("!!document.getElementById('chat')"), 'chat DOM')
  host.api.sink(payload => win.webContents.send('assistant:choice', payload))
  const opened = host.api.offer({ rel: '潮汐.md', before: old, next, reason: '新版节奏更快' })
  assert.equal(opened.ok, true)
  await wait(() => !!host.api.state().choices[0].presentation, 'visible card receipt')
  report.card = await win.webContents.executeJavaScript("({text:document.getElementById('choiceCard').textContent,visible:document.visibilityState})")
  assert.equal(report.card.visible, 'visible'); assert.match(report.card.text, /潮水退后/)
  await win.webContents.executeJavaScript("document.querySelector('#choiceCard button').click()")
  await wait(() => host.api.state().choices[0].adopted.state === 'done', 'file adoption')
  assert.equal(fs.readFileSync(file, 'utf8'), old)
  const savedFile = path.join(ws, 'pc/draftpoint/choices.json')
  const persisted = JSON.parse(fs.readFileSync(savedFile))
  assert.equal(persisted.choices[0].userDecision.source, 'user-button')
  assert.equal(persisted.choices[0].presentation.choiceId, opened.choice.id)
  checkpoint('adopted-and-persisted')
  const { session } = assistant.getSession(role.id), reload = session.reloadProvider.bind(session)
  report.providerCalls = 0
  session.reloadProvider = () => { reload(); session.provider.chat = async opts => {
    report.providerCalls++
    if (opts.messages[0].content.includes('正在为原角色定稿')) {
      const frame = JSON.parse(opts.messages[1].content)
      assert.ok(frame.reasons.includes('shared-choice-source'))
      assert.match(frame.sources.life.sharedExperience, /有来源的共同取舍/)
      assert.match(frame.sources.life.sharedExperience, /用第一版/)
      assert.deepEqual(opts.tools, [])
    } else {
      assert.match(opts.messages[0].content, /有来源的共同取舍/)
      assert.match(opts.messages[0].content, /用第一版/)
    }
    report.contextReachedProvider = true
    return { content: '你选了第一版，我已经按那个选择采用了。', toolCalls: [], transport: { sawDone: true, sawFinish: true } }
  } }
  session.reloadProvider(); report.reply = await assistant.send('潮汐上次选了哪一版？')
  assert.equal(report.reply.ok, true)
  assert.equal(report.providerCalls, 2)
  await wait(() => win.webContents.executeJavaScript("[...document.querySelectorAll('#chat .msg.ai')].some(n=>n.textContent.includes('你选了第一版'))"), 'visible final reply')
  assert.equal(report.networkBlocked.length, 0, 'no network request should be attempted')
  report.choiceId = opened.choice.id; report.adoptedBody = fs.readFileSync(file, 'utf8'); report.savedChoiceFile = savedFile
  const files = ['src/main/companion/draftPoint.js', 'src/main/companion/draftResolution.js', 'src/main/companion/sharedChoiceContext.js',
    'src/main/companion/continuityContext.js', 'src/main/companion/index.js', 'src/main/assistant/index.js', 'src/preload/assistant.js', 'src/renderer/assistant/app.js',
    'src/assistant/core/core/session.js', 'src/assistant/core/core/reply-grounding.js']
  report.sourceManifest = files.map(file => ({ file, sha256: crypto.createHash('sha256').update(fs.readFileSync(path.join(root, file))).digest('hex') }))
  checkpoint('visible-reply-confirmed')
  finish(0)
}).catch(error => finish(1, error))
