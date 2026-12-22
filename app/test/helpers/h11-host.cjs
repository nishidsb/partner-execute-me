'use strict'

const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const vm = require('node:vm')
const { createRequire } = require('node:module')
const { pathToFileURL } = require('node:url')

const src = path.resolve(__dirname, '../../src')
const companion = path.join(src, 'main/companion/index.js')
const assistant = path.join(src, 'main/assistant/index.js')
const cp = createRequire(companion)
const host = createRequire(assistant)
const imp = p => import(pathToFileURL(path.join(src, 'assistant/core', p)))

function section (file, start, end) {
  const text = fs.readFileSync(file, 'utf8')
  const i = text.indexOf(start), j = text.indexOf(end, i)
  assert.ok(i >= 0 && j > i, start)
  return text.slice(i, j)
}

// Execute both production host callbacks and the actual Session. Only peripherals,
// optional observations and the provider are simulated. All owners use temp roots.
async function createHost (t) {
  let clock = new Date(2026, 11, 14, 14).getTime()
  t.mock.method(Date, 'now', () => clock)
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'h11-host-'))
  const cfg = await imp('config.js')
  cfg.initDataDir(path.join(dir, 'core'))
  Object.assign(cfg.getConfig(), { provider: { type: 'mock', model: 'fixture' }, languageGuard: false })
  const { Session, setLifeBlocks } = await imp('core/session.js')
  const role = { id: 'role-a', name: 'A', persona: 'fixture', tools: [], createdAt: Date.now() }
  let session = new Session(role)
  const chatLife = cp('./chatLifecycle').create()
  const expression = cp('./expression'), activity = cp('./activity')
  const attention = cp('./attention'), attentionState = cp('./attentionState')
  const daily = cp('./daily-state')
  const gates = { away: false, sleeping: false, asleep: false, triage: 'reply' }
  expression.setWsDir(() => dir)
  t.after(() => {
    setLifeBlocks(null)
    attentionState.clear()
    expression.setWsDir(() => '')
    fs.rmSync(dir, { recursive: true, force: true })
  })
  const workspaceDirFor = id => id === role.id ? dir : ''
  const life = vm.createContext({
    Date, curWsDir: dir, character: { get: () => role, list: () => [role] },
    activity, expression, subjectMod: cp('./subject'), preoccupation: cp('./preoccupation'),
    inner: { recentVoices: () => [], narrationRecent: () => [] },
    getProjects: () => null, autonomyInst: null, autonomy: { readCarry: () => null },
    cfg: () => ({ styleOn: false }), nudgeRec: null,
    dailyState: { ...daily, phase: now => gates.asleep ? 'asleep' : daily.phase(now) },
    selfMod: cp('./self'), userEvents: cp('./userEvents'), goalsMod: cp('./goals'),
    dpSpaceDir: ws => path.join(ws, 'her-space'), log () {}, sleepQuietNow: () => gates.sleeping,
    curRoleId: () => role.id,
    getRoleAway: () => ({ status: () => ({ active: gates.away, roleId: role.id, kind: 'rest' }),
      resumeEvent: () => null, planNow: () => null, chatBlock: () => '' }),
    // Simulate a delayed host snapshot after the listening tail has elapsed.
    // An unfiltered attentionLineNow would include real draft details here.
    getPresence: () => ({ get: () => ({ lastUserAt: clock - attention.LISTEN_TAIL_MS - 1 }) }),
    chatBusy: () => chatLife.busy(), attention, attentionState, attentionRuntime: cp('./attentionRuntime'),
    require (id) {
      if (id === '../assistant') return { workspaceDirFor }
      if (id === './pet') return { voiceRestState: () => ({ asleep: gates.asleep }) }
      if (id === '../petBridge') return { speaking: () => false }
      return cp(id)
    }
  })
  vm.runInContext(section(companion, 'function lifeScopeFor (', '\nfunction goalAdd') +
    section(companion, 'function preoccBlock (', '\nfunction attachLifeBlocks') +
    section(companion, 'function attentionFacts (', '\nfunction attentionPulse') +
    section(companion, 'function attentionLineNow (', '\nfunction cfg (') +
    section(companion, 'function lifeNarrativeNow (', '\nfunction getChatter ('), life)
  setLifeBlocks(life.lifeBlocksNow)

  const requests = [], deliveries = [], errors = [], resets = []
  let reply = '听到了。'
  const chat = async ({ messages }) => {
    const input = messages.filter(m => m.role === 'user').at(-1)?.content
    requests.push({ system: messages[0].content, input, busy: chatLife.busy() })
    return { content: typeof reply === 'function' ? await reply() : reply, toolCalls: [],
      finishReason: 'stop', transport: { sawDone: true, sawFinish: true } }
  }
  session.provider.chat = chat

  const ctx = vm.createContext({
    Date, ready: true, roleGeneration: 0, replySendGeneration: 0, workspaceDirFor, chatLife,
    cfgMod: { getConfig: () => ({ currentRole: role.id }) }, getSession: () => ({ session }),
    cancelDefer () {}, touchBuf: [], log () {}, tools: null, confirmFn: null,
    bcastAll (name, receipt) {
      if (name === 'assistant:delta' && receipt.reset) resets.push(receipt)
      if (name === 'assistant:done') deliveries.push(receipt)
      if (name === 'assistant:error') errors.push(receipt)
    },
    langSettings: () => ({ reply: '', sub: 'off' }), LANG_NAME: {}, permSettings: () => ({}),
    companionCfg: () => ({ visionOn: false, readReply: false }), memoryExtract () {},
    questionReceipts: { register: () => null, invalidate () {} }, questionScope: () => ({}), questionSenders: () => [],
    require (id) {
      if (id === '../companion') return { onUserSpoke () {}, draftResolve: () => gates.draft || null,
        attentionLineNow: life.attentionLineNow, draftChatBlocks: () => [],
        lifeNarrativeNow: life.lifeNarrativeNow, preoccNow: life.preoccBlock }
      if (id === '../companion/triage') return { judgeUtterance: () => gates.triage, recentAmbient: () => '', noteAmbient () {} }
      if (['../petBridge', '../fullscreen', '../companion/pet', '../companion/inner', '../companion/ttsTiming'].includes(id)) return {}
      return host(id)
    }
  })
  vm.runInContext(section(assistant, 'async function handleSend (', '/** 切换激活角色'), ctx)
  ctx.ipcMain = { handle: (name, fn) => { if (name === 'assistant:clear-history') ctx.clearHistory = fn } }
  vm.runInContext(section(assistant, "ipcMain.handle('assistant:clear-history'", "ipcMain.handle('assistant:memory-list'"), ctx)
  const begin = text => activity.begin({ dir, workspace: dir, roleId: role.id, kind: 'write', subject: '折纸船', initialText: text })
  const { activityId } = begin('草稿甲只写了开头')
  return { activity, expression, begin, activityId, dir, ctx, chatLife, requests, deliveries, errors, resets, gates,
    attentionLine: life.attentionLineNow, attentionState,
    get session () { return session },
    restart () {
      session = new Session(role)
      session.provider.chat = chat
    },
    advance: ms => { clock += ms },
    setReply: value => { reply = value },
    send: (text, voice = false, channel = 'desktop', images = []) => ctx.handleSend(null, text, images, voice, channel),
    preocc: text => life.preoccBlock(Date.now(), text) }
}

module.exports = { createHost }
