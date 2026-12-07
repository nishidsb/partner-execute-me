'use strict'
/**
 * 0.64.2 在场面孔与文风层回归
 * 主人 11-14 三连反馈：
 *  ① 「我明明一直都在的，只是没有说话」——chatter 在他到场沉默时仍用「你现在一个人待着」
 *     的 frame，她只能编「久しぶりね」「主人回来啦」这类没发生的事。
 *  ② 「自己说的话没有及时进入聊天记录」。
 *  ③ 「文字间表达动作是个小好处，不应该优化掉」——参考案例式旁白要有文风层教法。
 */
const test = require('node:test')
const assert = require('node:assert')
const path = require('node:path')
const APP = path.join(__dirname, '..')

test('chatter: 三副面孔按在场分（FRAME_NEARBY 0.64.2）', () => {
  const chatter = require(path.join(APP, 'src/main/companion/chatter.js'))
  assert.ok(chatter.FRAME_NEARBY, 'FRAME_NEARBY 必须存在')
  assert.ok(chatter.FRAME_NEARBY.includes('本机交互证据'), 'nearby 保留真实交互证据')
  assert.ok(chatter.FRAME_NEARBY.includes('不编造'), 'nearby 禁止编造离开或返回经历')
  assert.ok(String(chatter.DECIDE_BODY).includes('绝不编造没发生的事'), '反编造硬规则在场')
})

test('speech.js buildSection: 旁白文风层与现实边界（0.64.2）', () => {
  const speech = require(path.join(APP, 'src/shared/speech.js'))
  const sec = speech.buildSection({ lang: 'ja' })
  assert.ok(sec.includes('七、旁白与现实边界'), '旁白+现实边界一节在场')
  assert.ok(sec.includes('用【】包住'), '旁白标记教法在场')
  assert.ok(sec.includes('不等于他离开过'), '「安静≠离开」点破在场')
  // 旧节没有被挤掉
  assert.ok(sec.includes('四、允许不完整'))
})
