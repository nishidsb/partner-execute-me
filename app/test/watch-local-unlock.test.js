'use strict'
/** 0.64.3 看屏解锁三件（镔 19:13「调用本地模型的话，看屏这些也可以解锁限制，前提是没在玩游戏」）：
 *  ① 判读切本地优先（talkFreeNow 活跃→chatForWatch，云端只兜底）② 看屏节奏解耦开口预算
 *  ③ 观察记忆流 10min→3min（全屏游戏仍 10min） */
const test = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const path = require('node:path')

const indexSrc = fs.readFileSync(path.join(__dirname, '../src/main/companion/index.js'), 'utf8')
const watchSrc = fs.readFileSync(path.join(__dirname, '../src/main/companion/watch.js'), 'utf8')

test('0.64.3 判读本地优先：watch chat 先走 chatForWatch，失败/空/本地不在线才回退云端', () => {
  // chatForWatch 存在且配方正确（关思维链 + 掐长度）
  assert.match(indexSrc, /function chatForWatch/, 'index.js 有 chatForWatch')
  assert.match(indexSrc, /reasoning_effort: 'none', max_tokens: 500/, '判读本地调用关思维链+掐长度')
  // watch chat 回调里的顺序：先本地（talkFreeNow 门）后云端兜底
  const chatCb = indexSrc.slice(indexSrc.indexOf('chat: async ({ messages, automatic })'), indexSrc.indexOf('getContext: () =>'))
  assert.ok(chatCb.length > 0 && chatCb.length < 5000, '定位到 watch chat 回调')
  assert.match(chatCb, /automatic && c.desktopAwarenessOn/, '新自动路径不允许进入旧云端回退')
  const localFirst = chatCb.indexOf('talkFreeNow()')
  const localCall = chatCb.indexOf('chatForWatch(')
  const cloudCall = chatCb.indexOf('llm.chatStream({')
  assert.ok(localFirst >= 0, '判读前先问 talkFreeNow（本地在线才走免预算线）')
  assert.ok(localCall >= 0 && localCall < cloudCall, '本地判读在云端兜底之前')
  assert.match(chatCb, /回退云端/, '失败/空回复要回退云端，绝不哑')
})

test('0.64.3 看屏节奏解耦：免预算线活跃时不因开口预算紧而看懒', () => {
  assert.match(watchSrc, /freeTalk[\s\S]*?if \(!freeTalk && rhythm\)/, 'mute()=true（本地线活跃）时跳过预算减速')
  assert.match(watchSrc, /Math\.max\(60, Number\(cfg\.watchIntervalSec\)/, '看屏 60s 下限保留（CPU 上 VL 推理的真实节奏）')
})

test('0.64.3 观察记忆流：普通 3 分钟，全屏（游戏）仍 10 分钟', () => {
  assert.match(watchSrc, /OBSERVE_GAP_MS = 3 \* 60 \* 1000/, '普通间隔收紧到 3 分钟')
  assert.match(watchSrc, /OBSERVE_GAP_FULL_MS = 10 \* 60 \* 1000/, '全屏游戏保持 10 分钟')
  assert.match(watchSrc, /isFullscreen\(\)\) \? OBSERVE_GAP_FULL_MS : OBSERVE_GAP_MS/, '按全屏状态选间隔')
})
