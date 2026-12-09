'use strict'
/**
 * 0.55.0「还有东西是没有做的吗 → 都做吧」：在场证据补完 + 判定收口。
 *
 * 上一版（0.54.10/11）的两条证据漏了两个最常见的看片姿势：
 *   ① 窗口化看视频/直播 → 不是全屏，不认；
 *   ② 戴耳机 或 系统静音 → 麦克风采不到声，不认。
 * 于是「窗口化 + 耳机/静音」照样被判离开，回头一动鼠标就「欢迎回来」。
 *
 * 本轮补第三条硬证据：WASAPI 音频会话状态（IAudioSessionControl2.GetState==Active）——
 * 判的是「有没有流在往渲染端点送数据」，与音量、静音、输出设备都无关。
 * 同时把「屏幕在用」收成一处（companion/inUse.js），免得再出现「某条链漏接一整版」。
 */
const test = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const path = require('node:path')
const R = (p) => fs.readFileSync(path.resolve(__dirname, '..', p), 'utf8')

const as = require('../src/main/audioSession')
const inUse = require('../src/main/companion/inUse')

test('0.55.0 行协议：K|数量|pid:名字;… 解析（进程名里的分号被 PS 抹成下划线）', () => {
  const r = as.parseLine('K|2|33740:StarRail;23080:Partner.execute(me)_;')
  assert.equal(r.kind, 'ok')
  assert.equal(r.active, 2, '两个活跃会话')
  assert.deepEqual(r.apps, [
    { pid: 33740, name: 'StarRail' },
    { pid: 23080, name: 'Partner.execute(me)_' }
  ])
  assert.equal(as.parseLine('ERR|noendpoint').kind, 'err', '探测失败要能被识别（诚实降级）')
  assert.equal(as.parseLine('乱七八糟'), null, '不认识的行直接丢掉')
})

test('0.55.0 排自己：她自己说话也走同一套渲染端点，不排就是「她说话→判主人在→更爱说话」', () => {
  as.applyLine('K|1|23080:Partner.execute(me)_;')
  const r = as.playing({ ownPids: [23080], staleMs: 60000 })
  assert.equal(r.ok, true, '采样有效')
  assert.equal(r.active, false, '只有自己的会话 → 不算「在放」')

  as.applyLine('K|2|33740:StarRail;23080:Partner.execute(me)_;')
  const r2 = as.playing({ ownPids: [23080], staleMs: 60000 })
  assert.equal(r2.active, true, '排掉自己后仍有 StarRail 在放')
  assert.deepEqual(r2.apps.map((a) => a.name), ['StarRail'])
  as.applyLine('K|0|')
})

test('0.55.0 静默/暂停：全部 Inactive 时 active=0（不是「播放器开着就算在放」）', () => {
  as.applyLine('K|0|')
  assert.equal(as.playing({ ownPids: [1], staleMs: 60000 }).active, false)
})

test('0.55.0 诚实降级：无采样 / 采样过期 / 探测报错 都返回 ok:false（调用方按「没这条证据」处理）', () => {
  assert.equal(as.decide(null, { ownPids: [1] }, Date.now()).ok, false, '从来没采到 → ok:false')
  assert.equal(
    as.decide({ at: Date.now() - 60000, active: 3, apps: [{ pid: 9, name: 'potplayer' }], err: '' }, { ownPids: [1], staleMs: 20000 }, Date.now()).ok,
    false,
    '过期 → ok:false（探测进程可能挂了）'
  )
  assert.equal(as.decide({ at: Date.now(), active: 0, apps: [], err: 'noendpoint' }, { ownPids: [1] }, Date.now()).ok, false, '端点不可用 → ok:false')
})

test('0.55.0 三条证据并起来：任一条成立就算「屏幕在用」', () => {
  const no = () => false
  const yes = () => true
  assert.equal(inUse.now({ fullscreen: yes, audio: no, hear: no }), true, '全屏')
  assert.equal(inUse.now({ fullscreen: no, audio: yes, hear: no }), true, '有程序在放音频（静音/耳机/窗口化都在这里）')
  assert.equal(inUse.now({ fullscreen: no, audio: no, hear: yes }), true, '听感持续有声（屋里在放/有人说话）')
  assert.equal(inUse.now({ fullscreen: no, audio: no, hear: no }), false, '三条都没有 → 不采信')
  // 探针要能说清是哪条在撑「在」（0.54.x 排查时只能靠猜）
  const p = inUse.probe({ fullscreen: no, audio: yes, hear: no })
  assert.equal(p.active, true)
  assert.equal(p.audio, true)
  assert.equal(p.full, false)
})

/* ---------------- QQ 语音消息转写（同一轮「都做吧」的另一条挂起项） ----------------
 * 0.48.0 起 QQ 语音只落一个 [语音] 占位（silk 解不了）。本轮把链路接上：
 * get_record 换 mp3/wav → 本地 faster-whisper → 用内容替换占位；任何一步不可用就保持占位。 */
test('0.55.0 QQ 语音：段数组与 CQ 码两种形状都能取出 file id', () => {
  const { recordSegmentsOf } = require('../src/main/im/onebot')
  assert.deepEqual(recordSegmentsOf([{ type: 'record', data: { file: 'abc.silk', url: 'http://x/1.amr' } }]), [
    { file: 'abc.silk', url: 'http://x/1.amr' }
  ])
  assert.deepEqual(recordSegmentsOf('[CQ:record,file=def.amr,url=http://x/2.amr]'), [
    { file: 'def.amr', url: 'http://x/2.amr' }
  ])
  assert.deepEqual(recordSegmentsOf([{ type: 'text', data: { text: 'hi' } }]), [], '文本段不算语音')
  assert.deepEqual(recordSegmentsOf(''), [])
})

test('0.55.0 QQ 语音接线：先换格式再转写，失败保持占位不挡回复', () => {
  const brain = R('src/main/im/brain.js')
  assert.ok(brain.includes("callApi('get_record'"), '走 OneBot get_record 换可播音频')
  assert.ok(brain.includes("['mp3', 'wav']"), 'mp3 优先、wav 兜底')
  assert.ok(brain.includes("asrSvc.transcribe(home, p, opts)"), '常驻转写服务优先')
  assert.ok(brain.includes("transcribeAudioFile(home, p"), '常驻不可用回退一次性转写')
  assert.ok(brain.includes("'（语音）「' + v + '」'"), '转写结果替换 [语音] 占位')
  assert.ok(brain.includes("text.indexOf('[语音]') >= 0"), '只有真有语音时才走这条链')
  assert.ok(brain.includes('绝不挡回复'), '降级口径写在代码里')
})

test('0.55.0 接线：探测进程起停 / 判定收口 / 阈值单源 / 三条链都走同一份', () => {
  const main = R('src/main/main.js')
  assert.ok(main.includes("require('./audioSession').start()"), '启动时起音频会话探测')
  assert.ok(main.includes("require('./audioSession').stop()"), '退出时收掉常驻子进程（不留孤儿）')

  const idx = R('src/main/companion/index.js')
  assert.ok(idx.includes("require('./inUse').now()"), '欢迎链 inUse 走统一判定')
  assert.ok(idx.includes("require('./inUse').now() === true"), '陪伴时长把「看片/打游戏」算成一起待着')

  const st = R('src/main/companion/presenceState.js')
  assert.ok(st.includes("require('./inUse').now()"), '三态侧 inUseNow 走统一判定（不再各抄一份）')
  assert.ok(st.includes('BLANK_AWAY_MS'), '留白回合门槛从 presence.js 取，不再写字面量')

  const pres = R('src/main/companion/presence.js')
  assert.ok(pres.includes('const BLANK_AWAY_MS = 15 * 60 * 1000'), '阈值唯一出处')
  assert.ok(pres.includes('BLANK_AWAY_MS,'), '导出给 presenceState 用')

  const iu = R('src/main/companion/inUse.js')
  assert.ok(iu.includes("require('../audioSession')"), '音频会话是第二条证据')
  assert.ok(iu.includes('ownPids'), '排自己（防自激）')
  assert.ok(iu.includes("require('../fullscreen').isFull()"), '全屏仍是第一条证据')
  assert.ok(iu.includes("recentStat({ windowMs: 90 * 1000, src: 'sys' })"), '听感兜底仍在（屋里有人说话/外放）')
  assert.ok(iu.includes('mic.n >= 30 && mic.density >= 0.3'), '麦路双闸：防她自己的 TTS 自激')

  // 音频会话脚本本身：判的是会话状态而不是音量，且必须带完整基接口（否则 COM 调用错位）
  const src = R('src/main/audioSession.js')
  assert.ok(src.includes('IAudioSessionManager2'), '走 WASAPI 会话管理器')
  assert.ok(src.includes('GetState(out int state)'), '判会话状态（与音量/静音无关）')
  assert.ok(src.includes('GetProcessId(out uint retVal)'), '拿进程号用于排自己')
  assert.ok(src.includes('GetSessionIdentifier'), 'IAudioSessionControl2 基接口按序补齐')
  assert.ok(src.includes('PrivateMemorySize64'), '常驻进程内存看门狗（PS 5.1 不还堆）')
  assert.ok(!/GetPeakValue/.test(src), '不靠峰值：静音时峰值为 0，会漏掉「静音看片」')
})
