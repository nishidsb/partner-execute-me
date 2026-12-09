/**
 * 0.63.0 活人感 P1 四件的锁定测试：
 * P1-4 wait_and_return 工具（延迟回来：等待话术+宿主续跑排程+他开口即取消）
 * P1-5 听姿态（pet.js VAD speaking 分支 8 秒限流的听者反应）
 * P1-6 语音 backchannel 片段通路（companion.voiceClips → pet:voice-clips → overlay 桥 → sidecar 播放）
 * P1-7 战略性不完美（相关长期记忆注入块允许「记岔当场纠正」）
 * 运行：node --test test/fix-06300-p1-lifelike.test.js
 */
const test = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const path = require('node:path')

const ROOT = path.join(__dirname, '..')
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8')
const IMP = (p) => 'file:///' + path.join(ROOT, 'src', 'assistant', 'core', p).replace(/\\/g, '/')

test('P1-4 工具面：wait_and_return 已注册，未接线报错、接线后回排程指令', async () => {
  const { get } = await import(IMP('tools/registry.js'))
  await import(IMP('tools/defer.js'))
  const { setDeferBridge } = await import(IMP('tools/defer.js'))
  const d = get('wait_and_return')
  assert.ok(d, '工具已注册')
  assert.ok(/等待话术/.test(d.description) && /不许预承诺结果/.test(d.description), '描述带研究红线')
  assert.ok(d.parameters.required.includes('say') && d.parameters.required.includes('task'))

  // 未接线
  const r1 = await d.exec({ say: '我去翻手记', task: 'x', seconds: 90 })
  assert.ok(/未接线/.test(r1))

  // 接线：桥收到 say/task/seconds，返回排程指令并要求就此收尾
  let got = null
  setDeferBridge(async (p) => { got = p; return { ok: true, seconds: p.seconds, task: p.task } })
  const r2 = await d.exec({ say: '等等，我去翻那天的手记', task: '11月3日的约定', seconds: 90 })
  assert.equal(got.say, '等等，我去翻那天的手记')
  assert.equal(got.task, '11月3日的约定')
  assert.equal(got.seconds, 90)
  assert.ok(/就此结束本轮/.test(r2), '要求模型就此收尾: ' + r2)

  // 桥拒绝（重复排程）→ 错误透传
  setDeferBridge(async () => ({ ok: false, error: '已经有一个「去而复返」在排队' }))
  const r3 = await d.exec({ say: 'a', task: 'b' })
  assert.ok(/去而复返/.test(r3))
  setDeferBridge(null)
})

test('P1-4 宿主面：assistant/index.js 接桥 + 角色/新消息取消；独立队列计时器 unref', () => {
  const src = read('src/main/assistant/index.js')
  const queue = read('src/main/assistant/deferredReturnQueue.js')
  assert.ok(/setDeferBridge/.test(src), '接桥')
  assert.ok(/cancelDefer\('他先开口了'\)/.test(src), 'handleSend 里取消排程')
  assert.ok(/cancelDefer\('角色切换'\)/.test(src), '角色切换时取消待执行续跑')
  assert.ok(/createDeferredReturnQueue/.test(src), '宿主使用可测的续跑队列')
  assert.ok(/unref\(\)/.test(queue), '队列计时器 unref')
  assert.ok(/runDeferredReturn/.test(src) && /pushNotice/.test(src), '续跑回合带系统提示')
  assert.ok(/assistant:done/.test(src.split('async function runDeferredReturn')[1].split('function wireDeferBridge')[0]), '续跑结果照常广播 done')
  // 研究红线：续跑提示不许预承诺结果
  assert.ok(/真查不到就老实说没查到/.test(src))
})

test('P1-4 工具已进统一注册表：tools/index.js 导入并导出 setDeferBridge', () => {
  const src = read('src/assistant/core/tools/index.js')
  assert.ok(/import '\.\/defer\.js'/.test(src))
  assert.ok(/setDeferBridge/.test(src))
})

test('P1-5/P1-6 渲染层：听姿态+短反应音共享 8 秒限流，她自己说话时绝不出', () => {
  const src = read('src/renderer/overlay/pet.js')
  assert.ok(/listenPoseAt > 8000/.test(src), '8 秒硬限流')
  assert.ok(/sheIsTalkingNow/.test(src) && /!sheIsTalkingNow/.test(src), '她出声时不出反应')
  assert.ok(/playActions\(\[/.test(src), '听姿态走词典动作（0.84.0 起经动作队列，带优先级/打断）')
  assert.ok(/playVoiceClip/.test(src), '短反应音播放钩子')
  assert.ok(/voiceClips\(\)/.test(src), '片段清单走 preload 桥')
  // 听姿态三个词必须都在 pet.js 本地词典里（未知词会 reportError 刷屏）
  assert.ok(/nod\|点头/.test(src) && /think\|思考/.test(src) && /听着呢/.test(src), '三个词词典命中')
})

test('P1-6 通路：companion.voiceClips → main handler → preload 桥，全链接线', () => {
  const comp = read('src/main/companion/index.js')
  assert.ok(/function voiceClips \(\)/.test(comp) && /voice-clips/.test(comp), '工作区 voice-clips 目录')
  assert.ok(/listActionWords, voiceClips/.test(comp), '已导出')
  const main = read('src/main/main.js')
  assert.ok(/pet:voice-clips/.test(main) && /companion\.voiceClips\(\)/.test(main), 'main handler')
  const preload = read('src/preload/overlay.js')
  assert.ok(/voiceClips: \(\) => ipcRenderer\.invoke\('pet:voice-clips'\)/.test(preload), 'preload 桥')
})

test('P1-7 长期记忆：过期内容作为印象、修订规则优先且不虚构更正', () => {
  const src = read('src/assistant/core/core/session.js')
  assert.ok(/越久远的记忆越要用不确定的语气/.test(src), '久远内容应表达为印象')
  assert.ok(/当前有效的明确约定\/更正必须遵守/.test(src), '有效修订优先')
  assert.ok(/不虚构更正/.test(src), '不得为了显得不完美而虚构记忆错误')
})
