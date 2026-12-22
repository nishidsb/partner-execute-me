/**
 * 0.22.0 记忆强度（衰减/强化/分级呈现）+ 黏人模式状态机
 * 用户语义：长期做同样的事→默认记住；时不时做→忘细节但大体记得；
 * 长期不做→只剩最低程度的记忆；重要的事才默认一直记住。
 */
const test = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')

/* ---------------- 核心 memoryStore（ESM） ---------------- */
const IMP = (p) => 'file:///' + path.join(__dirname, '..', 'src', 'assistant', 'core', p).replace(/\\/g, '/')
let M = null
let cfgMod = null
async function mem () {
  if (!M) {
    cfgMod = await import(IMP('config.js'))
    M = await import(IMP('memory/memoryStore.js'))
  }
  return M
}

async function sandbox () {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ryza-decay-'))
  await mem()
  cfgMod.initDataDir(dir)
  return dir
}

const DAY = 86400000

test('强度：新记忆接近满，久没想起按 7 天一档衰减，下限 0.15 不完全忘掉', async () => {
  const { effectiveStrength, STRENGTH_FLOOR } = await mem()
  const f = { text: '用户喜欢草莓牛奶', importance: 2, at: 1000 }
  const fresh = effectiveStrength(f, 1000 + DAY)
  assert.ok(fresh > 0.6, '刚记下时还算清楚：' + fresh)
  const half = effectiveStrength(f, 1000 + 30 * DAY)
  assert.ok(half < fresh, '一个月没想起会衰减')
  const ancient = effectiveStrength(f, 1000 + 365 * DAY)
  assert.equal(ancient, STRENGTH_FLOOR, '一年没想起只剩最低程度，但不会归零')
})

test('重要的事（约定/关系/重要度5）永不衰减', async () => {
  const { effectiveStrength, isSticky, levelOf } = await mem()
  for (const f of [
    { text: '约好明天去钓鱼', importance: 5, cat: 'fact', at: 1000 },
    { text: '互相告白成为恋人', importance: 3, cat: 'relation', at: 1000 },
    { text: '答应送她礼物', importance: 2, cat: 'promise', at: 1000 }
  ]) {
    assert.ok(isSticky(f), f.text)
    assert.equal(effectiveStrength(f, 1000 + 400 * DAY), 1)
    assert.equal(levelOf(f, 1000 + 400 * DAY), 0, '重要的事始终全文：' + f.text)
  }
})

test('分级呈现：全文 → 大概记得 → 只剩个印象', async () => {
  const { renderFact } = await mem()
  const long = '用户把珍藏的模型送给了她，并且说这是很重要的东西，希望她好好保管。'
  const base = Date.now() - DAY
  const full = { text: long, importance: 2, strength: 0.9, lastAt: base, at: base }
  assert.equal(renderFact(full, base + DAY), long, '经常想起 = 全文')
  const mid = { text: long, importance: 2, strength: 0.45, lastAt: base, at: base }
  const m = renderFact(mid, base + DAY)
  assert.match(m, /大概记得/)
  assert.ok(m.includes('用户把珍藏'), '概要保留开头')
  const low = { text: long, importance: 2, strength: 0.2, lastAt: base, at: base }
  const l = renderFact(low, base + DAY)
  assert.match(l, /只剩个印象/)
  assert.ok(l.length < 40, '痕迹很短：' + l)
})

test('强化：同一件事再发生会刷新 lastAt，H1.3 单纯检索保持原强度和时间', async () => {
  await sandbox()
  const { extractTurn, memory } = await mem()
  const roleId = 'decay-r1'
  const text = '明天下午三点一起去钓鱼吧，我们约好的。'
  extractTurn(roleId, text, '好呀')
  const before = memory.list(roleId).find((f) => f.cat === 'promise')
  assert.ok(before)
  const s0 = before.strength == null ? null : before.strength
  // 一段时间没想起（手动把 lastAt 拨回过去）
  const memPath = path.join(process.cwd(), '..', 'tmp-decay-ignore')
  // 直接改文件：把 strength/lastAt 拨老
  const file = JSON.parse(fs.readFileSync(path.join(cfgMod.dataPath('memory'), roleId + '.json'), 'utf8'))
  file.facts[0].strength = 0.3
  file.facts[0].lastAt = Date.now() - 40 * DAY
  fs.writeFileSync(path.join(cfgMod.dataPath('memory'), roleId + '.json'), JSON.stringify(file))
  // 同一件事再说一次 → 强化
  const added = extractTurn(roleId, text, '嗯，说好了')
  assert.equal(added.length, 0, '重复事件不重复记账')
  const after = memory.list(roleId).find((f) => f.cat === 'promise')
  assert.equal(M.effectiveStrength(after), 1, 'sticky 记忆永远清楚（约定不衰减）')
  assert.ok(after.lastAt > Date.now() - 60000, 'lastAt 刷新')
  assert.equal(after.hits, 1, 'hits 记数')
  // 不让模型重新读到同一记录时延长它的寿命。
  const file2 = JSON.parse(fs.readFileSync(path.join(cfgMod.dataPath('memory'), roleId + '.json'), 'utf8'))
  file2.facts[0].strength = 0.3
  file2.facts[0].lastAt = Date.now() - 40 * DAY
  fs.writeFileSync(path.join(cfgMod.dataPath('memory'), roleId + '.json'), JSON.stringify(file2))
  assert.ok(memory.search(roleId, '钓鱼', 5).some(f => f.id === after.id))
  const after2 = memory.list(roleId).find((f) => f.cat === 'promise')
  assert.deepEqual(after2, file2.facts.find(f => f.id === after.id))
  assert.equal(after2.hits, 1)
})

test('recallForPrompt：返回带 shown/level 的渲染行，sticky 恒全文', async () => {
  await sandbox()
  const { memory } = await mem()
  const roleId = 'decay-r2'
  memory.add(roleId, '明天三点去钓鱼（重要约定）', { cat: 'promise' })
  const rows = memory.recallForPrompt(roleId, '钓鱼', 5)
  assert.equal(rows.length, 1)
  assert.equal(rows[0].level, 0, '约定永不衰减')
  assert.equal(rows[0].shown, rows[0].text)
})

test('decaySweep：把衰减后的强度落盘（设置页看得到）', async () => {
  await sandbox()
  const { memory, effectiveStrength } = await mem()
  const roleId = 'decay-r3'
  memory.add(roleId, '用户喜欢草莓牛奶', { importance: 2 })
  const file = path.join(cfgMod.dataPath('memory'), roleId + '.json')
  const doc = JSON.parse(fs.readFileSync(file, 'utf8'))
  doc.facts[0].strength = 0.8
  doc.facts[0].lastAt = Date.now() - 60 * DAY
  fs.writeFileSync(file, JSON.stringify(doc))
  const n = memory.decaySweep(roleId)
  assert.equal(n, 1)
  const after = memory.list(roleId)[0]
  assert.equal(after.strength, effectiveStrength(after), '落盘值 = 现算值')
})

/* ---------------- 桌宠 companion/memory（CJS 同构纯函数） ---------------- */
const cmem = require('../src/main/companion/memory')

test('桌宠侧同构：衰减/分级/重要不衰减与核心一致', () => {
  const f = { text: '用户喜欢草莓牛奶', importance: 2, at: 1000 }
  const fresh = cmem.effectiveStrength(f, 1000 + DAY)
  const ancient = cmem.effectiveStrength(f, 1000 + 365 * DAY)
  assert.ok(fresh > 0.6 && ancient < fresh)
  assert.equal(ancient === 0.15, true, '同一下限')
  const sticky = { text: '约好明天去钓鱼', importance: 5, at: 1000 }
  assert.equal(cmem.effectiveStrength(sticky, 1000 + 400 * DAY), 1)
  assert.equal(cmem.renderFact({ text: '一'.repeat(60), importance: 2, strength: 0.2, at: 0 }, 0).length < 40, true)
})

/* ---------------- 黏人模式（ohwhale 移植） ---------------- */
const nudge = require('../src/main/companion/idleNudge')
const attentive = require('../src/main/companion/attentive')

test('declaresSleep：「我要睡了」算，问句「你睡了吗」绝不算（ohwhale 修复的坑）', () => {
  assert.equal(nudge.declaresSleep('我去睡了，晚安'), true)
  assert.equal(nudge.declaresSleep('困了，先睡了'), true)
  assert.equal(nudge.declaresSleep('もう寝る、おやすみ'), true)
  assert.equal(nudge.declaresSleep('你睡了吗？'), false, '问句不是宣言')
  assert.equal(nudge.declaresSleep('困不困？要不要睡了？'), false)
  assert.equal(nudge.declaresSleep('晚安是什么意思'), false, '问句优先')
  assert.equal(nudge.declaresSleep(''), false)
  assert.equal(nudge.declaresSleep('今天天气不错'), false)
})

test('0.46.60 declaresSleep 主语守卫：安排「她」睡觉的不算主人宣言（11-06 19:06 实锤）', () => {
  // 当天事故原话：主语是她，关键词命中「困了/先睡」→ 误判主人去睡静默 7 小时
  assert.equal(nudge.declaresSleep('不过要是莱莎困了就先睡吧，有闹钟就够了'), false, '睡词说的是莱莎')
  assert.equal(nudge.declaresSleep('你先睡吧'), false, '第二人称=在跟她说')
  assert.equal(nudge.declaresSleep('你困了就早点睡'), false)
  assert.equal(nudge.declaresSleep('她要是困了就躺下了，别管'), false)
  assert.equal(nudge.declaresSleep('你睡了没'), false, '无问句词的「你睡了」也不算')
  // 正常宣言不受影响
  assert.equal(nudge.declaresSleep('晚安，莱莎'), true, '称呼后置不影响宣言')
  assert.equal(nudge.declaresSleep('晚安莱莎，我去了'), true)
  assert.equal(nudge.declaresSleep('我困了，先睡了'), true)
  assert.equal(nudge.declaresSleep('おやすみ、ライザ'), true, '日语称呼后置')
})

test('0.46.69 declaresSleep 邀请否决：睡词后跟「一起/看视频」不算宣言（11-07 16:34 实锤）', () => {
  // 当天事故原话：白天说休息+邀请一起看视频 → 命中「休息了」→ 误判晚安 → QQ 发晚安+静默到 23:34
  assert.equal(nudge.declaresSleep('我这边可以好好休息了，来一起看视频吧'), false, '邀请看视频不是就寝')
  assert.equal(nudge.declaresSleep('休息了休息了，一起玩游戏吧'), false)
  assert.equal(nudge.declaresSleep('我去眯一会，等下一起再聊'), false)
  // 0.47.3 延后宣言否决后，「看完…就休息」属将来时 → 改判否决（宁漏判不误判；
  // 0.46.69 时代曾判 true 理由是「邀请词在前方不误伤」，延后结构比邀请词位置更本质）
  assert.equal(nudge.declaresSleep('这集看完我就休息了'), false, '延后宣言（看完…就休息）不算现在睡')
  assert.equal(nudge.declaresSleep('晚安，我先去睡了'), true)
  assert.equal(nudge.declaresSleep('困了，去躺下了'), true)
  assert.equal(nudge.declaresSleep('我先睡了，你们一起玩'), true, '明确的第一人称就寝不被其他主体邀请覆盖')
})

test('0.46.74 declaresSleep 回忆否决：说「睡过了多久」是醒了不是去睡（11-08 11:00 实锤）', () => {
  // 当天事故原话：上午11点主人说「睡了几个小时，应该还好吧」——在说刚醒来的那觉，
  // 关键词命中「睡了」→ 判成去睡 → 大早上 QQ 发晚安 + 静默到 18:00
  const morning = new Date('2026-11-08T11:00:00').getTime()
  const night = new Date('2026-11-08T23:30:00').getTime()
  assert.equal(nudge.declaresSleep('睡了几个小时，应该还好吧', morning), false, '报睡眠时长=已经醒了')
  assert.equal(nudge.declaresSleep('昨晚没睡够', night), false, '夜里回顾昨天也不算宣言')
  assert.equal(nudge.declaresSleep('我早上就睡醒了', night), false)
  assert.equal(nudge.declaresSleep('刚起床', night), false)
  assert.equal(nudge.declaresSleep('最近有点失眠', night), false)
  // 过去词+真宣言并存：宣言词压过回忆否决
  assert.equal(nudge.declaresSleep('熬到很晚，先睡了，晚安', night), true, '真宣言压过过去词')
  // 白天闸：白天根本不存在就寝宣言（哪怕句句是宣言词）——判错代价太大，宁漏判
  assert.equal(nudge.declaresSleep('我去补个觉，晚安', morning), false, '白天一律不判就寝')
  assert.equal(nudge.declaresSleep('困了，先睡了', night), true, '夜里正常宣言不受影响')
})

test('stageOf：0.47.0 阶梯拆除后只剩 missing + 防翻车（间隔/退避/24h 上限）', () => {
  const now = new Date(2026, 10, 8, 15).getTime()   // 周日下午 3 点（醒着的时间窗内）
  const fresh = { lastProactiveAt: 0, nextTryAt: 0 }
  // 0.47.0：15 分钟轻声 / 60 / 180 / 360 阶梯全拆——他在忙不是冷落
  assert.equal(nudge.stageOf(15 * 60000, fresh, now), 0, '轻声级没了')
  assert.equal(nudge.stageOf(60 * 60000, fresh, now), 0, '第 1 阶没了')
  assert.equal(nudge.stageOf(180 * 60000, fresh, now), 0, '第 2 阶没了')
  assert.equal(nudge.stageOf(359 * 60000, fresh, now), 0, '还不到「一整天」')
  assert.equal(nudge.stageOf(6 * 3600000, fresh, now), 1, '6h = missing（唯一的关系事件）')
  // 刚发过一条（< MIN_STAGE_GAP）不许连发——重启回来不许连着冒
  const justSent = { lastProactiveAt: now - 60000, nextTryAt: 0 }
  assert.equal(nudge.stageOf(10 * 3600000, justSent, now), 0)
  // 生成失败退避中不触发
  const backoff = { lastProactiveAt: 0, nextTryAt: now + 3600000 }
  assert.equal(nudge.stageOf(10 * 3600000, backoff, now), 0)
  // 超过 24 小时就不再追（人都一天没见了，再开口就不是陪伴是查岗）
  assert.equal(nudge.stageOf(25 * 3600000, fresh, now), 0)
  // 一天最多一次：说过了记 missingDay
  const said = nudge.onSent(fresh, 1, now)
  assert.equal(nudge.stageOf(8 * 3600000, said, now + 3600000), 0, '今天说过了就收住')
})

test('0.47.0：onSent 记 missingDay；欢迎门槛已迁到候选层（0.83.0）', () => {
  const now = new Date(2026, 10, 8, 15).getTime()
  const rec = nudge.onSent({ lastProactiveAt: 0, nextTryAt: 0 }, 1, now)
  assert.equal(rec.missingDay, attentive.dayKeyOf(now), 'missing 说完记当天')
  assert.equal(rec.lastProactiveAt, now, '开口时间照记（MIN_STAGE_GAP 防连发）')
  /* 0.83.0 阶段 3：welcomeWorthy 整体删除（它是欢迎回来的第二条判定入口，
     且只看一个 absence 数字）。门槛改由 expression 的候选有效期 + decide 负责：
     离开 <10 分钟不值得单独迎、两次欢迎至少隔 2 小时、离开一天以上不迎（不是查岗）。
     这里锁死「门槛还在」，只是换了地方——防止有人以为删除=没有了。 */
  const expression = require('../src/main/companion/expression')
  assert.equal(typeof nudge.welcomeWorthy, 'undefined', '旧入口删掉，不许接回去')
  assert.equal(expression.BACK_MIN_MS, 10 * 60e3, '出门一会儿不单独迎')
  assert.equal(expression.GAP_MS.back, 2 * 3600e3, '两次欢迎至少隔 2 小时')
  assert.equal(expression.KINDS.back.ttlMs, 3 * 60e3, '欢迎只在回来那一刻有效（过期不补演）')
})

test('状态机：说话清零 / 睡觉宣言挪计时到睡醒 / 失败退避 / 成功记档', () => {
  const now = new Date(2026, 10, 8, 15).getTime()
  let rec = { lastProactiveAt: now - 60000, nextTryAt: 0, baseAt: now - 3600000, sleepUntil: 0 }
  rec = nudge.onUserTalk(rec, now)
  assert.equal(rec.stage, 0)
  assert.equal(rec.baseAt, now, '计时从现在重新起算')
  assert.equal(rec.sleepUntil, 0)
  rec = nudge.onSleepDeclared(rec, now)
  assert.equal(rec.sleepUntil, now + nudge.SLEEP_HOURS * 3600 * 1000)
  assert.equal(rec.baseAt, rec.sleepUntil, '睡醒那一刻才是计时起点（醒来被想起，不是被追债）')
  rec = nudge.onFail(rec, now)
  assert.ok(rec.nextTryAt > now, '退避中')
  const sent = nudge.onSent(rec, 1, now)
  assert.equal(sent.missingDay, attentive.dayKeyOf(now), '开口记 missingDay（一天一次的真源）')
  assert.equal(sent.nextTryAt, 0)
})
