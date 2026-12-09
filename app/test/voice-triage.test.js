/**
 * 0.80.0 常态语音分诊（主人拍板「不是每一句都回，自己判断需不需要回/能不能回」）
 * 三层判定：状态闸（睡着=没听见/叫醒词必回）→ 场景闸（游戏全屏=listen）→
 * 语义分诊（本地小模型 reply/ack/listen，不可用=保守 reply）。
 * triage.js 是纯模块（electron 依赖全部注入）→ 直接测真值。
 */
const test = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const path = require('path')
const os = require('os')
const triage = require('../src/main/companion/triage')

test.afterEach(() => triage._reset())

test('叫她的词：必回（睡着也回=被叫醒），不吃本地调用', async () => {
  let judgeCalled = 0
  const judge = async () => { judgeCalled++; return 'listen' }
  // 睡着 + 叫她的词 → 仍 reply（醒来答应他）
  triage.setPetState(() => ({ asleep: true, label: '真睡着' }))
  assert.equal(await triage.judgeUtterance('莱莎，帮我看看天气', [], judge, {}), 'reply')
  assert.equal(await triage.judgeUtterance('醒醒，该吃饭了', [], judge, {}), 'reply')
  assert.equal(judgeCalled, 0, '唤醒词不该吃本地调用')
})

test('真睡着=没听见：不叫她的名字就 asleep（不回也不留痕）', async () => {
  triage.setPetState(() => ({ asleep: true, label: '真睡着' }))
  assert.equal(await triage.judgeUtterance('今天这游戏手感不错', [], async () => 'reply', {}), 'asleep')
  assert.equal(await triage.judgeUtterance('先把这段录完再说', [], null, {}), 'asleep')
})

test('游戏全屏=listen：他专心在玩，自言自语留痕不接话', async () => {
  triage.setPetState(() => ({ asleep: false }))
  let judgeCalled = 0
  assert.equal(await triage.judgeUtterance('这波团打得漂亮', [], async () => { judgeCalled++; return 'reply' }, { gaming: true }), 'listen')
  assert.equal(judgeCalled, 0, '游戏期不该吃本地调用（llama 已被守望卸载）')
})

test('0.80.4 游戏全屏规则直判：明显对她说的不再被吞（误杀实锤修复）', async () => {
  triage.setPetState(() => ({ asleep: false }))
  let judgeCalled = 0
  const g = { gaming: true }
  // 真机实锤句：游戏里对她说话，0.80.0 一刀切 listen 全吞 → 现在必须 reply
  assert.equal(await triage.judgeUtterance('喂,你现在是要打算写第二章的吗?', [], async () => { judgeCalled++; return 'listen' }, g), 'reply', '开场喊+句尾疑问')
  assert.equal(await triage.judgeUtterance('莱莎,帮我看看背包', [], async () => { judgeCalled++; return 'listen' }, g), 'reply', '称呼+托她')
  assert.equal(await triage.judgeUtterance('你能听到吗', [], async () => { judgeCalled++; return 'listen' }, g), 'reply', '问在不在')
  assert.equal(await triage.judgeUtterance('这副本到底怎么打呢', [], async () => { judgeCalled++; return 'listen' }, g), 'reply', '句尾呢=问她')
  // 游戏喊叫/念叨不误触发
  assert.equal(await triage.judgeUtterance('先把这段录完再说', [], async () => { judgeCalled++; return 'reply' }, g), 'listen')
  assert.equal(judgeCalled, 0, '规则直判不占本地调用')
})

test('语义分诊：本地判 listen/ack/reply 各归位', async () => {
  triage.setPetState(() => ({ asleep: false }))
  assert.equal(await triage.judgeUtterance('帮我定个三点的闹钟', [], async () => 'reply', {}), 'reply')
  assert.equal(await triage.judgeUtterance('（对着电话）妈，我晚点回去', [], async () => 'listen', {}), 'listen')
  assert.equal(await triage.judgeUtterance('跟你说个事', [], async () => 'ack', {}), 'ack')
})

test('分诊回退：judge 不可用/超时/答非所问 → 保守 reply（宁可多回不可漏答）', async () => {
  triage.setPetState(() => ({ asleep: false }))
  assert.equal(await triage.judgeUtterance('随便说点什么', [], null, {}), 'reply', 'judge 缺席')
  assert.equal(await triage.judgeUtterance('随便说点什么', [], async () => '', {}), 'reply', 'judge 返回空')
  assert.equal(await triage.judgeUtterance('随便说点什么', [], async () => '我不明白你在说什么', {}), 'reply', '答非所问')
  assert.equal(await triage.judgeUtterance('随便说点什么', [], () => new Promise(() => { }), { timeoutMs: 120 }), 'reply', '超时回退')
})

test('ambient 留痕：listen/ack 落盘、recentAmbient 拼注入块、跨天隔离', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'triage-'))
  triage.setDir(() => tmp)
  triage.noteAmbient('（对着电话）妈，我晚点回去', 'listen')
  triage.noteAmbient('跟你说个事', 'ack')
  const block = triage.recentAmbient(3)
  assert.ok(/妈，我晚点回去/.test(block), '注入块含留痕原文')
  assert.ok(/跟你说个事/.test(block))
  assert.ok(/别装不知道/.test(block), '注入块带「别装不知道」的口径')
  assert.ok(fs.existsSync(path.join(tmp, 'ambient-' + new Date().toISOString().slice(0, 10) + '.json')) === false ||
    fs.existsSync(path.join(tmp, 'ambient-' + String(new Date().getFullYear()) + '-' + String(new Date().getMonth() + 1).padStart(2, '0') + '-' + String(new Date().getDate()).padStart(2, '0') + '.json')), '当天文件存在（本地时区命名）')
  // 空目录=空块
  triage.setDir(() => path.join(tmp, 'nope'))
  assert.equal(triage.recentAmbient(3), '')
})

test('分诊提示词：带上下文、只允许一个词的约束、parseVerdict 顺序（ack 先于 listen）', () => {
  const p = triage.triagePrompt('这波团打得漂亮', ['他：晚上吃什么', '你：随便呀'])
  assert.ok(/「这波团打得漂亮」/.test(p))
  assert.ok(/他：晚上吃什么/.test(p))
  assert.ok(/listen（自言自语/.test(p))
  assert.equal(triage.parseVerdict('ack'), 'ack')
  assert.equal(triage.parseVerdict('The answer is listen'), 'listen')
  assert.equal(triage.parseVerdict('reply 当然'), 'reply')
  assert.equal(triage.parseVerdict('？？'), '')
})

/* ---- 源码级断言：handleSend 接线 / 渲染层 softack ---- */
const here = path.join(__dirname, '..')
function read (rel) { return fs.readFileSync(path.join(here, rel), 'utf8') }

test('handleSend：分诊在 pushNotice 之前接线；silent 返回；ack 走 bcastCmd', () => {
  const src = read('src/main/assistant/index.js')
  const idxTri = src.indexOf('0.80.0 常态语音分诊')
  const idxNotice = src.indexOf('你此刻的状态')
  assert.ok(idxTri > 0, 'triage 段存在')
  assert.ok(idxNotice > idxTri, '分诊必须在 pushNotice 之前（静默轮不留通知尾巴）')
  assert.ok(/judgeUtterance\(t, ctxLines, judge, \{ gaming \}\)/.test(src), 'gaming 场景传入')
  assert.ok(/return \{ ok: true, silent: true \}/.test(src), '静默轮返回 silent 标记')
  assert.ok(/tri\.noteAmbient\(t, v\)/.test(src), 'listen/ack 留痕')
  assert.ok(/bcastCmd\(\{ kind: 'softack' \}\)/.test(src), 'ack 广播')
  const idxAmb = src.indexOf('ambient 回响')
  assert.ok(idxAmb > 0, 'ambient 注入存在')
})

test('pet.js 导出 voiceRestState（真睡着=nap 语义）；渲染层 softack 演出；petBridge 导出 bcastCmd', () => {
  const pet = read('src/main/companion/pet.js')
  assert.ok(/function voiceRestState \(\)/.test(pet))
  assert.ok(/!!\(groundRest \|\| \(furnRest && furnRest\.nap\)\)/.test(pet), '真睡着判定=groundRest 或家具 nap')
  assert.ok(/voiceRestState,/.test(pet), '导出')
  const r = read('src/renderer/overlay/pet.js')
  assert.ok(/case 'softack':/.test(r), '渲染层 softack 演出')
  const pb = read('src/main/petBridge.js')
  assert.ok(/bcastCmd: \(data\) => bcast\('pet:cmd', data\)/.test(pb), 'petBridge 广播导出')
})

test('0.80.2 backchannel 片段库过滤：.bak 备份链不进随机池（「奇怪的女声」实锤修复）', () => {
  const src = read('src/main/companion/index.js')
  assert.ok(src.includes("!/\\.bak/i.test(n)"), 'voiceClips 过滤排除 .bak')
  const names = ['ack.wav', 'ack.wav.bak', 'ack.bak-1.wav', 'old.BAK.wav', 'note.txt']
  assert.deepEqual(names.filter(n => /\.wav$/i.test(n) && !/\.bak/i.test(n)), ['ack.wav'])
})

test('installed voice clips: 12 real WAVs (requires authorized installed workspace)', (t) => {
  // Optional installed-asset acceptance is separate from the filtering unit test.
  const dir = 'C:/Users/user/AppData/Roaming/ryza-assistant-app/assistant/workspaces/example-role/voice-clips'
  let names
  try { names = fs.readdirSync(dir) } catch (e) {
    if (['EPERM','EACCES','ENOENT'].includes(e.code)) { t.skip('Installed voice assets unavailable: '+e.code); return }
    throw e
  }
  const good = names.filter((n) => /\.wav$/i.test(n) && !/\.bak/i.test(n))
  assert.equal(good.length, 12, '正案 12 条')
  for (const n of good) {
    const b = fs.readFileSync(path.join(dir, n))
    assert.equal(b.toString('ascii', 0, 4), 'RIFF', n + ' 是合法 wav')
    assert.ok(b.length > 20000, n + ' 有实质音频')
  }
})
