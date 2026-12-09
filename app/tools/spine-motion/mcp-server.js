#!/usr/bin/env node
/* spine-motion-mcp：许愿式新动作 MCP 服务器（stdio, 零依赖）
 *
 * 工具：
 *   spine_list_animations  — 列出角色骨架全部动画（名/时长，可正则过滤）
 *   spine_compose          — 按 recipe 编排新动画并导出 .skel 到 out/
 *   spine_verify           — headless 加载 .skel 采样指定动画的姿态
 *   spine_install          — 把编排出的 .skel 覆盖安装到角色素材目录（自动 .bak 备份）
 *
 * 角色：crf_skn_002_0005_01（当前主形象坐姿 rig，741 动画）
 * 素材：app/resources/spine/ryza/<char>/<char>.skel（解包素材，产物永不外发）
 */
const fs = require('fs')
const path = require('path')
const { execFileSync } = require('child_process')

const APP_ROOT = path.join(__dirname, '..', '..')
const CONVERTER = path.join(__dirname, 'bin', 'SpineSkeletonDataConverter.exe')
const WORK_JSON = path.join(__dirname, 'work', '0005_01.json')
const OUT_DIR = path.join(__dirname, 'out')
const CHAR_DIR = path.join(APP_ROOT, 'resources', 'spine', 'ryza', 'crf_skn_002_0005_01')
const CHAR_SKEL = path.join(CHAR_DIR, 'crf_skn_002_0005_01.skel')
const { compose, exportSkel } = require('./compose.js')

/* ---------- MCP stdio 骨架（JSON-RPC 2.0, 零依赖） ---------- */
let buf = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', d => {
  buf += d
  let idx
  while ((idx = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, idx).trim()
    buf = buf.slice(idx + 1)
    if (!line) continue
    let msg
    try { msg = JSON.parse(line) } catch { continue }
    handle(msg).then(r => {
      if (r !== undefined) {
        process.stdout.write(JSON.stringify(r) + '\n')
      }
    }).catch(e => {
      if (msg.id !== undefined) {
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32603, message: String(e && e.message || e) } }) + '\n')
      }
    })
  }
})

function reply (id, result) { return { jsonrpc: '2.0', id, result } }

const TOOLS = [
  {
    name: 'spine_list_animations',
    description: '列出角色骨架的全部动画（名称/时长/是否动作组）。filter 为可选正则。',
    inputSchema: {
      type: 'object',
      properties: { filter: { type: 'string', description: '可选正则，如 ^motion_A' } }
    }
  },
  {
    name: 'spine_compose',
    description: '编排新动画。recipe: {name, base, ops:[{op:author|amplify|splice,...}]}。产出 JSON+skel 到 tools/spine-motion/out/。可用动画先用 spine_list_animations 查询。',
    inputSchema: {
      type: 'object',
      properties: {
        recipe: { type: 'object', description: '见 tools/spine-motion/compose.js 头注释' },
        outName: { type: 'string', description: '输出文件名（不含扩展名），默认用 recipe.name' }
      },
      required: ['recipe']
    }
  },
  {
    name: 'spine_verify',
    description: 'headless 加载 .skel 并采样动画姿态：骨骼世界坐标范围/最大活动骨，用于真机前自检。',
    inputSchema: {
      type: 'object',
      properties: {
        skelPath: { type: 'string' },
        animation: { type: 'string' }
      },
      required: ['skelPath', 'animation']
    }
  },
  {
    name: 'spine_install',
    description: '把编排出的 .skel 覆盖安装到角色素材目录（保留原动画 + 新增动画，自动 .bak 备份）。安装后需重启应用生效。',
    inputSchema: {
      type: 'object',
      properties: { skelPath: { type: 'string' } },
      required: ['skelPath']
    }
  }
]

/* ---------- 工具实现 ---------- */
function listAnimations (filter) {
  const j = JSON.parse(fs.readFileSync(WORK_JSON, 'utf8'))
  const re = filter ? new RegExp(filter) : null
  const out = []
  for (const [name, anim] of Object.entries(j.animations)) {
    if (re && !re.test(name)) continue
    let d = 0
    for (const tls of [anim.bones, anim.slots]) {
      for (const t2 of Object.values(tls || {})) {
        for (const fr of Object.values(t2)) {
          if (!Array.isArray(fr)) continue
          for (const f of fr) { if ((f.time || 0) > d) d = f.time || 0 }
        }
      }
    }
    out.push({ name, duration: +d.toFixed(3) })
  }
  return { count: out.length, animations: out.slice(0, 800) }
}

function doCompose ({ recipe, outName }) {
  fs.mkdirSync(OUT_DIR, { recursive: true })
  const name = outName || recipe.name
  const { json, duration } = compose(recipe, WORK_JSON)
  const outJson = path.join(OUT_DIR, name + '.json')
  const outSkel = path.join(OUT_DIR, name + '.skel')
  fs.writeFileSync(outJson, JSON.stringify(json))
  exportSkel(outJson, outSkel)
  return { ok: true, name: recipe.name, duration, json: outJson, skel: outSkel }
}

function doVerify ({ skelPath, animation }) {
  /* 在子进程里跑采样，避免 MCP 进程常驻大模块 */
  const script = path.join(__dirname, 'verify-anim.js')
  const res = execFileSync(process.execPath, [script, skelPath, animation], { encoding: 'utf8' })
  return { ok: true, report: res.trim().split('\n').slice(-12) }
}

function doInstall ({ skelPath }) {
  if (!fs.existsSync(skelPath)) throw new Error('skel 不存在: ' + skelPath)
  /* 素材红线：只在本地覆盖，带时间戳备份 */
  const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14)
  const bak = CHAR_SKEL + '.bak-' + stamp
  fs.copyFileSync(CHAR_SKEL, bak)
  fs.copyFileSync(skelPath, CHAR_SKEL)
  return { ok: true, installed: CHAR_SKEL, backup: bak, note: '重启应用生效；新动画名需接入 spine-words.js 词表后才能被语音触发' }
}

async function handle (msg) {
  const { id, method, params } = msg
  if (method === 'initialize') {
    return reply(id, {
      protocolVersion: params && params.protocolVersion || '2024-11-05',
      capabilities: { tools: {} },
      serverInfo: { name: 'spine-motion-mcp', version: '0.1.0' }
    })
  }
  if (method === 'notifications/initialized' || (method || '').startsWith('notifications/')) return undefined
  if (method === 'tools/list') return reply(id, { tools: TOOLS })
  if (method === 'tools/call') {
    const name = params && params.name
    const args = (params && params.arguments) || {}
    let text
    if (name === 'spine_list_animations') text = JSON.stringify(listAnimations(args.filter))
    else if (name === 'spine_compose') text = JSON.stringify(doCompose(args))
    else if (name === 'spine_verify') text = JSON.stringify(doVerify(args))
    else if (name === 'spine_install') text = JSON.stringify(doInstall(args))
    else throw new Error('未知工具: ' + name)
    return reply(id, { content: [{ type: 'text', text }], isError: false })
  }
  if (method === 'ping') return reply(id, {})
  return undefined
}
