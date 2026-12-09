'use strict'
/**
 * 说话方式层（她怎么开口）。
 *
 * 诊断（2026-11-11，实测数据不是推测）：
 *   ① 角色卡 example-role = 人设 4348 字 + 规则手册 6 条 / 25978 字全常驻，
 *      在这 2.6 万字里「长度」「几句」「简洁」「口语」「语气」「停顿」「犹豫」命中数全是 0。
 *   ② 输出是规则文档的文体：每轮「回应 + 论证 + 反问」三段式，回复中位 119 字。
 *   ③ 语感池只沉淀她自己的回复（200 条，中位 118.5 字），越教越长。
 *
 * 0.56.0/0.56.2 的错法：写「1~2 句、15~60 字」这种字数规约。规则压不过上下文示范，
 * 而且 260 字的截断闸一条都没触发过（当天回复 158/164/282 字）。
 * 0.56.3 的错法：干脆事后剪（80 字硬闸 + 把历史长回复压成省略号）。
 *   主人 11-11 20:54 驳回：「日常说话人们是简单一两句然后交给对方这样是对的，
 *   但也是会有一次性说很多字的时候。你这种做法是从规则层面去束缚的。」
 *
 * 0.56.4 的契约：
 *   · 段里**没有字数指标**，只有「什么时候说多少」的判断依据（讲事 → 可长；没具体事 → 一句）
 *   · 长话的形态写清楚（讲具体的事、一口气、不列点、不复述原则）+ 一个尺度样例
 *   · 出口只留 300 字跑飞兜底（不是日常手段）
 *   · **不动历史**（不拿她没说过的话当她说过的话）
 */
const test = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const path = require('node:path')
const R = (p) => fs.readFileSync(path.resolve(__dirname, '..', p), 'utf8')

const speech = require('../src/shared/speech')
const style = require('../src/main/companion/style')

test('speech style preserves source boundaries for personal episodes and physical narration', () => {
  for (const lang of ['zh', 'ja', 'en']) {
    const section = speech.buildSection({ lang })
    assert.ok(section.includes('事实、来源与身份边界优先'))
    assert.ok(section.includes('虚构文体示例'))
    assert.ok(section.includes('不编童年、亲历或共同往事'))
    assert.ok(section.includes('当前事实或执行回执'))
    assert.ok(!section.includes('拿自己的事当由头'))
    assert.ok(!section.includes('她慌乱地抬手扇风'))
  }
})

test('0.56.4 说话方式段：长短由「有多少东西要说」决定，不由字数决定', () => {
  const t = speech.buildSection({ lang: 'ja' })
  assert.ok(t.includes('一句话能答完的，就一句'), '没事就一句交还')
  assert.ok(t.includes('有具体的事要说，就说完'), '有事可以说很多（一次说一大段是允许的）')
  assert.ok(t.includes('不要拿道理填'), '话多的病根是讲道理，不是长')
  assert.ok(t.includes('一口气讲完'), '长话该有的形态')
  assert.ok(t.includes('不列点'), '长 ≠ 分点论证')
  assert.ok(t.includes('长也不等于认真'), '不把「长」当认真，也不把「短」当敷衍')
  // 不许再出现字数指标——那是 0.56.2/0.56.3 被驳回的东西
  assert.ok(!/\d+~\d+ 字/.test(t), '不能有「15~60 字」这类字数区间')
  assert.ok(!/\d+ 字封顶/.test(t), '不能有「120 字封顶」')
})

test('0.56.4 允许不完整那套仍在（活人感的核心，与长度无关）', () => {
  const t = speech.buildSection({ lang: 'ja' })
  assert.ok(t.includes('允许不完整'))
  assert.ok(t.includes('可以只回一个词'))
  assert.ok(t.includes('半句就停'))
  assert.ok(t.includes('卡壳、改口'))
  assert.ok(t.includes('答不上来'))
  assert.ok(t.includes('沉默也是回答'))
  assert.ok(t.includes('三段式'), '点名禁止「回应+解释+反问」')
  assert.ok(t.includes('声明自己的原则'), '禁止每句复述自己是谁')
})

test('0.56.4 长话要有尺度样例，但标明「不是照着说」', () => {
  const t = speech.buildSection({ lang: 'ja' })
  assert.ok(t.includes('尺度'), '给一个长话的颗粒度样本')
  assert.ok(t.includes('不是让你照着说'), '说明是形态不是内容剧本')
})

test('0.56.4 说话方式段自身不能变成又一篇长篇设定', () => {
  for (const lang of ['', 'zh', 'ja', 'en']) {
    const t = speech.buildSection({ lang })
    assert.ok(t.length > 300, lang + ' 段内容不能空')
    // 0.64.2 从 1400 放宽到 1700：新增第七节「旁白与现实边界」；0.64.6 再放宽到 1800：
    // 第六节撤「省略号留着」改「一个都不许写」红线；0.64.9 定格 1900：第七节加
    // 「旁白只是佐料，主体永远是台词」硬规则（11-14 21:01 实锤整轮只有旁白没台词）。
    // 闸的语义是防走火（管说话方式的文本自己不能是论文），不是精确 1800。
    assert.ok(t.length < 1900, lang + ' 段 ' + t.length + ' 字——管说话方式的文本自己不能是论文')
  }
})

test('0.56.4 QQ 场合：打字费劲，没具体事就一两句', () => {
  const chat = speech.buildSection({ lang: 'ja' })
  const qq = speech.buildSection({ lang: 'ja', mode: 'qq' })
  assert.ok(qq.includes('手机上打字'), 'QQ 场合有专门一句')
  assert.ok(qq.length > chat.length, '是在原有基础上加一句，不是替换')
})

/* ---------------- 出口：只有跑飞兜底 ---------------- */

test('0.56.4 兜底不碰正常长度：真人讲一件事两百多字是对的', () => {
  const short = 'うん。そういうことか。'
  assert.equal(speech.clampReply(short).cut, false)

  // 0.56.3 会把它砍成 80 字；现在 240 字必须原样通过
  const longStory = ('あ'.repeat(20) + '。').repeat(12) // 252 字 / 12 句
  const r = speech.clampReply(longStory)
  assert.equal(r.cut, false, '252 字讲一件事不该被剪，实际 cut=' + r.cut)
  assert.equal(r.text, longStory)
})

test('0.56.4 兜底只在跑飞时动：>300 字才切，切在整句边界', () => {
  const runaway = ('あ'.repeat(30) + '。').repeat(12) // 372 字，明显翻来覆去
  const r = speech.clampReply(runaway)
  assert.equal(r.cut, true)
  assert.ok(r.text.length <= 300, '切到 300 以内，实际 ' + r.text.length)
  assert.ok(/[。！？!?…」』）)]$/.test(r.text), '必须停在句末标点')

  // 整句累加：四句各 100 字，300 字预算 → 留三整句，第四句整句丢（不是切一半）
  const four = 'あ'.repeat(99) + '。' + 'い'.repeat(99) + '。' + 'う'.repeat(99) + '。' + 'え'.repeat(99) + '。'
  const r2 = speech.clampReply(four)
  assert.equal(r2.cut, true)
  assert.equal(r2.text.length, 300, '三整句 = 300 字，实际 ' + r2.text.length)
  assert.ok(r2.text.endsWith('。'), '停在句末')
  assert.ok(!r2.text.includes('え'), '第四句整句不带')
})

test('0.56.4 兜底：代码/列表/链接一律不动', () => {
  const code = '```js\n' + 'const a = 1\n'.repeat(60) + '```'
  assert.equal(speech.clampReply(code).cut, false, '代码块不动')
  const list = '- 第一条\n- 第二条\n'.repeat(60)
  assert.equal(speech.clampReply(list).cut, false, '列表不动')
  const url = '看这个 ' + 'https://example.com/' + 'x'.repeat(400)
  assert.equal(speech.clampReply(url).cut, false, '带链接的汇报不动')
})

test('0.56.4 兜底不留半截标记：气泡里不能出现「[actio」这种乱码', () => {
  const s = 'あ'.repeat(200) + '。[action:shy]' + 'い'.repeat(120) + '。'
  const r = speech.clampReply(s)
  assert.equal(r.cut, true)
  assert.ok(!/\[[^\]]*$/.test(r.text), '尾部不能有没闭合的方括号，实际：' + r.text.slice(-20))
})

/* ---------------- 历史：一个字都不改 ---------------- */

test('0.56.4 不许再动历史（拿她没说过的话当她说过的话）', () => {
  assert.equal(speech.compressHistory, undefined, 'compressHistory 已删除')
  const sess = R('src/assistant/core/core/session.js')
  assert.ok(!sess.includes('compressHistory'), '助手核心链不再压缩历史')
  const comp = R('src/main/companion/index.js')
  assert.ok(!comp.includes('compressHistory'), '桌面聊天链不再压缩历史')
  // 历史原样进 prompt：assistant 分支直接取原文
  assert.ok(/const c = typeof m\.content === 'string' \? m\.content : ''/.test(sess), '历史按原文进上下文')
})

/* ---------------- 语感池：只挑她真实说过的短话 ---------------- */

test('0.56.4 语感池闸门：>80 字不入池（池里现存 40 条合格，够取）', () => {
  assert.equal(style.valid('在吗', '短句回复。'), true)
  assert.equal(style.valid('在吗', 'あ'.repeat(81)), false, '>80 字不收')
  assert.equal(style.valid('在吗', 'あ'.repeat(400)), false, '300+ 字的论证体不收')
  assert.equal(style.valid('在吗', '嗯'), false, '太短（<4）也不收，没有语气可学')
})

test('0.56.4 语感池注入：长样本不当示范', () => {
  const now = Date.now()
  const pool = [
    { user: '主人问天气', reply: 'あ'.repeat(300), lang: 'ja', at: now },
    { user: '主人问吃了没', reply: '食べたよ。', lang: 'ja', at: now - 1000 },
    { user: '主人在忙', reply: 'じゃあ、邪魔しない。', lang: 'ja', at: now - 2000 },
    { user: '主人问还在写', reply: 'あ'.repeat(100), lang: 'ja', at: now - 3000 }
  ]
  const picked = style.pick(pool, 'ja', 2)
  assert.equal(picked.length, 2)
  assert.ok(picked.every((x) => x.reply.length <= 80), '选出来的必须都是短样本，实际：' +
    picked.map((x) => x.reply.length).join(','))
})

test('0.56.4 语感池全超标时不留空：退回原逻辑', () => {
  const pool = [
    { user: 'a', reply: 'あ'.repeat(200), lang: 'ja', at: 2 },
    { user: 'b', reply: 'い'.repeat(200), lang: 'ja', at: 1 }
  ]
  assert.equal(style.pick(pool, 'ja', 2).length, 2)
})

/* ---------------- 接线 ---------------- */

test('0.56.4 接线：三条链路同一份文本，不许各写一份', () => {
  const comp = R('src/main/companion/index.js')
  assert.ok(comp.includes("require('../../shared/speech')"), '桌面聊天链引共享层')
  assert.ok(/key: 'speech',\s*\n\s*priority: 120/.test(comp), 'speech 优先级 120')

  const sess = R('src/assistant/core/core/session.js')
  assert.ok(sess.includes("'../../../shared/speech.js'"), '助手核心链引同一份文件')
  assert.ok(sess.includes('buildSection'), '助手核心链真的注入了')

  const im = R('src/main/im/brain.js')
  assert.ok(im.includes("require('../../shared/speech')"), 'QQ 链路也接同一份（0.56.3 补）')
  assert.ok(/mode: 'qq'/.test(im), 'QQ 用 qq 口径')
})

test('0.56.4 接线：相对路径必须真能解析到文件（别只对字符串）', () => {
  // 0.56.0 第一版 companion 写成 require('../shared/speech')，从 src/main/companion/ 出发
  // 指向不存在的 src/main/shared —— 字符串对、文件不存在，被 try/catch 吞成「静默不注入」，
  // 而上一版测试只比字符串，照样全绿。所以这里必须真解析。
  const pairs = [
    ['src/main/companion/index.js', '../../shared/speech'],
    ['src/main/im/brain.js', '../../shared/speech'],
    ['src/assistant/core/core/session.js', '../../../shared/speech.js']
  ]
  for (const [rel, spec] of pairs) {
    const from = path.resolve(__dirname, '..', rel)
    let target = path.resolve(path.dirname(from), spec)
    if (!fs.existsSync(target) && fs.existsSync(target + '.js')) target += '.js'
    assert.ok(fs.existsSync(target), rel + ' 的 ' + spec + ' 解析到 ' + target + ' 不存在')
    assert.equal(target, path.resolve(__dirname, '..', 'src/shared/speech.js'), rel + ' 必须指向同一份 speech.js')
  }
})

test('0.56.4 接线：出口只剩跑飞兜底（300/400），不再有 80 字闸', () => {
  const sess = R('src/assistant/core/core/session.js')
  assert.ok(/const hard = \(toolResults && toolResults\.length\) \? 400 : 300/.test(sess), '助手核心：300 / 任务轮 400')
  const comp = R('src/main/companion/index.js')
  assert.ok(/clampReply\(full, \{ hard: \(toolResults && toolResults\.length\) \? 400 : 300 \}\)/.test(comp), '桌面聊天：同口径')
  const im = R('src/main/im/brain.js')
  assert.ok(/clampReply\(reply, \{ hard: 300 \}\)/.test(im), 'QQ：同口径')
})

test('0.56.4 接线：语感段优先级仍是 85（预算一紧不许第一个被丢）', () => {
  const comp = R('src/main/companion/index.js')
  assert.ok(/key: 'style', text: sec, priority: 85/.test(comp))
})
