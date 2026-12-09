'use strict'
/**
 * 0.86.0（第二轮 B）表达与字幕的异步一致性
 *
 * B1 欢迎生成后重判、按实际投递结果结算
 * B2 迟到字幕只能更新所属消息
 *
 * 两条都要求「用真实事件改变状态」，而不是测试里手动 settle / 直接改目标变量：
 *   · B1 用真实的用户开口事件（expression.dropKind，宿主在 onUserSpoke 里调同一句）
 *     与真实的候选状态机（raise → claim → stillValid → settle）；
 *   · B2 用渲染层同一份归属判定（src/shared/subtitle-route.js，页面与测试共用）。
 */
const test = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const expression = require('../src/main/companion/expression')
const route = require('../src/shared/subtitle-route')

const T = 1_700_000_000_000
const MIN = 60 * 1000

function tmpWs () { return fs.mkdtempSync(path.join(os.tmpdir(), 'ryza-b-')) }

/* ---------------- B1：欢迎的生成后重判 ---------------- */

function raiseBack (dir, o) {
  const opt = o || {}
  return expression.raise({
    dir,
    id: opt.id || 'back:abc',
    kind: 'back',
    sourceAt: opt.sourceAt || T,
    evidence: [{ label: '他离开了', value: '30 分钟', at: T, source: '在场信号' }],
    roleId: opt.roleId || 'ryza',
    workspace: dir,
    data: { awayMs: 30 * MIN }
  })
}

test('B1-1 生成期间他开口 → 在途欢迎被真实事件撤销，重判为 already-dropped', () => {
  const dir = tmpWs()
  raiseBack(dir)
  const got = expression.claim({ dir, id: 'back:abc', by: 'desktop', now: T + 1000, roleId: 'ryza', workspace: dir, genId: 'g1' })
  assert.equal(got.ok, true)

  // 真实宿主事件：onUserSpoke 里调的就是这一句
  const n = expression.dropKind({ dir, kind: 'back', why: 'user-spoke', now: T + 2000 })
  assert.equal(n, 1, '一条在途欢迎被撤销')

  const again = expression.stillValid({ dir, id: 'back:abc', by: 'desktop', now: T + 3000, roleId: 'ryza', workspace: dir, genId: 'g1' })
  assert.equal(again.ok, false)
  assert.match(again.why, /already-dropped:user-spoke/)
})

test('B1-2 静默窗口：出口报 suppressed，候选不记 said、不推进「两次欢迎间隔」', () => {
  const dir = tmpWs()
  raiseBack(dir)
  expression.claim({ dir, id: 'back:abc', by: 'desktop', now: T, roleId: 'ryza', workspace: dir })

  // 真实出口语义：静默窗口里 sayProactive 返回 suppressed（不是 null）
  const suppressed = { outcome: 'suppressed', text: '你回来啦', reason: 'hush', displayed: false, spoken: false, seq: 0 }
  assert.equal(expression.countsAsSaid(suppressed), false, '被收着的话不算说出口')

  const st = expression.settle({ dir, id: 'back:abc', status: 'dropped', why: suppressed.reason, by: 'desktop', now: T + 1000 })
  assert.equal(st.ok, true)
  assert.equal(expression.lastSaidAt({ dir, kind: 'back' }), 0, '没说过 → 间隔账不动')
  const item = expression.list({ dir }).find((i) => i.id === 'back:abc')
  assert.equal(item.status, 'dropped')
  assert.equal(item.dropWhy, 'hush')
  assert.equal(item.saidAt, 0)
})

test('B1-3 候选过期：重判为 expired，不输出也不记 said', () => {
  const dir = tmpWs()
  raiseBack(dir)
  expression.claim({ dir, id: 'back:abc', by: 'desktop', now: T, roleId: 'ryza', workspace: dir })
  const later = T + expression.KINDS.back.ttlMs + 1
  const again = expression.stillValid({ dir, id: 'back:abc', by: 'desktop', now: later, roleId: 'ryza', workspace: dir })
  assert.equal(again.ok, false)
  assert.equal(again.why, 'expired')
  const sweep = expression.sweep({ dir, now: later })
  assert.equal(sweep.length, 1, '过期咽回去并留痕')
  assert.equal(expression.lastSaidAt({ dir, kind: 'back' }), 0)
})

test('B1-4 切角色：旧角色的欢迎不许进新角色', () => {
  const dirA = tmpWs()
  const dirB = tmpWs()
  raiseBack(dirA, { id: 'back:roleA', roleId: 'A' })
  expression.claim({ dir: dirA, id: 'back:roleA', by: 'desktop', now: T, roleId: 'A', workspace: dirA })

  const sameWs = expression.stillValid({ dir: dirA, id: 'back:roleA', by: 'desktop', now: T + 1000, roleId: 'A', workspace: dirA })
  assert.equal(sameWs.ok, true, '没切角色 → 可以说')

  const otherRole = expression.stillValid({ dir: dirA, id: 'back:roleA', by: 'desktop', now: T + 1000, roleId: 'B', workspace: dirA })
  assert.equal(otherRole.ok, false)
  assert.equal(otherRole.why, 'role-changed')

  const otherWs = expression.stillValid({ dir: dirA, id: 'back:roleA', by: 'desktop', now: T + 1000, roleId: 'A', workspace: dirB })
  assert.equal(otherWs.ok, false)
  assert.equal(otherWs.why, 'workspace-changed')
  // 新角色自己的工作区里没有这条候选
  assert.equal(expression.due({ dir: dirB, now: T + 1000, kinds: ['back'] }).length, 0)
})

test('B1-5 模型返回空 / 出口失败：都不产生「迎了他一句」的经历', () => {
  const dir = tmpWs()
  raiseBack(dir)
  expression.claim({ dir, id: 'back:abc', by: 'desktop', now: T, roleId: 'ryza', workspace: dir })
  // gen-empty：模型没给出可用台词
  expression.settle({ dir, id: 'back:abc', status: 'dropped', why: 'gen-empty', by: 'desktop', now: T + 1000 })
  let item = expression.list({ dir }).find((i) => i.id === 'back:abc')
  assert.equal(item.status, 'dropped')
  assert.equal(item.saidText, '')
  assert.equal(expression.lastSaidAt({ dir, kind: 'back' }), 0, '空内容不占「说过了」的账')

  // no-outlet：投递失败
  const dir2 = tmpWs()
  raiseBack(dir2, { id: 'back:def' })
  expression.claim({ dir: dir2, id: 'back:def', by: 'desktop', now: T, roleId: 'ryza', workspace: dir2 })
  const failed = { outcome: 'failed', reason: 'no-outlet', displayed: false, spoken: false, seq: 0 }
  assert.equal(expression.countsAsSaid(failed), false)
  expression.settle({ dir: dir2, id: 'back:def', status: 'dropped', why: failed.reason, by: 'desktop', now: T + 1000 })
  item = expression.list({ dir: dir2 }).find((i) => i.id === 'back:def')
  assert.equal(item.saidAt, 0)
  assert.equal(item.dropWhy, 'no-outlet')
})

test('B1-6 文字展示成功但语音没成：按出口结果分别记账（via 说明是哪种成立）', () => {
  const dir = tmpWs()
  raiseBack(dir)
  expression.claim({ dir, id: 'back:abc', by: 'desktop', now: T, roleId: 'ryza', workspace: dir })
  const displayed = { outcome: 'displayed', text: '你回来啦', displayed: true, spoken: false, seq: 7 }
  assert.equal(expression.countsAsSaid(displayed), true, '文本上屏就算说出口（他看得到）')
  expression.settle({ dir, id: 'back:abc', status: 'said', by: 'desktop', text: displayed.text, now: T + 1000, via: displayed.outcome })
  const item = expression.list({ dir }).find((i) => i.id === 'back:abc')
  assert.equal(item.status, 'said')
  assert.equal(item.saidVia, 'displayed', '账本里能看出「只有字，没有声」')
  assert.equal(expression.lastSaidAt({ dir, kind: 'back' }), T + 1000)
})

test('B1-7 成功表达只结算一次，同一事件不重放', () => {
  const dir = tmpWs()
  raiseBack(dir)
  expression.claim({ dir, id: 'back:abc', by: 'desktop', now: T, roleId: 'ryza', workspace: dir })
  const spoken = { outcome: 'spoken', text: '你回来啦', displayed: true, spoken: true, seq: 9 }
  assert.equal(expression.countsAsSaid(spoken), true)
  assert.equal(expression.settle({ dir, id: 'back:abc', status: 'said', text: spoken.text, via: spoken.outcome, now: T + 1000 }).ok, true)
  const again = expression.settle({ dir, id: 'back:abc', status: 'said', text: '别的句子', now: T + 2000 })
  assert.equal(again.ok, false)
  assert.match(again.error, /already:said/)
  // 同 id 再登记不会新建（同一事件跨渠道只处理一次）
  const dup = raiseBack(dir, { id: 'back:abc' })
  assert.equal(dup.created, false)
})

test('B1-8 出口结果语义表：只有 displayed / spoken 算说出口', () => {
  for (const outcome of ['displayed', 'spoken']) {
    assert.equal(expression.countsAsSaid({ outcome }), true, outcome)
  }
  for (const outcome of ['suppressed', 'failed', 'interrupted', 'cancelled', '', undefined]) {
    assert.equal(expression.countsAsSaid({ outcome }), false, String(outcome))
  }
  assert.equal(expression.countsAsSaid(null), false)
  assert.equal(expression.countsAsSaid(undefined), false)
})

test('B1-9 宿主接线：欢迎在生成后重判、按结果结算、开口时撤销在途候选', () => {
  const src = fs.readFileSync(path.join(__dirname, '../src/main/companion/index.js'), 'utf8')
  assert.ok(src.includes('expression.stillValid({ id: cand.id'), '生成完成后重判候选')
  assert.ok(src.includes('const gate2 = again.ok ? decideNow()'), '生成后重跑裁决')
  assert.ok(src.includes('expression.countsAsSaid(res)'), '按真实出口结果结算')
  assert.ok(src.includes("require('./returnEvents').cancel(expression, 'user-spoke')"), '他开口 → 统一边界撤销在途欢迎')
  assert.ok(src.includes('欢迎回来撤销（'), '撤销要留日志，便于真机取证')
  // sayProactive 不再返回 null 让调用方猜：所有抑制分支都返回结构化 outcome
  const fnStart = src.indexOf('async function sayProactive')
  const fnEnd = src.indexOf('async function chatterBody')
  const body = src.slice(fnStart, fnEnd)
  assert.equal((body.match(/return null/g) || []).length, 0, 'suppressed 也必须是结构化结果')
  assert.ok(body.includes("return suppressed('hush')"))
  assert.ok(body.includes("awaitDisplay: true")); assert.ok(body.includes("!(r.displayed === true || r.playbackStarted === true)"))
})

/* ---------------- B2：字幕归属 ---------------- */

/** 模拟渲染层的气泡状态机：只做「收 say / 收 say-sub」两件事 */
function bubbleRig () {
  let curSaySeq = 0
  let text = ''
  let hidden = false
  return {
    say (seq) { curSaySeq = Number(seq) || 0; text = '（B 句正文）'; hidden = false },
    close () { hidden = true },
    sub (seq, t) {
      const r = route.accept({ cmdSeq: seq, curSaySeq, bubbleHidden: hidden })
      if (!r.ok) return { applied: false, why: r.why, text }
      text = t
      return { applied: true, why: '', text }
    },
    get text () { return text },
    get curSaySeq () { return curSaySeq }
  }
}

test('B2-1 A 展示 → 打断 → B 展示 → A 的译文迟到：B 气泡保持不变', () => {
  const b = bubbleRig()
  b.say(100)                       // A 句
  b.say(101)                       // 用户打断后她换 B 句（渲染层同一套 say 处理）
  const r = b.sub(100, 'A 的译文')
  assert.equal(r.applied, false)
  assert.equal(r.why, 'not-current:100≠101')
  assert.equal(b.text, '（B 句正文）', 'B 的气泡没有被旧译文覆盖')
})

test('B2-2 未打断但正常换句：A 的迟到译文同样不许贴', () => {
  const b = bubbleRig()
  b.say(200)
  b.say(201)
  assert.equal(b.sub(200, 'A 译文').applied, false, '换句后旧译文一律丢弃（不靠「有没有打断」）')
  assert.equal(b.text, '（B 句正文）')
})

test('B2-3 B 自己的译文正常更新', () => {
  const b = bubbleRig()
  b.say(300)
  const r = b.sub(300, 'B 的译文')
  assert.equal(r.applied, true)
  assert.equal(b.text, 'B 的译文')
})

test('B2-4 气泡已关闭：任何字幕都不贴', () => {
  const b = bubbleRig()
  b.say(400)
  b.close()
  const r = b.sub(400, '迟到的译文')
  assert.equal(r.applied, false)
  assert.equal(r.why, 'bubble-closed')
})

test('B2-5 兼容旧调用方：没带 seq 的字幕在有明确气泡时不贴，没有气泡时才接受', () => {
  const b = bubbleRig()
  assert.equal(b.sub(0, '无归属字幕').applied, true, '还没有气泡 → 老调用方照旧能显示')
  b.say(500)
  assert.equal(b.sub(0, '无归属字幕 2').applied, false, '有明确气泡 → 没有归属就不许覆盖')
  assert.equal(b.text, '（B 句正文）')
})

test('B2-6 页面与测试用同一份判定：脚本已引入、渲染层走它、旧阈值清零已移除', () => {
  const html = fs.readFileSync(path.join(__dirname, '../src/renderer/overlay/index.html'), 'utf8')
  assert.ok(html.includes('shared/subtitle-route.js'), 'overlay 页面引入归属判定')
  const pet = fs.readFileSync(path.join(__dirname, '../src/renderer/overlay/pet.js'), 'utf8')
  assert.ok(pet.includes('window.__ryzaSubtitleRoute'), '渲染层用共享判定')
  assert.ok(!/case 'say': \{[\s\S]{0,500}?staleSubSeq = 0/.test(pet), '新句不再把旧阈值清零（那正是旧译文能贴上新气泡的原因）')
  assert.ok(pet.includes("accept({ cmdSeq: cmd.seq, curSaySeq, bubbleHidden: !!bubble.hidden })"))
})

test('B2-7 字幕序号唯一性：主进程每句自增，不会碰撞', () => {
  const bridge = fs.readFileSync(path.join(__dirname, '../src/main/petBridge.js'), 'utf8')
  assert.ok(/const seq = \+\+saySeq/.test(bridge), '每句 say 自增序号')
  assert.ok(/bcast\('pet:cmd', \{ kind: 'say', seq,/.test(bridge), 'say 带上序号')
  assert.ok(/kind: 'say-sub', text: t\.slice\(0, SAY_MAX_CHARS\), seq: Number\(seq\) \|\| 0/.test(bridge), '字幕带所属消息序号')
})
