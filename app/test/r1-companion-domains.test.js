'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const presenceMod = require('../src/main/companion/presence')
const contactSessionMod = require('../src/main/companion/contactSession')
const activeCompanionship = require('../src/main/companion/activeCompanionship')
const { createPresenceGate } = require('../src/main/companion/presenceGate')

test('R1-1: presenceGate 导入无副作用，睡眠门禁与用户回归判定与权威 owner 一致', () => {
  let sleeping = true
  let idleSec = 600
  let snapshot = { available: true, humanIdleMs: 600000 }
  let nudgeRec = { workspace: 'ws-a', sleepArmed: 1, sleepEvent: { at: Date.now() - 1000 } }
  let presenceCalls = 0
  const spyPresence = {
    createPresence: (opts) => {
      presenceCalls++
      return presenceMod.createPresence(opts)
    }
  }
  const gate = createPresenceGate({
    presence: spyPresence,
    inputSource: { singleton: { snapshot: () => snapshot }, idleSec: () => idleSec },
    activeCompanionship,
    contactSessionMod,
    sleepQuietNow: () => sleeping,
    getNudgeRec: () => nudgeRec,
    cfg: () => ({}),
    study: { active: () => false },
    getStudySess: () => null,
    inner: { hushAllows: () => true },
    chatBusy: () => false,
    isGameHeavyNow: () => false,
    getPetBridge: () => ({ voiceStats: () => ({ lastSpeakSeq: 0 }), voiceOutcome: () => ({ status: 'idle' }), speaking: () => false }),
    getPowerMonitor: () => ({ getSystemIdleState: () => 'active' }),
    getInUse: () => ({ now: () => false }),
    log: () => { }
  })
  assert.equal(presenceCalls, 0, '创建后按需才初始化 presence 单例')

  // 用户声明睡眠 → 门禁放行=false
  const gSleep = gate.activeExpressionGate()
  assert.equal(gSleep.ok, false)
  assert.equal(gSleep.why, 'user-sleep')
  assert.equal(gate.userAwakeNow(), false)
  assert.equal(presenceCalls, 1)

  // 用户明确宣布回来（且输入活跃）→ 门禁恢复
  sleeping = false
  idleSec = 0
  const now = Date.now()
  snapshot = { available: true, humanIdleMs: 0 }
  nudgeRec = { workspace: 'ws-a', sleepArmed: 0 }
  gate.getPresence().noteUserMessage('我回来了')
  assert.equal(gate.presenceState(), 'here')
  assert.equal(gate.userAwakeNow(), true)

  // 切角色 resetContactSession 安全可调用
  gate.resetContactSession()
})
