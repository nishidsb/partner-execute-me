'use strict'
/**
 * 0.51.0 她的小屏幕（stage）测试
 *
 * 主人拍板的硬保证是本文件的灵魂：不抢焦点、鼠标永真穿透、零键鼠操作、
 * 全屏游戏上也可见。任何一条被后来者改坏，这里必须当场红。
 */
const test = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const R = (rel) => fs.readFileSync(path.join(__dirname, rel), 'utf8')

/* ---------------- 静态接线 ---------------- */

test('0.51.0 stage 窗口：不抢控制权三硬保证', () => {
  const src = R('../src/main/stage.js')
  assert.ok(src.includes('focusable: false'), '硬保证①：永不抢焦点')
  assert.ok(src.includes('setIgnoreMouseEvents(true)'), '硬保证②：鼠标永真穿透')
  assert.ok(src.includes('visibleOnFullScreen: true'), '硬保证③：全屏游戏上也可见')
  // 外部副作用红线：她的「看B站/开文件」全在小屏幕里演，绝不开真窗口（按调用判定，注释说明不算）
  assert.ok(!/shell\.openExternal\(/.test(src), 'stage.js 不得 shell.openExternal')
  assert.ok(!/globalShortcut\.register\(/.test(src), 'stage.js 不得注册全局热键')
})

test('0.51.0 stageRunner：零键鼠零窗口硬保证', () => {
  const src = R('../src/main/companion/stageRunner.js')
  // 按 require/调用判定，注释里说明性的「cua」不算
  assert.ok(!/require\([^)]*cua/.test(src), 'stageRunner 不得 require cua')
  assert.ok(!/require\([^)]*robotjs/.test(src), 'stageRunner 不得 require robotjs')
  assert.ok(!/keyTap\(|mouseClick\(|sendInputEvent\(|pressKey\(/.test(src), '零键鼠调用')
  assert.ok(!/openExternal\(/.test(src), '零外部副作用')
  assert.ok(!/BrowserWindow/.test(src), 'stageRunner 自己不开窗口（窗口在 stage.js）')
  assert.ok(src.includes('SAY_MAX = 3'), '一场自语上限 3 句（陪伴≠刷屏）')
})

test('0.51.0 宿主接线：stageRunner 注入 + sayNarration 一本账', () => {
  const idx = R('../src/main/companion/index.js')
  assert.ok(idx.includes("require('../stage')"), 'main/stage 窗口模块接入')
  assert.ok(idx.includes("require('./stageRunner')"), 'stageRunner 接入')
  assert.ok(idx.includes('say: sayNarration'), '嘀咕走 sayNarration（一本账原则）')
  assert.ok(idx.includes('spark'), '与 autonomy 互斥避让（0.53.0 起走 sparkBus claim，旧 autonomyBusy 闭包退役）')
  assert.ok(idx.includes('stageOn: c.stageOn !== false'), 'stageOn 默认开')
  // 主人拍板「两者共存」：autonomy 代码默认保持关（真的会动键鼠）
  assert.ok(idx.includes('autonomyOn: c.autonomyOn === true'), 'autonomyOn 默认关不变')
})

test('0.51.0 设置页接线：开关小节四语齐备', () => {
  const html = R('../src/renderer/companion/index.html')
  assert.ok(html.includes('cpStageOn'), 'html 开关')
  assert.ok(html.includes('cpStageVoice'), 'html 嘀咕声开关')
  const app = R('../src/renderer/companion/app.js')
  assert.ok(app.includes('stageOn:'), 'cpGather 采集')
  for (const lang of ['zh', 'zh-Hant', 'ja', 'en']) {
    const s = R('../src/renderer/shared/i18n/strings.' + lang + '.js')
    assert.ok(s.includes('stage:'), lang + ' 字典有 pcprofile.stage')
    assert.ok(s.includes('stageVoice:'), lang + ' 字典有 pcprofile.stageVoice')
  }
})

test('0.51.0 渲染层桥：只下发不往上收（0.93.0 契约升级：唯一白名单上报通道）', () => {
  const pre = R('../src/preload/stage.js')
  /* 0.93.0（JR 任务书 A2「渲染端回报实际呈现」）：stage 桥从「零上报」升级为
     「唯一白名单上报通道 st:report」——指选结果/高亮呈现回报/指选态结束四类，
     且都是用户主动进入指选态之后的只读回报，不含任何控制权（不碰窗口/键鼠）。
     常态永真穿透的硬保证仍在主进程（pointMode 四条恢复路），契约升级随动非放宽。 */
  const sends = pre.match(/ipcRenderer\.send\([^)]*\)/g) || []
  assert.ok(sends.length <= 1 && sends.every((s) => s.includes("'st:report'")), '上报只允许 st:report 唯一通道（' + sends.length + ' 处）')
  assert.ok(pre.includes('onScene') && pre.includes('onFileView'), '场景/阅读视图通道齐')
  assert.ok(pre.includes('onDraftView') && pre.includes('onHighlight') && pre.includes('onPointMode'), '查看器/高亮/指选态通道齐')
  const stageMain = R('../src/main/stage.js')
  assert.ok(stageMain.includes("setIgnoreMouseEvents(true)") && stageMain.includes('pointMode'), '主进程保留穿透恢复硬保证（四条恢复路）')
})

/* ---------------- 单测（全桩注入，挂钟可控） ---------------- */

function mkEnv (over = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'stage-test-'))
  const ws = path.join(tmp, 'ws')
  fs.mkdirSync(path.join(ws, 'her-space'), { recursive: true })
  const calls = { scenes: [], thinks: [], appends: [], lines: [], fileViews: [], done: 0, says: [], localWrites: [], cloudWrites: 0 }
  const stageStub = {
    start () { },
    stop () { },
    done () { calls.done++ },
    scene (p) { calls.scenes.push(p) },
    thinking (t) { calls.thinks.push(t) },
    appendText (t) { calls.appends.push(t) },
    fileView (p) { calls.fileViews.push(p) },
    line (t) { calls.lines.push(t) }
  }
  const env = {
    clock: new Date('2026-11-10T14:00:00+08:00').getTime(),
    stage: stageStub,
    calls,
    ws,
    space: path.join(ws, 'her-space'),
    cfg: { stageOn: true, stageVoiceOn: true },
    biliOk: true,
    llmLine: 'ふーん、これ面白そう…'
  }
  const { create } = require('../src/main/companion/stageRunner.js')
  // over 里属于 env 的数据字段先进 env（clock/cfg/biliOk/llmLine），其余当 dep 覆盖
  const { clock, cfg, biliOk, llmLine, ...depOver } = over
  if (clock !== undefined) env.clock = clock
  if (cfg !== undefined) env.cfg = cfg
  if (biliOk !== undefined) env.biliOk = biliOk
  if (llmLine !== undefined) env.llmLine = llmLine
  const deps = {
    cfgGet: () => env.cfg,
    roleId: () => 'test-stage',
    log: () => { },
    stage: env.stage,
    llm: {
      chatOnce: async () => env.llmLine,
      chatStreamWriting: async (args) => {
        calls.localWrites.push({ taskKind: args.taskKind, maxTokens: args.maxTokens, messages: args.messages })
        if (args.onDelta) args.onDelta('合成片段。')
        return { content: '合成片段。我想把这一页留下来。' }
      },
      chatStreamAuto: async (args) => {
        calls.cloudWrites++
        if (args.onDelta) args.onDelta('合成片段。')
        return '合成片段。我想把这一页留下来。'
      }
    },
    llmCfg: () => ({ baseUrl: 'http://x', apiKey: 'k', model: 'm', replyLang: 'ja' }),
    wsDir: () => env.ws,
    spaceDir: () => env.space,
    isBusy: () => false,
    sleepQuiet: () => false,
    autonomyBusy: () => false,
    say: async (t) => { calls.says.push(t); return { seq: calls.says.length, speech: true, displayed:true } },
    waitVoiceDone: async () => true,
    fetchImpl: async () => {
      if (!env.biliOk) throw new Error('network down')
      const rows = Array.from({ length: 12 }, (_v, i) => ({
        bvid: 'BV' + i,
        title: '视频' + i,
        owner: { name: 'UP' + i },
        stat: { view: 10000 + i, danmaku: 5 },
        desc: '简介' + i
      }))
      return { json: async () => ({ code: 0, data: { list: rows } }) }
    },
    now: () => env.clock,
    sleep: async () => { }
  }
  Object.assign(deps, depOver)
  const inst = create(deps)
  return { inst, env, tmp }
}

test('0.51.0 bili 场景：真实数据上屏 + 自语限量 + 记账', async () => {
  const { inst, env, tmp } = mkEnv({ pickScene: () => 'bili' })
  await inst.runSession()
  assert.strictEqual(env.calls.scenes[0].kind, 'bili', 'bili 场景骨架')
  assert.strictEqual(env.calls.scenes[0].items.length, 6, '第一屏 6 条真实热门')
  assert.ok(env.calls.scenes.some((s) => s.items.some((v) => v.sel)), '有挑中的视频高亮')
  assert.strictEqual(env.calls.says.length, 1, 'bili 场景 1 句自语')
  assert.strictEqual(env.calls.lines[0], env.llmLine, '小屏幕底部回显她的话')
  const jf = path.join(tmp, 'ws', 'pc', 'autonomy', 'journal.jsonl')
  assert.ok(fs.existsSync(jf), 'journal 记账落盘')
  assert.ok(fs.readFileSync(jf, 'utf8').includes('"kind":"stage"'), '记账带 stage 标记')
  assert.ok(env.calls.done >= 1, '收场 done')
})

test('0.51.0 files 场景：翻真实文件夹 + 打开重读', async () => {
  /* 0.84.0：场景选择不再靠 Math.random 掷骰子（activityPick 决定），测试直接钉场景 */
  const { inst, env } = mkEnv({ pickScene: () => 'files' })
  fs.writeFileSync(path.join(env.space, '旧作.md'), '# 我的小项目\n\n第一段写的是构思。'.repeat(20))
  await inst.runSession()
  assert.strictEqual(env.calls.scenes[0].kind, 'files')
  assert.strictEqual(env.calls.scenes[0].items[0].name, '旧作.md', '真实文件名上屏')
  assert.strictEqual(env.calls.fileViews.length, 1, '打开最近一份阅读视图')
  assert.ok(env.calls.fileViews[0].body.includes('第一段'), '读的是真实内容')
})

test('0.51.0 write 场景：本地模型流式写字 + 真实落盘', async () => {
  const { inst, env } = mkEnv({ pickScene: () => 'write' })
  await inst.runSession()
  assert.strictEqual(env.calls.scenes[0].kind, 'write')
  assert.ok(env.calls.appends.length >= 1, '逐字上屏至少一次')
  const note = path.join(env.space, '小屏幕手记.md')
  assert.ok(fs.existsSync(note), '小屏幕手记真实落盘')
  assert.ok(fs.readFileSync(note, 'utf8').includes('合成片段'), '流式产出内容在盘上')
})

test('0.51.0 深夜：只打盹、零自语', async () => {
  const { inst, env } = mkEnv({ clock: new Date('2026-11-10T01:00:00+08:00').getTime() })
  const origRnd = Math.random
  Math.random = () => 0.1 // 就算抽到 bili，夜间也要被压成 daze
  try {
    await inst.runSession()
  } finally {
    Math.random = origRnd
  }
  assert.strictEqual(env.calls.scenes[0].kind, 'daze', '夜间强制轻场景')
  assert.strictEqual(env.calls.says.length, 0, '深夜不说话')
})

test('0.51.0 闸门：busy/晚安静默/autonomy 会场/在场自语上限/冷却', async () => {
  for (const gate of ['isBusy', 'sleepQuiet', 'autonomyBusy']) {
    const { inst } = mkEnv({ [gate]: () => true })
    await inst.tick()
    assert.strictEqual(inst.status().running, false, gate + ' 时不起场')
  }
  // 第九场仍展示，自语不再增加。
  const { inst, env } = mkEnv({ pickScene: () => 'daze' })   // 最便宜的一场
  for (let i = 0; i < 8; i++) { env.clock += 30 * 60 * 1000; await inst.runSession() }
  const before = inst.status().today
  assert.strictEqual(before, 8, '8 场记账')
  env.clock = inst.status().nextAt + 1
  const said = env.calls.says.length
  inst.tick()
  await new Promise(resolve => setImmediate(resolve))
  assert.strictEqual(inst.status().today, 9, '到量仍完成轻活动')
  assert.strictEqual(env.calls.says.length, said, '自语次数不增加')
  // 冷却：runSession 后 nextAt 在未来，tick 不起场
  const { inst: inst2, env: env2 } = mkEnv({ pickScene: () => 'daze' })
  await inst2.runSession()
  assert.ok(inst2.status().nextAt > env2.clock, '冷却排在未来')
  await inst2.tick()
  assert.strictEqual(inst2.status().running, false, '冷却期内不起场')
  // 关闭开关：直接不起场
  const { inst: inst3 } = mkEnv({ cfg: { stageOn: false } })
  await inst3.tick()
  assert.strictEqual(inst3.status().running, false, 'stageOn=false 不起场')
})
/* ---------------- 0.52.3 写字场景记忆接线（防作文腔） ---------------- */

test('0.52.3 write 场景：真实记忆/最近聊天/旧手记必须进提示词 + 反编造铁律', async () => {
  let prompt = ''
  const { inst, env } = mkEnv({
    sharedBlock: () => '【你记得的事】\n- [11-09] 主人今天修好了浏览器点不动的问题\n' +
      '【你们最近真实聊过的（写进小本本的只能是这里真实发生的事）】\n主人：浏览器修好了\n她：那就好',
    tastes: () => [{ what: '修好东西之后的踏实感' }],
    llm: {
      chatOnce: async () => '合成片段。',
      chatStreamWriting: async (args) => {
        prompt = args.messages.map((m) => m.content).join('\n')
        env.calls.localWrites.push({taskKind:args.taskKind,maxTokens:args.maxTokens})
        if (args.onDelta) args.onDelta('合成片段。')
        return { content: '合成片段。' }
      },
      chatStreamAuto: async (args) => {
        throw new Error('writing must never use cloud/autofallback route')
      }
    },
    pickScene: () => 'write'
  })
  // 她自己上一篇手记（连续性素材）
  fs.writeFileSync(path.join(env.space, '小屏幕手记.md'),
    '\n## 11-09 21:00\n今天陪主人折腾了一天，最后总算修好了。\n')
  await inst.runSession()
  assert.ok(prompt.includes('你记得的事'), '记忆召回必须注入（裸奔=作文腔）')
  assert.ok(prompt.includes('修好了浏览器'), '记忆内容必须真实带上')
  assert.ok(prompt.includes('主人：') || prompt.includes('她：'), '最近聊天注入')
  assert.ok(prompt.includes('11-09 21:00'), '旧手记必须带上（日记连续性）')
  assert.match(prompt,/没有材料支持的具体经历、身体动作和环境细节不要编造/)
  assert.match(prompt,/全文简体中文/)
  assert.match(prompt,/引用材料：只证明原话或原文，不证明作者亲历/)
  // 落盘不受影响
  const note = fs.readFileSync(path.join(env.space, '小屏幕手记.md'), 'utf8')
  assert.ok(note.includes('合成片段'), '新条目照常追加落盘')
  assert.equal(env.calls.localWrites[0].taskKind,'writing')
  assert.equal(env.calls.cloudWrites,0,'写作不得触发chatStreamAuto云端回退')
})

test('注入本地单通道的写作场次，不允许绕过预算走自动云端回退', async () => {
  let cloudCalls=0,localCalls=0,cloudCfgReads=0
  const {inst,env}=mkEnv({
    cfg:{stageOn:true,stageVoiceOn:true,talkFreeOn:false},
    llmCfg:()=>{cloudCfgReads++;return{baseUrl:'https://cloud.invalid/v1',apiKey:'secret',model:'large-cloud-model'}},
    llm:{
      chatStreamWriting:async args=>{localCalls++;assert.equal(args.taskKind,'writing');if(args.onDelta)args.onDelta('本地手记。');return{content:'本地手记。'}},
      chatStreamAuto:async()=>{cloudCalls++;throw Error('cloud must not be called')},
      chatOnce:async()=>''
    },
    pickScene:()=> 'write'
  })
  await inst.runSession()
  assert.equal(localCalls,1)
  assert.equal(cloudCalls,0)
  assert.equal(cloudCfgReads,0,'own writing must not even resolve the cloud provider config')
  assert.ok(fs.readFileSync(path.join(env.space,'小屏幕手记.md'),'utf8').includes('本地手记。'))
  const denied=mkEnv({
    cfg:{stageOn:true,stageVoiceOn:true,talkFreeOn:false},
    llm:{chatStreamWriting:async()=>({content:'',reason:'resource-busy'}),chatStreamAuto:async()=>{cloudCalls++;return'云端写作不允许'},chatOnce:async()=>''},
    pickScene:()=> 'write'
  })
  await denied.inst.runSession()
  assert.equal(cloudCalls,0,'本地4B拒绝时不得回退云端')
  assert.equal(fs.existsSync(path.join(denied.env.space,'小屏幕手记.md')),false,'失败写作不能落盘')
})

test('0.52.3 宿主接线：writeMemoBlock 同源注入（无素材也能安全空串）', () => {
  const idx = R('../src/main/companion/index.js')
  assert.ok(idx.includes('function writeMemoBlock'), '宿主必须有专用记忆块（不能复用带搭话指令的 watchSharedBlock）')
  assert.ok(idx.includes('sharedBlock: () => { try { return writeMemoBlock() } catch { return \'\' } }'),
    'startStage 必须注入 sharedBlock')
  const runner = R('../src/main/companion/stageRunner.js')
  assert.ok(runner.includes('deps.sharedBlock ||'), 'stageRunner 必须接收 sharedBlock 依赖（缺省空串不炸）')
})

/* ---------------- 0.51.2 小屏幕选显示器 ---------------- */

test('0.51.2 stage 选显示器：id 存取 + 拔屏回落主屏 + 换屏拆窗重建', () => {
  const src = R('../src/main/stage.js')
  assert.ok(src.includes('function pickDisplay'), 'pickDisplay 必须存在')
  assert.ok(src.includes("d.id === want"), '按 Electron 显示器 id 匹配（index 会漂，id 才稳）')
  assert.ok(src.includes('getPrimaryDisplay()'), '找不到目标屏必须回落主屏')
  // defaultPos 用 pickDisplay 的 workArea，而不是写死主屏
  assert.ok(!/getPrimaryDisplay\(\)\.workArea/.test(src), 'defaultPos 不得写死主屏 workArea')
  // configure 处理 stageDisplay：拆窗重建 + 补发场景
  assert.ok(/stageDisplay !== undefined/.test(src), 'configure 必须响应 stageDisplay')
  assert.ok(/换屏/.test(src), '换屏路径要有日志留痕')
  // 设置页下拉框数据源
  assert.ok(src.includes('function displayList'), 'displayList 必须存在（设置页数据源）')
  // 主进程接线
  const comp = R('../src/main/companion/index.js')
  assert.ok(comp.includes('patch.stageDisplay !== undefined'), 'patchCfg 必须把 stageDisplay 转给 stage.configure')
  const html = R('../src/renderer/companion/index.html')
  assert.ok(html.includes('cpStageDisplay'), '设置页必须有显示器下拉框')
  const appjs = R('../src/renderer/companion/app.js')
  assert.ok(appjs.includes('cpStageDisplay') && appjs.includes('stageDisplay:'), '设置页必须回填并保存 stageDisplay')
  const zh = R('../src/renderer/shared/i18n/strings.zh.js')
  assert.ok(zh.includes('stageDisplay'), 'zh 语言包必须有 stageDisplay 词条（缺失 key 会把 key 名显示在 UI 上）')
})


test('0.54.8 stage 显示器身份：bounds 签名优先 + 自愈回写 + 显式选屏先刷新签名', () => {
  const src = R('../src/main/stage.js')
  assert.ok(src.includes('function boundsSig'), 'bounds 签名函数在（Electron id 电脑重启后会漂移，主人实锤副屏变主屏）')
  assert.ok(src.includes('stageBoundsSig'), '签名持久化进配置')
  const pick = src.slice(src.indexOf('function pickDisplay'), src.indexOf('function rememberDisplay'))
  const sigPos = pick.indexOf('boundsSig(d) === sig')
  const idPos = pick.indexOf('d.id === want')
  assert.ok(sigPos !== -1 && idPos !== -1 && sigPos < idPos, 'pickDisplay 签名优先于 id')
  assert.ok(src.includes('function rememberDisplay') && src.includes('rememberDisplay(disp)'), 'create 时自愈回写')
  assert.ok(src.includes("find((d) => d.id === nextDisplay) || screen.getPrimaryDisplay()"), '显式选屏先按 id 定位并刷新签名')
  assert.ok(src.includes("label: side(d)"), '下拉框标签带物理方位（主屏/左侧屏/右侧屏）')
})

test('0.54.8 stage 崩溃自愈：render-process-gone 自动 reload + 补发当前画面', () => {
  const src = R('../src/main/stage.js')
  assert.ok(src.includes("on('render-process-gone'"), 'stage 渲染层崩溃要有监听（16:31 有内容 16:34 空洞的实锤）')
  assert.ok(src.includes('reloadIgnoringCache'), '崩溃自动 reload')
  assert.ok(src.includes('crashReloads.length >= 5'), '一小时 5 次封顶防循环')
  assert.ok(src.includes("if (state.scene) send('st:scene', state.scene)"), 'did-finish-load 补发当前场景（崩溃恢复画面不丢）')
  assert.ok(src.includes("on('did-fail-load'") && src.includes("on('preload-error'"), '加载失败/preload 报错留痕')
})
