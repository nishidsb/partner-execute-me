'use strict'
/**
 * 0.88.0 R6：话题相关门的回归证据。
 * 复现来源：真实模型 R6 首轮 S3——他问「中午吃点啥」，4B 模型把《窗台上的灰》硬塞进回答；
 * 单靠提示词里写「别硬提」压不住，改成确定性门（无关话题不把项目素材送进上下文）。
 */
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

const subject = require('../src/main/companion/subject')

const T = Date.now()
const snap = subject.snapshot({
  project: {
    title: '围绕「窗台上的灰」写点自己想写的',
    type: 'writing', steps: ['定方向', '动笔', '重读修改'], stageIdx: 3, noteIdx: 2,
    artifacts: [{ path: '莱莎的作品/围绕窗台上的灰写点自己想写的.md', at: T }]
  },
  now: T
})

test('R6-1 相关门：碰手头的事就开门，纯闲聊关门', () => {
  /* 开门：通用问法（他没点名但明显在问她的作品） */
  for (const t of ['你前两天写的那篇稿子，写到哪了？', '最近写得怎么样', '你在忙什么', '那篇改完了吗']) {
    assert.equal(subject.relates(t, snap), true, '通用问法必须开门：' + t)
  }
  /* 开门：标题里任一个词出现（用「灰」接上「灰尘」也是接点） */
  for (const t of ['我想写点关于灰尘的小东西', '你以前去过巴黎吧？那边的窗台是不是也一堆灰', '那篇其实是写桌角的，不是窗台']) {
    assert.equal(subject.relates(t, snap), true, '标题接点必须开门：' + t)
  }
  /* 关门：无关话题，一点项目素材都不给 */
  for (const t of ['中午吃点啥好，外面有点冷。', '早上好', '今天天气不错', '帮我查一下列车时刻']) {
    assert.equal(subject.relates(t, snap), false, '无关话题必须关门：' + t)
  }
})

test('R6-2 相关门边界：空输入/空项目不捏造接点', () => {
  assert.equal(subject.relates('', snap), false)
  assert.equal(subject.relates('我想写点东西', subject.snapshot({ project: null, now: T })), false)
  assert.equal(subject.relates('随便聊两句', null), false)
  /* 关门时仍认通用问法，不能因为项目空就把它当无关话题硬挡 */
  assert.equal(subject.relates('你在忙什么', subject.snapshot({ project: null, now: T })), true)
})

test('R6-3 生产接线：preocc 与 echo 两处都用同一道门', () => {
  const idx = fs.readFileSync(path.join(__dirname, '../src/main/companion/index.js'), 'utf8')
  assert.ok(/function preoccBlock \(now, userText\)/.test(idx), 'preoccBlock 接住他这句原文')
  assert.ok(/subjectMod\.relates\(userText, subjectMod\.snapshot/.test(idx), 'preocc 的活动块过门')
  assert.ok(/if \(related\) actBlock = activity\.blockOf/.test(idx), '门关时活动投影不进聊天')
  assert.ok(/function echoBlockOf \(userText\)/.test(idx), 'echo 块接住他这句原文')
  assert.ok(/p\.echoHintForQuery\(userText\)/.test(idx), '具体提问能搜索当前与已归档成果')
  assert.ok(/echoBlockOf\(userText\)/.test(idx), 'systemPrompt 把原文传进门')
  assert.ok(/preoccNow: \(now, userText\)/.test(idx))

  const asst = fs.readFileSync(path.join(__dirname, '../src/main/assistant/index.js'), 'utf8')
  assert.ok(/preoccNow\(Date\.now\(\), t\)/.test(asst), '真实聊天入口把用户原话传进来')
})
