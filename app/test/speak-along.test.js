/* 0.52.2 边说边演（第二批·语音分句并发+内联动作标记）
 * 静态护栏 + extractInlineAct keepMarkers 功能测试。
 * 防的是：动作又回到「回复一出就立刻全播」、段号错位、标记念出来。 */
const test = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const path = require('path')

const R = (p) => fs.readFileSync(path.join(__dirname, p), 'utf8')

test('0.52.2 extractInlineAct keepMarkers：标记按原位置折叠，clean 剥净（0.64.7 契约反转：出口翻成中文词）', () => {
  const petBridge = require('../src/main/petBridge')
  // [action:] 语义标签 —— 0.64.7 出口统一翻译：折成中文词（渲染层 SPINE_WORD_MAP 零英文键）
  const r1 = petBridge.extractInlineAct('こんにちは。[action:wave]またね！', { keepMarkers: true })
  assert.ok(/⟦act:挥手⟧/.test(r1.text), '[action:] 必须折成中文词标记')
  assert.ok(!/⟦act/.test(r1.clean), 'clean 必须剥掉标记')
  assert.deepStrictEqual(r1.actions, ['挥手'])
  assert.strictEqual(r1.clean, 'こんにちは。またね！')
  // 舞台指示【…】映射成动作并带位置
  const r2 = petBridge.extractInlineAct('【照れる】えっと……', { keepMarkers: true })
  assert.ok(/⟦act:action:shy⟧|⟦act:害羞⟧/.test(r2.text), '舞台指示必须折成位置标记')
  assert.ok(!/【/.test(r2.clean), '认出的舞台指示在 clean 里剥掉')
  // 相邻标记合并
  const r3 = petBridge.extractInlineAct('[action:think] [action:wave] どうしよう', { keepMarkers: true })
  assert.ok(/⟦act:思考\/挥手⟧/.test(r3.text), '相邻标记必须合并成一个（中文词）')
  // 旧模式（不传 opts）行为不变：无标记字段
  const r4 = petBridge.extractInlineAct('[action:shy] あ')
  assert.ok(!/⟦act/.test(r4.text), '旧模式不得产生标记')
  assert.deepStrictEqual(r4.actions, ['害羞'])
})

test('0.52.2 spokenOnly 必须剥掉 ⟦act…⟧ 标记（TTS 侧最后防线）', () => {
  const { spokenOnly } = require('../src/main/companion/tts')
  const out = spokenOnly('первое ⟦act:action:wave⟧ 你好呀')
  assert.ok(!/⟦act/.test(out), '标记不得进 TTS 文本')
  assert.ok(/你好呀/.test(out))
})

test('0.65.2 spokenOnly 剥裸旁白：第三人称叙述+引导动词+「台词」→ 只念台词（11-14 21:14 实锤）', () => {
  const { spokenOnly, stripNarrationLead } = require('../src/main/companion/tts')
  // 21:14 实锤原文：旁白没用【】包裹，整段被 TTS 念出来
  const out = spokenOnly('顔を少し横に傾けたが、すぐに元に戻し、声も少し下げて言った。「たっく、何度も言わされるんだね。はい、亲爱的な人さん。これで満足ですか？」')
  assert.ok(/たっく、何度も言わされるんだね/.test(out), '引号内台词必须保留')
  assert.ok(!/傾けた|言った/.test(out), '旁白与引导动词不得进 TTS')
  // 中文形态
  assert.strictEqual(stripNarrationLead('她把脸偏向一旁，低声说道：「真的要说好几遍吗。」'), '真的要说好几遍吗。')
  // 引号打头 = 纯台词，不动
  assert.strictEqual(stripNarrationLead('「こんにちは、またね」'), '「こんにちは、またね」')
  // 无引号 = 无旁白结构，不动
  assert.strictEqual(stripNarrationLead('ただのひとりごとだよ'), 'ただのひとりごとだよ')
  // 前缀没有说话引导动词（正常带引号的引用但不是旁白）→ 不动
  assert.strictEqual(stripNarrationLead('この前「おはよう」って書いてあった'), 'この前「おはよう」って書いてあった')
})

test('0.52.2 分句流水线静态护栏（切分/段号对齐/批量通道）', () => {
  const pet = R('../src/renderer/overlay/pet.js')
  const speechScript = R('../src/shared/speech-script.js')
  // 切分函数存在且按句界切
  assert.ok(pet.includes('function splitSpeechScript'), 'splitSpeechScript 必须存在')
  assert.ok(pet.includes('window.speechScript.splitSpeechScript(text)'), 'renderer 必须使用宿主共用的切分实现')
  assert.ok(/[。！？…\\n]\+\)/.test(speechScript) || /⟦act:\[\^⟧\]\*⟧\|/.test(speechScript), '共享切分正则必须同时认标记与句界')
  // 空段占位：两侧都不得 filter 掉空段（段号错位 = 动作播错位置）
  const comp = R('../src/main/companion/index.js')
  const speechOrch = R('../src/main/companion/speechOrchestrator.js')
  const batchStart = speechOrch.indexOf('async function speakBatchStart')
  const batchSeg = speechOrch.slice(batchStart, speechOrch.indexOf('\n  function currentSpeechSessionScope', batchStart))
  assert.ok(!/\.filter\(\(s\) => s && s\.trim\(\)\)/.test(batchSeg), '主进程批量段不得 filter 空段（段号必须与渲染层对齐）')
  assert.ok(batchSeg.includes("emit(i, { err: 'empty' })"), '空段必须回占位回执（渲染层在等这个段号）')
  // 本地保持单个合成请求，云端保留两路；行为回归在 tts-speech-lifecycle.test.js。
  assert.ok(/ttsLocalPreferred/.test(batchSeg) && /ttsProvider === 'gptsovits'/.test(batchSeg), '本地配置必须进入批量并发选择')
  assert.ok(batchSeg.includes("bcast('companion:speakSeg'"), '合成结果必须逐段推事件')
  // 渲染层：流水线 + 整段兜底都存在
  assert.ok(pet.includes('speakScriptBatch'), '渲染层流水线必须存在')
  assert.ok(pet.includes('speakReply(wholeText, requestId)'), '流水线失败的整段兜底必须保留同一语音请求身份')
  assert.ok(pet.includes("replace(/⟦act:[^⟧]*⟧/g, '')"), '气泡显示必须剥掉标记')
  // preload 暴露
  const pre = R('../src/preload/overlay.js')
  assert.ok(pre.includes('speakBatch') && pre.includes('onSpeakSeg'), 'preload 必须暴露 speakBatch/onSpeakSeg')
  // 动作不再立刻全播（两个出口都不许 invoke('pet_act'）
  // 0.74.0 例外（有意变更）：许愿/情绪词对主人消息直发 invoke（wishWordsIn/moodActsIn
  // 定向词，manual/单条，不是整段回复重播）——护栏改为「不得把整段回复塞进 pet_act」
  const asst = R('../src/main/assistant/index.js')
  assert.ok(!/invoke\('pet_act'[^)]*(text|reply|full|whole)/i.test(asst), 'assistant 出口不得把整段回复立刻播 pet_act（边说边演接管）')
  assert.ok(!comp.slice(comp.indexOf('0.52.2 边说边演'), comp.indexOf('0.52.2 边说边演') + 1200).includes("invoke('pet_act'"), 'companion 出口不得再立刻播 pet_act')
})
