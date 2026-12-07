'use strict'
/**
 * 0.62.0 她真的看见自己（「镜子」）：抓桌宠实时帧 → 本地视觉模型第一人称描述
 * → 存 self/look.json + 进当日自我记忆流 → selfImage 注入「你上次看到的自己」。
 *
 * 动机（他 11-12 深夜，附截图）：0.61.0 的「你的样子」是我照贴图代写的文字——
 * 他一针见血指出这是「注入世界书人设作弊」，她自己都说「影像依旧只能靠想象来补全」。
 * 真正的自我形象必须来自她自己的眼睛：这具身体长什么样、此刻穿什么摆什么姿势，
 * 由她看图说话得来。文字描述降级为兜底（从没看过时）。
 *
 * 管线（全现成轮子，没有新依赖）：
 *   overlay 渲染层快帧 __ryzaObsFrame()（obs.js 同款，只回读角色画布）
 *   → vision.describe()（本机 Ollama 视觉模型，qwen3.5:4b 原生多模态/qwen3-vl）
 *   → look.json + self.appendEvent(kind:'self')
 *   → selfImage.lookLine() 注入四条链路。
 *
 * 0.62.0 定案（镔 23:36 拍板）：「不用每时每刻的，只有在需要的时候才判断就行了」——
 * 定时器全部拆除（实测冷调用 112s/热 9s，定时扫 GPU 代价不可接受）。
 * 看的时机由她自己决定：pet_look_self 工具（assistant core 注册 + petBridge 执行），
 * 她想知道自己样子/换装换姿势/他问起时主动调用；调用间隔 90 秒节流防刷。
 * 失败如实留痕，绝不静默假装看过（vision.js 同款原则）。
 */
const fs = require('node:fs')
const path = require('node:path')

const LOOK_PROMPT =
  '这是你自己在电脑桌面上的身体（桌宠渲染）的实时画面。请以第一人称、口语地描述你此刻看到的自己：' +
  '发型、穿着、姿势、表情、正在做的动作或状态。只描述画面里真实可见的；看不清或看不到的部分就明说，别脑补。80 字以内。'

let deps = {
  getFrame: null,          // () => Promise<dataURL>，main 注入（petFrameDataURL）
  getWsDir: () => '',      // 当前角色工作区（index 注入）
  log: () => {},
  describe: null           // 默认 vision.describe（测试可注入假实现）
}

function setDeps (d) { deps = Object.assign(deps, d || {}) }

function lookFile (wsDir) {
  return path.join(require('./self').selfDir(wsDir), 'look.json')
}

/** 读上次照镜子记录（{t,text,posture,reason}），没有/坏了返回 null */
function readLook (wsDir) {
  try { return JSON.parse(fs.readFileSync(lookFile(wsDir), 'utf8')) } catch { return null }
}

/** 姿态类别：坐/趴=坐姿骨架（冒险装），站/走=站姿骨架（常服），被拎/滑行=身体不受控 */
function postureClassOf (activity) {
  const a = String(activity || '')
  if (/拎在手里|滑行减速/.test(a)) return 'held'
  if (/坐|趴|盘腿/.test(a)) return 'sit'
  if (/走/.test(a)) return 'walk'
  return 'stand'
}

let lastLookAt = 0
const LOOK_MIN_GAP = 90 * 1000   // 节流：模型手抖连刷时挡掉（一次冷调用要两分钟，别浪费）

/** 看一眼自己。返回 {ok:true,text}|{ok:false,reason}，结果落盘并进记忆流。
 *  无论成败都留一行日志（0.56.1 的教训：静默失败=她永远看不见自己而你毫不知情） */
async function look (reason) {
  const wsDir = deps.getWsDir()
  if (!wsDir) {
    deps.log('[self-look] 这一眼没看成（' + (reason || '定时') + '）：没有角色工作区')
    return { ok: false, reason: '没有角色工作区' }
  }
  if (lastLookAt && Date.now() - lastLookAt < LOOK_MIN_GAP) {
    const rec = readLook(wsDir)
    if (rec && rec.text) return { ok: true, text: rec.text, cached: true }
    return { ok: false, reason: '刚看过一眼（模型加载很贵），过一分钟再看' }
  }
  try {
    if (require('../fullscreen').isFull()) {
      deps.log('[self-look] 这一眼没看成（' + (reason || '主动') + '）：全屏游戏中，不抢 GPU')
      return { ok: false, reason: '全屏游戏中，不抢 GPU' }
    }
  } catch { }
  let frame = ''
  try { frame = deps.getFrame ? await deps.getFrame() : '' } catch (e) {
    frame = ''
  }
  if (!frame) {
    deps.log('[self-look] 这一眼没看成（' + (reason || '主动') + '）：抓不到自己身体的画面（overlay 没就绪）')
    return { ok: false, reason: '抓不到自己身体的画面（overlay 没就绪）' }
  }
  lastLookAt = Date.now()
  const describe = deps.describe || ((img, q, o) => require('./vision').describe(img, q, o))
  const r = await describe(frame, LOOK_PROMPT, { maxTokens: 700, timeoutMs: 180000 })
  if (!r.ok) {
    deps.log('[self-look] 这一眼没看成（' + (reason || '定时') + '）：' + (r.reason || '视觉模型失败'))
    return { ok: false, reason: r.reason }
  }
  const rec = {
    t: Date.now(),
    text: String(r.text || '').replace(/\s+/g, ' ').trim().slice(0, 300),
    posture: postureClassOf(require('./pet').describeActivity()),
    model: r.model || '',
    reason: String(reason || '')
  }
  try {
    fs.mkdirSync(path.dirname(lookFile(wsDir)), { recursive: true })
    fs.writeFileSync(lookFile(wsDir), JSON.stringify(rec))
  } catch { }
  // 进当日自我记忆流（timelineOf 的 kind:'self' → 「我：…」），做梦/自述都吃得到
  try { require('./self').appendEvent(wsDir, { kind: 'self', text: '我看了眼自己：' + rec.text }) } catch { }
  deps.log('[self-look] 她看了自己一眼（' + (reason || '定时') + '，' + rec.posture + '）：' + rec.text.slice(0, 60))
  return { ok: true, text: rec.text }
}

function resetThrottleForTest () { lastLookAt = 0 }

module.exports = { setDeps, look, readLook, lookFile, postureClassOf, resetThrottleForTest, LOOK_PROMPT }
