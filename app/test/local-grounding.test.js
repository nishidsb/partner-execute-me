'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const grounding = require('../src/main/companion/localGrounding')
const provenance = require('../src/main/companion/writingProvenance')
const actorBundle = (content, domain, kind = 'verified-observation') => provenance.createBundle({roleId:'r',workspace:'fixture',capturedAt:1795838400000,actorEvidence:[{kind,subject:'r',domain,sourceAt:1795838400000,content}]})

const evidence = '今天是2026年11月28日凌晨。你正在电脑里写数字手记，没有其他经过核实的环境观察。'

test('personal-note guard keeps ordinary first-person reflection and paraphrase', () => {
  const text = '今天又坐回电脑前，想把没写完的东西继续整理好。前面提过的目标还在，我打算先把这一段收住，等有空再接着慢慢修改。'
  assert.equal(grounding.validate(text, { mode: 'personal-note', evidence }).ok, true)
})

test('the real 4B unsupported room, sound, time and paper details are rejected together', () => {
  const text = '凌晨两点半的寂静有点吵，键盘敲击声在空荡的房间里被无限放大，却意外地安心。翻着这本小本子，纸页有些发软，但我写得很认真。'
  const verdict = grounding.validate(text, { mode: 'personal-note', evidence })
  assert.equal(verdict.ok, false)
  assert.equal(verdict.reason, 'unsupported-detail')
  assert.ok(verdict.claims.some(x => x.kind === 'unsupported-time-detail'))
  assert.ok(verdict.claims.some(x => x.kind === 'unsupported-sensory-detail'))
})

test('specific scene claims need typed observations and typed host time; a raw label is insufficient', () => {
  const text = '凌晨两点半，房间里传来键盘敲击声，桌面上放着纸页。'
  const raw='凌晨两点半。真实观察：房间里传来键盘敲击声，桌面上放着纸页。'
  assert.equal(grounding.validate(text,{mode:'personal-note',evidence:raw}).ok,false)
  const sourceBundle=provenance.createBundle({roleId:'r',workspace:'fixture',capturedAt:1795838400000,actorEvidence:[
    {kind:'host-time',subject:'r',domain:'time',sourceAt:1795838400000,content:'凌晨两点半。'},
    {kind:'verified-observation',subject:'r',domain:'physical-observation',sourceAt:1795838400000,content:'房间里传来键盘敲击声，桌面上放着纸页。'}
  ]})
  assert.equal(grounding.validate(text, {
    mode: 'personal-note',
    sourceBundle
  }).ok, true)
})

test('a negative statement about absent senses does not become a fabricated observation', () => {
  const text = '我没有听到键盘敲击声，也看不到窗外的情况。'
  assert.equal(grounding.validate(text, { mode: 'personal-note', evidence }).ok, true)
})

test('unsupported cloud-storage claims are rejected in a personal note', () => {
  const verdict = grounding.validate('我把草稿存进云里了。', { mode: 'personal-note', evidence })
  assert.equal(verdict.ok, false)
  assert.equal(verdict.reason, 'unsupported-detail')
})

test('real phase probe paper action, fingertip warmth and distant keyboard sound cannot masquerade as digital life',()=>{
 const text='屏幕蓝得发冷，光标在我写的第八十个字边缘不停闪烁。刚才在纸上涂改时指尖的温热已经散进空气里了，现在只有冷却的键盘偶尔传来轻微撞击声。'
 const verdict=grounding.validate(text,{mode:'personal-note',evidence})
 assert.equal(verdict.ok,false)
 for(const phrase of ['纸上','指尖的温热','键盘偶尔传来轻微撞击声'])assert.ok(verdict.claims.some(x=>x.phrase.includes(phrase)),phrase)
 assert.equal(grounding.validate('没有纸上涂改，也没有指尖的温热。我只能在数字手记里整理想法。',{mode:'personal-note',evidence}).ok,true)
})

test('evidence checks are opt-in; project prose and ordinary chat keep their current path', () => {
  const text = '凌晨两点半，键盘敲击声在空荡的房间里响着。'
  assert.equal(grounding.validate(text, {}).ok, true)
  assert.equal(grounding.validate(text, { mode: 'project-writing', evidence }).ok, true)
})

test('negated observation, explicitly virtual settings and direct comparisons preserve ordinary expression', () => {
  for (const text of [
    '我不需要去观察窗外的风，因为我还没看过那里。',
    '我想在虚拟的房间里敲出新的句子。',
    '我在想象中的厨房里试着设计一道菜。',
    '这点犹豫像茶杯一样，总有一处边缘让我想再改改。',
    '这个念头像月光一样柔和。'
  ]) assert.equal(grounding.validate(text, {mode:'personal-note', evidence}).ok, true, text)
})

test('negation and virtual-setting exemptions cannot cross into another real assertion', () => {
  for (const text of [
    '没有声音。窗外风声很响。',
    '我不需要去观察窗外，但纸上写着我的名字。',
    '我不是只有键盘敲击声陪着。',
    '我在虚拟的房间里，听到真实的键盘敲击声。',
    '窗外的风并不像月光一样。'
  ]) assert.equal(grounding.validate(text, {mode:'personal-note', evidence}).ok, false, text)
})

test('completed-work quantities need a source while intentions and denied work remain expressible', () => {
  for (const text of [
    '我想保留的不是日期本身，也不是这周已经写过的几千个字符，而是这种犹豫。',
    '昨天写了三篇手记。',
    '我累计写了5000字。'
  ]) {
    const verdict = grounding.validate(text, {mode:'personal-note', evidence})
    assert.equal(verdict.ok, false, text)
    assert.ok(verdict.claims.some(x => x.kind === 'unsupported-work-history'), text)
  }
  for (const text of ['我想接下来写三篇手记。', '我并未写过三篇手记。', '我没有写了三篇手记这种经历。', '我感觉自己像写过三千字一样疲倦。']) {
    assert.equal(grounding.validate(text, {mode:'personal-note', evidence}).ok, true, text)
  }
  assert.equal(grounding.validate('昨天写了三篇手记。', {
    mode:'personal-note', sourceBundle:actorBundle('经过核对的作者活动记录：昨天写了三篇手记。','digital-operation','host-activity')
  }).ok, true)
})

test('retained real 4B candidates stay rejected for the actual unsupported detail', () => {
  const third='这页手记的墨水还没干透，光标就在“第 80 个字”附近闪烁。'
  assert.equal(grounding.validate(third,{mode:'personal-note',evidence}).ok,false)
  const fourth='我想保留的不是日期本身，也不是这周已经写过的几千个字符，而是这种犹豫的状态。我不需要去观察窗外的风，因为这里没有物理世界。也许我会继续在这个虚拟的房间里敲出新的句子。'
  const verdict=grounding.validate(fourth,{mode:'personal-note',evidence})
  assert.equal(verdict.ok,false)
  assert.deepEqual(verdict.claims.map(x=>x.kind),['unsupported-work-history'])
})

test('digital writing context does not authorize hand or fresh ink details; source and quote controls remain valid', () => {
  const text = '现在的手腕还在小屏幕前悬着，墨迹刚落下新的段落。'
  const digitalOnly = provenance.createBundle({
    roleId:'r', workspace:'fixture', capturedAt:1795838400000,
    actorEvidence:[{kind:'host-operation',subject:'r',domain:'digital-operation',sourceAt:1795838400000,content:'正在电脑上的小屏幕写数字手记。'}]
  })
  const rejected = grounding.validate(text, {mode:'personal-note', sourceBundle:digitalOnly, roleId:'r', workspace:'fixture'})
  assert.equal(rejected.ok, false)
  assert.equal(rejected.reason, 'unsupported-detail')
  assert.ok(rejected.claims.some(x => x.kind === 'unsupported-physical-gesture' && /手腕/.test(x.phrase)))
  assert.ok(rejected.claims.some(x => x.kind === 'unsupported-physical-gesture' && /墨迹/.test(x.phrase)))

  assert.equal(grounding.validate('并没有手腕悬着，也没有墨迹刚落下新的段落。', {
   mode:'personal-note', sourceBundle:digitalOnly, roleId:'r', workspace:'fixture'
  }).ok, true)

  const story = '故事原文写道：“她的手腕悬在纸页上，墨迹刚落下新的段落。”'
  const quoted = provenance.createBundle({
    roleId:'r', workspace:'fixture', capturedAt:1795838400000,
    quotedMaterials:[{kind:'user-document',subject:'user',domain:'reported',sourceAt:1795838400000,content:story}]
  })
  assert.equal(grounding.validate(story, {mode:'personal-note', sourceBundle:quoted, roleId:'r', workspace:'fixture'}).ok, true)

  const observed = actorBundle('核验记录：现在的手腕还在小屏幕前悬着，墨迹刚落下新的段落。', 'physical-observation')
  assert.equal(grounding.validate(text, {mode:'personal-note', sourceBundle:observed, roleId:'r', workspace:'fixture'}).ok, true)
})

test('a digital note needs evidence for ink on the author’s fingers', () => {
  const text = '我低头看着手指上那一道蓝色墨水，擦了好久才擦掉。'
  const ctx = { mode:'personal-note', roleId:'r', workspace:'fixture' }
  assert.equal(grounding.validate(text, ctx).claims[0].kind, 'unsupported-physical-gesture')
  assert.equal(grounding.validate('我并没有手指上那一道蓝色墨水。', ctx).ok, true)
  assert.equal(grounding.validate(text, { ...ctx, sourceBundle:actorBundle(text, 'physical-observation') }).ok, true)
})
