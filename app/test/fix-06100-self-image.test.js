'use strict'
/* 0.61.0 自我形象：形象早给了（Spine 模型），提示词里却一个字没提——她不知道
 * 自己长什么样、不知道这具身体会做什么，动作显得像「代码强制的」。
 * 修法 = selfImage.js 单源块（模样 + 当前姿态 + 坐/站动作词表）注入四条链路，
 * 词表每个词都锁定真实存在于 renderer SPINE_WORD_MAP（学不存在的词=身体做不出来）。 */
const { test } = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const path = require('node:path')
const selfImage = require('../src/main/companion/selfImage')

test('模样块：有外貌、有「看得见的身体」认知', () => {
  const t = selfImage.APPEARANCE
  assert.ok(t.includes('长发') && t.includes('眼睛') && t.includes('白衬衫') && t.includes('牛仔短裤'), '外貌要素齐全')
  assert.ok(t.includes('看得见的身体'), '点明桌面上有身体')
  assert.ok(t.includes('他看得见你的一举一动'), '他知道她长什么样')
})

test('动作词表：每个词都在 SPINE_WORD_MAP 对应姿态下真实存在', () => {
  global.window = global
  require('../src/renderer/shared/spine-words')
  const map = global.SPINE_WORD_MAP
  const split = (s) => s.split('、').map((w) => w.trim()).filter(Boolean)
  const sit = split(selfImage.SIT_WORDS)
  const stand = split(selfImage.STAND_WORDS)
  assert.ok(sit.length >= 20 && stand.length >= 15, '词表规模足够她挑')
  for (const w of sit) {
    assert.ok(map[w] && map[w].sit, '坐姿词存在：' + w)
  }
  for (const w of stand) {
    assert.ok(map[w] && map[w].stand, '站姿词存在：' + w)
  }
})

test('姿态行：坐/趴用坐姿词组，走/站用站姿词组，被拎着不让摆词', () => {
  assert.ok(selfImage.postureLine('正坐在一张卡片上休息').includes('坐着时'), '坐卡→坐姿')
  assert.ok(selfImage.postureLine('正趴在某个窗口的顶边（窗台）上').includes('坐着时'), '趴窗台→坐姿')
  assert.ok(selfImage.postureLine('正在屏幕上往右走（自己溜达）').includes('站着时'), '走动→站姿')
  const drag = selfImage.postureLine('正被他拎在手里')
  assert.ok(drag.includes('先别用'), '被拎着→别摆词')
  assert.strictEqual(selfImage.postureLine(null), '', '没有快照就不注入姿态行')
})

test('完整块含词表与姿态，mini 块不含词表', () => {
  const full = selfImage.blockOf('正坐在地上休息')
  assert.ok(full.includes('坐着时') && full.includes('托腮') && full.includes('猫爪'), '完整块=模样+姿态+词表')
  const mini = selfImage.miniOf('正坐在地上休息')
  assert.ok(mini.includes('你的样子') && mini.includes('坐着时'), 'mini=模样+姿态')
  assert.ok(!mini.includes('晃脚') && !mini.includes('猫爪'), 'mini 不带词表（模样段提到的托腮不算）')
  // node 测试环境 require pet 会失败（electron），petActivity 必须优雅返回 null 而不是抛
  assert.strictEqual(selfImage.petActivity(), null)
})

test('四条生成链路全部接线（静态锁）', () => {
  const R = (f) => fs.readFileSync(path.join(__dirname, '../src/main/companion', f), 'utf8')
  const idx = R('index.js')
  assert.ok(idx.includes("key: 'selfimage'") && idx.includes('selfImage.blockOf(selfImage.petActivity())'), '主聊天信封（带姿态）')
  assert.ok(idx.includes('【动作的自动调用】你在屏幕里有角色形象（样子与动作词表见「你的样子」那段）') && idx.includes('不能接触屏幕外的实物') && idx.includes('中文动作词'), 'petact 教学指向词表并保留现实边界')
  const ch = R('chatter.js')
  assert.ok(ch.includes('senses.blockOf(cfgGet) + \'\\n\' + selfImage.blockOf(selfImage.petActivity())'), '嘀咕 decide（带姿态）')
  const w = R('watch.js')
  assert.ok((w.match(/selfImage\.miniOf\(selfImage\.petActivity\(\)\)/g) || []).length >= 2, '看屏两处 sys（mini）')
  const au = R('autonomy.js')
  assert.ok((au.match(/selfImage\.miniOf\(selfImage\.petActivity\(\)\)/g) || []).length >= 2, '自主活动两处 sys（mini）')
})

test('pet.js 活动快照文案不再有「主人」漏网（0.58.5 补扫）', () => {
  const src = fs.readFileSync(path.join(__dirname, '../src/main/companion/pet.js'), 'utf8')
  for (const bad of ['正被主人拎在手里', '（主人按了暂停）']) {
    assert.ok(!src.includes(bad), '不应出现：' + bad)
  }
  assert.ok(src.includes('正被他拎在手里') && src.includes('（他按了暂停）'), '已改为「他」')
})
