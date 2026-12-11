'use strict'
/**
 * actionSites — 「谁会让她动」的登记表（0.88.1 R8-4）
 *
 * ── 为什么需要这张表 ────────────────────────────────────────────
 * R8-4 复审时的实情：注意力的裁决函数写得很细，但**动作真的发出去的地方没有清单**。
 * 没人能回答「现在有几条路径能让她的身体动起来」，于是新加一条就是悄悄绕过。
 * 这张表把每个动作派发调用点登记下来，标明它属于哪个出口（actionGate.OUTLETS），
 * 静态测试会核对源码里的调用点数量——**新增一个没登记的调用点，测试就失败**。
 *
 * 扫描口径（只看「真的让她动」的派发，不含动画层内部实现）：
 *   · 主进程：`bcast('pet:cmd', { kind: 'act'` 与 `bcastCmd({ kind: 'act'`
 *   · 渲染层：`playActions(`（这是渲染层唯一的动作播放入口）
 * sparkBus 里的 `kind: 'act'` 是抢占用信封，不是动作派发，不在扫描范围内。
 */

const fs = require('node:fs')
const path = require('node:path')

const MAIN_PATTERNS = [
  { id: 'pet-broadcast', re: /bcast\(\s*'pet:cmd'\s*,\s*\{\s*kind:\s*'act'/g },
  { id: 'attention-broadcast', re: /bcastCmd\(\s*\{\s*kind:\s*'act'/g }
]
const RENDERER_PATTERN = { id: 'play-actions', re: /playActions\(/g }

/**
 * 登记表。每一条 = 一个真实调用点（用一段能唯一定位它的源码片段 + 出现的次数）。
 * outlet 必须存在于 actionGate.OUTLETS。
 */
const SITES = [
  {
    file: 'src/main/companion/index.js',
    scanner: 'main',
    pattern: "bcastCmd({ kind: 'act', actions: command.actions",
    count: 1,
    outlet: 'quiet-presence',
    note: '既有心跳内的静默陪伴动作，quietPresence 先经 actionGate 和全局冷却，宿主同步复验角色范围'
  },
  {
    file: 'src/main/companion/attentionRuntime.js',
    scanner: 'main',
    pattern: "bcastCmd({ kind: 'act', actions: r.acts",
    count: 1,
    outlet: 'attention-act',
    note: '注意力自己的姿态（点头/沉思），由 attentionRuntime 唯一发出'
  },
  {
    file: 'src/main/petBridge.js',
    scanner: 'main',
    pattern: "bcast('pet:cmd', { kind: 'act'",
    count: 3,
    outlet: 'tool-act',
    note: 'pet_act 出口三处（家具分支余下动作 / pet 模块缺失兜底 / 普通动作）。' +
      '入口处已按「是否坐躺词」裁成 furniture 或 tool-act，三处都不再单独判断'
  },
  {
    file: 'src/renderer/overlay/pet.js',
    scanner: 'renderer',
    pattern: 'playActions(seg.acts)',
    count: 1,
    outlet: 'tool-act',
    note: '台词内联标记的分段动作，仅在该段真实 onplaying 后执行'
  },
  {
    file: 'src/renderer/overlay/pet.js',
    scanner: 'renderer',
    pattern: 'playActions(script.flatMap',
    count: 2,
    outlet: 'tool-act',
    note: '两处均只在真实 onplaying 派发：单段prepared音频交接，以及批量不可用时的整段台词；预合成阶段不补演'
  },
  {
    file: 'src/renderer/overlay/pet.js',
    scanner: 'renderer',
    pattern: "source: 'suspend-replay'",
    count: 1,
    outlet: 'restore',
    note: '让位后补演：8 秒窗口 + 他正在说话就不补（渲染层本地守卫）'
  },
  {
    file: 'src/renderer/overlay/pet.js',
    scanner: 'renderer',
    pattern: "source: 'say-lead'",
    count: 1,
    outlet: 'tool-act',
    note: '台词的【动作】先播（lead）'
  },
  {
    file: 'src/renderer/overlay/pet.js',
    scanner: 'renderer',
    pattern: "source: 'say-inline'",
    count: 1,
    outlet: 'tool-act',
    note: '台词的 <表情> 在真实开口/文字显示时执行一次（inline）'
  },
  {
    file: 'src/renderer/overlay/pet.js',
    scanner: 'renderer',
    pattern: "case 'act': playActions(",
    count: 1,
    outlet: 'tool-act',
    note: '主进程 pet:cmd{kind:act} 的落地点（唯一执行入口）'
  },
  {
    file: 'src/renderer/overlay/pet.js',
    scanner: 'renderer',
    pattern: "source: 'listening'",
    count: 1,
    outlet: 'listen-react',
    note: '他开口时的听姿反应：本地守卫「她在说话就不演」+ listenPoseAt 8 秒去重'
  }
]

/** 递归收集仓库里所有 js（跳过 node_modules 与备份文件） */
function walk (dir, out) {
  for (const name of fs.readdirSync(dir)) {
    const abs = path.join(dir, name)
    const st = fs.statSync(abs)
    if (st.isDirectory()) {
      if (name === 'node_modules' || name === '.git') continue
      walk(abs, out)
      continue
    }
    if (!/\.js$/.test(name)) continue
    if (/\.bak/.test(name)) continue
    out.push(abs)
  }
  return out
}

/**
 * 扫描源码，返回每个文件里动作派发的实际数量。
 * @param {string} srcRoot 仓库内 `src` 目录的绝对路径
 * @returns {Array<{file:string, count:number}>} file 为仓库相对路径（用 / 分隔）
 */
function scan (srcRoot) {
  const root = path.resolve(srcRoot)
  const self = path.resolve(__filename)
  const files = walk(root, [])
  const out = []
  for (const abs of files) {
    /* 本文件里的模式字符串会匹配到自己（它写着 bcast('pet:cmd',{kind:'act'）——
       排除自身，其余任何文件都照扫，不设白名单。 */
    if (path.resolve(abs) === self) continue
    const rel = path.relative(path.dirname(root), abs).split(path.sep).join('/')
    const src = fs.readFileSync(abs, 'utf8')
    const isRenderer = rel.includes('/renderer/')
    const pats = isRenderer ? [RENDERER_PATTERN] : MAIN_PATTERNS
    let n = 0
    for (const p of pats) {
      const m = src.match(p.re)
      if (m) n += m.length
    }
    if (n > 0) out.push({ file: rel, count: n })
  }
  return out
}

module.exports = { SITES, scan, MAIN_PATTERNS, RENDERER_PATTERN }
