'use strict'
/** 0.98.5 两个「活人感」时序修复（主人 11-24 反馈）：
 *  1. 自语/主动开口的节奏记账起点=语音真的播完，不是显示出来那刻——
 *     以前最后一句刚开口就 note，下一句顶着语音尾巴排上来（机器节拍）。
 *  2. 她暂离（⟦away:meal⟧ 去吃饭）到点回来要主动报个到——以前一声不吭，问了才答。
 */
const test = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const path = require('node:path')

const read = (p) => fs.readFileSync(path.join(__dirname, p), 'utf8')

/* ── 1. roleAway 行为级：ttl 到点 = onChange('expire') 且 ended.why='ttl' ── */
test('0.98.5 roleAway：ttl 到点触发 onChange(expire)，ended 带 why=ttl 供宿主报到', () => {
  const roleAway = require('../src/main/companion/roleAway')
  const events = []
  let t = 1_700_000_000_000
  const ra = roleAway.create({
    now: () => t,
    log: () => { },
    onChange: (evn, st) => events.push({ evn, why: st && st.ended && st.ended.why, kind: st && st.ended && st.ended.kind, awayMs: st && st.ended && st.ended.awayMs })
  })
  const b = ra.tryBegin({ ok: true, kind: 'meal', reason: '去吃饭', resume: '回来接着写' }, 'ryza')
  assert.ok(b.ok, '暂离开始')
  t += 46 * 60 * 1000 // 越过默认 45 分钟 TTL
  const s = ra.status() // 读时结算 → expire
  assert.equal(s.active, false, '到点不再活跃')
  const ev = events.find((e) => e.evn === 'expire')
  assert.ok(ev, 'onChange 收到 expire 事件')
  assert.equal(ev.why, 'ttl', 'ended.why=ttl（宿主凭这个报「回来了」）')
  assert.equal(ev.kind, 'meal', 'kind 透传（报到词按吃饭/办事/歇着分口吻）')
  assert.ok(ev.awayMs >= 45 * 60 * 1000, 'awayMs 透传（报到词里的「离开了多久」）')
  // 她自己宣布回来的（self-resume）事件名是 end、why 不是 ttl —— 宿主不补报到
  const events2 = []
  const ra2 = roleAway.create({ now: () => 1_700_000_000_000, log: () => { }, onChange: (evn, st) => events2.push({ evn, why: st && st.ended && st.ended.why }) })
  ra2.tryBegin({ ok: true, kind: 'meal', reason: 'x' }, 'ryza')
  ra2.end({ roleId: 'ryza', seq: 1, why: 'self-resume' })
  const ev2 = events2.find((e) => e.evn === 'end')
  assert.ok(ev2 && ev2.why === 'self-resume', 'self-resume 走 end 事件且 why 非 ttl')
})

/* ── 2. 静态契约：四处「记账延到播完」的接线 ── */
test('0.98.5 chatter：最后一句的播完等待 + 打断豁免（静态契约）', () => {
  const src = read('../src/main/companion/chatter.js')
  assert.match(src, /let lastRR = null/, '循环里记录最后一句回执')
  assert.match(src, /lastRR = rr && delivered \? rr : lastRR/, '送达才记 lastRR')
  // 记账块：等 waitVoiceDone 之后才 rhythm.note('talk')
  const m = src.match(/if \(spoken && rhythm\) \{[\s\S]*?rhythm\.note\('talk'\)/)
  assert.ok(m, '记账块存在')
  assert.match(m[0], /waitVoiceDone\(Number\(lr\.seq\)/, '先等最后一句播完')
  assert.match(m[0], /wasInterrupted/, '被打断按打断时刻起算')
})

test('0.98.5 index.js：noteTimeAfterVoice 帮手 + sayProactive 回执带 estimateSeconds', () => {
  const src = read('../src/main/companion/index.js')
  assert.match(src, /async function noteTimeAfterVoice \(seq, estimateSeconds, kind\)/, '共享帮手存在')
  assert.match(src, /waitVoiceDone\(s, Math\.max\(8000, est \* 1000 \+ 8000\)\)/, '等待带超时兜底')
  assert.match(src, /estimateSeconds: Number\(r && r\.estimateSeconds\) \|\| 0/, 'sayProactive 回执透传估时')
  // 三处站点（陪学关心/黏人/欢迎回来）都换成延后记账
  assert.match(src, /noteTimeAfterVoice\(pr && pr\.seq, pr && pr\.estimateSeconds\)/, 'sayProactive 站点用帮手')
  assert.ok((src.match(/noteTimeAfterVoice\(/g) || []).length >= 4, '至少四处接入（帮手定义+三站点+报到）')
})

test('0.98.5 回来报到：onChange 钩子 + announceSelfReturn（静态契约）', () => {
  const src = read('../src/main/companion/index.js')
  assert.match(src, /evn === 'end' \|\| evn === 'expire'/, 'expire（ttl 到点）与 end 都接住')
  assert.match(src, /st\.ended\.why === 'ttl'/, '只报到「到点自己回来」；self-resume/召回由回复本身承担')
  assert.match(src, /async function announceSelfReturn \(ended\)/, '报到函数存在')
  assert.match(src, /announceSelfReturn\(st\.ended\)/, 'onChange 里触发')
  assert.match(src, /chatBusy\(\)[^)]*\{[^}]*回来报到不插嘴|chatBusy\(\)\) \{ log\('\[roleAway\] 他正在跟我聊，回来报到不插嘴'\)/, '他正聊天时不插嘴')
  assert.match(src, /\{ meal: '吃完东西', errand: '办完事', rest: '歇够了' \}/, '按暂离种类分口吻')
  assert.match(src, /kind: 'self-return'/, '走 sayProactive 既有闸（静默窗口/负反馈照常生效）')
})

test('0.98.5 watch/curiosity：嘀咕与看屏开口同样延到播完（静态契约）', () => {
  const w = read('../src/main/companion/watch.js')
  assert.match(w, /async function noteAfterVoice \(rhythm, delivered, kind\)/, 'watch 帮手存在')
  assert.match(w, /await noteAfterVoice\(rhythm, delivered, 'time'\)/, '时间观念站点接入')
  assert.match(w, /const delivered = await say\(text\)/, 'speakNow 接住 say 回执（拿到 seq）')
  const c = read('../src/main/companion/curiosity.js')
  assert.match(c, /wasInterrupted/, '好奇嘀咕被打断按打断时刻起算')
  assert.match(c, /waitVoiceDone\(seq, Math\.max\(8000, est \* 1000 \+ 8000\)\)/, '好奇嘀咕等真播完')
})
