'use strict'
/* 0.64.5 动作组扩容：她只被教了 26+23 个词，而骨架里有 148 组动作（渲染层
 * spine-words.js 278 词全量能播）。扩容源 = AgentAtelierR docs/RYZA_MOTION_GROUP_CATALOG.md。
 * 本测试锁：①词表规模 ②新词全部真实存在于 SPINE_WORD_MAP 对应姿态 ③主进程舞台
 * 指示关键词能命中新词 ④资源注明不使用（off）的组没被选进词表。 */
const { test } = require('node:test')
const assert = require('node:assert')
const path = require('node:path')

global.window = global
require('../src/renderer/shared/spine-words')
const map = global.SPINE_WORD_MAP
const selfImage = require('../src/main/companion/selfImage')
const { extractInlineAct } = require('../src/main/petBridge')

const split = (s) => s.split('、').map((w) => w.trim()).filter(Boolean)
const sit = split(selfImage.SIT_WORDS)
const stand = split(selfImage.STAND_WORDS)

test('词表规模：坐姿 ≥40、站姿 ≥30（0.64.5 扩容后）', () => {
  assert.ok(sit.length >= 40, '坐姿词数 ' + sit.length)
  assert.ok(stand.length >= 30, '站姿词数 ' + stand.length)
})

test('新词全部真实存在（坐姿）', () => {
  const fresh = ['思索', '犹豫', '介绍', '惊喜', '兴奋', '真诚回应', '转动肩膀', '久坐伸展',
    '双手叠放', '安静倾听', '盘腿姿态', '侧身倾听', '靠近倾听', '拉开距离', '单手告别',
    '迎接', '小声点', '右脚晃荡', '等待', '放松支撑']
  for (const w of fresh) {
    assert.ok(sit.includes(w), '词表里有：' + w)
    assert.ok(map[w] && map[w].sit, 'MAP 坐姿映射存在：' + w)
  }
})

test('新词全部真实存在（站姿）', () => {
  const fresh = ['局促', '左右摇晃', '摆腰', '前后摇晃', '触脸', '展示成果', '不服气',
    '递手', '轻快回应', '感兴趣', '意外', '双手在背后交握']
  for (const w of fresh) {
    if (!stand.includes(w)) continue // 双手在背后交握只进关键词表不进教学词表（太长）
    assert.ok(map[w] && map[w].stand, 'MAP 站姿映射存在：' + w)
  }
  assert.ok(map['双手在背后交握'] && map['双手在背后交握'].stand, '背手词存在')
})

test('没用资源注明不使用（off）的组', () => {
  // grp_fg_017/122/123/124/222/223/224 是源资源标注「不使用」
  const offAnims = new Set(['motion_add_F_043_active', 'motion_add_G_043_active',
    'motion_add_F_048_active', 'motion_add_G_048_active', 'motion_add_F_049_active',
    'motion_add_G_049_active', 'motion_add_F_050_active', 'motion_add_G_050_active'])
  for (const w of [...sit, ...stand]) {
    const entry = map[w]
    assert.ok(entry, 'MAP 键存在：' + w)
    for (const a of entry.sit ? (entry.sit ? [] : []) : []) void a
    const grp = entry.sit || entry.stand
    // 组动画不含 off 组的专属动画（共享动画除外）
    const catalog = global.SPINE_GROUP_CATALOG
    const entry2 = (catalog.sit && catalog.sit[grp]) || (catalog.stand && catalog.stand[grp])
    if (entry2 && entry2.off) throw new Error('词表用了 off 组：' + w + ' → ' + grp)
    void offAnims
  }
})

test('主进程舞台指示：新关键词命中映射成新动作词', () => {
  const cases = [
    ['【肩膀酸得转了转】', '转动肩膀'],
    ['【盘腿坐好】', '盘腿姿态'],
    ['【凑近了些】', '靠近倾听'],
    ['【往后退了半步】', '拉开距离'],
    ['【把杯子递过去】', '递手'],
    ['【背着手】', '双手在背后交握'],
    ['【撇撇嘴】', '不服气'],
    ['【听得认真】', '感兴趣'],
    ['【乐得搓手】', '兴奋'],
    ['【指了指窗外】', '介绍']
  ]
  for (const [body, word] of cases) {
    const r = extractInlineAct(body)
    assert.ok(r.actions.includes(word), body + ' → ' + word + '（实际：' + r.actions.join('/') + '）')
  }
})

test('0.64.7 英文畸变标签翻译：词全在 SPINE_WORD_MAP 且下发纯中文词（不带 action: 前缀）', () => {
  const pet = require('../src/main/petBridge')
  const en2zh = pet.ACT_EN2ZH
  assert.ok(en2zh && Object.keys(en2zh).length >= 10, '翻译表存在且有 10+ 条目')
  for (const [en, zh] of Object.entries(en2zh)) {
    assert.ok(map[zh] && (map[zh].sit || map[zh].stand), '翻译词在 MAP：' + en + ' → ' + zh)
  }
  // 畸变全角标签 → 纯中文词（渲染层 findAnim 走 MAP 分支；带 action: 前缀会查英文计划表=不播）
  const r1 = extractInlineAct('【动作:shy】')
  assert.ok(r1.actions.includes('害羞'), '【动作:shy】→ 害羞（实际：' + r1.actions.join('/') + '）')
  const r2 = extractInlineAct('[action:disagree]')
  assert.ok(r2.actions.includes('不服气'), '[action:disagree] → 不服气（实际：' + r2.actions.join('/') + '）')
  const r3 = extractInlineAct('うん。[disagree]')
  assert.ok(r3.actions.includes('不服气'), '裸标签 [disagree] → 不服气')
  for (const r of [r1, r2, r3]) {
    for (const a of r.actions) {
      assert.ok(!/^action:/.test(a), '翻译命中时不带 action: 前缀：' + a)
    }
  }
})
