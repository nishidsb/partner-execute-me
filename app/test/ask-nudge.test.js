/**
 * 0.98.6 问了会催 —— 等待链的三段节奏与作废规则专项。
 *
 * 主人 11-24：需要他及时接话的地方，她一直干等，没有催促也没有小脾气——缺活人感。
 * 契约：
 *   · 真的在问（intent=ask）才进等待队列（0.81.0 原账，不回退）；
 *   · 第一催（顺口捡话头）→ 第二催（带点小脾气）→ 放下（只留 unanswered 事实，原有链）；
 *   · 节奏每次各自抽样（重尾分段），不是固定闹钟；一轮 sweep 最多催一次；
 *   · 他开口了/人不在/游戏学习/晚安静默/负反馈关/总开关关 → 不催不记；
 *   · 催促排程随条目落盘，重启不清零；旧文件没有排程字段 → 当场补抽。
 */
const test = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const self = require('../src/main/companion/self')
const inner = require('../src/main/companion/inner')

// A3 policy fixture: transport admission is covered by the dedicated real-bridge suite.
let confirmedFixtureSeq = 0
function confirmedAsk(text, opts = {}) {
  const actor = require('../src/main/companion/inner')
  const proof = require('../src/main/assistant/replyReceipt').petProof(text, { seq: ++confirmedFixtureSeq, displayed: true }, actor.waitingContext())
  return actor.noteSayTimeout(text, { ...opts, proof })
}

function tmpWs () {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ryza-asknudge-'))
  self.ensure(dir)
  return dir
}

function ctxOf (ws, extra) {
  return Object.assign({
    wsDir: ws, roleId: 'a3-policy-control',
    log: () => {},
    feedback: 'on',
    cfgGet: () => ({ coldShoulderOn: true, coldShoulderMin: 3 }),
    idleSec: () => 0,
    exempt: () => false
  }, extra || {})
}

function pendingFile (ws) { return path.join(ws, 'self', 'pending-says.json') }
function readPending (ws) {
  try { return JSON.parse(fs.readFileSync(pendingFile(ws), 'utf8')) } catch { return [] }
}

/** 钉住 Math.random 在上限（每段取 hi）：第一催≈140s、第二催≈+240s、放下≈+200s */
function pinRandom (fn) {
  const orig = Math.random
  Math.random = () => 0.9999
  try { return fn() } finally { Math.random = orig }
}

test('A3 被动窗口：复用原分钟设置与1至30分钟夹值，不再调度催促抽样', () => {
  const ws=tmpWs();let minutes=3,on=true
  inner.setContext(ctxOf(ws,{cfgGet:()=>({coldShoulderOn:on,coldShoulderMin:minutes})}))
  for(const [value,expected] of [[1,60000],[3,180000],[30,1800000],[31,1800000],[0,180000],[-1,180000]]){minutes=value;assert.equal(inner.snubWindowMs(),expected)}
  on=false;assert.equal(inner.snubWindowMs(),0)
})

test('A3 登记：确认过的ask才进被动队列，原始确认时间不靠抽样', () => {
  const ws = tmpWs(); inner.setContext(ctxOf(ws)); const t0 = Date.now()
  assert.equal(inner.noteSayTimeout('没有回执的问题？', { intent:'ask', kind:'chat' }), false)
  assert.equal(confirmedAsk('普通分享。', { intent:'tell', kind:'watch' }), false)
  assert.equal(confirmedAsk('今晚想吃什么？', { intent:'ask', kind:'nudge' }), true)
  const p = readPending(ws)[0]
  assert.equal(p.intent, 'passive-ask'); assert.equal(p.active, true)
  assert.equal(p.expiresAt - p.at, 180000); assert.ok(p.at >= t0)
  assert.equal(p.nextNudgeAt, undefined); assert.equal(p.nudges, undefined)
})

test('A3 旧排程/重启：精确前镜像保留，不补造确认或恢复催促', () => {
  const ws = tmpWs(); inner.setContext(ctxOf(ws))
  assert.equal(confirmedAsk('写完了吗？', { intent:'ask', kind:'nudge' }), true)
  const before = fs.readFileSync(pendingFile(ws))
  inner.setContext(ctxOf(tmpWs())); inner.setContext(ctxOf(ws))
  assert.equal(inner.waitingStatus().active.length, 0)
  assert.equal(readPending(ws)[0].intent, 'inactive-a3')
  assert.ok(fs.readdirSync(path.dirname(pendingFile(ws))).some(name => name.includes('.pre-a3.') && fs.readFileSync(path.join(path.dirname(pendingFile(ws)),name)).equals(before)))
  fs.writeFileSync(pendingFile(ws), JSON.stringify([{ at:Date.now()-10000,text:'旧问句',intent:'ask',nudges:0,nextNudgeAt:Date.now()-1 }]))
  inner.setContext(ctxOf(tmpWs())); inner.setContext(ctxOf(ws))
  assert.equal(inner.waitingStatus().active.length, 0); assert.equal(readPending(ws)[0].originalIntent, 'ask')
})

test('A3 两条已确认问句：被动并存，到期无任何自动催问', () => {
  const ws = tmpWs(), nudges = [], unanswered = []
  inner.setContext(ctxOf(ws, { onNudge:x=>nudges.push(x), onUnanswered:x=>unanswered.push(x) }))
  const t0=Date.now()
  assert.equal(confirmedAsk('第一条问题？', {intent:'ask',kind:'nudge'}),true)
  assert.equal(confirmedAsk('第二条问题？', {intent:'ask',kind:'nudge'}),true)
  inner.sweepSays(t0+1000);assert.equal(inner.waitingStatus().active.length,2)
  inner.sweepSays(t0+181000);assert.equal(inner.waitingStatus().active.length,0)
  assert.deepEqual(nudges,[]);assert.deepEqual(unanswered,[])
})

test('A3 新发话/总开关/负反馈关闭：结束或拒绝被动等待', () => {
  const ws=tmpWs(),nudges=[];let shoulderOn=true
  inner.setContext(ctxOf(ws,{onNudge:x=>nudges.push(x),cfgGet:()=>({coldShoulderOn:shoulderOn,coldShoulderMin:3})}))
  assert.equal(confirmedAsk('有一个问题？',{intent:'ask',kind:'nudge'}),true)
  inner.noteUser('先说另一件事。');assert.equal(inner.waitingStatus().active.length,0)
  shoulderOn=false;assert.equal(confirmedAsk('开关关着？',{intent:'ask',kind:'nudge'}),false)
  shoulderOn=true;inner.setContext(ctxOf(ws,{feedback:'off'}))
  assert.equal(confirmedAsk('负反馈关着？',{intent:'ask',kind:'nudge'}),false)
  assert.deepEqual(nudges,[])
})
