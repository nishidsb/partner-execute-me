'use strict'
const vm = require('node:vm')

// Run the production entry functions. Only UI/device adapters and unrelated
// background services are inert; activity, goals, needs, inner and memory are real.
module.exports = function install (host, section, adapters) {
  const noop = () => {}
  Object.assign(host, {
    dreamRunScope: { invalidate: noop }, cancelSpeech: noop, blankInst: null,
    desktopAwarenessInst: null, narrationPreparation: null, stageInst: null,
    getPresence: () => ({ setContext: noop, noteUserMessage: () => '' }),
    loadNudgeRec: () => null, saveNudgeRec: noop,
    activity: adapters.activity, expression: { setWsDir: noop, sweep: () => [], due: () => [] },
    noteActivityWorkMemory: async () => {}, noteActivityDone: noop,
    selfImage: { setWsDir: noop }, studyDb: null, sweepDanglingStudy: noop,
    needsInst: null, projectsInst: null, styleMod: { load: () => [] }, stylePool: [],
    global: {}, BOOT_AT: Date.now(),
    setInterval: () => ({ unref: noop }),
    pet: { refresh: noop }, syncUserProfile: noop, win: null,
    store: { patchGlobal: ({ companion }) => Object.assign(adapters.cfg, companion) },
    character: adapters.character,
    memory: adapters.memory
  })
  host.userEvents = host.require('./userEvents')
  Object.defineProperty(host, 'curWsDir', { configurable: true, get: adapters.workspace, set: adapters.setWorkspace })
  const body = [
    section('function syncInner (char)', '\n/** 切换当前角色'),
    section('function switchChar (id)', '\n/** 主窗口'),
    section('function patchCfg (patch)', '\n/* ---------------- 自设'),
    section('function noteInteractionPreference (text)', '\n/** 最近几条对话')
  ].join('\n')
  vm.runInContext(body, host)
}
